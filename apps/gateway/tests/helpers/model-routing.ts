import type { GatewayStore } from '../../src/modules/store/sqlite-store.js';
import type { StorageWriteCommandQueue } from '../../src/modules/store/storage-write-command-queue.js';
import {
  ModelRoutingCatalog,
  type AdapterProtocol,
  type ChannelInput,
  type ChannelModelInput,
  type ModelCapability,
  type RoutingPolicyInput,
} from '../../src/modules/model/routing-catalog.js';

/** Synchronous fixture facade. Production code must use registered storage commands. */
export class TestModelRoutingCatalog extends ModelRoutingCatalog {
  constructor(
    private readonly testStore: GatewayStore,
    now: () => number = Date.now,
    random: () => number = Math.random,
    audit?: ConstructorParameters<typeof ModelRoutingCatalog>[3],
    storageWrites?: StorageWriteCommandQueue,
  ) {
    super(testStore, now, random, audit, storageWrites);
  }

  ensureBootstrap(protocol: AdapterProtocol, upstreamModelId: string, credentialRef: string | null = null): void {
    const channelId = 'bootstrap-' + protocol;
    this.testStore.transaction((database) => {
      if (!database.prepare("SELECT 1 FROM logical_models WHERE id='default'").get()) {
        this.createLogicalModelInTransaction(database, {
          id: 'default', displayName: 'Default Model', requiredCapabilities: ['text', 'streaming'],
        });
      }
      const current = database.prepare('SELECT current_revision FROM channels WHERE id=?').get(channelId) as { current_revision: number } | undefined;
      if (!current) {
        this.createChannelInTransaction(database, { id: channelId, name: 'Default Channel', protocol, priority: 0, credentialRef });
      }
      const revision = Number(database.prepare('SELECT current_revision FROM channels WHERE id=?').get(channelId)?.current_revision);
      database.prepare('UPDATE channels SET priority=0 WHERE id=?').run(channelId);
      const mapping = database.prepare('SELECT 1 FROM channel_models WHERE channel_id=? AND channel_revision=? AND logical_model_id=?')
        .get(channelId, revision, 'default');
      if (!mapping) {
        this.putChannelModelInTransaction(database, {
          channelId, logicalModelId: 'default', upstreamModelId,
          capabilities: { supported: ['text', 'streaming', 'tools'] },
        });
      }
    });
  }

  syncConfiguredProvider(input: Parameters<ModelRoutingCatalog['syncConfiguredProviderInTransaction']>[1]): void {
    this.testStore.transaction((database) => this.syncConfiguredProviderInTransaction(database, input));
  }

  disableMissingConfiguredProviders(activeIds: readonly string[]): void {
    this.testStore.transaction((database) => this.disableMissingConfiguredProvidersInTransaction(database, activeIds));
  }

  createLogicalModel(input: { id: string; displayName: string; requiredCapabilities?: ModelCapability[]; enabled?: boolean }): void {
    this.testStore.transaction((database) => this.createLogicalModelInTransaction(database, input));
  }

  createChannel(input: ChannelInput): number {
    return this.testStore.transaction((database) => this.createChannelInTransaction(database, input));
  }

  reviseChannel(channelId: string, expectedRevision: number, input: Omit<ChannelInput, 'id'>): number {
    return this.testStore.transaction((database) => this.reviseChannelInTransaction(database, channelId, expectedRevision, input));
  }

  putChannelModel(input: ChannelModelInput): string {
    return this.testStore.transaction((database) => this.putChannelModelInTransaction(database, input));
  }

  setPolicy(logicalModelId: string, input: RoutingPolicyInput): void {
    this.testStore.transaction((database) => this.setPolicyInTransaction(database, logicalModelId, input));
  }
}
