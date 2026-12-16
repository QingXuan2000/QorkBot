# S7 Async Single Writer Contract

Status: production Writer-process cutover is implemented; S7 acceptance remains incomplete.

## Why this boundary is required

GatewayStore.transaction() currently executes a synchronous callback against node:sqlite on the Gateway event loop. 54 transaction call sites currently pass SQL closures directly to the Store (53 outside Writer core). Moving only the SQLite connection to a Worker Thread cannot execute those closures: JavaScript callbacks and live SQLite statements cannot cross the thread boundary. An async wrapper around the current method would still block the caller thread.

The production change must move transaction ownership and the transaction code together. No Worker, Engine, or Sandbox receives the business database handle. Only the Gateway storage worker owns the writable connection; the Gateway main thread and any reader workers use read-only connections or bounded asynchronous queries.

## Request and acknowledgment protocol

Each write request is a versioned, bounded message:

~~~ts
type StorageWriteRequest = {
  protocolVersion: 1;
  operationId: string;       // caller-generated UUID, stable across reconciliation
  operation: string;         // allow-listed command, never arbitrary SQL
  payload: unknown;          // operation-specific validated schema
  payloadSha256: string;     // detects operationId reuse with different input
  priority: 'critical' | 'streaming';
};

type StorageWriteResult = {
  operationId: string;
  outcome: 'committed';
  result: unknown;            // bounded, operation-specific result
  eventCursor?: { dataEpoch: string; eventId: number };
};
~~~

The writer validates protocol version, message size, operation name and payload schema before opening a transaction. Command handlers, schema migrations, invariant checks, and SQL statements live with the writer-owned Store implementation. Arbitrary SQL and callbacks are not part of the IPC contract.

For every mutating command, one SQLite transaction performs the domain mutation, appends the commit-ledger row (operationId, operation name, payload hash, bounded result, commit time), and appends any durable events. The ledger row and domain mutation commit atomically. After COMMIT returns, the writer sends StorageWriteResult; only after the Gateway receives that ACK may it publish the returned event cursor to the in-process Event Bus. The Event Bus is a wakeup hint; SQLite remains authoritative.

Reusing an operation ID with the same operation and payload hash returns the stored result without reapplying the mutation. Reusing it with different input is a protocol error and closes the caller's write lane. Results and payloads have explicit byte limits; large bodies remain in their owning tables and the ledger stores only a bounded result projection.

## Uncertain commit and recovery

A caller timeout, IPC disconnect, or writer exit after dispatch is outcome_unknown; it is never interpreted as rollback and never triggers blind replay. The Gateway closes new Admission and reports storage not ready until the writer has exited and reconciliation completes.

After restart, a new writer opens the same database, runs integrity, foreign-key, schema, and Ownership checks, then looks up the original operation ID in the commit ledger:

- Matching ledger row and payload hash: return the saved committed result and event cursor. Do not execute again.
- Matching operation ID with a different hash: fail closed and raise a storage protocol alert.
- No ledger row: after proving the former writer has exited and SQLite has recovered the transaction, the operation may be resubmitted with the same ID. The command handler must still enforce its normal authorization, revision, idempotency, and state preconditions.
- Ledger unavailable, database integrity failure, or a command without ledger coverage: retain outcome_unknown, keep Admission closed, and route the owning Run or maintenance action through its existing Recovery Gate / ManualReview path.

The ledger is a commit oracle, not permission to repeat external effects. Provider dispatch, Worker launch, filesystem mutation, and other external side effects remain controlled by their existing durable intent, Receipt, and Recovery Gate protocols. A writer command must not hide an external side effect inside a SQLite transaction.

## Ordering, backpressure, and lifecycle

- One writer owns one write connection and preserves FIFO order within each priority class.
- Critical state transitions may preempt streaming work only between committed batches; an active SQLite transaction is never interrupted for priority.
- The critical queue and streaming buffer have explicit item and byte caps. Queue exhaustion rejects or backpressures before dispatch; it does not allocate unbounded promises or buffers.
- Streaming events coalesce for at most 100 ms and flush at 64 events, 64 KiB per batch, or 64 KiB pending per Run, whichever limit is reached first. Terminal transitions flush that Run's pending deltas before their terminal event. Durable publication occurs only after commit.
- Cancellation before a request is accepted may remove it. Once the writer has accepted a request, caller cancellation only detaches the caller; the writer completes or reports an uncertain outcome.
- Shutdown first closes Admission, stops producers, drains accepted critical requests, flushes or explicitly rejects streaming buffers, checkpoints within a configured deadline, and awaits a writer close ACK. A forced stop with dispatched work records the affected operation IDs for startup reconciliation.
- Migrations and Restore execute only after the normal write lane is quiesced. Restore remains isolated until post-install validation and its explicit resume transition succeed.

## Migration plan

1. Add the bounded IPC schemas, commit-ledger migration, and a writer-owned test harness. Keep production writes on the existing Store.
2. Port one isolated, non-external-effect operation family behind an async command port. Verify its transaction boundaries and event cursors are unchanged.
3. Port Runtime Admission/Claim/Settlement as a family, including Ownership checks and capacity reservations. Do not split one existing atomic transition across commands.
4. Port Model, Execution, Recovery, Admin/Ops, scheduler, retention, backup, and Restore writes by owning transaction boundary. Add an inventory check that rejects direct writable database access outside the writer package.
5. Switch startup to the writer owner only after all writes, migrations, maintenance, and shutdown paths are accounted for. Remove the main-thread writable connection; do not keep a second writer as a fallback.

Each phase keeps the main-thread Store authoritative until that phase's commands and recovery cases are complete. There is no dual-write period.

### Transaction ownership inventory gate (2026-12-12)

Added `scripts/check-storage-write-inventory.mjs` to the Gateway `check` script. Its reviewed baseline currently records 54 direct `store.transaction()` call sites across 18 source files: 53 remain outside Writer core and one is in `storage-write-processor.ts`. Families are counted as Model 14, API 17, Execution 14, Ops 7, Recovery 1 and Writer core 1; Runtime production transaction call sites are now zero. Provider startup, Admin Model writes, Client Admission, AgentLoop Claim and Tool/Approval transitions, storage reservation, terminal Settlement, cancellation intent/cleanup, scheduled and manual Job Admission, missed-occurrence skip, Bot creation/configuration/reset/lifecycle, deletion transaction bodies, Heartbeat configuration, Bot/Global Memory writes, and Interval Job administration use registered shared commands or transaction bodies. Synchronous runtime write conveniences moved to test-only helpers. A net call-count change in any source file changes the baseline and fails `pnpm check` until ownership is reviewed. Raw `DatabaseSync`/`SqliteDatabase` connections outside `sqlite-store.ts` are rejected unless opened read-only; the current backup/restore validators are read-only.

`--require-writer-only` is the final migration gate and currently fails because 53 synchronous call sites remain outside Writer core. This phase makes the migration surface auditable; it does not claim that the call sites are migrated. The inventory is a source facade audit, so direct connection changes must also continue to be checked as part of Store ownership review.

