#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
gateway_dir="$(cd -- "$script_dir/../../.." && pwd)"
project_root="$(cd -- "$gateway_dir/../.." && pwd)"
toolchain_node="/home/qingxuanjun/.local/share/qorkbot/toolchain/node-v26.13.0/bin/node"
results="${1:-$script_dir/results-wsl-runtime-writer-thread.json}"

[[ "$(findmnt -T "$HOME" -no FSTYPE)" == ext4 ]] || {
  printf 'Runtime writer spike requires a Linux ext4 home filesystem: %s\n' "$HOME" >&2
  exit 1
}
if [[ "$results" != /* ]]; then
  results="$PWD/$results"
fi
cd -- "$project_root"
pnpm --filter @qorkbot/gateway build
"$toolchain_node" "$script_dir/runtime-writer-thread.mjs" "$results"
