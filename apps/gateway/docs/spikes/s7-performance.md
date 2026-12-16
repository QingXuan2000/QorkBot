# S7 WSL Performance Baseline

Date: 2026-12-11 (Asia/Shanghai)  
Workspace: `/mnt/c/Users/QingXuanJun/Documents/Projects/JSProjects/QorkBot`  
Host: Ubuntu 26.04.1 on WSL2, Linux 6.18.58.1-microsoft-standard-WSL2, Node.js 26.13.0, x86_64.

## Reproduction and method

```sh
cd /mnt/c/Users/QingXuanJun/Documents/Projects/JSProjects/QorkBot
bash apps/gateway/native/spikes/s7-performance/run.sh
```

The fixture runs under WSL Linux ext4 in the user's Linux home filesystem. It creates 1,000 synthetic files totaling exactly 16 MiB (976 files at 16 KiB, 24 at 32 KiB). The Read sample reads four files totaling 64 KiB. Each operation has 20 warmups and 200 measured samples. Read, Glob, Grep, 4 KiB atomic Write/Edit, SQLite, and Engine process startup all use fixture data only.

SQLite measurements use the production driver's Node.js `node:sqlite` (`DatabaseSync`), WAL, `synchronous=FULL`, and a synthetic critical transaction pair: `BEGIN IMMEDIATE`, update one state row, insert one event row, commit. Separate worker threads open independent connections for concurrency 1, 2, and 4. Each case verifies exactly 200 committed updates and events. This intentionally stresses SQLite writer contention; Gateway production retains one logical writer.

Engine cold startup measures the current release process emitting `engine.ready` and exiting on EOF. That binary has no dispatcher, so this is not tool latency.

## Results

| Metric | P50 | P95 | P99 | Max |
| --- | ---: | ---: | ---: | ---: |
| Warm Read, 64 KiB | 0.198 ms | 0.298 ms | 0.630 ms | 0.843 ms |
| Warm Glob, 1,000 files | 0.586 ms | 0.742 ms | 0.845 ms | 0.879 ms |
| Warm Grep, 16 MiB | 4.870 ms | 9.783 ms | 12.888 ms | 16.408 ms |
| Atomic Write, 4 KiB | 7.994 ms | 8.094 ms | 9.925 ms | 12.082 ms |
| Atomic Edit, 4 KiB | 7.993 ms | 8.109 ms | 10.074 ms | 12.055 ms |
| SQLite critical pair, concurrency 1 | 3.995 ms | 4.096 ms | 4.726 ms | 5.963 ms |
| SQLite critical pair, concurrency 2 | 3.991 ms | 4.084 ms | 4.239 ms | 433.835 ms |
| SQLite critical pair, concurrency 4 | 3.990 ms | 4.086 ms | 333.822 ms | 734.013 ms |
| Engine ready/EOF process startup | 2.936 ms | 3.650 ms | 4.041 ms | 4.076 ms |

The concurrency-2 case had one sample over 20 ms; concurrency 4 had four. Their largest transaction waits were 434 ms and 734 ms. P95 alone hides those lock-tail outliers. The single-writer baseline stayed below the 20 ms critical-transaction target in this fixture.

All 200 raw samples per metric, fixture parameters, and host data are preserved in [the machine-readable result](../../native/spikes/s7-performance/results-wsl-2026-12-11.json).

## Interpretation and limits

The current plan's warm Read/Glob/Grep P95 threshold is 300 ms and critical-transaction P95 threshold is 20 ms; these primitive fixture measurements are below those values. They are not measurements of the production tool path and cannot establish those targets for Worker dispatch, Sandbox preparation, Engine execution, Receipt persistence, resource cleanup, or result commit.

This WSL host exposed 12 CPUs and about 7.72 GiB RAM. Its local-SSD equivalence is unverified. It therefore does not match the plan's 4-core/8-GiB/local-SSD reference environment.

## Production tool-chain measurement

The production-chain follow-up uses [`run-full-toolchain.sh`](../../native/spikes/s7-performance/run-full-toolchain.sh) and [`full-toolchain.mjs`](../../native/spikes/s7-performance/full-toolchain.mjs). It dispatches each real NativeReadExecutor operation through WorkerPool, Worker IPC, the Worker-owned Supervisor, Bubblewrap, the Engine, signed Receipt verification/import/adoption, Spool cleanup, and Worker release. Provider/network latency and admission queue wait are excluded. The fixture again has 1,000 files totaling exactly 16 MiB under Linux ext4, with a 64 KiB Read and 100 expected Glob matches. Grep is measured against 400 searchable files so the Engine's 8 MiB scan cap is respected; the fixture marker is `fixture-0399.txt`. Each operation has 20 warmups and 200 measured samples. The cold Worker first-execution measurement is reported separately.

| Full tool chain | P50 | P95 | P99 | Max |
| --- | ---: | ---: | ---: | ---: |
| Read, 64 KiB | 220.042 ms | 244.003 ms | 250.173 ms | 258.036 ms |
| Glob, 100 matches / 1,000 files | 230.158 ms | 254.257 ms | 270.106 ms | 326.170 ms |
| Grep, 400 searchable files / 8 MiB cap | 234.028 ms | 254.136 ms | 266.029 ms | 272.195 ms |
| Cold Worker first execution | — | — | — | 3,925.128 ms |

All three warm-operation P95s meet the plan's 300 ms target on this WSL host. Across 661 executions (including warmups), all 661 resource groups closed successfully, all 661 Receipts were adopted and their Spools cleaned, no idle Worker remained after its timeout, and no Engine was reused across executions. This verifies the measured execution/receipt lifecycle for this fixture; it does not establish other failure paths or production-host performance.

