#!/usr/bin/env bash
set -u

printf 'date=%s\n' "$(date -u +%FT%TZ)"
printf 'user=%s uid=%s gid=%s\n' "$USER" "$(id -u)" "$(id -g)"
printf 'os='; . /etc/os-release; printf '%s %s\n' "$PRETTY_NAME" "$VERSION_ID"
printf 'kernel='; uname -srmo
printf 'home_fs='; findmnt -T "$HOME" -no SOURCE,FSTYPE,OPTIONS || true
printf 'workspace_fs='; findmnt -T /mnt/c -no SOURCE,FSTYPE,OPTIONS || true
printf 'cgroup_fs='; stat -fc %T /sys/fs/cgroup 2>&1 || true
printf 'cgroup_controllers='; cat /sys/fs/cgroup/cgroup.controllers 2>&1 || true
printf 'apparmor_enabled='; cat /sys/module/apparmor/parameters/enabled 2>&1 || true
printf 'user_namespace_limit='; cat /proc/sys/user/max_user_namespaces 2>&1 || true
printf 'bubblewrap='; bwrap --version 2>&1 || true
printf 'systemd_user_state='; systemctl --user is-system-running 2>&1 || true
printf 'linger='; loginctl show-user "$USER" -p Linger 2>&1 || true

probe() {
  local name="$1"; shift
  printf '\n[%s]\n' "$name"
  "$@"
  local result=$?
  printf 'exit=%s\n' "$result"
}

probe user_namespace unshare --user --map-root-user /usr/bin/true
probe network_namespace unshare --net /usr/bin/true
probe bounded_user_service systemd-run --user --wait --collect \
  -p MemoryMax=128M -p CPUQuota=50% -p TasksMax=32 -- /usr/bin/true
probe delegated_user_service systemd-run --user --wait --collect \
  -p Delegate=yes -p MemoryMax=128M -p CPUQuota=50% -p TasksMax=32 -- /usr/bin/true
probe transient_user_scope systemd-run --user --scope -p Delegate=no -- /usr/bin/true

fixture_dir="$(mktemp -d /tmp/qorkbot-s1.XXXXXX)" || exit 1
trap 'rm -rf -- "$fixture_dir"' EXIT
printf 'synthetic fixture\n' > "$fixture_dir/fixture.txt"

probe bubblewrap_readonly_mount bwrap \
  --unshare-user --unshare-pid --unshare-ipc --unshare-uts --unshare-net \
  --uid 0 --gid 0 \
  --ro-bind /usr /usr \
  --symlink usr/bin /bin \
  --symlink usr/lib /lib \
  --symlink usr/lib64 /lib64 \
  --proc /proc --dev /dev --tmpfs /tmp \
  --dir /workspace --ro-bind "$fixture_dir" /workspace \
  --chdir /workspace \
  /usr/bin/bash -c 'test "$(cat fixture.txt)" = "synthetic fixture" && ! touch denied.txt 2>/dev/null && test ! -e /home/qingxuanjun && test ! -e /mnt/c'
