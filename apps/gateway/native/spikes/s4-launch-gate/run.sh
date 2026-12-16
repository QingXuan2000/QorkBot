#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
state_dir="$(mktemp -d "$HOME/qorkbot-s4-state.XXXXXX")"
fixture_dir="$(mktemp -d /tmp/qorkbot-s4-fixture.XXXXXX)"
chmod 700 "$state_dir" "$fixture_dir"
printf '%s\n' 'synthetic s4 fixture' > "$fixture_dir/fixture.txt"
cat > "$fixture_dir/probe.sh" <<'PROBE'
#!/usr/bin/bash
set -euo pipefail
test -z "$(printenv S4_SYNTHETIC_SECRET || true)"
test "$(cat fixture.txt)" = 'synthetic s4 fixture'
! touch /workspace/denied.txt 2>/dev/null
test ! -e /mnt/c
test ! -e /home
grep -q '^NoNewPrivs:[[:space:]]*1$' /proc/self/status
grep -q '^Seccomp:[[:space:]]*2$' /proc/self/status
python3 -c 'import ctypes, errno; libc=ctypes.CDLL(None,use_errno=True); assert libc.sethostname(b"qorkbot-denied", 13) == -1 and ctypes.get_errno() == errno.EPERM'
python3 -c 'import ctypes, errno; libc=ctypes.CDLL(None,use_errno=True); assert libc.unshare(0x10000000) == -1 and ctypes.get_errno() == errno.EPERM'
python3 -c 'import ctypes, errno; libc=ctypes.CDLL(None,use_errno=True); assert libc.mount(b"tmpfs", b"/tmp/denied", b"tmpfs", 0, None) == -1 and ctypes.get_errno() == errno.EPERM'
python3 -c 'import ctypes, errno; libc=ctypes.CDLL(None,use_errno=True); assert libc.ptrace(0,0,None,None) == -1 and ctypes.get_errno() == errno.EPERM'
exec /usr/bin/sleep 20
PROBE
chmod 500 "$fixture_dir/probe.sh"
export QORKBOT_S4_STATE_DIR="$state_dir"
export QORKBOT_S4_FIXTURE_DIR="$fixture_dir"
export S4_SYNTHETIC_SECRET='fixture-secret-must-not-cross'

units=()
cleanup() {
  for unit in "${units[@]}"; do
    systemctl --user stop "$unit" >/dev/null 2>&1 || true
  done
  rm -rf -- "$state_dir" "$fixture_dir"
}
trap cleanup EXIT

fail() { printf 'FAIL %s\n' "$*" >&2; exit 1; }
gate() { python3 "$script_dir/gate.py" "$@"; }
active_unit_for() { printf 'qorkbot-s4-%s.service' "$1"; }
next_deadline() { python3 -c 'import time; print(int(time.time()*1000)+15000)'; }
near_deadline() { python3 -c 'import time; print(int(time.time()*1000)+100)'; }
wait_inactive() {
  local unit="$1" control_group="$2" deadline=$((SECONDS + 5))
  while (( SECONDS < deadline )); do
    if ! systemctl --user is-active --quiet "$unit"; then
      if [[ -z "$control_group" || ! -d "/sys/fs/cgroup$control_group" ]]; then return 0; fi
    fi
    sleep 0.1
  done
  return 1
}

[[ "$(. /etc/os-release; printf '%s' "$VERSION_ID")" == 26.04 ]] || fail 'requires Ubuntu 26.04'
[[ "$(findmnt -T "$state_dir" -no FSTYPE)" == ext4 ]] || fail 'state journal must be on the local ext4 test filesystem'
[[ "$(systemctl --user is-system-running)" == running ]] || fail 'user systemd manager is not running'
command -v bwrap >/dev/null || fail 'bubblewrap is missing'

printf 'host=%s kernel=%s cgroup=%s journal_fs=%s\n' \
  "$(. /etc/os-release; printf '%s' "$PRETTY_NAME")" "$(uname -sr)" "$(stat -fc %T /sys/fs/cgroup)" "$(findmnt -T "$state_dir" -no FSTYPE)"
systemctl --version | head -1
bwrap --version
loginctl show-user "$USER" -p Linger --value

