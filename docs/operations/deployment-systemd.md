# Linux systemd deployment reference

This reference deploys the Gateway as a dedicated Linux system service. It expects a Linux local filesystem for `/var/lib/qorkbot`, Node.js 26.13.0, pnpm 12.25.1 for building, and `flock` from util-linux. The current lock and Store implementation reject Windows and unverified/network filesystems. WSL development continues to edit the existing workspace; runtime data must stay on the Linux filesystem.

## Host preflight

Run the read-only preflight before installing. It checks the distribution, systemd, enforced AppArmor, `bubblewrap`/quota tooling, cgroup v2 delegation, linger and the user-manager bus for the service account, a local lockable data filesystem, and (when a workspace path is supplied) the ext4 project-quota prerequisites.

```bash
sudo bash deploy/linux/host-preflight.sh /var/lib/qorkbot
# After provisioning a Bot workspace:
sudo bash deploy/linux/host-preflight.sh /var/lib/qorkbot /var/lib/qorkbot/workspaces/demo-bot qorkbot
```

The script only reads host state apart from a temporary lock probe under the data directory, and exits non-zero on missing production capabilities. A WSL run fails the AppArmor and project-quota checks by design; use it to find target-host gaps, not as evidence that WSL satisfies them.

## Build a standalone release directory

Run this in a clean checkout at the pinned Node.js and pnpm versions:

```bash
pnpm install --frozen-lockfile
pnpm --filter @qorkbot/gateway build
release_dir="/tmp/qorkbot-gateway-$(date +%Y%m%d%H%M%S)"
pnpm --filter @qorkbot/gateway deploy --prod --legacy "$release_dir"
```

The legacy deploy mode copies the workspace `gateway-contracts` package into the deployment instead of leaving a dependency pointed at the source checkout. The command was exercised against the current workspace: the result contains `dist/main.js` and a private production `node_modules` tree. Use a new empty release target for every build; do not overwrite a release currently used by systemd.

Install the release and the service definition:

```bash
sudo useradd --system --home-dir /var/lib/qorkbot --create-home --shell /usr/sbin/nologin qorkbot
sudo install -d -o root -g root -m 0755 /opt/qorkbot/releases
sudo mv "$release_dir" /opt/qorkbot/releases/0.1.0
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

Provider readiness is a separate release gate from artifact startup. On 2026-12-16, the configured default `deepseek/deepseek-flash` smoke request returned HTTP 402 (billing), so the current local credentials are not evidence that the documented default can serve production traffic. A configured `cli-proxy-api/gpt-6-luna` passed one text smoke and one Native Read tool round trip, but that does not select it as the production default or establish account ownership, budget, availability, or an operational support path. Before deployment, the release owner must verify the intended production provider, model, credentials and spend limits with a successful smoke using the exact release configuration; do not copy the development default blindly.

Then verify and start the service:

```bash
sudo systemd-analyze verify /etc/systemd/system/qorkbot-gateway.service
sudo systemctl daemon-reload
sudo systemctl restart systemd-journald@qorkbot.service
sudo systemctl enable --now qorkbot-gateway.service
sudo systemctl status qorkbot-gateway.service
curl --fail http://127.0.0.1:4317/health/ready
```

The reference configuration keeps Heartbeat and native tools disabled and binds to loopback. The unit removes SysV IPC on exit, hides other users' process details, blocks namespace creation within the Gateway service, and prevents hostname changes. Supervisor identity verification requires the kernel boot ID under `/proc/sys`, so the unit retains access to that read-only information. Keep the Gateway bound to loopback unless a separately reviewed reverse proxy and authentication boundary are configured. Admin control remains on the protected Unix Socket under the data directory.

Ubuntu 26.04 systemd 259 accepted the current unit with `systemd-analyze verify`; `systemd-analyze security --offline=yes` reports exposure 2.8. This is a static unit review only. WSL reports AppArmor disabled, so it does not verify enforced host confinement or prove that a clean target installation and restart work.

## Reproducible acceptance smoke

`scripts/deploy-smoke.sh` exercises the release shape end to end on a disposable host: it starts a standalone release as an unprivileged account under the production systemd restrictions, provisions a real ext4 project quota on a loop image, waits for the `sandboxed_mutation` capability probe, admits a message over HTTP, and requires a real `write` tool call whose Execution Receipt is adopted and whose spool entry is deleted before checking the resulting file content. Run it as root from the repository root; it refuses to start if ports 14317/14318 are in use and removes its temporary units, mounts and directories on exit.

```bash
sudo env \
  QORKBOT_SMOKE_RELEASE=/opt/qorkbot/releases/0.1.0 \
  QORKBOT_SMOKE_USER=qorkbot \
  QORKBOT_SMOKE_NODE=/usr/bin/node \
  bash scripts/deploy-smoke.sh