Phase tracing found `execution.prepare` was starting nine sequential `systemctl show` processes to verify the same unit boundary. `SandboxedEngineSession` now fetches those properties in one `systemctl show` call and still checks all nine security properties. The initial end-to-end 200-sample run was around 330–340 ms P95 for each operation; the final run after batching measured 244/254/254 ms P95 for Read/Glob/Grep. The optimization reduced process-spawn overhead without dropping boundary checks.

The full raw samples, phase distributions, fixture and lifecycle counts are preserved in [the machine-readable full-toolchain result](../../native/spikes/s7-performance/results-wsl-full-toolchain-2026-12-11.json). The host is Ubuntu 26.04.1 on WSL2, Linux 6.18.58.1, with 12 visible CPUs and about 7.72 GiB RAM. The fixture home is ext4; equivalence to the plan's local-SSD reference environment is unverified. These results therefore advance the S7 evidence but are not reference-host or release acceptance.

Still not measured: Provider network/model latency, production Write/Edit or Bash, 2/4-way concurrent Native Worker/Engine execution, or 72-hour soak. Cold Worker first execution is measured, but a release-target cold-start threshold has not been established. S7 remains partial and provides no native capability release.

## Idle Gateway measurement

The isolated idle process measurement is reproducible with [`run-idle-gateway.sh`](../../native/spikes/s7-performance/run-idle-gateway.sh). It starts the real Gateway with an isolated temporary ext4 Data Directory, mock Provider and mock tools, waits 10 seconds for warmup, then measures for 120 seconds with no HTTP requests. RSS is sampled once per second; process CPU is measured over the interval as a percentage of one core; Node's `monitorEventLoopDelay` uses 10 ms resolution. The measurement harness runs in the Gateway process, so its lightweight timer and histogram overhead is included.

| Metric | Measured | Target | Result |
| --- | ---: | ---: | --- |
| Idle Gateway RSS, maximum of 120 samples | 109.98 MiB | ≤ 150 MiB | Pass |
| Idle Gateway CPU | 0.403% of one core | < 1% | Pass |
| Event-loop delay P95 | 10.142 ms | < 20 ms | Pass |

The process RSS median was 109.60 MiB (P95 109.98 MiB). The sample ran on the same Ubuntu 26.04.1 WSL2 host, 12 visible CPUs, 7.72 GiB RAM and ext4 home filesystem described above. These results establish the idle metrics only for this host and mock/no-request state; they do not measure loaded Gateway resource use, a 4-core/8-GiB reference host or long-term drift. Raw measurements are preserved in [the idle result](../../native/spikes/s7-performance/results-wsl-idle-2026-12-11.json).

## Concurrent Gateway Admission and queue wait

The Admission benchmark uses [`run-concurrent-admission.sh`](../../native/spikes/s7-performance/run-concurrent-admission.sh). An external parent process sends real HTTP requests to a separately spawned Gateway child. Each concurrent lane uses its own Bot and Client Principal, avoiding a same-Bot expected-history revision race. The deterministic in-process mock adapter performs one short text completion, yielding between response chunks with `setImmediate` to model asynchronous stream delivery; no Provider network latency or billing is involved. At each concurrency, the harness runs 20 warmup waves and measures 200 waves (1, 2 or 4 simultaneous Admissions). Each wave waits for all its Runs to complete before the next wave, so this is a repeated bounded concurrency test, not a sustained backlog test. Queue wait is measured inside Gateway with the monotonic duration from `admitMessage` transaction return to `claimNext` transaction return. Gateway CPU/Event Loop Delay are collected in the child process; its RSS is read externally from `/proc`.

| Concurrent Admissions | Per-request Admission P95 | Batch Admission P95 | Admission→Claim Queue Wait P95 | Gateway Event Loop Delay P95 | Gateway max RSS | CPU of one core |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 13.225 ms | 13.341 ms | 9.957 ms | 36.012 ms | 164.06 MiB | 29.17% |
| 2 | 46.354 ms | 49.345 ms | 16.010 ms | 40.042 ms | 227.16 MiB | 29.77% |
| 4 | 96.193 ms | 108.980 ms | 42.053 ms | 68.092 ms | 266.32 MiB | 30.78% |

The Admission path previously called `AgentLoop.enqueueBot()` inline. Because the async method began its queue drain before returning, each HTTP handler synchronously performed Claim and model request preparation before it could finish the 202 response. `enqueueBot()` now schedules that drain with `setImmediate`, allowing the Admission response to be written before the drain starts while preserving per-Bot drain coalescing and await semantics for callers that wait for completion. With the same 20 warmups and 200 measured waves, per-request Admission P95 improved from 38.985/68.795/145.157 ms to 13.225/46.354/96.193 ms at concurrency 1/2/4 (about 66%/33%/34%). Queue wait P95 rose from 8.088/9.951/8.117 ms to 9.957/16.010/42.053 ms as Claim is deferred behind the current I/O turn.

Post-change synchronous phase tracing shows `ContextBuilder.build()` P95 of 0.500/0.553/0.503 ms for concurrency 1/2/4. Combined SQLite transaction time P95 is 7.990/8.004/8.004 ms (maximum 19.93/32.05/39.38 ms), while the synchronous part of `ModelInvocationService.invoke()` is 24.141/26.002/21.861 ms P95. These spans overlap and are diagnostic rather than additive. Event Loop Delay P95 is still 36.012/40.042/68.092 ms, above the 20 ms plan target, so the scheduling change improves client Admission latency but does not close the loaded event-loop gap. The next investigation needs to separate synchronous model-route/request preparation from database commit and host scheduling costs.

