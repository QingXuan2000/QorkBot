# Gateway Backup Operations

## Create a backup

The local Admin Socket creates a new, private backup directory. Its parent directory must already exist, and the destination must be outside the Gateway Data Directory and must not exist yet.

```sh
pnpm admin "$SOCKET" backup "$HOME/qorkbot-backups/backup-$(date -u +%Y%m%dT%H%M%SZ)"
```

The command pauses Scheduler dispatch and system Admission, waits up to 30 seconds for active or unresolved Runs to reach a quiescent boundary, then copies the configured YAML file, each non-deleted Bot workspace, optional `dataDir/evidence`, and a consistent SQLite snapshot. It writes and re-verifies `backup-manifest.json` before restoring the previous system mode. A different quiescence wait can be supplied in milliseconds, from 100 through 120000:

```sh
pnpm admin "$SOCKET" backup "$HOME/qorkbot-backups/manual-001" 60000
```

The backup root is mode `0700`; the copied YAML and workspace mapping are mode `0600`. The configuration keeps credential environment variable names, but secret environment values are not copied. Re-provision those variables on the restore host. Workspace file permission bits are preserved under the private backup root.

The manifest records payload paths, roles, lengths and SHA-256 digests, application/schema versions and Data Epoch. Verification checks the exact file inventory, SQLite integrity and foreign keys, Store Ownership invariants, schema version, and Data Epoch. The SQLite copy is normalized to DELETE journal mode so verification does not add WAL sidecar files.

## Review backup retention

The retention policy keeps the newest `retention.backups.keep_last` backups (7 by default), plus any backup referenced by successful Restore audit records. `retention.enabled` can disable planning and cleanup. New backups record their ID, absolute destination, creation time, Data Epoch and a manifest fingerprint in the Gateway audit log. Older archives created before this audit record was added, malformed folders, and manifests that no longer match their audit metadata are preserved.

Plan against one directory containing backup subdirectories. The plan reads only validated manifest metadata and never deletes files:

```sh
pnpm admin "$SOCKET" plan-backup-retention "$HOME/qorkbot-backups"
```

Review the listed `eligible` IDs. Then pause Gateway system work and prune one explicitly selected archive at a time, providing an audit reason:

```sh
pnpm admin "$SOCKET" pause-system
pnpm admin "$SOCKET" prune-backup "$HOME/qorkbot-backups" <backup-id> "Reviewed retention plan; keep the seven newest verified backups."
```

Pruning refuses the Data Directory, symlinked roots, unknown folders, protected Restore references, archives among the newest seven, missing or mismatched creation-audit references, and unverified payloads. It fully verifies the selected archive including SQLite before removal. One archive per request is removed, with a bound of 200,000 payload files and 8 GiB; larger archives remain for offline handling. The request audit is committed before removal; the outcome is recorded afterward. Backup archives require this explicit local Admin operation; the Gateway does not automatically delete them. The periodic Store retention task for events and settled Job Runs is described in [Retention](retention.md).

## Interrupted backup

An external intent file is written before the backup destination is created. If Gateway restarts while the intent exists, it starts paused, leaves queued work undispatched, and exposes the intent through `pnpm admin "$SOCKET" ops-status`. Normal Admin mutations and HTTP writes remain blocked until the intent is resolved.

If the backup directory contains a complete, verified manifest whose backup ID matches the intent, keep the backup and resume Gateway:

```sh
pnpm admin "$SOCKET" recover-backup <backup-id> keep
```

Discard an incomplete backup directory only when its recorded device and inode still match:

```sh
pnpm admin "$SOCKET" recover-backup <backup-id> discard
```

If the intent predates destination identity recording, `discard` clears the intent but preserves any destination directory it cannot prove it created. Inspect and remove that directory manually if appropriate.

These commands resolve a backup operation interrupted during creation.

## Install a backup offline

Stop the Gateway service/process first. The installer uses the same exclusive Data Directory lock as Gateway and refuses to proceed while any Gateway instance owns it. Run it from the project root on the Linux/WSL host that will operate the restored Data Directory:

