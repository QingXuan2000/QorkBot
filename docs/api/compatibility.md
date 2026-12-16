# Client Protocol Compatibility

The public HTTP and SSE contracts are defined in `packages/gateway-contracts/` and are consumed by Gateway and SDK from the same package. A change to a public response or event must update its contract, fixture, and Gateway/SDK compatibility test together.

## Compatibility rules

- Additive optional response fields and new domain event types are backward compatible. Consumers must ignore unknown response fields and handle unknown event types using the event's common envelope.
- Removing or renaming a field, changing a field's type or meaning, changing cursor syntax, or changing the meaning/order guarantees of an existing event is breaking.
- Breaking changes require a versioned API path or an explicit protocol version negotiation before rollout. The current `/api/*` surface has no negotiated alternate version, so it must retain its current wire contract.
- Event delivery is at least once. Consumers deduplicate by `(dataEpoch, eventId)` and treat `event.type` and the SSE `event` field as the same event name.
- A `data_epoch:event_id` cursor is scoped to one Data Epoch. A reset invalidates the cursor; clients reload authoritative history and reconnect without the old cursor.
- Reserved SSE control events are `cursor`, `reset`, and `authorization_revoked`. They are transport controls, not persisted domain events. A `cursor` frame advances the reconnect point; `reset` requires a history reload; `authorization_revoked` ends the stream.
- Malformed event envelopes or a mismatch between the SSE ID/name and JSON payload are protocol errors. Clients must not silently skip them or advance their cursor.

## SSE fixtures

The SDK wire fixtures under `packages/sdk/tests/fixtures/sse/` cover a persisted event, cursor checkpoint, epoch reset, and authorization revocation. Keep them representative of the Gateway framing in `apps/gateway/src/modules/api/http-access.ts`.

## HTTP response fixtures

The SDK fixtures under `packages/sdk/tests/fixtures/http/` define the current Bot, message, admission, Run summary, and stop response shapes. The Gateway API integration test validates its real responses against the same `gateway-contracts` guards, including persisted SSE events. Admission `RunReference` and `PublicRun` are separate contracts: `POST /messages` returns the former, while `GET /runs/{id}` returns the latter.

## Provider request fixtures

The Gateway fixture `apps/gateway/tests/fixtures/protocol/anthropic-messages-request.json` pins the normalized Anthropic Messages request body produced from a QMP request, including system instructions, tool calls, and tool results. Update the fixture and adapter test together when intentionally changing this provider wire mapping. It contains no credentials or live user data.
