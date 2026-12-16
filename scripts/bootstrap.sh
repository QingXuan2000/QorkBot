#!/usr/bin/env bash
set -Eeuo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
repo_root="$(cd -- "$script_dir/.." && pwd -P)"
cd "$repo_root"

bash scripts/doctor.sh

if ! command -v corepack >/dev/null 2>&1 && ! command -v pnpm >/dev/null 2>&1; then
  printf 'Neither Corepack nor pnpm is available. Install the pinned pnpm version and retry.\n' >&2
  exit 1
fi

if command -v corepack >/dev/null 2>&1; then
  corepack pnpm install --frozen-lockfile
else
  pnpm install --frozen-lockfile
fi

data_dir="${XDG_DATA_HOME:-$HOME/.local/share}/qorkbot/dev"
mkdir -p -- "$data_dir"
chmod 700 -- "$data_dir"
printf 'Development data directory: %s\n' "$data_dir"
printf 'Existing local configuration was left untouched.\n'
