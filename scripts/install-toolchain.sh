#!/usr/bin/env bash
set -Eeuo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
repo_root="$(cd -- "$script_dir/.." && pwd -P)"
cd "$repo_root"

if [[ ! -f /etc/os-release ]]; then
  printf 'Run this installer inside the project WSL distribution.\n' >&2
  exit 1
fi
# shellcheck disable=SC1091
source /etc/os-release
if [[ "${ID:-}" != ubuntu || "${VERSION_ID:-}" != 26.04 ]]; then
  printf 'Expected Ubuntu 26.04; found %s.\n' "${PRETTY_NAME:-unknown}" >&2
  exit 1
fi
if [[ "$(uname -r)" != *microsoft-standard-WSL2* ]]; then
  printf 'Run this inside WSL2.\n' >&2
  exit 1
fi

for command_name in curl tar xz sha256sum awk grep; do
  command -v "$command_name" >/dev/null 2>&1 || {
    printf 'Required system command is missing: %s\n' "$command_name" >&2
    exit 1
  }
done

node_version="$(tr -d '[:space:]' < .node-version)"
pnpm_version="$(sed -n 's/^[[:space:]]*"pnpm":[[:space:]]*"\([^"]*\)".*/\1/p' package.json)"
[[ -n "$node_version" && -n "$pnpm_version" ]] || {
  printf 'Could not read pinned Node.js and pnpm versions.\n' >&2
  exit 1
}

case "$(uname -m)" in
  x86_64) node_arch=x64 ;;
  aarch64|arm64) node_arch=arm64 ;;
  *) printf 'Unsupported Linux architecture: %s\n' "$(uname -m)" >&2; exit 1 ;;
esac

tool_root="$HOME/.local/share/qorkbot/toolchain"
node_dir="$tool_root/node-v$node_version"
mkdir -p -- "$tool_root"

if [[ -x "$node_dir/bin/node" ]]; then
  actual_node="$("$node_dir/bin/node" --version | sed 's/^v//')"
  [[ "$actual_node" == "$node_version" ]] || {
    printf 'Found Node.js %s at %s; expected %s.\n' "$actual_node" "$node_dir" "$node_version" >&2
    exit 1
  }
else
  [[ ! -e "$node_dir" ]] || {
    printf 'Refusing to replace an incomplete toolchain directory: %s\n' "$node_dir" >&2
    exit 1
  }
  temp_dir="$(mktemp -d "$tool_root/.install.XXXXXX")"
  trap 'rm -rf -- "$temp_dir"' EXIT
  archive="node-v$node_version-linux-$node_arch.tar.xz"
  base_url="https://nodejs.org/dist/v$node_version"
  curl -fsSL "$base_url/SHASUMS256.txt" -o "$temp_dir/SHASUMS256.txt"
  expected_hash="$(awk -v archive="$archive" '$2 == archive { print $1 }' "$temp_dir/SHASUMS256.txt")"
  [[ -n "$expected_hash" ]] || {
    printf 'No official checksum found for %s.\n' "$archive" >&2
    exit 1
  }
  curl -fsSL "$base_url/$archive" -o "$temp_dir/$archive"
  printf '%s  %s\n' "$expected_hash" "$temp_dir/$archive" | sha256sum -c -
  mkdir -- "$temp_dir/node"
  tar -xJf "$temp_dir/$archive" -C "$temp_dir/node" --strip-components=1
  mv -- "$temp_dir/node" "$node_dir"
fi

PATH="$node_dir/bin:$PATH" npm install --prefix "$tool_root" --ignore-scripts --no-audit --no-fund "pnpm@$pnpm_version"

profile_marker="# QorkBot pinned Node.js and pnpm"
if ! grep -Fq "$profile_marker" "$HOME/.profile" 2>/dev/null; then
  # shellcheck disable=SC2016
  printf '\n%s\nexport PATH="$HOME/.local/share/qorkbot/toolchain/node-v%s/bin:$HOME/.local/share/qorkbot/toolchain/node_modules/.bin:$PATH"\n' \
    "$profile_marker" "$node_version" >> "$HOME/.profile"
fi

export PATH="$node_dir/bin:$tool_root/node_modules/.bin:$PATH"
pnpm config set store-dir "$HOME/.local/share/pnpm/store" --global
pnpm config set package-import-method copy --global
actual_pnpm="$(pnpm --version)"
[[ "$actual_pnpm" == "$pnpm_version" ]] || {
  printf 'Expected pnpm %s; found %s.\n' "$pnpm_version" "$actual_pnpm" >&2
  exit 1
}

printf 'Installed Node.js %s and pnpm %s under %s\n' "$node_version" "$pnpm_version" "$tool_root"
printf 'PATH setup added to %s\n' "$HOME/.profile"
