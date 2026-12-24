import type { Plugin } from 'cordis';
import type { GatewayContext } from '../kernel/context.js';
import { BotRuntime } from '../modules/runtime/bot-runtime.js';
import { assertBotHasNoUnresolvedExecutions, assertRunExecutionSettlementSafe } from '../modules/execution/settlement-safety.js';

export const runtimePlugin: Plugin.Function<GatewayContext> = (ctx) => {
  const runtime = new BotRuntime(ctx.store, {
    authorizeAdministrator: ctx.administratorAuthorizer,
    isSystemAvailable: ctx.systemAvailability,
    createAvailabilitySnapshot: ctx.createAvailabilitySnapshot,
    tryReserveStorage: (db, runId) => ctx.runStorageCapacity.tryReserve(db, runId),
    assertSettlementSafe: assertRunExecutionSettlementSafe,
    assertNoUnresolvedRecovery: assertBotHasNoUnresolvedExecutions,
    audit: (db, principalId, action, decision, payload, botId) => {
      db.prepare('INSERT INTO audit_log(principal_id,bot_id,action,decision,payload,created_at) VALUES (?,?,?,?,?,?)')
        .run(principalId, botId ?? null, action, decision, JSON.stringify(payload), Date.now());
    },
  });
  ctx.set('botRuntime', runtime);
  ctx.gatewayLogger.info({ event: 'gateway.plugin.loaded', plugin: 'runtime' }, 'Gateway runtime is ready');
};
runtimePlugin.inject = ['store', 'administratorAuthorizer', 'systemAvailability', 'createAvailabilitySnapshot', 'runStorageCapacity', 'storageWriteProcessor', 'gatewayLogger'];