Gateway Event Loop Delay P95 exceeds the 20 ms plan target at every measured concurrency. Admission latency and process RSS also rise with concurrency; the RSS limit is an idle-state target, so loaded values are trend data, not a direct threshold comparison. Queue wait remains a separate metric and reaches 42.053 ms P95 at concurrency 4 after the deferred dispatch change. This remains a material performance gap requiring investigation before release acceptance. The host remains WSL2 rather than the 4-core/8-GiB reference host. This benchmark does not include Native Worker/Engine work, Provider latency, or same-Bot queue backlog. Full per-wave and synchronous-phase samples are in [the machine-readable result](../../native/spikes/s7-performance/results-wsl-concurrent-admission-2026-12-11.json).

## Loaded Event Loop yield-point follow-up

The preceding trace showed route resolution, durable Invocation preparation, continuation lookup, and dispatch-state commit running in one synchronous segment before the first provider-stream await. `ModelInvocationService.invoke()` now yields with `setImmediate` after route resolution and again before dispatch commit. Each yield checks the Run's AbortSignal. If cancellation arrives after the prepared Invocation is persisted, the existing pre-dispatch failure path settles it as not dispatched; the Provider is never called. SQLite remains WAL + `synchronous=FULL`.

Using the same 20 warmup / 200 measured waves per concurrency and the same WSL mock Gateway harness, Event Loop Delay P95 changed from 36.012/40.042/68.092 ms to 21.103/27.296/44.597 ms at concurrency 1/2/4 (reductions of about 41%/32%/35%). Synchronous `ModelInvocationService.invoke()` P95 fell from 24.141/26.002/21.861 ms to 1.169/1.855/2.796 ms because the sync phases are now separated by event-loop turns. Admission P95 is 18.936/27.893/70.799 ms and queue-wait P95 is 9.913/18.022/34.030 ms. Compared with the deferred-drain run, Admission is slower at concurrency 1 but faster at 2 and 4; queue wait is similar at 1, somewhat higher at 2, and lower at 4. Loaded Event Loop Delay still misses the strict <20 ms target, including by 1.103 ms at concurrency 1, so this is a measured improvement rather than S7 acceptance.

The new run used 20 warmup and 200 measured waves at each concurrency. Peak observed RSS was 168.57/235.05/293.69 MiB and CPU was 30.37%/30.92%/31.63% of one core. As before, RSS under load is trend data and not comparable to the idle limit. Full per-wave and phase samples are in [the yield-point result](../../native/spikes/s7-performance/results-wsl-concurrent-admission-yield-2026-12-11.json). Host limitations and unmeasured Provider, Native concurrency, same-Bot backlog, Write/Edit/Bash, reference-host and 72-hour soak cases remain unchanged.

## Repeat measurement after current Gateway changes

A fresh 20-warmup/200-wave run on 2026-12-11 used Ubuntu 26.04.1 under WSL2, Node v26.13.0, 12 visible CPUs, 7.72 GiB RAM and an ext4 home filesystem. It repeated the mock-provider HTTP workload at concurrency 1/2/4. Event Loop Delay P95 measured 24.527/34.079/52.527 ms; synchronous SQLite transaction P95 measured 9.930/11.243/10.111 ms, with maxima of 27.596/48.037/100.909 ms. All three Event Loop Delay values miss the plan's <20 ms target. The fresh sample is slower than the prior WSL run; the benchmark does not isolate host scheduling from SQLite sync latency, so it does not establish a code regression. The reference 4-core/8-GiB local-SSD host and 72-hour soak remain unmeasured. Raw per-wave and phase samples are in [the repeat result](../../native/spikes/s7-performance/results-wsl-concurrent-admission-followup-2026-12-11.json).
## 1 ms Event Loop histogram follow-up

To check whether the prior 10 ms histogram resolution inflated short-run delay, the same isolated Gateway benchmark was repeated with `monitorEventLoopDelay` at 1 ms resolution (20 warmup and 200 measured waves at concurrency 1/2/4). Event Loop Delay P95 was 16.687/26.345/46.531 ms; P99 was 26.444/38.142/57.115 ms. This confirms the 10 ms resolution affected the concurrency-1 result (20.398 ms at 10 ms sampling), but concurrency 2 and 4 still miss the <20 ms target.

At concurrency 1/2/4, synchronous SQLite transaction P95 was 8.032/8.612/9.445 ms; maxima were 21.979/27.503/84.694 ms. Admission P95 was 8.767/8.849/9.436 ms. The high-load gap therefore remains consistent with synchronous persistence and/or host scheduling; this benchmark does not separate those causes. Current result: ../../native/spikes/s7-performance/results-wsl-concurrent-admission-1ms.json. It is still WSL2, not the reference 4-core/8-GiB local-SSD host.

## Repeat after removing redundant Admission cleanup

After removing a duplicate expired-idempotency DELETE from BotRuntime.admitMessage, the same 1 ms-resolution benchmark (20 warmup and 200 measured waves at concurrency 1/2/4) produced Event Loop Delay P95 of 16.941/27.738/47.350 ms. Per-request Admission P95 was 6.742/9.252/9.205 ms; SQLite transaction P95 was 8.690/9.523/9.696 ms, with maximum transaction stalls of 110.491/29.883/85.658 ms. The duplicate statement removal reduces unnecessary transaction work, but this single run does not show improvement at concurrency 2/4 and the Event Loop target still fails there.

Raw samples are in [the post-cleanup result](../../native/spikes/s7-performance/results-wsl-concurrent-admission-after-admission-cleanup.json). Root pnpm check/build and runtime.test.ts (6 tests) passed. This remains a WSL sample, not a reference-host acceptance.

## Serialized HTTP Admission writes

