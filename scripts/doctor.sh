#!/usr/bin/env bash
set -Eeuo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
repo_root="$(cd -- "$script_dir/.." && pwd -P)"
cd "$repo_root"

EXPECTED_NODE="$(tr -d '[:space:]' < .node-version)"
EXPECTED_PNPM="$(sed -n 's/^[[:space:]]*"pnpm":[[:space:]]*"\([^"\]*\)".*/\1/p' package.json)"
readonly EXPECTED_NODE EXPECTED_PNPM
readonly NATIVE_MODE="${1:-}"
errors=0

fail() {
  printf 'FAIL  %s\n' "$1" >&2
  errors=$((errors + 1))
}

pass() {
  printf 'PASS  %s\n' "$1"
}

if [[ ! -f /etc/os-release ]]; then
  fail "Cannot identify the Linux distribution (/etc/os-release missing). Run this check inside WSL Ubuntu 26.04."
else
  # shellcheck disable=SC1091
  source /etc/os-release
  if [[ "${ID:-}" == ubuntu && "${VERSION_ID:-}" == 26.04 ]]; then
    pass "Ubuntu 26.04 LTS"
  else
    fail "Expected Ubuntu 26.04 LTS; found ${PRETTY_NAME:-unknown}. Use the supported WSL distribution."
  fi
fi

if [[ "$(uname -r 2>/dev/null || true)" == *microsoft-standard-WSL2* ]]; then
  pass "Running under WSL2"
elif [[ "${CI:-}" == true ]]; then
  pass "Running in Linux CI"
else
  fail "Expected a WSL2 Linux kernel for local development."
fi

case "$PWD" in
  /mnt/*)
    pass "Editing the existing Windows workspace through WSL ($PWD)"
    printf 'WARN  Keep SQLite, runtime data, sockets, and native validation fixtures on the Linux filesystem.\n'
    ;;
  *) pass "Workspace is on the Linux filesystem ($PWD)" ;;
esac

for command_name in node pnpm git; do
  if ! command -v "$command_name" >/dev/null 2>&1; then
    fail "$command_name is missing from PATH. Install the Linux toolchain inside Ubuntu; Windows executables do not count."
    continue
  fi
  command_path="$(command -v "$command_name")"
  case "$command_path" in
    /mnt/*|*.exe|*.cmd|*.bat)
      fail "$command_name resolves to a Windows command ($command_path). Install and use its Linux version."
      continue
      ;;
  esac
  case "$command_name" in
    node)
      actual="$(node --version | sed 's/^v//')"
      if [[ "$actual" == "$EXPECTED_NODE" ]]; then pass "Node.js $actual"; else fail "Expected Node.js $EXPECTED_NODE; found $actual."; fi
      ;;
    pnpm)
      actual="$(pnpm --version)"
      if [[ "$actual" == "$EXPECTED_PNPM" ]]; then pass "pnpm $actual"; else fail "Expected pnpm $EXPECTED_PNPM; found $actual."; fi
      ;;
    git)
      actual="$(git --version)"
      pass "$actual"
      ;;
  esac
done

if [[ "$NATIVE_MODE" == "--native" ]]; then
  cargo_bin="${CARGO_HOME:-$HOME/.cargo}/bin"
  if [[ -d "$cargo_bin" ]]; then
    case ":$PATH:" in
      *":$cargo_bin:"*) ;;
      *) PATH="$cargo_bin:$PATH"; export PATH ;;
    esac
  fi

  for command_name in rustc cargo; do
    if command -v "$command_name" >/dev/null 2>&1; then
      command_path="$(command -v "$command_name")"
      case "$command_path" in
        /mnt/*|*.exe|*.cmd|*.bat) fail "$command_name resolves to a Windows command ($command_path)." ;;
        *) pass "$($command_name --version)" ;;
      esac
    else
      fail "$command_name is missing; install the pinned Rust toolchain before native work."
    fi
  done
  if command -v pkg-config >/dev/null 2>&1; then
    pass "pkg-config available"
  else
    fail "pkg-config is missing; install pkg-config before native builds."
  fi
  if command -v cc >/dev/null 2>&1; then
    pass "C linker driver $(command -v cc)"
  else
    fail "C linker driver 'cc' is missing; install build-essential before native builds."
  fi
fi

if (( errors > 0 )); then
  printf '\nEnvironment check failed with %d issue(s).\n' "$errors" >&2
  exit 1
fi

printf '\nEnvironment check passed.\n'
