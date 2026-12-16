import { ModelEventSchema, type ModelEvent, type ModelRequest, type ModelUsage } from '../protocol/index.js';

export class MockProtocolAdapter {
  readonly id = 'mock';
  readonly version = '1';

  constructor(private readonly now: () => number = Date.now, private readonly chunkSize = 32) {
    if (!Number.isSafeInteger(chunkSize) || chunkSize < 1) throw new RangeError('Mock stream chunk size must be a positive integer.');
  }

  async *stream(request: ModelRequest, signal?: AbortSignal): AsyncIterable<ModelEvent> {
    signal?.throwIfAborted();
    const unsupported = request.messages.flatMap((message) => message.content)
      .find((part) => part.type !== 'text' && part.type !== 'tool_call' && part.type !== 'tool_result' && part.type !== 'refusal');
    if (unsupported) {
      yield this.#event(request, 1, {
        type: 'response.failed',
        error: {
          category: 'unsupported_capability',
          code: 'mock_content_unsupported',
          message: 'The Mock adapter only accepts text and tool protocol content.',
          retryable: false,
        },
      });
      return;
    }

    const lastUser = [...request.messages].reverse().find((message) => message.role === 'user');
    const input = lastUser?.content.filter((part) => part.type === 'text').map((part) => part.text).join('') ?? '';
    const text = 'Mock response: ' + (input.trim() || '(empty input)');
    let sequence = 1;
    const responseId = request.invocationId + ':response';
    const messageId = request.invocationId + ':message';
    const partId = request.invocationId + ':text';
    yield this.#event(request, sequence++, { type: 'response.started', responseId });
    yield this.#event(request, sequence++, { type: 'content.started', partId, partType: 'text' });
    for (let offset = 0; offset < text.length; offset += this.chunkSize) {
      signal?.throwIfAborted();
      yield this.#event(request, sequence++, { type: 'text.delta', partId, text: text.slice(offset, offset + this.chunkSize) });
    }
    const usage: ModelUsage = { inputTokens: 0, outputTokens: 0, source: 'estimated', completeness: 'complete' };
    yield this.#event(request, sequence++, { type: 'usage.updated', usage });
    yield this.#event(request, sequence, {
      type: 'response.completed',
      response: {
        requestId: request.requestId,
        invocationId: request.invocationId,
        model: request.model,
        message: { id: messageId, role: 'assistant', content: [{ type: 'text', text }] },
        finishReason: 'stop',
        usage,
      },
    });
  }

  #event(request: ModelRequest, sequence: number, event: Record<string, unknown>): ModelEvent {
    return ModelEventSchema.parse({ ...event, invocationId: request.invocationId, sequence, timestamp: this.now() });
  }
}
