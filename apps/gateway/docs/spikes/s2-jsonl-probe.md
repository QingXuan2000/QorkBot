# S2 JSONL Process Probe

Date: 2026-12-10  
Workspace: `/mnt/c/Users/QingXuanJun/Documents/Projects/JSProjects/QorkBot`  
Host: Ubuntu 26.04.1 on WSL2, x86_64; see [S1 environment report](s1-wsl-environment.md).

## Scope

This is a small protocol feasibility probe, not the production Engine or a security approval. `native/spikes/s2-jsonl/main.rs` is a `no_std` static executable using Linux `read`, `write`, and `exit` syscalls. It accepts one exact synthetic JSONL request at protocol version 1, enforces a 256-byte line bound, returns one versioned JSONL response, and exits. It deliberately does not parse general JSON or access the workspace.

## Reproduction

The source remains in the current Windows-backed workspace and the executable is built under `/tmp` on the WSL ext4 filesystem:

```sh
cd /mnt/c/Users/QingXuanJun/Documents/Projects/JSProjects/QorkBot
/home/qingxuanjun/.cargo/bin/rustc --edition=2021 \
  --target x86_64-unknown-linux-gnu -C panic=abort \
  -C relocation-model=static -C linker=/usr/bin/ld \
  -C link-arg=-nostdlib -C link-arg=-static -C link-arg=-no-pie \
  -C link-arg=-e -C link-arg=_start \
  apps/gateway/native/spikes/s2-jsonl/main.rs -o /tmp/qorkbot-s2-jsonl
file /tmp/qorkbot-s2-jsonl
readelf -l /tmp/qorkbot-s2-jsonl
readelf -d /tmp/qorkbot-s2-jsonl
node apps/gateway/native/spikes/s2-jsonl/run.mjs
```

The ELF is statically linked, has no dynamic section/interpreter, and starts at `_start`. The spike provides its compiler-required memory primitives locally because this WSL image has no C compiler or libc development toolchain.

## Production Engine protocol scaffold

On 2026-12-11, the Cargo Engine package gained a separate bounded JSONL executable. The release binary is built under `/tmp/qorkbot-native-toolchain/target/release/qorkbot-engine`; it emits `engine.ready` at protocol version 1, reads newline-delimited frames up to 1 MiB, validates the shared Engine envelope, echoes request identity in an `execution.error` when dispatch is unavailable, exits cleanly on EOF, and exits with code 65 on malformed, oversized, or unterminated input. `pnpm test:native` ran 8 Rust unit tests, the compiled process smoke, and the N-API boundary check successfully. The process fixture contains only synthetic identities and digests.

This process deliberately has no tool dispatcher and cannot launch a command. It does not create namespaces, mount a workspace, apply seccomp/resource limits, inspect inherited descriptors, or prove forced cleanup. Treat this as a protocol/process scaffold only; no native execution capability is enabled.

On 2026-12-11, a host-gated Gateway integration case ran this compiled Engine binary inside a transient user-systemd service and Bubblewrap namespace with a 128 MiB memory cap, 32-task cap, 64 open-file limit, 15-second runtime, cleared environment, read-only `/usr` and Engine binary, private `/tmp`, and no workspace mount. It sent a synthetic `execution.launch` JSONL frame and observed `engine.ready` plus a correlated `execution.error` (`engine_dispatch_unavailable`), then exited 0; `systemctl --user is-active` confirmed the transient unit was no longer active. `pnpm test:native` and the gated `tests/supervisor-client.test.ts` passed; the latter ran five cases including the actual Engine-in-sandbox case and the real systemd/cgroup/Bubblewrap probe. This validates the production Engine protocol boundary under the tested candidate isolation envelope, not tool execution, production authorization, signed Execution evidence, or forced-kill cleanup.

## Observed cases

| Input / launch | Result |
| --- | --- |
| `{"type":"probe","protocolVersion":1}\n` | `probe.response`, protocol version 1, `ok: true`; exit 0. |
| `{}\n` | `probe.error`, `invalid_request`; exit 2. |
| 257 bytes followed by newline | `probe.error`, `line_too_large`; exit 2. |
| EOF before any input | Clean exit 0 with no response. |
| Valid request under Bubblewrap `--unshare-all`, with only the executable read-only bound and minimal `/proc`, `/dev`, `/tmp`, and `/workspace` mounts | Same valid response; exit 0. |

