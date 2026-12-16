#!/usr/bin/env bash
set -euo pipefail

export NATIVE_TOOLCHAIN_ROOT="${NATIVE_TOOLCHAIN_ROOT:-/tmp/qorkbot-native-toolchain}"
mkdir -p "$NATIVE_TOOLCHAIN_ROOT/debs" "$NATIVE_TOOLCHAIN_ROOT/root" "$NATIVE_TOOLCHAIN_ROOT/customlib"

if [[ ! -x "$NATIVE_TOOLCHAIN_ROOT/root/usr/bin/x86_64-linux-gnu-gcc-15" ]]; then
  (
    cd "$NATIVE_TOOLCHAIN_ROOT/debs"
    apt-get download \
      gcc-15 cpp-15 gcc-15-base libgcc-15-dev libc6-dev \
      gcc-15-x86-64-linux-gnu cpp-15-x86-64-linux-gnu libcc1-0 libisl23 libmpc3
  )
  for deb in "$NATIVE_TOOLCHAIN_ROOT"/debs/*.deb; do
    dpkg-deb -x "$deb" "$NATIVE_TOOLCHAIN_ROOT/root"
  done
fi

printf '%s\n' \
  "GROUP ( /usr/lib/x86_64-linux-gnu/libc.so.6 $NATIVE_TOOLCHAIN_ROOT/root/usr/lib/x86_64-linux-gnu/libc_nonshared.a AS_NEEDED ( /lib64/ld-linux-x86-64.so.2 ) )" \
  > "$NATIVE_TOOLCHAIN_ROOT/customlib/libc.so"

export PATH="$HOME/.cargo/bin:$PATH"
export CC="$NATIVE_TOOLCHAIN_ROOT/root/usr/bin/x86_64-linux-gnu-gcc-15"
export CFLAGS="-B$NATIVE_TOOLCHAIN_ROOT/root/usr/lib/gcc/x86_64-linux-gnu/15/ -B$NATIVE_TOOLCHAIN_ROOT/root/usr/lib/x86_64-linux-gnu/ -I$NATIVE_TOOLCHAIN_ROOT/root/usr/include -I$NATIVE_TOOLCHAIN_ROOT/root/usr/include/x86_64-linux-gnu ${CFLAGS:-}"
export LD_LIBRARY_PATH="$NATIVE_TOOLCHAIN_ROOT/root/usr/lib/x86_64-linux-gnu${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
export CARGO="${CARGO:-$HOME/.cargo/bin/cargo}"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$NATIVE_TOOLCHAIN_ROOT/target}"
export CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER="$NATIVE_TOOLCHAIN_ROOT/root/usr/bin/x86_64-linux-gnu-gcc-15"
export RUSTFLAGS="${RUSTFLAGS:-} -C link-arg=-B$NATIVE_TOOLCHAIN_ROOT/root/usr/lib/gcc/x86_64-linux-gnu/15/ -C link-arg=-B$NATIVE_TOOLCHAIN_ROOT/root/usr/lib/x86_64-linux-gnu/ -C link-arg=-L$NATIVE_TOOLCHAIN_ROOT/customlib"