## Required acceptance before production cutover

- Duplicate operation ID with same payload returns the original result and creates one domain effect; different payload is rejected.
- Inject process termination before BEGIN, during a transaction, after COMMIT but before ACK, and after ACK but before Event Bus wakeup. Reopen, reconcile, and verify exact domain state, ledger state, event cursor, and Ownership invariants.
- Exercise busy timeout, full disk, corrupt/invalid protocol frames, queue item/byte limits, cancellation before and after acceptance, close with queued work, and writer startup failure. All uncertain cases fail closed without external side-effect replay.
- Verify subscribers can recover from a missed wakeup by querying committed events, and terminal state is never visible before its committed stream batch.
- Run the real Gateway HTTP workload at concurrency 1/2/4 with 20 warmups and at least 200 measured waves. Require Critical Transaction P95 <20 ms and Event Loop Delay P95 <20 ms, report queue wait and maximums, and verify exact admitted/settled counts.
- Run the Gateway suite and crash-injection suite on the 4-core/8-GiB/local-SSD reference host; complete the planned 72-hour soak before S7/release acceptance.

The existing Runtime Writer Thread spike is feasibility evidence only. It ports Runtime Admission/settlement into one Worker but does not yet satisfy this contract, cover all write families, inject uncertain commits, or meet the strict concurrency-4 Admission target.

## Feasibility evidence: transaction crash and ACK loss

The reproducible spike in apps/gateway/native/spikes/s7-performance/async-writer-commit-recovery.mjs uses the compiled GatewayStore and its actual migrations in an isolated ext4 data directory. It creates spike-only effect and commit-ledger tables and exercises two distinct Worker Thread failure windows.

1. The writer inserts both the domain effect and ledger row inside one GatewayStore transaction, announces a fault point, then blocks before the callback returns and before COMMIT. The parent terminates that Worker Thread. After GatewayStore reopens, both rows are absent. A replacement writer safely applies the same operation ID once; another identical request returns the committed result from the ledger.
2. A second writer commits its domain effect and ledger atomically, announces a post-commit/pre-ACK fault point, and intentionally withholds the business result. The parent terminates that Worker Thread. A replacement returns the saved result by operation ID and payload hash; reusing the ID with a different payload is rejected.

Observed final result: two domain effects, two ledger rows, and persisted value total 28. GatewayStore reopen completed its integrity, foreign-key, migration, and Ownership checks. Raw evidence: apps/gateway/native/spikes/s7-performance/results-wsl-async-writer-commit-recovery.json.

This verifies transaction rollback on Worker Thread termination before COMMIT and ledger reconciliation after COMMIT but before ACK. It does not inject process SIGKILL or power loss inside SQLite COMMIT, integrate the ledger into production command families, prove external effect recovery, or meet S7 latency/release acceptance. The production writer migration remains pending.

### Process SIGKILL follow-up

A second reproducer, apps/gateway/native/spikes/s7-performance/async-writer-sigkill-recovery.mjs, repeats both windows with separate Node Writer processes and actual SIGKILL. When killed after domain and ledger DML but before the transaction callback returns, the replacement opens GatewayStore and observes zero effect rows and zero ledger rows; retry applies exactly once. When killed after COMMIT but before the business ACK, the replacement returns the committed result; a changed payload with the same operation ID is rejected. Final state is two effects, two ledger rows, and value total 28. Raw evidence: apps/gateway/native/spikes/s7-performance/results-wsl-async-writer-sigkill-recovery.json.

This proves process-level rollback and post-commit ledger reconciliation at controlled points on WSL ext4. It does not kill the process during the synchronous SQLite COMMIT syscall, simulate power loss or device failure, or validate production command families.

## Implementation progress

S7 migration phase 1 is implemented on 2026-12-11. Gateway schema v27 adds the production storage_commit_ledger with unique operation IDs, operation names, canonical payload hashes, byte-bounded committed results, an optional all-or-nothing event cursor, and commit timestamps. The schema inventory now contains 40 tables. async-writer-protocol.ts defines strict version-1 request/result schemas, UUID operation IDs, allow-listed operation-name syntax, canonical payload hashing, 256 KiB request and 64 KiB result limits, and bounded encoders/parsers. No arbitrary SQL callback crosses IPC.

The process-level harness storage-writer-ledger.mjs uses the real migration-backed ledger and system_state as its domain row. Its only command is a test-only allow-listed increment operation. On ext4, SIGKILL after domain+ledger DML but before COMMIT left both unchanged after reopen; retry applied once; duplicate returned the committed result; SIGKILL after COMMIT but before ACK was reconciled from the production ledger; changed input for the same operation ID was rejected. All reopen integrity, foreign-key, migration, and Ownership checks passed. Raw result: apps/gateway/native/spikes/s7-performance/results-wsl-storage-writer-ledger.json.

This completes the migration/schema/harness foundation only. Production command handlers and production writes still use the existing synchronous Store; the next migration phase must move one isolated non-external-effect operation family behind an async command port without splitting its existing transaction boundary. No dual-write path has been introduced.

S7 migration phase 2 feasibility is exercised by runtime-writer-pricing.mjs. ModelPricingCatalog now exposes createRevisionInTransaction(database,input); its existing synchronous createRevision() delegates to that same method. The isolated Writer command calls the transaction-level method and writes its storage_commit_ledger record inside the same GatewayStore transaction. The existing Admin audit insert remains in that transaction as well. Real WSL ext4 results: one pricing revision, one audit row, and one commit-ledger row; same operation replay returned revision 1 without duplicating any row; changed input for the same operation ID was rejected; reopening passed Store validation. Raw evidence: apps/gateway/native/spikes/s7-performance/results-wsl-runtime-writer-pricing.json.

This was initially transaction-family reuse through an isolated fixture, not a Gateway route migration. As of 2026-12-12, the Admin Socket Pricing POST uses `StorageWriteCommandQueue` and the shared production processor; the processor still uses the existing GatewayStore connection in-process. Production remains on one existing writer until a complete single-writer cutover can account for every mutation path.

After the transaction method refactor and both initial Writer spikes, root `pnpm check`, `pnpm test`, and `pnpm build` passed on WSL. The full suite then reported 246 Gateway tests passed, 18 skipped, and 8 SDK tests passed. This historical run preceded the Admin route migration; current route assertions are recorded below.


### Runtime transaction-family prototype (2026-12-12)

BotRuntime now exposes admitMessageInTransaction, claimNextInTransaction, and settleRunInTransaction; the existing synchronous methods delegate to these same transaction bodies. runtime-writer-commands.mjs invokes them through three allow-listed commands and, within each same Store transaction, inserts one production-ledger record and captures the committed event cursor. Its ext4 fixture verified Admission → Claim → failed Settlement, 3 durable Run events, 3 ledger rows, idempotent Admission/Settlement replay, changed Admission payload rejection, released Bot Ownership and reservation, and successful Store reopen checks. Raw evidence: apps/gateway/native/spikes/s7-performance/results-wsl-runtime-writer-commands.json.

