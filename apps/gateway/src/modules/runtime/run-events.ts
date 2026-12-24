export type RunStreamEvent =
  | { type: 'text'; text: string }
  | { type: 'segment'; invocationId: string }
  | { type: 'tool'; toolCallId: string }
  | { type: 'status'; status: string };

/** Ephemeral projections only. Durable run and approval state remains in the store. */
export class RunEvents {
  private readonly listeners = new Map<string, Set<(event: RunStreamEvent) => void>>();
  private readonly text = new Map<string, string | null>();
  // Bound the transient replay buffer independently of the durable history.
  private static readonly maxReplayCharacters = 1_048_576;
  snapshot(runId: string): string | null { return this.text.get(runId) ?? (this.text.has(runId) ? null : ''); }
  clear(runId: string) { this.text.delete(runId); }
  subscribe(runId: string, listener: (event: RunStreamEvent) => void) {
    const group = this.listeners.get(runId) ?? new Set();
    group.add(listener);
    this.listeners.set(runId, group);
    return () => {
      group.delete(listener);
      if (!group.size) this.listeners.delete(runId);
    };
  }
  publish(runId: string, event: RunStreamEvent) {
    if (event.type === 'text') {
      const previous = this.text.get(runId);
      if (previous !== null) {
        const next = (previous ?? '') + event.text;
        this.text.set(runId, next.length <= RunEvents.maxReplayCharacters ? next : null);
      }
    } else if (event.type === 'segment') this.text.delete(runId);
    for (const listener of this.listeners.get(runId) ?? []) {
      try { listener(event); } catch { /* Observers cannot change execution. */ }
    }
  }
}