```

The script defaults match the local WSL workspace (release under `/tmp`, user `qingxuanjun`, toolchain Node), so always set the variables above on a target host. Optional `QORKBOT_SMOKE_QUOTA_BYTES`, `QORKBOT_SMOKE_QUOTA_INODES` and `QORKBOT_SMOKE_QUOTA_IMAGE` adjust the disposable quota.

On 2026-12-16 this passed in WSL with `verified:true`, `workspaceQuotas.verified:true`, `tool_calls.write=succeeded`, `execution_instances.outcome=succeeded, effect_status=confirmed`, non-null `adopted_at`/`spool_deleted_at`, and `target.txt=after`. It is an acceptance aid, not a substitute for the target-host gates below.

Gateway stdout/stderr use the dedicated `qorkbot` journal namespace. Its configuration caps persistent and runtime journal stores at 32 MiB each, caps individual files at 4 MiB, preserves at most 14 days, and keeps at least 5 GiB free on the persistent journal filesystem. The Gateway unit also applies a per-service rate limit. On a clean install the journald instance is started by the unit's `LogNamespace=` dependency; restart it after changing its configuration. Read logs with `sudo journalctl --namespace=qorkbot -u qorkbot-gateway.service`.

## Stop and upgrade

For a manual offline upgrade, stop the service and verify it has exited before copying the data directory. Keep the stopped copy and the previous release as recovery inputs. Build and deploy to a new versioned release directory, atomically switch `/opt/qorkbot/current`, and start the service. Check systemd status, readiness, logs, database integrity, and Bot/job state before retiring the previous release or stopped data copy.

The Gateway has an Admin controlled quiescent backup with a versioned manifest, plus an offline staged Restore installer. Backup pauses dispatch and alert writes, waits for unresolved Runs, and captures SQLite, configuration, non-deleted Bot workspaces, and optional recovery evidence. Restore verifies and stages these components, migrates the database, rotates the Data Epoch, aborts queued Runs, and places historical owned nonterminal Runs in `manual_review`. It starts in Restore Quarantine with Client HTTP access blocked until an operator reviews Runs and performs an audited resume; previous targets remain for review and explicit cleanup. See [Backup operations](../../apps/gateway/docs/operations/backup.md) and the [C4 restore acceptance record](../../apps/gateway/docs/spikes/c4-backup-manifest.md).

These capabilities still need clean-host and physical cross-host acceptance. Backup detects workspace changes through source fingerprints but cannot lock arbitrary external writers, archives are not encrypted, and capability re-probing after Restore is incomplete. Restore fault injection does not cover every filesystem and SQLite boundary or host power loss. Backup retention is manually reviewed and pruned through audited Admin operations; it is not scheduled automatically. Schema rollback compatibility is not established; do not point an older binary at a database after a newer binary has migrated it without an explicit compatibility review.

## Current acceptance boundary

The deploy command and artifact layout have been checked in WSL. The standalone release started with the bundled Mock config and reached `/health/ready`; the unit syntax also passed `systemd-analyze verify` after substituting the actual Node and temporary release paths. A restricted `systemd-run` launch with a real ext4 project quota also completed an HTTP-admitted `write` with Receipt adoption and spool cleanup, as recorded above. The journald namespace configuration is a reference deployment asset and must be installed as shown above. A clean target install, systemd-managed restart, namespace-backed log retention on the target host, N-to-N-1 migration, restricted-mode operation, and production restore have not been accepted by this WSL artifact check.
