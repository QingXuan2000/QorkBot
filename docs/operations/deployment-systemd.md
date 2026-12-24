# Linux systemd deployment reference

This reference deploys the Gateway as a dedicated Linux system service. It expects a Linux local filesystem for `/var/lib/qorkbot`, Node.js 26.13.0, pnpm 12.25.1 for building, and `flock` from util-linux. The current lock and Store implementation reject Windows and unverified/network filesystems. WSL development continues to edit the existing workspace; runtime data must stay on the Linux filesystem.

## Host preflight

Install AppArmor and its parser on the target host. Install the Gateway profile before running preflight or starting the service:

```bash
sudo install -o root -g root -m 0644 deploy/apparmor/qorkbot-gateway /etc/apparmor.d/qorkbot-gateway
sudo apparmor_parser -r /etc/apparmor.d/qorkbot-gateway
```

The systemd unit requires `qorkbot-gateway` and preflight checks that it is loaded in enforce mode. Keep the profile installed under `/etc/apparmor.d` for boot. The profile covers the Gateway service and its inherited processes; systemd user units run under the user manager and retain their separate sandbox boundaries. If Node or data paths differ from the reference paths, update the profile and unit together. Review AppArmor denials on the target host before changing policy.

The unit also checks AppArmor availability and the profile's enforce mode before starting Gateway. A host that cannot expose the profile list to the service manager must be corrected before startup.

Run the read-only preflight before installing. It checks the distribution, systemd, enforced AppArmor, `bubblewrap`/quota tooling, cgroup v2 delegation, linger and the user-manager bus for the service account, a local lockable data filesystem, and (when a workspace path is supplied) the ext4 project-quota prerequisites.

```bash
sudo bash deploy/linux/host-preflight.sh /var/lib/qorkbot
# After provisioning a Bot workspace:
sudo bash deploy/linux/host-preflight.sh /var/lib/qorkbot /var/lib/qorkbot/workspaces/demo-bot qorkbot
```

The script only reads host state apart from a temporary lock probe under the data directory, and exits non-zero on missing production capabilities. A WSL run fails the AppArmor and project-quota checks by design; use it to find target-host gaps, not as evidence that WSL satisfies them.

## Build a standalone release directory

Before a planned upgrade, use the local Admin socket to drain work:

```bash
sudo -u qorkbot node scripts/admin-cli.mjs /var/lib/qorkbot/admin/control.sock drain-system 120000
```

The command persists paused mode, stops scheduling, and waits for owned or unresolved Runs. Proceed with a stop only after `quiescent: true`. A timeout leaves the system paused; review remaining Runs through `ops-status` and recovery tools. After the upgrade, use `resume-system` when the release is ready. Drain does not terminate executions or prove external resource closure.

Run this in a clean Linux checkout at the pinned Node.js and pnpm versions, with Rust and Cargo installed. The build host must match the target architecture and have a compatible libc:

```bash
pnpm install --frozen-lockfile
release_dir="/tmp/qorkbot-gateway-$(date +%Y%m%d%H%M%S)"
node scripts/assemble-gateway-release.mjs "$release_dir"
```

The assembly command rebuilds the native engine and binding, builds Gateway, deploys production dependencies and copies administrative tools and deployment assets into `ops/`. It requires a clean checkout and a new destination outside the checkout. A failed assembly may leave an incomplete directory; discard it before retrying. Use a new release target for every build; do not overwrite a release currently used by systemd.

### Sign and verify the release

Build from a clean checkout. Keep the Ed25519 signing key outside the release and distribute the trusted public key to deployment hosts through a separate channel. On the build host:

```bash
# Copy first so permission changes cannot affect hardlinked pnpm store files.
private_stage=$(mktemp -d)
mkdir "$private_stage/release"
cp -a --reflink=auto "$release_dir/." "$private_stage/release/"
release_dir="$private_stage/release"
chmod -R go-w "$release_dir"
node scripts/release-manifest.mjs create "$release_dir" /secure/release-signing.pem "$(git rev-parse HEAD)"
```

On the deployment host, use the trusted copy of the verifier and public key. Copy the release into a new root controlled directory and verify that installed copy before activating it:

```bash
sudo install -d -o root -g root -m 0755 /opt/qorkbot/releases
stage=$(sudo mktemp -d /opt/qorkbot/releases/.stage.XXXXXX)
sudo mkdir "$stage/release"
sudo cp -a "$release_dir/." "$stage/release/"
sudo chown -hR root:root "$stage/release"
sudo node /usr/local/libexec/qorkbot-release-manifest.mjs verify "$stage/release" /etc/qorkbot-release-public.pem
```

