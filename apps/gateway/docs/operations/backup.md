# Gateway Backup Operations

Set RELEASE to the absolute installed release path and SOCKET to the local Admin socket path before running these commands. For example, RELEASE=/opt/qorkbot/current and SOCKET=/var/lib/qorkbot/admin/control.sock.

## Create a backup

The local Admin Socket creates a new, private backup directory. Its parent directory must already exist, and the destination must be outside the Gateway Data Directory and must not exist yet.

```sh
node "$RELEASE/ops/admin-cli.mjs" "$SOCKET" backup "$HOME/qorkbot-backups/backup-$(date -u +%Y%m%dT%H%M%SZ)"
```

The command pauses Scheduler dispatch and system Admission, waits up to 30 seconds for active or unresolved Runs to reach a quiescent boundary, then copies the configured YAML file, each non-deleted Bot workspace, optional `dataDir/evidence`, and a consistent SQLite snapshot. It writes and re-verifies `backup-manifest.json` before restoring the previous system mode. A different quiescence wait can be supplied in milliseconds, from 100 through 120000:

```sh
node "$RELEASE/ops/admin-cli.mjs" "$SOCKET" backup "$HOME/qorkbot-backups/manual-001" 60000
```

The backup root is mode `0700`; the copied YAML and workspace mapping are mode `0600`. The configuration keeps credential environment variable names, but secret environment values are not copied. Re-provision those variables on the restore host. Workspace file permission bits are preserved under the private backup root.

The manifest records payload paths, roles, lengths and SHA-256 digests, application/schema versions and Data Epoch. Verification checks the exact file inventory, SQLite integrity and foreign keys, Store Ownership invariants, schema version, and Data Epoch. The SQLite copy is normalized to DELETE journal mode so verification does not add WAL sidecar files.

## Encrypt an offline copy

Keep backup directories and intermediate archives in a private location. The offline utility encrypts a file with AES-256-GCM and a fresh nonce. It requires a private file containing exactly 32 random key bytes. Store the key separately from the archive and arrange a recoverable copy through your key management process. Never put the key in the archive.

```sh
umask 077
# Generate once in a protected key location; reuse the managed key for later backups.
openssl rand -out /secure/backup.key 32
tar -C /private/backups -cf /private/backup.tar backup-001
node "$RELEASE/ops/backup-crypto.mjs" encrypt /secure/backup.key /private/backup.tar /private/backup.qbk
```

On the recovery host, decrypt into a private directory before extracting the trusted archive. The utility publishes the destination only after authentication succeeds and refuses to overwrite existing files:

```sh
node "$RELEASE/ops/backup-crypto.mjs" decrypt /secure/backup.key /private/backup.qbk /private/restore.tar
tar -C /private/recovery -xf /private/restore.tar
```

Use the extracted backup directory with the offline Restore installer below. The installer independently verifies its manifest. Remove plaintext intermediates according to your storage policy. A process crash can leave a private `.qorkbot-crypto-*.tmp` file beside the destination; inspect and remove it after confirming no utility is running. The utility supports files up to 60 GiB and does not manage keys or automatically encrypt Gateway-created directories.

## Review backup retention

The retention policy keeps the newest `retention.backups.keep_last` backups (7 by default), plus any backup referenced by successful Restore audit records. `retention.enabled` can disable planning and cleanup. New backups record their ID, absolute destination, creation time, Data Epoch and a manifest fingerprint in the Gateway audit log. Older archives created before this audit record was added, malformed folders, and manifests that no longer match their audit metadata are preserved.

Plan against one directory containing backup subdirectories. The plan reads only validated manifest metadata and never deletes files:

```sh
node "$RELEASE/ops/admin-cli.mjs" "$SOCKET" plan-backup-retention "$HOME/qorkbot-backups"
```

Review the listed `eligible` IDs. Then pause Gateway system work and prune one explicitly selected archive at a time, providing an audit reason:

```sh
node "$RELEASE/ops/admin-cli.mjs" "$SOCKET" pause-system
node "$RELEASE/ops/admin-cli.mjs" "$SOCKET" prune-backup "$HOME/qorkbot-backups" <backup-id> "Reviewed retention plan; keep the seven newest verified backups."
```

