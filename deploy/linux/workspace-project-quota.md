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

It records a read-only manifest at `/etc/qorkbot/project-quotas.tsv` with Bot ID, project ID, SHA-256 of the canonical workspace path, and byte/inode limits. It does not store the workspace path in the manifest. The helper never changes the registry directory mode: install `/etc/qorkbot` as `root:qorkbot` mode `0750` (as in the systemd deployment steps) so the unprivileged Gateway can read the manifest, and keep the manifest mode `0644`. It contains no secrets or workspace paths.

## Gateway integration status

Before a Mutation, the Gateway reads this manifest and verifies the Bot ID, canonical workspace-path digest, project ID, inherited project-quota flag, byte/inode limits, and requested temporary-growth headroom. Missing or untrusted manifest data fails closed. The workspace path must be canonical; final-directory symlinks and paths reached through symlinked parents are rejected.

For a retained workspace reassigned to a new Bot, first confirm the old Bot is deleted, has no active or unresolved executions, and the new Bot owns the path. An administrator can then run the provisioner with the existing project ID and exact registered limits, followed by `--rebind-from OLD_BOT_ID`. This verifies the existing registration and filesystem limits and replaces only the manifest binding. It does not change workspace contents or quotas. Without this step, mutation tools remain unavailable for the new Bot.

This preflight does not replace the kernel quota: run the Gateway as an unprivileged service without `CAP_SYS_RESOURCE`; the systemd unit in this repository clears the capability bounding set. Write/Edit are published only in `sandboxed_mutation` mode after the Gateway's capability probe and workspace quota checks succeed. See the deployment guide for enabling this mode.
