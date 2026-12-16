#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
state_dir="$(mktemp -d "$HOME/qorkbot-s7-state.XXXXXX")"
chmod 700 "$state_dir"
cleanup() { rm -rf -- "$state_dir"; }
trap cleanup EXIT

filesystem="$(findmnt -T "$state_dir" -no FSTYPE)"
[[ "$filesystem" == ext4 ]] || {
  printf 'S7 synthetic fixture requires the WSL Linux ext4 filesystem; observed %s\n' "$filesystem" >&2
  exit 1
}
results="$script_dir/results-wsl-2026-12-11.json"
printf 'benchmark_fs=%s dataset=1000_files_16MiB samples=200 warmup=20\n' "$filesystem"
/home/qingxuanjun/.local/share/qorkbot/toolchain/node-v26.13.0/bin/node \
  "$script_dir/benchmark.mjs" "$state_dir" "$results"