Pruning refuses the Data Directory, symlinked roots, unknown folders, protected Restore references, archives among the newest seven, missing or mismatched creation-audit references, and unverified payloads. It fully verifies the selected archive including SQLite before removal. One archive per request is removed, with a bound of 200,000 payload files and 8 GiB; larger archives remain for offline handling. The request audit is committed before removal; the outcome is recorded afterward. Backup archives require this explicit local Admin operation; the Gateway does not automatically delete them. The periodic Store retention task for events and settled Job Runs is described in [Retention](retention.md).

## Interrupted backup

An external intent file is written before the backup destination is created. If Gateway restarts while the intent exists, it starts paused, leaves queued work undispatched, and exposes the intent through `node "$RELEASE/ops/admin-cli.mjs" "$SOCKET" ops-status`. Normal Admin mutations and HTTP writes remain blocked until the intent is resolved.

If the backup directory contains a complete, verified manifest whose backup ID matches the intent, keep the backup and resume Gateway:

```sh
node "$RELEASE/ops/admin-cli.mjs" "$SOCKET" recover-backup <backup-id> keep
```

Discard an incomplete backup directory only when its recorded device and inode still match:

```sh
node "$RELEASE/ops/admin-cli.mjs" "$SOCKET" recover-backup <backup-id> discard
```

If the intent predates destination identity recording, `discard` clears the intent but preserves any destination directory it cannot prove it created. Inspect and remove that directory manually if appropriate.

These commands resolve a backup operation interrupted during creation.

## Install a backup offline

Stop the Gateway service/process first. The installer uses the same exclusive Data Directory lock as Gateway and refuses to proceed while any Gateway instance owns it. Run the release installer as the Gateway service account on the Linux host that will operate the restored Data Directory. Set QORKBOT_CONFIG and QORKBOT_DATA_DIR to the same values as the service:

```sh
node "$RELEASE/dist/restore-cli.js" "$HOME/qorkbot-backups/backup-20261210T120000Z"
```

The installer verifies the complete manifest and SQLite snapshot before changing targets. It requires the archived default provider and Data Directory to match the active configuration, so a restore cannot silently replace the configured `deepseek` default. It stages the database, configured YAML, each mapped Bot workspace, and recovery evidence beside their target paths, then records each atomic replacement in `admin/restore-state.json`. Existing target paths and SQLite `-wal`/`-shm` sidecars are retained as sibling `*.qorkbot-restore-<backup-id>.previous` paths. Keep those paths until the restored system has been reviewed and accepted.

The restored database receives a new Data Epoch and paused system mode. Queued historical Runs become `aborted`; active/recovering Runs become `manual_review`. Terminal history, idempotency records, and Job deduplication data remain in the restored database. No historical Run is automatically replayed. By default, Workspace targets use the archived absolute paths. To relocate them on another host, pass an existing real directory outside the backup, either under the Data Directory's `workspaces` directory or outside the Data Directory; each Bot maps to `<workspace-root>/<bot-id>`, and the restored Bot database paths are updated in the staged SQLite copy:

```sh
node "$RELEASE/dist/restore-cli.js" "$HOME/qorkbot-backups/backup-20261210T120000Z" --workspace-root "$HOME/qorkbot-workspaces/restored"
```

The target root and its parent chain must not contain symlinks. Existing target directories are preserved as `.previous` paths. If installation is interrupted, resume with the same backup and the same `--workspace-root` value so the operation journal matches the planned target paths.

### Restore a mutation profile

For `sandboxed_mutation`, prepare the destination project quota and a staging directory for each Bot before starting the installer. Provision the final canonical workspace path in `/etc/qorkbot/project-quotas.tsv` using the [quota guide](../../../../deploy/linux/workspace-project-quota.md). On a new host, create and provision an empty final directory first. Use the backup ID from `backup-manifest.json` and the same project ID as the registry entry to prepare the sibling stage as root:

```sh
# Set these to the verified backup ID, Bot ID, final path, and registered project ID.
component="workspace-$(printf '%s' "$bot_id" | sha256sum | cut -c1-24)"
stage="$(dirname "$workspace_path")/.$component.qorkbot-restore-$backup_id.stage"
sudo install -d -o qorkbot -g qorkbot -m 0700 "$stage"
sudo chattr -p "$project_id" +P "$stage"
```

The installer checks the stage against the final path's trusted quota entry before copying, retains the stage's project ID during retries, and verifies the installed workspace. The stage and previous workspace share the project limit: ensure enough quota and disk space for both copies. The installer requires an empty stage before copying. If interrupted during copying, inspect the partial stage and remove its contents manually after confirming their origin; keep the directory and its project attributes. A journaled complete stage is checked against the backup before reuse. The installer uses the Data Directory owner for restored service files and preserves the existing configuration file's ownership and permissions. Ensure the Data Directory is owned by the Gateway service account before restoring.

If the installer is interrupted, Gateway refuses to open the Data Directory while the journal says `installing`. Run the release restore CLI with the same verified backup and same configuration again; it reconciles a rename that completed just before interruption and resumes only when journal paths and inode identities match. After installation, start Gateway; it detects Restore Quarantine and keeps Client HTTP unavailable. Admin Socket status and the historical Run list remain available:

```sh
node "$RELEASE/ops/admin-cli.mjs" "$SOCKET" ops-status
node "$RELEASE/ops/admin-cli.mjs" "$SOCKET" restore-runs
```

Review unresolved provider/tool outcomes and any possible external effects for each listed Run. Explicitly abandon each Run only after that review; abandonment prevents replay but does not prove that an external side effect did not occur:

```sh
node "$RELEASE/ops/admin-cli.mjs" "$SOCKET" resolve-restore-run <run-id>
```

When every historical nonterminal Run has an audited disposition, authorize leaving quarantine:

```sh
node "$RELEASE/ops/admin-cli.mjs" "$SOCKET" resume-restore
```

Before resuming a native profile, Gateway repeats the isolation, control plane capacity, enabled Bot quota (for mutation), and scoped systemd execution unit inventory checks. A failed check keeps the Gateway in quarantine; inspect `gateway.restore.capabilities_unverified` in the log, repair the host or workspace configuration, and restart if the native capability was disabled at startup. These checks do not verify unrelated external resources or Provider availability.

Successful resume archives the completed Restore journal under `admin/restore-completed-<backup-id>.json` and resumes the paused Gateway. Backup retention still requires explicit local Admin pruning.

After an operator has reviewed and accepted the restored system, preserved pre-restore paths can be removed through the local Admin Socket. Pause the system first, verify the Restore completion record and audit trail, then provide the Restore backup ID and a reason of at least 10 characters:

```sh
node "$RELEASE/ops/admin-cli.mjs" "$SOCKET" pause-system
node "$RELEASE/ops/admin-cli.mjs" "$SOCKET" cleanup-restore-previous <backup-id> "Reviewed and accepted the restored system."
```

The cleanup verifies the archived Restore journal and successful `restore.resume` audit reference, rejects active Restore Quarantine, checks every previous path against its journaled device/inode and expected sibling name, and records requested/result decisions in the SQLite audit log. Each path is limited to 200,000 entries and 8 GiB; symlinks, special files, mismatched identities and paths beyond those bounds are retained for offline review. The completed Restore journal remains as evidence. This command cleans paths from one accepted Restore only; it does not prune backup archives or replace the periodic Store retention task.

## Evidence and limits

The current acceptance evidence is [the C4 backup probe](../spikes/c4-backup-manifest.md). Backup creation checks source fingerprints before and after copying and rejects detected changes. It does not lock arbitrary external editors or prove that no external writer changed a source and restored it between observations. Restore State makes interrupted multi-path installation resumable; manual Run disposition, controlled quarantine exit and explicit previous-path cleanup are audited through Admin Socket. Do not treat this slice as full C4 release acceptance until capability re-probing, backup archive retention, and broader fault-injection acceptance are complete.