This remains an isolated harness: HTTP Admission, AgentLoop Claim and live Settlement still use the existing main-thread Store. It does not cover bounded actor queues, cancellation, per-command process ACK-loss injection, all mutation families, or production cutover. No second production writer is enabled. Stage 3 is therefore transaction-boundary feasibility evidence, not completion of the production migration.


### Bounded command scheduler implementation (2026-12-12)

Added AsyncStorageWriteQueue as an isolated production-candidate scheduler for validated commands. It counts active and queued requests/bytes against configurable hard limits, preserves FIFO within Critical and Streaming classes, selects Critical work before pending Streaming work between commits, removes queued work canceled before dispatch, and lets active work finish if its caller cancels. Closing rejects pending Streaming commands while draining accepted Critical work. Four focused tests cover priority/FIFO, item and byte caps, queued/active cancellation, and close behavior.

The queue was not initially wired to a Gateway mutation path. Admin Socket Model Gateway writes for Logical Model creation, Channel creation/revision, Channel Model creation, routing-policy updates, Pricing creation and usage reconciliation now use the shared processor and the existing in-process GatewayStore connection. Streaming coalescing, separate Writer process lifecycle, uncertain-commit reconciliation and post-commit Event Bus publication remain separate required work; these routes alone do not establish production cutover.

### Bounded queue and command processor integration (2026-12-12)

Added `StorageWriteCommandQueue` to connect protocol validation and registered payload validation to the bounded scheduler, then to the shared transactional command processor. Invalid commands are rejected before consuming queue slots; accepted frames use their protocol priority and exact UTF-8 byte length for queue accounting. The queue retains cancellation, FIFO, critical-priority and close/drain behavior from `AsyncStorageWriteQueue`.

Three focused integration tests initially passed: database commit plus ledger replay through the queued processor, invalid-command rejection before bounded admission, and priority/FIFO scheduling. The Admin Socket Model Gateway write routes are now routed through this composition. Integration tests reopen the Store and verify the corresponding domain rows, audit entries and commit-ledger records. This remains in-process: SQLite work still runs on the Gateway event loop, and no separate Writer process is connected. Those remain cutover prerequisites.

The queue now validates the Writer ACK operation ID and parses its event cursor before invoking an optional post-commit notification callback. `GatewayStore.notifyExternalCommit()` wakes local subscribers after an external connection commits; notifications are best-effort and cannot turn a committed command into a failed transaction. The caller must retry an uncertain ACK with the same operation ID so the Writer ledger replay can reproduce the cursor and wake subscribers. A fourth focused test covers this external-commit wake-up contract. The normal in-process Store continues using its own transaction notification path.

### Runtime process harness using the bounded queue (2026-12-12)

The isolated Runtime Writer harness now uses `AsyncStorageWriteQueue` in the parent and the shared `StorageWriteCommandProcessor` in a separate Node process. Parent and child share strict payload schemas; validated frames are bounded by the queue and sent over IPC. If SIGKILL occurs before or after COMMIT, the active command is rejected as ACK-uncertain, and the fixture starts a replacement process and retries the same operation ID. Admission, Claim and Settlement each pass both SIGKILL windows. Final state remains two isolated failed Runs, six ledger rows and six Run events, with Ownership and reservations released.

This verifies the queue-to-process transport shape only for the Runtime fixture. It does not provide production process supervision, startup-failure recovery, all transaction-family registrations, or Gateway routing; production continues using the existing synchronous Store.

### Writer process client lifecycle candidate (2026-12-12)

Added `StorageWriterProcessClient` as the reusable owner-side child-process transport. It performs a version-checked ready handshake, uses the bounded command queue, correlates request IDs to result/error ACKs, reports dispatched work as outcome-unknown on unexpected process exit, drains accepted Critical work before stop, and enforces startup/shutdown timeouts with SIGTERM then SIGKILL escalation. It does not automatically retry commands. The caller must close Admission, prove the prior process has exited, reopen/validate the Store, reconcile each uncertain operation ID against the commit ledger, and only then start a replacement.

Five process-client tests pass for clean startup/ACK/close, queue bounds and critical drain, unknown outcome on process death, startup exit before readiness, and forced termination after a missed stop deadline. This is a tested transport/lifecycle candidate, not production supervision: it is not wired to Gateway startup, health/readiness or shutdown, and no production command registry or complete recovery coordinator exists yet.


### Runtime command ACK-loss process recovery (2026-12-12)

Extended runtime-writer-commands.mjs with a deterministic crash point immediately after the Store transaction returns and before the writer sends its result frame. The parent waits for a marker from each child and sends SIGKILL, then opens a replacement Writer and reissues the exact operation ID and payload. Admission, Claim and Settlement each recovered the previously committed result and event cursor from storage_commit_ledger.

The resulting fixture contains exactly one Admission (sequence 1), one Claim and one failed Settlement, exactly three Runtime ledger rows and three durable Run events. Store reopen checks passed; the terminal Run is failed, Bot Ownership is clear and the storage reservation count is zero. Raw evidence: apps/gateway/native/spikes/s7-performance/results-wsl-runtime-writer-commands.json.

This now covers process SIGKILL for each Runtime command at both controlled windows: after domain and ledger DML but before COMMIT, and after COMMIT but before ACK. The pre-COMMIT cases reopen with no partial state and then retry once; the post-COMMIT cases replay the saved result and cursor. It still does not test caller cancellation, bounded actor saturation or live Gateway routing through this Writer.

### Shared production command processor (2026-12-12)

Added `storage-write-processor.ts` as the production command boundary for strict protocol parsing, allow-listed payload validation, transaction execution, idempotency ledger lookup/write, event cursor capture and result encoding. It validates and bounds the complete normalized result frame before COMMIT, so an oversized result rolls back the domain mutation. The Runtime SIGKILL harness now registers its three commands with and executes through this same processor; its fault-injecting subclass only adds deterministic before/after-COMMIT process stalls.

The focused processor tests pass (5/5), and the WSL ext4 Runtime harness still passes all six SIGKILL windows. This is code reuse and rollback-safety evidence, not live routing: the Gateway still writes through its synchronous Store and the production Writer cutover remains open.

### Model Pricing Admin command migration (2026-12-12)

Store plugin startup now creates one shared `StorageWriteCommandProcessor` and bounded `StorageWriteCommandQueue` immediately after opening the authoritative Store, before Operations and Model Adapter plugins. Model handlers register with that shared processor. Admin Model Gateway writes submit `model.pricing.create`, `model.logical_model.create`, `model.channel.create`, `model.channel.revise`, `model.channel_model.create`, `model.routing_policy.update`, and `model.usage.reconcile`; startup configuration submits `model.provider.sync` per configured provider and `model.providers.disable_missing`. Provider sync and secret-reference reconciliation are awaited before the adapter becomes ready. Transaction-level ModelPricingCatalog, ModelRoutingCatalog and BudgetReconciliationService methods keep domain changes, audit records, operation ledger and (for Usage) event cursor in one transaction. Tests reopen the Store and verify durable state and startup command records. This is still one in-process Store connection: it does not move SQLite off the event loop or connect the Writer process client.