Proceed only after verification succeeds. The verifier and public key must already be installed by an administrator from trusted sources. Move the verified directory to a new version path:

```bash
sudo test ! -e /opt/qorkbot/releases/0.1.0 && sudo mv -T "$stage/release" /opt/qorkbot/releases/0.1.0
```

Verification checks the signature, file hashes, modes, directory inventory and internal symlink targets. Install releases owned by root with no write access for `qorkbot`. Keep the verifier and public key under administrator control. The manifest records the supplied revision; it does not independently establish the build's source provenance.

Install the release and the service definition:

```bash
sudo useradd --system --home-dir /var/lib/qorkbot --create-home --shell /usr/sbin/nologin qorkbot
sudo ln -s /opt/qorkbot/releases/0.1.0 /opt/qorkbot/current
sudo install -d -o root -g qorkbot -m 0750 /etc/qorkbot
sudo install -d -o qorkbot -g qorkbot -m 0700 /var/lib/qorkbot
sudo install -o root -g qorkbot -m 0640 deploy/config.production.yaml.example /etc/qorkbot/config.yaml
sudo install -o root -g qorkbot -m 0640 /dev/null /etc/qorkbot/gateway.env
sudoedit /etc/qorkbot/gateway.env
sudo install -o root -g root -m 0644 deploy/systemd/qorkbot-gateway.service /etc/systemd/system/qorkbot-gateway.service
sudo install -o root -g root -m 0644 deploy/systemd/qorkbot-journald.conf /etc/systemd/journald@qorkbot.conf
```

The tracked template starts with `default_provider: deepseek`, matching the project default. If another production Provider is selected, update `/etc/qorkbot/config.yaml` to its reviewed API mode, model, and `key_env`. Keep the YAML secret-free. Put only the matching credential in `/etc/qorkbot/gateway.env` using systemd EnvironmentFile syntax (`NAME=value`); do not use shell `export` statements. The file is created as `root:qorkbot` mode `0640`. Set `/usr/bin/node` in the unit to the absolute path of Node.js 26.13.0 on the target host. Create Bot workspaces beneath `/var/lib/qorkbot/workspaces` so the service's filesystem restrictions allow the dedicated account to access them.

Native execution uses the dedicated account's systemd user manager to create transient sandbox units. Before enabling native tools, enable lingering and configure the runtime bus path for that account. The service exposes `/run/user` read only and keeps home directories hidden. User runtime directories retain their normal ownership and access permissions. The unit sets `TMPDIR` to the data directory so isolation probes can share their temporary workspace with the user manager despite `PrivateTmp`. Keep this path on the local filesystem and accessible to the service account.

```bash
qorkbot_uid=$(id -u qorkbot)
sudo loginctl enable-linger qorkbot
sudo systemctl start "user@${qorkbot_uid}.service"
printf 'XDG_RUNTIME_DIR=/run/user/%s\nDBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/%s/bus\n' "$qorkbot_uid" "$qorkbot_uid" | sudo tee /etc/qorkbot/runtime.env >/dev/null
sudo chown root:qorkbot /etc/qorkbot/runtime.env
sudo chmod 0640 /etc/qorkbot/runtime.env
sudo -u qorkbot env XDG_RUNTIME_DIR="/run/user/$qorkbot_uid" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$qorkbot_uid/bus" systemctl --user show --property=Version --value
```

Install `bubblewrap` and ensure the user manager has the required cgroup controllers. The Gateway's isolation probe checks the actual transient units and disables native capabilities when verification fails. Mutation also requires the workspace quota provisioning described in [Linux workspace project quotas](../../deploy/linux/workspace-project-quota.md).

### Enable native execution on a new installation

Start with `tools.mode: disabled` as in the reference configuration. Create an empty workspace owned by `qorkbot` on the prepared ext4 filesystem. Provision its quota using the canonical path and a unique project ID as described in the quota guide. Create the Bot with the same ID and path through the protected Admin socket:

```bash
sudo -u qorkbot node scripts/admin-cli.mjs /var/lib/qorkbot/admin/control.sock \
  create-bot demo-bot 'Demo Bot' /var/lib/qorkbot/workspaces/demo-bot deepseek/deepseek-flash
```

Run the CLI from the source checkout with a model configured on the selected Provider. Use the target Node.js path if it is not on the service account's PATH.

