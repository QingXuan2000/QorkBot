#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
state_dir="$(mktemp -d "$HOME/qorkbot-s5-state.XXXXXX")"
chmod 700 "$state_dir"
cleanup() { rm -rf -- "$state_dir"; }
trap cleanup EXIT

[[ "$(findmnt -T "$state_dir" -no FSTYPE)" == ext4 ]] || {
  printf 'S5 control database must reside on ext4; observed %s\n' "$(findmnt -T "$state_dir" -no FSTYPE)" >&2
  exit 1
}
[[ "$(systemctl --user is-system-running)" == running ]] || {
  printf '%s\n' 'user systemd manager is not running' >&2
  exit 1
}

printf 'control_fs=%s spool_fs=bubblewrap_tmpfs spool_size=8MiB\n' "$(findmnt -T "$state_dir" -no FSTYPE)"
systemd-run --user --pipe --wait --collect \
  --property=MemoryMax=128M --property=MemorySwapMax=0 \
  --property=TasksMax=32 --property=RuntimeMaxSec=90s \
  --property=NoNewPrivileges=yes \
  -- /usr/bin/bwrap --unshare-all --uid 0 --gid 0 --cap-drop ALL \
    --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 \
    --proc /proc --dev /dev --size 8388608 --tmpfs /tmp \
    --bind "$state_dir" /control --ro-bind "$script_dir" /probe --chdir /probe \
    --clearenv --setenv PATH /usr/bin:/bin \
    -- /usr/bin/python3 /probe/receipt_probe.py /control