### Runtime Admission production command route (2026-12-12)

The Client API now submits `runtime.admission.admit` through the shared bounded StorageWriteCommandQueue. The registered command validates a strict AdmissionInput schema and calls the existing BotRuntime transaction body inside the StorageWriteCommandProcessor transaction, so the Run, user message, sequence, history revision, capacity reservation, durable event and commit ledger stay atomic. Queue saturation remains an HTTP 503 admission_busy.

For an HTTP retry, the Gateway matches the valid business Idempotency-Key and request digest to its persisted idempotency row and committed command result, then reuses that operation ID. The command processor may return its original result (whose replayed field records the initial request), so the HTTP layer marks the durable retry as replayed. A regression test verifies the retry returns the same Run and does not append another user message.

This is live Gateway routing into the shared in-process command queue, not yet the independent Writer process. Claim/Settlement and the remaining transaction families still use their current production paths. The current write inventory remains 82 call sites, 81 outside Writer Core; production supervision, reconciliation, reference-host performance and soak acceptance remain open.

### Runtime cancellation intent production command route (2026-12-12)

AgentLoop now persists cancellation intent through the registered `runtime.run.cancel` command in the shared bounded StorageWriteCommandQueue. The command validates `{runId, reason}` and executes the same transaction body that previously lived behind the BotRuntime synchronous facade. AgentLoop waits for the command ACK before aborting the active controller and coalesces overlapping cancellation writes per Run; recovery paths also use this route. The BotRuntime production cancellation facade was removed, with its synchronous test convenience moved to `apps/gateway/tests/helpers/bot-runtime.ts`.

The reviewed inventory decreased from 79 to 78 transaction call sites across 20 files, with 77 outside Writer core and Runtime reduced from 25 to 24. Root `pnpm check`, `pnpm build`, and `pnpm test` all pass; Gateway reports 265 passed and 18 skipped tests across 45 files, and SDK reports 8 passed. Native-read-executor integration tests remain skipped. This is still an in-process queue over the existing SQLite connection; the independent Writer cutover, remaining transaction families, process supervision and uncertain-commit reconciliation, reference-host performance gates, and 72-hour soak remain open. `config.yaml` keeps `default_provider: deepseek`; S7 is not accepted.

### Runtime pending Tool and Approval cancellation production command route (2026-12-12)

The cancellation cleanup that marks pending Tool Calls and Approvals cancelled and advances the Run checkpoint now executes as `runtime.run.cancel_pending` through the shared bounded command queue. The transaction body is in `agent-loop-storage.ts`; the command strictly validates the Run ID and timestamp, and AgentLoop awaits a validated ACK before continuing the cancellation flow. The prior direct Store transaction was removed from AgentLoop.

The reviewed inventory now records 77 call sites across 20 files, 76 outside Writer core, and Runtime 23. The manifest was regenerated through its explicit review command. After this change, root `pnpm check` and `pnpm build` both pass; the full test suite has not been rerun for this change. The queue still uses the Gateway-owned SQLite connection, and independent Writer routing, the remaining synchronous Runtime mutations, the other write families, process supervision/reconciliation, target-host performance, and 72-hour soak remain open. `config.yaml` remains `default_provider: deepseek`; S7 is not accepted.

### AgentLoop Tool and Approval state write migration (2026-12-12)

AgentLoop no longer calls `GatewayStore.transaction()` directly. Its seven remaining synchronous transactions are now strict shared-queue commands: `runtime.tool.evaluate`, `runtime.approval.create`, `runtime.tool.authorize`, `runtime.approval.expire`, `runtime.tool.transition`, `runtime.tool.result`, and `runtime.tool.mark_unstarted`. Their transaction bodies live in `agent-loop-storage.ts`; each state transition remains atomic with its checkpoint/events where applicable. AgentLoop waits for Critical ACKs before advancing the state machine, validates flag/result envelopes, and keeps Approval deadline scheduling tied to the persisted deadline. The prior pending cancellation cleanup is in the same transaction module.

The inventory is now 70 direct Store transaction call sites in 19 files, 69 outside Writer core; Runtime is 16. Root `pnpm check` and `pnpm build` pass. The focused AgentLoop and Runtime suites pass: 24 tests passed and 4 were skipped across 2 files. This still routes through the in-process queue and Gateway-owned SQLite connection; the independent Writer process, other mutation families, process supervision/reconciliation, target-host performance and 72-hour soak remain open. `default_provider` remains `deepseek`; S7 is not accepted.

### Runtime scheduled Job command routing (2026-12-12)

Scheduled Job admission and missed-occurrence skipping now execute as `runtime.job.admit_occurrence` and `runtime.job.skip_missed_occurrence` through the shared bounded queue. The transactional BotRuntime bodies take the Writer-owned database handle and run atomically with Run/JobRun creation, capacity reservation, schedule advancement, and durable events. `IntervalScheduler` now waits for the command ACK before logging or dispatching an admitted Run. The production plugin injects the shared queue; synchronous convenience calls are retained only in the test helper.

AgentLoop storage-capacity reservation also moved to `runtime.run.reserve_storage`, removing its final BotRuntime Store-transaction facade from the AgentLoop flow; retry and initial dispatch await the validated result. At that point, the inventory recorded 67 call sites in 19 files, 66 outside Writer core; Runtime was 13. Root `pnpm check` and `pnpm build` passed, as did the scheduler and AgentLoop suites (27 passed, 4 skipped across 2 files). The remaining manual Job Admission has since moved to `runtime.job.admit_manual`. Current inventory is 66/19, 65 outside Writer core, Runtime 12. The queue is still in-process over the existing SQLite connection; independent Writer routing, supervision/reconciliation, target-host performance and the 72-hour soak remain open. `default_provider` stays `deepseek`; S7 is not accepted.

### Manual Job Admission command route (2026-12-12)

Admin Socket manual Job execution now submits `runtime.job.admit_manual` through the shared Critical command queue and validates the returned Run reference before dispatch. The BotRuntime transaction body remains the authority for revision checks, principal status, business idempotency, capacity and queue limits, the Run/JobRun/message/event records, and the audit row; those effects remain one transaction and repeat manual requests retain their existing idempotent behavior.

The reviewed inventory now records 66 call sites across 19 files, 65 outside Writer core, and Runtime 12. Root `pnpm check` and `pnpm build` pass. The Admin Socket and scheduler suites pass 18 tests across 2 files, including manual Job revision checks and idempotent dispatch. Default provider remains `deepseek`. This is still the in-process command queue over Gateway's current SQLite connection; the remaining write families, independent Writer cutover, process supervision/reconciliation, reference-host performance and 72-hour soak remain incomplete, so S7 is not accepted.

### Bot context reset and lifecycle command routing (2026-12-12)