After provisioning all enabled Bots, set `tools.mode: sandboxed_mutation` in `/etc/qorkbot/config.yaml` and restart `qorkbot-gateway.service`. Inspect the startup journal for `gateway.capability.probe` and confirm the mutation capability and workspace quotas are verified. The Gateway disables mutation when the probe fails. Repeat quota provisioning for new Bots before restarting into mutation mode; the startup probe checks the enabled Bots.

When the configured native mode cannot be verified, `/health/ready` returns 503 with `capabilityStatus: unavailable`, and the Gateway persists paused mode to block new Admissions and Claims in the Writer. The local Admin socket remains available for diagnosis. Correct the reported probe failure and restart the service to recheck the configured mode. If the system remains paused after a successful restart, use `resume-system` to reopen it.

The native capability probe also checks loaded `qorkbot-exec-*.service` units in the service account's systemd user manager against the execution registry. Unregistered units and units still active after their execution was closed disable native capabilities at startup. Admin `ops-status` reports the same scoped observation. Investigate findings before stopping a unit or restarting the Gateway. An unavailable user manager also disables native capabilities. This inventory covers loaded execution units only; signed execution evidence is still required for closure, and unrelated host processes are outside its scope.

While native tools are configured, Gateway repeats the inventory every 30 seconds. An unavailable inventory or an unexpected unit pauses the system and closes readiness. Investigate the logged finding, repair the host, restart Gateway, and resume the paused system explicitly.

Provider readiness is a separate release gate from artifact startup. On 2026-12-16, the configured default `deepseek/deepseek-flash` smoke request returned HTTP 402 (billing), so the current local credentials are not evidence that the documented default can serve production traffic. A configured `cli-proxy-api/gpt-6-luna` passed one text smoke and one Native Read tool round trip, but that does not select it as the production default or establish account ownership, budget, availability, or an operational support path. Before deployment, the release owner must verify the intended production provider, model, credentials and spend limits with a successful smoke using the exact release configuration; do not copy the development default blindly.

Set `MODEL_MAX_RESERVATION_MICROS` in `gateway.env` to the maximum USD reservation per remote attempt. Set `MODEL_MONTHLY_RESERVATION_LIMIT_MICROS` to the allowed total reservations per UTC calendar month. Each attempt, including failover, consumes its reservation even if it fails; the counter survives history cleanup. This limits reserved amounts, not actual provider invoices. Set per-attempt reservations to cover the maximum expected cost and use the provider's own spending controls for an invoice ceiling. If the monthly setting is omitted, no operational monthly limit is enforced. Migration initializes counters from retained attempts; older deleted attempts cannot be reconstructed.

The production systemd unit sets `QORKBOT_REQUIRE_PRODUCTION_BUDGET=1`. With remote providers enabled, startup requires a monthly limit at least as large as one attempt reservation. Set both values in `gateway.env` before starting the service.

Then verify and start the service:

```bash
sudo systemd-analyze verify /etc/systemd/system/qorkbot-gateway.service
sudo systemctl daemon-reload
sudo systemctl restart systemd-journald@qorkbot.service
sudo systemctl enable --now qorkbot-gateway.service
sudo systemctl status qorkbot-gateway.service
curl --fail http://127.0.0.1:4317/health/ready
```

### Provision client access

After creating a Bot, issue a scoped client key through the local Admin socket:

```bash
sudo -u qorkbot node /opt/qorkbot/current/ops/admin-cli.mjs \
  /var/lib/qorkbot/admin/control.sock issue-key client-app client demo-bot
```

The response contains the bearer key once. Transfer it to the client's secret store and avoid recording the output in logs or shell transcripts. Use `keys` and `revoke-key` to manage its lifecycle. Keep the HTTP listener on loopback until a separately configured TLS proxy and access boundary are in place.

The reference configuration keeps Heartbeat and native tools disabled and binds to loopback. The unit removes SysV IPC on exit, hides other users' process details, blocks namespace creation within the Gateway service, and prevents hostname changes. Supervisor identity verification requires the kernel boot ID under `/proc/sys`, so the unit retains access to that read-only information. Keep the Gateway bound to loopback unless a separately reviewed reverse proxy and authentication boundary are configured. Admin control remains on the protected Unix Socket under the data directory.

Ubuntu 26.04 systemd 259 accepted the current unit with `systemd-analyze verify`; `systemd-analyze security --offline=yes` reports exposure 2.8. This is a static unit review only. WSL reports AppArmor disabled, so it does not verify enforced host confinement or prove that a clean target installation and restart work.

