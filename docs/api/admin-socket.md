# Admin Unix Socket (A6)

Gateway starts an Admin Unix Socket at `<dataDir>/admin/control.sock`. Its containing directory is mode `0700`, and the socket is mode `0600`; callers must run as the same Linux user that owns the Gateway data directory. The socket accepts one JSON request per connection as a newline-delimited frame:

```json
{"method":"GET","path":"/api/bots"}
```

The response is `{ "ok": true, "result": ... }` or `{ "ok": false, "error": "..." }`. The socket never trusts a caller-supplied Principal. It authorizes a reserved `local-admin` Principal, whose operations are audit logged. Client HTTP is not used for privileged methods.

Initial operations:

| Method and path | Purpose |
| --- | --- |
| `GET /api/bots` | List Bot configuration for the local administrator. |
| `GET /api/bots/:id` | Read one Bot configuration. |
| `POST /api/bots` | Create a Bot from `id`, `name`, `workspacePath`, `model`, and optional `soul` / `permissionProfile`. |
| `PATCH /api/bots/:id` | Update Bot configuration with an expected config revision. |
| `GET /api/bots/:id/permissions` | Read the active Permission Profile. |
| `PATCH /api/bots/:id/permissions` | Create a new Permission Profile revision using `expectedConfigRevision` and `profile`. |
| `GET /api/bots/:id/heartbeat` | Read Heartbeat configuration and its latest classified result. Heartbeat is disabled by default; the response exposes fixed safety limits and an empty toolset. |
| `PATCH /api/bots/:id/heartbeat` | Update `enabled` and/or `intervalMs` using `expectedRevision` (0 before the first configuration). Interval is bounded to 1 second–365 days. |
| `POST /api/bots/:id/reset` | Reset the Bot's context after Runtime safety checks. |
| `POST /api/bots/:id/pause` | Pause an enabled Bot. |
| `POST /api/bots/:id/resume` | Resume a paused Bot. |
| GET /api/bots/:id/memory | List current Memory revisions for a Bot. |
| POST /api/bots/:id/memory | Create a Memory revision with key, value, and optional trust / provenance. |
| PATCH /api/bots/:id/memory/:entryId | Append a revision using expectedRevision; value is required. |
| DELETE /api/bots/:id/memory/:entryId | Append a deleted revision using expectedRevision. |
| GET /api/global/memory | List current global Memory revisions. |
| POST /api/global/memory | Create a global Memory revision. |
| PATCH /api/global/memory/:entryId | Append a global revision using expectedRevision. |
| DELETE /api/global/memory/:entryId | Append a global deleted revision using expectedRevision. |
| `GET /api/jobs` | List Jobs across Bots; `GET /api/bots/:id/jobs` scopes the list to one Bot. |
| `POST /api/bots/:id/jobs` | Create an Interval Job (`name`, `intervalMs`, `content`, optional policy fields). |
| `GET /api/jobs/:id` | Read a Job and its current revision. |
| `PATCH /api/jobs/:id` | Update Interval Job fields using `expectedRevision` and an `update` object. |
| `POST /api/jobs/:id/pause\|resume\|delete` | Change Job status using `expectedRevision`. |
| `POST /api/jobs/:id/run` | Manually trigger an enabled Interval Job using `expectedRevision` and `idempotencyKey`; admission is atomic and queued work is dispatched to the AgentLoop. |
| `POST /api/api-keys` | Create a scoped Client or Approver Principal and issue a random API key once. Body: `name`, `roles`, `botIds`, optional `expiresAt` in Unix milliseconds. |
| `GET /api/api-keys` | List API key metadata and scope; never returns key material or its hash. |
| `DELETE /api/api-keys/:id` | Revoke an active API key immediately. |
| `GET /api/audit` | Read the latest 100 audit records. |
| `GET /api/ops/status` | Read Gateway readiness, persistent `ready` / `paused` system mode, storage readiness and Admission gate, enabled capabilities, unresolved Run counts, unknown model/usage counts, SQLite diagnostics, database/WAL sizes, best-effort filesystem free space, persistent Alert counts, best-effort workspace usage accounting and WAL maintenance state. `storage.runStorageCapacity` reports the logical Run reservation status and byte/count totals for Data Directory and Workspace filesystems, unreserved Runs and `capacityBlockedRuns` tracked by the current AgentLoop; this is an Admission bound, not physical allocation or an OS quota. `workspaceUsage` reports scan freshness, per-status counts, aggregate bytes/files and up to 200 per-Bot scan summaries (with `itemsTruncated` when capped); it does not expose workspace paths or file names and is not a hard capacity gate. Aggregate bytes are accounting observations and may include incomplete scans. `walMaintenance` reports latest checkpoint time, busy state, pages, WAL bytes, configured thresholds and `available` / `busy` / `pressure` / `unavailable` status. `readiness.wal` mirrors the WAL health fields needed to explain readiness. WAL defaults are 64 MiB for a TRUNCATE checkpoint attempt, 256 MiB to close new Admission and Queue Claim if the checkpoint cannot bring WAL below the limit, and 128 MiB to release a latched pressure state. Admission and Queue Claim also check the Data Directory and selected Bot Workspace filesystems against `workspace.global.min_free_disk_bytes` (5 GiB by default), failing closed when capacity cannot be observed; below 512 MiB is reported as critical. |
| `GET /api/alerts` | Reconcile current conditions and list persistent Alerts. Critical Run/provider conditions and storage are scanned every 30 seconds; unknown usage/cost warnings are scanned every 5 minutes, so those warning records can lag by up to 5 minutes. Optional `limit` (1–500) and `status` (`open`, `acknowledged`, `resolved`) query parameters. Returns `items` and status/severity `summary`. |
| `POST /api/alerts/:id/acknowledge` | Acknowledge an open Alert as the local administrator; accepts an empty object body and writes an audit record. |
| `POST /api/ops/pause` | Persist `paused`, stop scheduler scans, reject new Admission and Queue Claim, while keeping liveness and Admin Socket available. |
| `POST /api/ops/resume` | Persist `ready`, resume Scheduler and dispatch persisted queued Runs. |
| `POST /api/ops/restore/cleanup-previous` | While the system is paused and Restore Quarantine is resolved, clean inode-matched previous paths from one accepted Restore; requires `backupId` and a reason, preserves the completed Restore journal, and writes requested/result audit records. Per-path cleanup is capped at 200,000 entries and 8 GiB. |
| `GET /api/ops/backups/retention?root=<absolute-path>` | Plan retention in one real backup directory. Keeps the newest `retention.backups.keep_last` (7 by default) valid manifest IDs plus protected Restore references; unknown directories and archives without matching `backup.created` audit metadata are retained. The plan reads manifest metadata only; no archive is deleted. |
| `POST /api/ops/backups/retention/prune` | While system mode is paused, remove exactly one explicitly selected eligible archive after full manifest, payload, SQLite and audit fingerprint verification. Body: `root`, `backupId`, `reason`. Writes a durable request audit before filesystem removal and an outcome audit after it. |
| `GET /api/secrets` | List secret reference metadata, never secret values. |
| `PUT /api/secrets/:name` | Set an environment reference such as `env:OPENAI_API_KEY`; the request cannot contain a secret value. |
| `DELETE /api/secrets/:name` | Revoke a reference. |
| `GET /api/model-gateway/usage` | Read paged usage and grouped cost provenance; supports bounded `limit` / `offset` and filters for Bot, Logical Model, Channel, usage/cost status, and time range. Estimated, reconciled, tokens-only, and unknown values remain distinct. |
| `GET /api/model-gateway/budget` | Read reservation totals by currency/status and recorded usage totals by usage/cost status and currency. |
| `POST /api/model-gateway/usage/:invocationId/reconcile` | Reconcile usage/cost for a completed, successfully transported provider response. Body: `expectedRevision` (0 for the first reconciliation), exact aggregate `inputTokens`, `outputTokens`, `costMicros`, `currency`, a `evidenceRef` identifying the provider receipt, and an operator `reason`. For an invocation with multiple attempts, also provide `attempts`, with one `{ attemptId, inputTokens, outputTokens, costMicros, currency }` entry for every persisted attempt. The entries must use the invocation currency and sum exactly to the aggregate. Partial, duplicate, foreign, unknown-transport, or mismatched attempt entries are rejected. The complete update is atomic; only then is the aggregate reservation settled. Revisions are append-only and each update is recorded in the reconciliation ledger, Admin audit log, and event stream. |