Admin Socket context reset and Bot pause/resume now submit `runtime.bot.context.reset` and `runtime.bot.lifecycle.set` to the shared Critical command queue. Runtime still owns authorization, unresolved-recovery and Owned Run guards, queued-Run abortion, optimistic lifecycle transition, event publication data and audit insertion in the transaction body. The Admin Socket validates the bounded command result before returning success. Synchronous test conveniences moved to `tests/helpers/bot-runtime.ts`.

The reviewed inventory then recorded 64 call sites in 19 files, 63 outside Writer core, and Runtime 10. Root `pnpm check` and `pnpm build` passed; Admin Socket and Runtime suites passed 15 tests across 2 files. `config.yaml` retained `default_provider: deepseek`.

### Heartbeat and Memory write command routes (2026-12-12)

Admin Socket Heartbeat configuration writes now submit `runtime.heartbeat.update`. Bot and Global Memory create, revision, and soft-delete operations submit `runtime.memory.put` and `runtime.memory.revise`. Their strict payload schemas preserve trust/provenance validation, optimistic revision checks, immutable Memory history, audit records, and event inserts within the same transaction. The Admin Socket awaits the commit ACK before reading the updated Heartbeat or Memory state for its response. Synchronous write conveniences remain only in the test helper.

At that point the inventory recorded 61 call sites across 19 files, 60 outside Writer core, and Runtime 7. Root `pnpm check` and `pnpm build` passed; Admin Socket, Runtime, and Scheduler suites passed 24 tests across 3 files. `config.yaml` kept `default_provider: deepseek`.

### Interval Job administration command routes (2026-12-12)

Admin Socket Interval Job create, update, and lifecycle changes now submit `runtime.job.create`, `runtime.job.update`, and `runtime.job.set_status` through the shared Critical queue. The transactional BotRuntime methods retain validation, revision checks, next-run schedule calculation, audit and event writes; the Socket validates ACK results before reading and returning the updated Job. Synchronous Job update convenience remains in the test helper for focused scheduler fixtures.

At that point the inventory recorded 58 call sites across 19 files, 57 outside Writer core, and Runtime 4. Root `pnpm check` and `pnpm build` passed; Admin Socket and Scheduler suites passed 18 tests across 2 files, covering create/update/status and scheduling behavior. Default provider was `deepseek`.

### Bot create/configuration and deletion command bodies (2026-12-12)

Bot creation and configuration updates now route through `runtime.bot.create` and `runtime.bot.configure`. Their command results are validated before Admin Socket reads the resulting Bot record. Bot deletion begin/complete logic is now exposed only as transaction bodies and registered as `runtime.bot.delete.begin` and `runtime.bot.delete.complete`; the existing workspace-cleanup confirmation and unresolved-recovery/Owned Run gates remain inside those atomic bodies. Test-only synchronous conveniences were added to `tests/helpers/bot-runtime.ts` for unit fixtures.

The reviewed inventory now records 54 call sites in 18 files, 53 outside Writer core, and zero Runtime-family direct transaction calls. Root `pnpm check` and `pnpm build` pass. Admin Socket, Runtime, and Gateway suites pass 26 tests with 1 skipped across 3 files; the skipped case is the opt-in simultaneous native crash integration. `config.yaml` retains `default_provider: deepseek`. The remaining write families, independent Writer process cutover, supervision/reconciliation, reference-host performance and 72-hour soak remain open; S7 is not accepted.

### Admin credentials and audit command routing (2026-12-12)

Admin Socket startup now ensures the reserved local administrator through `admin.local_administrator.ensure`. API Key issue/revoke and Secret Reference upsert/revoke use dedicated validated commands; each mutation keeps its audit row in the same commit. Standalone backup/retention/restore-cleanup audit entries use `admin.audit.append`. Cross-table Recovery abandonment and restore-run disposition remain atomic Store transactions pending dedicated command extraction. The inventory baseline was reviewed from 54 to 40 direct transaction sites in 18 files: 39 outside Writer Core, with API reduced from 17 to 3 (Model 14, Execution 14, Ops 7, Recovery 1, Writer Core 1; Runtime 0). Root `pnpm check` passes and `config.yaml` retains `default_provider: deepseek`. The full Gateway suite passes: 265 passed, 18 skipped across 45 files; skips include opt-in native/crash integration cases. This remains the in-process queue over the existing SQLite connection; independent Writer cutover, process supervision/uncertain-commit reconciliation, reference-host performance and 72-hour soak remain open, so S7 is not accepted.

### HTTP Approval decision command routing (2026-12-12)

Client HTTP approval decisions now submit `api.approval.decide` through the shared command queue. The original transaction body moved to `approval-storage-commands.ts` and continues to validate the pending approval, current Run ownership, checkpoint/deadline, original and current permission profiles, and configured capability before atomically updating Approval, Tool Call, Run checkpoint, and events. The HTTP handler waits for the committed result before responding or resuming AgentLoop. The reviewed inventory is now 39 direct Store transaction call sites in 17 files, 38 outside Writer Core; API is 2 (Execution 14, Model 14, Ops 7, Recovery 1, Writer Core 1, Runtime 0). Root `pnpm check` passes; `tests/api.test.ts` passes 2 tests with 1 opt-in test skipped. `config.yaml` remains `default_provider: deepseek`. Admin Recovery abandonment and Restore Run disposition remain as cross-table transactions; Writer process cutover, supervision/uncertain-commit reconciliation, reference-host performance and 72-hour soak remain open, so S7 is not accepted.

### Admin Recovery and Restore disposition commands (2026-12-12)

Recovery Review abandonment and Restore Quarantine Run disposition now use `admin.recovery_review.abandon` and `admin.restore_run.abandon`. Their full ownership, execution-closure, unanchored-dispatch and manual-review checks remain inside the transaction command; all Run/Tool/Bot/Heartbeat mutations, settlement events and audit records commit together. The inventory is now 37 direct Store transactions in 16 files, 36 outside Writer Core; API has zero direct transaction sites (Execution 14, Model 14, Ops 7, Recovery 1, Writer Core 1, Runtime 0). Root `pnpm check` and Admin Socket tests pass; the Admin Socket suite reports 9/9. `config.yaml` remains on `deepseek`. Model, Execution, Ops and Recovery writes, independent Writer cutover, supervision/uncertain-commit reconciliation, reference-host performance and 72-hour soak remain unfinished; S7 is not accepted.

### Persistent Alert command routing (2026-12-12)

Alert acknowledgment and reconciliation now use `ops.alert.acknowledge` and `ops.alert.reconcile`. The periodic reconciliation command performs the manual-review, unknown invocation/usage queries and all deduplication/reopen/resolve decisions on the writer side in one transaction; the caller sends only the filesystem capacity probe result. Acknowledgment preserves its alert update, event and audit atomicity. The reviewed inventory is 35 direct Store transactions in 15 files, 34 outside Writer Core; Ops is 5 (Execution 14, Model 14, Recovery 1, Writer Core 1; API and Runtime 0). Root `pnpm check` passes; Ops Alert and Admin Socket suites pass 11/11. `config.yaml` retains `default_provider: deepseek`. Remaining model, execution, ops and recovery mutations, independent Writer cutover, supervision/uncertain-commit recovery, target-host performance and 72-hour soak remain open; S7 is not accepted.

