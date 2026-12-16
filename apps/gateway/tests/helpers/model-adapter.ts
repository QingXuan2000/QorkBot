import type { CanonicalModelAdapter } from '../../src/modules/model/service.js';
import type { JsonValue, ModelEvent, ModelRequest, ModelUsage } from '../../src/modules/model/protocol/index.js';

export type FixtureStep =
  | { type: 'text'; text: string }
  | { type: 'tool'; id: string; name: string; arguments: Record<string, JsonValue> }
  | { type: 'usage'; usage: ModelUsage }
  | { type: 'complete' };

export function scriptedAdapter(
  id: string,
  script: (request: ModelRequest, signal?: AbortSignal) => AsyncIterable<FixtureStep>,
): CanonicalModelAdapter {
  return {
    id: 'test:' + id,
    version: '1',
    async *stream(request, signal) {
      let sequence = 1;
      let text = '';
      let usage: ModelUsage | undefined;
      const calls: Array<{ id: string; name: string; arguments: Record<string, JsonValue> }> = [];
      const emit = (event: Record<string, unknown>): ModelEvent => ({
        ...event, invocationId: request.invocationId, sequence: sequence++, timestamp: Date.now(),
      } as ModelEvent);
      yield emit({ type: 'response.started', responseId: request.invocationId + ':fixture' });
      for await (const step of script(request, signal)) {
        if (step.type === 'text') {
          text += step.text;
          yield emit({ type: 'text.delta', partId: request.invocationId + ':text', text: step.text });
        } else if (step.type === 'tool') {
          const call = { id: step.id, name: step.name, arguments: step.arguments };
          calls.push(call);
          yield emit({ type: 'tool_call.completed', call });
        } else if (step.type === 'usage') {
          usage = step.usage;
          yield emit({ type: 'usage.updated', usage });
        } else if (step.type === 'complete') {
          yield emit({
            type: 'response.completed',
            response: {
              requestId: request.requestId, invocationId: request.invocationId, model: request.model,
              message: {
                id: request.invocationId + ':message', role: 'assistant',
                content: [...(text ? [{ type: 'text' as const, text }] : []), ...calls.map((call) => ({ type: 'tool_call' as const, call }))],
              },
              finishReason: calls.length ? 'tool_calls' : 'stop',
              ...(usage ? { usage } : {}),
            },
          });
        }
      }
    },
  };
}

export const fixtureUsage: ModelUsage = {
  inputTokens: 2, outputTokens: 2, totalTokens: 4, source: 'provider', completeness: 'complete',
};
