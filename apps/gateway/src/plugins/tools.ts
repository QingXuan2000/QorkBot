import type { Plugin } from 'cordis';
import { dirname } from 'node:path';
import type { GatewayContext } from '../kernel/context.js';
import { createMockTools } from '../modules/execution/mock-tools.js';
import { resolveToolCapabilities } from '../modules/execution/capabilities.js';
import { PluginToolRegistry } from '../modules/plugins/tool-registry.js';
import { createFetchTool } from '../modules/plugins/web-tools.js';
import { createSkillTools, loadSkills } from '../modules/plugins/skill-tools.js';
import { connectMcpServer } from '../modules/plugins/mcp-client.js';
import { memoryTools } from '../modules/plugins/memory-tools.js';
import { agentControlTools } from '../modules/plugins/agent-control-tools.js';
import { scheduleTool } from '../modules/plugins/schedule-tools.js';
import { createSystemShellTool } from '../modules/plugins/system-shell.js';

export const toolsPlugin: Plugin.Function<GatewayContext> = async (ctx) => {
  ctx.set('tools', createMockTools());
  const registry = new PluginToolRegistry();
  const plugins = ctx.gatewayConfig.tools.plugins;
  const toolsEnabled = ctx.gatewayConfig.tools.mode !== 'disabled';
  if (toolsEnabled && plugins?.fetch?.enabled !== false) registry.register(createFetchTool(plugins?.fetch?.allowPrivateNetwork === true));
  if (toolsEnabled) for (const tool of memoryTools()) registry.register(tool);
  if (toolsEnabled) for (const tool of agentControlTools()) registry.register(tool);
  if (toolsEnabled) registry.register(scheduleTool());
  const shellFilesystem = ctx.gatewayConfig.tools.shellFilesystem;
  if (toolsEnabled) registry.register(createSystemShellTool(
    () => ctx.gatewayConfig.tools.mode === 'sandboxed_mutation', shellFilesystem === 'host'));
  if (toolsEnabled && shellFilesystem === 'host') {
    ctx.gatewayLogger.warn(
      { event: 'gateway.tools.shell.host_filesystem_enabled' },
      'Shell tool is configured with full access to the local filesystem',
    );
  }
  const skillDirectories = plugins?.skills?.directories ?? [];
  const approvedSkills = new Set(plugins?.skills?.approved_sha256 ?? []);
  const skills = toolsEnabled ? (await loadSkills(skillDirectories, dirname(ctx.gatewayConfig.configPath ?? process.cwd())))
    .filter(skill => approvedSkills.has(skill.sha256)) : [];
  if (skillDirectories.length > 0) {
    if (skills.length) for (const tool of createSkillTools(skills)) registry.register(tool);
  }
  const closers: Array<() => void> = [];
  for (const server of toolsEnabled ? plugins?.mcpServers ?? [] : []) {
    try {
      const connected = await connectMcpServer(server, ctx.startupSignal);
      for (const tool of connected.tools) registry.register(tool);
      closers.push(connected.close);
    } catch (error) {
      ctx.gatewayLogger.warn({ event: 'gateway.plugin.mcp.failed', server: server.name,
        error: error instanceof Error ? error.message : 'mcp_connect_failed' }, 'MCP server was not registered');
    }
  }
  ctx.set('pluginTools', registry);
  ctx.startupSignal.addEventListener('abort', () => {
    for (const close of closers) close();
  }, { once: true });
  const capabilities = resolveToolCapabilities(ctx.gatewayConfig);
  ctx.gatewayLogger.info(
    { event: 'gateway.plugin.loaded', plugin: 'tools', configuredMode: ctx.gatewayConfig.tools.mode,
      shellFilesystem,
      advertisedTools: [...capabilities.tools.map((tool) => tool.name), ...registry.descriptors().map((tool) => tool.name)] },
    'Gateway tool capabilities are configured; Native execution still passes its startup verification gate',
  );
};
toolsPlugin.inject = ['gatewayLogger', 'gatewayConfig', 'startupSignal'];
