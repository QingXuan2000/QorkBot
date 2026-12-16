#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
source "$script_dir/toolchain-user.sh"

"$CARGO" test --locked --workspace --manifest-path "$script_dir/Cargo.toml"
"$CARGO" build --locked --workspace --release --manifest-path "$script_dir/Cargo.toml"
cp "$CARGO_TARGET_DIR/release/libqorkbot_native.so" "$script_dir/bindings/node/index.node"
mkdir -p "$script_dir/bin"
install -m 0755 "$CARGO_TARGET_DIR/release/qorkbot-engine" "$script_dir/bin/qorkbot-engine"
node "$script_dir/scripts/validate-artifacts.mjs" "$script_dir"
node "$script_dir/scripts/engine-smoke.mjs" "$script_dir/bin/qorkbot-engine"
