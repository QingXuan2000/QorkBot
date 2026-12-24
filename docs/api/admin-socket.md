# Admin Unix Socket (A6)

## 机器人记忆与管理权限

迁移 039 为模型、渠道、映射、API 密钥和凭据引用增加 `deleted_at`。管理端删除会停用或撤销资源并从列表隐藏，保留审计与历史记录。恢复旧备份后须先运行迁移。

新增 `DELETE /api/model-gateway/{logical-models|channels|channel-models}/:id`，渠道需提交 `expectedRevision`。删除渠道会同时停用并软删除该渠道的模型映射，以及仅由该渠道承载、未被 Bot 使用的逻辑模型，并在结果中返回 `deletedLogicalModelIds`；仍由其他渠道承载的逻辑模型保留。若需一并删除的逻辑模型为 `default` 或仍被 Bot 使用，则返回 `model_in_use` 且不删除渠道。在用资源可能返回冲突。`DELETE /api/api-keys/:id/remove` 和 `DELETE /api/secrets/:name/remove` 执行删除，原撤销接口保留。`DELETE /api/bots/:id` 保留工作区文件和恢复审查记录；有活动 Run 时拒绝删除。

Gateway starts an Admin Unix Socket at `<dataDir>/admin/control.sock`. Its containing directory is mode `0700`, and the socket is mode `0600`; callers must run as the same Linux user that owns the Gateway data directory. The socket accepts one JSON request per connection as a newline-delimited frame:

```json
{"method":"GET","path":"/api/bots"}
```

The response is `{ "ok": true, "result": ... }` or `{ "ok": false, "error": "..." }`. The socket never trusts a caller-supplied Principal. It authorizes a reserved `local-admin` Principal, whose operations are audit logged. Client HTTP is not used for privileged methods.

Plugins may own Admin API routes under `/api/plugins/<plugin-id>/...`. The Gateway provides only generic method/path dispatch to the plugin registry; each plugin defines and validates its own routes and business semantics. Plugin routes are evaluated before core Admin routes and only match exact registered paths. `web-search` exposes its engine settings at `GET/PATCH /api/plugins/web-search/settings`.

Default permission profiles are immutable creation templates stored as versioned Gateway system state. Creating a Bot without an explicit `permissionProfile` copies the current default into the Bot's own immutable Permission Profile. Later changes to the default affect only subsequently created Bots unless the creator explicitly supplies a different profile. The default starts as `{}` so new Bots remain fail-closed.

Initial operations:

