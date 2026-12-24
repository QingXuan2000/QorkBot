import type { Plugin } from 'cordis';
import type { GatewayContext } from '../kernel/context.js';
import { ReadinessService } from '../modules/core/readiness.js';
import { PluginApiRegistry } from '../modules/api/plugin-api-registry.js';
import { protocolForApiMode } from '../config.js';

export const corePlugin: Plugin.Function<GatewayContext> = (ctx) => {
  ctx.set('readiness', new ReadinessService(protocolForApiMode(ctx.gatewayConfig.providers[ctx.gatewayConfig.default_provider]!.api_mode)));
  ctx.set('pluginApis', new PluginApiRegistry());
  ctx.gatewayLogger.info({ event: 'gateway.plugin.loaded', plugin: 'core' }, 'Gateway plugin loaded');
};
corePlugin.inject = ['gatewayLogger', 'gatewayConfig'];