### Run storage reservation startup reconciliation (2026-12-12)

Startup reconciliation of queued/owned Run storage reservations now uses `ops.storage.reconcile_run_reservations`. Filesystem device/capacity observations are sampled by the service and passed as bounded values; terminal reservation cleanup, device rebinding, active Run backfill and floor validation execute together inside the writer transaction. The per-Run reservation transaction body remains callable from atomic Runtime Admission/Claim commands. The reviewed inventory is 34 direct Store transactions in 14 files, 33 outside Writer Core; Ops is 4 (Execution 14, Model 14, Recovery 1, Writer Core 1; API and Runtime 0). Root check passes; capacity/Gateway tests pass 16 with 1 opt-in native integration skipped, and the alert/Admin Socket suites pass 11. `config.yaml` retains `deepseek`. Remaining write families, independent Writer cutover, supervision/uncertain-commit reconciliation, target-host performance and 72-hour soak remain open; S7 is not accepted.

### Workspace Usage persistence batches (2026-12-12)

Workspace scans still perform filesystem traversal in the Gateway service, then persist bounded batches of at most 64 Bot snapshots through `ops.workspace_usage.upsert_batch`; each batch checks Bot existence and applies all upserts in one writer transaction. The database query and writes no longer run outside the shared queue, while independent workspaces can continue to be scanned concurrently before persistence. Inventory: 33 direct Store transactions in 13 files, 32 outside Writer Core; Ops is 3 (Execution 14, Model 14, Recovery 1, Writer Core 1; API and Runtime 0). Root check passes; Workspace Usage and Gateway suites pass 14 with 1 opt-in native integration skipped. `config.yaml` retains `deepseek`. Event retention, budget reconciliation, restore installation, and other remaining write families plus independent Writer production cutover and S7 performance/soak gates remain open.

### Model Pricing and expired route-health cleanup (2026-12-12)

Removed the unused synchronous Model Pricing write convenience; Admin pricing revisions already use the validated catalog command body, with tests using a fixture-only transaction facade. Provider State standalone save/delete transaction conveniences are also removed; production state persistence remains inside response commit. Expired rate-limit health cleanup now runs as `model.channel_health.expire_rate_limits`; `ModelInvocationService` awaits its ACK before initial or failover route resolution, and route readers no longer write synchronously. Inventory: 28 direct Store transactions in 10 files, 27 outside Writer Core; Model is 9 (Execution 14, Ops 3, Recovery 1, Writer Core 1; API and Runtime 0). Root check passes; Model Routing and Model suites pass 23/23, and Provider State passed 4/4 in its focused run. Default provider remains `deepseek`. The remaining Model Invocation transaction family, Execution/Ops/Recovery writes, independent Writer cutover and S7 performance/soak gates remain open.

### Model Invocation dispatch and failure-state command routing (2026-12-12)

Invocation dispatch, not-dispatched settlement, failover attempt preparation, retryable failure accounting, known rejection, rejected response, and unknown-outcome settlement now use registered commands on the shared bounded queue. Each command preserves its prior atomic state transitions, usage records, channel health, reservation updates and Run checkpoint changes. The model plugin registers the commands and injects the queue; Model, AgentLoop and Gateway fixtures use the same processor contract. A failed retry preparation now waits for its command result before changing the active request/adapter.

The reviewed inventory is 21 Gateway Store transaction call sites in 10 files, 20 outside Writer Core; Model is 2 (Execution 14, Ops 3, Recovery 1, Writer Core 1). The two remaining Model Invocation transactions are initial context/invocation preparation and final response commit. Both can persist QMP payloads up to 1 MiB, beyond the current async-writer request bound, so they need a bounded staging design before migration. Root `pnpm check` passes; gateway TypeScript source and test projects pass; Model/AgentLoop suites pass 31 with 4 skipped, and Gateway passes 11 with 1 skipped. `config.yaml` retains `default_provider: deepseek`. Independent Writer cutover, other transaction families, process supervision/uncertain-commit reconciliation, target-host performance and the 72-hour soak remain open; S7 is not accepted.

### Model Invocation large-payload preparation and response commit (2026-12-12)

Initial Invocation preparation now runs as `model.invocation.prepare`: the writer reads immutable Run input and staged messages, builds and validates the QMP request, and atomically stores it with the Invocation, Attempt, reservation, taint provenance and Run checkpoint. The ACK returns only Invocation identity and small metadata; the Gateway reads the committed request snapshot afterward. This keeps large request content off the 256 KiB command frame.

Final response commit now uses `model.invocation.stage_response_chunk` and `model.invocation.commit_response`. Each base64 chunk is bounded to 160 KiB raw input, keyed by stable operation IDs, and checked for sequence, declared count and SHA-256. The final Writer transaction reconstructs at most 8 MiB, validates it, then atomically writes the Invocation response, Attempt/Usage accounting, encrypted Provider State, Tool Calls, staged messages, checkpoint, event and cleanup. The ACK contains only small identifiers/status; recovery removes partial staging when it finds an interrupted Invocation. Migration 028 adds the strict staging table and table inventory; schema version is now 28.

The reviewed direct Store transaction inventory is 19 call sites in 9 files, 18 outside Writer Core; Model is now 0 (Execution 14, Ops 3, Recovery 1, Writer Core 1). Root `pnpm check` and `pnpm build` pass. Full `pnpm test` passes: Gateway 44 files/267 tests, 1 file and 18 tests skipped, plus SDK 8/8. Focused large-response/recovery tests cover multi-frame assembly, commit, and crash cleanup. `config.yaml` retains `default_provider: deepseek`. Production still routes through the in-process queue and Gateway-owned SQLite connection; Execution/Ops/Recovery migrations, independent Writer cutover, process supervision and uncertain-commit reconciliation, target-host performance, and 72-hour soak remain open. S7 is not accepted.

### Execution lifecycle and Receipt command routing (2026-12-12)

Execution Anchor registration, preparation, Supervisor evidence, launch authorization issue/consume/revoke, start/close transitions, Recovery Handoff import, Receipt import/adoption, and Spool deletion metadata now run as registered Storage Write commands. `NativeReadExecutor`, startup recovery and Receipt Spool await command acknowledgments in protocol order; filesystem Receipt operations remain outside the transaction, while their database state transitions are committed through the shared queue. The transactional registry accepts the Writer database handle, preserving the original per-transition atomic validation. Recovery tests now await the asynchronous handoff importer. Inventory fell from 19 call sites in 9 files to 5 in 5; Execution is zero (Ops 3, Recovery 1, Writer Core 1). Root `pnpm check` and `pnpm build` pass; Execution Registry passes 16/16, while all 7 NativeRead integration tests remain opt-in skipped. `config.yaml` keeps `default_provider: deepseek`. Ops and Recovery writes, independent Writer cutover, process supervision/uncertain-commit reconciliation, reference-host performance and the 72-hour soak remain open; S7 is not accepted.

### Event Retention and Budget Reconciliation cleanup (2026-12-12)

