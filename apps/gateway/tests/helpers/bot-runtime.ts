import type { GatewayStore } from '../../src/modules/store/sqlite-store.js';
import { BotRuntime, type AdmissionInput, type BotRuntimeOptions, type ClaimResult, type RunReference } from '../../src/modules/runtime/bot-runtime.js';

type SettlementInput = {
  runId: string;
  target: 'completed' | 'failed' | 'aborted' | 'abandoned';
  finalContent?: string;
  administratorPrincipalId?: string;
};

/** Synchronous write conveniences for focused database tests only. */
export class TestBotRuntime extends BotRuntime {
  constructor(private readonly testStore: GatewayStore, options: BotRuntimeOptions) {
    super(testStore, options);
  }
  admitMessage(input: AdmissionInput): RunReference {
    return this.testStore.transaction((database) => this.admitMessageInTransaction(database, input));
  }
  claimNext(botId: string): ClaimResult | undefined {
    return this.testStore.transaction((database) => this.claimNextInTransaction(database, botId));
  }
  requestCancellation(runId: string, reason = 'requested'): void {
    this.testStore.transaction((database) => this.requestCancellationInTransaction(database, runId, reason));
  }
  settleRun(input: SettlementInput): void {
    this.testStore.transaction((database) => this.settleRunInTransaction(database, input));
  }
  admitScheduledOccurrence(input: Parameters<BotRuntime['admitScheduledOccurrenceInTransaction']>[1]) {
    return this.testStore.transaction((database) => this.admitScheduledOccurrenceInTransaction(database, input));
  }
  skipMissedJobOccurrence(input: Parameters<BotRuntime['skipMissedJobOccurrenceInTransaction']>[1]): boolean {
    return this.testStore.transaction((database) => this.skipMissedJobOccurrenceInTransaction(database, input));
  }
  resetContext(principalId: string, botId: string): number {
    return this.testStore.transaction((database) => this.resetContextInTransaction(database, principalId, botId));
  }
  pauseBot(principalId: string, botId: string): void {
    this.testStore.transaction((database) => this.setLifecycleInTransaction(database, principalId, botId, 'paused'));
  }
  resumeBot(principalId: string, botId: string): void {
    this.testStore.transaction((database) => this.setLifecycleInTransaction(database, principalId, botId, 'enabled'));
  }
  updateHeartbeat(principalId: string, botId: string, expectedRevision: number,
    update: Parameters<BotRuntime['updateHeartbeatInTransaction']>[4]): Record<string, unknown> {
    this.testStore.transaction((database) => this.updateHeartbeatInTransaction(database, principalId, botId, expectedRevision, update));
    return this.getHeartbeat(principalId, botId);
  }
  putMemory(principalId: string, input: Parameters<BotRuntime['putMemoryInTransaction']>[2] & { botId: string }): number {
    return this.testStore.transaction((database) => this.putMemoryInTransaction(database, principalId, input));
  }
  putGlobalMemory(principalId: string, input: Omit<Parameters<BotRuntime['putMemoryInTransaction']>[2], 'botId'>): number {
    return this.testStore.transaction((database) => this.putMemoryInTransaction(database, principalId, input));
  }
  reviseMemory(principalId: string, input: Parameters<BotRuntime['reviseMemoryInTransaction']>[2]): Record<string, unknown> {
    return this.testStore.transaction((database) => this.reviseMemoryInTransaction(database, principalId, input));
  }
  updateIntervalJob(principalId: string, jobId: string, expectedRevision: number,
    update: Parameters<BotRuntime['updateIntervalJobInTransaction']>[4]): Record<string, unknown> {
    this.testStore.transaction((database) => this.updateIntervalJobInTransaction(database, principalId, jobId, expectedRevision, update));
    return this.getJob(principalId, jobId);
  }
  createBot(principalId: string, input: Parameters<BotRuntime['createBotInTransaction']>[2]) {
    const botId = this.testStore.transaction((database) => this.createBotInTransaction(database, principalId, input));
    return this.getBot(botId);
  }
  updateBotConfiguration(principalId: string, botId: string, expectedConfigRevision: number,
    update: Parameters<BotRuntime['updateBotConfigurationInTransaction']>[4]) {
    this.testStore.transaction((database) => this.updateBotConfigurationInTransaction(database, principalId, botId, expectedConfigRevision, update));
    return this.getBot(botId);
  }
  beginDeleteBot(principalId: string, botId: string): void {
    this.testStore.transaction((database) => this.beginDeleteBotInTransaction(database, principalId, botId));
  }
  completeDeleteBot(principalId: string, botId: string, workspaceCleanupComplete: boolean): void {
    this.testStore.transaction((database) => this.completeDeleteBotInTransaction(database, principalId, botId, workspaceCleanupComplete));
  }
}
