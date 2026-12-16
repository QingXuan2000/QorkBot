#!/usr/bin/env bash
set -Eeuo pipefail

shell_scripts=(scripts/*.sh deploy/linux/*.sh)

for script in "${shell_scripts[@]}"; do
  bash -n "$script"
done

for script in scripts/*.mjs; do
  node --check "$script"
done

if command -v shellcheck >/dev/null 2>&1; then
  shellcheck "${shell_scripts[@]}"
else
  printf 'shellcheck is unavailable; checked shell syntax with bash -n.\n'
fi
