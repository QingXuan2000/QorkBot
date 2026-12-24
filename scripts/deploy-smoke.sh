#!/usr/bin/env bash
set -eu
repo_dir=$(cd "$(dirname "$0")/.." && pwd)
release=${QORKBOT_SMOKE_RELEASE:?Set the signed release directory}
node_source=${QORKBOT_SMOKE_NODE:?Set the Node executable}
smoke_user=${QORKBOT_SMOKE_USER:?Set an unprivileged test user}
expected_revision=${QORKBOT_SMOKE_REVISION:?Set the full release revision}
public_key=${QORKBOT_SMOKE_PUBLIC_KEY:?Set the release verification key path}
fail() { printf 'deploy-smoke: %s\n' "$*" >&2; exit 1; }
(( EUID == 0 )) || fail "must run as root"
[[ -f $release/dist/main.js ]] || fail "release is missing dist/main.js: $release (set QORKBOT_SMOKE_RELEASE)"
[[ -x $node_source ]] || fail "node binary is not executable: $node_source (set QORKBOT_SMOKE_NODE)"
id -u "$smoke_user" >/dev/null 2>&1 || fail "smoke user does not exist: $smoke_user"
smoke_uid=$(id -u "$smoke_user")
(( smoke_uid != 0 )) || fail "smoke account must be unprivileged"
expected_node=$(tr -d '[:space:]' < "$repo_dir/.node-version")
[[ $("$node_source" --version) == "v$expected_node" ]] || fail "expected Node $expected_node"
quota_bytes=${QORKBOT_SMOKE_QUOTA_BYTES:-1073741824}
quota_inodes=${QORKBOT_SMOKE_QUOTA_INODES:-10000}
quota_image=${QORKBOT_SMOKE_QUOTA_IMAGE:-2G}
[[ $quota_image =~ ^[1-9][0-9]*[MG]$ ]] || fail "quota image size must look like 2G or 512M: $quota_image"
root_dir=$(mktemp -d /opt/qorkbot-mutation-smoke-XXXXXX)
data_dir=$(mktemp -d /var/lib/qorkbot-mutation-smoke-XXXXXX)
gateway_unit=qorkbot-mutation-smoke-$$
fixture_unit=qorkbot-mutation-fixture-$$
cleanup_qorkbot_mutation_smoke() {
  systemctl stop "$gateway_unit.service" "$fixture_unit.service" >/dev/null 2>&1 || true
  systemctl reset-failed "$gateway_unit.service" "$fixture_unit.service" >/dev/null 2>&1 || true
  if mountpoint -q "$data_dir/volume"; then umount "$data_dir/volume" || return 1; fi
  case "$root_dir" in /opt/qorkbot-mutation-smoke-??????) rm -rf -- "$root_dir" ;; esac
  case "$data_dir" in /var/lib/qorkbot-mutation-smoke-??????) rm -rf -- "$data_dir" ;; esac
}
trap cleanup_qorkbot_mutation_smoke EXIT
for port in 14317 14318; do
  if ss -H -ltn "sport = :$port" | grep -q .; then echo "Port $port is in use" >&2; exit 1; fi
done
chmod 0755 "$root_dir"
cp -a --no-preserve=ownership "$release" "$root_dir/release"
verified=$("$node_source" "$repo_dir/scripts/release-manifest.mjs" verify "$root_dir/release" "$public_key")
[[ "$verified" == "Verified release $expected_revision" ]] || fail "release revision mismatch"
printf '%s with Node %s\n' "$verified" "$expected_node"
install -m 0755 "$node_source" "$root_dir/node"
install -m 0644 "$repo_dir/scripts/deploy-smoke-fixture.mjs" "$root_dir/fixture.mjs"
chown "$smoke_user:$smoke_user" "$data_dir"
mkdir "$data_dir/volume"
truncate -s "$quota_image" "$data_dir/quota.img"
mkfs.ext4 -q -F -O project,quota -E quotatype=prjquota -I 256 "$data_dir/quota.img"
mount -o loop,prjquota "$data_dir/quota.img" "$data_dir/volume"
workspace="$data_dir/volume/workspace"
mkdir "$workspace"
QORKBOT_QUOTA_REGISTRY_DIR="$root_dir/registry" bash "$repo_dir/deploy/linux/provision-workspace-quota.sh" deploy-smoke-bot "$workspace" 12345 "$quota_bytes" "$quota_inodes"
chown "$smoke_user:$smoke_user" "$workspace"
printf "before\n" > "$workspace/target.txt"
chown "$smoke_user:$smoke_user" "$workspace/target.txt"
chmod 0600 "$workspace/target.txt"
systemd-run --quiet --unit="$fixture_unit" --uid="$smoke_user" --setenv=TMPDIR="$data_dir" "$root_dir/node" "$root_dir/fixture.mjs" serve "$root_dir/release" "$data_dir" "$workspace"
fixture_ready=0
for attempt in $(seq 1 30); do
  if journalctl -u "$fixture_unit.service" --no-pager -o cat | grep -F "Fixture provider ready." >/dev/null; then fixture_ready=1; break; fi
  sleep 1
