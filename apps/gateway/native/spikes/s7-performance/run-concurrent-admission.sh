#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
gateway_dir="$(cd -- "$script_dir/../../.." && pwd)"
toolchain_node="/home/qingxuanjun/.local/share/qorkbot/toolchain/node-v26.13.0/bin/node"
results="${1:-$script_dir/results-wsl-concurrent-admission-$(date +%F).json}"

[[ "$(findmnt -T "$HOME" -no FSTYPE)" == ext4 ]] || {
  printf 'Gateway Admission benchmark requires a Linux ext4 home filesystem: %s\n' "$HOME" >&2
  exit 1
}
if [[ "$results" != /* ]]; then
  results="$PWD/$results"
fi
cd -- "$gateway_dir"
"$toolchain_node" --import tsx "$script_dir/concurrent-admission.mjs" "$results"
