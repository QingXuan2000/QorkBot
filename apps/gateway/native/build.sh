#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
export PATH="$HOME/.cargo/bin:$PATH"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-/tmp/qorkbot-native-target}"
if [[ "$(uname -s)" != Linux ]]; then
  echo 'Native Gateway build currently targets Linux.' >&2
  exit 2
fi
command -v cargo >/dev/null || { echo 'cargo is required; run scripts/doctor.sh --native.' >&2; exit 2; }
command -v rustc >/dev/null || { echo 'rustc is required; run scripts/doctor.sh --native.' >&2; exit 2; }

cargo +nightly build --locked --workspace --release --manifest-path "$script_dir/Cargo.toml"
cp "$CARGO_TARGET_DIR/release/libqorkbot_native.so" "$script_dir/bindings/node/index.node"
mkdir -p "$script_dir/bin"
install -m 0755 "$CARGO_TARGET_DIR/release/qorkbot-engine" "$script_dir/bin/qorkbot-engine"
node "$script_dir/scripts/validate-artifacts.mjs" "$script_dir"