```sh
pnpm restore "$HOME/qorkbot-backups/backup-20261210T120000Z"
```

The installer verifies the complete manifest and SQLite snapshot before changing targets. It requires the archived default provider and Data Directory to match the active configuration, so a restore cannot silently replace the configured `deepseek` default. It stages the database, configured YAML, each mapped Bot workspace, and recovery evidence beside their target paths, then records each atomic replacement in `admin/restore-state.json`. Existing target paths and SQLite `-wal`/`-shm` sidecars are retained as sibling `*.qorkbot-restore-<backup-id>.previous` paths. Keep those paths until the restored system has been reviewed and accepted.

The restored database receives a new Data Epoch and paused system mode. Queued historical Runs become `aborted`; active/recovering Runs become `manual_review`. Terminal history, idempotency records, and Job deduplication data remain in the restored database. No historical Run is automatically replayed. By default, Workspace targets use the archived absolute paths. To relocate them on another host, pass an existing real directory outside the Data Directory and backup; each Bot maps to `<workspace-root>/<bot-id>`, and the restored Bot database paths are updated in the staged SQLite copy:

```sh
pnpm restore "$HOME/qorkbot-backups/backup-20261210T120000Z" --workspace-root "$HOME/qorkbot-workspaces/restored"
```

The target root and its parent chain must not contain symlinks. Existing target directories are preserved as `.previous` paths. If installation is interrupted, resume with the same backup and the same `--workspace-root` value so the operation journal matches the planned target paths.

If the installer is interrupted, Gateway refuses to open the Data Directory while the journal says `installing`. Run `pnpm restore` with the same verified backup and same configuration again; it reconciles a rename that completed just before interruption and resumes only when journal paths and inode identities match. After installation, start Gateway; it detects Restore Quarantine and keeps Client HTTP unavailable. Admin Socket status and the historical Run list remain available:

```sh
pnpm admin "$SOCKET" ops-status
pnpm admin "$SOCKET" restore-runs
```

Review unresolved provider/tool outcomes and any possible external effects for each listed Run. Explicitly abandon each Run only after that review; abandonment prevents replay but does not prove that an external side effect did not occur:

```sh
pnpm admin "$SOCKET" resolve-restore-run <run-id>
```

When every historical nonterminal Run has an audited disposition, authorize leaving quarantine:

```sh
pnpm admin "$SOCKET" resume-restore
```

This archives the completed Restore journal under `admin/restore-completed-<backup-id>.json` and resumes the paused Gateway. General external capability re-probing and automatic backup archive retention are not implemented, so C4/C6 release acceptance remains open.

After an operator has reviewed and accepted the restored system, preserved pre-restore paths can be removed through the local Admin Socket. Pause the system first, verify the Restore completion record and audit trail, then provide the Restore backup ID and a reason of at least 10 characters:

```sh
pnpm admin "$SOCKET" pause-system
pnpm admin "$SOCKET" cleanup-restore-previous <backup-id> "Reviewed and accepted the restored system."
```

The cleanup verifies the archived Restore journal and successful `restore.resume` audit reference, rejects active Restore Quarantine, checks every previous path against its journaled device/inode and expected sibling name, and records requested/result decisions in the SQLite audit log. Each path is limited to 200,000 entries and 8 GiB; symlinks, special files, mismatched identities and paths beyond those bounds are retained for offline review. The completed Restore journal remains as evidence. This command cleans paths from one accepted Restore only; it does not prune backup archives or replace the periodic Store retention task.

## Evidence and limits

The current acceptance evidence is [the C4 backup probe](../spikes/c4-backup-manifest.md). Backup creation checks source fingerprints before and after copying and rejects detected changes. It does not lock arbitrary external editors or prove that no external writer changed a source and restored it between observations. Restore State makes interrupted multi-path installation resumable; manual Run disposition, controlled quarantine exit and explicit previous-path cleanup are audited through Admin Socket. Do not treat this slice as full C4 release acceptance until capability re-probing, backup archive retention, and broader fault-injection acceptance are complete.
