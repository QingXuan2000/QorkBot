# Source and scope

[oh-my-pi](https://github.com/can1357/oh-my-pi/tree/18eece4314290ecd302b71734673f91027b47c63/crates/shell), shallow clone of main at 18eece4314290ecd302b71734673f91027b47c63. Preserve LICENSE-OMP with redistributed copies.

* src/bash/syntax derives from crates/shell/src/bash/syntax. Bash grammar, packed tree views, printer and parser tests retained. Removed Zsh parser, tree persistence, serde derives, JSON export, golden data and unrelated suites. Replaced SmallVec with Vec and limited parser nesting to 48.
* `src/glob.rs` takes has_meta from `crates/shell/src/bash/vm/glob.rs`. `printf %b` escape handling and `printf %q` quoting adapt the corresponding routines in `crates/shell/src/bash/vm/builtins/printf.rs` and `crates/shell/src/bash/vm/quote.rs`; they are reimplemented against QorkBot's UTF-8 evaluator rather than importing OMP's VM dependencies. `src/printf_float.rs` directly extracts OMP's std-only `strtod`, `%e/%f/%g/%a` formatting helpers from `crates/shell/src/bash/vm/builtins/printf.rs`; `%a` normalization follows the Linux GNU Bash/glibc differential target. Dynamic `*` width and `.*` precision follow OMP's argument-consumption rules, with QorkBot's per-field resource cap. `printf %n` follows OMP's variable assignment and per-format-pass byte count semantics, guarded by shell identifier validation. `tests/compat.rs` includes the loop from `crates/shell/tests/obash.rs`.
* src/lib.rs is the QorkBot evaluator. Its Host is trusted. Only the QorkBot Engine inside its verified sandbox may supply production IO. The crate does not enforce OS isolation. No production child-process launcher is provided.
* No third-party Cargo dependencies. Linux tests launch GNU Bash for comparison and one fixed tr fixture. Neither executable is invoked by production code.

## Pinned-source reuse audit

The reference checkout was inspected at `18eece4314290ecd302b71734673f91027b47c63`; the audit is against that commit, not current `main`.

| OMP source | Decision | QorkBot boundary |
| --- | --- | --- |
| `crates/shell/src/bash/syntax/` | KEEP: source-derived parser, AST, printer and relevant parser tests are vendored under `src/bash/syntax/`; upstream license is retained. | Parser output is an AST only. QorkBot's evaluator decides which nodes execute and returns `bash_unsupported_syntax` for unsupported semantics. |
| `crates/shell/src/bash/vm/glob.rs` | KEEP selected helper: `has_meta` is reused in `src/glob.rs`. | Workspace traversal and glob matching remain Native Engine operations. |
| `crates/shell/src/bash/vm/builtins/printf.rs` | EXTRACT pure Rust float parsing/formatting helpers into `src/printf_float.rs`; ADAPT `%b`, `%q`, dynamic fields and `%n` semantics. | Adaptations keep UTF-8 values, output/resource caps and QorkBot variable validation. GNU Bash differential tests define observed compatibility. |
| `crates/shell/src/bash/vm/arith.rs`, `vm/expand.rs`, `vm/builtins/flow.rs`, `vm/builtins/io.rs` | REFERENCE/ADAPT semantics; not drop-in modules. | They depend on OMP `Ctx`, `Env`, `Diag`, VM state, indexed-array/value model, or command runtime. Selected semantics are implemented against QorkBot's `State` and `Host`; introducing the VM-facing modules would couple the interpreter to OMP's runtime model. |
| `crates/shell/src/bash/engine.rs`, `vm/exec.rs`, `vm/proc.rs`, `bash/fs.rs`, `bash/host.rs` and session/process modules | REPLACE with QorkBot's existing Native Engine, Native Bridge and Sandbox. | The Bash evaluator only coordinates commands through `Host`; it supplies no independent process supervisor, filesystem or isolation boundary. |

`omp-shell/Cargo.toml` confirms that the complete shell crate depends on OMP utility/runtime crates (`omp-builtins`, `omp-vcs`, `omp-vfs`) and a broad Rust dependency set. For example, OMP arithmetic itself uses `bstr::BString`, `hashbrown`, `parking_lot`, and OMP-specific `Diag`/`Env` APIs. Those are real coupling points, so importing the whole crate or copying VM modules wholesale would violate the lightweight, single-Sandbox design. Future extraction should still prefer a self-contained upstream implementation whenever its inputs and effects can be wired to QorkBot's `Host` without adding OMP's runtime.

Use cargo test --offline with Rust 2024 support. The only supported shell entry is execute. The vendored parser retains upstream types for internal use. A parsed node may still be rejected during execution.
