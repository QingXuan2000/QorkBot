import type { Plugin } from 'cordis';
import type { GatewayContext } from '../kernel/context.js';
import { AgentLoop } from '../modules/runtime/agent-loop.js';
import { RecoveryGate } from '../modules/recovery/recovery-gate.js';

export const agentLoopPlugin: Plugin.Function<GatewayContext> = (ctx) => {
  ctx.set('agentLoop', new AgentLoop(ctx.store, ctx.botRuntime, ctx.modelInvocations, ctx.tools, ctx.modelWrites, Date.now,
    32, 64, 3, 60_000, new RecoveryGate(ctx.store, Date.now, ctx.modelWrites, undefined, false), ctx.nativeReadExecutor, ctx.gatewayConfig.tools.mode, ctx.nativeMutationExecutor, ctx.pluginTools, ctx.gatewayLogger));
  ctx.gatewayLogger.info({ event: 'gateway.plugin.loaded', plugin: 'agent-loop' }, 'Agent Loop is ready');
};
agentLoopPlugin.inject = ['store', 'botRuntime', 'modelInvocations', 'tools', 'modelWrites', 'nativeReadExecutor', 'nativeMutationExecutor', 'gatewayConfig', 'gatewayLogger', 'pluginTools'];
