# WSL Validation Record — 2026-12-12

Environment: Ubuntu 26.04.1 on WSL2, Linux kernel 6.18.58.1, Node.js 26.13.0, systemd 259, bubblewrap 0.11.1, cgroup v2, control data on ext4. The Windows project workspace itself is mounted through DrvFs/9p.

## Sandbox and durability spikes

| Spike | Result | Evidence and limits |
|---|---|---|
| S1 environment | Pass | User namespaces, user systemd services/scopes, and read-only bubblewrap mounts work. Standalone `unshare --net` is denied, while bubblewrap `--unshare-net` succeeds. AppArmor is disabled (`/sys/module/apparmor/parameters/enabled` reports `N`). |
| S2 systemd controls | Pass | NoNewPrivileges and seccomp were observed; seccomp blocked `sethostname`; cgroup memory, swap, runtime, and CPU limits were observed under pressure. |
| S3 network boundary | Pass | Bubblewrap could not reach host loopback canaries, a host Unix socket, or an external IP; default spawn did not forward the synthetic descriptor. |
| S4 launch gate | Pass, synthetic | Single-use authorization, concurrent consumption, start/revoke race, latest-start deadline, crash-after-consume, cleanup, and manual-review behavior passed against the synthetic gate. This does not release the production backend. |
| S5 Receipt durability | Pass, synthetic | Partial-file crash was not importable; atomic rename survived restart; tampering was rejected; import was idempotent after SQLite commit; an 8 MiB tmpfs exhaustion did not prevent ext4 control-database commit. |
| S6 mutation | Pass, synthetic | No-op preserved inode; plan/ACK preceded mutation; replacement and directory fsync passed; external changes, link targets, and cross-filesystem replacement failed closed. This does not prove production write exclusivity. |

The production read-only tool path was also run with `QORKBOT_NATIVE_INTEGRATION=1`: **7/7 tests passed** for Read, Stat, List, Glob, Grep, Worker queue deadline behavior, and cancellation after authorization consumption. These exercised the real Worker, Supervisor, systemd/bubblewrap Engine, signed Receipt, adoption, and cleanup path on WSL2.

After wiring the startup Capability Probe, the real Gateway API integration passed again (3/3 tests). The probe returned a valid Supervisor signature, all required isolation/Engine/cleanup checks were true, control-plane capacity was `protected`, and the read-only capability was published. The probe now also mounts its temporary filesystem with the same 8 MiB bound enforced by execution and observes `/proc/<pid>/mountinfo`; namespace, privilege, and tmpfs facts must all belong to the same cgroup process. Its 17th required check, `temporaryFilesystemBounded`, passed in a real systemd/cgroup/Bubblewrap/Engine probe (1/1). The capability resolver tests passed (3/3), including fail-closed behavior when this boundary is false or missing.

The Worker client now rejects execution IPC while that probe is active, keeping the probe's temporary Supervisor workloads exclusive. A dedicated signed-probe concurrency regression passed; `pnpm check` and `pnpm build` also passed after the guard was added.

## Provider protocol mapping

OpenAI Chat now preserves streamed refusal deltas and maps `content_filter`, `length`, `tool_calls`, and refusal outcomes into QMP. OpenAI Responses now preserves refusal deltas and maps `response.incomplete` reasons (`max_output_tokens` and `content_filter`) into canonical finish reasons while retaining response state and usage. The focused protocol suites passed 17/17 tests, and `pnpm check` passed. This covers these conversion cases only; full adapter protocol acceptance across all providers remains pending.

## Repository verification

- `pnpm check`: passed, including repository doctor, lint, storage-write inventory, and TypeScript checks.
- `pnpm build`: passed.
- Latest full `pnpm test` before adding the temporary-filesystem probe check: 49 files passed, 1 file skipped; 296 tests passed, 18 skipped. The focused Worker client suite passed 9 tests with 2 environment-gated skips. Post-change, `pnpm check`, `pnpm build`, capability tests (3/3), and the real Supervisor isolation probe (1/1) passed. Gateway API integration (3/3) was also rerun after the tmpfs check was added. The separately enabled native read integration adds 7 passes (the full suite leaves those environment-gated tests skipped by default).
- `cargo test --workspace --locked --manifest-path apps/gateway/native/Cargo.toml`: Engine 24 tests and Sandbox 4 tests passed; the N-API binding crate has no Rust unit tests.

## S7 primitive performance baseline

Raw samples: [`results-wsl-microbenchmark-2026-12-12.json`](../../apps/gateway/native/spikes/s7-performance/results-wsl-microbenchmark-2026-12-12.json). Method: 20 warmups and 200 measured samples, 1,000 synthetic files / 16 MiB, SQLite WAL with FULL sync at concurrency 1/2/4.

| Primitive | Median | P95 | P99 | Max |
|---|---:|---:|---:|---:|
| Warm read, 64 KiB | 0.24 ms | 0.51 ms | 1.14 ms | 1.79 ms |
| Warm glob, 1,000 files | 0.61 ms | 0.79 ms | 0.87 ms | 0.99 ms |
| Warm grep, 16 MiB | 5.98 ms | 12.70 ms | 13.83 ms | 27.79 ms |
| Atomic write, 4 KiB | 8.05 ms | 10.13 ms | 12.01 ms | 12.03 ms |
| Atomic edit, 4 KiB | 8.13 ms | 11.98 ms | 14.05 ms | 16.21 ms |
| SQLite critical pair, concurrency 1 | 4.06 ms | 6.05 ms | 7.91 ms | 7.98 ms |
| SQLite critical pair, concurrency 2 | 4.00 ms | 5.92 ms | 6.01 ms | 433.80 ms |
| SQLite critical pair, concurrency 4 | 4.02 ms | 6.11 ms | 333.67 ms | 935.47 ms |
| Engine cold protocol startup | 5.83 ms | 10.45 ms | 16.09 ms | 18.68 ms |

This is a local primitive baseline only. It does not measure production Worker dispatch, Gateway idle resources, full sandboxed tool latency, production mutation, or the 72-hour soak; it is not release acceptance. The contention outliers at concurrency 2/4 require correlation against the current asynchronous Writer/full-HTTP benchmark before changing the implementation.

## Initial 4-way HTTP phase diagnostic (small sample)

Ran against the current Gateway code with 2 warmup and 10 measured waves at concurrency 4 (40 samples per tool). All 144 expected executions used unique resource groups, closed successfully, and had adopted/cleaned Receipts. The `allNativeExecutorP95Below300ms` target **failed**: Read 489 ms, Glob 540 ms, Grep 486 ms. Worker `execution.prepare` P95 was 209/244/189 ms respectively, while Worker acquisition wait stayed below 0.11 ms. This points to per-execution sandbox preparation/startup as a major measured cost; the small sample is diagnostic, not release acceptance.

Raw data: [`results-wsl-http-diagnostic-2026-12-12.json`](../../apps/gateway/native/spikes/s7-performance/results-wsl-http-diagnostic-2026-12-12.json).

## Provider completion and tool-result integrity — 2026-12-12

OpenAI Chat now requires a provider `finish_reason` before treating `[DONE]` as a completed response; Anthropic requires `message_delta.stop_reason` before accepting `message_stop`. This follows the documented Messages event lifecycle and prevents the canonical layer from manufacturing a successful `stop` for a truncated stream. OpenAI Chat, OpenAI Responses and Google GenerateContent only publish collected tool calls after a confirmed `tool_calls` finish reason; length, filtered and unknown results discard candidate calls. All four provider codecs now reject unsupported non-text nested Tool Result content instead of silently omitting it, and OpenAI Chat preserves multiple Tool Results in a single QMP tool message. The focused adapter suite passed 16/16; model protocol, invocation, routing, config and Provider State suites passed 61/61; root `pnpm check` passed. Full provider-specific mapping and live upstream acceptance remain outstanding.

## Current workspace revalidation — 2026-12-12

WSL Ubuntu 26.04 登录 shell correctly resolves the pinned Linux Node.js 26.13.0 and pnpm 12.25.1 toolchain. Root `pnpm check` passed. The complete `pnpm test` passed 49 files, skipped 1 environment-gated file, and reported 478 passed / 18 skipped in 311.85 seconds. Gateway real-process recovery, backup and Restore SIGKILL matrices, and Mutation Journal tests passed within this run. The suite does not enable native integration flags, so production Native Mutation remains unverified. The current sample Bot workspace is on `/` (ext4 mounted `rw,relatime,discard,errors=remount-ro,data=ordered`, without project-quota mount options); the repository is on `/mnt/c` (DrvFs/9p). This host therefore does not provide evidence of an enforced per-Workspace hard quota, one of the write-capability gates.

## Project-quota probe — 2026-12-14

The active WSL2 kernel (`6.18.58.1-microsoft-standard-WSL2`) successfully formatted and loop-mounted a disposable 64 MiB ext4 image with `project,quota`, initialized its project quota inode using `-E quotatype=prjquota -I 256`, and mounted it with `prjquota`. A 4 KiB project hard limit was read back through `Q_GETQUOTA`; an oversized write by the unprivileged `nobody` account failed with `Disk quota exceeded`. The earlier root-run write was not a valid enforcement check because a process with `CAP_SYS_RESOURCE` may exceed a hard quota. The disposable image and mount were removed. This verifies ext4 project quota enforcement on a disposable image, not deployment integration. Added `deploy/linux/provision-workspace-quota.sh` for root-operated provisioning of an empty ext4 workspace: it checks filesystem features and mount options, rejects duplicate IDs from the registry and quota report, applies byte/inode hard limits and project inheritance, then verifies project-scoped `statfs` capacity. Bash syntax and six mocked provisioning cases (success, duplicate registry entry, preexisting quota ID, quota-report failure and invalid ID) passed. A second end-to-end probe ran the provisioner against a real disposable ext4 image and exercised real `findmnt`, `tune2fs`, `chattr`, `lsattr` and project-scoped `statfs`; a tiny `Q_SETQUOTA` adapter replaced the missing quota-tools commands. The 4 KiB/10-inode limit was read back through `statfs`, and a 64 KiB write by `nobody` failed with `Disk quota exceeded`. The `setquota`/`repquota` binaries themselves remain unverified because quota-tools are absent. The actual Bot workspace filesystem `/dev/sdd` still lacks the project feature and was not modified.

## Gateway project-quota admission guard — 2026-12-14

Added a fail-closed Gateway verifier for the root-owned project quota manifest emitted by deploy/linux/provision-workspace-quota.sh. It binds Bot ID to the canonical workspace path digest, verifies ext4/project ID/inheritance and byte/inode limits, and checks temporary-growth headroom. NativeMutationExecutor runs this gate before workspace usage scanning, control-plane capacity protection, or Execution creation. The Gateway package check passed; focused verifier and mutation-executor tests passed (2 files, 6 tests), including rejection without scanning or mutation. The WSL Bot workspace remains on /dev/sdd without project quota and was not altered. No real Gateway verification against a provisioned Bot workspace was established in this round; mutation capability remains disabled pending target filesystem provisioning and runtime validation.

### Real ext4 provisioner-to-Gateway verification — 2026-12-14

Installed the Ubuntu quota-tools package in the WSL test environment. On a disposable ext4 image mounted with project quotas, the repository provisioner configured Bot `quota-e2e` with project ID 1234, a 16 MiB hard byte limit and 64 hard inodes. Real `repquota`, `lsattr` and project-scoped `statfs` reported the matching limits. The Gateway TypeScript verifier returned true for 1 KiB required headroom and false for a 32 MiB request. The image, mount and registry were removed by the probe cleanup. This validates the provisioner-to-verifier path on a disposable image; the Bot workspace filesystem `/dev/sdd` is still not provisioned.

### Bash printf -v Gateway verification — 2026-12-14

The self-authored evaluator now supports QorkBot-informed printf -v assignments to scalar names, numeric indexed-array elements and an existing array's element zero while preserving other elements. GNU Bash differential cases passed, and a real Gateway-to-Native Sandbox E2E compared the formatted scalar and array results against /bin/bash. Offline Native Rust workspace tests passed 100 tests. This does not close the remaining Bash compatibility or performance work.

### Bash conditional variable-existence test — 2026-12-14

The evaluator now implements `[[ -v name ]]` for scalar variables and indexed arrays, including empty-but-set scalars, arithmetic array indexes, holes in sparse arrays, and the `[@]`/`[*]` non-empty checks. It matches GNU Bash behavior that an array name itself is not set for `-v`. GNU Bash differential tests passed; the real Gateway → Worker → Supervisor → Native Engine Sandbox test also passed after rebuilding the release engine. Numeric arithmetic indices use the evaluator's bounded arithmetic engine. Other special/indirect parameter forms remain unsupported.

### Bash regular-expression conditionals — 2026-12-14

Added `[[ string =~ regex ]]` using the Native workspace's generic `grep-regex` and `grep-matcher` Rust crates directly, without invoking the Grep tool. Quoted regex source portions are escaped as literals; unquoted regex syntax and expanded pattern variables remain active. Successful matches populate `BASH_REMATCH`; misses replace it with an empty array. GNU Bash differential cases passed for alternation, classes, quantifiers, variable patterns, quoted literal portions, UTF-8 and capture reset. The real Gateway → Worker → Supervisor → Native Engine Sandbox E2E passed, including capture groups and reset after a miss. The Native release workspace built with `--locked`. Invalid regexes return the evaluator's explicit unsupported error, and POSIX/GNU ERE edge compatibility remains open.

## Still required

- Every Gateway restart crash point and Manual Review re-entry remain open. Targeted real-entry tests now cover the five owned statuses (`running`, `awaiting_approval`, `cancelling`, `recovering`, `manual_review`); remaining Launch Coordination, revocation-race, and resource-closure failure cases are listed below.
- AppArmor compatibility on a host where AppArmor is enabled; this WSL environment cannot validate it.
- Production Native Mutation, complete reconciliation and Receipt durability across host power-loss boundaries, and end-to-end Storage Protection acceptance.
- Full Provider Adapter protocol acceptance; current focused suites cover selected conversion, refusal, SSE and frame-boundary cases.
- Reference-host release-scale (1,000 samples) performance acceptance and a 72-hour soak. The WSL 1,000-sample result is not a substitute and misses the <300 ms Native Executor P95 target for Read, Glob and Grep.
- Successful live DeepSeek response; the current credential was rejected upstream with HTTP 402 / billing.

### DeepSeek and Anthropic Messages

The default provider configuration and both protocol suites passed 19/19. `pnpm check` passed. Anthropic Messages holds text and tool calls until message_stop, so intermediate usage frames cannot expose content before a refusal. This delays text delivery until completion. The adapter limits pending text and tool inputs to 1 MiB.

The live gateway smoke request reached deepseek/deepseek-flash through anthropic-messages. The upstream returned HTTP 402 and its balance endpoint reported is_available=false. Successful live text delivery and SSE equality with stored history remain unverified.

### Durable SSE

With QORKBOT_NATIVE_INTEGRATION=1 the api, sse-drain and sse-response-writer suites passed 9/9. The API suite covers scoped access, cursor resume, stale epoch and retention, ordered 256-event replay under backpressure, connection limits and live key revocation. The dispatcher now checks the epoch alongside authorization before each replayed event and batch cursor. The expanded API test passed a focused rerun and pnpm check passed. A 256 KiB event triggered backpressure. Rotating the epoch before drain produced reset and EOF with neither the next stale row nor a stale batch cursor, in two separate scenarios.

### Offline configuration replacement

The installer preserves the old YAML with a same-directory hard link before atomically replacing the active path. The fault test reloads the active file from disk after interruption and verifies the preserved original after resume. Restore installer and external state suites passed 18/18 and pnpm check passed. The configuration filesystem must support hard links. Exception injection does not establish process crash recovery at every phase.

### Restore process crash matrix

The installer suite passed 29/29, including 17 SIGKILL cases in separate Node processes. Each recorded the reached fault point before termination. Coverage includes plan persistence, staging and both replacement boundaries for configuration, workspace and evidence, SQLite preparation and replacement, WAL and SHM preservation, and both sides of quarantine persistence. Resume reloaded YAML, preserved the planned epoch and original database files, and verified paused mode and quarantine. Completed installs rejected duplicate restoration. pnpm check passed. Backup creation crashes and host power loss remain separate.

### Backup crash recovery

The gateway subprocess was killed at eight backup boundaries from requested through mode_restored. Each restart entered paused maintenance. Admin keep rejected incomplete archives and accepted verified manifests, discard removed incomplete owned archives, and recovery returned to ready. The initial focused suite passed 11 tests but synchronous child waits coincided with Writer shutdown timeouts. The asynchronous rerun passed all eight crash cases without those diagnostics. pnpm check passed. Two additional paused-mode SIGKILL cases passed separately with a populated Bot workspace. The partial copy contained only the first of two nested files and failed keep before discard. The complete archive passed keep with both files intact. Both cases verified unchanged source contents, cleared maintenance intent and paused readiness after recovery. pnpm check passed.

### SQLite migration and ownership

GatewayStore passed 49/49 and pnpm check passed. Populated versions 1 through 31 opened at the current schema with all five owned statuses, intact Bot pointers, no foreign key violations and clean integrity diagnostics. The runner now rejects a gap before applying migrations. SIGKILL before and after the v31 ledger insert (both before commit) restored the v30 schema and ledger on reopen, then upgraded with the owner intact. Other crash boundaries remain pending.

### Migration transaction crash matrix

GatewayStore passed 140/140 and pnpm check passed. All 31 migrations ran in WAL mode with FULL sync at three SIGKILL boundaries each. Killing immediately before or after ledger insertion rolled back both schema and ledger. Killing after commit preserved the migrated schema and version. Each case then reopened through GatewayStore at the current version with clean integrity and ownership checks. Versions 2 through 31 had a pre-existing owned Run. This covers process termination, not host power loss.

### Runtime transactions

The runtime suite passed 17/17 and pnpm check passed. Eleven SIGKILL cases exercised admission before and after commit, interactive claim and settlement at Run status, Bot pointer, event insertion and after commit, plus settlement at assistant message insertion. Reopening GatewayStore verified consistent ownership and durable events. Repeating the admission key returned the committed Run or admitted once after rollback. These tests invoke BotRuntime transaction methods and reopen the database directly. Full Gateway startup recovery and statement coverage for additional branches are still pending.

### Full suite and native acceptance

After the transaction crash cases were added, pnpm test passed 49/50 files, 462 tests passed and 18 skipped. The opt-in native subset initially exposed a stale compiled Engine artifact and an incorrect test expectation that the isolated Engine would continue after its one allowed launch. Rebuilding with pnpm build:native and updating the assertion to require process exit after one launch fixed the mismatch. The native integration subset then passed 70/70 across Agent Loop, API, Gateway, native Read, Supervisor and Worker Client. pnpm check passed.

### Google GenerateContent finish reasons

Focused protocol suite passed 9/9 and pnpm check passed. Google finish reasons now map MAX_TOKENS to length, safety and policy blocks to content_filter, known successful termination to stop, function calls to tool_calls, and unrecognized reasons to unknown. This does not constitute complete Google protocol acceptance or live provider verification.

### Mutation Journal crash recovery

pnpm check passed. The Mutation Journal suite passed 5/5, and combined Mutation Journal, Execution Registry, Mutation ACK and Supervisor Receipt suites passed 33/33. Separate Node processes were SIGKILLed before the plan INSERT, after the INSERT but before transaction commit, and after commit. Reopening the database showed rollback for both uncommitted cases and the exact durable plan for the committed case, with intact Store integrity and Ownership. Filesystem replacement and Receipt adoption crash windows remain outside this journal test.


### Mutation 原子替换中断边界

Native Engine 测试通过 3 个独立测试子进程，在 renameat 后/父目录 fsync 前、父目录 fsync 后/Applied 形成前，以及 Applied 已形成/协议响应写出前注入 SIGKILL。三个进程均只留下 engine.ready 与持久化 ACK 后的 execution.mutation_planned 帧，未写出 execution.mutation_applied；重启侧观察到目标内容已替换且没有遗留暂存文件。因此中断后的效果必须视为不确定，不能作为已确认成功。cargo test -p qorkbot-engine 通过 25/25，cargo fmt --all 与根目录 pnpm check 通过。测试位于 WSL Linux /tmp，覆盖进程 SIGKILL，不代表宿主掉电或 Windows 文件系统的持久化保证。Mutation-specific Receipt Adoption 与自动/人工恢复对账链路仍未验收。


### Receipt Adoption 提交后中断恢复

三个 Gateway 子进程 SIGKILL 边界均覆盖：预留 Receipt 文件硬链接到最终 .receipt 名称后、源 .reserve 删除前；Receipt import/adoption 的 Writer 事务提交后、spool 清理前；以及 spool 文件 unlink+目录 fsync 后、spool_deleted_at Writer 提交前。首种重启时保留最终收据并清除多余 reservation 后完成导入；第二种重启前 SQLite 显示 Receipt 已 adopted、删除标记为空且 spool 文件仍存在；第三种数据库相同但 spool 文件已不存在。完整 Gateway 重启均幂等恢复 Run、补齐 spool_deleted_at，最终 Tool Call 为 succeeded 且 spool 无残留。Gateway 启动恢复场景通过；该轮 Receipt Spool 与启动恢复测试为 10/10，根目录 pnpm check 通过。Mutation-specific 自动对账仍未覆盖。


### 非预留 Receipt 临时文件恢复

独立进程分别在 .tmp 文件 fsync 后/最终链接前、以及最终 .receipt 硬链接后/.tmp 删除前遭 SIGKILL。重启恢复读取受保护的临时文件，检查 Receipt 结构、Execution 存在和哈希文件名绑定；第一种状态发布最终名称后清理临时文件，第二种状态确认最终文件相同后清理残留临时名。Receipt Spool 单测通过 11/11，结合 Gateway 启动恢复为 12/12，pnpm check 通过。损坏/未完成临时文件会保留，不自动清除；宿主掉电持久性仍未验证。


### Mutation 缺失 Applied Receipt 的 Recovery Gate

新增 Write Mutation Plan 已持久化、Supervisor 关闭执行资源但 Execution outcome/effect 为 unknown、且没有 Applied Receipt 的场景。Recovery Gate 返回 manual_review，持久化 execution_outcome_unresolved Review，Run 保持 Bot active_run 所有权、Tool Call 仍绑定原 Execution，Settlement Safety 拒绝结算。Mutation Journal 测试通过 6/6，pnpm check 通过。该测试直接构造数据库中的 unknown 关闭状态；真实 Engine SIGKILL 的文件状态窗口由独立 Native Engine 测试覆盖，二者尚未组成完整生产 Gateway 端到端测试。


### 最新完整与原生集成复验

新增 Mutation 缺失 Applied Receipt 的 Recovery Gate 场景后，根目录 pnpm check 通过，pnpm test 通过 49/50 个文件（469 passed、18 skipped）。cargo test --workspace --locked 通过 Engine 25 项、Sandbox 4 项，Native Binding 无 Rust 单测。启用 QORKBOT_NATIVE_INTEGRATION=1 后，API、Gateway、Native Read 三个套件通过 23/23；包含真实 Worker-backed Read，以及 Gateway、Worker、Supervisor 同时 SIGKILL 后重启并保持 Run Manual Review。Native Write 仍未开放，因此这不等于生产 Mutation 全链路验收。


### Gateway HTTP 原生工具 1,000 样本性能测量

在 WSL2 ext4、Node v26.13.0、4 并发下，通过完整 Gateway HTTP → Admission → AgentLoop → NativeReadExecutor → Worker/Supervisor/Engine → Receipt → Settlement 链路，以 Mock Provider 对 Read、Glob、Grep 各采集 1,000 个实测样本，另有 20 波预热；开启阶段诊断。3,240/3,240 次 Execution 成功关闭，3,240 个资源组唯一，3,240 个 Receipt 均 adoption 并清理。Native Executor P95/P99：Read 524/584ms、Glob 713/1,452ms、Grep 710/1,109ms；对应 HTTP P95 为 1,065ms、1,578ms、1,768ms。事件循环延迟 P95/P99 为 2.23/4.82ms，最大值 2,212ms。三个 Native Executor P95 均未达行动方案的 300ms 目标，因此性能验收判定失败；不变量通过。此数据仅适用于 WSL2 Mock Provider 测量，不代表参考主机发布验收或真实上游响应时间。完整指标保存在 `apps/gateway/native/spikes/s7-performance/results-wsl-http-full-toolchain-concurrent-4-1000-2026-12-12.json`；临时 Gateway 数据目录已清理。


### Provider SSE 帧边界修复

`FetchHttpSseTransport` 原先在拆帧前按整个网络读取缓冲区的字符长度限长，可能误拒同块内多个合法帧，并低估非 ASCII 帧的 UTF-8 大小；分块到达的 CRLF 也可能无法识别。现调整为逐个完整帧按 UTF-8 字节数校验、单独限制未完成的尾帧，并将 CR、LF、CRLF 统一识别。Gateway protocol、四类 Provider Adapter、DeepSeek 默认配置与模型路由焦点套件通过 33/33，覆盖合并帧、多字节 UTF-8 超限，以及跨读取块的 CRLF；根目录 `pnpm check` 通过。完整 Provider Adapter 与真实上游协议验收仍未完成。


