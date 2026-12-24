import type { Plugin } from 'cordis';
import type { GatewayContext } from '../kernel/context.js';
import { registerWebSearchPluginApi } from '../modules/plugins/web-search-api.js';
import { readWebSearchSettings } from '../modules/plugins/web-search-settings.js';
import { createSearchTool } from '../modules/plugins/web-tools.js';

export const webSearchPlugin: Plugin.Function<GatewayContext> = (ctx) => {
  const search = ctx.gatewayConfig.tools.plugins?.search;
  const registered = ctx.gatewayConfig.tools.mode !== 'disabled' && search?.enabled !== false;
  if (registered) {
    ctx.pluginTools.register(createSearchTool(
      search?.endpoint,
      () => readWebSearchSettings(ctx.store).engines,
    ));
  }
  const unregisterApi = registerWebSearchPluginApi(ctx.pluginApis, {
    store: ctx.store,
    writes: ctx.modelWrites,
  });
  ctx.on('dispose', unregisterApi);
  ctx.gatewayLogger.info({
    event: 'gateway.plugin.loaded',
    plugin: 'web-search',
    toolRegistered: registered,
  }, 'Web search plugin is ready');
};

webSearchPlugin.inject = ['gatewayConfig', 'gatewayLogger', 'store', 'modelWrites', 'pluginApis', 'pluginTools'];
