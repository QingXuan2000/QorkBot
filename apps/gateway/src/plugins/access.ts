import type { Plugin } from 'cordis';
import type { GatewayContext } from '../kernel/context.js';
import { HttpAccess } from '../modules/api/http-access.js';

export const accessPlugin: Plugin.Function<GatewayContext> = (ctx) => {
  const access = new HttpAccess(ctx.gatewayConfig, ctx.gatewayLogger, ctx.readiness, ctx.store, ctx.botRuntime, ctx.agentLoop, ctx.modelWrites,
    ctx.pluginTools.descriptors().map(tool => tool.name));
  ctx.set('access', access);
  ctx.on('dispose', () => {
    void access.close();
  });
  ctx.gatewayLogger.info({ event: 'gateway.plugin.loaded', plugin: 'access' }, 'Gateway plugin loaded');
};
accessPlugin.inject = ['gatewayConfig', 'gatewayLogger', 'readiness', 'store', 'storageWriteProcessor', 'botRuntime', 'agentLoop', 'modelWrites', 'pluginTools'];