| Method and path | Purpose |
| --- | --- |
| `GET /api/bots` | List Bot configuration for the local administrator. |
| `GET /api/permission-defaults` | Read the versioned default Permission Profile used for newly created Bots. |
| `PATCH /api/permission-defaults` | Replace the default Permission Profile using `expectedRevision` and `profile`; the revision starts at 0. |
| `GET /api/permission-tools` | List currently published built-in, plugin, and permission-scope controls available to the WebUI permission editor. |
| `GET /api/bots/:id` | Read one Bot configuration. |
| `POST /api/bots` | Create a Bot from `id`, `name`, `workspacePath`, `model`, and optional `soul` / `permissionProfile` / `avatarType` / `avatarColor`. `workspacePath` is the Bot root: Gateway creates `workspace/` and fills missing `AGENTS.md`, `HEARTBEAT.md`, `IDENTITY.md`, `MEMORY.md`, `SOUL.md`, `TOOLS.md`, and `USER.md` templates without overwriting retained files. `avatarType` is one of the supported Bot avatar shapes. When supplied, `avatarColor` is `#rrggbb`; omitting it selects the adaptive black/white avatar color. |
| `PATCH /api/bots/:id` | Update Bot configuration with an expected config revision, including `name`, `model`, `workspacePath`, `soul`, `avatarType`, and `avatarColor`. Changing or initially selecting `workspacePath` initializes missing workspace directories and profile templates. Set `avatarColor` to `null` to use the adaptive black/white color. |
| `GET /api/bots/:id/permissions` | Read the active Permission Profile. |
| `PATCH /api/bots/:id/permissions` | Create a new Permission Profile revision using `expectedConfigRevision` and `profile`. |
| `GET /api/bots/:id/heartbeat` | Read Heartbeat configuration and its latest classified result. Heartbeat is disabled by default; the response exposes fixed safety limits and the eligible read-only toolset. |
| `PATCH /api/bots/:id/heartbeat` | Update `enabled` and/or `intervalMs` using `expectedRevision` (0 before the first configuration). Interval is bounded to 1 second–365 days. |
| `POST /api/bots/:id/reset` | Reset the Bot's context after Runtime safety checks. |
| `POST /api/bots/:id/pause` | Pause an enabled Bot. |
| `POST /api/bots/:id/resume` | Resume a paused Bot. |
| GET /api/bots/:id/memory | List current non-deleted Memory revisions for a Bot. |
| POST /api/bots/:id/memory | Create a Memory revision with key, value, and optional trust / provenance. |
| PATCH /api/bots/:id/memory/:entryId | Append a revision using expectedRevision; value is required. |
| DELETE /api/bots/:id/memory/:entryId | Append a deleted revision using expectedRevision. |
| GET /api/global/memory | List current non-deleted global Memory revisions. |
| POST /api/global/memory | Create a global Memory revision. |
| PATCH /api/global/memory/:entryId | Append a global revision using expectedRevision. |
| DELETE /api/global/memory/:entryId | Append a global deleted revision using expectedRevision. |
| `GET /api/jobs` | List non-deleted Jobs across Bots; `GET /api/bots/:id/jobs` scopes the list to one Bot. |
| `POST /api/bots/:id/jobs` | Create a Cron Job (`name`, five-field `cron`, optional IANA `timezone` defaulting to UTC, `content`, optional policy fields). Legacy `intervalMs` requests remain supported. |
| `GET /api/jobs/:id` | Read a Job and its current revision. |
| `PATCH /api/jobs/:id` | Update Job fields using `expectedRevision` and an `update` object. Set `cron` and optionally `timezone` to convert a legacy interval job. |
| `POST /api/jobs/:id/pause\|resume\|delete` | Change Job status using `expectedRevision`. |
| `POST /api/jobs/:id/run` | Manually trigger an enabled Interval Job using `expectedRevision` and `idempotencyKey`; admission is atomic and queued work is dispatched to the AgentLoop. |
| `POST /api/api-keys` | Create a scoped Client or Approver Principal and issue a random API key once. Body: `name`, `roles`, `botIds`, optional `allBots` (requires empty `botIds`), optional `expiresAt` in Unix milliseconds. |
| `GET /api/api-keys` | List API key metadata and scope; never returns key material or its hash. |
| `DELETE /api/api-keys/:id` | Revoke an active API key immediately. |
| `GET /api/audit` | Read the latest 100 audit records. |
| `GET /api/ops/status` | Read Gateway readiness, persistent `ready` / `paused` system mode, storage readiness and Admission gate, enabled capabilities, unresolved Run counts, unknown model/usage counts, SQLite diagnostics, database/WAL sizes, best-effort filesystem free space, persistent Alert counts, best-effort workspace usage accounting and WAL maintenance state. `storage.runStorageCapacity` reports the logical Run reservation status and byte/count totals for Data Directory and Workspace filesystems, unreserved Runs and `capacityBlockedRuns` tracked by the current AgentLoop; this is an Admission bound, not physical allocation or an OS quota. `workspaceUsage` reports scan freshness, per-status counts, aggregate bytes/files and up to 200 per-Bot scan summaries (with `itemsTruncated` when capped); it does not expose workspace paths or file names and is not a hard capacity gate. Aggregate bytes are accounting observations and may include incomplete scans. `walMaintenance` reports latest checkpoint time, busy state, pages, WAL bytes, configured thresholds and `available` / `busy` / `pressure` / `unavailable` status. `readiness.wal` mirrors the WAL health fields needed to explain readiness. WAL defaults are 64 MiB for a TRUNCATE checkpoint attempt, 256 MiB to close new Admission and Queue Claim if the checkpoint cannot bring WAL below the limit, and 128 MiB to release a latched pressure state. Admission and Queue Claim also check the Data Directory and selected Bot Workspace filesystems against `workspace.global.min_free_disk_bytes` (5 GiB by default), failing closed when capacity cannot be observed; below 512 MiB is reported as critical. |
| `GET /api/alerts` | Reconcile current conditions and list persistent Alerts. Critical Run/provider conditions and storage are scanned every 30 seconds; unknown usage/cost warnings are scanned every 5 minutes, so those warning records can lag by up to 5 minutes. Optional `limit` (1–500) and `status` (`open`, `acknowledged`, `resolved`) query parameters. Returns `items` and status/severity `summary`. |
| `POST /api/alerts/:id/acknowledge` | Acknowledge an open Alert as the local administrator; accepts an empty object body and writes an audit record. |
| `POST /api/ops/pause` | Persist `paused`, stop scheduler scans, reject new Admission and Queue Claim, while keeping liveness and Admin Socket available. |
| `POST /api/ops/drain` | Persist `paused` and wait for owned or unresolved Runs to settle. Optional `timeoutMs` is 100–120000 (default 30000). Returns `quiescent` and `remaining`; timeout leaves the system paused. This does not prove external resource closure. |
| `POST /api/ops/resume` | Persist `ready`, resume Scheduler and dispatch persisted queued Runs. |
| `POST /api/ops/restore/cleanup-previous` | While the system is paused and Restore Quarantine is resolved, clean inode-matched previous paths from one accepted Restore; requires `backupId` and a reason, preserves the completed Restore journal, and writes requested/result audit records. Per-path cleanup is capped at 200,000 entries and 8 GiB. |
| `GET /api/ops/backups/retention?root=<absolute-path>` | Plan retention in one real backup directory. Keeps the newest `retention.backups.keep_last` (7 by default) valid manifest IDs plus protected Restore references; unknown directories and archives without matching `backup.created` audit metadata are retained. The plan reads manifest metadata only; no archive is deleted. |
| `POST /api/ops/backups/retention/prune` | While system mode is paused, remove exactly one explicitly selected eligible archive after full manifest, payload, SQLite and audit fingerprint verification. Body: `root`, `backupId`, `reason`. Writes a durable request audit before filesystem removal and an outcome audit after it. |
| `GET /api/secrets` | List secret reference metadata, never secret values. |
| `PUT /api/secrets/:name` | Set an environment reference such as `env:OPENAI_API_KEY`; the request cannot contain a secret value. |
| `DELETE /api/secrets/:name` | Revoke a reference. |
| `GET /api/model-gateway/usage` | Read paged usage and grouped cost provenance; supports bounded `limit` / `offset` and filters for Bot, Logical Model, Channel, usage/cost status, and time range. Estimated, reconciled, tokens-only, and unknown values remain distinct. Returns `items`, `summary`, `series`, `total`, `limit`, and `offset`. Each item includes Bot, Logical Model, Channel and protocol names; Invocation, transport, usage and cost states; request digest; `createdAt`, `dispatchedAt` and `settledAt`; input, output, total, cached, cache-write and reasoning tokens; cost and reconciliation fields; and the complete Attempt list. Each Attempt includes its route names and protocol, request digest, status and transport status, `createdAt`, `startedAt`, `settledAt`, reserved and actual usage, cost provenance and reconciliation fields. UI elapsed time is `settledAt - (dispatchedAt ?? createdAt)` for an Invocation and `settledAt - (startedAt ?? createdAt)` for an Attempt; missing settlement timestamps remain in progress instead of being coerced to zero. `summary` and `series` also expose total, cached, cache-write and reasoning token sums. |
| `GET /api/model-gateway/budget` | Read reservation totals by currency/status and recorded usage totals by usage/cost status and currency. |
| `POST /api/model-gateway/usage/:invocationId/reconcile` | Reconcile usage/cost for a completed, successfully transported provider response. Body: `expectedRevision` (0 for the first reconciliation), exact aggregate `inputTokens`, `outputTokens`, `costMicros`, `currency`, a `evidenceRef` identifying the provider receipt, and an operator `reason`. For an invocation with multiple attempts, also provide `attempts`, with one `{ attemptId, inputTokens, outputTokens, costMicros, currency }` entry for every persisted attempt. The entries must use the invocation currency and sum exactly to the aggregate. Partial, duplicate, foreign, unknown-transport, or mismatched attempt entries are rejected. The complete update is atomic; only then is the aggregate reservation settled. Revisions are append-only and each update is recorded in the reconciliation ledger, Admin audit log, and event stream. |
| `GET /api/plugins/web-search/settings` | Read the `web-search` plugin settings. Returns `revision` (0 before first save) and the six engine switches `baidu`, `bing`, `360`, `google`, `yahoo`, and `duckduckgo`; all default to `true`. |
| `PATCH /api/plugins/web-search/settings` | Replace all six engine switches using `expectedRevision` and `engines`. The edit is submitted through the Storage Write Command Queue, increments `revision`, and writes an audit record. A stale `expectedRevision` returns `conflict`. |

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
pnpm admin <socket-path> drain-system 120000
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

