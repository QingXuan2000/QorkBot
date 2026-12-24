import type { ToolCapabilityDescriptor } from '../execution/capabilities.js';

export interface PluginToolContext {
  botId: string;
  runId: string;
  workspacePath: string;
  signal: AbortSignal;
}

export interface PluginTool {
  descriptor: ToolCapabilityDescriptor;
  risk?: 'read' | 'policy' | 'approval';
  validate(args: Record<string, unknown>): boolean;
  execute(args: Record<string, unknown>, context: PluginToolContext): Promise<unknown>;
}

export type RegisteredPluginTool = PluginTool & { risk: 'read' | 'policy' | 'approval' };

/** Runtime registry for tools contributed by gateway plugins. */
export class PluginToolRegistry {
  readonly #tools = new Map<string, RegisteredPluginTool>();

  register(tool: PluginTool): void {
    // Only the Agent tool surface can be registered. Host terminals and live
    // shell sessions must never become model-callable through this registry.
    if (!['web.search', 'web.fetch', 'memory_read', 'memory_write', 'skill.list', 'skill.read', 'todo', 'ask_user', 'task', 'shell', 'schedule'].includes(tool.descriptor.name)
      && !tool.descriptor.name.startsWith('mcp.')) throw new Error('unsupported_agent_tool:' + tool.descriptor.name);
    if (this.#tools.has(tool.descriptor.name)) throw new Error('plugin_tool_already_registered:' + tool.descriptor.name);
    // New plugins require approval unless they explicitly declare a lower risk.
    this.#tools.set(tool.descriptor.name, { ...tool, risk: tool.risk ?? 'approval' });
  }

  get(name: string): RegisteredPluginTool | undefined {
    return this.#tools.get(name);
  }

  descriptors(): ToolCapabilityDescriptor[] {
    return [...this.#tools.values()].map((tool) => ({
      ...tool.descriptor,
      parameters: structuredClone(tool.descriptor.parameters),
    }));
  }

}
