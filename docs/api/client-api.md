# Client API (A6)

## WebSocket transport

The SDK connects to `/api/ws` using `ws` or `wss` for HTTPS. The first text frame is
`{"type":"authenticate","apiKey":"…"}`; the Gateway replies with
`{"type":"authenticated"}` after validating the key. Do not put keys in URLs.

Send `{"type":"request","id":"…","method":"GET","path":"/api/bots"}`.
An optional `body` is a JSON string and `cursor` is the event cursor.
The Gateway sends `response` (status and contentType), zero or more `data`
frames (data string), then `end`, all with the request ID. Send `cancel`
with the ID to stop observing a request. A transport failure returns `error`.
Chat, history, events and approval decisions use this channel. Each request
rechecks the existing Client API role and Bot scope. Disconnecting does not
cancel an admitted Run. HTTP routes remain available for direct clients.
Both transports use the same in-process Client dispatcher.

## 机器人记忆与管理权限

机器人通过 `memory_read` 和 `memory_write` 访问记忆，默认使用 Bot 私有范围。全局记忆写入需要审批。WebUI 可按 Bot 设置权限模式和规则；`plugins` 通配授权不包含记忆工具。

读取支持 key 或 offset，每页最多 20 条。写入提交 key、字符串 value 与 expectedRevision，新建传 0，修改和删除传当前版本。冲突返回 memory_revision_conflict。工具只能写入非可信数据，不能修改受信条目。