HTTP Admission and stateful Chat Completions now pass through a bounded, process-local write queue. It commits one queued Admission on a setImmediate turn, caps active plus pending entries at 64, and returns HTTP 503 admission_busy before persistence when full. This preserves the existing transactional Runtime Admission and idempotency behavior while spreading concurrent HTTP Admission commits across event-loop turns.

With 1 ms event-loop sampling and 20 warmup / 200 measured waves at concurrency 1/2/4, Event Loop Delay P95 measured 15.466/24.936/38.306 ms. Compared with the unqueued run immediately before it (16.941/27.738/47.350 ms), the queued path reduced concurrency-2/4 delay by about 2.8/9.0 ms but still misses the <20 ms target at 2/4. Per-request Admission P95 was 22.154/37.733/82.722 ms versus 9.369/35.057/83.708 ms without the queue; the single-request path has a measurable scheduling cost while concurrency-4 Admission latency is similar. A hybrid inline-first experiment was removed because it had worse concurrency-2/4 Admission latency without a material event-loop improvement.

Raw samples are in [the serialized-write result](../../native/spikes/s7-performance/results-wsl-concurrent-admission-serialized-write-queue.json). The API saturation response is documented in docs/api/client-api.md. API tests passed (2 passed, 1 host-integration skip), and the root check/build passed. This result is still WSL2-only and does not close S7.

## Dedicated SQLite writer-thread feasibility spike

Run the isolated feasibility comparison with:

```sh
bash apps/gateway/native/spikes/s7-performance/run-async-sqlite-writer.sh
```

The fixture runs the production Node `node:sqlite` driver with WAL, `synchronous=FULL`, and one logical writer. Each committed request performs `BEGIN IMMEDIATE`, updates one state row, inserts one event, and commits. The main-thread case runs the synchronous transaction directly. The worker case opens the database in a dedicated Worker Thread and returns a result only after commit; the Gateway main thread awaits IPC without blocking. Both cases process 20 warmup and 200 measured waves at concurrency 1/2/4, yielding to the event loop after every wave. Each case verifies all expected event rows committed.

| Concurrency | Main-thread ELD P95 | Worker-thread ELD P95 | Worker request P95 | Worker writer-queue P95 | Worker transaction P95 |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 5.956 ms | 1.905 ms | 5.795 ms | 0.091 ms | 5.680 ms |
| 2 | 10.093 ms | 1.892 ms | 11.708 ms | 5.933 ms | 5.924 ms |
| 4 | 20.103 ms | 1.888 ms | 17.798 ms | 13.800 ms | 5.863 ms |

This verifies the core mechanism can move FULL-sync commit blocking off the Gateway event loop while preserving serialized writes. The c4 request P95 remains below 20 ms in this focused fixture, but queue P95 is 13.8 ms and consumes most of that budget. This is not a production Gateway integration: the small two-table schema omits Gateway invariants, request parsing, Runtime transitions, durable event wakeups, cancellation, crash/uncertain-commit reconciliation, worker backpressure and shutdown. It therefore motivates a production Store design spike but does not establish S7 acceptance or justify changing the production Store yet. Raw samples are in [the machine-readable worker result](../../native/spikes/s7-performance/results-wsl-async-sqlite-writer.json).

## SQLite synchronous-driver comparison

The existing `pnpm --filter @qorkbot/gateway exec node scripts/sqlite-driver-comparison.mjs` fixture was rerun on Node 26.13.0 / WSL ext4 with the external `better-sqlite3` candidate. Both drivers passed the 26-table migration, FULL/WAL, concurrent online backup with all 20,100 rows verified, reopen durability, and bounded 100 ms busy-wait checks. Median 20,000-row transaction time was 14.647 ms for `node:sqlite` and 21.576 ms for `better-sqlite3`; median 30,000 synchronous writes blocked the event loop for 22.366 ms and 30.566 ms respectively. The comparison does not offer a nonblocking alternative: both interfaces used here are synchronous. It supports retaining `node:sqlite` for the current synchronous implementation and evaluating a dedicated single-writer thread as a separate async Store boundary. The result is a WSL sample, not the 4-core/8-GiB local-SSD reference environment.
## Gateway Runtime writer-thread feasibility

Run the more representative Runtime comparison with:

```sh
bash apps/gateway/native/spikes/s7-performance/run-runtime-writer-thread.sh
```

This fixture uses the compiled Gateway migrations, GatewayStore, ModelRoutingCatalog, and BotRuntime.admitMessage() with one independent Bot and Client Principal per concurrency lane. It preserves the production queue cap by claiming and failing each admitted Run before the next wave. The worker case initializes and owns its own GatewayStore and BotRuntime in one Worker Thread; the parent sends typed Admission and settle messages, and the admission response is sent only after the actual SQLite commit. Every case verifies all expected Runs are persisted in the failed terminal state. The measurement excludes HTTP parsing/authentication, the AgentLoop model work, Provider I/O and SSE.

| Concurrency | Main-thread ELD P95 | Worker-thread ELD P95 | Worker Admission P95 | Worker writer queue P95 | Worker Runtime transaction P95 |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 21.365 ms | 1.143 ms | 9.947 ms | 1 ms | 9.708 ms |
| 2 | 42.009 ms | 1.104 ms | 12.036 ms | 6 ms | 6.013 ms |
| 4 | 75.956 ms | 1.410 ms | 23.831 ms | 18 ms | 6.039 ms |