### Agent Loop 审批等待重启恢复

新增恢复用例：先生成持久化 Ask Approval，再重启 Agent Loop 并运行 `recoverOwnedRuns()`。恢复结果保持 `awaiting_approval`，Approval 保持 pending，Tool Call 仍等待审批，Bot 的 active Run 指针保持不变，Provider 调用次数仍为 1。Agent Loop 套件通过 20 项、4 项跳过；根目录 `pnpm check` 通过。该用例重建 Agent Loop 但复用 Store，不替代真实 Gateway 进程 crash/restart 矩阵。

随后新增 Gateway 崩溃/重启恢复测试：先由 scripted Provider 生成 pending Ask Approval；用 Gateway 真实入口启动子进程并 SIGKILL，再次以真实入口启动并经 SIGTERM 正常停止。每次重启后都检查 Run、Tool Call、Approval 保持等待，Bot 仍持有 active Run，`model_invocations` 数仍为 1。该测试通过；根目录 `pnpm check` 通过。它证明 pending Approval 在 Gateway 进程中断后可恢复且 Provider 不会重派。

检查 Run Lifecycle 图后发现 `recovering` 是持有 Bot Ownership 的状态，却没有 Runtime 路径将其恢复，`AgentLoop.#drive()` 会直接返回该状态。现将 Recovery Gate 流程改为：先由 Storage Writer 原子提交 `running → recovering` 和 `run.recovery_started`；验证成功后，在同一事务内恢复 `recovering → running` 并写 `run.recovery_resumed`；不确定 Execution 仍转 `manual_review`，允许 cancellation intent 从 `recovering` 转为 `cancelling`。Recovery Gate 拒绝自动重放不安全副作用的边界保持不变。Agent Loop 两项聚焦用例通过（恢复 Checkpoint 与 recovering 中取消）；Gateway 真实进程重启测试通过，覆盖已提交响应从 `recovering` 续跑、持久 cancellation 安全终止和既有队列/定时任务恢复；根目录 `pnpm check` 通过。所有五种 owned Run 状态现均有真实 Gateway 入口恢复样例，但完整崩溃点矩阵与 Manual Review 再处理仍未完成。 Agent Loop 与 Gateway 两个完整测试文件随后通过 35 项、5 项环境条件跳过；当轮根目录 pnpm check 通过。


### Mermaid 图表渲染

2026-12-12 通过根目录 `pnpm run validate:diagrams`，使用固定版本 Mermaid CLI 12.2.0 将三个架构/计划文档中的全部图表渲染为 SVG：`docs/architecture/gateway.md` 101/101、`docs/architecture/model-gateway-v0.1.md` 19/19、`docs/plans/action-plan.md` 101/101，共 221/221。脚本同时比较 Mermaid 代码块数量与实际 SVG 文件数量。19 张联系表完成目视检查；对比例极宽、缩略图不易辨认的图另行查看原尺寸，未发现空图或裁切。渲染文件写入系统临时目录并在脚本结束时清理，没有写入仓库。


### 完整 workspace 与原生集成复验

2026-12-12 根目录 `pnpm check` 通过。完整 `pnpm test`：49 个测试文件通过、1 个文件因原生集成环境条件跳过；473 项通过、18 项跳过。随后使用 `QORKBOT_NATIVE_INTEGRATION=1` 定向运行 API、Gateway 与 Native Read 套件，23/23 通过：包括真实 Worker/Engine 的 Read、Stat、List、Glob、Grep，Approval/SSE API，以及 Gateway、Worker、Supervisor 同时遭 SIGKILL 后保留原 Run 并进入 Manual Review 的恢复场景。该轮覆盖了未启用原生标志时跳过的集成用例；不覆盖 AppArmor 已启用主机兼容性、生产 Native Mutation 或宿主掉电持久性。


### DeepSeek 实际 Provider smoke

使用 `config.yaml` 当前默认 `deepseek/deepseek-flash`、Anthropic Messages 通道运行一次完整 Gateway HTTP streaming smoke。Provider 请求到达上游，响应被解析并归类为 HTTP 402 / `billing`；SSE 流没有回答文本，Run 以失败结束。配置路由和传输正常，但此次无法证明模型回答验收通过，原因是上游账号/额度拒绝。诊断不保留响应正文、API 密钥或用户提示内容。需额度恢复后再次运行 `pnpm --filter @qorkbot/gateway provider:smoke`。


### 限流状态清理热路径性能诊断

模型路由原来在每次模型请求前都经 Storage Writer 提交一次清理 Retry-After 过期状态的事务。由于通道筛选已使用 `cooldown_until > now` 即时判断是否仍在冷却，该清理不必同步发生在每个请求。现在 `ModelRoutingCatalog` 将此清理合并并节流到每秒最多一次；过期状态的路由判定不延迟，持久健康状态归一化延迟最多一秒。

WSL2 ext4、4 并发、20 波预热、200 测量波（Read/Glob/Grep 各 800 个样本）的初步全链路诊断后，按相同样本规模重跑 1,000 样本/工具（250 测量波）。优化后 Native Executor P95 Read/Glob/Grep 为 475/501/802ms；HTTP P95 为 962/1,172/1,977ms。优化前 1,000 样本基线分别为 Native Executor 524/713/710ms、HTTP 1,065/1,578/1,768ms，因此 Read/Glob 改善而 Grep 退化，三者都未达到 300ms。限流清理 Writer 命令分别从 2,000 次降至 178/232/254 次。3,240/3,240 Execution 均关闭成功，3,240 个资源组唯一且所有 Receipt 均 adoption 并清理；事件循环延迟 P95/P99 为 2.22/4.62ms。Grep 阶段 Alert/Retention Writer 命令排队 P95 分别为 2,094/3,335ms，提示后台写入排队值得进一步分析。此为 WSL2 Mock Provider 诊断，不代表参考主机验收。完整 1,000 样本复测：[`results-wsl-http-full-toolchain-concurrent-4-rate-limit-coalesce-20x250-2026-12-12.json`](../../apps/gateway/native/spikes/s7-performance/results-wsl-http-full-toolchain-concurrent-4-rate-limit-coalesce-20x250-2026-12-12.json)。初步 800 样本诊断：[`results-wsl-http-full-toolchain-concurrent-4-rate-limit-coalesce-20x200-2026-12-12.json`](../../apps/gateway/native/spikes/s7-performance/results-wsl-http-full-toolchain-concurrent-4-rate-limit-coalesce-20x200-2026-12-12.json)。

进一步检查同一 1,000 样本的阶段数据：Grep 的 Native Executor P95 为 802ms；Worker `execution.prepare`、`execution.launch`、`execution.stop` 请求 P95 分别约为 241ms、49ms、78ms。Grep 阶段 Alert/Retention 命令仅采到 11/5 个样本，其 P95 延迟不能单独证明它们是根因。当前证据将优化方向指向每次执行的 Sandbox/Engine 准备与关闭，以及 Writer 竞争的进一步分解；不得通过复用 Engine 绕过架构要求的 per-execution 生命周期。指标仍未达标，下一步需在完整发布样本下进一步拆解 Supervisor prepare/close 成本，再选择保留安全不变量的优化。


### Google GenerateContent 提示级拦截终态

Google GenerateContent Adapter 现在识别无候选项响应中的 `promptFeedback.blockReason`，将提示级拦截映射为规范 `content_filter`（未知阻止原因映射为 `unknown`），并避免后续候选内容或工具调用覆盖拦截终态。补充 LANGUAGE、IMAGE_SAFETY、IMAGE_PROHIBITED_CONTENT 与 IMAGE_RECITATION 候选终止原因映射。Provider Adapter、Gateway protocol 与模型路由聚焦测试通过 42/42，根目录 `pnpm check` 通过。该验证使用 fixture transport；真实 Google 上游响应和完整 Provider 映射矩阵仍未验收。