## Reproducible acceptance smoke

`scripts/deploy-smoke.sh` exercises the release shape end to end on a disposable host: it starts a standalone release as an unprivileged account under the production systemd restrictions, provisions a real ext4 project quota on a loop image, waits for the `sandboxed_mutation` capability probe, admits a message over HTTP, and requires a real `write` tool call whose Execution Receipt is adopted and whose spool entry is deleted before checking the resulting file content. Run it as root from the repository root; it refuses to start if ports 14317/14318 are in use and removes its temporary units, mounts and directories on exit.

```bash
sudo env \
  QORKBOT_SMOKE_RELEASE=/opt/qorkbot/releases/0.1.0 \
  QORKBOT_SMOKE_PUBLIC_KEY=/etc/qorkbot/release.pub \
  QORKBOT_SMOKE_REVISION="$(git rev-parse HEAD)" \
  QORKBOT_SMOKE_USER=qorkbot \
  QORKBOT_SMOKE_NODE=/usr/bin/node \
  bash scripts/deploy-smoke.sh
```

All five inputs are required. Use the intended signed revision and the Node version pinned in .node-version. The copied release is verified before startup. Optional `QORKBOT_SMOKE_QUOTA_BYTES`, `QORKBOT_SMOKE_QUOTA_INODES` and `QORKBOT_SMOKE_QUOTA_IMAGE` adjust the disposable quota.

On 2026-12-16 this passed in WSL with `verified:true`, `workspaceQuotas.verified:true`, `tool_calls.write=succeeded`, `execution_instances.outcome=succeeded, effect_status=confirmed`, non-null `adopted_at`/`spool_deleted_at`, and `target.txt=after`. It is an acceptance aid, not a substitute for the target-host gates below.

Gateway stdout/stderr use the dedicated `qorkbot` journal namespace. Its configuration caps persistent and runtime journal stores at 32 MiB each, caps individual files at 4 MiB, preserves at most 14 days, and keeps at least 5 GiB free on the persistent journal filesystem. The Gateway unit also applies a per-service rate limit. On a clean install the journald instance is started by the unit's `LogNamespace=` dependency; restart it after changing its configuration. Read logs with `sudo journalctl --namespace=qorkbot -u qorkbot-gateway.service`.

## Stop and upgrade

For a manual offline upgrade, stop the service and verify it has exited before copying the data directory. Keep the stopped copy and the previous release as recovery inputs. Build and deploy to a new versioned release directory, atomically switch `/opt/qorkbot/current`, and start the service. Check systemd status, readiness, logs, database integrity, and Bot/job state before retiring the previous release or stopped data copy.

The Gateway has an Admin controlled quiescent backup with a versioned manifest, plus an offline staged Restore installer. Backup pauses dispatch and alert writes, waits for unresolved Runs, and captures SQLite, configuration, non-deleted Bot workspaces, and optional recovery evidence. Restore verifies and stages these components, migrates the database, rotates the Data Epoch, aborts queued Runs, and places historical owned nonterminal Runs in `manual_review`. It starts in Restore Quarantine with Client HTTP access blocked until an operator reviews Runs and performs an audited resume; previous targets remain for review and explicit cleanup. See [Backup operations](../../apps/gateway/docs/operations/backup.md) and the [C4 restore acceptance record](../../apps/gateway/docs/spikes/c4-backup-manifest.md).

These capabilities still need clean-host and physical cross-host acceptance. Backup detects workspace changes through source fingerprints but cannot lock arbitrary external writers, archives are not encrypted, and capability re-probing after Restore is incomplete. Restore fault injection does not cover every filesystem and SQLite boundary or host power loss. Backup retention is manually reviewed and pruned through audited Admin operations; it is not scheduled automatically. Schema rollback compatibility is not established; do not point an older binary at a database after a newer binary has migrated it without an explicit compatibility review.

## Current acceptance boundary

The deploy command and artifact layout have been checked in WSL. The standalone release started with the bundled Mock config and reached `/health/ready`; the unit syntax also passed `systemd-analyze verify` after substituting the actual Node and temporary release paths. A restricted `systemd-run` launch with a real ext4 project quota also completed an HTTP-admitted `write` with Receipt adoption and spool cleanup, as recorded above. The journald namespace configuration is a reference deployment asset and must be installed as shown above. A clean target install, systemd-managed restart, namespace-backed log retention on the target host, N-to-N-1 migration, restricted-mode operation, and production restore have not been accepted by this WSL artifact check.
