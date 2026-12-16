# S6 Single-File Mutation Filesystem Probe

Date: 2026-12-11  
Workspace: `/mnt/c/Users/QingXuanJun/Documents/Projects/JSProjects/QorkBot`  
Host: Ubuntu 26.04.1 on WSL2, Linux 6.18.58.1-microsoft-standard-WSL2.

## Scope and reproduction

This synthetic probe exercises a single regular-file replacement contract on a Linux ext4 workspace. It uses no project or user files. The temporary workspace, plan/ACK journal, and mutation receipt are created in a disposable directory under the WSL Linux home filesystem.

```sh
cd /mnt/c/Users/QingXuanJun/Documents/Projects/JSProjects/QorkBot
bash apps/gateway/native/spikes/s6-mutation/run.sh
```

The tested metadata contract covers mode, uid, gid, and `user.*` extended attributes. Snapshot identity also binds the parent directory device/inode, target device/inode, link count, size, mtime, ctime, content digest, and supported metadata digest. Symlinks, non-regular files, multiply-linked files, and xattr namespaces outside `user.*` fail to ManualReview.

For a changed file, the probe durably writes a mutation plan and ACK before touching the target. It creates a temporary file in the target directory, writes and fsyncs content and metadata, rechecks the before-state, atomically replaces the target, fsyncs the parent directory, verifies the after-state, then persists a mutation receipt. Matching content and requested metadata returns No-op before writing a plan or replacement.

## Results

| Case | Result |
| --- | --- |
| Same bytes and mode/owner/user-xattr metadata | No-op; target inode remained unchanged. |
| Process exits after durable ACK, before replacement | Target remained in its before-state. |
| Controlled replacement | Temp and target were on the same ext4 filesystem; replacement changed inode atomically, preserved mode/uid/gid/user xattr, and completed file and parent-directory fsync. |
| External content write after ACK | Recheck detected changed target identity/state; ManualReview; external content was not overwritten. |
| External same-content rewrite after ACK | Timestamp/change-token drift was detected; ManualReview. |
| Symlink and hard-link target | Both rejected to ManualReview. |
| Temp file on `/tmp` tmpfs, target on ext4 | Rename returned `EXDEV`; target was not changed. |

The latest run passed all cases and printed the actual workspace path and filesystem type.

## Limits and decision

This does not prove production Workspace write exclusivity or prevent an uncooperative external writer in the interval between the final state check and rename. The harness injects external writes before the check and demonstrates conflict handling, not race exclusion. A production backend must enforce the controlled-write boundary and keep the final check/replace within a trusted implementation.

The metadata scope does not include POSIX ACLs, `security.*` or `system.*` xattrs, sparse layout, reflinks, alternate streams, or platform-specific metadata. Creation of absent targets, directory path traversal, power loss, actual Mutation Receipt recovery, and supported reference-host filesystems still require tests. This is partial S6 evidence only; Write/Edit remain disabled pending the production B1–B5 path and independent capability acceptance.