# A successful single launch survives the one-shot caller exiting; a separate invocation revokes and closes it.
execution='client-exit'
gate issue "$execution" worker-fixture "$(next_deadline)" >/dev/null
if gate launch "$execution" wrong-worker >/dev/null 2>&1; then fail 'wrong Worker identity consumed authorization'; fi
[[ "$(gate show "$execution" | python3 -c 'import json,sys; print(json.load(sys.stdin)["status"])')" == issued ]] || fail 'identity rejection consumed authorization'
unit="$(gate launch "$execution" worker-fixture)" || fail 'first launch failed'
units+=("$unit")
[[ "$(systemctl --user is-active "$unit")" == active ]] || fail 'transient sandbox unit did not stay active'
control_group="$(systemctl --user show "$unit" -p ControlGroup --value)"
[[ -n "$control_group" && -d "/sys/fs/cgroup$control_group" ]] || fail 'systemd resource group is not identifiable'
mapfile -t active_pids < "/sys/fs/cgroup$control_group/cgroup.procs"
(( ${#active_pids[@]} > 0 )) || fail 'resource group has no live process evidence'
printf 'active_unit=%s control_group=%s live_pids=%s\n' "$unit" "$control_group" "${active_pids[*]}"
gate revoke "$execution" >/dev/null || fail 'revocation failed after client exit'
wait_inactive "$unit" "$control_group" || fail 'resource group survived verified stop'
[[ "$(gate show "$execution" | python3 -c 'import json,sys; print(json.load(sys.stdin)["status"])')" == closed ]] || fail 'closed state was not durable'
if gate launch "$execution" worker-fixture >/dev/null 2>&1; then fail 'consumed authorization was replayed'; fi
[[ "$(gate show "$execution" | python3 -c 'import json,sys; print(json.load(sys.stdin)["startCount"])')" == 1 ]] || fail 'launch count changed on replay'
printf 'single_use=pass client_exit=pass systemd_stop=pass resource_group_gone=pass\n'

# Concurrent launch claims share a durable lock and may create exactly one systemd service.
execution='concurrent'
gate issue "$execution" worker-fixture "$(next_deadline)" >/dev/null
launch_one="$state_dir/launch-one.out"
launch_two="$state_dir/launch-two.out"
(gate launch "$execution" worker-fixture > "$launch_one" 2>&1) & pid_one=$!
(gate launch "$execution" worker-fixture > "$launch_two" 2>&1) & pid_two=$!
set +e
wait "$pid_one"; status_one=$?
wait "$pid_two"; status_two=$?
set -e
if (( (status_one == 0) + (status_two == 0) != 1 )); then fail 'concurrent authorization consumption was not single-use'; fi
unit="$(active_unit_for "$execution")"
units+=("$unit")
[[ "$(gate show "$execution" | python3 -c 'import json,sys; print(json.load(sys.stdin)["startCount"])')" == 1 ]] || fail 'concurrent launch count was not one'
gate revoke "$execution" >/dev/null || fail 'concurrent launch cleanup failed'
wait_inactive "$unit" "$(systemctl --user show "$unit" -p ControlGroup --value 2>/dev/null || true)" || fail 'concurrent resource group survived stop'
printf 'concurrent_consumers=1 concurrent_starts=1 cleanup=pass\n'

# Race a real transient service start against revocation. After revoke returns, no service may remain active.
execution='start-revoke-race'
gate issue "$execution" worker-fixture "$(next_deadline)" >/dev/null
(gate launch "$execution" worker-fixture > "$state_dir/race-launch.out" 2>&1) & launch_pid=$!
(gate revoke "$execution" > "$state_dir/race-revoke.out" 2>&1) & revoke_pid=$!
wait "$launch_pid" || true
wait "$revoke_pid" || true
unit="$(active_unit_for "$execution")"
units+=("$unit")
race_state="$(gate show "$execution" | python3 -c 'import json,sys; print(json.load(sys.stdin)["status"])')"
if [[ "$race_state" == closed ]]; then
  wait_inactive "$unit" "$(systemctl --user show "$unit" -p ControlGroup --value 2>/dev/null || true)" || fail 'race left an active resource group after closure'
elif [[ "$race_state" == manual_review ]]; then
  if systemctl --user is-active --quiet "$unit"; then fail 'manual review left a live service'; fi
else
  fail "unexpected race state: $race_state"
fi
if gate launch "$execution" worker-fixture >/dev/null 2>&1; then fail 'race allowed authorization replay'; fi
printf 'start_revoke_race=%s no_replay=pass\n' "$race_state"

# The absolute latest-start cutoff expires without creating an OS resource.
execution='latest-start-expired'
gate issue "$execution" worker-fixture "$(near_deadline)" >/dev/null
sleep 0.2
set +e
gate launch "$execution" worker-fixture >/dev/null 2>&1
deadline_status=$?
set -e
(( deadline_status == 21 )) || fail 'expired authorization did not fail its latest-start check'
[[ "$(gate show "$execution" | python3 -c 'import json,sys; print(json.load(sys.stdin)["status"])')" == closed ]] || fail 'expired authorization was not durably closed'
printf 'latest_start_deadline=pass no_resource_created=pass\n'

# A crash after durable consumption but before service creation is uncertain and cannot be retried.
execution='crash-after-consume'
gate issue "$execution" worker-fixture "$(next_deadline)" >/dev/null
set +e
QORKBOT_S4_CRASH_AFTER_CONSUME=1 gate launch "$execution" worker-fixture >/dev/null 2>&1
crash_status=$?
set -e
(( crash_status == 99 )) || fail 'crash injection did not occur after consuming the authorization'
[[ "$(gate show "$execution" | python3 -c 'import json,sys; print(json.load(sys.stdin)["status"])')" == consumed ]] || fail 'consumed launch intent was not durable'
if gate launch "$execution" worker-fixture >/dev/null 2>&1; then fail 'uncertain consumed launch was replayed'; fi
set +e
gate revoke "$execution" >/dev/null 2>&1
recovery_status=$?
set -e
(( recovery_status == 27 )) || fail 'uncertain consumed launch did not require manual review'
[[ "$(gate show "$execution" | python3 -c 'import json,sys; print(json.load(sys.stdin)["status"])')" == manual_review ]] || fail 'manual review state was not durable'
printf 'crash_after_consume=no_replay=pass recovery=manual_review\n'

printf '%s\n' 'S4 synthetic launch-gate probe passed; this probe does not release the production backend.'
