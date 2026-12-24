import type { GatewayStore } from '../store/sqlite-store.js';
import type { WorkerPool } from '../../worker/pool.js';
import type { StorageWriteCommandQueue } from '../store/storage-write-command-queue.js';
import { NativeReadExecutor, type NativeMutationResult, type NativeReadInput } from './native-read-executor.js';
import type { ControlPlaneCapacityProtection } from '../ops/control-plane-capacity-protection.js';
import type { WorkspaceUsageService } from '../ops/workspace-usage.js';
import type { WorkspaceProjectQuotaVerifier } from '../ops/workspace-project-quota.js';

/** Mutation execution remains unpublished until writable Sandbox and Bot workspace quota gates pass. */
export class NativeMutationExecutor {
  readonly supportsAuthorizationMerge = true;
  private readonly execution: NativeReadExecutor;

  constructor(private readonly store: GatewayStore, dataDirectory: string, workerPool: WorkerPool, modelWrites: StorageWriteCommandQueue,
    private readonly capacityProtection: ControlPlaneCapacityProtection,
    private readonly workspaceUsage: WorkspaceUsageService,
    private readonly projectQuota: WorkspaceProjectQuotaVerifier) {
    this.execution = new NativeReadExecutor(store, dataDirectory, workerPool, modelWrites);
  }

  /** Mutation tools are advertised only after every enabled Bot has a verified hard-quota binding. */
  async verifyEnabledWorkspaceQuotas(): Promise<{
    verified: boolean;
    checkedBotCount: number;
    failedBotIds: string[];
  }> {
    const targets = this.store.read((db) => db.prepare(`SELECT id AS botId,workspace_path AS workspacePath
      FROM bots WHERE lifecycle_status='enabled' ORDER BY id`).all()) as { botId: string; workspacePath: string }[];
    return this.projectQuota.verifyMany(targets, 65_536);
  }

  /** Recheck a Bot created or enabled after Gateway startup before exposing mutation tools to its model. */
  async verifyBotWorkspaceQuota(botId: string): Promise<boolean> {
    const target = this.store.read((db) => db.prepare(`SELECT id AS botId,workspace_path AS workspacePath
      FROM bots WHERE id=? AND lifecycle_status='enabled'`).get(botId)) as { botId: string; workspacePath: string } | undefined;
    return Boolean(target && await this.projectQuota.verify(target.botId, target.workspacePath, 65_536));
  }

  async execute(input: NativeReadInput): Promise<NativeMutationResult> {
    const request = this.executionWorkspaceRequest(input.toolCallId);
    if (!request) throw new Error('native_mutation_workspace_capacity_unavailable');
    if (!await this.projectQuota.verify(request.botId, request.workspacePath, request.maximumTemporaryGrowthBytes)) {
      throw new Error('native_mutation_workspace_quota_unavailable');
    }
    if (!await this.workspaceUsage.ensureMutationHeadroom(request.botId, request.maximumTemporaryGrowthBytes)) {
      throw new Error('native_mutation_workspace_capacity_unavailable');
    }
    const capacity = await this.capacityProtection.ensureProtection();
    if (capacity.status !== 'protected') throw new Error('native_mutation_capacity_unavailable');
    return this.execution.executeMutation(input);
  }

  private executionWorkspaceRequest(toolCallId: string): { botId: string; workspacePath: string; maximumTemporaryGrowthBytes: number } | undefined {
    const row = this.store.read((db) => db.prepare('SELECT t.bot_id AS botId,t.tool_name AS toolName,t.arguments,b.workspace_path AS workspacePath FROM tool_calls t JOIN bots b ON b.id=t.bot_id WHERE t.id=?')
      .get(toolCallId) as { botId: string; toolName: string; arguments: string; workspacePath: string } | undefined);
    if (!row || typeof row.workspacePath !== 'string') return undefined;
    try {
      if (row.toolName === 'edit') return { botId: row.botId, workspacePath: row.workspacePath, maximumTemporaryGrowthBytes: 65_536 };
      const arguments_ = JSON.parse(row.arguments) as { content?: unknown };
      if (typeof arguments_.content !== 'string') return undefined;
      const maximumTemporaryGrowthBytes = Buffer.byteLength(arguments_.content, 'utf8');
      if (maximumTemporaryGrowthBytes > 65_536) return undefined;
      return { botId: row.botId, workspacePath: row.workspacePath, maximumTemporaryGrowthBytes };
    } catch { return undefined; }
  }
}