S1 separately exercised a synthetic read-only workspace mount, confirmed writes were denied, and confirmed `/home` and `/mnt` were not visible. The S1 network and cgroup observations are in that report; they are not inferred from this JSONL probe.

## N-API and Node IPC probes

Additional probes run: 2026-12-11.

Two additional independent probes are checked in beside this JSONL spike:

```sh
node apps/gateway/native/spikes/s2-ipc/run.mjs
node apps/gateway/native/spikes/s2-napi/run.mjs
apps/gateway/native/spikes/s2-napi/run-user-toolchain.sh
```

The Node IPC probe passed on Node 26.13.0. It launches a child with an explicit minimal environment and confirms a synthetic parent secret is absent, then checks version and Worker/Execution/Request identities, duplicate request rejection, acceptance at exactly 256 UTF-8 bytes and rejection at 257, and SIGTERM observation. The Gateway Worker process test now opens a synthetic secret file in the parent and confirms the child cannot see that exact descriptor through `/proc/self/fd`; the Worker receives only its configured IPC channel and standard streams. Parent send failures and early Worker exit now reject and clear pending requests; failure cleanup waits for the child to exit. This does not test descriptor inheritance into the future native Engine launcher, forced-kill cleanup, or real Execution resources. The adjacent [S3 network probe](s3-network.md) separately demonstrates host-loopback and direct-external-network denial in the current WSL Bubblewrap candidate.

The N-API probe is implemented with a locked Cargo manifest and Rust exports for value conversion and error mapping. The first build attempt exposed two local setup issues: Cargo's Rustup binaries were installed but not on PATH, and WSL had no system `cc` or C development files. `run-user-toolchain.sh` now downloads the Ubuntu compiler and development `.deb` files into `/tmp`, extracts them without sudo or system changes, and supplies explicit compiler/linker paths. The locked release build then produced a Linux addon and Node 26 loaded it successfully. Rust-to-JS value conversion, unsupported protocol errors, and the 256-byte payload boundary all passed. The probe now reads the addon's CommonJS exports through the Node ESM `default` namespace, which is how Node 26 exposes this `.node` file. The temporary packages, compiler and Cargo target remain outside the repository. This user-local workaround proves the N-API slice, but `doctor.sh --native` still correctly reports that the machine-wide `cc` and `pkg-config` prerequisites are absent.

The systemd candidate has a reproducible control/resource probe at `native/spikes/s2-systemd-controls/run.sh`. It confirms `NoNewPrivs: 1` and `Seccomp: 2` inside a restricted user service. A positive control changes the hostname only inside a disposable user/UTS namespace; the same operation under `SystemCallFilter=~@privileged` is killed with `SIGSYS` (`status=31/SYS`). A 64 MiB `MemoryMax` with swap disabled kills a 256 MiB allocation at a 64 MiB peak, `RuntimeMaxSec=250ms` terminates a five-second process, and a 20% `CPUQuota` measured 259 ms CPU time during a 1.3-second bounded run. This demonstrates that the WSL user-systemd path applies these controls for the tested transient services; it does not prove a production Supervisor profile or production workload enforcement. A separate S4 probe now verifies narrow cBPF deny-list installation inside Bubblewrap after namespace setup; see the S4 report for its exact rules and limits.

## Decision and remaining S2 work

**Partial pass: JSONL framing, versioned success/error responses, process exit, static executable loading, a minimal Bubblewrap launch, and the small N-API conversion/error boundary are demonstrated.** The JSONL binary uses an exact-fixture matcher, so these results do not establish a general JSON parser or the production Engine protocol.

S2 remains open. The small JSONL, Node IPC, N-API, Bubblewrap, and user-systemd control/resource probes have partial local evidence. None tests the real Worker/Supervisor/Engine boundaries, descriptor inheritance or leakage, production seccomp/NNP configuration, production workload resource and time enforcement, adversarial workspace path handling, forced-termination cleanup, or production JSONL size/queue/backpressure rules. No native tool or capability is enabled by these results. Continue the production-path checks before B1/B4 or any real tool release.
