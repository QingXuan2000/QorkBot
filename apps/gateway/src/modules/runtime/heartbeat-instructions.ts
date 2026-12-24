import { loadHeartbeatGuidance } from '../workspace/bot-workspace.js';

/** Gateway-owned safety policy. HEARTBEAT.md guidance is always placed before this immutable policy. */
export const HEARTBEAT_INSTRUCTION = `## Heartbeat
Review the current conversation and memory for changes, unfinished work, or blockers related to the user's existing goals. Use authorized read-only tools when needed to verify a relevant change.

Do not invent work or create files for the heartbeat. Previous heartbeat notifications and Gateway accounting alerts are operational records, not user tasks. Do not repeat or attempt to resolve them. If nothing in the user's goals merits attention, reply with exactly HEARTBEAT_OK. Otherwise, briefly report the evidence and the next useful action.`;

export const HEARTBEAT_READ_TOOLS = ['read', 'glob', 'grep', 'memory_read'] as const;

/** Guidance for interactive turns while the Bot's heartbeat is enabled. */
export function heartbeatCapabilityPrompt(intervalMs: number): string {
  return `## Heartbeat capability
This Bot has a Gateway-managed heartbeat enabled every ${intervalMs / 1000} seconds. The Gateway can run a background check without an open browser or active conversation. It reviews existing goals and may publish findings to the Bot conversation; a check with no findings is silent.

When the user asks about the next heartbeat, acknowledge this capability accurately. A heartbeat is not a guaranteed one-time reminder. If the user wants a reminder, clarify its content and timing when missing. Use the schedule tool only if it is available and the user authorizes a recurring task; it does not create one-time jobs. Never claim a reminder was scheduled or will be delivered without a successful authorized operation.`;
}

/** Combine user-authored HEARTBEAT.md guidance with the Gateway-owned no-op and safety policy. */
export function renderHeartbeatInstruction(guidance?: string): string {
  const custom = guidance?.trim().slice(0, 8_192);
  return custom
    ? `## Heartbeat workspace guidance\n${custom}\n\n${HEARTBEAT_INSTRUCTION}`
    : HEARTBEAT_INSTRUCTION;
}

/** Load bounded user guidance from the Bot root. The fixed policy is appended by admission. */
export async function readHeartbeatInstructions(workspacePath: string): Promise<string> {
  return await loadHeartbeatGuidance(workspacePath) ?? '';
}