Heartbeat reads bounded guidance from the Bot root's regular `HEARTBEAT.md` and appends it before the Gateway-owned no-op and safety policy; symlinked or oversized files are ignored. Each Heartbeat occurrence freezes the effective instruction in its Run snapshot. It may use authorized read-only tools and cannot request approval. A HEARTBEAT_OK response is recorded as a verified No-op only when it came from the final successful Provider response and no unsafe execution, unresolved invocation/usage, or relevant active Alert exists. Verified No-op output is internal and does not advance canonical history. Heartbeat Runs are capped at 180 seconds, 8 model calls, and 16 tool calls. The `issue-key` response contains the bearer credential once. Save it in the client's secret store; subsequent Admin Socket reads show metadata only. YAML provider environment references are synchronized from each provider's `key_env`; set that variable and `MODEL_MAX_RESERVATION_MICROS` in the Gateway process environment before startup. Configured secret references that have been revoked remain revoked after restart. Run the CLI inside the same WSL user environment as the Gateway. Memory uses immutable revisions. Updates and deletes append a revision and emit an event in the same transaction; mutations require the current revision to avoid overwriting concurrent changes. Delete is logical and preserves prior revisions. Backup, restore quarantine and manual recovery operations are available through the Admin Socket. See [Backup operations](../../apps/gateway/docs/operations/backup.md). The `apps/web` development server exposes a loopback-only Vite bridge for the Bot, model-gateway, memory, Job, API-key, Secret-reference, Alert, operations, and usage-reconciliation routes used by its settings dialog; arbitrary Admin routes remain unavailable through the bridge. See `apps/web/README.md`.
# Clearing a Bot workspace

`POST /api/bots/{botId}/workspace/clear` accepts `confirmPath` (the exact configured Bot root path) and `expectedConfigRevision`. The Bot must be paused or deleting and have no queued or owned runs. For initialized Bots it removes only the contents of `<botRoot>/workspace/`, preserving the directory and all root-level profile files. Legacy Bots without that directory retain the historical behavior of clearing their Bot root. It rejects shared paths, symlinks, mount points, paths outside the service user's home, and paths overlapping the Gateway data directory or working directory. The operation is permanent and recorded in the audit log. A failure can leave a partially cleared workspace; keep the Bot paused and inspect it before retrying.