Use the bundled local CLI:

```bash
pnpm admin <socket-path> bots
pnpm admin <socket-path> bot <id>
pnpm admin <socket-path> create-bot <id> <name> <workspace-path> <model>
pnpm admin <socket-path> permissions <id>
pnpm admin <socket-path> heartbeat <bot-id>
pnpm admin <socket-path> set-heartbeat <bot-id> <revision> '{"enabled":true,"intervalMs":1800000}'
pnpm admin <socket-path> issue-key <name> client <bot-id[,bot-id...]>
pnpm admin <socket-path> keys
pnpm admin <socket-path> revoke-key <api-key-id>
pnpm admin <socket-path> audit
pnpm admin <socket-path> ops-status
pnpm admin <socket-path> alerts
pnpm admin <socket-path> alerts '{"status":"open","limit":50}'
pnpm admin <socket-path> ack-alert <alert-id>
pnpm admin <socket-path> pause-system
pnpm admin <socket-path> resume-system
pnpm admin <socket-path> secrets
pnpm admin <socket-path> usage '{"limit":50,"costStatus":"estimated"}'
pnpm admin <socket-path> budget-status
pnpm admin <socket-path> reconcile-usage <invocation-id> '{"expectedRevision":0,"inputTokens":120,"outputTokens":45,"costMicros":800,"currency":"USD","evidenceRef":"provider-invoice:2026-12-10:row-42","reason":"Matched provider usage export."}'
pnpm admin <socket-path> set-secret openai.my-provider.OPENAI_API_KEY env:OPENAI_API_KEY
pnpm admin <socket-path> revoke-secret openai.api_key
pnpm admin <socket-path> memory <bot-id>
pnpm admin <socket-path> set-memory <bot-id> <key> '<json-value>'
pnpm admin <socket-path> update-memory <bot-id> <entry-id> <revision> '<json-value>'
pnpm admin <socket-path> delete-memory <bot-id> <entry-id> <revision>
pnpm admin <socket-path> global-memory
pnpm admin <socket-path> set-global-memory <key> '<json-value>'
pnpm admin <socket-path> jobs [bot-id]
pnpm admin <socket-path> create-job <bot-id> '{"name":"Daily check","intervalMs":3600000,"content":"Summarize current tasks."}'
pnpm admin <socket-path> run-job <job-id> <revision> <idempotency-key>
pnpm admin <socket-path> pause-job <job-id> <revision>
pnpm admin <socket-path> resume-job <job-id> <revision>
```