The local HTTP listener implements the initial Client API routes from [Gateway architecture §61.1](../architecture/gateway.md#611-client-api). Every `/api/*` request requires `Authorization: Bearer <api-key>`. Health probes remain unauthenticated. The key is SHA-256 hashed before matching `api_keys.key_hash`; key plaintext is neither stored nor included in logs or responses.

The active Principal must have a `user` or `service` type and a strict scope object:

```json
{
  "roles": ["client"],
  "botIds": ["bot-id-authorized-for-this-principal"]
}
```

The Client API accepts the `client` role. Bot routes require an exact ID in `botIds`, or `allBots: true` with an empty `botIds` array. The latter grants access to current and future Bots. `admin` and `operator` privileges do not grant Client HTTP access. Approval routes require the separate `approver` role and use the same Bot scope.

`GET /api/bots/:id/context-usage` returns `inputTokens`, `contextWindow`, and `measuredAt` (Unix milliseconds) for the latest reported invocation in the current context. Unavailable values are null. This is a snapshot of reported input, not a live count of a draft.

Implemented routes:

| Method and path | Behavior |
| --- | --- |
| `GET /api/bots` | Lists authorized Bots without workspace paths. Each Bot includes `lastAssistantMessage`: a whitespace-collapsed, 240-character-max preview of its latest public Assistant message in the current context, or `null` when none exists. Bots with a saved avatar also include `avatarType` and, for an explicit color, `avatarColor`; omitting `avatarColor` selects the adaptive black/white color. |
| `GET /api/bots/:id` | Returns an authorized Bot summary, including `lastAssistantMessage` and, when configured, `avatarType` and an explicit `avatarColor`. |
| `POST /api/bots/:id/chat` | QorkBot-native synchronous chat. Accepts `{"message":"...","requestId":"optional-stable-id","stream":false}` or structured `parts` for text, image, audio, video, and file content, and returns `{botId,runId,status,reply}` when `stream` is false or omitted. Bot selection comes from `:id`; the Gateway reads the current history revision and applies Admission internally. A repeated `requestId` plus identical content replays the same Run; reusing it for different content returns HTTP 409. |
| `POST /api/bots/:id/messages` | Low-level asynchronous Admission API. Accepts `{message?,parts?,requestId?,expectedHistoryRevision?}` and returns a Run reference immediately. The revision is optional; the Gateway resolves it and retries a concurrent revision conflict. Supply a stable `requestId` to safely replay a request. |
| `GET /api/bots/:id/approvals` | Lists pending tool approvals, including the tool name, arguments, resolved target path, permission rule, request digest, deadline, and `onceOnly` flag. Requires `approver` role and Bot scope. |
| `POST /api/bots/:id/approvals/:approvalId` | Resolves a pending approval with `{"decision":"approve"}` or `{"decision":"deny"}`. Optional `grantScope`: `once`, `session`, or `always`; high risk operations permit only `once`. For `ask_user`, approval requires `{"decision":"approve","answer":"..."}`; when options are present the answer must match one. Rechecks ownership, digest, deadline and policy. |
| `GET /api/bots/:id/messages` | Lists public messages only. |
| `GET /api/bots/:id/runs` | Lists the latest 100 Runs for the authorized Bot. |
| `GET /api/bots/:id/chat-result/:requestId` | Reads the admitted Run for this principal and Bot. Returns `{botId,runId,status,reply}`; `reply` is populated when completed. Returns 404 if no matching admission exists. |
| `GET /api/bots/:id/chat-result/:requestId?stream=1` | Reattaches to the same admitted Run. Sends the current text snapshot as `reply.delta`, then live events and settlement. Returns 409 when the transient snapshot exceeds its buffer. |
| `GET /api/bots/:id/events` | Replays committed Bot events using a `data_epoch:event_id` cursor, then tails committed events; scope is rechecked while streaming. |
| `GET /api/runs/:id` | Returns a Run summary after checking its Bot scope. |
| `POST /api/runs/:id/stop` | Persists a cancellation request for an authorized Run. |
| `GET /api/status` | Returns Gateway readiness and process-local `runtimeMetrics`: run, invocation and tool counts, total duration in milliseconds and failures. Aggregates reset on restart. |
| `GET /api/capabilities` | Reports the active Mock tool surface and Control Plane Only profile. |

Quick chat example (no `model`, `role`, `content`, or history-revision header):

```bash
curl -sS -X POST http://127.0.0.1:4317/api/bots/demo-bot/chat \
  -H "Authorization: Bearer $QORKBOT_CLIENT_KEY" \
  -H "Content-Type: application/json" \
  -d '{"message":"你好，请介绍一下你自己。","requestId":"demo-001","stream":false}'
```

Successful response:

```json
{"botId":"demo-bot","runId":"…","status":"completed","reply":"你好！我是……"}
```

Set `"stream": true` for QorkBot SSE events: `reply.delta` carries `{botId,runId,text}`. A tool turn ends with `reply.segment` carrying `{botId,runId,segmentId,text,toolNames,toolCalls}`; subsequent deltas belong to a new segment. `reply.tool` carries `{botId,runId,toolCallId,name,status}` after tool processing. `reply.completed` carries the final `{botId,runId,status,reply}`, and `reply.failed` carries a readable error object. Completed tool turns and their statuses are included in message history. Disconnecting does not cancel the durable Run; use `POST /api/runs/:id/stop` to cancel it.

Keep the original request ID to reconnect with `GatewayClient.resumeChat({ botId, requestId, signal, onDelta, onSegment, onToolStatus })`. The snapshot starts at the current segment; load message history for earlier committed segments. The snapshot is transient and is unavailable after a Gateway restart; the Run's durable state and committed messages remain authoritative.

While a Run awaits approval, the chat connection stays open and sends SSE comment heartbeats. Approval or denial resumes the Run; the stream ends on settlement. Non-streaming chat also waits for settlement. Clients can inspect pending approvals separately.

Chat and message requests may send `parts` instead of, or in addition to, `message`. Each part is text or an image, audio, video, or file with an inline base64 source or URL. The Gateway stores that content as a structured envelope and forwards supported media to the model adapter. Plugin tools are separate: `web.search`, `web.fetch`, `media.read`, `skill.list`, `skill.read`, configured MCP tools, and host terminal tools `terminal.open`, `terminal.write`, `terminal.read`, `terminal.interrupt`, `terminal.close`, and `terminal.list`. `web.search` is published by the `web-search` plugin and returns structured titles, URLs, and snippets from a configured local endpoint or the enabled default engines (Baidu, Bing, 360, Google, Yahoo, and DuckDuckGo), including mobile-page fallbacks where needed and relevance ordering after merge. If every enabled engine is blocked or unreachable, the tool returns `status: "unavailable"` with an empty result set instead of raising a protocol error. `web.fetch` follows a bounded number of HTTP redirects, returns a structured page extract for HTML, returns image, audio, or video responses as media parts, and returns ordinary fetch failures as `{ ok: false, error }` tool results. `media.read` returns workspace image, audio, video, or other non-text files as structured parts. When sandboxed Bash writes binary media to stdout, the tool result keeps a short text summary and the original bytes as media parts. Host terminals run `bash`, `powershell`, or `cmd` on the machine. `terminal.read` returns output after a cursor and can wait briefly for new output. The sandboxed `bash` tool runs the project shell engine inside the existing Bubblewrap sandbox. `bash.open`, `bash.write`, `bash.read`, `bash.interrupt`, and `bash.close` keep a sandboxed session open so the agent can read output while a command is still running and interrupt it. Skill directories load `SKILL.md` documents, publish `skill.list` and `skill.read`, and inject the skill catalog into the model context. MCP servers use stdio JSON-RPC and expose tools as `mcp.<server>.<tool>`, including text, image, audio, video, and resource content. A Bot permission profile must set the tool name or `plugins: true` before the model can call them. Bash process mode and sandboxed Bash sessions share the host network unless `tools.bashNetwork` is `none`.

Configure plugin tools under `tools.plugins` and Bash networking under `tools.bashNetwork`:

```yaml
tools:
  mode: sandboxed_read
  bashNetwork: full
  plugins:
    search:
      enabled: true
      endpoint: http://127.0.0.1:8080/search
    fetch:
      enabled: true
      allowPrivateNetwork: false
    skills:
      directories:
        - ./skills
    mcpServers:
      - name: echo
        command: node
        args: ["./mcp-echo-server.mjs"]
```

Message request bodies, Principal scopes, Public Events, and SSE control payloads are defined in `packages/gateway-contracts/`. The public wire compatibility and versioning rules are documented in [Client Protocol Compatibility](compatibility.md). The simple chat API owns the Gateway Admission details; callers may supply a stable `requestId` for safe retries. The low-level messages API continues to expose explicit concurrency control. Provider protocol conversion remains internal to the Gateway and is selected from the Bot's configured route.

Approvals are durable. The approver Principal and decision are recorded; a repeated matching decision by the same Principal is idempotent. Approval expiry runs automatically from the persisted deadline, including after process recovery. An approved request is consumed together with its tool execution intent; a denied, expired, cancelled, or policy-revoked request cannot execute. This route currently covers the Gateway's explicitly supported Mock tool surface; it does not create or start a native Execution.

The initial `@qorkbot/sdk` package lives in `packages/sdk/` and uses the Fetch API, so it can be used from modern Node.js and browser clients:

```ts
import { GatewayClient, GatewayCursorResetError } from '@qorkbot/sdk';

const client = new GatewayClient({ baseUrl: 'http://127.0.0.1:4317', apiKey });
const bots = await client.listBots();
const bot = await client.getBot(bots[0]!.id);
const reply = await client.chat({ botId: bot.id, message: 'Hello' });
console.log(reply.reply);
// `chat()` always sends `"stream": false` and waits for the JSON `{botId,runId,status,reply}` body.
```

For clients that need to queue work and inspect the Run separately, use the lower-level Admission method:

```ts
const run = await client.sendMessage({
  botId: bot.id,
  message: 'Hello',
  requestId: crypto.randomUUID(),
});
const currentRun = await client.getRun(run.runId);
```

`chat()` supports both reply modes. With `stream: false` it posts the completed JSON mode and parses the final reply. With `stream: true` it requests `text/event-stream`, calls `onDelta` for each `reply.delta`, resolves with the committed `reply.completed` response, and maps `reply.failed` to `GatewayRequestError`. A stream that ends without `reply.completed` raises `GatewayProtocolError`; callers must treat received deltas as provisional until completion. `sendMessage` retries transient network failures and HTTP 429/502/503/504 using the same idempotency key. If the caller omits the key, the SDK generates one for this call. The `events(botId, { cursor, signal })` async iterator reconnects with `Last-Event-ID` and suppresses duplicate IDs. If a restore changed the Data Epoch, it raises `GatewayCursorResetError`; reload messages and start a new stream without the old cursor.

```ts
try {
  for await (const event of client.events(bot.id, { signal })) {
    console.log(event.type, event.payload);
  }
} catch (error) {
  if (error instanceof GatewayCursorResetError) {
    const messages = await client.getMessages(bot.id);
    // Rebuild the displayed conversation, then reconnect without the expired cursor.
  } else {
    throw error;
  }
}
```

The lightweight product CLI uses that SDK. Keep the scoped Client API key in the process environment and run these commands from the project root:

```bash
export QORKBOT_URL=http://127.0.0.1:4317
export QORKBOT_CLIENT_KEY='…'
pnpm client bots
pnpm client messages demo-bot
pnpm client send demo-bot 12 request-001 'Continue the current task.'
pnpm client run <run-id>
pnpm client watch demo-bot
```

Use `pnpm client stop <run-id>` to request cancellation. `pnpm client watch` reloads authoritative message history if the Gateway reports a Data Epoch reset. Admin operations remain on the separate `pnpm admin` Unix Socket CLI.

The React client in `apps/web` uses this SDK and enables streamed chat by default, with a browser-local “流式输出” switch that can be turned off to use the complete JSON reply. In streamed mode, provisional assistant text follows `reply.delta`; `reply.completed` replaces it with the committed reply and the client refreshes authoritative history. Vite proxies `/api` to the Gateway because the Client API does not send CORS headers. The client lists Bots, reads the selected Bot's messages and context usage, and submits text plus inline attachments. It does not select a Bot automatically: the sidebar is the Bot selector, and the main area shows a Bot-required gate until the user selects or creates one. A sidebar settings dialog exposes the supported Gateway management areas through a loopback-only development bridge for Bot, model gateway, automation, credential, and operations routes; see `apps/web/README.md`. Pairing, VNC, and Host admin APIs are not part of this Gateway.

`chat()` also observes a Run that is waiting for human approval. The wait is bounded by `approvalWaitMs` (default 30 minutes, 1 second to 1 day); when it elapses the call raises `GatewayRequestError` with code `approval_wait_timeout` instead of polling forever. The Run itself keeps waiting, so a later `getChatResult` or a fresh stream can pick up the decided reply.

Not yet implemented: approver CLI helpers, pagination cursors, and the full Admin API beyond its current Bot, key, secret, model-routing, usage, memory, and Job routes. The SDK provides `listToolApprovals` and `decideToolApproval`.


## OpenAI-compatible errors

Requests under /v1/ use the OpenAI error envelope, including unsupported paths and failures raised by backup maintenance or Restore Quarantine:

```json
{
  "error": {
    "message": "The Gateway is in restore quarantine.",
    "type": "server_error",
    "param": null,
    "code": "restore_quarantine_active"
  }
}
```

The HTTP status remains authoritative. Error types distinguish authentication_error (401), permission_error (403), rate_limit_error (429), server_error (5xx), and invalid_request_error for other 4xx responses. Streaming failures after headers are sent use an SSE error event followed by [DONE].