Event/JobRun/tool-output retention now commits through `ops.event_retention.reconcile`; the single transaction still checks recovery/approval/model/execution references before pruning and advances the retention floor atomically. Budget Reconciliation's unused synchronous Store facade was removed; the Admin command remains the production entry, with direct transaction wrappers confined to tests. Inventory fell from 5 call sites to 3 in 3 files (Ops 1, Recovery 1, Writer Core 1); the remaining Ops transaction is in offline Restore installation against its staged database. Root `pnpm check` and `pnpm build` pass. Event Retention/Gateway tests pass 17 with 1 opt-in native case skipped; Budget Reconciliation/Model tests pass 18/18. `config.yaml` retains `default_provider: deepseek`. Recovery migration, independent Writer cutover, process supervision/uncertain-commit reconciliation, reference-host performance and 72-hour soak remain open; S7 is not accepted.

### Recovery Gate command routing (2026-12-12)

Recovery Gate now runs as `recovery.run.reconcile` through the shared Storage Write queue. AgentLoop awaits the committed decision before resuming, failing or leaving a Run in Manual Review. Pending model settlement, response-staging cleanup, unknown-usage accounting, execution Receipt adoption, checkpoint validation and Manual Review writes remain one transaction. Inventory fell from 3 call sites to 2; only the offline Restore staging-database transaction remains outside Writer Core (plus Writer Core's own transaction). Root `pnpm check` and `pnpm build` pass. AgentLoop, Execution Registry, Model and Gateway suites pass 60 with 5 opt-in cases skipped. `config.yaml` remains on `deepseek`. Offline Restore, independent Writer cutover, process supervision/uncertain-commit reconciliation, reference-host performance and 72-hour soak remain open; S7 is not accepted.

### Production Writer process cutover (2026-12-12)

Gateway startup now starts an independent Storage Writer process first; it owns migrations, integrity and Ownership checks, command registration, and the sole writable SQLite connection. The Gateway Store opens read-only, validates bounded commands locally, and sends writes over versioned IPC. Production Model, Runtime, API, Execution, Ops and Recovery writes use the command registry. The reviewed inventory gate now reports two transaction call sites: one in Writer Core and one in the offline Restore staging installer; normal Gateway production has no direct writable transaction path. WAL checkpoint and verified backup snapshots are explicit Writer control RPCs. The parent publishes committed event cursors only after receiving the write ACK.

The Writer Host supports orderly drain, WAL checkpoint, backup snapshots, process-exit fail-closed behavior and remote domain-error metadata. The Gateway readiness closes on Writer failure. This turn also changed the bounded queue to reject every not-yet-dispatched command after Writer failure, attach the active operation ID to unknown outcomes, and include failed readiness in Runtime Admission availability. Backup and interrupted-backup recovery now use the Writer-owned database connection for snapshots; WAL health is reconciled before maintenance recovery reports readiness.

Root `pnpm check`, `pnpm build`, and the complete `pnpm test` passed after the process cutover (Gateway 269 passed, 18 skipped across 46 files; SDK 8/8). Writer Host snapshot IPC and Admin backup/recovery paths have focused integration coverage. The remaining release gates are controlled SIGKILL testing against production commands across commit/ACK windows, durable process-level operation reconciliation, 4-core/8-GiB/local-SSD reference-host performance at concurrency 1/2/4, production Write/Edit/Bash and Native Tool workloads, and the planned 72-hour soak. The updated WSL2 mock concurrency baseline meets the Event Loop Delay P95 <20 ms target, but does not replace the reference-host or tool-workload gates; S7 is not accepted.

### Writer cutover concurrency and long-history Claim validation (2026-12-12)

The 20-warmup/200-measured-wave WSL2 Admission benchmark now completes at concurrency 1/2/4 (200/400/800 measured requests) after two fixes: per-Bot drain rechecks queued work when an Admission races with the empty-queue Claim, and `runtime.run.claim` returns only a small Run reference over Writer IPC. After the Claim ACK, Gateway hydrates the committed input snapshot and checkpoint through its read-only Store connection. This keeps the Writer commit ledger and IPC result below the 64 KiB result bound while retaining the committed snapshot as source of truth. A deterministic AgentLoop regression injects a second Admission at the empty-queue boundary; both Runs complete.

Admission ACK P95 at concurrency 1/2/4 was 20.84/32.83/57.28 ms; Admission-ACK-to-Claim-ACK queue wait P95 was 12.05/26.09/59.83 ms. Gateway Event Loop Delay P95 was 1.73/1.82/1.81 ms, and max RSS was 187.99/211.32/222.68 MiB. All 1,400 measured requests (plus 140 warmup requests) completed, including the accumulated-history waves that previously exceeded the IPC result bound. This is a WSL2 mock diagnostic, not the 4-core/8-GiB/local-SSD reference-host gate. Root `pnpm check`, `pnpm build`, and `pnpm test` pass (Gateway 269 passed/18 skipped; SDK 8/8). Raw metrics: `apps/gateway/native/spikes/s7-performance/results-wsl-concurrent-admission-writer-racefix-2026-12-12-full.json`. The 72-hour soak and production Write/Edit/Bash and Native Tool workloads remain open; S7 is not accepted.

### Runtime command recovery through the production registry (2026-12-12)

The Runtime SIGKILL harness now constructs both its parent validator and isolated Writer with `registerStorageWriterCommands`, the full production allow-list, and the same `StorageWriteCommandProcessor` used by the Gateway Writer Host. It covers `runtime.admission.admit`, `runtime.run.claim`, and `runtime.run.settle` at two controlled process-death points: after command/ledger DML but before COMMIT, and after COMMIT but before ACK. The replacement Writer replays the same operation ID; pre-COMMIT cases execute once, and post-COMMIT cases return the saved result/cursor. Store reopen checks pass with two failed Runs at admission sequence 1, six relevant ledger rows, six Run events, no active Bot Ownership and no storage reservations. Admission and Settlement replay is idempotent, and changing the Admission payload under the same operation ID is rejected. Evidence: `apps/gateway/native/spikes/s7-performance/results-wsl-runtime-writer-production-registry.json`.

This verifies the production command registry and transactional processor through a dedicated crash-fault process transport. It does not kill the live `storePlugin` Writer child through `StorageWriterProcessClient`, test automatic production restart, or kill during the SQLite COMMIT syscall; those process-supervision and uncertain-outcome gates remain open.

### Native Read lifecycle transaction batching and full tool-chain result (2026-12-12)

Native Read now commits four related state transitions as single Writer commands: register plus preparation start; signed preparation evidence plus prepared state; signed process-start evidence plus started state and launch revocation; and the complete signed closure evidence set plus Execution close. Each composite handler executes its constituent registry operations under the existing StorageWriteCommandProcessor transaction, so validation failure rolls back the full group. Recovery paths retain the individual commands where transitions can occur independently.

Root pnpm check and pnpm build pass. The opt-in Native integration set passes 67/67 across six files; the full pnpm test also passes with Gateway 269 passed/18 skipped and SDK 8/8. A 20-warmup/200-sample-per-tool WSL2 full-chain benchmark passes Read/Glob/Grep P95 at 251.03/262.65/272.83 ms against the <300 ms spike target. All 661 executions had unique resource groups, closed successfully, and had adopted Receipts with cleaned Spools; idle Workers retired and Engine reuse across executions remained zero. Raw results: apps/gateway/native/spikes/s7-performance/results-wsl-full-toolchain-writer-atomic-20x200-2026-12-12.json.

This WSL2 diagnostic does not satisfy the 4-core/8-GiB/local-SSD reference-host gate or Gateway concurrent Native Tool workload. Write/Edit/Bash remain closed, and the 72-hour soak, live production Writer supervision/unknown-commit reconciliation and other S7 gates remain open; S7 is not accepted.

### Live Gateway Writer failure readiness gate (2026-12-12)

A Linux process-level Gateway integration now starts the production storePlugin and Writer child, locates the actual storage-writer-host via /proc, and SIGKILLs it. The Gateway remains alive (/health/live = 200) while StorageWriterProcessClient.onFailure closes readiness (/health/ready = 503). The focused test and root pnpm check pass.

This verifies the production fail-closed notification path. It does not restart the Writer or reconcile a dispatched operation ID after an uncertain ACK. Automatic supervised restart and durable uncertain-outcome coordination remain open; the safe operational behavior today is to keep Gateway unready until controlled process restart and startup recovery.

The follow-up full suite after adding the live failure test passes: Gateway 270 passed/18 skipped and SDK 8/8. The 67 opt-in Native integration cases were run separately and pass.

### Native tool concurrency rerun after Writer transaction batching (2026-12-12)

The concurrency spike was repaired to seed against the current Provider and BotRuntime transaction APIs, then rerun at 20 warmup and 200 measured waves. At concurrency 2, Read/Glob/Grep operation P95 is 328.71/325.00/332.58 ms and event-loop-delay P95 is 6.50 ms. At concurrency 4, operation P95 is 503.52/473.16/468.97 ms and event-loop-delay P95 is 11.88 ms. All 1,320 and 2,640 executions respectively have unique Resource Groups, successful closure, adopted/cleaned Receipts, and no idle Workers after timeout. Worker acquire P95 remains below 0.1 ms. The <300 ms full-chain latency gate still fails at both concurrency levels.

Results: apps/gateway/native/spikes/s7-performance/results-wsl-full-toolchain-concurrent-2-writer-atomic-20x200-2026-12-12.json and apps/gateway/native/spikes/s7-performance/results-wsl-full-toolchain-concurrent-4-writer-atomic-20x200-2026-12-12.json. These use the direct NativeReadExecutor spike, not production Gateway HTTP concurrency or the reference host. Reference-host profiling and the Gateway workload remain required.

### WSL Engine binary filesystem A/B (2026-12-12)

To test whether launching the 4 MB Engine binary through the Windows-mounted project path explained the concurrency miss, the same built binary was copied into the temporary Linux ext4 data directory and passed through an internal WorkerPool -> Worker -> Supervisor path option. Source and packages remained in the existing /mnt/c workspace. At concurrency 4 (20 warmup/200 measured waves), Read/Glob/Grep P95 was 496.91/473.33/490.74 ms versus 503.52/473.16/468.97 ms with the binary on /mnt/c. This non-paired diagnostic shows no material improvement, so the binary filesystem location alone does not explain the latency. All 2,640 executions still closed and had adopted/cleaned Receipts, and event-loop-delay P95 was 12.08 ms. Raw result: apps/gateway/native/spikes/s7-performance/results-wsl-full-toolchain-concurrent-4-engine-ext4-20x200-2026-12-12.json.

### Supervised Writer restart and one-shot replay (2026-12-12)

`StorageWriterProcessSupervisor` owns a persistent bounded command queue while replacing failed child processes. A failed Writer closes readiness; the supervisor waits for its exit and force-terminates it if necessary before opening a replacement against the same database. The one dispatched command with unknown outcome is replayed exactly once using the identical frame and operation ID, allowing the transactional commit ledger to return the committed result or execute a command that never committed. A second unknown result is fatal and leaves readiness closed.

Verification: a production Gateway process test kills the actual Writer child and observes readiness 503 followed by 200 with a replacement PID. A process fixture commits then exits before ACK; the supervisor retries the same operation ID, the fixture ledger observes that ID twice, and the saved result is returned. Root `pnpm check`, `pnpm build`, and full `pnpm test` pass (Gateway 271 passed/18 skipped; SDK 8/8). This does not yet inject a crash into the live production Writer at the SQLite COMMIT boundary or verify repeated unknown outcomes under the production process. Concurrent Native tool P95 at WSL concurrency 2/4 remains above 300 ms; reference-host performance, Write/Edit/Bash and Native production workloads, and 72-hour soak remain open. S7 is not accepted; `config.yaml` retains `default_provider: deepseek`.

### Native execution round-trip reduction and 1/2/4 concurrency rerun (2026-12-12)

The Worker persists the signed Receipt into the shared Spool before returning its ACK. Gateway now verifies that persisted record instead of serializing another Spool write. Successful Receipt import and adoption execute in one Writer transaction; failure compensation and startup recovery retain import-only behavior. Preparation evidence recording, the `prepared` transition, and one-shot launch authorization issue/consume now execute sequentially in one transaction. Cancellation is still checked before launch dispatch. The Rust Engine exits after its single launch response, allowing its systemd unit to close sooner; Supervisor closure evidence still requires the Engine child to exit, its cgroup to empty, and the unit to become inactive. Nineteen Rust unit tests, Engine process smoke, and the opt-in NativeRead integration (7/7) pass.

The same WSL ext4 benchmark now accepts concurrency 1, 2 and 4, with 20 warmup waves and 200 measured waves each. Read/Glob/Grep P95 is 204.55/204.81/204.83 ms at concurrency 1 and 272.77/266.56/270.82 ms at concurrency 2, both below the <300 ms spike target. At concurrency 4 it is 399.31/380.73/385.55 ms, still above target. Event-loop-delay P95 is 1.96/7.73/9.02 ms. All 660/1,320/2,640 measured executions respectively have unique Resource Groups, verified closure, adopted Receipts, cleaned Spools, and zero idle Workers. Raw evidence: `apps/gateway/native/spikes/s7-performance/results-wsl-full-toolchain-concurrent-{1,2,4}-writer-one-shot-receiptbatch-20x200-2026-12-12.json`.

This remains a direct NativeReadExecutor WSL2 Spike; it does not exercise production HTTP or its independent Writer transport and is not the 4-core/8-GiB/local-SSD reference host. Root `pnpm check`, `pnpm build`, and `pnpm test` pass (Gateway 271 passed/18 skipped; SDK 8/8). Production Writer COMMIT-syscall failure, repeated unknown results, production Write/Edit/Bash and Native workloads, reference-host concurrency, and the 72-hour soak remain open. S7 is not accepted; `config.yaml` retains `default_provider: deepseek`.
