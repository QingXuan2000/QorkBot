# C4 Quiescent Backup Probe

## Restore Quarantine (partial)

`src/modules/ops/restore-installer.ts` verifies a backup, acquires the same Linux local-filesystem Data Directory lock as Gateway, stages the SQLite database/configuration/Workspaces/recovery evidence alongside their targets, and performs journaled atomic replacements. Re-running `pnpm restore <backup-dir>` with the same archive and configuration resumes a matching `installing` journal. The restored SQLite database is migrated to the current schema, checked for integrity/foreign keys/Ownership, paused, and assigned a new Data Epoch. Queued Runs are terminally aborted; owned nonterminal Runs are held in `manual_review`.

The external `admin/restore-state.json` journal remains outside the replaced data. If its stage is `installing`, Gateway rejects startup before opening Store; rerunning the installer with the same backup reconciles file renames and continues staging. After installation, Gateway forces paused mode before automatic Run recovery, suppresses Alert writes and queue dispatch, and blocks all Client HTTP access except health endpoints. Admin Socket allows only operations status, Restore Run review, audited Run abandonment, and authorized Restore resume. Resume requires the journal's installed Epoch to match the Store and every Run to be terminal; the completed journal is moved to `admin/restore-completed-<id>.json`. Previous targets and SQLite sidecars are preserved in sibling paths for later operator review. After acceptance, the local Admin Socket can clean those previous paths while the system is paused; the cleaner verifies the completed journal and resume audit, matches recorded device/inode identities, retains the completed journal, and refuses symlinks, special files, or trees over 200,000 entries / 8 GiB.

The focused state and installer suites contain 17 cases (6 state, 11 installer), including interruption/resume, archived Data Directory validation, explicit Workspace relocation, restored SQLite path updates, and rejection of symlink/overlapping roots. The combined Restore State/installer/Admin Socket suite contains 23 tests. Admin Socket integration covers Restore startup, Client HTTP denial, manual-review disposition, audited resume and previous-path cleanup after an explicit acceptance reason. Root `pnpm check`, Gateway build, and the full Gateway suite passed (19 files, 106 tests). Fault injection covers completed configuration staging and prepared SQLite snapshots before their phase updates, plus selected rename boundaries; it does not yet cover every rename, stage write and SQLite operation under an actual process kill. Physical cross-host restore, capability re-probing, scheduled backup retention, and production-target previous-path cleanup remain open, so C4/C6 are incomplete. Never manually remove the active Restore State file to resume service.

Date: 2026-12-10  
Scope: Admin-controlled backup creation plus the first offline Restore Quarantine installation and disposition slice; full C4/C6 Restore acceptance remains open.

## Implemented

`QuiescentBackupService` writes a durable external intent before creating the destination, pauses dispatch and persistent alert writes, and waits for active/unresolved Runs to settle. While the intent exists, HTTP writes and other Admin requests are blocked; only operations status and explicit backup recovery are available. Startup detects an interrupted intent, forces persistent system mode to `paused`, skips automatic Run recovery and queue dispatch, and starts the alert monitor paused.

The operation requires a new destination outside the Gateway Data Directory. It copies the configured YAML file, non-deleted Bot workspaces, optional `dataDir/evidence`, and a SQLite online backup. Config and workspace source fingerprints are compared with the staged copy and source after the database snapshot. The database snapshot is normalized to DELETE journal mode. The service builds and verifies a versioned manifest before it restores the prior live system mode.

Interrupted operations can be recovered over Admin Socket. `keep` requires a valid manifest with a matching backup ID. `discard` removes a destination only when its device and inode match the external intent; when identity was not committed yet, the destination is preserved. Recovery is audited, and normal `resume-system` cannot bypass a pending backup intent.

The manifest verifier accepts only `gateway.db`, `config.yaml`/`config/`, `workspaces/`, and `evidence/` payload roles. It rejects symlinks, special files, path traversal, extra/missing files, and hash/size mismatches. It checks SQLite integrity, foreign keys, Ownership invariants, schema version, and Data Epoch.

## Reproduction and result

```sh
cd /mnt/c/Users/QingXuanJun/Documents/Projects/JSProjects/QorkBot
pnpm --filter @qorkbot/gateway check
pnpm --filter @qorkbot/gateway exec vitest run tests/admin-socket.test.ts tests/backup-manifest.test.ts tests/store.test.ts
node --check scripts/admin-cli.mjs
```

The Admin Socket create/verify path, Data Epoch and audit inclusion in the paused snapshot, interrupted-startup gating, explicit discard, 5 manifest cases, and 11 Store cases passed in WSL. The Store backup now returns a self-contained DELETE-mode SQLite file after checking integrity and Ownership.

## Remaining C4 requirements

Backup creation does not prove that no arbitrary external process writes a Workspace; it detects source fingerprint changes but has no OS-wide workspace writer lock. Restore can use archived absolute Workspace paths or an explicit `--workspace-root` mapping, and updates the restored Bot rows to match. The mapping is covered by a local fixture; a physical cross-host restore is not yet demonstrated. Backups are private directories rather than compressed/encrypted archives. A retention/cleanup policy for backups and preserved `*.previous` paths, external capability re-probing, exhaustive process-kill fault injection, and clean-host/systemd acceptance remain open. This is not full C4/C6 release acceptance and does not enable any native tools.
