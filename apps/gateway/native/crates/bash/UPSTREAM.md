# Source and scope

[oh-my-pi](https://github.com/can1357/oh-my-pi/tree/18eece4314290ecd302b71734673f91027b47c63/crates/shell), shallow clone of main at 18eece4314290ecd302b71734673f91027b47c63. Preserve LICENSE-OMP with redistributed copies.

* src/bash/syntax derives from crates/shell/src/bash/syntax. Bash grammar, packed tree views, printer and parser tests retained. Removed Zsh parser, tree persistence, serde derives, JSON export, golden data and unrelated suites. Replaced SmallVec with Vec and limited parser nesting to 48.
* `src/glob.rs` takes has_meta from `crates/shell/src/bash/vm/glob.rs`. `printf %b` escape handling and `printf %q` quoting adapt the corresponding routines in `crates/shell/src/bash/vm/builtins/printf.rs` and `crates/shell/src/bash/vm/quote.rs`; they are reimplemented against QorkBot's UTF-8 evaluator rather than importing OMP's VM dependencies. Dynamic `*` width and `.*` precision follow OMP's argument-consumption rules, with QorkBot's per-field resource cap. `printf %n` follows OMP's variable assignment and per-format-pass byte count semantics, guarded by shell identifier validation. `tests/compat.rs` includes the loop from `crates/shell/tests/obash.rs`.
* src/lib.rs is the QorkBot evaluator. Its Host is trusted. Only the QorkBot Engine inside its verified sandbox may supply production IO. The crate does not enforce OS isolation. No production child-process launcher is provided.
* No third-party Cargo dependencies. Linux tests launch GNU Bash for comparison and one fixed tr fixture. Neither executable is invoked by production code.

Use cargo test --offline with Rust 2024 support. The only supported shell entry is execute. The vendored parser retains upstream types for internal use. A parsed node may still be rejected during execution.