This real-schema path confirms that moving Runtime/store work behind an asynchronous single-writer actor can remove the measured SQLite/Runtime blocking from the Gateway main thread. At concurrency four, the writer queue already consumes 18 ms P95 and Admission reaches 23.8 ms, so the complete path still needs queueing/HTTP measurement and tuning. The prototype is not a production Store integration: it moves only BotRuntime and fixture setup, leaving Model, Execution, Recovery, Admin and operational writes outside the actor. Production adoption must bring every writer under one authority, preserve cross-module transaction boundaries and event wakeups, and define idempotent command replay plus uncertain-commit recovery before callers may retry. Full test samples and host metadata are in [the machine-readable Runtime result](../../native/spikes/s7-performance/results-wsl-runtime-writer-thread.json).

## SQLite API boundary finding

On Node 26, the built-in node:sqlite Database and Statement APIs are still synchronous; DatabaseSync is now only the deprecated alias for Database. The node-sqlite3 candidate advertises a nonblocking API but its TryGhost repository was archived on 2026-07-01 and marked deprecated, so it is not a suitable new production dependency. [Node SQLite documentation](https://nodejs.org/api/sqlite.html) · [node-sqlite3 repository status](https://github.com/TryGhost/node-sqlite3). The current evidence therefore favors keeping the production driver and moving the single authoritative Runtime/Store service boundary off the HTTP event loop, rather than switching to another synchronous binding or adopting an archived async binding.

## Async writer commit-ledger recovery spike

The isolated contract spike at async-writer-commit-recovery.mjs uses the compiled production GatewayStore and actual migrations in a temporary ext4 Data Directory. It exercises two failure windows with test-only effect and commit-ledger tables.

First, the writer inserts the effect and ledger row in one transaction, then blocks inside the transaction before COMMIT. Terminating the Worker Thread and reopening GatewayStore leaves both rows absent; a replacement applies that same operation ID once, and a duplicate returns the saved result. Second, the writer commits another effect and ledger row, then exits before sending its business result ACK. A replacement writer returns the committed result and rejects a different payload for the same operation ID.

| Check | Result |
|---|---:|
| Interrupted pre-COMMIT transaction effect / ledger rows after reopen | 0 / 0 |
| Missing-ledger operation safely applied after reopen | Pass |
| Duplicate committed operation returned from ledger | Pass |
| Post-commit/pre-ACK replay returned the saved result | Pass |
| Changed payload for same operation ID rejected | Pass |
| Final persisted domain effects / ledger rows | 2 / 2 |
| Final persisted value total | 28 |

The raw result is results-wsl-async-writer-commit-recovery.json. GatewayStore reopening re-ran its integrity, foreign-key, migration and Ownership checks. The injected failures terminate a Worker Thread at controlled points; they are not process SIGKILL or power-loss injection during SQLite COMMIT. The spike uses side tables and does not migrate production transaction families, exercise external effects, meet the S7 performance gate, or constitute release acceptance.


## Async writer process SIGKILL recovery

The separate-process reproducer at async-writer-sigkill-recovery.mjs uses the compiled GatewayStore and actual migrations in a temporary ext4 Data Directory. It sends real SIGKILL to a Node Writer process after DML but before COMMIT, then sends SIGKILL to another Writer after COMMIT but before the business ACK.

| Check | Result |
|---|---:|
| Pre-COMMIT Writer exit signal | SIGKILL |
| Effect / ledger rows after reopening the interrupted transaction | 0 / 0 |
| Same operation safely applied after reopen | Pass |
| Post-COMMIT/pre-ACK Writer exit signal | SIGKILL |
| Committed result recovered from ledger | Pass |
| Changed payload for same operation ID rejected | Pass |
| Final effects / ledger rows / value total | 2 / 2 / 28 |
| GatewayStore integrity, foreign-key, migration and Ownership checks on reopen | Pass |

Raw result: results-wsl-async-writer-sigkill-recovery.json. The process is killed at a controlled point immediately before COMMIT or after COMMIT returned. It does not simulate power loss or kill during the SQLite COMMIT syscall; production transaction families and full Gateway integration remain unimplemented.


## Concurrent Native full tool-chain measurements

The production-chain follow-up uses the script [concurrent-full-toolchain.mjs](../../native/spikes/s7-performance/concurrent-full-toolchain.mjs) with Linux ext4 workspaces, one independent Bot/Run per lane, and a WorkerPool sized to the tested concurrency. It runs Read, Glob and Grep concurrently across lanes, with 20 warmup waves and 200 measured waves. It verifies unique resource groups, successful closed executions, adopted and cleaned Receipts, and Worker retirement after the idle timeout. Queue wait, each Worker request phase, operation latency, wave latency and harness Event Loop Delay are recorded. Provider/network time and Gateway HTTP admission are excluded.

On Ubuntu 26.04.1 / WSL2, Node 26.13.0, 12 visible CPUs and 7.72 GiB RAM, concurrency 2 completed all 1,320 expected executions and lifecycle invariants. Worker acquisition P95 stayed below 0.11 ms, but full operation P95 was 352.643 ms for Read, 364.776 ms for Glob and 328.611 ms for Grep, missing the plan's <300 ms target. Worker prepare-request P95 was 126.340/130.684/114.437 ms; execution stop P95 was 69.442/69.031/64.806 ms; Receipt request P95 was 34.714/32.313/30.544 ms. Harness Event Loop Delay P95 was 12.075 ms, with a 314.835 ms maximum. The operation target remains failed; this evidence does not justify attributing the delay to Worker queueing.

Raw per-operation samples and host metadata are in [the concurrency-2 result](../../native/spikes/s7-performance/results-wsl-full-toolchain-concurrent-2.json). This is a WSL2 measurement, not the 4-core/8-GiB/local-SSD reference host.

Concurrency 4 completed all 2,640 expected executions with unique resource groups, successful closure, adopted and cleaned Receipts, and zero idle Workers after timeout. Worker acquisition P95 remained below 0.10 ms, while full operation P95 rose to 596.235 ms for Read, 567.146 ms for Glob and 564.881 ms for Grep. `execution.prepare` request P95 was 192.134–196.506 ms; launch 107.053–112.507 ms; stop 122.880–136.992 ms; Receipt request 84.348–87.509 ms. Harness Event Loop Delay P95/P99 was 16.843/43.909 ms. Thus lifecycle invariants pass, but all three operation P95s miss the <300 ms target by a wide margin at this concurrency. The per-phase concurrency increase with negligible Worker queue wait points to contention in execution/host resources and process boundary work, but the sample does not isolate a single cause.

Raw samples are in [the concurrency-4 result](../../native/spikes/s7-performance/results-wsl-full-toolchain-concurrent-4.json). Both concurrency runs use WSL2 rather than the 4-core/8-GiB/local-SSD reference host. Production Write/Edit/Bash, true Provider calls, and 72-hour soak remain outstanding.

## Production commit-ledger schema and Writer harness

Schema v27 adds storage_commit_ledger to the real Gateway database. Its operation ID is unique; each row binds the operation name to a canonical payload SHA-256, a result capped at 64 KiB, an optional complete event cursor, and commit time. The version-1 IPC request/result schemas are strict and bounded: 256 KiB requests and 64 KiB results. storage-writer-ledger.mjs is a test-only allow-listed command harness over the production ledger and the real system_state table.

On ext4, process SIGKILL after both domain and ledger DML but before COMMIT left both changes absent after reopen. Retrying applied once; a duplicate returned the persisted result. A second SIGKILL after COMMIT but before ACK recovered the saved result from the production ledger, while a changed payload for the same operation ID was rejected. Final fixture state was 28 with exactly two ledger rows, and every reopen passed GatewayStore integrity, foreign-key, migration and Ownership checks. Raw evidence: [Writer ledger SIGKILL result](../../native/spikes/s7-performance/results-wsl-storage-writer-ledger.json).

The test command handler is not a production Runtime command and the Gateway production writer has not been cut over. This confirms schema/IPC/reconciliation primitives only; transaction-family migration, in-COMMIT/power-loss failure, production backpressure, event wakeups, reference host and soak remain open.

## Runtime command-family Writer feasibility

The second migration-phase prototype uses the real ModelPricingCatalog transaction logic through a bounded Writer command. `createRevision()` still uses the synchronous Store, but now delegates to the same `createRevisionInTransaction()` method used inside the isolated Writer-owned command transaction. Pricing revision creation, its production Admin audit row, and the commit-ledger entry commit atomically.

The WSL ext4 fixture verified one pricing revision, one audit entry, one ledger entry, replay of the saved result for the same operation ID, rejection of changed input, and successful Store reopen checks. Raw evidence: [Runtime Writer Pricing result](../../native/spikes/s7-performance/results-wsl-runtime-writer-pricing.json). This exercises the actual transaction family behind the command boundary but does not redirect the production Admin route or enable a second production writer. Gateway-wide cutover, queue/backpressure semantics, event wakeups, cross-family ordering and recovery remain unimplemented.

Following the ModelPricingCatalog transaction method refactor, root `pnpm check`, `pnpm test`, and `pnpm build` passed on WSL. The full suite reported 246 Gateway tests passed, 18 skipped, and 8 SDK tests passed. Host-dependent Native integration remained skipped by the regular suite and is not included in this result.


## Runtime Admission / Claim / Settlement transaction-family Writer

BotRuntime now exposes transaction-level Admission, Claim and Settlement methods, and the original synchronous APIs call those same methods inside their existing Store transactions. The isolated runtime-writer-commands.mjs sends three bounded allow-listed commands to one process Writer. Each command runs its production transaction body and inserts the commit-ledger row and returns the event cursor in the same commit.

The WSL ext4 fixture completed Admission, Claim and failed Settlement. It verified final Run status failed, one admission sequence, three durable Run events and ledger rows, idempotent Admission and Settlement replay, rejection of changed Admission input under the same operation ID, released Bot Ownership and storage reservation, and all Store reopen checks. Raw evidence: Runtime Writer command result (../../native/spikes/s7-performance/results-wsl-runtime-writer-commands.json).

This is not a live Gateway cutover: HTTP Admission, AgentLoop Claim and Settlement still use the synchronous main-thread Store. Actor queue caps, cancellation, process ACK-loss recovery for each command, other write families, and production backpressure/event publication remain open. No dual writer was introduced. Root `pnpm check && pnpm test && pnpm build` completed successfully on WSL after this refactor. Gateway Vitest reported 246 passed and 18 skipped; SDK reported 8 passed. S7 remains unaccepted.


## Bounded Writer command scheduler

Added async-writer-queue.ts as an isolated bounded scheduler for validated storage commands. Active and queued commands both count toward item and byte caps. It serializes commits, preserves FIFO within each priority, chooses Critical commands before pending Streaming work between active commits, removes queued commands canceled before dispatch, and detaches an active caller on cancellation while allowing the command to finish. Closing rejects pending Streaming work and drains Critical commands. Four focused tests cover these semantics.

The queue is not yet connected to a live Writer process or production Store port. Streaming batch coalescing, process startup/shutdown, uncertain-commit reconciliation, and post-commit Event Bus publication remain open. After adding it, root pnpm check, pnpm test, and pnpm build all completed successfully on WSL; Gateway tests reported 250 passed / 18 skipped across 42 files, and SDK tests reported 8 passed. Host-dependent Native integration remained skipped. The scheduler does not change S7 acceptance status.


## Runtime command process ACK-loss recovery

The Runtime command-family harness now injects SIGKILL after COMMIT but before the result ACK independently for runtime.admit, runtime.claim and runtime.settle. For each case, the parent confirms the crash marker, kills the Writer process, opens a replacement Store/Writer, and retries with the same operation ID and payload. The replacement returns the committed result and event cursor from the ledger.

The final ext4 fixture contains exactly one admitted Run at sequence 1, exactly three Runtime ledger rows and three durable Run events. The Run is failed, Bot Ownership is released, storage reservation count is zero, and Store integrity/reopen checks pass. The raw result is Runtime Writer command ACK-loss recovery (../../native/spikes/s7-performance/results-wsl-runtime-writer-commands.json). This complements the generic ledger process SIGKILL tests by exercising the real BotRuntime transaction methods.

The harness also kills each Runtime process after domain and ledger DML but before COMMIT; reopened state shows no partial Admission/Claim/Settlement, and replay applies the command exactly once. Queue saturation, caller cancellation and live production Gateway writes remain untested. S7 production cutover and acceptance remain open.

## Runtime Spike using the shared production command processor

`runtime-writer-commands.mjs` now registers Admission, Claim and Settlement with `StorageWriteCommandProcessor` from `src/modules/store/storage-write-processor.ts`, so the harness exercises the production protocol, validation, ledger/replay path, event cursor and pre-COMMIT response bound. The processor serializes and validates the normalized result envelope before transaction commit; if that envelope exceeds 64 KiB, SQLite rolls the whole domain transaction back. The harness subclass injects only the deterministic process stalls before or after COMMIT.

The focused processor suite passes 5/5, and the ext4 Runtime SIGKILL harness passes all six command/window combinations. This reuse does not redirect production Gateway writes: S7 still requires routing every mutation through one Writer, bounded-queue integration and cutover/soak evidence.

## Bounded command queue composition

`StorageWriteCommandQueue` now validates the complete protocol frame and registered operation payload before admission, counts the original UTF-8 frame bytes against queue caps, schedules according to the request priority, and executes through `StorageWriteCommandProcessor`. Focused tests confirm commit-ledger idempotent replay, rejection before queue-capacity consumption, and Critical-before-Streaming scheduling with FIFO inside each class.

This composition currently runs in-process, so it is an integration boundary and testable queue contract only. It does not improve the Gateway event-loop benchmark or establish Writer process lifecycle, uncertain-commit transport recovery, production event publication or cutover.

For external-writer ACKs, the queue verifies the operation ID and event cursor, then invokes a best-effort commit notification callback. `GatewayStore.notifyExternalCommit()` wakes local event-stream subscribers; replaying the same operation ID after an uncertain ACK returns the same cursor and safely repeats that wake-up. A focused test covers the callback contract. This is not a durable event bus: subscribers must re-read persisted Events by cursor, and production transport/process recovery is still required.

The Runtime process SIGKILL harness now places `AsyncStorageWriteQueue` in the parent and runs the shared `StorageWriteCommandProcessor` in a separate Node process over IPC. Parent and child use the same strict Runtime payload schemas. The six command/window cases (Admission, Claim and Settlement killed before COMMIT or after COMMIT/before ACK) still pass; the parent sees an uncertain ACK and retries the same operation ID against a replacement process. This demonstrates queue-to-process recovery for the isolated Runtime family, not production supervision, event-loop target attainment or full Gateway cutover.

`StorageWriterProcessClient` now provides a reusable production-candidate parent transport with a versioned ready handshake, bounded queue, request-ID correlation, outcome-unknown errors for dispatched work lost with the child, critical drain, stop ACK and deadline-based SIGTERM/SIGKILL escalation. Five focused tests cover normal lifecycle, bounds/drain, process loss, startup failure and shutdown timeout. It deliberately does not restart or replay by itself; Gateway must gate Admission and reconcile the operation ledger before replacement. The client remains disconnected from Gateway startup/readiness/shutdown and therefore does not change S7 performance results.

## First Admin routes through the command boundary (2026-12-12)

Store plugin startup now owns the shared `StorageWriteCommandProcessor` and bounded `StorageWriteCommandQueue`; it creates them immediately after opening the Store. The seven Admin Model Gateway/Usage commands plus `model.provider.sync` and `model.providers.disable_missing` startup commands use that shared processor. Provider startup awaits configuration reconciliation before exposing the adapter. Tests verify command ledger entries on startup and atomic domain/audit/event persistence on routed writes after reopening the Store. This remains an in-process queue on the existing GatewayStore connection, so it does not use `StorageWriterProcessClient` or affect the performance measurements above. Root `pnpm check`, `pnpm build` and `pnpm test` passed (Gateway: 265 passed, 18 skipped; SDK: 8 passed). The reviewed transaction-call inventory is now 90 across 20 files, with 89 outside Writer core. `config.yaml` remains on default provider `deepseek`.


## Production Gateway HTTP Native Tool full-chain benchmark

concurrent-http-toolchain.mjs measures the real startGateway() HTTP path on Linux ext4: Client HTTP Admission, the production Storage Writer child process, AgentLoop, the production NativeReadExecutor.execute() method, Worker/Supervisor/Engine, Receipt adoption and cleanup, then Run settlement. A deterministic in-process Mock Provider returns one Read, Glob or Grep call followed by a final text response. The benchmark patches the NativeReadExecutor prototype in its isolated process to time the complete method; optional QORKBOT_S7_PHASE_DIAGNOSTICS=1 additionally records Writer command, Worker acquire, and Worker request timings. Default timing runs do not include those phase wrappers.

Each accepted run has a distinct Bot and workspace lane. Full samples use 20 warmup and 200 measured waves at concurrency 1, 2 and 4. Invariants verify every execution uses a unique Resource Group, reaches successful closure, adopts its Receipt, and removes its Spool file. Results are WSL2 Ubuntu 26.04.1 / Node 26.13.0 / 12 visible CPUs / 7.72 GiB / ext4. Deterministic Provider time is included in complete HTTP Run latency but excluded from the measured NativeReadExecutor.execute() interval.

| Concurrency | Read Executor P95 | Glob Executor P95 | Grep Executor P95 | Read/Glob/Grep HTTP Run P95 | Gateway ELD P95 | Lifecycle invariants |
| ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 1 | 258.0 ms | 266.8 ms | 287.6 ms | 401 / 457 / 528 ms | 1.82 ms | 660/660 closed; adopted and cleaned |
| 2 | 337.3 ms | 343.5 ms | 347.3 ms | 618 / 721 / 757 ms | 1.90 ms | 1,320/1,320 closed; adopted and cleaned |
| 4 | 562.5 ms | 582.1 ms | 602.5 ms | 1,127 / 1,327 / 1,518 ms | 2.18 ms | 2,640/2,640 closed; adopted and cleaned |

The complete NativeReadExecutor.execute() timing includes Receipt verification, import/adoption, Spool deletion and result validation. Concurrency 1 satisfies the <300 ms tool target, with Grep close to the limit. Concurrency 2 and 4 miss it. All lifecycle invariants pass. HTTP Run P95 is a separate product-level metric and includes Admission, two Mock Provider calls and settlement, so it is not substituted for the tool target.

Raw outputs:

- results-wsl-http-full-toolchain-concurrent-1-2026-12-12.json
- results-wsl-http-full-toolchain-concurrent-2-2026-12-12.json
- results-wsl-http-full-toolchain-concurrent-4-2026-12-12.json

A separate 4-concurrency diagnostic used 2 warmup and 10 measured waves only, so it is directional, not acceptance evidence. With phase wrappers enabled, Worker acquire P95 after warmup was 0.08–0.09 ms; Worker execution.prepare request P95 was about 177–201 ms; execution.stop was 65–83 ms; and individual production Writer command P95s were about 17–51 ms. Gateway Event Loop Delay P95 stayed below 2 ms. The breakdown points to Supervisor/sandbox setup and serialized Writer round trips; further work should reduce these costs without weakening per-execution isolation, evidence durability, or Receipt cleanup.

This benchmark is a real Gateway HTTP and production Writer process workload, but it uses WSL2 rather than the specified 4-core/8-GiB/local-SSD reference Linux host and does not call an upstream Provider. It does not close the reference-host, Write/Edit/Bash, real Provider, COMMIT-syscall fault, repeated unknown-commit, or 72-hour soak gates.

## Writer SIGKILL and repeated unknown-result recovery

The ext4 `async-writer-sigkill-recovery.mjs` harness passed controlled process SIGKILL at two transaction boundaries: after domain/ledger writes but before COMMIT, and after COMMIT but before ACK. Reopening the actual Gateway SQLite schema showed zero partial rows before COMMIT, safe application on retry, ledger replay after COMMIT, rejection of a changed payload under the same operation ID, and clean Store integrity/ownership checks. The recorded result is `results-wsl-async-writer-sigkill-recovery.json`.

This remains a protocol harness using isolated side tables and controlled stalls around the transaction; it does not kill the production Storage Writer inside SQLite's COMMIT syscall or prove power-loss durability. The production-candidate supervisor now also has a repeated-unknown regression: when the original write and its exact replay both lose their Writer process, it reaches fatal state, rejects new work, and leaves availability false. That test initially exposed a race where an overlapping background recovery could restart a Writer after fatal state; recovery now rechecks fatal before and after replacement startup. `tests/storage-writer-process-client.test.ts` passes 7/7. This exercises the supervisor with a deterministic process fixture, not the live Gateway's full transaction routing.


## 2026-12-13 Bounded-context HTTP follow-up

The latest context-window change caps model history at 80,000 characters and 512 recent Runs, prefers the newest complete Run groups, excludes old tool output/tool-call messages from later snapshots, and indexes recent Run selection. Staged tool messages now retain their admission sequence, and a freshly claimed Run skips a duplicate storage-reservation write. Focused Gateway checks and 21 context/runtime tests passed before this benchmark.

The 1,000-sample-per-tool concurrency-4 attempt was interrupted after about 700 Read waves because the growing benchmark database made the run impractically slow. It produced no result file and is not acceptance evidence; its isolated temporary directory was removed. A fresh 5-warmup/100-measured-wave run completed through the full Gateway HTTP, AgentLoop, NativeReadExecutor, Worker/Supervisor/Engine, Receipt adoption/cleanup, and Settlement path. On WSL2 ext4 / Node 26.13.0, it recorded 400 samples per tool at concurrency 4. Native Executor P50/P95/P99 were Read 287/327/368 ms, Glob 281/322/347 ms, and Grep 285/339/374 ms. The <300 ms P95 target therefore remains unmet. Native lifecycle P95 was 182/177/187 ms; HTTP end-to-end P95 was 679/814/999 ms. Gateway Event Loop Delay P95/P99 was 1.77/3.35 ms.

Every one of 1,260 executions closed successfully, used a unique Resource Group, and had its Receipt adopted and Spool cleaned. Writer command P95 increased across tool phases; runtime.run.claim reached 44 ms for Read, 106 ms for Glob and 220 ms for Grep, while model.invocation.prepare reached 49/94/179 ms. These command spans include queueing and storage work, so they identify the next profiling area but do not isolate SQL execution as the cause. The result is a short WSL diagnostic with a Mock Provider, not reference-host acceptance or a model-latency measurement. Raw samples and phase data are in [the bounded-context concurrency-4 result](../../native/spikes/s7-performance/results-wsl-http-v51-bounded-context-concurrent-4-100-2026-12-13.json).
