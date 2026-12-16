# Client API (A6)

The local HTTP listener implements the initial Client API routes from [Gateway architecture §61.1](../architecture/gateway.md#611-client-api). Every `/api/*` request requires `Authorization: Bearer <api-key>`. Health probes remain unauthenticated. The key is SHA-256 hashed before matching `api_keys.key_hash`; key plaintext is neither stored nor included in logs or responses.

The active Principal must have a `user` or `service` type and a strict scope object:

```json
{
  "roles": ["client"],
  "botIds": ["bot-id-authorized-for-this-principal"]
}
```

The Client API accepts the `client` role. Bot routes require an exact ID in `botIds`; wildcard access is not supported. `admin` and `operator` privileges do not grant Client HTTP access. Approval routes use a separate `approver` role and the same exact Bot scope.

Implemented routes:

| Method and path | Behavior |
| --- | --- |
| `GET /api/bots` | Lists authorized Bots without workspace paths. |
| `GET /api/bots/:id` | Returns an authorized Bot summary. |
| `POST /api/bots/:id/chat` | QorkBot-native synchronous chat. Accepts `{"message":"...","requestId":"optional-stable-id"}` and returns `{botId,runId,status,reply}`. Bot selection comes from `:id`; the Gateway reads the current history revision and applies Admission internally. A repeated `requestId` plus identical message replays the same Run; reusing it for different text returns HTTP 409. |
| `POST /api/bots/:id/messages` | Low-level asynchronous Admission API. Accepts `{message,requestId?,expectedHistoryRevision?}` and returns a Run reference immediately. The revision is optional; the Gateway resolves it and retries a concurrent revision conflict. Supply a stable `requestId` to safely replay a request. |
| `GET /api/bots/:id/approvals` | Lists pending tool approvals, including the tool name, arguments, request digest, and deadline. Requires `approver` role and Bot scope. |
| `POST /api/bots/:id/approvals/:approvalId` | Resolves a pending approval with `{"decision":"approve"}` or `{"decision":"deny"}`. Rechecks Run ownership, request digest, deadline, and current permission policy in the decision transaction. |
| `GET /api/bots/:id/messages` | Lists public messages only. |
| `GET /api/bots/:id/runs` | Lists the latest 100 Runs for the authorized Bot. |
| `GET /api/bots/:id/events` | Replays committed Bot events using a `data_epoch:event_id` cursor, then tails committed events; scope is rechecked while streaming. |
| `GET /api/runs/:id` | Returns a Run summary after checking its Bot scope. |
| `POST /api/runs/:id/stop` | Persists a cancellation request for an authorized Run. |
| `GET /api/status` | Returns Gateway readiness and configured Provider mode. |
| `GET /api/capabilities` | Reports the active Mock tool surface and Control Plane Only profile. |

Quick chat example (no `model`, `role`, `content`, or history-revision header):

```bash
curl -sS -X POST http://127.0.0.1:4317/api/bots/demo-bot/chat \
  -H "Authorization: Bearer $QORKBOT_CLIENT_KEY" \
  -H "Content-Type: application/json" \
  -d '{"message":"你好，请介绍一下你自己。","requestId":"demo-001"}'
```

Successful response:

```json
{"botId":"demo-bot","runId":"…","status":"completed","reply":"你好！我是……"}
```

Set `"stream": true` for QorkBot SSE events: `reply.delta` carries `{botId,runId,text}`, `reply.completed` carries the final `{botId,runId,status,reply}`, and `reply.failed` carries a readable error object. Disconnecting does not cancel the durable Run; use `POST /api/runs/:id/stop` to cancel it.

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

`sendMessage` retries transient network failures and HTTP 429/502/503/504 using the same idempotency key. If the caller omits the key, the SDK generates one for this call. The `events(botId, { cursor, signal })` async iterator reconnects with `Last-Event-ID` and suppresses duplicate IDs. If a restore changed the Data Epoch, it raises `GatewayCursorResetError`; reload messages and start a new stream without the old cursor.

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

Not yet implemented: approver SDK/CLI helpers, pagination cursors, native Execution approval and startup authorization, the full Admin API beyond its current Bot, key, secret, model-routing, usage, memory, and Job routes, and the Web client.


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