done
if test "$fixture_ready" != 1; then journalctl -u "$fixture_unit.service" --no-pager -o cat -n 15; exit 1; fi
cat > "$data_dir/config.yaml" <<'YAML'
server:
  host: 127.0.0.1
  port: 14317
logLevel: info
default_provider: fixture
providers:
  fixture:
    api: http://127.0.0.1:14318/v1
    key_env: QORKBOT_SMOKE_PROVIDER_KEY
    api_mode: chat_completions
    models:
      default:
        capabilities: [text, streaming, tools]
    default_model: default
# The disposable 2 GiB quota image cannot satisfy the 5 GiB production reserve.
workspace:
  global:
    min_free_disk_bytes: 1048576
tools:
  mode: sandboxed_mutation
YAML
systemd-run --quiet --unit="$gateway_unit" --uid="$smoke_user" \
  --property=WorkingDirectory="$root_dir/release" --property=ProtectHome=tmpfs --property=BindReadOnlyPaths=/run/user \
  --property=NoNewPrivileges=true --property=RemoveIPC=true --property=PrivateTmp=true --property=PrivateDevices=true \
  --property=ProtectHostname=true --property=ProtectSystem=strict --property=ProtectKernelTunables=true \
  --property=ProtectKernelModules=true --property=ProtectKernelLogs=true --property=ProtectControlGroups=true \
  --property=ProtectClock=true --property=ProtectProc=invisible --property=LockPersonality=true \
  --property=RestrictRealtime=true --property=RestrictSUIDSGID=true --property=RestrictNamespaces=true \
  --property=CapabilityBoundingSet= --property=ReadWritePaths="$data_dir" \
  --setenv=XDG_RUNTIME_DIR=/run/user/"$smoke_uid" --setenv=DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/"$smoke_uid"/bus \
  --setenv=TMPDIR="$data_dir" --setenv=QORKBOT_CONFIG="$data_dir/config.yaml" --setenv=QORKBOT_DATA_DIR="$data_dir" \
  --setenv=QORKBOT_QUOTA_REGISTRY_DIR="$root_dir/registry" --setenv=QORKBOT_SMOKE_PROVIDER_KEY=fixture \
  --setenv=MODEL_MAX_RESERVATION_MICROS=1000000 "$root_dir/node" "$root_dir/release/dist/main.js"
ready=0
for (( attempt=1; attempt<=40; attempt++ )); do
  if curl -fsS http://127.0.0.1:14317/health/ready >/dev/null 2>&1; then ready=1; break; fi
  sleep 1
done
journalctl -u "$gateway_unit.service" --no-pager -o cat -n 12
test "$ready" = 1
journalctl -u "$gateway_unit.service" --no-pager -o cat | grep -F "Native execution capability was verified" >/dev/null
curl --fail-with-body -sS http://127.0.0.1:14317/api/bots/deploy-smoke-bot/messages \
  -H "Authorization: Bearer local-deployment-smoke-key-material-123456" -H "Content-Type: application/json" \
  -H "Idempotency-Key: deploy-smoke-write" --data '{"message":"Write the test file.","expectedHistoryRevision":1}'
completed=0
for (( attempt=1; attempt<=60; attempt++ )); do
  if "$root_dir/node" "$root_dir/fixture.mjs" check "$root_dir/release" "$data_dir" "$workspace" >/dev/null 2>&1; then
    completed=1; break
  else
    check_status=$?
    if test "$check_status" = 3; then break; fi
  fi
  sleep 1
done
"$root_dir/node" "$root_dir/fixture.mjs" check "$root_dir/release" "$data_dir" "$workspace" || true
journalctl -u "$gateway_unit.service" --no-pager -o cat -n 12
test "$completed" = 1
test "$(cat "$workspace/target.txt")" = after
printf "target.txt="; cat "$workspace/target.txt"
printf "\nRestricted standalone Gateway verified real project quota, Write and Receipt adoption.\n"