Heartbeat reads `HEARTBEAT.md` from the Bot workspace at each due occurrence and pins its contents into the Run trigger snapshot. Missing, empty, unsafe, or oversized files leave that occurrence due for retry. The Heartbeat prompt is untrusted data; the Bot's configured tools are removed from the Run snapshot, and approval is denied. A `HEARTBEAT_OK` response is recorded as a verified No-op only when the exact text came from the final successful Provider response and no execution, unresolved invocation/usage, or relevant active Alert exists. Verified No-op output is internal and does not advance canonical history. Heartbeat Runs are capped at 180 seconds, 8 model calls, and 16 tool calls. The `issue-key` response contains the bearer credential once. Save it in the client's secret store; subsequent Admin Socket reads show metadata only. YAML provider environment references are synchronized from each provider's `key_env`; set that variable and `MODEL_MAX_RESERVATION_MICROS` in the Gateway process environment before startup. Configured secret references that have been revoked remain revoked after restart. Run the CLI inside the same WSL user environment as the Gateway. Memory uses immutable revisions. Updates and deletes append a revision and emit an event in the same transaction; mutations require the current revision to avoid overwriting concurrent changes. Delete is logical and preserves prior revisions. Backup/restore, manual recovery operations, and the Model Gateway Admin Web UI remain to be implemented.
