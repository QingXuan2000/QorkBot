import type { Plugin } from 'cordis';
import type { GatewayContext } from '../kernel/context.js';
import { createMockTools } from '../modules/execution/mock-tools.js';
import { resolveToolCapabilities } from '../modules/execution/capabilities.js';

export const toolsPlugin: Plugin.Function<GatewayContext> = (ctx) => {
  ctx.set('tools', createMockTools());
  const capabilities = resolveToolCapabilities(ctx.gatewayConfig);
  ctx.gatewayLogger.info(
    { event: 'gateway.plugin.loaded', plugin: 'tools', configuredMode: ctx.gatewayConfig.tools.mode,
      advertisedTools: capabilities.tools.map((tool) => tool.name) },
    'Gateway tool capabilities are configured; Native execution still passes its startup verification gate',
  );
};
toolsPlugin.inject = ['gatewayLogger', 'gatewayConfig'];
