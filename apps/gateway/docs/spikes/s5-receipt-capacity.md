# S5 Receipt Durability and Capacity Probe

Date: 2026-12-11  
Workspace: `/mnt/c/Users/QingXuanJun/Documents/Projects/JSProjects/QorkBot`  
Host: Ubuntu 26.04.1 on WSL2, Linux 6.18.58.1-microsoft-standard-WSL2, user systemd 259.5, cgroup v2.

## Scope and reproduction

This is a synthetic process and storage probe. It does not use a production Supervisor, Execution Registry, Worker, Engine, credential, or user workspace. It checks the S5 persistence ordering and a bounded receipt volume while keeping the SQLite control database on a different filesystem.

```sh
cd /mnt/c/Users/QingXuanJun/Documents/Projects/JSProjects/QorkBot
bash apps/gateway/native/spikes/s5-receipt/run.sh
```

The runner creates a private state directory under `$HOME` on ext4 and runs the fixture in a transient user-systemd service plus Bubblewrap namespace. The first runner version set systemd `TemporaryFileSystem=/tmp:rw,size=8M`; a later mountinfo recheck showed that user-service had not isolated `/tmp` and still exposed the host tmpfs size (about 3.9 GiB). That earlier invocation did not prove an 8 MiB bound. The runner now creates `/tmp` inside Bubblewrap with `--size 8388608 --tmpfs /tmp`. The synthetic receipt spool, temporary files, diagnostic log fixture, workspace fixture, and capacity-fill file use that bounded tmpfs; SQLite WAL and control records remain on ext4. The test removes all generated state when it exits.

The receipt fixture is canonicalized and hashed. The writer creates a mode-0600 temporary file, writes and fsyncs it, atomically renames it, then fsyncs the containing directory. The importer validates identity and digest, imports the receipt and evidence in a SQLite `BEGIN IMMEDIATE` transaction with WAL and `synchronous=FULL`, and prints a durable-commit ACK only after commit. Deletion is gated on an adopted result and zero unresolved references, followed by directory fsync.

## Results

The latest run passed:

| Case | Result |
| --- | --- |
| Process exits after receipt file fsync but before rename | Only an incomplete temporary file remained; it was not importable. |
| Process exits after atomic rename | The complete digest-verified receipt was available after process restart. |
| Tampered receipt | Import was rejected. |
| Process exits after SQLite commit but before ACK | Restart repeated the import, returned ACK, and retained exactly one receipt and evidence row. |
| Receipt cleanup | Spool receipt stayed present before adoption and while references remained; it was removed after adoption and zero unresolved references. |
| Bounded receipt volume reaches capacity | The 8 MiB tmpfs returned `ENOSPC`; creating a new receipt failed closed. |
| Control-plane commit while spool volume is full | SQLite on ext4 committed a control record successfully before the tmpfs was freed. |

The capacity fixture placed 128 KiB synthetic files in each of the temporary-file, diagnostic-log, and workspace directories before filling the shared 8 MiB tmpfs. This demonstrates that capacity exhaustion in the isolated receipt/test volume did not prevent the separate ext4 SQLite commit. It does not demonstrate separate per-directory quotas.

Production Read-only Sandbox now declares an 8 MiB temporary directory in the versioned profile. The Supervisor passes the exact Bubblewrap `--size` limit and verifies the Engine process mountinfo reports `/tmp` as an 8 MiB tmpfs before signing `resource_prepared`. The WSL Native toolchain checks and real Supervisor integration suite passed after this change; an independent Bubblewrap probe observed `size=8192k` and rejected a 9 MiB write with `ENOSPC`.

## Limits and decision

The injected exits terminate user processes and exercise recovery after process restart. They do not simulate host power loss, kernel crash, controller-cache loss, or a full ext4 volume. The receipt data and SQLite database are synthetic; the probe's receipt volume is not the production persistent Receipt Spool. The probe does not test inode exhaustion, production log rotation, WAL growth/checkpoint under pressure, Write/Edit workspace mutation limits, receipt retention, multi-process production import, or the real Supervisor/Gateway ACK protocol.

This is partial S5 evidence only. Production temporary-file capacity is enforced for the Read-only execution profile, and Receipt byte/entry capacity is reserved before Native Read starts. Dedicated persistent Receipt volume/quotas, bounded production diagnostic-log retention, control-database-full behavior, inode-pressure and reference-host persistence remain open. Write/Edit and Bash stay closed.
