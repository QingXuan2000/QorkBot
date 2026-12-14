# Linux workspace project quotas

The provisioner is an administrator tool for new, empty Bot workspace directories. It currently supports ext4 only.

## Prerequisites

- Create the filesystem with ext4 `project` and `quota` features and an initialized project quota inode.
- Mount it with `prjquota` so the kernel enforces project hard limits.
- Install `e2fsprogs` and `quota` (provides `chattr`, `lsattr`, `tune2fs`, `setquota`, and `repquota`).
- Choose a project ID that is unused on that filesystem.

Do not enable these features on a live filesystem as part of routine Gateway startup. Existing filesystems may need an offline maintenance operation.

## Provision one workspace

Create the empty workspace directory, then run as root:

```bash
sudo deploy/linux/provision-workspace-quota.sh \
  demo-bot \
  /var/lib/qorkbot/workspaces/demo-bot \
  12001 \
  8589934592 \
  200000
```

The arguments are Bot ID, canonical workspace path, unique project ID, hard byte limit, and hard inode limit. The helper refuses non-ext4 filesystems, missing project quota support, non-empty or symlinked workspaces, reused IDs, and limits that do not appear in project-scoped `statfs`.

It records a read-only manifest at `/etc/qorkbot/project-quotas.tsv` with Bot ID, project ID, SHA-256 of the canonical workspace path, and byte/inode limits. It does not store the workspace path in the manifest.

## Gateway integration status

The Gateway does not yet consume this manifest or validate the project ID and limits during startup or before a Mutation. Keep persistent Write/Edit disabled until those checks are implemented and tested. Run the Gateway as an unprivileged service without `CAP_SYS_RESOURCE`; the systemd unit in this repository clears the capability bounding set.
