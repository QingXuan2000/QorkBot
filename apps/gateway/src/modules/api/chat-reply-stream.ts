import type { ClientResponse } from './client-transport.js';
import type { AgentLoop } from '../runtime/agent-loop.js';
import type { GatewayStore } from '../store/sqlite-store.js';
import { BoundedSseResponseWriter } from './sse-response-writer.js';
import { HttpError } from './client-authorization.js';

type Row = Record<string, unknown>;
type Completion = { status: string; content: string; failureCode?: 'context_limit_exceeded' };

export async function streamChatReply(input: {
  response: ClientResponse; botId: string; runId: string; store: GatewayStore; agentLoop: AgentLoop;
  waitForChatRun: (botId: string, runId: string, disconnected: () => boolean) => Promise<void>;
  completionResult: (runId: string) => Completion;
  completionFailure: (result: Completion) => { code: string; message: string };
}): Promise<void> {
  const { response, botId, runId, store, agentLoop, waitForChatRun, completionResult, completionFailure } = input;
  const snapshot = agentLoop.runTextSnapshot(runId);
  if (snapshot === null) throw new HttpError(409, 'reply_snapshot_unavailable');
  response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' });
  response.flushHeaders();
  const writer = new BoundedSseResponseWriter(response);
  let streamedReply = snapshot;
  if (snapshot) writer.write(`event: reply.delta\ndata: ${JSON.stringify({ botId, runId, text: snapshot })}\n\n`);
  const unsubscribe = agentLoop.subscribeRunEvents(runId, event => {
    if (event.type === 'text') {
      streamedReply += event.text;
      writer.write(`event: reply.delta\ndata: ${JSON.stringify({ botId, runId, text: event.text })}\n\n`);
    } else if (event.type === 'segment') {
      const segment = store.read((db) => ({
        text: String(db.prepare("SELECT content FROM messages WHERE model_invocation_id=? AND role='assistant' LIMIT 1").get(event.invocationId)?.content ?? ''),
        toolCalls: (db.prepare('SELECT id,tool_name AS name,status FROM tool_calls WHERE invocation_id=? ORDER BY ordinal').all(event.invocationId) as Row[])
          .map((row) => ({ id: String(row.id), name: String(row.name), status: String(row.status) })),
      }));
      writer.write(`event: reply.segment\ndata: ${JSON.stringify({ botId, runId, segmentId: event.invocationId, ...segment, toolNames: segment.toolCalls.map(tool => tool.name) })}\n\n`);
      streamedReply = '';
    } else if (event.type === 'status') {
      // Run status is delivered through the durable Bot event stream.
      return;
    } else {
      const tool = store.read((db) => db.prepare('SELECT id,tool_name AS name,status FROM tool_calls WHERE id=? AND run_id=?')
        .get(event.toolCallId, runId)) as Row | undefined;
      if (tool) writer.write(`event: reply.tool\ndata: ${JSON.stringify({ botId, runId, toolCallId: event.toolCallId, name: tool.name, status: tool.status })}\n\n`);
    }
  });
  // Approval may take minutes. Keep the stream alive while the Run is paused.
  const heartbeat = setInterval(() => writer.write(': keepalive\n\n'), 15_000);
  heartbeat.unref();
  try { await waitForChatRun(botId, runId, () => response.destroyed); }
  finally { clearInterval(heartbeat); unsubscribe(); }
  if (response.destroyed) return;
  const result = completionResult(runId);
  if (result.status !== 'completed') {
    const failure = completionFailure(result);
    writer.write(`event: reply.failed\ndata: ${JSON.stringify({ botId, runId: runId, status: result.status, error: { code: failure.code, message: failure.message } })}\n\n`);
  } else {
    if (result.content.startsWith(streamedReply)) {
      const tail = result.content.slice(streamedReply.length);
      if (tail) writer.write(`event: reply.delta\ndata: ${JSON.stringify({ botId, runId: runId, text: tail })}\n\n`);
    }
    writer.write(`event: reply.completed\ndata: ${JSON.stringify({ botId, runId: runId, status: 'completed', reply: result.content })}\n\n`);
  }
  await writer.end();
}
