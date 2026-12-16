import type { Plugin } from 'cordis';
import type { GatewayContext } from '../kernel/context.js';
import { IntervalScheduler } from '../modules/runtime/scheduler.js';

export const schedulerPlugin: Plugin.Function<GatewayContext> = (ctx) => {
  ctx.set('scheduler', new IntervalScheduler(ctx.store, ctx.agentLoop, ctx.modelWrites, ctx.gatewayLogger));
  ctx.gatewayLogger.info({ event: 'gateway.plugin.loaded', plugin: 'scheduler' }, 'Persistent interval Scheduler is ready');
};
schedulerPlugin.inject = ['store', 'agentLoop', 'modelWrites', 'gatewayLogger'];