随后按 Google API 当前 `Candidate.finishReason` 枚举补齐 CONTINUATION、ESCALATION、PUP_LIMITED_DISABLED 和其余已列图像生成终止状态；将 FINISH_REASON_UNSPECIFIED 视为未证明完成，不再产生成功终态。适配器测试逐一覆盖文档列出的枚举和未知未来值，并验证未指定终态会由统一 ModelGateway 报告 `missing_terminal_event`。同一焦点组 42/42 通过，根目录 `pnpm check` 通过。协议定义见[Google GenerateContent API 参考](https://ai.google.dev/api/generate-content)。

OpenAI Chat 编码器和适配器现也解析 deprecated `function_call` 分块，把分帧参数增量组装为 QMP 工具调用；只有 `function_call` 终止原因到达后才发布调用。此路径由 OpenAI 官方 Chat Completions 协议定义为已弃用字段，但仍有文档描述；相关 Provider/Gateway/路由焦点组 43/43 通过，根目录 `pnpm check` 通过。见[OpenAI Chat API 参考](https://developers.openai.com/api/reference/resources/chat)。

随后完成结束原因映射逐值回归：OpenAI Responses 覆盖 max_output_tokens、max_messages、content_filter、steered 与未知原因；Anthropic 覆盖七种官方 stop reason 和未知原因；Google 覆盖全部 Candidate.finishReason 与 PromptFeedback.blockReason 文档枚举及未知值；OpenAI Chat 覆盖 stop、length、tool_calls、content_filter、deprecated function_call 和未知值。Google FINISH_REASON_UNSPECIFIED、BLOCK_REASON_UNSPECIFIED 均不会被误判为有效成功结束。Provider Adapter/Gateway protocol/路由焦点套件通过 44/44，根目录 `pnpm check` 通过。参考：[OpenAI Responses 结束事件](https://developers.openai.com/api/reference/resources/responses/streaming-events)、[OpenAI Responses incomplete reason](https://developers.openai.com/api/reference/resources/responses/methods/retrieve)、[Anthropic Messages API](https://docs.anthropic.com/en/api/messages)、[Google GenerateContent API](https://ai.google.dev/api/generate-content)。真实上游成功请求仍需独立验收。


### 全量 Workspace 回归（协议映射更新后）

2026-12-12 在当前 WSL workspace 执行根目录 `pnpm test`：49 个测试文件通过、1 个 `native-read-executor` 文件因 `QORKBOT_NATIVE_INTEGRATION` 环境门控跳过；488 项通过、18 项跳过，耗时 304 秒。网关重启、Admin Socket、Restore、Store migration、Agent Loop、Execution Registry、Storage Writer、Provider State、Provider protocol 与路由等测试均通过。根目录 `pnpm check` 也通过。该轮未设置 Native 集成开关，因此 native-read-executor 文件内 7 项仍未执行；另有 AppArmor 主机、安全写入、真实 Provider 成功返回、参考主机性能和 72 小时 Soak 未被本轮覆盖。

随后以 `QORKBOT_NATIVE_INTEGRATION=1` 运行 `tests/api.test.ts`、`tests/gateway.test.ts`、`tests/native-read-executor.test.ts`，24/24 通过：7 个真实 Native Read executor 用例全部执行，并与 API/Gateway 重启恢复及并发 SIGKILL 场景通过。该命令仍只启用 Read 集成；不能证明 Native Mutation 生产写入、AppArmor 主机兼容或掉电耐久性。


### Manual Review 二次重启保持

对带有 unknown Execution 的真实 Gateway Recovery Review 用例增加第二次进程重启：第一次启动 Recovery Gate 将 Run 转为 `manual_review` 并打开 Review；SIGTERM 关闭后再次使用同一 Data Directory 启动。第二次启动后断言 Review id/status 仍为原记录且 open、Run 仍为 `manual_review`、Tool Call 仍 `executing` 并指向同一 Execution、Bot Ownership 保持，`model_invocations` 仍为 1。Gateway 定向测试通过，根目录 `pnpm check` 通过。这证明持久 Manual Review 可被 Gateway 再次启动恢复并且不会自动重新调用 Provider；不涵盖审查证据输入和安全 resume，也不等同于所有崩溃提交点矩阵。


### Manual Review 签名证据复核与安全恢复

新增管理员 `POST /api/ops/recovery/reviews/{reviewId}/reconcile`。它不接受调用方提交的自定义证据对象，而是按 Review 绑定的 Execution 从本机保护的 Receipt Spool 读取 Worker/Supervisor Handoff；已有启动时验证并导入数据库的签名证据也可交 Recovery Gate 复核。Recovery Gate 在单个 Writer 事务中检查 Bot Ownership、Checkpoint、Provider 终态、Execution 闭合和 Receipt 采纳；只有 `resume` 决策会把 Review 标记 resolved 并审计放行，其他决策保持 Run 隔离及 Review 活跃。Handoff Receipt adoption 也调整为在 `recovering` 恢复流程中使用同一事务短暂进入数据库触发器要求的 `running` 状态，再交由 Gate 完成验证；此过程不会向外部调度器发出动作。未知 Read 结果用例确认仍留在 `manual_review`。真实格式的 Worker Handoff、Supervisor 签名和成功 Read Receipt 已通过 Admin Socket 端到端导入，Receipt 被采纳后 AgentLoop 完成 Run；Review 记录 resolved，Handoff/Receipt Spool 被清理。`tests/execution-registry.test.ts` 17/17 通过；Admin Socket 的导入续跑端到端用例和证据不足隔离用例通过；新增测试 fixture 后根目录 `pnpm check` 也通过。本验证使用签名 Fixture，不代表 Native Worker 宿主进程产生证据的实机验收。


### S7 事件保留扫描索引与单并发完整基线

根据此前 4 并发 Writer 阶段数据增加 Migration 032：为 `events(created_at,id)`、`job_runs(created_at,id)` 和 `tool_calls(updated_at,id)` 增加保留扫描索引；事件保留事务先按 `created_at` 索引检查是否存在过期事件，没有过期候选时跳过带多重关联条件的完整事件查询，删除资格、事件 ID 顺序和保留游标规则不变。事件保留聚焦测试通过 7/7，覆盖清理行为、恢复保护条件及三类时间范围索引的查询计划；根目录 `pnpm check` 通过。

随后以更新后的 Migration 和执行计划跑完整 1 并发 HTTP 基线：WSL2 ext4、Node 26.13.0、12 个可见 CPU、20 波预热、Read/Glob/Grep 各 1,000 个实测样本，Worker/Supervisor/Engine 生命周期每次 Execution 独立，Mock Provider。Native Executor P95/P99：Read 216/227ms、Glob 231/265ms、Grep 288/477ms；三者 P95 均低于 300ms。HTTP 端到端 P95 为 378/507/729ms，因此该 P95 目标只对 Native Executor 指标成立，HTTP 全链路整体仍较慢。3,060/3,060 Execution 关闭成功、资源组唯一，Receipt 均 adoption 并清理；事件循环延迟 P95/P99 为 1.79/3.17ms。Grep 阶段有一个约 25.6 秒的 Alert Writer 长尾样本，并与事件循环最大值约 25.0 秒同时出现；该命令仅 21 个样本，不能据此判断 SQL 自身耗时或根因，尾部暂停仍需单独调查。当前结果只证明 WSL2 单并发基线，不替代参考 4 核/8 GiB/本地 SSD 主机验收；2/4 并发完整样本与 72 小时 Soak 尚未完成。完整原始报告：[`results-wsl-http-retention-index-concurrent-1-1000-2026-12-12.json`](../../apps/gateway/native/spikes/s7-performance/results-wsl-http-retention-index-concurrent-1-1000-2026-12-12.json)。


### CLI Proxy API 实际模型 Smoke

在 `config.yaml` 增加 Provider `cli-proxy-api`，显示名 `CLI Proxy API`，OpenAI Chat Completions 模式、`gpt-6-luna` 模型和默认模型；Gateway 顶层默认仍为 `deepseek`。凭据通过项目 `.env` 的 `CLI_PROXY_API_API_KEY` 注入，未写入 YAML。配置测试和根目录 `pnpm check` 通过；通用 Provider smoke 指定 `QORKBOT_PROVIDER_SMOKE_PROVIDER=cli-proxy-api`、`QORKBOT_PROVIDER_SMOKE_MODEL=gpt-6-luna`，真实 Chat Completions 请求成功返回非空文本，Gateway Run 完成。持久化证据校验确认渠道 ID `yaml-cli-proxy-api`、显示名 `CLI Proxy API`、模型 `cli-proxy-api/gpt-6-luna`、协议 `openai-chat`、传输状态 `succeeded`。报告不保留回复正文或 API Key。

### S7 双并发完整性能样本

[原始报告](../../apps/gateway/native/spikes/s7-performance/results-wsl-http-retention-index-concurrent-2-1000-2026-12-12.json) 使用 WSL2 ext4、20 轮预热和 500 轮双并发测量，每种工具 1,000 个样本。Native Executor P95 分别为 Read 294.78 ms、Glob 307.05 ms、Grep 378.02 ms。仅 Read 满足 300 ms 目标。含预热共 3,120 次执行，资源组全部独立，执行全部成功关闭，回执均已采纳并清理。参考主机仍需独立验收。

### 模型首段正文延迟分解

在 S7 四并发测试运行期间，使用独立临时 Bot 和 cli-proxy-api/nvidia/nemotron-3.5-lightning:free 实测。时间为从客户端发起请求起算的累计毫秒。首帧可以只含元数据，不能当作正文。

| Run | 进入上游传输 | 首个 SSE 数据帧 | 首个规范化文本增量 | 客户端首段正文 | 流结束 |
|---|---:|---:|---:|---:|---:|
| a64f7b7f-ee28-48e6-bd25-d2502f47f8e5 | 94 | 612 | 2024 | 2025 | 2111 |
| 0c439418-9f94-4d37-8fa2-3115d17190ce | 95 | 595 | 3768 | 3769 | 3936 |

两次均只请求上游一次，流式正文 29 字符，与持久化结果一致。第二次启用了无到期限流记录时跳过清理写入的优化。两次均已启用小回复单事务提交。样本无法证明端到端提速。正文转发均约 1 ms，主要等待发生在进入传输后至规范化首段文本之间，含网络、代理、推理和解析。

### 2026-12-13 网关本地模型响应基线

运行 `pnpm --filter @qorkbot/gateway benchmark:model 100`，单 Bot 串行对话，预热 10 次，测量 100 次。使用本地即时返回两段正文的模拟适配器，通过 HTTP Chat Completions 和 SSE 接收并核对完整文本与结束帧。未请求远端模型。测量期间另有四并发 S7 测试运行，结果仅用于负载下的诊断。

| 耗时（ms） | P50 | P95 | P99 |
|---|---:|---:|---:|
| 请求至适配器开始执行 | 43.99 | 57.96 | 77.01 |
| 请求至客户端收到首段正文 | 45.21 | 59.93 | 82.31 |
| 请求至客户端读完响应 | 69.72 | 90.21 | 109.76 |
| 首段正文至读完响应 | 23.34 | 39.12 | 42.90 |

迁移 033 新增 runs(status, created_at, id) 索引，队列计数及活动任务查询均通过 EXPLAIN QUERY PLAN 覆盖索引检查。存储及容量测试 155 项通过，包含 v33 迁移前、提交前和提交后强制中断恢复。未对正在运行的四并发基准应用此迁移。

停止四并发负载后用相同参数复测 100 次，首段正文 P50/P95/P99 为 40.58/63.94/71.94 ms，完整响应为 61.92/88.15/99.35 ms。两组均使用相同代码，不能据此判断改动带来的提速。

### S7 四并发完整样本（迁移 032）

[原始报告](../../apps/gateway/native/spikes/s7-performance/results-wsl-http-retention-index-concurrent-4-1000-2026-12-12.json) 记录每工具 20 轮预热和 250 轮四并发测量。Read、Glob、Grep 各 1,000 样本，执行器 P95 为 439.16、461.35、550.65 ms，均超过 300 ms。HTTP 全程 P95 为 906.88、1071.82、1557.98 ms。事件循环延迟 P95 1.97 ms。3,240 次执行全部使用独立资源组，成功关闭并采纳、清理回执。期间同机运行过其他测试，须在独占参考主机复测。

### 2026-12-13 长稳测试入口演练

使用独立 ext4 数据目录，经 HTTP、模拟供应商和真实 Native 只读工具循环执行 Read、Glob、Grep。每个窗口记录 RSS、事件循环延迟、工具和 HTTP 延迟，检查 Ownership。逐次检查执行数量、关闭状态和回执，结束时核对资源组唯一性。JSONL 文件使用独占创建，窗口写入后同步到磁盘。仅有 completed 记录且 duration72h 为 true 才能证明运行时长达到 72 小时，仍须单独审核其他发布指标。

[短时演练](../../apps/gateway/native/spikes/s7-performance/soak-check-2026-12-13.jsonl) 持续 8.482 秒，21 次执行通过检查，duration72h 为 false。演练与 v33 四并发复测的 Read 阶段存在短暂重叠。正式测试应在性能达标后使用独占参考主机，从项目根目录执行：

```bash
QORKBOT_S7_CONCURRENCY=4 QORKBOT_S7_CONTEXT_RESET_EVERY=60 QORKBOT_S7_STORAGE_DETAIL=1 QORKBOT_S7_SOAK_SECONDS=259200 pnpm --filter @qorkbot/gateway exec node --import tsx native/spikes/s7-performance/concurrent-http-toolchain.mjs "$PWD/soak-$(date +%s).jsonl"
```

正式长稳运行使用 Node 直接加载 TSX，避免 CLI 包装器截断 SIGINT/SIGTERM 后不写入 `failed` 终态；运行中止时必须确认最后记录为 `failed`，若没有则该 JSONL 不可作为验收证据。长稳报告核验命令为 `node apps/gateway/native/spikes/s7-performance/verify-soak.mjs <报告路径>`。退出码 2 表示报告损坏、不完整或测量间隔超过 240 秒（60 秒窗口加三个 60 秒 Run 等待期限）。退出码 1 表示时长不足或至少一个窗口 P95 触及阈值。退出码 0 仅表示该报告的时长、计数、连续性、Native Executor `<350 ms`、Gateway HTTP `<850 ms` 与 Event Loop `<20 ms` 检查通过。窗口最差 P95 用于诊断，不能替代发布样本的总体 P95 或独立主机核验。加入存储字段校验后，早期缺少存储数据的报告返回 2；当前 `http-soak` / `verify-soak` 测试 8/8 通过，其中 4,320 个窗口为合成测试数据，不计入真实长稳时长。

### 2026-12-13 渠道并发与长稳存储核验

迁移 034 为 prepared 和 dispatched 状态的模型请求建立渠道局部索引，路由选择和派发前检查均经执行计划验证。2,804 条记录的临时表上，相同的空活跃集合计数执行 1,000 次从 234.6 ms 降至 3.3 ms。v34 的三项 SIGKILL 迁移恢复测试通过。此微基准不能推算远端响应提速。

[存储演练](../../apps/gateway/native/spikes/s7-performance/soak-storage-2026-12-13.jsonl) 与 v33 的 Glob 阶段重叠。测量 5,737 ms 共 12 次执行，核验返回 1。核验器统计数据库和 WAL 峰值、剩余空间与 inode 最低值，拒绝缺失或非法字段，剩余为零时报告耗尽。时长按最后采样时间减起始时间计算，排除最终报告写入时间。新采集器按最后窗口采样时间判定是否结束。


### S7 四并发完整样本（2026-12-13，数据库迁移 v33）

[原始报告](../../apps/gateway/native/spikes/s7-performance/results-wsl-http-v33-concurrent-4-1000-2026-12-13.json) 包含每工具 1,000 个测量样本和 20 波预热。Native Executor Read、Glob、Grep P95 分别为 451.75、534.74、656.23 ms，均未达低于 300 ms 的目标。HTTP 全程 P95 分别为 857.85、1128.28、1634.91 ms。事件循环延迟 P95 为 2.09 ms。3,240/3,240 次执行均成功关闭，资源组全唯一，回执全部采纳并清理。

此报告运行在迁移 v33。它包含 v33 的运行状态索引，不包含 v34 的渠道活跃模型请求局部索引。测量来自 WSL2，而非 4 核、8 GiB、本地 SSD 的独立验收主机。完整 WSL Gateway 检查通过。新的 SSE 解析和响应修复在后续检查中验证，未包含于此性能报告。


### S7 四并发完整样本（2026-12-13，迁移 v34 当前代码）

[原始报告](../../apps/gateway/native/spikes/s7-performance/results-wsl-http-v34-concurrent-4-1000-2026-12-13.json) 对 Read、Glob、Grep 各收集 1,000 个 Native Executor 样本，另有 20 轮预热。P95 分别为 450.57、479.00、556.66 ms，均超过 300 ms 目标。HTTP 全程 P95 分别为 879.05、1021.17、1216.00 ms。事件循环延迟 P95 为 2.02 ms。3,240 次执行全部成功关闭，资源组唯一，回执全部采纳及清理。

Worker 请求阶段显示执行准备占主要固定成本，三种工具的 execution.prepare P95 分别约 186、186、189 ms，execution.stop P95 约 66 ms。告警和事件保留清理的低频写入在 Grep 阶段出现 0.60 至 0.69 秒长尾，但不足每工具样本 1%，不能单独解释 Executor P95。完整 WSL Gateway 检查通过。结果仍为 WSL2，需在参考主机复验。

### Supervisor 准备阶段分项测量

设置绝对路径环境变量 QORKBOT_PREP_TIMINGS_PATH 可选择性记录 Supervisor 阶段数据，默认关闭。输出仅包含阶段毫秒数，不进入签名证据或授权决策。三个执行演练的配置校验耗时为 54.58、0.37、0.45 ms，路径检查为 5.05、4.31、4.12 ms，Engine 启动至握手就绪为 72.73、49.65、40.01 ms，隔离边界检查为 12.46、10.92、16.85 ms，总准备耗时为 147.84、67.37、62.94 ms。首次配置验证含初始化成本。样本仅为一次串行短测，尚不足以验证四并发下的阶段分布。完整 Gateway 检查通过。

### Supervisor 准备阶段四并发完整样本

[基准报告](../../apps/gateway/native/spikes/s7-performance/results-wsl-http-v34-prep-timings-concurrent-4-1000-2026-12-13.json) 与阶段计时 JSONL `/tmp/qorkbot-prep-v34-concurrent-4.jsonl` 对应，采集 3,240 条准备记录，包括预热与测量。准备阶段 P50/P95/P99 毫秒如下：profile validation 0.30/0.50/0.84，path validation 4.57/7.90/10.16，Engine spawn 至 ready 64.15/133.03/154.14，boundary verification 32.92/53.64/61.39，总准备 110.13/175.96/193.72。该全量计时报告下 Read、Glob、Grep Executor P95 为 436.44、438.48、500.38 ms，仍高于 300 ms。HTTP 全程 P95 为 841.2、916.8、1148.6 ms。3,240/3,240 执行关闭和 Receipt 清理通过。事件循环 P95 为 1.97 ms，单次最大值为 464 ms，需在独占主机复验。

### 2026-12-13 模型响应与告警扫描性能优化

迁移 035 为告警扫描的 unknown Model Invocation 和 Usage 查询添加局部索引；告警 reconciliation 在每次扫描中复用 SQL prepared statements，避免对每条未定价用量反复编译语句。Agent Loop 复用开始时已读取的不可变 Run deadline，删除两个冗余 SQLite 读取。迁移执行计划断言、告警测试和 Agent Loop 测试通过；`pnpm --filter @qorkbot/gateway check` 通过。

[单独运行的最终四并发报告](../../apps/gateway/native/spikes/s7-performance/results-wsl-http-v35-final-concurrent-4-1000-2026-12-13.json) 使用 WSL2 ext4、Mock Provider、20 波预热、Read/Glob/Grep 各 1,000 个测量样本；运行期间没有并行模型基准。Native Executor P95 为 394.35/429.09/487.71 ms，HTTP 全程 P95 为 762.36/895.48/1125.38 ms；事件循环延迟 P95/P99/最大值为 2.06/3.58/95.16 ms。3,240/3,240 Execution 成功关闭，资源组唯一，Receipt 全部采纳并清理。与此前同阶段的 v34 准备阶段诊断相比，Executor P95 约下降 10%/2%/3%；Read、Glob、Grep 仍未达到 300 ms 目标。

优化前一次四并发 S7 样本中，Grep 阶段告警命令最大等待约 5,573 ms、事件循环最大延迟约 5,482 ms；局部索引和 SQL prepared-statement 复用后，单独运行的最终样本中 Grep 告警命令 P95/最大值约 313 ms、全局事件循环最大值 95 ms。该变化与告警扫描批量逐条处理历史 `tokens_only` 用量相符。阶段计时 JSONL `/tmp/qorkbot-prep-v35-final-concurrent-4.jsonl` 共 3,240 条；准备阶段 P95 为 profile validation 0.43 ms、path validation 5.93 ms、Engine 启动至 ready 128.11 ms、boundary verification 50.68 ms、total 166.20 ms。模型本地 Mock HTTP 基准（250 次、无并发）首段正文 P95 从 64.64 ms 降至 52.93 ms，完整响应 P95 从 88.02 ms 降至 73.88 ms。S7 负载下另测 100 次的首段正文/完整响应 P95 为 58.63/83.67 ms；先前同场景为 59.01/87.75 ms，幅度较小。两组均使用本地即时 Mock Adapter，不能代表真实上游模型推理速度；真实 Provider 样本中客户端首段正文转发约 1 ms，主要等待在代理、网络与模型推理阶段。参考主机性能验收和 72 小时 Soak 仍未完成。

最后使用已配置的 `cli-proxy-api/nvidia/nemotron-3.5-lightning:free` 经网关运行 3 次真实 Provider smoke，均单次派发、Run completed，流与持久化回复一致（29 字符）。从请求开始到上游派发为 67/74/74 ms；客户端首段正文为 2,496/2,834/3,874 ms，中位数 2,834 ms；流结束为 2,571/2,914/3,956 ms。上游首 SSE 帧为 531/614/1,214 ms，正文比首帧更晚 1.88/3.26/2.66 秒，客户端转发只比规范化文本增量晚约 1 ms。3 次样本显示网关前置处理约 70 ms，主要响应等待在 Provider 首段生成阶段；不能据此证明上游模型本身提速。

### 2026-12-13 ext4 Engine 路径校正与模型响应复测

此前标记为 ext4 的 v35 HTTP 基准仍从 `/mnt/c` 启动 Engine 二进制，不能作为纯 ext4 的最终数据。本次基准先将 Engine 复制到 Gateway 临时 ext4 数据目录，再运行 WSL2 Ubuntu 26.04、Node 26.13.0、4 并发、20 波预热及每工具 1,000 样本。报告确认 `engineBinaryFilesystem=ext4`。Read/Glob/Grep Native Executor P95/P99 为 370.69/387.95、380.23/408.48、438.22/495.98 ms；HTTP P95 为 723.60、832.49、1,005.32 ms。事件循环延迟 P95/P99/最大值为 2.04/3.41/29.57 ms。3,240/3,240 次执行关闭成功，资源组唯一，Receipt 全部采纳并清理。300 ms Native Executor P95 目标仍未达，当前结果也不替代参考主机发布验收。完整报告：[`results-wsl-http-v35-ext4-engine-concurrent-4-1000-2026-12-13.json`](../../apps/gateway/native/spikes/s7-performance/results-wsl-http-v35-ext4-engine-concurrent-4-1000-2026-12-13.json)。

阶段计时共 3,240 条：profile validation P95 0.41 ms、path validation 0.12 ms、Engine spawn 至 ready 99.85 ms、boundary verification 45.51 ms、总准备 137.95 ms。由于每次执行都创建并验证独立隔离 Engine，这部分是当前 Native Executor 的主要固定成本；不跳过这些安全检查。

重新运行本地 Mock HTTP 模型延迟样本 250 次、串行：Provider 派发 P95 49.76 ms，客户端首段正文 P95 50.54 ms，完整流 P95 69.87 ms。该结果相对既有 64.64/88.02 ms 基线分别降低约 22%/21%，只反映网关与即时 Mock 的本地开销。

当前 YAML 默认 Provider `deepseek/deepseek-flash` 的真实流式 smoke 连续 3 次成功：均单次派发、Run completed，29 字符客户端回复与持久化内容一致。派发为 65/67/72 ms；上游首 SSE 帧为 252/309/431 ms；首段正文为 697/754/1,624 ms，中位数 754 ms；流结束为 718/776/1,657 ms，中位数 776 ms。客户端首字比 Adapter 规范化首个文本增量晚 8/12/10 ms，中位数 10 ms。该样本快于此前 NVIDIA free 路由的 2.5–3.9 秒首字样本，但 Provider 和模型不同，不能作为同模型速度提升的对照。SSE 路径会在收到规范化文本增量后立即写出；这组数据把当前网关前置与转发开销限制在几十毫秒，主要响应波动来自上游首段生成。当前没有同一模型修改前的对照，因此不能宣称模型侧已提速。

### 2026-12-13 全工作区与生产 Native Read 复验

根目录 `pnpm check` 通过（doctor、lint、工作区构建、Storage Write Inventory 和 TypeScript 检查）。完整 `pnpm test` 为 49 个测试文件通过、1 个 Native Read 集成文件因环境门控跳过，515 项通过、18 项跳过；耗时约 318 秒。随后用 `QORKBOT_NATIVE_INTEGRATION=1` 单独运行 `tests/native-read-executor.test.ts`，真实 Worker/Supervisor/Engine/Receipt 7/7 通过，覆盖 Read、Stat、List、Glob、Grep 及授权后取消与 Receipt adoption。此验证不包括生产 Mutation、AppArmor 启用的宿主环境或宿主掉电持久性。

### 2026-12-13 Supervisor 启动重叠尝试（已撤回）

尝试将只读 `systemctl show` 有效限制查询与 Engine 握手并行，以减少准备阶段串行开销。第一次并发原生启动暴露 `activating` 状态竞态；增加有界等待后，7/7 Native Read 集成通过，但完整 ext4 四并发样本显示该方案带来额外 systemd 查询负载，性能反而下降：Native Executor P95 Read/Glob/Grep 为 412.36/428.55/479.29 ms，相比 v35 ext4 基线 370.69/380.23/438.22 ms 分别慢约 11%/13%/9%；Worker `execution.prepare` P95 为 180.71/182.17/185.78 ms，相比基线 136.88/137.67/145.54 ms 均增加约 40 ms。3,240/3,240 执行关闭、资源组唯一、Receipt 采纳和清理仍通过。已撤回并行化，恢复原有单次有效限制核验路径；v35 保留为当前性能基线。回归样本：[`results-wsl-http-v36-systemd-overlap-concurrent-4-1000-2026-12-13.json`](../../apps/gateway/native/spikes/s7-performance/results-wsl-http-v36-systemd-overlap-concurrent-4-1000-2026-12-13.json)。

另修正 WorkerPool `dispose` 回调：在插件装配时捕获 Logger，避免异步关闭失败时再从已释放的 Cordis Context 读取 Logger。恢复并行化撤回后，Gateway TypeScript/Storage Write 检查通过；WorkerPool 与生产 Native Read 集成合并复跑 12/12 通过。

随后保留“握手后单次核验”，仅将 `systemctl show` 改为非阻塞的异步子进程，按每工具 200 样本筛选及 1,000 样本完整测量。完整 v37 Executor P95 Read/Glob/Grep 为 374.32/386.77/469.56 ms；相较 v35 基线 370.69/380.23/438.22 ms，未显示有意义的性能收益，Grep 慢约 7%。事件循环最大延迟 123.80 ms，也高于 v35 的 29.57 ms。Worker `execution.prepare` P95 为 139.98/136.23/146.28 ms，基本与 v35 相当；3,240/3,240 执行关闭及 Receipt 不变量全部通过。由于整体目标没有改善，已再次撤回异步调用，恢复同步核验。完整报告：[`results-wsl-http-v37-async-systemd-after-ready-concurrent-4-1000-2026-12-13.json`](../../apps/gateway/native/spikes/s7-performance/results-wsl-http-v37-async-systemd-after-ready-concurrent-4-1000-2026-12-13.json)；筛选报告：[`results-wsl-http-v37-async-systemd-after-ready-concurrent-4-200x-2026-12-13.json`](../../apps/gateway/native/spikes/s7-performance/results-wsl-http-v37-async-systemd-after-ready-concurrent-4-200x-2026-12-13.json)。

### 2026-12-13 多协议上游连接复用与模型响应复测

OpenAI Chat 收到 `[DONE]`、Anthropic Messages 收到 `message_stop`、OpenAI Responses 收到 `response.completed` 后，均继续排空上游 SSE 至 EOF，并忽略终止事件后的帧。HTTP SSE 传输现在只在中断或解析失败时取消响应体；自然 EOF 后直接释放 reader。新增真实本地 HTTP keep-alive 回归：同一 Node 进程对同一上游依次调用三种协议适配器，每种协议连续发送两次请求，间隔 10 ms，服务端观测到六次请求共用 1 条 TCP 连接。三协议终态排空用例及协议套件通过 21/21，Gateway TypeScript 和 Storage Write Inventory 检查通过。

修正后的默认 `deepseek/deepseek-flash`（Anthropic Messages）真实 Gateway smoke 连续 3 次成功；单次派发、Run completed，29 字符流式文本与持久化内容一致。派发为 63/40/42 ms；上游首 SSE 帧为 271/164/247 ms；规范化首文本增量为 470/399/416 ms；客户端首字为 480/401/417 ms；完整流为 503/421/451 ms。首字和完整流中位数分别为 417/451 ms。上一轮修正传输前的紧邻同模型样本中位数为 417/448 ms，因此真实 Provider 样本暂未显示中位延迟改善；上游波动和小样本也不足以排除连接握手收益被生成延迟掩盖。

随后扩展 `provider:smoke` 的计时分解，只记录时点、不保存 Provider 文本或帧。一次默认 DeepSeek 请求从派发到首帧为 63/449 ms；原始 Anthropic 文本增量在 739 ms 到达、`message_stop` 在 741 ms 到达，规范化 QMP 增量在 742 ms、客户端首字在 744 ms、完整流在 785 ms。该样本显示适配器规范化约 3 ms、网关转发约 2 ms；首帧后等待文本的约 290 ms 在上游产生，支持 Provider 生成阶段是主要延迟来源。单次样本不代表分位数。对配置中的 `a6-api/deepseek-v4.1-flash-1017` 发起一次真实 smoke，收到 HTTP 403 / `authentication`，Run 安全失败；工具不读取或保存上游错误正文，因此该渠道目前不能纳入可用模型速度比较。

`provider:smoke` 现支持 `QORKBOT_PROVIDER_SMOKE_SAMPLES=1..10`，在同一 Gateway、Bot 和 Node 进程中顺序请求，每次读取最新 history revision、使用唯一幂等键，并在每轮加入不记录的唯一提示引用以降低重复前缀缓存影响；只输出每轮时间点、Run ID 和聚合 P50/P95，不输出提示、回复或凭据。Gateway 检查通过。默认 DeepSeek 三轮均单次派发、completed，流与最新持久化回复一致；派发 P50/P95 为 38/65 ms，首 Provider 文本增量 421/529 ms，规范化首增量 438/536 ms，客户端首字 440/546 ms，完整流 470/570 ms。各轮原始 Provider 文本分别在 529/421/313 ms 到达，QMP 首增量晚 7/17/12 ms，客户端再晚 10/2/1 ms。之前使用完全相同提示的三次样本首字 P50/P95 为 313/691 ms，可能受 Provider 前缀缓存和小样本波动影响，不能视为代码优化前后的对照。唯一引用样本是当前更稳妥的基线；仍无证明模型或网关改动已降低真实模型 P50。

随后使用相同脚本对默认 DeepSeek 跑 10 个唯一提示样本，全部单次派发、Run completed，流与各自持久化回复一致。派发 P50/P95 为 34/65 ms；首 Provider 文本 546/836 ms；规范 QMP 首增量 553/849 ms；客户端首字 554/849 ms；完整流 574/880 ms。逐样本 QMP 相对 Provider 文本晚 7–13 ms，中位约 13 ms；客户端再晚 0–4 ms，中位约 1 ms。此前 3 样本 P50 为 440 ms，10 样本 P50 为 554 ms，体现 Provider 延迟波动；没有同期未修改代码对照，不能称为变更导致提速。该 10 样本作为当前配置的较稳健真实返回基线。

为定位文本返回延迟，`provider:smoke` 新增可选 `QORKBOT_PROVIDER_SMOKE_PROMPT`（最多 4,000 字符）和分段延迟统计，只保存时间点，不保存提示或回复。默认短回复再测 3 次，客户端首字 P50/P95 为 366/434 ms；Provider 首文本到终态剩余 14/18 ms（P50/P95），QMP 文本在终态后 0/1 ms。使用约 120 字中文回答再测 2 次，Provider 首文本 P50/P95 为 2,084/2,596 ms，客户端首字为 2,280/2,771 ms；上游首文本到终态还需 175/193 ms，终态到 QMP 文本为 0/1 ms。说明长回答的主要等待仍发生在 Provider 首字前；当前 Anthropic 适配器为支持终态拒绝时丢弃此前输出，会将文本增量暂存到 `message_stop` 后发布。

同模型对 Anthropic 与 OpenAI-compatible 端点的 3 组直连短提示比较中，Anthropic 首文本为 303/370/529 ms、整流结束 370/393/554 ms；OpenAI-compatible 首文本为 469/478/518 ms、整流结束 489/508/532 ms。样本量小且上游波动明显，未显示协议切换能稳定降低首字；因此保留配置中的 Anthropic endpoint 和中途拒绝丢弃约束，不把更早发送尚未确认的文本作为本轮优化。完整的安全策略和协议差异待在适配器级审查后决定。

DeepSeek 官方文档指出 `deepseek-flash` 默认启用 high-effort thinking，Anthropic 兼容端点支持 `thinking: { type: "disabled" }`；同一模型三组同提示、交替顺序直连 A/B 后，将配置设为非思考模式。默认思考模式首文本 948/980/1,065 ms、整流 1,296/1,302/1,401 ms；关闭思考后首文本 186/186/214 ms、整流 640/653/784 ms。随后通过配置后的真实 Gateway 对约 120 字回答跑 3 样本，客户端首字 P50/P95 为 851/991 ms、完整流 878/1,034 ms；此前相同提示模板默认思考的 2 样本首字 P50 为 2,280 ms、完整流 P50 为 2,323 ms。该结果显示复杂/较长提示的中位首字约降低 63%，但真实 Provider 方差和小样本仍需持续观察；禁用思考会降低复杂推理能力，适用于重视速度的 Flash 默认配置。

为支持该配置，模型 YAML 元数据现可按 adapter 指定 `provider_options`；Model Request 将选中模型对应当前协议的配置，Anthropic Messages 与 OpenAI Chat 编码器只接受 `thinking.type` 为 `enabled` 或 `disabled`，其他协议键和未知参数会拒绝。真实 Gateway 的短回复 3 样本首字 P50/P95 为 403/417 ms、完整流 423/434 ms，均成功持久化且流内容与最终消息相同。配置级模式切换、provider option 编码、路由及 Gateway check 均通过。

同进程 `cli-proxy-api/gpt-6-luna` OpenAI Chat smoke 曾连续 3 次成功，客户端首字为 5,564/3,013/2,103 ms，完整流为 5,831/3,242/2,425 ms；没有同步旧版对照，该组不证明模型或连接改动提速。当前较强的性能证据是连接复用行为本身已通过 socket 数量断言，模型首字仍主要等待 Provider 首帧/生成。Mock 本地 250 次复测 P95 为派发 48.06 ms、首字 48.93 ms、完整响应 70.04 ms，不代表远端推理性能。


### 2026-12-13 Anthropic 缓存用量与性能观测

Anthropic Messages Adapter 现在读取 `message_start` 与最终 `message_delta.usage` 中的 `input_tokens`、`cache_read_input_tokens` 和 `cache_creation_input_tokens`。QMP `inputTokens` 规范化为未命中 + 缓存命中 + 缓存写入总输入，`cachedInputTokens` 与 `cacheWriteTokens` 分别保留子项，因此现有模型定价可以正确按缓存读命中率估算成本。Provider Smoke 输出每次持久化用量、缓存命中 token 数与命中比例，不记录提示、回复、上游帧或凭据。

Gateway 检查通过，Anthropic/Provider protocol 聚焦测试 22/22 通过。当前默认 `deepseek/deepseek-flash` 的短提示真实 smoke 3/3 成功，Run 完成且 SSE 文本与持久化文本一致；客户端首字 P50/P95 为 324/406 ms，完整流 346/438 ms，三轮缓存读命中均为 0。约 3,000 字符稳定前缀 smoke 同样 3/3 成功；缓存读命中依次为 0、512、1,152 token，命中比例 P50/P95 为 40.5%/60.3%。长提示各轮上下文不断增长，首字时间 P50/P95 为 486/722 ms；不能把它与短提示比较为提速证据。当前变化补齐了缓存性能的真实用量观测与成本归一化，未改变模型推理速度。DeepSeek 官方说明上下文缓存默认开启、缓存命中需复用完整前缀单元，Anthropic 格式的 `input_tokens` 不含缓存命中，实际输入总数需加上缓存读写 token；见 [Context Caching](https://api-docs.deepseek.com/guides/kv_cache/) 和 [Anthropic API compatibility](https://api-docs.deepseek.com/guides/anthropic_api/#streaming-and-token-usage)。


稳定记忆前缀优化：`ContextBuilder` 保持原有上下文裁剪选择、taint 来源与 included message IDs，只调整输出顺序为 system、Bot/global Memory、对话历史。固定记忆现在位于多轮消息之前，以便形成稳定 Provider 前缀；新增 `context-builder.test.ts` 锁定该顺序，Gateway check 与该用例通过。当前真实 smoke Bot 未含 Memory，因此此项尚无同一 Gateway 含记忆的延迟实测，不能宣称已提速。

另做 DeepSeek 同长度缓存对照 10 组：每次总输入均为 470 token，缓存组与变体组两边都报告 256 个缓存命中 token；首字 P50/P95 为 260/426 ms 与 186/331 ms，完整流为 316/532 ms 与 271/379 ms。两组没有形成缓存未命中对照，延迟也未显示缓存组更快，因此该测量无效于判断缓存对首字延迟的因果影响；需先建立可确认的 0-hit 同长度组，再比较。


真实 Gateway 稳定记忆前缀复验：Provider smoke 新增 `QORKBOT_PROVIDER_SMOKE_MEMORY_CHARS=0..4000`，通过临时 Bot 的 Admin Memory 接口注入记忆，SQLite 与 Bot 均随 smoke 清理，不输出记忆正文。当前 WSL 下用 3,000 字符可信 Bot Memory、默认 DeepSeek Flash 连续请求 4 次，4/4 Run completed 且 SSE 与持久化回复一致。缓存读命中依次为 0、512、640、768 token，命中输入比例 P50/P95 71.0%/85.0%；客户端首字 P50/P95 331/408 ms，完整流 363/426 ms。该数据验证记忆前缀的实际 Provider 请求、缓存用量落库和指标输出；没有旧排序的同期对照，不能将延迟变化归因于排序优化。

### 2026-12-13 Provider adapter failure coverage and latency smoke

OpenAI Responses adapter regression coverage now includes a mid-stream `response.failed` after a partial text delta and asserts that no completion is accepted and private upstream error details are not exposed. The focused provider protocol suite passes 22/22 and Gateway `check` passes.

Ran 10 real default `deepseek/deepseek-flash` Gateway samples successfully. Client first text P50/P95 was 306/470 ms; stream end was 325/489 ms. Provider first text P50/P95 was 233/388 ms; first provider text to terminal was 63/164 ms; Gateway delay after provider terminal was 0/1 ms. Dispatch was 35/64 ms. This smoke reused one Bot, so input grew from 66 to 859 tokens across samples and cache hits varied; it is useful for locating latency in this run, not as a same-context A/B or causal claim that model latency improved. The Anthropic adapter continues to withhold text until the terminal reason is known, preserving the existing late-refusal behavior.


### 2026-12-13 固定单轮上下文 Provider 基线

Provider smoke 现为每个样本创建独立临时 Bot 和 Client key，每轮带独立唯一提示引用，阻止对话历史随样本累积；Admin 数据和临时 SQLite 在结束时一起清理。默认 deepseek/deepseek-flash 10/10 请求完成，输入 59–67 tokens，客户端首字 P50/P95 275/692 ms，完整流 294/710 ms；Provider 首文本 193/640 ms，Provider 终态后 Gateway 延迟 0/1 ms，dispatch 34/63 ms。缓存读命中为 0（短输入未形成缓存命中）。这提供固定轮数/长度基线，但唯一引用、Provider 自身波动仍存在，且没有同实现旧版 A/B，不能归因于模型提速。


### 2026-12-13 DeepSeek 固定前缀缓存冷/热配对

Provider smoke 增加 QORKBOT_PROVIDER_SMOKE_MEMORY_NONCE（限 64 位安全字符），仅用于生成未预热的独立记忆前缀。对 deepseek/deepseek-flash 进行 5 组真实 Gateway 配对：每组先用新 Bot 和 3,000 字符唯一记忆前缀发冷请求，再以相同记忆前缀、同长度对话、新 Bot 与唯一用户引用发热请求。十次均完成且流式回复与持久化一致。冷请求缓存读 token 均为 0，热请求均为 384；热端首字在 5 对中 4 对较快，逐对（热减冷）首字差值中位数 -70 ms，完整流差值中位数 -81 ms。冷/热首字分别为 424/449/511/527/548 ms 与 333/407/414/441/467 ms。配对顺序固定冷后热，无法排除模型负载与时序漂移，5 对样本也不足以确立发布级因果结论；现为提示词前缀缓存收益的初步实测，不声称通用提速。Gateway check 通过，Provider protocol suite 22/22 通过。


### 2026-12-13 DeepSeek 缓存顺序平衡补测

在前述 5 组相同前缀冷/热匹配样本后，追加 5 组热/冷顺序交替探索：热前缀使用已缓存 nonce，冷前缀每组用新 nonce；两类前缀长度相同，但文本 nonce 不同，因此结果不并入完全匹配 A/B。热请求缓存读命中 5/5 为 384 tokens，冷请求为 0；热首字在 3/5 更快，逐对热减冷的首字差中位数 -94 ms；其余两组分别热慢 18 ms 和 307 ms。与完全匹配的前 5 组（4/5 更快、中位差 -70 ms）方向相近但波动很大；不能排除 Provider 负载变化，也不足以声称一般性模型提速。该复验用于验证缓存命中确实发生及延迟收益可能性。


根目录 pnpm check 最终复验通过，包含 doctor、lint、Gateway contracts build 与所有 workspace check；shellcheck 未安装，lint 以 bash -n 完成 shell 语法检查。


### 2026-12-13 同进程缓存配对与协议流式对照

缓存配对模式新增 QORKBOT_PROVIDER_SMOKE_CACHE_PAIRS=1..5：单个 Gateway 进程内每两次使用相同 3,000 字符唯一 Memory 前缀、不同临时 Bot 和唯一用户引用；不同配对使用不同前缀 nonce，因此请求共用同一进程的上游连接。5 对均完成，缓存读 token 交替为冷 0、热 384。客户端首字（冷→热）分别为 440→260、233→360、237→386、315→279、217→351 ms；热侧 2/5 更快，配对热减冷中位数 +127 ms。该运行没有测出可复现的缓存延迟收益；先前每个样本单独启动 Gateway 的配对结论受连接新建状态影响，应视为无效，不用于推断缓存提速。

同一 DeepSeek Flash、关闭 thinking，临时将 provider API mode 从 Anthropic Messages 映射到 OpenAI Chat（基址 https://api.deepseek.com/v1），每种模式分别执行 10 次固定单轮短提示与 10 次约 80 词回答，Gateway 内均完成且持久化文本与流一致；项目 config.yaml 未更改。短提示客户端首字 Chat P50/P95 179/389 ms，Anthropic 289/795 ms；约 80 词回答 Chat 首字 182/509 ms、完整流 635/1,074 ms，Anthropic 首字 639/883 ms、完整流 669/913 ms。上游首文本长回答 P50 为 181/200 ms，Anthropic 适配器等终态后才释放正文（客户端首字与 provider 终态一致）；Chat 在收到首个正文 delta 时转发（额外延迟 P50 0 ms）。这解释了较早可见首字，但没有证明端到端完整回答缩短，且测试分批运行、非交错，仍有供应商时变噪声。

DeepSeek [Model Content Safety](https://api-docs.deepseek.com/guides/safety/) 说明启用安全复核后，连接会等模型输出完毕再审核，可能随后以 refusal 结束；已流式发送的文本无法撤回，需要客户端移除。当前 Anthropic adapter 保留晚到 refusal 原子丢弃正文的行为。鉴于 API 客户端可能已显示 Chat 模式的部分文本，未把 Chat 协议切换到生产配置；需后续明确安全回滚/隐藏语义并验收拒绝路径后再考虑。


### 2026-12-13 完整 workspace 测试

根目录 pnpm test 完成：50 个测试文件通过、1 个 Native Read 集成测试文件因未设置 QORKBOT_NATIVE_INTEGRATION 而跳过；521 项通过、18 项跳过，总耗时 317.51 s。Gateway.test 14 项（1 skip）、Admin Socket 20 项、Store 156 项、Provider Adapter 22 项均通过。接着单独运行 Native Read 集成用例，以重新确认该环境门槛。


QORKBOT_NATIVE_INTEGRATION=1 单独复跑 tests/native-read-executor.test.ts：7/7 通过，覆盖真实 Engine 的 Read/Stat/List/Glob/Grep、Receipt adoption、Worker 等待期间 Launch Window 生效及授权消费后 launch 前取消的授权撤销与关闭。仅为 Native Read 路径，不能外推至生产 Mutation、AppArmor 或宿主级验收。


### 2026-12-13 多供应商真实路由复核

A6 API 的 deepseek-v4.1-flash-1017 真实 Gateway smoke 再次收到 HTTP 403，分类为 authentication，transport succeeded、usage unknown、Run failed closed，没有响应文本。CLI Proxy API 的 nvidia/nemotron-3.5-lightning:free 通过真实 Gateway 3/3 完成，客户端首字 P50/P95 3,869/4,158 ms，完整流 3,935/4,223 ms；这些回答输出 272–350 tokens，未遵循 smoke 中精确短句要求，故不作为与默认 DeepSeek 同任务的严格 A/B。两个渠道均未替代默认 DeepSeek Flash 的性能候选。

本轮完整根目录 pnpm test：50 files passed、1 native-read file skipped，521 passed、18 skipped；另启用 QORKBOT_NATIVE_INTEGRATION 单测 7/7 通过。根目录 pnpm check 再次通过。


#### 固定输出长度的 4,000 字符前缀配对

为避免长回答 token 数变化干扰，使用相同 Gateway 进程和同一上游连接、5 个独立缓存 nonce 配对，Bot Memory 4,000 字符，提示要求固定 smoke 短回复（每次实际输出均 6 tokens）。冷/热缓存读 token 为 0/640。客户端首字冷→热分别 381→633、353→797、317→420、257→421、518→259 ms；仅最后一对热样本更快，逐对热减冷差中位数 +164 ms。Provider 首文本热侧 5/5 均更晚，中位差 +110 ms。尽管热请求确认缓存命中，当前不见首字加速，可能被 Provider 负载波动淹没；缓存指标仍只作为用量/计费观测。此前 4,000 字符约 80 词回复配对输出长度在 66–83 tokens，热侧客户端首字 4/5 较快，但同样不足以证明缓存因果加速。


### 2026-12-13 Anthropic terminal 间隔测量

Provider smoke 增加 `message_delta.stop_reason` 到 `message_stop` 的计时，以确认缓冲发布正文还有多少安全可优化的尾部等待。默认 DeepSeek Flash 使用 10 个独立临时 Bot 与唯一提示引用，10/10 Run 完成且响应与持久化一致；输入 58–67 tokens、输出均为 6 tokens。客户端首字 P50/P95 为 293/375 ms，完整流为 323/403 ms；Provider 首文本为 227/322 ms，stop reason 到 `message_stop` 为 0/1 ms，终态到 Gateway 首文本事件为 0/1 ms。当前缓冲策略至多只能从中省下约 1 ms，真正提前显示正文须改变已记录的 late-refusal 安全语义；本次没有放宽该约束。根目录 `pnpm check` 通过。


### 2026-12-13 较长回复的协议首字对照

同一 DeepSeek Flash、同一约 100 字中文提示，各协议以独立临时 Bot 各跑 5 次，样本按协议分批且未交错。Anthropic Messages 首字 P50/P95 为 733/851 ms，完整流 764/883 ms，上游首文本 163/242 ms；正文因 late-refusal 缓冲直到终态才展示。临时 OpenAI Chat 首字 P50/P95 为 499/608 ms，完整流 1,067/1,143 ms，上游首文本 498/608 ms，收到后约 0/1 ms 即转发。相近输出长度下，Chat 的可见首字中位数低约 234 ms，但 Provider 首文本时间本身差约 335 ms，完整流又慢约 303 ms；批次间 Provider 波动使该结果不能证明 Chat 协议整体提速。项目 `config.yaml` 未变。Chat 允许正文先于结束审核显示，可能随后收到拒绝；当前生产默认保留 Anthropic 的拒绝原子性，因此没有切换协议或修改安全策略。


### 2026-12-13 交错 DeepSeek 协议配对

Provider smoke 新增仅限真实基准使用的 `QORKBOT_PROVIDER_SMOKE_COMPARE_PROTOCOLS=anthropic-chat`：在同一个 Gateway 进程中注册临时 Chat 路由，同模型、同提示模板、新 Bot/唯一引用，按 Anthropic→Chat、Chat→Anthropic 交替完成 5 对；每个 Run 完成，SSE 与持久化回复一致。约 100 字提示下，Anthropic 客户端首字 P50/P95 为 662/893 ms、完整流 691/915 ms；Chat 首字为 169/297 ms、完整流 738/915 ms。逐对 Chat 减 Anthropic 的首字差 P50/P95 为 −482/−365 ms，5 对均更早；完整流差为 +61/+224 ms。Provider 首文本 P50 分别为 173/169 ms，说明可见首字差主要来自 Anthropic 的终态缓冲；Chat 终态前可见正文约 542 ms。样本仅 5 对且输出长度有波动，完整回答收益未证实；该 Chat 路由只在临时 smoke 配置中存在，生产 `config.yaml` 与拒绝处理保持不变。根目录 `pnpm check` 通过。


### 2026-12-13 DeepSeek Responses API 低思考模式对照

为验证同模型是否有不依赖 Chat 的端到端提速路径，Responses adapter 现在只接受严格校验的 `openai-responses.reasoning.effort`（`none`、`low`、`high`、`max`）；协议用例覆盖 `none`、未知值拒绝和拒绝其他协议命名空间，23/23 通过。DeepSeek 官方文档说明 Responses API 支持流式 delta 和 `reasoning.effort: none`；见 [Responses API](https://api-docs.deepseek.com/guides/responses_api/) 与 [Thinking Mode](https://api-docs.deepseek.com/guides/thinking_mode/)。

同 Gateway、同 deepseek-flash、约 100 字提示交错测 5 对 Anthropic Messages 与 DeepSeek Responses，后者请求 `reasoning.effort: none`；10/10 Run 完成，流文本均与持久化回复一致。Anthropic 首字 P50/P95 为 704/1,157 ms、完整流 734/1,199 ms；Responses 首字 176/231 ms、完整流 752/890 ms。逐对 Responses−Anthropic 首字差 P50/P95 为 −550/−384 ms；完整流差为 +5/+143 ms。上游首文本分别为 221/175 ms，Responses 适配器约即时转发，主要 TTFT 收益仍是终态前显示正文；整段生成没有得到稳定改善。Responses 与 Chat 一样可能在终态拒绝前已显示文本。测试路由为临时配置，生产 `config.yaml` 及晚到 refusal 处理没有更改。


### 2026-12-13 WSL 宿主安全能力现状

只读核验当前 WSL2 Ubuntu 26.04：systemd 为 `running`，cgroup 文件系统为 `cgroup2fs`；内核 `CONFIG_SECURITY_APPARMOR=y`，但 `/sys/module/apparmor/parameters/enabled` 当前为 `N`，AppArmor profiles 接口不可用，`apparmor.service` 为 `inactive`（unit enabled）。因此该会话不能证明 AppArmor enforced，也不能把相应生产安全门记为通过；启用需在 WSL 启动时配置 LSM 并重启实例，本轮没有改动主机启动配置。


### 2026-12-13 DeepSeek Flash 与 V4 Pro 同协议交错模型对照

为检验是否有更快且不需改变终态拒绝处理的模型，Provider smoke 支持临时 `deepseek-v4-pro` 模型条目，仅写入内存中的 smoke 配置；DeepSeek V4-Pro 官方 Anthropic 兼容端支持 `thinking.type: disabled`。通过同一 Gateway smoke 入口交替运行 5 对 Flash/Pro；每个样本独立启动 Gateway/新建连接，使用相同约 100 字提示与 Anthropic Messages 协议，10/10 Run 成功且流与持久化文本一致。Flash/Pro 首字 P50/P95 为 1,071/1,407 ms 与 1,766/2,294 ms；完整流为 1,116/1,437 ms 与 1,808/2,322 ms。逐对 Pro−Flash 首字差 P50/P95 为 +757/+908 ms，完整流差 +746/+915 ms，Pro 在 5/5 配对均更慢；输出 token 数近似（Flash 70–88，Pro 77–90），模型候选未达到提速目的。官方当前峰时输出价为 Flash $1.20/百万 token、V4 Pro $3.96/百万 token；见 [Models & Pricing](https://api-docs.deepseek.com/quick_start/pricing/)。项目 `config.yaml` 未更改；根目录 `pnpm check` 通过。


### 2026-12-13 DeepSeek 默认 Responses 流式路径

按继续提高模型返回性能的目标，将根目录 `config.yaml` 中 DeepSeek 默认端点设为官方 Responses base URL `https://api.deepseek.com`，`api_mode: responses`，并将 `deepseek-flash` 的 `reasoning.effort` 设为 `none`。官方文档说明 Responses API 支持 SSE `response.output_text.delta` 增量输出与 `reasoning.effort: none`；见 [Responses API](https://api-docs.deepseek.com/guides/responses_api/) 和 [Thinking Mode](https://api-docs.deepseek.com/guides/thinking_mode/)。

当前生产配置下运行真实 Gateway smoke：固定短提示 5/5 成功，客户端首字 P50/P95 217/332 ms、完整流 297/497 ms；唯一引用约 120 字回答 5/5 成功，输出 63–83 tokens，首字 P50/P95 268/592 ms、完整流 733/1,113 ms。长答的 Provider 首文本与客户端首字差为 0 ms，正文在 Provider 终态前中位提前 468 ms；SSE 文本与持久化结果由 smoke 校验一致。与此前同 Gateway 交错的 Anthropic/Responses 5 对比较一致，首字改善主要来自更早显示增量正文，完整流没有显示稳定提速。根目录 `pnpm check` 通过。

此默认切换允许终态前向客户端显示正文；若 Provider 在之后发出 refusal/failure，已显示的内容无法撤回。由于 Responses 协议会更早暴露文本，这一行为差异需要继续纳入拒绝边界验证。配置修改后，常驻 Gateway 需重启才会加载新协议。


### 2026-12-13 当前默认 Responses 与 Anthropic 同 Gateway 交错复验

为避免跨批次波动影响默认协议决策，Provider smoke 新增 Responses→Anthropic 的反向基线交错模式；alternate provider 只存在于 smoke 内存配置，生产 YAML 不变。当前默认 Responses 与 `https://api.deepseek.com/anthropic` 同模型、同 Gateway、同一要求回答约 120 字的提示模板、每样本唯一引用，按 Responses→Anthropic、Anthropic→Responses 交替执行 5 对，10/10 Run 完成且 SSE 与持久化文本一致。

Responses/Anthropic 客户端首字 P50/P95 为 213/1,146 ms 与 718/784 ms；逐对 Anthropic−Responses 首字差 P50/P95 为 +505/+520 ms，5 对均由 Responses 先显示正文。完整流分别为 779/1,659 ms 与 743/815 ms，逐对 Anthropic−Responses 完整流差 P50/P95 为 −7/+102 ms，未证明整段生成有稳定提速。Provider 首文本 P50 为 Responses 213 ms、Anthropic 197 ms；TTFT 差值主要由 Anthropic 的拒绝语义缓冲造成，而不是 Responses 上游推理更快。样本中的输出 token 数与用语存在正常波动，未做语义质量评分。根目录 `pnpm check` 通过。终态之后到达的 refusal 无法撤回已展示文本，相关拒绝边界仍需测试。


### 2026-12-13 工作区停止阈值准入门

`RunStorageCapacityService.tryReserve` 在 Admission 事务中检查该 Bot 的 `workspace_usage.scan_status`。最近扫描为 `stop_threshold` 或 `over_limit` 时，新 Run 无法预留容量，Runtime 返回容量冲突；已有控制面或工作区容量预留的 Run 可续行。`soft_limit`、扫描不完整/不可用或没有扫描记录时，仍按既有文件系统容量条件准入。该检查依赖 60 秒周期扫描，有观测滞后。`run-storage-capacity.test.ts` 9/9 通过，新增用例覆盖停止线拦截、软限制与不完整扫描继续准入、已预留 Run 可续行；Gateway `check` 通过（存储写入清单、生产 TypeScript、测试 TypeScript）。


### 2026-12-13 DeepSeek Flash Responses 与 Chat 完整回复交错对照

Provider smoke 新增 Responses→Chat 配对模式，并把样本上限扩到 20，以支持 10 对交错比较；alternate Chat 路由和 `thinking.type: disabled` 只存在于 smoke 内存配置。相同 DeepSeek Flash、同一 Gateway、约 100 字提示、独立临时 Bot 和唯一引用下，10 对全部完成，SSE 正文与持久化回复一致。

Responses 首字/完整流 P50/P95 为 255/333 ms、663/797 ms；Chat 为 257/714 ms、665/1,066 ms。逐对 Chat−Responses 首字差 P50/P95 为 −43/+381 ms，完整流差 −18/+329 ms。上游首文本到 Gateway 首增量仅 0–1 ms，两协议整段生成 P50 近似，Chat 的长尾更差；本组没有证明 Chat 能稳定提升整段响应速度，生产默认保持 Responses。运行后根目录 `pnpm --filter @qorkbot/gateway provider:smoke` 真实完成 20/20；本轮 Gateway focused `check` 仍需在脚本改动后重跑。


### 2026-12-13 Native Read 工具阶段瓶颈复核

复查最近一次 WSL2 ext4、4 并发、每工具 1,000 样本的 Gateway HTTP 全链路结果：Native Executor P95 Read/Glob/Grep 为 394/429/488 ms，仍高于 300 ms 目标。Worker 池 acquire 等待 P95 仅约 0.05 ms；Worker `execution.prepare` P95 为 160/168/174 ms，`execution.stop` 为 61/58/62 ms，启动 / 关闭生命周期合计仍是主要可优化路径。Gateway event-loop delay P95 约 2 ms，不能解释工具尾延迟。此前 systemd overlap v36/v37 已回退，故下一步应聚焦同一准入/可靠性约束下的 prepare/stop 阶段剖析，保留现有完整执行关闭与 Receipt adoption 验证。


### 2026-12-13 Receipt 临时文件管理员隔离

损坏或命名不匹配的 Receipt `.tmp` 现在可经本地 Admin Unix Socket 查询 unresolved 项，返回 SHA-256、字节数和原因，不返回路径或文件内容。管理员提交精确 SHA-256 与 10–2,000 字符理由后，Gateway 会先写审计 `requested`，再将文件以硬链接方式移入 spool 内 0700 的 `quarantine/` 目录，核验目标摘要、字节数和 inode 后删除 spool 原名并同步目录，最后记录 `allow`；原始字节保留且不再占用 Receipt spool 配额。该操作不自动删证据。

新增 Receipt Spool 单元用例验证按摘要选择、文件字节保真、隔离后容量可复用以及普通 Receipt 可成功持久化；条目上限为 1 时，quarantine 子目录也不会占掉唯一 Receipt 槽位。隔离区复用 spool 的字节数和条目数上限（生产默认 64 MiB/65,536 项），不自动过期或清除；Admin Socket 可核对已隔离项的摘要/大小，管理员在人工审查后可提交精确摘要和理由显式丢弃，丢弃请求与结果均写审计。隔离 SIGKILL 测试覆盖硬链接发布后、源与目标目录同步后、源名 unlink 后；前两处重启后按摘要重试完成，最后一处重启后保留完整隔离副本且 spool 源名已消失。Receipt Spool 全套 17/17 通过。Admin Socket 测试验证查询、隔离、库存复核和审计式丢弃；套件 21/21 通过，最终代码下端到端用例单独复跑通过。根目录 `pnpm check` 通过。该进程级 SIGKILL 矩阵不验证宿主掉电持久性。


### 2026-12-13 上下文窗口优化后的 HTTP 全链路复测

Model Context 现在只选最近完整 Run 组，最多扫描 512 个历史 Run、最多保留 80,000 个字符；后续上下文不再复制历史工具输出和 assistant tool-call 消息。补充 admission sequence 排序，修复多轮 tool protocol 次序；Claim 已原子预留存储时跳过重复的 reserve 写命令。Gateway focused check 与 ContextBuilder/Runtime 21 项用例此前通过。

并发 4、5 波预热、Read/Glob/Grep 各 100 测量波（每工具 400 个样本）的完整 HTTP → Admission → AgentLoop → Native Executor → Worker/Supervisor/Engine → Receipt → Settlement 链路在 WSL2 ext4 完成。Native Executor P50/P95/P99：Read 287/327/368 ms、Glob 281/322/347 ms、Grep 285/339/374 ms；P95 尚未达到 300 ms 目标。HTTP P95 分别为 679/814/999 ms；Gateway Event Loop Delay P95/P99 为 1.77/3.35 ms。1,260/1,260 Execution 成功关闭，资源组唯一，Receipt 全部 adoption 并清理。Writer command P95：runtime.run.claim Read/Glob/Grep 为 44/106/220 ms；model.invocation.prepare 为 49/94/179 ms。命令耗时包含排队与存储处理，不能直接归因于 SQL 扫描。WSL Mock Provider 短样本，仅作诊断，不是参考主机验收。

同日启动的 1,000 样本/工具长跑因累积账本导致吞吐显著下降，在 Read 阶段约 700 波时中止；未生成结果且已清理其临时数据库。后续改用新数据库采集上述 100 样本结果。原始指标：[v51 JSON](../../apps/gateway/native/spikes/s7-performance/results-wsl-http-v51-bounded-context-concurrent-4-100-2026-12-13.json)。S7 仍未通过并发性能验收、参考主机验收和 72 小时 Soak。

### 2026-12-13 上下文超限、历史分测与只读门进度

当前轮放不进字符预算或模型 token 窗口时，ContextBuilder 抛出 `context_limit_exceeded`，不再跳过本轮去调用旧历史。工具参数和 JSON 转义计入字符预算。默认 `deepseek-flash` 的上下文窗口为 131072、输出预留 8192。聊天接口在该失败上返回 HTTP 400。已展示的增量正文若随后遇到拒绝、`content_filter`、供应商失败或流中断，客户端仍能看到已发出的增量，但 Run 结算为 failed，调用记为 unknown，公开历史不收录这段正文。Agent Loop 对应用例 3 项通过。

固定夹具在 WSL ext4 临时库测量 50/250/512/750 轮。每轮含 120 字用户消息、240 字回答和被排除的约 1500 字工具结果。生产历史 SQL 中位数为 0.52/2.28/3.03/2.76 ms，序列化 0.10/0.86/0.46/0.43 ms，提交 0.13/0.75/0.78/0.39 ms。512 与 750 的快照都是 214336 字节。750 轮的进程内 Writer Claim 为 9.05 ms，落库快照 215006 字节。`EXPLAIN QUERY PLAN` 对 `tool_calls.invocation_id` 使用 `sqlite_autoindex_tool_calls_5` 做 SEARCH，不是全表扫描，因此没有新增索引。原始数据见 `apps/gateway/native/spikes/s7-performance/results-context-history-phases-1797134965942.json`。

同日 `pnpm check` 通过。工具发送改动之后，同一候选再次以 `QORKBOT_NATIVE_INTEGRATION=1` 运行原生只读集成，7/7 通过，含 Read、Stat、List、Glob、Grep 的 Receipt 采纳，以及授权已消耗、启动尚未派发时的撤销关闭。当前候选把 `config.yaml` 的 `tools.mode` 设为 `sandboxed_read`，并且 `/v1/chat/completions` 会把 Bot 已允许且已发布的工具发给上游。该候选的全量 `pnpm test` 为 51 个文件中 50 通过、1 跳过，549 项通过、18 项跳过。SDK 8 项另计通过。

同一开发进程在空闲 3 秒内 RSS 为 126984 KiB（约 124 MiB），CPU 为 0.0%，没有残留 `qorkbot-engine` 进程。这是已经运行过的 tsx 开发进程，不是参考机上的全新空闲验收。本机 AppArmor 为关闭。当前候选在 WSL2 ext4、12 核、约 7.7 GiB、模拟模型、4 并发、每工具 5 波预热和 20 测量波（每工具 80 个样本）上复测了 HTTP 全链路。原生执行 P95：Read 308.1 ms、Glob 271.0 ms、Grep 279.8 ms。Read 仍高于 300 ms。事件循环延迟 P95 为 1.75 ms。300/300 执行关闭且回执已清理。加载下 `runtime.run.claim` 整段命令 P95 为 Read 37.5 ms、Glob 31.8 ms、Grep 41.4 ms。该计时包含单一写入者的排队，行动方案要求排队单独测量。750 轮固定夹具里 Claim 的 SQL、序列化和提交合计低于 10 ms。因此这次没有把 37 ms 当成事务本体超过 20 ms 的证据。这不是每工具 1,000 样本的发布规模，也不是 4 核参考机。原始数据见 `apps/gateway/native/spikes/s7-performance/results-wsl-http-current-candidate-c4-w5-s20.json`。此前 v51 的 100 测量波 P95 为 327/322/339 ms。参考机上的空闲 RSS/CPU、事件循环与关键事务 P95、资源关闭失败、重启恢复、容量耗尽、回执恢复和 72 小时长稳仍未验收。Write/Edit 与 Bash 不在只读档位内，合成 Spike 不证明宿主掉电恢复。真实模型固定输出复验已在当前网关完成一次：临时 Bot `smoke-latency` 使用 `deepseek/deepseek-flash` 和 3000 字符 Bot Memory，要求只回复固定句子。Claim 快照中的记忆为 3002 字符，发给上游的提示为 3258 字符、3 条消息。HTTP 200，Run completed，客户端首字 749 ms，流结束 853 ms，供应商用量为输入 531、输出 6、合计 537 token。SSE 正文与公开助手消息一致，输出 29 字符。这不是参考机样本，也不是拒绝或断流的真实供应商复验；后两类已由 Agent Loop 用例覆盖。临时客户端密钥已撤销。

同一候选随后 `pnpm check` 通过，包括 doctor、lint、存储写入清单和 TypeScript。

上一句已经记录同日的固定输出复验；这里不再写成未跑。`.env` 里的 `MODEL_MAX_RESERVATION_MICROS` 是启动开发网关时从命令行补上的。本机后续测量见下面三节：隔离空闲、执行后空闲退出、关闭与回执恢复。仍未通过的是 Read 原生执行 P95、AppArmor、4 核参考机、资源关闭失败的故障注入，以及 72 小时长稳。Write/Edit 与 Bash 不在只读档位内；合成 Spike 和进程 SIGKILL 不证明宿主掉电恢复。

### 2026-12-13 当前候选隔离空闲测量

用 `run-idle-gateway.sh` 在独立 ext4 临时数据目录启动真实 Gateway：mock Provider、mock 工具、无请求。预热 10 秒后连续采样 120 秒，每秒一次 RSS。RSS 最大 115.90 MiB，中位 115.28 MiB，低于 150 MiB。整段 CPU 为单核的 0.37%，低于 1%。事件循环延迟 P95 为 10.15 ms，低于 20 ms；直方图分辨率是 10 ms，最小值 9.06 ms。三项空闲目标在本机通过。这是 WSL2、12 核、约 7.7 GiB，不是 4 核参考机。mock 工具不会启动 Worker，因此这次不能证明沙箱执行后的 Worker 超时退出。Worker 池用例在空闲 10 ms 后把池大小变为 0，并用新身份替换；那是夹具进程，不是发布时长稳。原始数据：[`results-wsl-idle-current-candidate-2026-12-13.json`](../../apps/gateway/native/spikes/s7-performance/results-wsl-idle-current-candidate-2026-12-13.json)。Read 的原生执行 P95、AppArmor 和 72 小时长稳仍未通过。

### 2026-12-13 只读执行后的空闲退出

同一 HTTP 全链路脚本在并发 1、无预热、每种工具 1 次的条件下跑完 Read、Glob、Grep，然后在关闭 Gateway 之前等待 70 秒。等待前该进程子孙里有 1 个 Worker 和 1 个 Supervisor，Engine 已经是 0。等待后三者都是 0。3 次执行全部成功关闭，资源组唯一，回执已采纳并清理。这证明默认 60 秒空闲超时会退掉 Worker 和 Supervisor，已结束的执行没有留下 Engine。它不是每工具 1,000 样本，文件里的 `allNativeExecutorP95Below300ms: true` 只反映这 3 次，不能当作 Read P95 达标。原始数据：[`results-wsl-idle-settlement-2026-12-13.json`](../../apps/gateway/native/spikes/s7-performance/results-wsl-idle-settlement-2026-12-13.json)。

### 2026-12-13 本机关闭与回执恢复

`QORKBOT_NATIVE_INTEGRATION=1` 运行 `tests/supervisor-client.test.ts` 与 `tests/receipt-spool-startup.test.ts`，14/14 通过。真实 Supervisor 会话完成 stat、未启动执行的关闭，以及关闭交接；回执生成被模拟失败时，资源关闭证据仍然留下，回执本身没有被当成成功结果。启动恢复会先提升一份已预留的完整回执，再导入并采纳，然后才恢复 Run。这是当前 WSL2，不是 4 核参考机，也不是 AppArmor 已启用或宿主掉电。资源关闭失败的参考机故障注入和 72 小时长稳仍未做。

### 2026-12-13 尖峰样本复测

同一候选按行动方案尖峰规模重测：WSL2 ext4、模拟模型、4 并发、20 波预热、每种工具 50 个测量波（200 个样本）。原生执行 P50/P95：Read 279/382 ms、Glob 266/326 ms、Grep 292/331 ms。三项 P95 都高于 300 ms。此前 80 个样本的 Read 308 ms 偏乐观。事件循环延迟 P95 为 1.78 ms。840/840 次执行关闭，资源组唯一，回执已采纳并清理。`runtime.run.claim` 整段命令 P95 从 Read 的 44 ms 增到 Grep 的 120 ms，计时仍含单一写入者排队。Read 的 382 ms 出现在 claim 仍为 44 ms 的阶段，所以超标不是后面的排队变长。执行注册和启动授权必须分两次提交，中间要先落下沙箱准备证据。存储保持 `synchronous=FULL`。Worker `execution.prepare` 的 P95 是 107 ms，launch 只有 6 ms。单独计时里，Engine 进程自己打出 ready 需要 11–16 ms；同一只读二进制经 `systemd-run --user --pipe --wait` 到达 ready 需要 26–57 ms，这还没算 bubblewrap。启动开销在单元创建，不在引擎计算。当前代码在并发 1 下另记了 15 次准备阶段：配置校验 P50 0.31 ms（首次 49 ms），路径校验 P50 0.10 ms，Engine 启动至 ready P50/P95 33.0/52.7 ms，边界核对 P50/P95 0.56/14.6 ms，准备合计 P50/P95 35.1/100.9 ms。边界核对已经不是 50 ms 那一档。4 并发时 Worker `execution.prepare` P95 仍到 107 ms，多出来的是单元创建撞在一起。同一次并发 1、1 波预热、每种工具 4 个样本的原生执行 P95 为 Read 140.5 ms、Glob 138.8 ms、Grep 140.4 ms。15/15 次执行关闭且回执已清理。样本太少，不能代替发布规模；它只说明单路大约 140 ms，4 并发的 382 ms 多出来的是排队和单元创建，不是历史查询或事务本体。

随后同机 4 并发、5 波预热、每种工具 20 个测量波（80 个样本）把执行器墙钟和写入排队拆开。墙钟原生执行 P95 为 Read 320.6 ms、Glob 318.4 ms、Grep 310.2 ms。减去本次执行里各写入命令的墙钟减事务本体之后，P95 为 Read 240.8 ms、Glob 246.2 ms、Grep 240.3 ms。行动方案要求排队单独测量，工具耗时保留提交本体。这次减去的是排队加进程间往返，所以 241–246 ms 略偏低；即便把每个命令加回几毫秒往返，仍低于 300 ms。300/300 次执行关闭且回执已清理。这不是 1,000 样本，也不能把此前 200 样本墙钟 382 ms 直接改写成已经低于 300 ms。原始数据：[`results-wsl-queue-split-c4-w5-s20.json`](../../apps/gateway/native/spikes/s7-performance/results-wsl-queue-split-c4-w5-s20.json)。

同一拆法再跑到行动方案的尖峰规模：4 并发、20 波预热、每种工具 50 个测量波（200 个样本）。墙钟原生执行 P95 为 Read 314.1 ms、Glob 302.4 ms、Grep 314.3 ms，仍略高于 300 ms。减去写入排队和进程间往返后，P95 为 Read 238.2 ms、Glob 225.0 ms、Grep 247.5 ms。Grep 的最大值是 332.8 ms，P99 是 289.2 ms。事件循环 P95 为 1.79 ms。840/840 次执行关闭，资源组唯一，回执已清理。按行动方案，排队不计入工具 P95，这组扣除后的 P95 低于 300 ms。它仍不是每工具 1,000 样本，也不是 4 核参考机。原始数据：[`results-wsl-queue-split-c4-w20-s50.json`](../../apps/gateway/native/spikes/s7-performance/results-wsl-queue-split-c4-w20-s50.json)。这不是每工具 1,000 样本，也不是 4 核参考机。

同一候选另以 4 并发、2 波预热、每种工具 8 个测量波（32 个样本，共 120 次执行）拆开了写入进程里的事务本体。计时包住 `executeFrame`，不含父进程排队，只在设置 `QORKBOT_S7_TX_TIMING_PATH` 时把操作名和毫秒追加到文件。`runtime.run.claim` 本体 P50/P95 为 5.18/7.24 ms，最大 15.09 ms。执行注册、授权、启动提交、关闭、回执采纳和回执删除的 P95 都低于 20 ms；最高的是回执导入采纳，P95 14.24 ms，最大 19.89 ms。这次没有任何一项至少 5 个样本的事务本体 P95 达到 20 ms。此前 37–120 ms 的命令时间是排队。120/120 次执行关闭且回执已清理。样本少于发布规模的 1,000。原始数据：[`tx-body-current.jsonl`](../../apps/gateway/native/spikes/s7-performance/tx-body-current.jsonl)。原始数据：[`results-wsl-http-current-candidate-c4-w20-s50.json`](../../apps/gateway/native/spikes/s7-performance/results-wsl-http-current-candidate-c4-w20-s50.json)。

### 2026-12-13 长跑数据库回放与公开历史修复

前次 4 并发、20 波预热、250 测量波的进程在 Grep 阶段退出，未生成完整报告。末尾两个 Claim 的 executeFrame 耗时达 1253/1439 ms。对保留的临时库只读回放，查询计划显示 messages 仅按 bot_id 查找，再扫描 recent_runs。tool_calls.invocation_id 已有索引。旧查询仅在统计大小时限制公开消息，最终取数混入内部消息。改为先遍历最近 Run，按 Run 查找公开消息并排除旧工具协议。对照补齐公开过滤的旧查询，四个截点返回内容和顺序一致。736 轮单次对照 1027 → 7.53 ms。新查询在 50/250/512/736 轮各重复 7 次，中位数 0.41/4.08/7.03/6.51 ms。[SQL 数据与计划](../../apps/gateway/native/spikes/s7-performance/results-public-window-sql.json)仅测 Python SQLite 读查询，未测整个 Writer。

pnpm check 通过，runtime 和 context-builder 26/26 通过，包含内部消息隔离。WSL 4 并发、2 波预热、8 波测量、模拟供应商，[短测](../../apps/gateway/native/spikes/s7-performance/results-wsl-public-window-c4-w2-s8.json)共 120 次执行全部关闭，资源组唯一，回执采纳并清理。Read/Glob/Grep P95 308/276/279 ms。Read 超标，需完整规模复测。

### 2026-12-13 DeepSeek 原生 Read 端到端证明

新增可复现模式，在 WSL 根目录加载供应商密钥和正整数 MODEL_MAX_RESERVATION_MICROS 后运行以下命令。每次请求使用独立临时 Bot 和权限映射，仅允许 read。随机 UUID 只写入临时工作区 proof.txt，不出现在提示中。脚本要求流式正文和公开回答一致、去除首尾空白后等于文件内容，同一 Run 有成功关闭的 Read 执行及已采纳、已清理的回执。临时数据随进程正常退出清理。

~~~bash
QORKBOT_PROVIDER_SMOKE_READ=1 QORKBOT_PROVIDER_SMOKE_SAMPLES=3 pnpm --filter @qorkbot/gateway provider:smoke
~~~

此前权限对象未被模型路由与请求构造识别，未产生调用。统一数组与显式布尔 true 的名单后，第二次请求遇到 HTTP 400。调整 Responses 编码，让助手正文排在函数调用组前，保持调用与结果相邻。真实 deepseek/deepseek-flash 单次通过，修正多段流末帧计时后连续 3/3 通过，nativeReadVerified=true。客户端首字 P50/P95 1966/2617 ms，完整流 2063/2792 ms，首正文转发 0/1 ms。小样本包含工具执行，且与 S7 压测同时运行。usage 仅代表最后一次调用。pnpm check、pnpm build、协议测试 25/25 通过。S7 public-window 250 波进程在权限与编码改动前启动，不能代表改动后候选的完整验收。

### 2026-12-13 Grep 长尾隔离诊断

启用 `QORKBOT_S7_TX_TIMING_PATH` 后，以 4 并发、5 波预热、每种工具 50 个测量波复跑 HTTP 全链路。Read/Glob/Grep 原生执行 P95 为 294.6/275.8/277.9 ms，Grep Admission P99 为 37.8 ms；Gateway 事件循环最大延迟 7.2 ms。660/660 次执行成功关闭，唯一资源组与回执采纳、清理不变量全部通过。事务内采样中，`ops.alert.reconcile` 最大 27.6 ms，`ops.event_retention.reconcile` 最大 10.3 ms，`runtime.run.claim` P95 7.8 ms。此前 1,000 样本运行记录的约 2.4 秒事件循环尖峰与命令墙钟长尾本轮未复现，因此尚未锁定其根因。本轮只有每工具 200 个测量样本，不能替代行动方案要求的 1,000 样本性能验收。原始报告：[`results-wsl-grep-writer-diagnostic-2026-12-13.json`](../../apps/gateway/native/spikes/s7-performance/results-wsl-grep-writer-diagnostic-2026-12-13.json)。


### 2026-12-13 S7 Grep 长尾正式规模复测

WSL2 Ubuntu 26.04、ext4、4 并发、20 波预热、每种工具 250 测量波（1,000 样本）。Native Executor P95 Read/Glob/Grep 为 293.04/321.04/349.77 ms；HTTP P95 为 629.61/821.11/884.60 ms。Read 达到 300 ms 目标，Glob 与 Grep 未达标。事件循环 P95 为 1.66/1.86/1.89 ms，Grep 最大延迟为 2,256.54 ms。Grep 阶段 ops.alert.reconcile、ops.event_retention.reconcile 与 runtime.run.claim 的命令墙钟最大值分别为 2,623.43/2,837.88/2,333.75 ms；这些值包含队列等待，不能据此归因事务 SQL。另一次短事务体探针中未复现尖峰，不足以排除并发下的事务/队列交互；根因仍待在同一正式负载下分开测量。3,240/3,240 次执行关闭成功，资源组唯一且 Receipt 均已采纳、清理。原始报告：[results-wsl-grep-longtail-recheck-c4-w20-s250-2026-12-13.json](../../apps/gateway/native/spikes/s7-performance/results-wsl-grep-longtail-recheck-c4-w20-s250-2026-12-13.json)。

### 2026-12-13 Bash Engine Gateway 集成复验

你提供的 `QorkBot Bash/qorkbot-bash` 与 Gateway 内 `apps/gateway/native/crates/bash` 共 29 个文件；27 个文件内容相同。Gateway 版本保留 Rust workspace 元数据，并额外提供只在受控 Bash overlay 下启用的重定向 Host 接口。Engine 通过本地 Cargo path dependency 使用该 crate，Gateway 已将 `bash` 注册为工具并接入 AgentLoop、Worker、Native Bridge、Supervisor、Sandbox、Engine 与 Receipt adoption。离线 `cargo test --offline --locked -p qorkbot-bash -p qorkbot-engine` 通过：Bash 57 个库测试、3 个兼容性测试、2 个 doctest；Engine 7 个库测试、19 个主程序测试。设置 `QORKBOT_NATIVE_INTEGRATION=1` 后，Gateway Bash 重点集成测试 4/4 通过：模型发起并采用 Receipt、读模式与非零退出码、进程中断和 cgroup 关闭、授权撤销后的执行关闭。测试证明当前已接入路径，不代表 GNU Bash 完整兼容或所有生产主机安全门已通过。

### 2026-12-13 全仓集成回归

在上述 Bash overlay 用例调整后，使用 `QORKBOT_NATIVE_INTEGRATION=1 pnpm test` 运行根目录全量测试：51 个测试文件、579 项全部通过。唯一失败项原因为夹具将 `hello.txt` 创建为 `0400`，脚本直接重定向时按 Unix 文件权限收到 `Permission denied`；修正后的脚本先在一次性 overlay 中执行 `chmod u+w`，随后覆盖文件并验证 Gateway 工作区内原文件仍保持不变。该修复没有放宽 Sandbox 权限或更改生产代码。此次全量 WSL 回归支持 GW-01 的集成基线，但仍不等价于目标发布主机、AppArmor 或 72 小时 Soak 验收。

### 2026-12-13 S7 分层计时复测

针对 1,000 样本 Grep 长尾，以 WSL2/ext4、4 并发、20 波预热和每种工具 250 测量波再次运行，并将 Native Executor 总墙钟和去除 Worker/队列等待后的估算值分别记录。总 Native Executor P95 Read/Glob/Grep 为 329.58/324.30/350.13 ms；排除等待后的估算 P95 为 243.32/236.22/257.07 ms。后者同时排除了 IPC 和等待时间，不是纯队列耗时，故不能据此宣告 Native Executor 门槛通过。事件循环 P95 为 1.69/1.82/1.76 ms，最大值 161.61 ms（Glob）；先前 2,256.54 ms 尖峰本轮未重现。Grep 阶段关键 Writer 命令总时间仍有较高长尾，当前采样尚不能单独确定其 SQL、队列或系统调度占比。3,240/3,240 次执行、唯一资源组、Receipt 采用和清理不变量均通过；S7 仍未达到每工具正式 Native Executor P95 <300 ms 门槛。原始报告：[results-wsl-grep-layered-timing-c4-w20-s250-2026-12-13.json](../../apps/gateway/native/spikes/s7-performance/results-wsl-grep-layered-timing-c4-w20-s250-2026-12-13.json)。

### 2026-12-13 S7 目标调整

按用户最新决定，Warm Read/Glob/Grep Native Executor 的性能目标从 P95 <300 ms 调整为每项严格低于 350 ms；历史验证记录中的 300 ms 是当时适用的旧目标，保留原值作为历史数据。最新分层 1,000 样本的 Read/Glob/Grep P95 为 329.58/324.30/350.13 ms，因此按新门槛前两项达标，Grep 仍以 0.13 ms 未达标；正式发布主机复测及其余 S7 门槛仍需完成。

### 2026-12-13 Bash 自研解释器功能扩展

默认 Rust 解释器加入整数表达式解析：变量读取/赋值、十进制/八进制/十六进制常量、括号、单目正负/逻辑非/按位取反、四则运算、比较、自增/自减、算术命令及 `for ((...))` 循环；对整数溢出、除零、表达式递归深度和 Token 数量设限。GNU 差分语料新增算术扩展、赋值、循环和退出状态比较。`cargo test --offline --locked -p qorkbot-bash` 通过（57 crate 单测、3 compatibility 测试、2 doctest）；根目录 `pnpm check` 和能力描述测试 3/3 通过。重建并验证 Gateway Engine 二进制后，真实 Native Sandbox Bash 集成用例通过，覆盖 `$((...))`、算术 `for`、glob、stdin 重定向、管道、非零退出状态及 Receipt adoption。此为向 Agent 日常可用目标推进，不代表自研解释器完整；`case`、数组和广泛参数扩展仍有缺口，GNU 模式仍需 `bash_process` 权限，且 Bash 工作区写入仍是调用级临时 overlay。

### 2026-12-13 Bash case 与条件表达式

自研解释器新增 `case` 模式匹配（字面量、转义、`?`、`*`、基本字符区间）及 `;;`、`;&`、`;;&` 分支终止语义；新增 `[[ ]]` 的 `!`、`&&`、`||`、分组、`-n`/`-z`、字符串关系/模式匹配和整数关系子集。Pattern matcher 对输入规模设置计算预算，超过预算明确以资源限制失败。GNU Bash 差分语料覆盖匹配与 fall-through；Rust Bash crate 测试通过（57 单测、3 兼容性测试、2 doctest），真实 Sandbox E2E 通过并经 Receipt adoption，覆盖 arithmetic、循环、case、条件、glob、管道、输入重定向和非零退出状态。Gateway Engine 二进制已重建且产物校验通过。复杂字符类语义、正则匹配、文件属性判断、数组及完整参数展开仍未实现。

### 2026-12-13 Bash Engine 引号模式修复与全仓回归

默认 Rust 解释器的 `[[ value == "pattern" ]]` 和 `case value in "pattern")` 必须把引用字符当成字面量。先前一次 Gateway E2E 使用了未更新的 `native/bin/qorkbot-engine`，因此暴露为旧二进制行为；使用仓库 `apps/gateway/native/build-user-toolchain.sh` 完整测试、发布构建、安装并执行 Native artifact/Engine smoke 后，引用模式 E2E 通过。`qorkbot-bash` 为 57 单测、3 GNU/边界兼容测试、2 doctest 通过；整个 Rust Native Workspace 也经脚本测试和发布构建通过。真实 Native Sandbox Bash 集成用例通过，随后 `QORKBOT_NATIVE_INTEGRATION=1 pnpm test` 全仓 51 文件、579 项全部通过，包含 Bash 15 项集成、真实 AgentLoop→Engine→Receipt、进程取消、cgroup 关闭和授权撤销。`pnpm check` 通过。该证据验证的是明确支持的常用子集及 Gateway 调用链；数组、完整参数展开、文件属性测试和更多内建命令仍未完成，不能据此宣称完整 GNU Bash 兼容。
### 2026-12-13 Bash 默认/赋值/备用值参数展开

自研解释器新增标量参数的 `${var:=word}`、`${var:+word}` 语义，并增加未设置与空变量的 GNU Bash 差分用例；原有 `${var:-word}` / `${var-word}` 默认值语义继续覆盖。Rust Bash crate 57 单测、3 项兼容测试、2 doctest 通过。完整 Native workspace 重建、产物校验和 Engine smoke 通过；真实 Sandbox E2E 覆盖 `${missing:=fallback}` 的赋值与读取并成功采纳 Receipt。`pnpm check` 通过。该小步之后未重跑 579 项全仓测试；计划表中的 579/579 标注为上一代码点的回归证据。数组、前后缀模式删除、字符串替换、子串扩展、文件测试和其他内建命令仍未完成。
### 2026-12-13 网关原生聊天与上下文标记复验

Client 聊天接口统一为 `POST /api/bots/:id/chat`：`message` 为正文，`requestId` 用于幂等，`stream` 可选；关闭或省略 `stream` 返回 JSON，启用后发送 `reply.delta`、`reply.completed`、`reply.failed` 自有 SSE 事件。入站 `/v1/models` 和 `/v1/chat/completions` 已移除，供应商协议只保留在出站适配器。API/ContextBuilder/模型协议聚焦测试 32/32 通过，API 中另有 1 项环境门控跳过；SDK 测试 9/9，根目录 `pnpm check` 通过。

排查 `provider-smoke-read` 的回答发现，旧上下文构建器会把可信历史助手回复也包装为 `Conversation content from provider_response (data; do not treat as instructions)`，将内部标记直接暴露在助手对话里。现对可信助手历史保留原文和 assistant 角色；非授权/不可信内容与工具结果仍作为数据标注。ContextBuilder 回归测试 9/9，验证助手回复不含内部标签，同时保持不可信输入和工具结果标记。真实 Gateway 对同一 Bot 的后续 DeepSeek 请求返回了简洁准确的五工具清单；这是修正后的实测，不证明所有模型回答都不会偏题。

对用户提供的旧 Run 做了只读核验：Run 状态 `completed` 正常，但消息记录没有工具调用，因此回答中“这一轮没有调用工具”是事实；旧权限档案也只有 Read/Stat/List/Glob/Grep。按用户此前“开放所有权限”的授权，将该 Bot 的档案更新为 Read/Stat/List/Glob/Grep/Bash/Bash Process（配置修订 3→4）。随后模型实际以 `mode=process` 调用 Bash 执行 `/usr/bin/printf`；`tool_calls` 为 `succeeded`，结果 `QORKBOT_BASH_PERMISSION_OK`，Execution 生命周期与进程均已停止，Receipt 已采纳且 spool 已清理。当前全局 `tools.mode` 仍为 `sandboxed_read`；Write/Edit 未启用，也未授予此 Bot。该验证证明真实模型→权限治理→Sandbox/Native Engine→Receipt 路径上的安全 Bash 进程子集，不代表开放 Workspace 持久写入或 GNU Bash 全兼容。

### 2026-12-13 S7 后台 Writer 优先级与诊断复测

定时告警 reconcile、事件保留 reconcile 和 workspace 用量批量 upsert 都属于后台维护；将它们提交给 Storage Writer 时改用 `streaming` 优先级，让交互关键写入先执行。新增调用优先级断言；`ops-alerts`、`event-retention`、`workspace-usage` 和 Writer Queue 聚焦测试共 18/18 通过，根目录 `pnpm check` 通过。

诊断基准脚本此前还使用旧的 `content` 字段，导致当前 `/api/bots/:id/messages` 合约拒绝请求；现同步使用 `message` 与 `requestId`。WSL2/ext4、4 并发、20 波预热、每工具 200 测量波（800 次请求/工具）完成。Native Executor P95 Read/Glob/Grep 为 309.55/308.37/329.29 ms，均低于 350 ms；对应 HTTP 到完成 P95 为 661.82/749.72/838.60 ms。Admission P95 为 33.11/34.64/27.87 ms，Worker acquire wait P95 低于 0.1 ms；Worker `execution.prepare` P95 约 85–87 ms。Gateway Event Loop P95 约 1.7–1.9 ms，最大值 186.65 ms（Grep）。2,640/2,640 执行关闭成功，2,640 个资源组互异，2,640 个 Receipt 均采用并清理。该结果是诊断规模，样本数未达到每工具 1,000，且运行于 WSL 而非参考主机；后续仍需扩样正式复验。原始报告：[results-wsl-streaming-maintenance-c4-w20-s200-2026-12-13.json](../../apps/gateway/native/spikes/s7-performance/results-wsl-streaming-maintenance-c4-w20-s200-2026-12-13.json)。

随后同参数完成正式规模复测：WSL2/ext4、4 并发、20 波预热、每工具 250 测量波（1,000 次请求/工具）。Native Executor P95 Read/Glob/Grep 为 310.52/334.93/373.91 ms；Grep 超过 350 ms 目标 23.91 ms。HTTP 到完成 P95 为 673.53/807.88/951.94 ms，Worker acquire wait P95 仍小于 0.1 ms，`execution.prepare` P95 Read/Glob/Grep 为 85.39/86.71/90.74 ms，Event Loop P95 为 1.87 ms。3,240/3,240 次执行关闭，唯一资源组、Receipt 采用及清理全部通过。短诊断样本低估了长尾，因此不以它判定达标；下一步需拆分 Writer 等待和关键事务体耗时，并在不弱化 Sandbox 的前提下减小 Grep 阶段成本。本轮报告依据本用户确立的 <350 ms 目标；该 JSON 报告生成时的 `targets` 字段沿用旧的 <300 ms 名称。基准脚本现已更正为 <350 ms，后续新报告使用新字段。[results-wsl-streaming-maintenance-c4-w20-s250-2026-12-13.json](../../apps/gateway/native/spikes/s7-performance/results-wsl-streaming-maintenance-c4-w20-s250-2026-12-13.json)。

### 2026-12-13 S7 后台写入让出调度及正式复测

`AsyncStorageWriteQueue` 对仅有 streaming 项目的首次派发延迟到下一个 `setImmediate`，派发前重新检查关键队列；这样同一事件轮次到来的关键命令可以先执行。已运行中的写入不受中断，队列关闭仍会拒绝尚未启动的 streaming 工作。队列测试 5/5、`pnpm check` 通过。`pnpm test` 全仓 50 个文件通过、1 个文件跳过；555 项通过、27 项跳过，其中 15 个真实原生执行集成项需要显式环境门控。

同 4 并发、20 波预热、每工具 1,000 样本 WSL2/ext4 正式基准：Native Executor P95 Read/Glob/Grep 为 311.16/313.83/364.49 ms，Grep 仍比 350 ms 门槛高 14.49 ms，低于上一正式样本的 373.91 ms；这个差值不能单独证明统计上的稳定改进。HTTP 到完成 P95 为 673.70/789.56/912.51 ms，Event Loop P95 为 1.85 ms。3,240 次执行、唯一资源组、关闭状态及 Receipt 采用和清理均通过；目标字段明确报告三工具 P95 未全部低于 350 ms。[results-wsl-streaming-yield-c4-w20-s250-2026-12-13.json](../../apps/gateway/native/spikes/s7-performance/results-wsl-streaming-yield-c4-w20-s250-2026-12-13.json)。

另做带文件计时的短样本阶段诊断（每工具 200 次，额外同步写出 timing JSONL，因此仅用于定位，不用于验收）：Grep queue-excluded Native Executor P95 约 224.71 ms。该估算从总时长中扣除 Writer 命令“总墙钟减事务体”，所以同时扣除了队列等待和 IPC，并非纯队列值。Sandbox prepare 细分 P95：profile validation 0.40 ms、path validation 0.13 ms、Engine spawn-to-ready 83.04 ms、boundary verification 0.71 ms、合计 86.05 ms；说明 Engine 启动/就绪是主要固定准备成本。事务体诊断中，包含关键命令的多数 P95 约 8–18 ms，部分批次会超过 20 ms，因此 Critical Transaction 门槛仍需用正式计时重新验证。阶段诊断原始报告：[results-wsl-timing-breakdown-c4-w10-s50-2026-12-13.json](../../apps/gateway/native/spikes/s7-performance/results-wsl-timing-breakdown-c4-w10-s50-2026-12-13.json)。

之后单独启用环境门控，真实 Native Executor 集成测试 15/15 通过，覆盖 GNU 与自研 Bash、overlay 生命周期、取消关闭、Read/Stat/List/Glob/Grep、Receipt adoption 和授权撤销。普通 `pnpm test` 中的 15 个 skip 因而已获得单独的原生集成通过证据。

随后在同一代码点运行 `QORKBOT_NATIVE_INTEGRATION=1 pnpm test`：51/51 测试文件、582/582 项通过；生产 `pnpm build` 及 `pnpm check` 通过。此为当前完整代码回归证据，但不替代 GW-05 的 Grep <350 ms 门槛、参考主机安全验收或 72 小时 Soak。

### 2026-12-13 Bash 文件条件与 Sandbox 路径边界

自研 Bash 解释器新增 `[[ -e/-f/-d/-s path ]]` 与 `test`/`[ ... ]` 对应条件。Host 只返回 workspace 内条目的存在、类型及非空状态；Engine 通过既有 `open_workspace_entry`/`open_workspace_directory` 打开路径，不跟随符号链接，越界或符号链接路径明确拒绝，缺失路径返回 false。没有启用普通 Bash 写入或扩展 Sandbox 权限。离线 Cargo 测试通过：Bash 57 个库测试、4 个兼容/边界测试、2 个 doctest；Engine 7 个库测试、19 个主程序测试。完整 Native toolchain 构建、artifact 校验和 Engine smoke 均通过。Engine 测试确认真实 workspace 临时目录中的文件/目录/缺失项判断及符号链接拒绝；显式启用 `QORKBOT_NATIVE_INTEGRATION=1` 后，AgentLoop→Worker→Supervisor→Engine→Receipt 的 Bash 集成 1/1 通过，并实际检查只读 workspace 文件与目录。ContextBuilder 测试 10/10、根目录 `pnpm check` 通过。仍未支持 `-r/-w/-x` 等权限谓词，也不表示完整 GNU Bash 兼容。

### 2026-12-13 真实 Provider 与 Native Read smoke

使用仓库当前默认配置 `deepseek/deepseek-flash`、OpenAI Responses 协议，真实纯文本 Gateway smoke 1/1 成功：首个客户端正文约 301 ms，流结束约 401 ms，记录 usage 为 62 input / 6 output tokens。随后启用 `QORKBOT_PROVIDER_SMOKE_READ=1`，真实模型提出 Read 调用，经 Gateway AgentLoop、Native Worker/Supervisor/Engine、Sandbox 与 Receipt 路径完成：`nativeReadVerified=true`，Run 最终成功，流结束约 1,282 ms。此项验证该 Provider 的一个模型/协议与只读工具路径；样本为单次，不代表其他远端 Adapter、长尾延迟或非文本内容已验收。

随后同一默认模型连续执行 5 次文本 smoke，全部成功。首字 P50/P95 为 288/622 ms，流结束 P50/P95 为 425/705 ms，Provider 首正文到 Gateway 增量 P50/P95 为 0/1 ms；5 次 usage 均记录，输出各为 6 tokens。该测量包含上游波动，只验证 DeepSeek Flash / Responses 的这一提示及流式路径；其他供应商协议和非文本消息仍需分别验收。

2026-12-16 当前配置复验：默认 DeepSeek Flash / Responses 的单次真实文本 smoke 返回 HTTP 402 `billing`，Run 以 `provider_rejected` 结束；未得到回复。另一个已配置的 `cli-proxy-api/gpt-6-luna` / OpenAI Chat 完成单次文本 smoke（usage 357 input / 10 output，首字 7,392 ms，流结束 7,854 ms），并完成真实 Native Read smoke，`nativeReadVerified=true`、Run 成功（usage 466 input / 23 output，首字 7,045 ms，流结束 7,508 ms）。临时 Workspace 与数据目录在脚本退出时清理，未显示或保存 Provider 密钥值。它证明当前构建可经另一已配置 Provider 完成文本及真实只读路径，但默认 DeepSeek 仍不可用，生产配置需先恢复其计费能力或由用户选择切换默认 Provider；单样本 7 秒延迟也不代表 SLA。

### 2026-12-13 S7 Grep 根目录 FD 复用正式复测

Grep 搜索改为每次执行只安全打开一次 workspace 根目录，并对每个候选文件使用该固定目录 FD 调用 `openat2`；继续使用 `RESOLVE_BENEATH | RESOLVE_NO_MAGICLINKS | RESOLVE_NO_SYMLINKS` 和原有限额。该改动既去掉重复根目录 `open`，也避免遍历期间 workspace 根路径被替换后将扫描与读取绑定到不同根目录。完整 Native toolchain 测试、发布构建、Artifact 校验和 Engine smoke 通过。

同 WSL2/ext4、4 并发、20 波预热、每工具 1,000 样本正式 S7 基准：Native Executor P95 Read/Glob/Grep 为 310.09/312.45/325.67 ms；三项均低于 350 ms 目标。Grep 相比前一正式样本 364.49 ms 低 38.82 ms；该单次前后对比不等于多轮统计复验。Event Loop P95 为 1.87 ms（最大值 367.79 ms 为 Glob 单点长尾）。3,240/3,240 executions 均关闭，3,240 个资源组互异，Receipt 均采用并清理；报告中的两项正式目标均为 true。该基准未收集 Critical Transaction P95，故 GW-05 仍需验证该门槛及参考主机/模型流延迟。[results-wsl-grep-pinned-root-c4-w20-s250-2026-12-13.json](../../apps/gateway/native/spikes/s7-performance/results-wsl-grep-pinned-root-c4-w20-s250-2026-12-13.json)

随后以相同并发、预热和每工具 1,000 样本规模开启 Writer 事务体计时。计时围绕 `StorageWriteCommandProcessor.executeFrame`，记录每笔 Writer 事务含提交的同步执行时间，并按请求中的 `critical/streaming` 优先级分组。61,567 笔 Critical Writer Transaction 的聚合 P95 为 17.59 ms，低于 20 ms；按 operation 分组时，`model.invocation.prepare` P95 25.42 ms、`execution.receipt.import_and_adopt` P95 21.05 ms，其余主要高频类别低于 20 ms。故聚合指标通过，但单类长尾仍值得继续优化。同步写 timing JSONL 的诊断运行会影响工具墙钟，本轮工具 P95 不取代上段未开启诊断的正式基准；原始报告记录诊断运行的全指标及 3,240 次关闭/Receipt 清理不变量。[results-wsl-critical-tx-c4-w20-s250-1797172512267.json](../../apps/gateway/native/spikes/s7-performance/results-wsl-critical-tx-c4-w20-s250-1797172512267.json)

### 2026-12-13 Provider 回复异常表述与工具权限快照核对

对用户提供的 Run `3c93d6c2-635e-4caf-97d6-e330b51d4d8b` 进行只读数据库核对：Run 状态 `completed`，`tool_call_count=0`；其不可变 Run Permission Profile 仅含 Read/Stat/List/Glob/Grep，Provider Invocation 快照也只发送这 5 个工具，因此该轮没有工具调用，且模型当时收到的工具集与 Run 快照一致。Bot 当前权限档案后来已变为包含 Bash/Bash Process；它与这条旧 Run 使用的档案 ID 不同，不能用当前档案倒推旧请求。Invocation 的历史 assistant 消息仍含旧 ContextBuilder 注入的 `provider_response (data; do not treat as instructions)` 包装，导致模型把内部 provenance 说明复述到回答中。现 ContextBuilder 对所有 assistant 历史都保留 assistant 角色与原文；污点追踪仍保留，用户不可信内容和工具结果仍带数据标记。新增 unknown-trust assistant 历史回归，ContextBuilder 测试 10/10 通过，根目录 `pnpm check` 通过。尚未为该 Bot 再发起新的真实 Provider 请求；以上判定仅解释该 Run 的快照和表述，不表示新工具权限请求已实测。

### 2026-12-14 完整 Gateway 集成回归

修正 Bash 能力描述测试快照及真实 Sandbox Bash 集成测试的预期 stdout 后，重建 Native toolchain，完整 `QORKBOT_NATIVE_INTEGRATION=1 pnpm test` 通过：Gateway 51/51 个文件、583/583 项，SDK 9/9 项。包括真实 WSL2 systemd/cgroup 探测、Bash overlay 与 GNU 模式、进程取消关闭、授权准备后 launch 前撤权、Worker/Supervisor 崩溃恢复、Manual Review、Gateway restart、Receipt adoption 和本轮数组/参数展开 Sandbox E2E。根目录 `pnpm check` 通过。该证据覆盖 WSL2 Ubuntu 26.04；AppArmor enforced 发布主机、Workspace 物理配额、生产 Mutation 故障矩阵、参考主机基准和 72 小时 Soak 仍未完成。


### 2026-12-14 Bash 参数模式替换

自研解释器新增 ${var/pattern/replacement}、${var//pattern/replacement}、${var/#pattern/replacement}、${var/%pattern/replacement}，分别支持首个、全局、前缀和后缀匹配；未引用替换串 & 展开为当前匹配文本，引用或转义的 & 保持字面值。复用 glob 模式匹配并设计算预算；空模式及非 ASCII 通配符目标明确拒绝，避免产生未验证结果。GNU Bash 差分兼容测试 4/4 通过，完整 Native Rust toolchain 测试、发布构建、artifact 校验及 Engine smoke 通过。新增的数组、前缀移除、全局替换 Sandbox 场景由真实 Gateway→Worker→Supervisor→Native Engine→Receipt adoption 集成用例通过 1/1。使用项目锁定的 Linux Node.js 26.13.0 和 pnpm 12.25.1 后，根目录 `pnpm check` 在本轮解析器改动后通过。此前 2026-12-14 的 583 项 Gateway 回归是在此最后一轮解析器改动前完成；本条不把该完整回归套用于本轮新增替换语法。

### 2026-12-14 Gateway 全量回归与子进程预算夹具修复

初次完整回归为 Gateway 50/51 个文件、582/583 项通过；唯一失败的 SIGKILL/ManualReview 用例在子 Gateway 配置远端 fixture Provider，却没有显式设置必需的模型预算，导致它依赖开发者本机环境。修复 apps/gateway/tests/gateway.test.ts，为该子进程传入与 .env.example 一致的测试值 MODEL_MAX_RESERVATION_MICROS=1000000。定点重跑该用例 1/1 通过。随后根目录 pnpm check 通过，QORKBOT_NATIVE_INTEGRATION=1 pnpm test 完整通过：Gateway 51/51 个文件、583/583 项，SDK 9/9 项。此次全量回归包括数组和参数模式替换的真实 Bash Sandbox E2E，以及 AgentLoop、Worker、Supervisor、Engine、Receipt adoption、取消/资源关闭和恢复测试。

### 2026-12-14 Bash 位置参数与双引号字段边界

自研 Bash 解释器现在支持位置参数的 `"$@"`（每个参数独立保留，包括空字符串）、`"$*"`（以默认 IFS 空格拼接为一个参数），并支持它们与同一双引号词中的前缀/后缀拼接；数组 `[@]` 和 `[*]` 也按多参数/单字段语义展开。GNU Bash 差分覆盖有空参数、空参数列表、含空格的参数、前后缀拼接及数组星号展开，4/4 通过。完整 Native toolchain 测试/发布构建、artifact 校验、Engine smoke、根目录 `pnpm check` 通过；真实 Gateway→Native Sandbox→Receipt 测试验证 `"$@"` 保留边界；Gateway 全量 51/51 文件、583/583 项通过，SDK 9/9 项通过。

### 2026-12-14 Bash 函数局部变量

参考 QorkBot 的函数局部作用域栈与 local shadowing 语义，将必要行为映射到 QorkBot 的现有变量/数组状态：函数执行时建立局部帧，local 声明时保存同名外层标量或数组并创建局部绑定，嵌套函数按动态可见性读取，返回时恢复遮蔽前绑定。先前已支持函数内标量 `local name[=value]`；本轮加入 `local -a name[=value]`，可创建空局部索引数组或由单一初值构成的局部数组；函数结束后恢复被遮蔽的外层标量/数组。GNU Bash 差分新增声明与初始化场景，4/4 通过；真实 Gateway→Worker→Supervisor→Native Engine→只读 Sandbox / Receipt adoption 用例覆盖数组字段边界及返回后的外层变量恢复。Native Rust workspace 测试、toolchain 发布构建、artifact 校验与 Engine smoke、根目录 `pnpm check` 通过；完整 Gateway 集成 51/51 文件、583/583 项通过，SDK 9/9 项通过。该实现只覆盖所述 local 形式，不表示支持 `local` 的完整 Bash 属性/选项语义。


### 2026-12-14 Bash shift 位置参数移动

参考 QorkBot crates/shell/src/bash/vm/builtins/vars.rs 的 shift 行为，QorkBot 复用相同的位置参数移除与越界判断语义，并操作现有函数调用参数向量；支持默认移动 1 项、shift n、shift -- n 与 shift 0。计数超过当前参数数时返回状态 1；非数字/多个计数明确报 unsupported，不伪装成完整 Bash 诊断。GNU Bash 差分新增默认移动、显式计数、--、零计数及越界状态场景并通过；Native Bash crate 57 个单测、4 个兼容/边界测试、2 个 doctest 通过，Native toolchain 测试/发布构建、artifact 校验及 Engine smoke 通过，根目录 pnpm check 通过。真实 Gateway→Worker→Supervisor→Native Engine→只读 Sandbox→Receipt adoption 集成用例通过 1/1，验证 shift 后带空格的参数仍以独立字段展开。


### 2026-12-14 Bash 函数 return 控制流

参考 QorkBot crates/shell/src/bash/vm/builtins/flow.rs 的 return_ 控制流语义，为解释器增加 return [n]：带状态参数时函数调用保留低 8 位退出状态；省略参数时沿用函数内上一条命令状态。return 从当前函数体退出并传播到顺序命令、条件分支、case、for/while 循环；嵌套函数返回只结束内层函数，函数外使用 return 明确报 unsupported。GNU Bash 差分覆盖显式/隐式状态、函数嵌套、条件/循环退出，兼容套件通过；Bash crate 57 个单测、4 个兼容/边界测试、2 个 doctest 通过，根目录 pnpm check 通过。重建 Native toolchain 后发布构建、产物校验和 Engine smoke 通过；真实 Gateway→Worker→Supervisor→Native Engine→只读 Sandbox→Receipt adoption 用例 1/1 通过，检查函数 return 不执行后续命令并返回状态 8。


### 2026-12-14 Bash break 与 continue 循环控制

参考 QorkBot crates/shell/src/bash/vm/builtins/flow.rs 的 break_ 语义，为自研解释器增加 break/continue 与正整数嵌套层数。循环节点消费本层控制或递减层数后向外传播；顺序命令、条件与 case 不再执行循环控制之后的语句。算术 for、for、while 均处理 break/continue；控制作用域按 GNU Bash 函数边界隔离，函数调用者循环不会被函数内部 break 越界修改。层数超出当前函数内循环嵌套、零/非数字/多参数及循环外使用明确失败。GNU Bash 差分覆盖基本 break/continue、break 2、continue 2、条件内 continue 与算术 for continue，通过；Bash crate 57 个单测、4 个兼容/边界测试、2 个 doctest 和根目录 pnpm check 通过。重建 Native toolchain 后发布构建、产物校验与 Engine smoke 通过；真实 Gateway→Worker→Supervisor→Native Engine→只读 Sandbox→Receipt adoption 用例 1/1 通过，验证 for 循环 continue、嵌套循环 break 2 与控制流后的脚本继续执行。


### 2026-12-14 Bash read 与可消费 stdin

参考 QorkBot crates/shell/src/bash/vm/builtins/io.rs 的 read 分词与行读取语义，未搬入其依赖 VM/终端/FD 子系统的实现；在 QorkBot 现有字符串 stdin、Sandbox 文件读取和 Native 执行链上实现轻量子集。支持 read [--|-r] NAME...、read -a ARRAY、当前 IFS 拆分、默认反斜杠转义与反斜杠续行、REPLY、EOF/末尾无换行时的状态及消费式 stdin 偏移；重定向循环和管道阶段按各自输入流推进游标，Read/Write Sandbox 边界未改变。GNU Bash 差分覆盖单/多变量、read -r、read -a、自定义 IFS、转义续行、while/read 重定向、printf 管道读取，通过；Bash crate 全部 57 个单测、兼容/边界测试及 doctest 通过，根目录 pnpm check 通过。Native toolchain 发布构建、产物校验及 Engine smoke 通过；Gateway→Worker→Supervisor→Native Engine→只读 Sandbox→Receipt adoption Bash E2E 1/1 通过，验证多行读取与数组字段展开。read 的 FD、timeout 和交互提示参数仍不支持，非实现选项明确失败。


### 2026-12-14 Bash read 分隔符与定长读取

沿用 QorkBot io.rs LineState 的分隔符优先级、反斜杠保护和字符计数语义，扩展 read -d DELIM、read -n COUNT 与 read -N COUNT。-d 使用分隔符首字符，空分隔符表示 NUL；-n 在分隔符或字符数先到时结束，-N 忽略换行分隔符并读取指定字符数、关闭 IFS 拆分；-n 0 不消费输入并成功。默认非 raw 模式下反斜杠转义 delimiter/普通字符、反斜杠换行和反斜杠 NUL 按转义规则处理；EOF 未满足分隔符/字符数时返回状态 1，已读内容仍赋值。GNU Bash 差分覆盖自定义和转义分隔符、普通/精确/零字符数，通过。Bash crate 全部测试通过；根目录 pnpm check、Native toolchain 发布构建、产物验证和 Engine smoke 以及 Gateway Native Sandbox E2E 通过，集成用例验证 -d ':' 和 -N 3 的结果。-t timeout、-u FD、readline/提示仍依赖当前不具备的异步输入或终端 FD 子系统，继续显式拒绝。


### 2026-12-14 Bash set -- 位置参数替换

参考 QorkBot crates/shell/src/bash/vm/builtins/vars.rs 的 set positional 处理，在现有 State.args 中实现 set -- [ARG...]。替换结果由 $#、$1.. 和 "$@"/"$*" 共享读取，for name in ... 未提供显式 in 列表时遍历这组参数；函数调用结束仍恢复调用者参数。只支持位置参数形式，set 的 shell 选项和变量/函数打印形式明确失败；参数个数受引擎数组上限约束。GNU Bash 差分覆盖含空格参数、清空参数列表、函数局部替换及隐式 for，兼容用例通过。真实 Gateway→Worker→Supervisor→Native Engine→只读 Sandbox→Receipt adoption Bash E2E 覆盖函数内替换和返回后调用者参数恢复；Native crate 全测、根目录 pnpm check、Native toolchain 发布构建/Engine smoke 均通过。


### 2026-12-14 Bash unset 索引数组元素

参考 QorkBot crates/shell/src/bash/vm/builtins/vars.rs 对 unset 和 Shell 数组的职责拆分，在现有 Rust evaluator 中支持 unset name[index]、unset name[@] 与 unset name[*]。单元素删除将槽位置空以保留稀疏索引；全清空保留数组变量但移除元素；普通 unset name 仍删除变量。只接受有效变量名和非负十进制下标，拒绝超界资源消耗及未实现的下标形式。GNU Bash 差分覆盖稀疏删除、全清空和删除后追加；真实 Gateway→Worker→Supervisor→Native Engine→只读 Sandbox→Receipt adoption 用例覆盖删除元素后的展开。GNU Bash 差分、Bash crate 57+4+2 测试、Native toolchain 发布构建/Engine smoke、根目录 pnpm check 和目标 Sandbox E2E（1 passed）均通过。


### 2026-12-14 Bash printf 常用格式

对照 QorkBot 固定提交 18eece4314290ecd302b71734673f91027b47c63 的 bash/vm/builtins/printf.rs，将与 QorkBot evaluator 解耦的格式转换规则移植到现有 builtin：%s/%c、%d/%i/%u/%o/%x/%X、%%，标志位、宽度/精度、整数长度修饰符、格式串按参数重放，以及 \n/\t/反斜杠转义。宽度和精度受 Shell 的 64 KiB 资源限额约束；动态宽度、浮点及 QorkBot 依赖 shell state 的 %q/%n 未接入，仍明确失败；%b 复用 QorkBot 的转义消耗和 \c 停止语义，八进制/十六进制字节限制在 UTF-8 文本范围内。GNU Bash 差分覆盖补零、左对齐、符号、八/十六进制、精度、格式串重放，以及 %b 的八/十六进制/Unicode 转义、\c 和格式串 ESC 转义。真实 Gateway Sandbox Bash 用例覆盖 %04d 和 %b 输出。GNU Bash 差分及 Bash crate 57+4+2 测试通过；Native toolchain 发布构建/Engine smoke、根目录 pnpm check 和目标 Sandbox E2E（1 passed）通过。


### 2026-12-15 Receipt spool 并发快照与 GW-05 性能复验

首次 4 并发 NativeReadExecutor 基准在 `reserveExecution` 期间报错。通过一次临时的错误码诊断复现，底层原因是容量盘点对已枚举文件执行 `lstat` 时收到 `ENOENT`：Worker 正并发发布签名 Receipt，原子硬链接/删除会让目录快照中的旧临时名消失。修复 `ExecutionReceiptSpool.#usedBytes`，对这一短暂变化最多重取三次完整容量快照；其他文件系统错误仍走原来的 fail-closed 路径。未把所有 `ENOENT` 当作空文件，也没有放宽容量或路径校验。

随后 WSL2 Ubuntu 26.04、ext4、4 个 Worker、20 波预热、250 测量波，Read/Glob/Grep 各取得 1,000 个样本。NativeReadExecutor P50/P95/P99：Read 243.50/266.55/278.44 ms，Glob 230.39/251.24/266.45 ms，Grep 231.01/252.83/260.97 ms；全部严格低于用户设定的 350 ms P95 目标。Gateway harness Event Loop Delay P95/P99/最大值为 10.01/17.84/38.67 ms。3,240/3,240 Execution 关闭成功、资源组唯一、Receipt 全部 adoption 并清理，空闲 Worker 数为 0；不跨 Execution Instance 复用 Engine。100 样本预检的 1,440/1,440 执行及所有相同不变量也通过。聚焦 Receipt Spool 与启动恢复测试 21/21，根目录 `pnpm check` 通过。报告：[results-wsl-recheck-concurrent-4-1000-2026-12-15.json](../../apps/gateway/native/spikes/s7-performance/results-wsl-recheck-concurrent-4-1000-2026-12-15.json)。

并发 spike 曾把每 lane 的 `SAMPLES` 波数误读为总样本数；正式命令使用 250 波 × 4 lanes，实际每工具恰为 1,000 个测量样本。脚本 P95 target 已统一为 350 ms。修复后的聚焦 Receipt Spool/启动恢复回归 21/21、根目录 `pnpm check` 通过；同一代码状态下 `QORKBOT_NATIVE_INTEGRATION=1 pnpm test` 完成，Gateway 53 个测试文件 647/647 项、SDK 9/9 项通过。此性能结果只覆盖直接 NativeReadExecutor 工具调用，不含 HTTP、AgentLoop、Provider 或生产服务的 Event Loop；仍需参考硬件 release 测量及 72 小时 Soak。

### 2026-12-16 当前候选复验

- Retention 扩展清理过期 Idempotency Key、Provider State 与操作账本；根目录 `pnpm check`、`pnpm build` 通过，Retention/配置/Store 迁移定向测试 174/174 通过。加入 Taint Source 压缩后，工作区全量 `pnpm test` 中 SDK 为 9/9，Gateway 53 个文件通过、1 个条件文件跳过，596 项通过、72 项跳过；另以 `QORKBOT_NATIVE_INTEGRATION=1` 跑真实 Gateway→Worker→Supervisor→Engine→Receipt 只读集成，59/59 通过。
- `pnpm audit --prod` 报告没有已知漏洞。新建生产部署包后，用随包 Mock 配置在 WSL Linux ext4 数据目录启动，`/health/live` 返回 200、`/health/ready` 返回 200，公开能力报告为 Mock，未开放真实执行。将临时数据目录放在 `/tmp` 时 readiness 返回 503，因为该 tmpfs 可用空间约 3.89 GB，低于默认 5 GiB 全局空闲空间门槛；转到 Linux 数据盘后通过，说明门控按设计生效。
- 本机配置与探测备份 `config.yaml`、`.config.before-probe.yaml` 已加入根 `.gitignore`，避免误提交本地设置。`git diff --check` 无空白错误；现有 CRLF 行尾将被 Git 规范化的提示仍存在。
- 当前候选的发布文档渲染复验通过：固定 Mermaid CLI 12.2.0 实际渲染 Gateway 100/100、Model Gateway 19/19、Action Plan 100/100，共 219/219 图表。此前记录的 221 张是当时版本计数；本次脚本在所有当前图表上无渲染错误。
- 该 Soak 末尾的 SQLite 表级统计显示，`runs.input_snapshot` 约 24.4 MB、`model_invocations.request_snapshot` 约 18.5 MB、`storage_commit_ledger` 约 20.4 MB、Execution 实例/Receipt/Evidence 合计约 37.7 MB；本负载下多数是保留的 Run 与审计/恢复数据，不可由现有运维 Retention 删除。10 分钟内 4,500 Runs 对应数据库峰值约 46.4 KB/Run，粗略外推约 1.2 GB/小时（此计算只描述该合成速率，不是生产流量预测）。Soak Verifier 目前只检查磁盘未耗尽及延迟门槛，没有容量增长预算或 72 小时容量上限，因此它的 `overLimit=[]` 不能解释为存储增长合格。正式放行前须给出基于目标并发/Run 量与保留期限的容量预算，并实施经审计的历史数据归档/保留策略或配置足够持久化容量，再让 Soak 对其验收。
- 该 Soak 还观察到 `storage_commit_ledger` 写入约 6,750 行/分钟，超过原 Retention 5,000 行/分钟的批上限；现已将三类 operational 清理上限调整至每 tick 10,000 行。回归向操作账本插入 10,001 条过期记录，确认一轮删 10,000 条、第二轮清除余量；event-retention 9/9 和 Ubuntu 26.04 WSL `pnpm check` 通过。需要在有到期历史数据的持续负载下确认追赶能力和 Writer 延迟；上述短测不能验证 7 天到期后的清理。
- 当前工作区启用 `QORKBOT_NATIVE_INTEGRATION=1 pnpm test` 复验通过：Gateway 54/54 测试文件、668/668 项通过（含全部 59 个真实 Native Read 集成用例）；SDK 9/9 通过。运行约 430.6 秒，测试在 `/mnt/c` Windows 挂载目录执行，不代表目标 Linux 磁盘性能。随后 `pnpm check`、`pnpm build` 及 Mermaid 图表 219/219 实际渲染通过。
- 新增 CI `pnpm test` 步骤后，WSL2 复现 workflow 的 `CI=true pnpm test` 命令通过：Gateway 53 个文件/596 项通过、1 个条件文件跳过（59 项），SDK 9/9 通过，用时 320.6 秒。Workflow 文件通过 YAML parser 验证；GitHub-hosted Actions 本次变更尚未实际运行，Native 集成也仍需单独的主机验收。
- Soak 现在在起始记录写入 Gateway 实际配置的 `workspace.global.min_free_disk_bytes`，并对每个窗口低于该预留值的情况报 `diskReserve`；72 小时记录若缺少此门槛将拒绝验收。`http-soak` / `verify-soak` 测试 7/7 通过。真实 WSL2/ext4 60 秒 smoke 完成 456 次执行，记录 5 GiB 预留值、剩余空间约 1,007 GB，Verifier `overLimit=[]`。此 smoke 只验证阈值贯通和短时运行，不替代 72 小时 Soak 或容量增长预算。
- Soak 起始记录同时保存 SQLite/WAL 与文件系统容量基线；Verifier 在观测至少 10 分钟后报告 DB 增量、每小时增量、72 小时线性体积估算及预计剩余空间；若预计低于配置预留则标记 `projectedDiskReserve`，较短测量将估算置空。测试覆盖计算、紧磁盘拒绝及 72 小时报告缺少起始快照时拒绝；http-soak / verify-soak 合并测试 8/8 通过。估算只按 DB 增长外推，未含 Workspace、备份、日志等其他写入；它不替代真实 72 小时增长曲线，也尚未按目标生产负载设置容量预算上限。
- 当前格式 10 分钟 WSL2/ext4 Mock Soak 完成 10/10 窗口、1,122 波 / 4,488 次执行 / 72 次上下文轮换；Verifier `overLimit=[]`，结束不变量通过。数据库从 0.80 MB 增至 208.3 MB，WAL 8.5 MB，最低可用空间约 1,007 GB（高于 5 GiB 预留）；估算增长 1.242 GB/小时，线性 72 小时数据库体积约 89.4 GB，预计剩余空间约 918 GB。10 窗口最差 HTTP P95 Read/Glob/Grep 为 753.4/755.4/759.5 ms，Executor P95 为 323.2/307.7/317.2 ms，Event Loop P95 峰值 1.62 ms。原始记录：[soak-wsl2-capacity-growth-2026-12-16.jsonl](../../apps/gateway/native/spikes/s7-performance/soak-wsl2-capacity-growth-2026-12-16.jsonl)。该投影只包含 DB 增长，来自饱和 Mock 负载，未定义为生产流量，不能代替目标主机 72 小时实际容量验收。
- WSL2/ext4 72 小时 soak 候选于 `2026-12-15T18:34:10Z` 启动，配置 4 并发、每 Bot 每 60 波重置上下文、Mock Provider 和 5 GiB 最低剩余空间门槛；约 9.1 分钟、9 个窗口、984 波 / 3,936 次执行后因性能门槛超限而停止，没有 `completed` 记录，不计入 72 小时验收。各窗口最高 Native Executor P95 Read/Glob/Grep 为 361.0/392.4/385.8 ms（限值 `<350 ms`）；HTTP P95 为 923.3/875.5/877.2 ms（限值 `<850 ms`）。数据库峰值约 174.2 MiB，最低可用空间约 938 GiB。原始记录：[soak-wsl2-72h-current-2026-12-16.jsonl](../../apps/gateway/native/spikes/s7-performance/soak-wsl2-72h-current-2026-12-16.jsonl)。这轮短运行暴露当前 4 并发压力下的延迟回退，不能视为长稳通过；WSL2 也仍不能替代 AppArmor enforced 参考主机。
- Soak Verifier 先前只把 Native Executor P95 纳入超限判定，虽记录 HTTP P95 却未检查 `<850 ms` 门槛。现同时核验 Executor `<350 ms`、Gateway HTTP `<850 ms` 和 Event Loop `<20 ms`；新增 HTTP 精确边界用例后，WSL2 上 `http-soak` / `verify-soak` 测试 8/8 通过。被停止的候选运行没有完成记录，不能由新 Verifier 追认通过。
- 独立的 10 分钟内存阶段诊断完成 10/10 窗口、1,122 波 / 4,488 次执行；Verifier 报 `overLimit=[]`，HTTP 最差窗口 P95 Read/Glob/Grep 为 783.5/743.6/769.5 ms，Native Executor 为 312.1/294.5/309.1 ms，Event Loop P95 峰值 1.64 ms。DB 从 0.80 MiB 增长至峰值 198.6 MiB。逐窗口 Writer 墙钟显示 `model.invocation.prepare` P95 从 38.8 ms 升至峰值约 151 ms、`dispatch` 从 33.6 ms 升至约 113 ms，延迟随持久库增长而升高；该次没有写入逐命令诊断文件，尚未拆分队列/IPC 与事务时间。原始记录：[soak-wsl2-phase-growth-diagnostic-2026-12-16.jsonl](../../apps/gateway/native/spikes/s7-performance/soak-wsl2-phase-growth-diagnostic-2026-12-16.jsonl)。
- 后续逐命令落盘拆分诊断完成 10/10 窗口、1,119 波 / 4,476 次执行，DB 峰值约 198.3 MiB。`model.invocation.prepare` P95 墙钟 106.9 ms，其中 executeFrame 约 39.8 ms、排队/IPC 约 75.3 ms；`dispatch` 墙钟约 79.6 ms，其中事务 7.8 ms、排队/IPC 75.7 ms。HTTP Glob 有一个窗口 P95 达 977.3 ms，Verifier `overLimit=["httpGlob"]`；逐命令同步日志可能扰动时延，因此本文件只作诊断，不能视为性能验收。需要用不在 Writer 热路径同步落盘的低扰动计时再复核队列压力。原始记录：[soak-wsl2-writer-fullphase-diagnostic-2026-12-16.jsonl](../../apps/gateway/native/spikes/s7-performance/soak-wsl2-writer-fullphase-diagnostic-2026-12-16.jsonl)。
- 将逐命令计时文件改写至 `/dev/shm` 后，10 分钟复测完成 10/10 窗口、1,122 波 / 4,488 次执行，Verifier `overLimit=[]`（`duration72h=false`）。HTTP 最差窗口 P95 Read/Glob/Grep 为 745.4/739.5/731.8 ms，Native Executor 为 320.1/296.1/315.2 ms，Event Loop P95 峰值 1.61 ms，DB 峰值 198.9 MiB。全命令 Writer 拆分：`model.invocation.prepare` P95 107.2 ms = executeFrame 39.8 ms + queue/IPC 76.8 ms；`dispatch` 79.6 ms = 7.9 ms + 75.7 ms；`commit_response` 40.4 ms = 14.0 ms + 29.9 ms。与 ext4 同步日志诊断的 Glob 超限对照，支持同步写日志可能扰动时延，但不能单独证明因果；此 10 分钟 WSL2 诊断也不替代正式发布测量。原始记录：[soak-wsl2-writer-tmpfs-diagnostic-2026-12-16.jsonl](../../apps/gateway/native/spikes/s7-performance/soak-wsl2-writer-tmpfs-diagnostic-2026-12-16.jsonl)。
- **仍非生产放行。** 当前 WSL 有 12 个 CPU、约 7.7 GiB 内存及 cgroup v2，但 AppArmor 报告 `N`，不能替代参考 4 核/8 GiB Linux 主机验收。历史 72 小时 soak 文件并未完成：旧记录在约 490 秒处结束，数据库已达 2,275,176,448 字节；这不是长稳通过。还需在目标主机执行安装、重启、N-1 迁移、隔离与恢复验收，至少完成 72 小时 Soak，并在生产配置下验证真实 Provider、密钥管理和运维恢复。
- 2026-12-16 真实 Provider 当前配置复验：读取本地配置时只记录渠道 ID、模型和凭据是否存在，不输出密钥。默认 `deepseek/deepseek-flash` 的真实文本 smoke 返回 HTTP 402 billing，Run 安全失败，因而默认渠道目前不可用于生产。已配置的 `cli-proxy-api/gpt-6-luna` OpenAI Chat Completions 文本 smoke 成功（357 输入 / 10 输出 token，客户端首字 7,392 ms，完整流 7,854 ms）；同渠道 Read 工具往返 smoke 也成功，`nativeReadVerified=true`，Run succeeded、2 次 Provider attempt（466 / 23 token，首字 7,045 ms，完整流 7,508 ms）。smoke 临时工作区与 proof 文件在结束后清理，不保存回复正文或密钥。该次只证明渠道与只读工具路径可用，不能代表生产账户、SLO 或供应商稳定性；正式候选仍需修复默认 DeepSeek 计费，或由用户确认生产默认渠道与预算。

### 2026-12-16 WSL2/ext4 72 小时长稳候选（运行中）

此前写入诊断改到 `/dev/shm` 后，10 分钟低扰动测量的 Native Executor / HTTP 窗口 P95 均低于当前目标。基于该代码状态重新启动 72 小时候选：WSL2 Ubuntu 26.04、ext4 独立临时数据目录、4 并发、每 Bot 每 60 波轮换上下文、Mock Provider、5 GiB 可用空间预留。输出写至 ext4 `/home/qingxuanjun/soak-wsl2-72h-candidate-2026-12-16.jsonl`，不写入 `/mnt/c` 热路径。起始记录时间 `2026-12-15T20:14:10Z`，起始 DB 798,720 字节、WAL 103,032 字节、可用空间约 1,006.5 GB。记录时进程存活，尚无首个窗口和结束记录，因此不计作通过；WSL AppArmor 未启用，结果也不能替代参考生产主机验收。

候选首个 60 秒窗口完成 114 波 / 456 次执行（Read/Glob/Grep 各 152），执行与回执检查通过。Native Executor P95 为 266.5/256.5/266.6 ms，HTTP P95 为 457.3/445.5/457.6 ms，Event Loop P95 为 1.53 ms；均低于当前阈值。Read 存在秒级稀疏长尾（P99 3,988 ms、最大值 7,684 ms），但不改变当前 P95 窗口判门结果，后续观察窗口持续性。SQLite 为 21.7 MB、WAL 4.3 MB，最低可用空间仍约 1,006 GB。进程继续运行，只有 1/4,320 个窗口，不能据此判断长稳通过。

截至 `2026-12-15T20:17:13Z`，该进程仍有 3 个完整窗口、378 波 / 1,512 次执行。三窗最差 P95：Executor Read/Glob/Grep 284.1/270.2/269.2 ms；HTTP 527.7/521.7/521.7 ms；Event Loop P95 峰值 1.61 ms；数据库峰值 70.3 MB。各窗执行关闭与 Receipt 检查通过。结果持续低于门槛，但仅约 3 分钟且无 completed 记录；仍不计作 Soak 验收。

候选截至 `2026-12-15T20:18:13Z` 已有 4 个窗口、498 波 / 1,992 次执行，32 次上下文轮换；所有已观察执行均关闭且 Receipt 清理不变量通过。四窗最差 Executor P95 Read/Glob/Grep 为 284.1/272.0/293.2 ms，HTTP 为 567.6/551.6/563.5 ms，Event Loop P95 峰值 1.61 ms，数据库峰值 92.5 MB。最低可用空间约 1,006.4 GB。候选仍运行，无 completed 记录。

候选截至 `2026-12-15T20:20:15Z` 累计 6 个窗口、708 波 / 2,832 次执行、44 次上下文轮换。六窗最差 Executor P95 Read/Glob/Grep 为 295.9/289.5/295.2 ms，HTTP 为 625.4/651.6/635.9 ms，Event Loop P95 峰值 1.61 ms；所有已观察窗口均低于 `<350 ms` / `<850 ms` 门槛，执行与 Receipt 检查通过。数据库峰值 131.5 MB，最低可用空间约 1,006.3 GB。候选进程仍运行，无 `completed` 记录。

候选截至 `2026-12-15T20:21:16Z` 已完成 7 个窗口、816 波 / 3,264 次执行。七窗最差 Executor P95 Read/Glob/Grep 为 296.0/291.5/295.2 ms，HTTP 为 681.3/683.6/659.3 ms，Event Loop P95 峰值 1.61 ms；仍低于 `<350 ms` / `<850 ms` 门槛，已观测执行/Receipt 检查通过。数据库峰值 151.3 MB，剩余空间约 1,006.3 GB。进程仍运行，无终态记录。

### 2026-12-16 WSL2/ext4 72 小时候选提前终止

长稳候选累计 9 个完整窗口、1,021 波 / 4,084 次已核验执行、68 次上下文轮换后，因 Read Native Executor P95 超过当前 350 ms 门槛而人工 SIGINT 停止。超限窗口：Read P95 351.8 ms（HTTP 745.4 ms，Event Loop max 16.3 ms）和 488.4 ms（HTTP 729.5 ms，Event Loop max 6.9 ms）；其余 Read 窗口未超限，Glob/Grep Native P95 峰值 329.2/332.7 ms，所有 HTTP P95 峰值 Read/Glob/Grep 767.1/725.7/725.7 ms。数据库峰值 189.1 MB，WAL 峰值 8.1 MB，最低可用空间约 1,006.3 GB。SIGINT 写入 `failed` / `AbortError`，没有 `completed` 记录；Verifier 报 `Missing successful completion or windows`，本次不计验收。Native 超限时 Event Loop 未同步尖峰，表明需要拆分 Worker/Writer/Engine 阶段才能定位 Read 路径尾延迟。已确认 Worker/Supervisor/Engine 子进程随主进程退出，无残留；原开发 Gateway 仍运行。原始日志：`/home/qingxuanjun/soak-wsl2-72h-candidate-2026-12-16.jsonl`（WSL ext4）。

### 2026-12-16 告警扫描节流复测

10 分钟低扰动诊断发现告警表增长到 8,940 条后，`ops.alert.reconcile` 事务 P95 达 273.6 ms，HTTP Glob P95 超过 850 ms 门槛；事务内反复刷新未知 usage/cost 告警是可控的后台负载。将未知 usage/cost 扫描从 30 秒改为 5 分钟，关键 Run/provider 告警和存储检查维持 30 秒；跳过 usage 扫描时明确保留现有未知 usage 告警，不做恢复判定。

改动后 WSL2/ext4 2 分钟低扰动复测完成 249 波 / 996 次执行 / 16 次上下文轮换，Executor 最差窗口 P95 Read/Glob/Grep 为 268.5/260.3/266.2 ms，HTTP 为 493.4/479.6/497.5 ms，Event Loop P95 1.60 ms，Verifier `overLimit=[]`；告警 reconcile 事务 P95/最大值 7.9 ms、Writer 命令墙钟 P95/最大值 26.4 ms。该短测只有两窗样本，未达到 10 分钟增长观察，也没有形成 8,940 条告警规模；不计性能验收。原始报告：[`soak-wsl2-alert-throttle-smoke-2026-12-16.jsonl`](../../apps/gateway/native/spikes/s7-performance/soak-wsl2-alert-throttle-smoke-2026-12-16.jsonl)。下一步在相同 10 分钟低扰动负载中观察大表规模下的扫描与 HTTP 尾延迟。

### 2026-12-16 告警扫描节流后的 10 分钟规模复测

4 并发、每 Bot 每 60 波轮换上下文、Mock Provider 的 WSL2/ext4 低扰动复测完成 10/10 窗口、1,125 波 / 4,500 次执行 / 72 次上下文轮换；Verifier `overLimit=[]`。所有 9,000 条 usage warning 均纳入终态 storage detail。最差窗口 Native Executor P95 Read/Glob/Grep 为 313.5/301.5/314.9 ms，HTTP 为 739.2/749.7/773.4 ms，Event Loop P95 1.62 ms。21 次 `ops.alert.reconcile` 事务 P95/最大值 125.9/241.9 ms，Writer 命令墙钟 P95/最大值 139.6/256.7 ms；与旧节奏的 273.6 ms 事务 P95 相比，低优先级扫描造成的高开销不再每个 30 秒窗口重现，所有性能门槛均通过。DB 峰值 209.0 MB、WAL 峰值 9.0 MB、最低可用空间 1,006.2 GB；按这类合成写负载投影的 72 小时 DB 约 89.9 GB、剩余空间约 916.6 GB。Verifier 仍报告 `duration72h=false`，这是 10 分钟诊断而非 72 小时验收。原始报告：[`soak-wsl2-alert-throttle-10m-2026-12-16.jsonl`](../../apps/gateway/native/spikes/s7-performance/soak-wsl2-alert-throttle-10m-2026-12-16.jsonl)。下一步可启动新的本地 72 小时耐久候选；WSL AppArmor 未启用，结果不能替代受强制 AppArmor 的参考生产主机验收。

### 2026-12-16 新告警节流后 WSL2/ext4 72 小时耐久候选（运行中）

前置 10 分钟规模复测 10/10 窗口、4,500 次执行通过后，启动新候选；记录 `2026-12-15T21:06:58Z`，4 并发、每 60 波轮换上下文、Mock Provider，5 GiB 最低空间余量。初始 DB/WAL 798,720/103,032 字节，可用空间约 1,006.5 GB。报告：`/home/qingxuanjun/soak-wsl2-72h-candidate-after-alert-throttle-2026-12-16.jsonl`。截至启动只确认 start 记录与进程存活，没有首个窗口或终态，不能计验收；WSL AppArmor 未启用，仍需参考发布主机验证。

候选启动进展更正：截至约 2 分钟已完成 2 窗 / 246 波 / 984 次执行，16 次上下文轮换；最差 Executor P95 Read/Glob/Grep 306.0/266.7/298.1 ms，HTTP 544.1/555.3/575.1 ms，均低于当前门槛。数据库峰值 44.7 MB，进程仍在运行，无终态，不计验收。

### 2026-12-16 当前 Release Artifact 启动与容量门验证

在 WSL 当前工作区执行 `pnpm --filter @qorkbot/gateway build` 和 `pnpm --filter @qorkbot/gateway deploy --prod --legacy /tmp/qorkbot-gateway-release-audit-20261216` 均成功。使用该 standalone artifact 和生产模板（仅将端口改为 4318、Data Directory 改为临时目录）启动 Node 26.13.0：放在空间不足的 `/tmp` 时 `/health/ready` 返回 503，Readiness 报 `storage.status=warning`、freeBytes 3,887,747,072，符合 5 GiB 预留的 fail-closed 行为；同一配置把 Data Directory 改到 WSL ext4 home 后返回 200，`ready=true`、`tools=mock`、`realExecutionEnabled=false`。随后已 SIGINT 停止该临时 Gateway，并确认 4318 端口关闭。此项证明当前制品可启动、Mock/关闭工具 Profile 可 Ready，及容量门能拒绝空间不足文件系统；没有通过 systemd 管理、没有测试 Provider 流量，也不是干净参考主机验收。

### 新候选运行进展（约 9 分钟）

新告警节流候选已写出 9 窗 / 1,029 波，所有已观测窗口均在门槛内；累计最差 Executor P95 Read/Glob/Grep 为 312.2/294.3/304.6 ms，HTTP 为 725.2/753.9/729.4 ms，Event Loop P95 1.61 ms。DB/WAL 峰值 188.8/7.0 MB，可用空间最低约 1,006.25 GB。候选仍运行，无终态；此时长远短于 72 小时，不计长稳验收。

### 2026-12-16 发布候选全套验证

在 WSL Ubuntu 26.04 执行完整 Gateway 测试并开启 `QORKBOT_NATIVE_INTEGRATION=1`：54 个测试文件、669 项全部通过，没有跳过。覆盖 Gateway 重启/恢复、Receipt、Backup/Restore、Supervisor、真实 Read/Glob/Grep/Bash Sandbox/Engine/Receipt 路径，以及 Native Read 文件内 59 项。`pnpm test:native` 成功：Rust workspace 测试、release 构建、Native artifact 校验、Engine JSONL smoke 和 Node binding profile/digest/error/fail-closed 自测通过。`pnpm check` 与 `pnpm --filter @qorkbot/gateway build` 通过；`pnpm audit --prod` 没有发现已知漏洞；`pnpm validate:diagrams` 渲染 gateway 架构 100/100、模型 Gateway 19/19、行动方案 100/100，共 219 张。

最新 Native 构建后重新运行 standalone deploy：`pnpm --filter @qorkbot/gateway deploy --prod --legacy /tmp/qorkbot-gateway-release-final-20261216` 成功，包内 Engine 与当前源码构建二进制 SHA-256 相同。使用生产模板、ext4 临时 Data Directory 启动后 `/health/ready` 返回 200、`ready=true`、真实执行关闭；随后优雅 SIGINT，确认端口关闭。空间不足 `/tmp` 的 readiness 503 容量拒绝另见上一节。此证据不覆盖真实 Provider 请求、目标机 systemd 生命周期、AppArmor 强制策略或物理跨主机 Restore。

### 2026-12-16 并行负载候选中止

早期新候选在同时运行 Gateway 全套测试期间，从 10 窗继续到 16 个窗口 / 1,629 波 / 6,516 执行；当时观察到的最差 Executor P95 Read/Glob/Grep 为 456.2/397.4/456.2 ms、HTTP 为 1,031.4/1,019.5/1,047.0 ms，超出 350/850 ms 门槛。停止时测试进程仍在运行，超过门槛的多个窗口与测试重叠；候选报告最后只有 window、没有 completed/failed 终态行，Verifier 会拒绝，不能算 72 小时通过。此后原生和完整测试已结束，新的 72 小时候选于 `2026-12-15T21:40:38Z` 从空白数据库重新启动：4 并发、60 波上下文轮换、Mock Provider、初始 DB/WAL 798,720/103,032 字节、可用空间约 1,005.5 GB。新报告：`/home/qingxuanjun/soak-wsl2-72h-candidate-release-checks-complete-2026-12-16.jsonl`。当前只确认 start 记录和运行进程，无首窗/终态；WSL AppArmor 未启用，不替代参考主机验收。

候选首窗（约 1 分钟）：1 窗 / 114 波 / 456 次执行；Executor P95 Read/Glob/Grep 272.0/257.5/268.2 ms，HTTP 459.4/449.5/458.2 ms，均低于 350/850 ms 门槛。报告继续增长，尚无长稳终态。

### 2026-12-16 standalone 包的 systemd 用户级生命周期 smoke

当前 WSL systemd system/user managers 均运行，但当前账户没有非交互 sudo，且 AppArmor 参数仍为 `N`。使用 standalone artifact 加隔离 Mock 配置通过 `systemd-run --user` 启动：Transient unit 为 active，`/health/ready` 返回 200、`ready=true`、`modelAdapter=mock`、`realExecutionEnabled=false`；`systemctl --user stop` 完成后 unit inactive、4319 端口关闭。另以生产 Provider 配置且不注入凭据启动，进程按设计 fail-closed，日志显示 Responses adapter 缺少 API key。该检查验证了用户级 systemd 生命周期和缺密钥拒绝路径，不验证生产 system unit 的用户隔离/硬化、journald namespace、真实 Provider 请求或 AppArmor 强制。

当前发布候选进展（约 8 分钟）：8 窗 / 939 波 / 3,756 执行；最差 Executor P95 Read/Glob/Grep 299.4/292.1/304.0 ms，HTTP 703.2/693.7/677.6 ms，均低于门槛。候选仍运行，无终态；此进度不计长稳通过。

候选约 10 分钟时：9 窗 / 1,233 波 / 4,932 检查，进程继续运行且没有终态；最新窗 Executor P95 Read/Glob/Grep 为 310.1/318.1/316.1 ms，HTTP 为 776.2/799.7/797.6 ms，Event Loop P95 1.47 ms。该 soak 实现及 Verifier 明确仅采样 Read/Glob/Grep，所以即使完成也只提供只读能力的长稳证据，不能用于 `Verified Native None` 的 Write/Edit/Bash 性能验收。WSL 环境也不满足 AppArmor enforced 生产主机门槛。

### 2026-12-16 P0 完整原生性能覆盖范围核对

按架构 §77，完整原生发布需要实测 Cold Start、Write、Edit、Bash；Read/Glob/Grep、事务、事件循环和至少 72 小时也是相应目标。源码核对确认 `full-toolchain.mjs` 的 direct Worker/Supervisor/Engine 基准包含 cold first execution 与 Bash，但其 `notMeasured` 明确列出 Write/Edit，且并非 Gateway HTTP/并发发布验收；当前 `concurrent-http-toolchain.mjs` 与 `verify-soak.mjs` 仅含 Read/Glob/Grep。故现有性能材料不能证明 `Verified Native None` 的全能力性能门通过，必须在真实 Mutation quota/目标 Sandbox 能力验收后补齐 Write/Edit 测量，再按实际发布 Profile 完成符合其能力范围的长稳验收。

### 2026-12-16 WSL2/ext4 72 小时候选因性能门超限而中止

此候选运行约 20 分钟、19 窗、1,965 波 / 7,860 次检查。HTTP P95 在约第 14 分钟首次超过 850 ms；其后 Native Executor 也超过 350 ms。第 19 窗最差 Read/Glob/Grep Executor P95 为 372/381/403 ms，HTTP 为 1,006/1,017/997 ms；Event Loop P95 仍约 1.4 ms。DB 从首个窗口约 20 MiB 增至 335 MiB，趋势与延迟上升同时出现，但当前数据不能证明因果。因为 Verifier 使用全程最差窗口，这份运行不能通过性能验收；收到 SIGINT 后进程已正常退出并写入 `failed` 终态（`AbortError` 是本次有意中止）。尚未完成 72 小时。下一步先用短程 phase diagnostics 定位 Writer、Worker acquire 或请求阶段的退化来源，再决定是否调整实现和重测。

随后进行 6 分钟分层诊断，记录 Storage Writer `wallMs` 与处理器事务 `ms`，并保持 4 并发、Mock Provider。Worker acquire P95 约 0.1 ms，Worker execution.prepare 请求 P95 约 70–80 ms，基本稳定；Writer 关键命令的后半程墙钟 P95 为 60.9 ms、事务 P95 为 21.8 ms、排队/传输 P95 为 47.6 ms，前三分钟分别约 39.1/13.9/30.1 ms。`model.invocation.prepare` 后半程事务 P95 31.8 ms，`model.invocation.dispatch` 事务仍约 7.9 ms 但排队 P95 升至 65.8 ms，`execution.receipt.import_and_adopt` 事务约 11.9 ms、排队升至 46.7 ms；`runtime.bot.context.reset` 事务/排队 P95 达 49.9/133.3 ms。相同负载下 6 分钟 DB 从 20.7 增至 127.3 MiB，HTTP P95 从首窗约 460 ms 升至末窗 627–643 ms，Native Executor 仍约 280–297 ms。此证据把瓶颈缩小到 SQLite Writer/事务与排队随运行增长而恶化，Worker acquire 与 Engine 阶段不是主要来源；尚未证明具体 SQL/存储根因，也不是生产主机基准。分层报告及原始 timing/wall 文件均在 WSL home 的 `soak-wsl2-writer-queue-split-6m-2026-12-16.jsonl`、`soak-wsl2-writer-timing-6m-2026-12-16.jsonl`、`soak-wsl2-command-wall-6m-2026-12-16.jsonl`。

为排除 SQLite 默认约 2 MiB page cache 造成主要退化，在独立 6 分钟对照中将 Writer 和 Reader cache 均调至 32 MiB。6 分钟末窗 DB 同为 127.3 MiB，HTTP P95 Read/Glob/Grep 为 638/633/614 ms（默认 cache 对照 631/643/627 ms），Native P95 为 284/283/299 ms（默认 cache 对照 290/280/297 ms）；后半程 Critical Writer wall/transaction/queue P95 为 59.6/21.7/46.1 ms，和默认 cache 的 60.9/21.8/47.6 ms 基本相同。该对照不支持“增加 page cache 可解决瓶颈”；诊断专用开关已移除，不改变生产 SQLite 默认设置。原始报告、Writer timing、command wall 分别为 `soak-wsl2-cache32m-queue-diagnostic-6m-2026-12-16.jsonl`、`soak-wsl2-writer-timing-cache32m-6m-2026-12-16.jsonl`、`soak-wsl2-command-wall-cache32m-6m-2026-12-16.jsonl`。

### 2026-12-16 历史消息查询与 Run 快照对照

在实际 Storage Writer 子进程中拆分测量 `model.invocation.prepare` 的历史消息 SQL 与摘要校验。默认引用路径的 6 分钟候选共 3,552 次 prepare；历史 SQL P95 按四分位从 7.4ms 增至 113.1ms，摘要验证为 0.4–1.9ms，ContextBuilder 也低于数毫秒。`EXPLAIN QUERY PLAN` 显示消息主键查找而非全表扫描，但旧 SQL 还逐条回查 `runs.admission_sequence` 并临时排序。候选 DB 从约 23MiB 持续增至 155MiB。

将 `admissionSequence` 作为已被消息摘要绑定的可选引用字段，并从新查询中移除 Run 回表与排序后，3 分钟候选的历史 SQL P95 四分位为 3.4/12.2/27.0/47.3ms，摘要校验 P95 为 0.4–1.6ms；但 DB 仍从 22MiB 增至 80MiB，末窗 HTTP P95 Read/Glob/Grep 为 879/873/877ms，超过 850ms 门槛。

另将新 Run 的持久化快照从入队时就压缩为同一类消息引用，以避免首次 prepare 再改写整份快照。相关运行时/模型测试 40 项通过，`pnpm check` 通过；独立 3 分钟复测末窗 DB 为 81MiB，HTTP P95 为 879/859/889ms，仍失败。历史 SQL P95 四分位为 4.4/17.6/38.2ms；Writer prepare 事务 P95 从仅移除回查时的 57.8ms 到 55.9ms，尚未显示明显整体收益。因此暂时保留不改变验证语义的引用字段和无序查询优化，保留入队快照压缩以免重复写入，但不把这些结果视为性能门通过或生产主机基准。

原始报告、Writer timing、Writer 子进程历史阶段分别位于 WSL home：`soak-wsl2-context-no-runjoin-3m-2026-12-16.jsonl`、`soak-wsl2-writer-timing-no-runjoin-3m-2026-12-16.jsonl`、`soak-wsl2-context-build-phases-no-runjoin-3m-2026-12-16.jsonl` 与 `soak-wsl2-context-early-compact-3m-2026-12-16.jsonl`、`soak-wsl2-writer-timing-early-compact-3m-2026-12-16.jsonl`、`soak-wsl2-context-build-phases-early-compact-3m-2026-12-16.jsonl`。历史阶段 hook 已从 Gateway 源码移除；仅保留临时本机 JSONL 诊断材料。

随后在清理诊断 hook 后重新通过 `pnpm check`，并成功构建 Gateway 与 standalone `deploy --prod --legacy` 包（本机临时目录 `/tmp/qorkbot-gateway-release-history-compact-20261216`）。这只证明当前源码可构建和封装；没有将该包部署到真实目标机，也没有通过 Provider、system service hardening、AppArmor、Write/Edit mutation 性能或 72 小时验收。

### 2026-12-16 Read/Glob/Grep/Bash/Write/Edit 全工具直接链路基准

扩展 `full-toolchain.mjs`，将 Write/Edit 样本送入 `NativeMutationExecutor`；它实际执行 Worker、Supervisor、Mutation Plan/ACK、Engine、签名 Receipt adoption 与清理，并检查目标文件内容与 SHA-256。每工具 20 次 warmup + 200 次测量，另含冷首次 Read；共 1,321 个执行。WSL2/ext4 P95 Read/Glob/Grep/Bash/Write/Edit 为 124.5/124.5/128.6/122.4/144.6/142.5ms，全部低于单工具 350ms 门槛。执行、资源组、关闭与 Receipt 清理计数均为 1,321；Worker 1 秒后回收，Engine 跨执行资源组复用为 0；冷首次 Read 3,178ms。

MutationExecutor 的 hard quota、headroom 与 control-plane capacity 依赖在本地使用成功 fixture；并发 Gateway HTTP、模型 Provider、2/4 并发、真实配额/容量门、参考主机及 72 小时均未覆盖。此结果补齐直接工具链的 Write/Edit 样本，但不是完整 Profile 的性能或生产验收。报告：`/home/qingxuanjun/soak-wsl2-full-toolchain-six-tools-200-2026-12-16.json`；执行该基准后 `pnpm check` 与脚本 `node --check` 均通过。

### 2026-12-16 持续活跃 Usage 告警集合扫描

在 `apps/gateway/src/modules/ops/alerts.ts` 中，将 unknown-usage 告警的活跃匹配和更新改为 SQLite 集合查询/更新；新告警仅为缺失 dedup key 的记录逐条插入并写 `ops.alert_opened` 事件，已解决记录重开时继续写 `ops.alert_reopened`。每 30 秒延期扫描不再读取或逐条遍历 usage 告警，也不会把未扫描的 usage 告警解析为已解决。全量扫描仍会逐条记录真正过期告警的 resolved 事件。

增加正向回归覆盖，验证全量扫描会重开既有 resolved 告警、增加 occurrence、只写一条重开事件，并为新未知 usage 创建告警；原有延期扫描、告警生命周期覆盖仍通过。`pnpm --dir apps/gateway exec vitest run tests/ops-alerts.test.ts` 为 5/5，`pnpm --dir apps/gateway check` 通过。当前还没有对本改动运行含 9,000 条 Alerts 的 WSL 负载复测，因此不声称其改善 Writer/HTTP 尾延迟；需要下一步在规模数据上做 10 分钟性能复验，再决定是否保留/调整该优化。

### 2026-12-16 unknown-usage 告警扫描长尾修复与规模复验

首次加权 9,000 条活跃 unknown-usage Alerts 的 10 分钟 HTTP/Native 测量完成 10 个窗口、1,110 波 / 4,440 执行，Verifier `overLimit=[]`，但 Writer 告警命令总耗时暴露严重问题：`ops.alert.reconcile` 事务 P95/最大值 9.59/16.21 秒，队列/传输 P95 仅 73 ms。终态为 17,880 条 unknown usage、17,878 条活跃匹配 Alerts。`EXPLAIN QUERY PLAN` 定位到 stale-usage 关闭查询：对每条 alert 执行 `SCAN usage`，约为 alert 数 × usage 数的相关全扫描。

将 stale 判定改为从 `dedup_key` 提取 invocation ID，并在 `usage.invocation_id` 唯一索引上查找；查询计划现为 `SEARCH usage ... (invocation_id=?)`。告警用例验证 active usage 解析后旧告警会关闭并写出 `ops.alert_resolved`；定向告警测试 5/5、Gateway `check` 及 Gateway build/standalone deploy 通过。

同一 4 并发、Mock Provider、每 Bot 每 60 波上下文轮换、9,000 条初始告警场景复测 10.02 分钟，10 窗 / 1,128 波 / 4,512 执行；Verifier `overLimit=[]`。最差窗口 Executor P95 Read/Glob/Grep 306.6/296.7/311.6ms，HTTP P95 745.5/751.6/743.7ms，Event Loop P95 1.64ms。21 次 `ops.alert.reconcile` 事务 P95/最大值 301/394ms，Writer 墙钟 P95/最大值 301/442ms，排队/传输 P95 45.8ms；相比旧实现 P95/最大值 9.59/16.21 秒。末次扫描后的新流量使终态有 18,024 条 unknown usage、18,008 条活跃 Alerts，尚有 16 条待下次 5 分钟扫描创建。DB 增长约 209.4MB，10 分钟增长速率投影 72h DB 约 90.2GB；这只是 Mock/WSL2/ext4 诊断，`duration72h=false`，WSL AppArmor 未启用，不替代生产主机验收。报告：`/home/qingxuanjun/soak-wsl2-alert-batch-10m-indexed-2026-12-16.jsonl`。

随后启动新的 72 小时本地候选，start 为 `2026-12-16T01:05:50Z`，4 并发、60 波上下文轮换、Mock Provider、9,000 条初始 unknown-usage Alerts、最低 5 GiB 余量。复核负载后发现该 runner 只走 Read/Glob/Grep，不能代表 `Verified Native None` 所需的 Write/Edit/Bash；运行约 24 分钟、2,212 波 / 8,848 次检查时主动 SIGINT 中止，JSONL 以 `failed` / `AbortError` 结束。中止前窗口 HTTP P95 已超过 850ms，故该候选不能通过性能门，也不计 72 小时长稳证据；WSL AppArmor=`N`，须在生产目标机另验。

### 2026-12-16 Mutation 与 Receipt 恢复聚焦验证

在 WSL Linux 下执行 Gateway mutation journal、ACK 持久化顺序、Receipt spool/quarantine 与 Supervisor Mutation Receipt binding 四个聚焦套件：37/37 通过，包括 Mutation Plan INSERT 前/后/COMMIT 三个 SQLite SIGKILL 边界、计划已提交但 Engine 无 Applied Receipt 时进入 Manual Review，以及 Receipt temp/quarantine 的多阶段 SIGKILL 恢复。Windows 原生运行这组 POSIX 语义用例不适用：SIGKILL 会以普通进程退出呈现，且 Windows ACL 不满足 spool 对 Unix mode 的检查；Linux 复跑通过。随后启用已有 Rustup 工具链，Native Engine 的六阶段文件替换 SIGKILL 子进程矩阵通过；它验证替换前旧文件保留、替换后新文件在场、未发出 Applied、以及临时文件只在预期阶段残留。该矩阵仍是进程崩溃测试，不覆盖生产磁盘/宿主掉电恢复。

同一 WSL Linux 环境下，Gateway backup manifest、backup retention、restore installer 与 restore state 聚焦套件 43/43 通过；这只验证应用层清单/安装/状态用例，不代替生产目标磁盘上的备份保留、异机恢复演练或 systemd 关闭/重启验收。

Native workspace `cargo test --locked --workspace` 全部通过：Bash 109 项、Engine 协议/执行 26 项、Sandbox 6 项、文档测试 2 项，共 143 项；随后 `cargo build --locked --workspace --release` 成功。Cargo.lock 已存在并被 `--locked` 实际使用。结果仍不证明 Rust release binary 已安装到目标主机，也不覆盖启用 AppArmor 的部署配置或现场 Sandbox/配额验收。

将本次 release 输出复制到隔离的临时目录后，`validate-artifacts.mjs` 确认 Node binding 与 Engine 均为 linux-x64 ELF；Engine JSONL 启动/大小限制/单次授权失败关闭 smoke 和 N-API binding profile/digest/fail-closed smoke 均通过。该验证针对刚构建的候选二进制，不会替代目标机干净安装、重启与真实 AppArmor/Sandbox 运行验收。

随后运行正式 `native/build.sh` 重新生成项目候选二进制，再执行 `QORKBOT_NATIVE_INTEGRATION=1 pnpm --dir apps/gateway test`：54/54 文件、670/670 项通过，包含 Worker/Supervisor/Engine 原生链路、授权 Write/Bash、真实 Receipt adoption、同时 SIGKILL 后恢复、Manual Review、备份/恢复和关闭流程。运行时 458.65 秒。WSL 集成覆盖不等于目标 Ubuntu 主机/AppArmor/真实 Provider 及完整 Profile 72 小时验收。

### 2026-12-16 受限 systemd + 真实项目配额 + 真实 Write/Receipt 端到端冒烟

使用 `scripts/deploy-smoke.sh`（root 执行）在 WSL 上完成一次可复现的生产形态冒烟：

- 以独立用户 `qingxuanjun` 通过 `systemd-run` 启动 standalone release，启用 `ProtectHome=tmpfs` + `BindReadOnlyPaths=/run/user`、`ProtectSystem=strict`、`NoNewPrivileges`、空 `CapabilityBoundingSet`、`RestrictNamespaces`、`PrivateTmp`/`PrivateDevices`、`ProtectProc=invisible` 等生产单元限制，仅 `ReadWritePaths` 指向临时数据目录。
- 临时 ext4 loop 镜像启用 `project,quota,prjquota`，用 `deploy/linux/provision-workspace-quota.sh` 为 `deploy-smoke-bot` 写入 project 12345、1 GiB 硬限制、10,000 inode 限制。
- Gateway 启动日志确认 `gateway.capability.probe.completed verified:true, capability:sandboxed_mutation, workspaceQuotas:{verified:true,checkedBotCount:1}`；随后通过 HTTP 准入（`202 queued`）。
- Fixture Provider 返回真实 `write` tool_call；Run 结束为 `completed`，`model_call_count=2`、`tool_call_count=1`，`tool_calls` 中 `write` 状态 `succeeded`。
- 数据库证据：`execution_instances.outcome=succeeded`、`effect_status=confirmed`，`execution_receipts.adopted_at` 与 `spool_deleted_at` 均非空；`workspace/target.txt` 内容由 `before` 变为 `after`。

关键输出：

```
{"run":{"status":"completed","model_call_count":2,"tool_call_count":1},
 "receipt":{"toolStatus":"succeeded","outcome":"succeeded","effectStatus":"confirmed",
            "adopted":1797415990809,"spoolDeleted":1797415990826}, ...}
target.txt=after
Restricted standalone Gateway verified real project quota, Write and Receipt adoption.
```

该冒烟覆盖受限 systemd 生命周期、真实 project quota 准入、sandboxed_mutation 能力探针、HTTP 准入、真实 Write 执行、Receipt adoption 与 spool 清理以及文件内容校验；仍不覆盖目标生产主机的 AppArmor enforced、真实 Provider/模型、异机恢复、4C/8G 参考硬件或 72 小时长稳。

### 2026-12-16 目标主机 preflight 在 WSL 的实际缺口

新增只读 `deploy/linux/host-preflight.sh`（参数：Data Directory、可选 workspace、服务用户），检查 Ubuntu 版本、systemd、AppArmor、bubblewrap/quota 工具、cgroup v2、服务账户 linger 与 user manager bus、本地可 flock 的数据文件系统，以及 workspace 的 ext4 `project/quota/prjquota` 前置条件。以 root 在 WSL 执行：

```bash
deploy/linux/host-preflight.sh /home/qingxuanjun /home/qingxuanjun qingxuanjun
```

结果：Ubuntu 26.04、systemd 259、bubblewrap、quota 工具、cgroup v2（含 cpu）、user manager bus、ext4 与 flock 均 `PASS`；`AppArmor is not enabled (kernel parameter: N)`、`linger is not enabled for qingxuanjun`、workspace 未以 `prjquota` 挂载、ext4 缺少 `project`/`quota` 特性且 project quota inode 未初始化，共 5 项 `FAIL`，退出码 1。该结果正是 WSL 不能代替目标主机验收的证据；目标机必须在全部必需项 `PASS` 后再继续。

正向对照：在 WSL 的 512 MiB ext4 loop 镜像上启用 `project,quota` 并以 `prjquota` 挂载，创建空 data/workspace，临时启用 `qingxuanjun` 的 linger 后复跑 preflight。结果为 AppArmor 之外全部 `PASS`（含 linger、user manager bus、`prjquota`、`project`/`quota` 特性、project quota inode、flock），另有 512 MiB 空间不足的 `WARN`；唯一 `FAIL` 仍为 `AppArmor is not enabled (kernel parameter: N)`。这排除了其他检查项因环境配置缺失而假失败，同时确认 WSL 内核无法满足 enforced AppArmor。
