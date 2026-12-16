#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
state_dir="$(mktemp -d "$HOME/qorkbot-s6-state.XXXXXX")"
chmod 700 "$state_dir"
cleanup() { rm -rf -- "$state_dir"; }
trap cleanup EXIT

filesystem="$(findmnt -T "$state_dir" -no FSTYPE)"
[[ "$filesystem" == ext4 ]] || {
  printf 'S6 fixture requires the dedicated Linux ext4 filesystem; observed %s\n' "$filesystem" >&2
  exit 1
}
printf 'workspace_fs=%s path=%s\n' "$filesystem" "$state_dir/workspace"
/usr/bin/python3 "$script_dir/probe.py" "$state_dir/workspace"
