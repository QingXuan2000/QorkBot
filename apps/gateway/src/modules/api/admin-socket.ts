import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, readFile, readdir, realpath, rm, stat, statfs, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { createServer, createConnection, type Server, type Socket } from 'node:net';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Logger } from 'pino';
import { z } from 'zod';
import { isBotAvatarColor, isBotAvatarShape } from '@qorkbot/gateway-contracts';
import type { GatewayConfig } from '../../config.js';
import { RuntimeConflictError, RuntimeNotFoundError, type BotRuntime, type RunReference } from '../runtime/bot-runtime.js';
import type { GatewayStore } from '../store/sqlite-store.js';
import { ModelRoutingPolicyError } from '../model/routing-catalog.js';
import type { ModelRoutingCatalog, AdapterProtocol, ModelCapability, ChannelInput, ChannelModelInput, RoutingPolicyInput } from '../model/routing-catalog.js';
import type { ModelPricing, ModelPricingCatalog } from '../model/pricing-catalog.js';
import { isStorageWriteError, type StorageWriteCommandQueue } from '../store/storage-write-command-queue.js';
import type { AgentLoop } from '../runtime/agent-loop.js';
import type { ReadinessService } from '../core/readiness.js';
import type { IntervalScheduler } from '../runtime/scheduler.js';
import { parseCron } from '../runtime/cron-schedule.js';
import { AlertConflictError, AlertNotFoundError, type PersistentAlertService } from '../ops/alerts.js';
import { BudgetReconciliationService, UsageReconciliationConflictError, UsageReconciliationNotFoundError } from '../ops/budget-reconciliation.js';
import type { QuiescentBackupService } from '../ops/backup.js';
import { cleanupRestorePreviousPaths, clearRestoreState, readCompletedRestoreState, readRestoreState } from '../ops/restore-state.js';
import { planBackupRetention, pruneBackupArchive } from '../ops/backup-retention.js';
import { resolveToolCapabilities } from '../execution/capabilities.js';
import { decideToolPermission, type PermissionMode, type PermissionDecision } from '../execution/tool-permission-engine.js';
import { readToolModeSettings, saveToolModeSettings, toolModes } from './tool-mode-settings.js';
import type { WorkspaceUsageService } from '../ops/workspace-usage.js';
import type { WalMaintenanceService } from '../ops/wal-maintenance.js';
import type { EventRetentionService } from '../ops/event-retention.js';
import type { RunStorageCapacityService } from '../ops/run-storage-capacity.js';
import { observeNativeResources } from '../ops/native-resource-inventory.js';
import { classifyDataFilesystemFreeBytes, criticalFreeBytes, warningFreeBytes } from '../ops/storage-policy.js';
import type { PluginToolRegistry } from '../plugins/tool-registry.js';
import { AdminStorageCommandError } from './admin-disposition-storage-commands.js';
import { ExecutionReceiptSpool, ReceiptSpoolError } from '../execution/receipt-spool.js';
import { importExecutionRecoveryHandoff } from '../execution/recovery-handoff.js';
import { retainedWorkspaceHasUnresolvedExecutions } from '../execution/settlement-safety.js';
import { isSafeWorkspaceRoot } from '../execution/path-policy.js';
import { RecoveryReviewCommandError } from '../recovery/recovery-gate.js';
import type { PluginApiRegistry } from './plugin-api-registry.js';
import { initializeBotWorkspace, resolveBotWorkDirectory } from '../workspace/bot-workspace.js';

type Row = Record<string, unknown>;
export const localAdministratorPrincipalId = 'local-admin';
const maxFrameBytes = 65_536;
const json = (value: unknown): string => JSON.stringify(value);
function parseRunReference(value: unknown): RunReference {
  if (!value || typeof value !== 'object') throw new Error('runtime_manual_job_admission_ack_invalid');
  const result = value as Record<string, unknown>;
  if (typeof result.runId !== 'string' || typeof result.botId !== 'string'
    || !Number.isSafeInteger(result.admissionSequence) || Number(result.admissionSequence) < 1
    || typeof result.status !== 'string' || typeof result.replayed !== 'boolean') {
    throw new Error('runtime_manual_job_admission_ack_invalid');
  }
  return result as unknown as RunReference;
}
function isCommandError(value: unknown, code: string): boolean {
  return Boolean(value && typeof value === 'object' && 'error' in value && (value as { error?: unknown }).error === code);
}
function adminStorageFailure(error: unknown): { status: number; code: string } | undefined {
  if (error instanceof AdminStorageCommandError || error instanceof RecoveryReviewCommandError) return error;
  if (!isStorageWriteError(error, AdminStorageCommandError.name) && !isStorageWriteError(error, RecoveryReviewCommandError.name)) return undefined;
  const remote = error as Error & { remoteErrorStatus?: unknown; remoteErrorCode?: unknown };
  return Number.isSafeInteger(remote.remoteErrorStatus) && typeof remote.remoteErrorCode === 'string'
    ? { status: Number(remote.remoteErrorStatus), code: remote.remoteErrorCode }
    : undefined;
}

interface AdminRequest { method?: unknown; path?: unknown; body?: unknown }
interface PermissionToolDescriptor {
  name: string;
  description: string;
  kind: 'builtin' | 'plugin' | 'capability';
  defaults?: Record<PermissionMode, Record<string, PermissionDecision>>;
}
class AdminRequestError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

export class AdminSocket {
  #restartHandler: (() => void) | undefined;
  #restartRequested = false;
  setRestartHandler(handler: (() => void) | undefined): void { this.#restartHandler = handler; }
  #mutationTail: Promise<unknown> = Promise.resolve();
  readonly socketPath: string;
  #server: Server | undefined;
  #inode: { dev: number; ino: number } | undefined;
  #backupRetentionActive = false;
  #restoreResumeActive = false;
  #drainActive = false;

  constructor(
    private readonly config: GatewayConfig,
    private readonly logger: Logger,
    private readonly store: GatewayStore,
    private readonly runtime: BotRuntime,
    private readonly authorizeAdministrator: (principalId: string) => void,
    _modelRouting: ModelRoutingCatalog,
    private readonly modelPricing: ModelPricingCatalog,
    private readonly modelWrites: StorageWriteCommandQueue,
    private readonly agentLoop: AgentLoop,
    private readonly receiptSpool: ExecutionReceiptSpool,
    private readonly readiness: ReadinessService,
    private readonly scheduler: IntervalScheduler,
    private readonly persistentAlerts: PersistentAlertService,
    private readonly budgetReconciliation: BudgetReconciliationService,
    private readonly workspaceUsage: WorkspaceUsageService,
    private readonly walMaintenance: WalMaintenanceService,
    private readonly runStorageCapacity: RunStorageCapacityService,
    private readonly eventRetention: EventRetentionService,
    private readonly quiescentBackup: QuiescentBackupService,
    private readonly verifyRestoreCapabilities: () => Promise<string[]>,
    private readonly pluginTools: PluginToolRegistry,
    private readonly pluginApis: PluginApiRegistry,
  ) {
    this.socketPath = join(config.dataDir, 'admin', 'control.sock');
    if (Buffer.byteLength(this.socketPath) > 100) throw new Error('Admin Unix Socket path exceeds the Linux socket path limit.');
  }

  async start(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.#server?.listening) return;
    const socketDirectory = dirname(this.socketPath);
    await mkdir(socketDirectory, { recursive: true, mode: 0o700 });
    const directoryInfo = await lstat(socketDirectory);
    if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink()) throw new Error('Admin Socket directory must be a real directory.');
    await chmod(socketDirectory, 0o700);
    await this.modelWrites.submitCommand('admin.local_administrator.ensure', { now: Date.now() });
    await this.#removeStaleSocket();

    const server = createServer({ allowHalfOpen: true }, (socket) => this.#accept(socket));
    this.#server = server;
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        server.off('error', onError);
        server.off('listening', onListening);
        signal?.removeEventListener('abort', onAbort);
      };
      const onError = (error: Error) => { cleanup(); reject(error); };
      const onListening = () => { cleanup(); resolve(); };
      const onAbort = () => {
        cleanup();
        const error = signal?.reason instanceof Error ? signal.reason : new Error('Admin Socket startup was interrupted.');
        if (server.listening) server.close(() => reject(error));
        else server.once('error', () => reject(error));
      };
      server.once('error', onError);
      server.once('listening', onListening);
      signal?.addEventListener('abort', onAbort, { once: true });
      server.listen(this.socketPath);
      if (signal?.aborted) onAbort();
    });
    const info = await lstat(this.socketPath);
    if (!info.isSocket()) throw new Error('Admin Socket path did not resolve to a Unix socket after listen.');
    this.#inode = { dev: info.dev, ino: info.ino };
    await chmod(this.socketPath, 0o600);
    this.logger.info({ event: 'gateway.admin_socket.listening', socketPath: this.socketPath }, 'Admin Unix Socket is listening');
  }

  #accept(socket: Socket): void {
    socket.setTimeout(300_000, () => socket.destroy());
    socket.setNoDelay(true);
    socket.on('error', (error) => this.logger.debug({ event: 'gateway.admin_socket.client_error', err: error }, 'Admin Socket client disconnected with an error'));
    let data = '';
    let handled = false;
    socket.on('data', (chunk) => {
      if (handled) return;
      data += chunk.toString('utf8');
      if (Buffer.byteLength(data) > maxFrameBytes) {
        handled = true;
        socket.end(json({ error: 'request_too_large' }) + '\n');
        return;
      }
      const boundary = data.indexOf('\n');
      if (boundary < 0) return;
      handled = true;
      const frame = data.slice(0, boundary).trim();
      if (data.slice(boundary + 1).trim()) {
        socket.end(json({ error: 'one_request_per_connection' }) + '\n');
        return;
      }
      void this.#dispatchFrame(frame).then(
        (result) => this.#replySuccess(socket, result),
        (error: unknown) => {
          const storageFailure = adminStorageFailure(error);
          const fallbackStatus = isStorageWriteError(error, RuntimeConflictError.name) || isStorageWriteError(error, AlertConflictError.name) || isStorageWriteError(error, UsageReconciliationConflictError.name) ? 409
            : isStorageWriteError(error, RuntimeNotFoundError.name) || isStorageWriteError(error, AlertNotFoundError.name) || isStorageWriteError(error, UsageReconciliationNotFoundError.name) ? 404 : 500;
          const status = (error instanceof AdminRequestError ? error.status : storageFailure?.status) ?? fallbackStatus;
          const fallbackCode = isStorageWriteError(error, 'UnsettledExecutionError') ? 'unresolved_execution'
            : isStorageWriteError(error, RuntimeConflictError.name) || isStorageWriteError(error, AlertConflictError.name) || isStorageWriteError(error, UsageReconciliationConflictError.name) ? 'conflict'
            : isStorageWriteError(error, RuntimeNotFoundError.name) || isStorageWriteError(error, AlertNotFoundError.name) || isStorageWriteError(error, UsageReconciliationNotFoundError.name) ? 'not_found' : 'internal_error';
          const code = (error instanceof AdminRequestError ? error.code : storageFailure?.code) ?? fallbackCode;
          if (status >= 500) this.logger.error({ event: 'gateway.admin_socket.request_failed', err: error }, 'Admin Socket request failed');
          socket.end(json({ ok: false, error: code }) + '\n');
        },
      );
    });
    socket.on('end', () => {
      if (handled || !data.trim()) return;
      handled = true;
      void this.#dispatchFrame(data.trim()).then(
        (result) => this.#replySuccess(socket, result),
        (error: unknown) => {
          const storageFailure = adminStorageFailure(error);
          const fallbackCode = isStorageWriteError(error, 'UnsettledExecutionError') ? 'unresolved_execution'
            : isStorageWriteError(error, RuntimeConflictError.name) || isStorageWriteError(error, AlertConflictError.name) || isStorageWriteError(error, UsageReconciliationConflictError.name) ? 'conflict'
            : isStorageWriteError(error, RuntimeNotFoundError.name) || isStorageWriteError(error, AlertNotFoundError.name) || isStorageWriteError(error, UsageReconciliationNotFoundError.name) ? 'not_found' : 'internal_error';
          const code = (error instanceof AdminRequestError ? error.code : storageFailure?.code) ?? fallbackCode;
          socket.end(json({ ok: false, error: code }) + '\n');
        },
      );
    });
  }

  #replySuccess(socket: Socket, result: unknown): void {
    try {
      const response = json({ ok: true, result }) + '\n';
      socket.end(response);
    }
    catch (error) {
      this.logger.error({ event: 'gateway.admin_socket.reply_failed', err: error }, 'Admin Socket response could not be encoded');
      socket.end(json({ ok: false, error: 'internal_error' }) + '\n');
    }
  }

  async #dispatchFrame(frame: string): Promise<unknown> {
    // Serialize administrative mutations, including filesystem maintenance.
    let method: unknown;
    try { method = (JSON.parse(frame) as AdminRequest).method; } catch { return this.#handleFrame(frame); }
    if (method === 'GET') return this.#handleFrame(frame);
    const result = this.#mutationTail.then(() => this.#handleFrame(frame));
    this.#mutationTail = result.catch(() => undefined);
    return result;
  }

  async #handleFrame(frame: string): Promise<unknown> {
    let request: AdminRequest;
    try { request = JSON.parse(frame) as AdminRequest; }
    catch { throw new AdminRequestError(400, 'invalid_json'); }
    if (!request || typeof request !== 'object' || typeof request.method !== 'string' || typeof request.path !== 'string') {
      throw new AdminRequestError(400, 'invalid_request');
    }
    try { this.authorizeAdministrator(localAdministratorPrincipalId); }
    catch { throw new AdminRequestError(403, 'forbidden'); }
    const method = request.method.toUpperCase();
    const path = request.path;
    const body = request.body;
    const activeBackupIntent = await this.quiescentBackup.getIntent();
    const restoreState = await readRestoreState(this.config.dataDir);
    const allowedDuringRestore = method === 'GET' && (path === '/api/ops/status' || path === '/api/ops/restore/runs')
      || method === 'GET' && path === '/api/ops/recovery/reviews'
      || method === 'POST' && (path === '/api/ops/restore/resolve-run' || path === '/api/ops/restore/resume');
    if (restoreState && !allowedDuringRestore) {
      throw new AdminRequestError(409, 'restore_quarantine_active');
    }
    const allowedDuringBackup = method === 'GET' && path === '/api/ops/status'
      || method === 'POST' && path === '/api/ops/backup/recover' && !this.quiescentBackup.isActive;
    if (activeBackupIntent && !allowedDuringBackup) throw new AdminRequestError(409, 'backup_maintenance_active');

    const pluginApi = await this.pluginApis.dispatch({ method, path, body });
    if (pluginApi.matched) {
      if (!pluginApi.ok) throw new AdminRequestError(pluginApi.status, pluginApi.code);
      return pluginApi.result;
    }

    if (method === 'POST' && path === '/api/ops/restart') {
      if (!this.#restartHandler) throw new AdminRequestError(503, 'gateway_restart_unavailable');
      if (this.#restartRequested) throw new AdminRequestError(409, 'gateway_restart_pending');
      await this.#audit('gateway.restart', 'requested', {});
      this.#restartRequested = true;
      const restart = this.#restartHandler;
      setTimeout(restart, 250);
      return { restarting: true };
    }

    if (method === 'GET' && path === '/api/ops/status') {
      return this.#operationsStatus();
    }
    if (path === '/api/settings/tool-mode' && (method === 'GET' || method === 'PATCH')) {
      try {
        if (method === 'GET') return await readToolModeSettings(this.config);
        const parsed = z.strictObject({
          mode: z.enum(toolModes), expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
        }).safeParse(body);
        if (!parsed.success) throw new AdminRequestError(400, 'invalid_tool_mode');
        return await saveToolModeSettings(this.config, parsed.data.mode, parsed.data.expectedRevision);
      } catch (error) {
        if (error instanceof AdminRequestError) throw error;
        if (error instanceof Error && error.message === 'tool_mode_config_conflict') {
          throw new AdminRequestError(409, 'tool_mode_config_conflict');
        }
        throw new AdminRequestError(503, 'tool_mode_config_unavailable');
      }
    }
    if (method === 'GET' && path === '/api/ops/receipt-spool/unresolved-temporaries') {
      return this.receiptSpool.listUnresolvedTemporaryReceipts();
    }
    if (method === 'GET' && path === '/api/ops/receipt-spool/unresolved-final') {
      return this.receiptSpool.listUnresolvedFinalReceipts();
    }
    if (method === 'GET' && path === '/api/ops/receipt-spool/quarantined-final') {
      return this.receiptSpool.listQuarantinedFinalReceipts();
    }
    if (method === 'POST' && path === '/api/ops/receipt-spool/unresolved-final/quarantine') {
      const value = this.#object(body);
      if (Object.keys(value).some((key) => !['sha256', 'reason'].includes(key))
        || typeof value.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.sha256)
        || typeof value.reason !== 'string' || value.reason.trim().length < 10 || value.reason.trim().length > 2_000) {
        throw new AdminRequestError(400, 'invalid_final_receipt_quarantine');
      }
      const sha256 = value.sha256;
      const reason = value.reason.trim();
      const action = 'receipt_spool.final.quarantine';
      await this.#audit(action, 'requested', { sha256, reason });
      let result: { sha256: string; bytes: number };
      try { result = await this.receiptSpool.quarantineUnresolvedFinalReceipt(sha256); }
      catch (error) {
        const code = error instanceof ReceiptSpoolError ? error.code : 'io_failure';
        await this.#audit(action, 'denied', { sha256, reason, errorCode: code });
        if (code === 'adoption_required' || code === 'receipt_conflict') throw new AdminRequestError(409, 'final_receipt_changed');
        throw new AdminRequestError(503, `final_receipt_quarantine_${code}`);
      }
      await this.#audit(action, 'allow', { sha256, bytes: result.bytes, reason });
      return result;
    }
    if (method === 'POST' && path === '/api/ops/receipt-spool/quarantined-final/discard') {
      const value = this.#object(body);
      if (Object.keys(value).some((key) => !['sha256', 'reason'].includes(key))
        || typeof value.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.sha256)
        || typeof value.reason !== 'string' || value.reason.trim().length < 10 || value.reason.trim().length > 2_000) {
        throw new AdminRequestError(400, 'invalid_final_receipt_discard');
      }
      const sha256 = value.sha256;
      const reason = value.reason.trim();
      const action = 'receipt_spool.final.discard';
      await this.#audit(action, 'requested', { sha256, reason });
      let result: { sha256: string; bytes: number };
      try { result = await this.receiptSpool.discardQuarantinedFinalReceipt(sha256); }
      catch (error) {
        const code = error instanceof ReceiptSpoolError ? error.code : 'io_failure';
        await this.#audit(action, 'denied', { sha256, reason, errorCode: code });
        if (code === 'adoption_required' || code === 'receipt_conflict') throw new AdminRequestError(409, 'quarantined_final_receipt_changed');
        throw new AdminRequestError(503, `final_receipt_discard_${code}`);
      }
      await this.#audit(action, 'allow', { sha256, bytes: result.bytes, reason });
      return result;
    }
    if (method === 'GET' && path === '/api/ops/receipt-spool/quarantined-temporaries') {
      return this.receiptSpool.listQuarantinedTemporaryReceipts();
    }
    if (method === 'POST' && path === '/api/ops/receipt-spool/unresolved-temporaries/quarantine') {
      const value = this.#object(body);
      if (Object.keys(value).some((key) => !['sha256', 'reason'].includes(key))
        || typeof value.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.sha256)
        || typeof value.reason !== 'string' || value.reason.trim().length < 10 || value.reason.trim().length > 2_000) {
        throw new AdminRequestError(400, 'invalid_receipt_temp_quarantine');
      }
      const sha256 = value.sha256;
      const reason = value.reason.trim();
      const action = 'receipt_spool.temporary.quarantine';
      await this.#audit(action, 'requested', { sha256, reason });
      let result: { sha256: string; bytes: number };
      try { result = await this.receiptSpool.quarantineUnresolvedTemporaryReceipt(sha256); }
      catch (error) {
        const code = error instanceof ReceiptSpoolError ? error.code : 'io_failure';
        await this.#audit(action, 'denied', { sha256, reason, errorCode: code });
        if (code === 'adoption_required' || code === 'receipt_conflict') throw new AdminRequestError(409, 'receipt_temp_changed');
        throw new AdminRequestError(503, `receipt_temp_quarantine_${code}`);
      }
      await this.#audit(action, 'allow', { sha256, bytes: result.bytes, reason });
      return result;
    }
    if (method === 'POST' && path === '/api/ops/receipt-spool/quarantined-temporaries/discard') {
      const value = this.#object(body);
      if (Object.keys(value).some((key) => !['sha256', 'reason'].includes(key))
        || typeof value.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.sha256)
        || typeof value.reason !== 'string' || value.reason.trim().length < 10 || value.reason.trim().length > 2_000) {
        throw new AdminRequestError(400, 'invalid_receipt_temp_discard');
      }
      const sha256 = value.sha256;
      const reason = value.reason.trim();
      const action = 'receipt_spool.temporary.discard';
      await this.#audit(action, 'requested', { sha256, reason });
      let result: { sha256: string; bytes: number };
      try { result = await this.receiptSpool.discardQuarantinedTemporaryReceipt(sha256); }
      catch (error) {
        const code = error instanceof ReceiptSpoolError ? error.code : 'io_failure';
        await this.#audit(action, 'denied', { sha256, reason, errorCode: code });
        if (code === 'adoption_required' || code === 'receipt_conflict') throw new AdminRequestError(409, 'quarantined_receipt_temp_changed');
        throw new AdminRequestError(503, `receipt_temp_discard_${code}`);
      }
      await this.#audit(action, 'allow', { sha256, bytes: result.bytes, reason });
      return result;
    }
    if (method === 'GET' && path.startsWith('/api/ops/backups/retention?')) {
      const url = new URL(path, 'http://admin.local');
      const keys = [...url.searchParams.keys()];
      const backupRoot = url.searchParams.get('root');
      if (url.pathname !== '/api/ops/backups/retention' || keys.some((key) => key !== 'root')
        || new Set(keys).size !== keys.length || !backupRoot || !isAbsolute(backupRoot)) {
        throw new AdminRequestError(400, 'invalid_backup_retention_query');
      }
      const retention = this.config.retention ?? { enabled: true, backups: { keep_last: 7 } };
      if (!retention.enabled) throw new AdminRequestError(409, 'retention_disabled');
      return planBackupRetention({ backupRoot, dataDir: this.config.dataDir,
        references: this.#backupRetentionReferences(), protectedBackupIds: this.#protectedBackupIds(), keepLast: retention.backups.keep_last });
    }
    if (method === 'POST' && path === '/api/ops/backups/retention/prune') {
      const value = this.#object(body);
      if (Object.keys(value).some((key) => !['root', 'backupId', 'reason'].includes(key))
        || typeof value.root !== 'string' || !isAbsolute(value.root)
        || typeof value.backupId !== 'string' || !/^[0-9a-f-]{36}$/i.test(value.backupId)
        || typeof value.reason !== 'string' || value.reason.trim().length < 10 || value.reason.trim().length > 2_000) {
        throw new AdminRequestError(400, 'invalid_backup_retention_request');
      }
      if (this.store.getSystemMode() !== 'paused') throw new AdminRequestError(409, 'system_must_be_paused');
      const retention = this.config.retention ?? { enabled: true, backups: { keep_last: 7 } };
      if (!retention.enabled) throw new AdminRequestError(409, 'retention_disabled');
      if (this.#backupRetentionActive) throw new AdminRequestError(409, 'backup_retention_active');
      this.#backupRetentionActive = true;
      const backupRoot = resolve(value.root);
      const backupId = value.backupId;
      const reason = value.reason.trim();
      try {
        const references = this.#backupRetentionReferences();
        const protectedBackupIds = this.#protectedBackupIds();
        const plan = await planBackupRetention({ backupRoot, dataDir: this.config.dataDir, references, protectedBackupIds, keepLast: retention.backups.keep_last });
        const candidate = plan.items.find((item) => item.backupId === backupId);
        await this.#audit('backup.retention', 'requested', {
          backupRoot, backupId, reason, disposition: candidate?.disposition ?? 'not_found', keepLast: plan.keepLast,
        });
        const result = await pruneBackupArchive({ backupRoot, dataDir: this.config.dataDir, backupId, references, protectedBackupIds, keepLast: retention.backups.keep_last });
        await this.#audit('backup.retention', 'allow', {
          ...result, reason, keepLast: plan.keepLast,
        });
        return { ...result, keepLast: plan.keepLast, nextStep: 'Re-run the retention plan before selecting another archive.' };
      } catch (error) {
        await this.#audit('backup.retention', 'denied', {
          backupRoot, backupId, reason, error: error instanceof Error ? error.message.slice(0, 500) : 'unknown',
        });
        throw error;
      } finally {
        this.#backupRetentionActive = false;
      }
    }
    if (method === 'GET' && path === '/api/ops/restore/runs') {
      if (!restoreState || restoreState.stage !== 'quarantined' || restoreState.dataEpochAfter !== this.store.getDataEpoch()) {
        throw new AdminRequestError(409, 'restore_quarantine_not_ready');
      }
      return this.store.read((database) => database.prepare(`SELECT r.id AS runId,r.bot_id AS botId,r.trigger_type AS triggerType,r.updated_at AS updatedAt,
          (SELECT COUNT(*) FROM model_invocations i WHERE i.run_id=r.id AND i.status IN ('invoking','unknown')) AS unresolvedModelInvocations,
          (SELECT COUNT(*) FROM tool_calls t WHERE t.run_id=r.id AND t.status IN ('authorized','intent_committed','executing','unknown','reconciling','manual_review')) AS unresolvedToolCalls
        FROM runs r WHERE r.status='manual_review' ORDER BY r.created_at,r.id`).all() as Row[]);
    }
    if (method === 'GET' && path === '/api/ops/recovery/reviews') {
      return this.store.read((database) => database.prepare(`SELECT id,bot_id AS botId,run_id AS runId,status,reason_code AS reasonCode,
          execution_id AS executionId,details_json AS details,opened_at AS openedAt,updated_at AS updatedAt,resolved_at AS resolvedAt
        FROM recovery_reviews ORDER BY opened_at,id`).all().map((row) => {
        const review = row as Row;
        return { ...review, details: JSON.parse(String(review.details)) as unknown };
      }));
    }
    const abandonReviewRoute = /^\/api\/ops\/recovery\/reviews\/([^/]+)\/abandon$/.exec(path);
    if (method === 'POST' && abandonReviewRoute) {
      const value = this.#object(body);
      if (Object.keys(value).some((key) => key !== 'reason') || typeof value.reason !== 'string'
        || value.reason.trim().length < 10 || value.reason.trim().length > 2_000) {
        throw new AdminRequestError(400, 'invalid_recovery_abandonment');
      }
      const reviewId = this.#decode(abandonReviewRoute[1]!);
      const reason = value.reason.trim();
      const command = await this.modelWrites.submitCommand('admin.recovery_review.abandon', {
        reviewId, reason, now: Date.now(),
      });
      return command.result;
    }
    const reconcileReviewRoute = /^\/api\/ops\/recovery\/reviews\/([^/]+)\/reconcile$/.exec(path);
    if (method === 'POST' && reconcileReviewRoute) {
      const value = this.#object(body);
      if (Object.keys(value).some((key) => key !== 'reason') || typeof value.reason !== 'string'
        || value.reason.trim().length < 10 || value.reason.trim().length > 2_000) {
        throw new AdminRequestError(400, 'invalid_recovery_reconciliation');
      }
      const reviewId = this.#decode(reconcileReviewRoute[1]!);
      const reason = value.reason.trim();
      const review = this.store.read((database) => database.prepare(`SELECT id,run_id AS runId,status,execution_id AS executionId
        FROM recovery_reviews WHERE id=?`).get(reviewId) as Row | undefined);
      if (!review) throw new AdminRequestError(404, 'recovery_review_not_found');
      if (review.status !== 'open' && review.status !== 'investigating') throw new AdminRequestError(409, 'recovery_review_not_active');
      let handoff: Awaited<ReturnType<ExecutionReceiptSpool['listRecoveryHandoffs']>>[number] | undefined;
      if (typeof review.executionId === 'string') {
        try {
          handoff = (await this.receiptSpool.listRecoveryHandoffs())
            .find((candidate) => candidate.handoff.executionId === review.executionId);
        } catch (error) {
          const code = error instanceof ReceiptSpoolError ? error.code : 'io_failure';
          throw new AdminRequestError(503, `recovery_handoff_spool_${code}`);
        }
      }

      let imported: { evidenceCount: number; receiptImported: boolean } = { evidenceCount: 0, receiptImported: false };
      if (handoff) {
        try {
          if (handoff.handoff.receipt) await this.receiptSpool.persist(handoff.handoff.receipt);
          imported = await importExecutionRecoveryHandoff(this.store, handoff, Date.now(), this.modelWrites);
        } catch (error) {
          const code = error instanceof Error && /^[a-z0-9_]{1,128}$/.test(error.message)
            ? error.message : 'recovery_handoff_import_failed';
          this.logger.warn({ event: 'gateway.recovery_review.evidence_rejected', reviewId, executionId: review.executionId, code },
            'Recovery evidence did not pass the signed handoff checks');
          throw new AdminRequestError(409, code);
        }
      }

      const result = await this.agentLoop.reconcileRecoveryReview(reviewId, reason);
      let cleanupPending = false;
      if (handoff && result.status !== 'manual_review') {
        try {
          if (imported.receiptImported) {
            await this.receiptSpool.acknowledgeAdopted(this.store, String(review.executionId), Date.now(), this.modelWrites);
          }
          await this.receiptSpool.removeRecoveryHandoff(String(review.executionId));
          await this.receiptSpool.releaseExecutionReservation(String(review.executionId));
        } catch (error) {
          cleanupPending = true;
          this.logger.warn({ event: 'gateway.recovery_review.handoff_cleanup_pending', reviewId,
            executionId: review.executionId, code: error instanceof ReceiptSpoolError ? error.code : 'io_failure' },
          'Resolved recovery handoff cleanup remains pending for startup reconciliation');
        }
      }
      return { ...result, reviewId, evidenceCount: imported.evidenceCount, receiptImported: imported.receiptImported, cleanupPending };
    }
    if (method === 'POST' && path === '/api/ops/restore/resolve-run') {
      const value = this.#object(body);
      if (Object.keys(value).some((key) => !['runId', 'action'].includes(key))
        || typeof value.runId !== 'string' || value.runId.length < 1 || value.runId.length > 128
        || value.action !== 'abandon') throw new AdminRequestError(400, 'invalid_restore_run_disposition');
      const runId = value.runId as string;
      if (!restoreState || restoreState.stage !== 'quarantined' || restoreState.dataEpochAfter !== this.store.getDataEpoch()) {
        throw new AdminRequestError(409, 'restore_quarantine_not_ready');
      }
      const command = await this.modelWrites.submitCommand('admin.restore_run.abandon', {
        runId, backupId: restoreState.backupId, now: Date.now(),
      });
      return command.result;
    }
    if (method === 'POST' && path === '/api/ops/restore/resume') {
      const value = body === undefined ? {} : this.#object(body);
      if (Object.keys(value).length) throw new AdminRequestError(400, 'invalid_restore_resume_request');
      if (!restoreState || restoreState.stage !== 'quarantined' || restoreState.dataEpochAfter !== this.store.getDataEpoch()) {
        throw new AdminRequestError(409, 'restore_quarantine_not_ready');
      }
      const unresolved = Number(this.store.read((database) => database.prepare("SELECT COUNT(*) AS count FROM runs WHERE status NOT IN ('completed','failed','aborted','abandoned')").get()?.count ?? 0));
      if (unresolved > 0) throw new AdminRequestError(409, 'restore_runs_require_disposition');
      if (this.#restoreResumeActive) throw new AdminRequestError(409, 'restore_resume_in_progress');
      this.#restoreResumeActive = true;
      try {
      const failures = await this.verifyRestoreCapabilities();
      if (failures.length) {
        this.logger.warn({ event: 'gateway.restore.capabilities_unverified', failures }, 'Restore remains quarantined');
        throw new AdminRequestError(409, 'restore_capabilities_unverified');
      }
      await this.modelWrites.submitCommand('system.mode.transition', {
        mode: 'ready',
        audit: {
          principalId: localAdministratorPrincipalId,
          action: 'restore.resume',
          decision: 'allow',
          payload: {
            backupId: restoreState.backupId,
            dataEpoch: restoreState.dataEpochAfter,
            componentCount: restoreState.completedComponents.length,
            nativeCapabilitiesRechecked: this.config.tools.mode === 'sandboxed_read' || this.config.tools.mode === 'sandboxed_mutation',
          },
        },
      });
      await clearRestoreState(this.config.dataDir, restoreState.backupId);
      this.scheduler.resume();
      this.persistentAlerts.resume();
      this.workspaceUsage.resume();
      await this.walMaintenance.resume();
      this.eventRetention.resume();
      void this.agentLoop.dispatchQueuedRuns().catch((error: unknown) => this.logger.error(
        { event: 'gateway.restore.resume_dispatch_failed', err: error }, 'Queue dispatch failed after Restore Quarantine exit',
      ));
      return { backupId: restoreState.backupId, mode: 'ready', dataEpoch: restoreState.dataEpochAfter };
      } finally { this.#restoreResumeActive = false; }
    }
    if (method === 'POST' && path === '/api/ops/restore/cleanup-previous') {
      const value = this.#object(body);
      if (Object.keys(value).some((key) => !['backupId', 'reason'].includes(key))
        || typeof value.backupId !== 'string' || !/^[0-9a-f-]{36}$/i.test(value.backupId)
        || typeof value.reason !== 'string' || value.reason.trim().length < 10 || value.reason.trim().length > 2_000) {
        throw new AdminRequestError(400, 'invalid_restore_cleanup_request');
      }
      if (this.store.getSystemMode() !== 'paused') throw new AdminRequestError(409, 'system_must_be_paused');
      if (await readRestoreState(this.config.dataDir)) throw new AdminRequestError(409, 'restore_quarantine_active');
      const backupId = value.backupId;
      const reason = value.reason.trim();
      const completed = await readCompletedRestoreState(this.config.dataDir, backupId);
      if (!completed) throw new AdminRequestError(404, 'completed_restore_not_found');
      const hasResumeAudit = this.store.read((database) => database.prepare(`SELECT 1 FROM audit_log
        WHERE action='restore.resume' AND decision='allow' AND json_extract(payload,'$.backupId')=? LIMIT 1`).get(backupId));
      if (!hasResumeAudit) throw new AdminRequestError(409, 'restore_acceptance_audit_missing');
      const candidates = completed.operations.filter((operation) => operation.hadOriginal).map((operation) => ({
        path: operation.previousPath, device: operation.originalDevice, inode: operation.originalInode,
      }));
      await this.#audit('restore.previous_cleanup', 'requested', {
        backupId, reason, candidates,
      });
      try {
        const result = await cleanupRestorePreviousPaths(this.config.dataDir, backupId);
        await this.#audit('restore.previous_cleanup', 'allow', {
          backupId, reason, removed: result.removed, alreadyAbsent: result.alreadyAbsent,
        });
        return { backupId, ...result, completedRestoreEvidenceRetained: true };
      } catch (error) {
        await this.#audit('restore.previous_cleanup', 'partial', {
          backupId, reason, candidates, error: error instanceof Error ? error.message.slice(0, 500) : 'unknown',
        });
        throw error;
      }
    }
    if (method === 'POST' && path === '/api/ops/backup') {
      if (this.#drainActive) throw new AdminRequestError(409, 'drain_in_progress');
      const value = this.#object(body);
      const allowed = new Set(['destination', 'quiesceTimeoutMs']);
      if (Object.keys(value).some((key) => !allowed.has(key)) || typeof value.destination !== 'string'
        || (value.quiesceTimeoutMs !== undefined && (!Number.isSafeInteger(value.quiesceTimeoutMs) || Number(value.quiesceTimeoutMs) < 100 || Number(value.quiesceTimeoutMs) > 120_000))) {
        throw new AdminRequestError(400, 'invalid_backup_request');
      }
      await this.#audit('backup.create', 'allow', {
        destination: value.destination,
        quiesceTimeoutMs: value.quiesceTimeoutMs ?? 30_000,
      });
      const result = await this.quiescentBackup.create(value.destination, Number(value.quiesceTimeoutMs ?? 30_000));
      await this.#audit('backup.created', 'allow', {
        backupId: result.backupId, destination: result.destination, createdAt: result.manifest.createdAt,
        schemaVersion: result.manifest.schemaVersion, dataEpoch: result.manifest.dataEpoch,
        verifiedFiles: result.verifiedFiles, totalBytes: result.totalBytes,
        manifestSha256: createHash('sha256').update(json(result.manifest)).digest('hex'),
      });
      return result;
    }
    if (method === 'POST' && path === '/api/ops/backup/recover') {
      const value = this.#object(body);
      if (Object.keys(value).some((key) => !['backupId', 'action'].includes(key))
        || typeof value.backupId !== 'string' || !/^[0-9a-f-]{36}$/i.test(value.backupId)
        || !['keep', 'discard'].includes(String(value.action))) throw new AdminRequestError(400, 'invalid_backup_recovery_request');
      const intent = await this.quiescentBackup.getIntent();
      if (!intent || intent.backupId !== value.backupId) throw new AdminRequestError(409, 'backup_intent_conflict');
      if (intent.previousSystemMode === 'ready' && this.readiness.snapshot().capabilityStatus !== 'available') {
        throw new AdminRequestError(409, 'native_capability_unavailable');
      }
      await this.#audit('backup.recover', 'allow', {
        backupId: value.backupId,
        action: value.action,
      });
      return this.quiescentBackup.resolveInterrupted(value.backupId, value.action as 'keep' | 'discard');
    }
    if (path.startsWith('/api/alerts')) {
      const url = new URL(path, 'http://admin.local');
      if (url.pathname === '/api/alerts' && method === 'GET') {
        const keys = [...url.searchParams.keys()];
        if (keys.some((key) => !['limit', 'status'].includes(key)) || new Set(keys).size !== keys.length) throw new AdminRequestError(400, 'invalid_alert_query');
        const rawLimit = url.searchParams.get('limit');
        const limit = rawLimit === null ? 100 : /^\d+$/.test(rawLimit) ? Number(rawLimit) : NaN;
        const status = url.searchParams.get('status');
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500 || status !== null && !['open', 'acknowledged', 'resolved'].includes(status)) {
          throw new AdminRequestError(400, 'invalid_alert_query');
        }
        await this.persistentAlerts.reconcile();
        return { items: this.persistentAlerts.list(limit, status as 'open' | 'acknowledged' | 'resolved' | undefined), summary: this.persistentAlerts.getSummary() };
      }
      const acknowledgeRoute = /^\/api\/alerts\/([^/]+)\/acknowledge$/.exec(url.pathname);
      if (acknowledgeRoute && method === 'POST') {
        const value = body === undefined ? {} : this.#object(body);
        if (Object.keys(value).length) throw new AdminRequestError(400, 'invalid_alert_acknowledgement');
        return this.persistentAlerts.acknowledge(this.#decode(acknowledgeRoute[1]!), localAdministratorPrincipalId);
      }
      throw new AdminRequestError(404, 'not_found');
    }
    if (method === 'POST' && path === '/api/ops/drain') {
      const value = body === undefined ? {} : this.#object(body);
      if (Object.keys(value).some((key) => key !== 'timeoutMs') || (value.timeoutMs !== undefined
        && (!Number.isSafeInteger(value.timeoutMs) || Number(value.timeoutMs) < 100 || Number(value.timeoutMs) > 120_000))) {
        throw new AdminRequestError(400, 'invalid_drain_request');
      }
      if (this.#drainActive || this.quiescentBackup.isActive) throw new AdminRequestError(409, 'maintenance_in_progress');
      this.#drainActive = true;
      const timeoutMs = Number(value.timeoutMs ?? 30_000);
      try {
        await this.modelWrites.submitCommand('system.mode.transition', { mode: 'paused' });
        this.scheduler.pause();
        await this.#audit('system.drain.request', 'allow', { timeoutMs });
        const deadline = Date.now() + timeoutMs;
        let remaining: number;
        while (true) {
          if (this.store.getSystemMode() !== 'paused') throw new AdminRequestError(409, 'drain_system_not_paused');
          remaining = Number(this.store.read((db) => db.prepare(`SELECT COUNT(*) AS n FROM runs
            WHERE status IN ('running','awaiting_approval','cancelling','recovering','manual_review')`).get()?.n ?? 0));
          if (remaining === 0 || Date.now() >= deadline) break;
          await new Promise((resolvePromise) => setTimeout(resolvePromise, Math.min(100, Math.max(1, deadline - Date.now()))));
        }
        await this.#audit('system.drain.result', remaining === 0 ? 'allow' : 'timeout', { remaining });
        return { mode: 'paused', quiescent: remaining === 0, remaining };
      } finally { this.#drainActive = false; }
    }
    if ((method === 'POST' && (path === '/api/ops/pause' || path === '/api/ops/resume'))) {
      const value = body === undefined ? {} : this.#object(body);
      if (Object.keys(value).length) throw new AdminRequestError(400, 'invalid_system_mode_request');
      const mode = path.endsWith('/pause') ? 'paused' : 'ready';
      if (mode === 'ready' && this.readiness.snapshot().capabilityStatus !== 'available') {
        throw new AdminRequestError(409, 'native_capability_unavailable');
      }
      if (mode === 'ready' && this.#drainActive) throw new AdminRequestError(409, 'drain_in_progress');
      if (mode === 'ready' && await this.quiescentBackup.getIntent()) throw new AdminRequestError(409, 'backup_intent_requires_recovery');
      if (mode === 'ready' && this.#drainActive) throw new AdminRequestError(409, 'drain_in_progress');
      const transition = (await this.modelWrites.submitCommand('system.mode.transition', {
        mode,
        audit: {
          principalId: localAdministratorPrincipalId,
          action: mode === 'paused' ? 'system.pause' : 'system.resume',
          decision: 'allow',
          payload: { previousMode: mode === 'paused' ? 'ready' : 'paused', currentMode: mode },
        },
      })).result as { previous: 'ready' | 'paused'; current: 'ready' | 'paused'; changed: boolean };
      if (mode === 'paused') this.scheduler.pause();
      else {
        this.scheduler.resume();
        void this.agentLoop.dispatchQueuedRuns().catch((error: unknown) => this.logger.error(
          { event: 'gateway.ops.resume_dispatch_failed', err: error }, 'Queued Runs could not be dispatched after system resume',
        ));
      }
      return { mode: transition.current, changed: transition.changed };
    }

    const removeModel = /^\/api\/model-gateway\/(logical-models|channels|channel-models)\/([^/]+)$/.exec(path);
    const removeCredential = /^\/api\/(api-keys|secrets)\/([^/]+)\/remove$/.exec(path);
    const remove = removeModel ?? removeCredential;
    if (method === 'DELETE' && remove) {
      const kind = remove[1]!;
      const id = this.#decode(remove[2]!);
      const value = this.#object(body ?? {});
      if (Object.keys(value).some(k => k !== 'expectedRevision' || kind !== 'channels')
        || (kind === 'channels' && (!Number.isSafeInteger(value.expectedRevision) || Number(value.expectedRevision)<1)))
        throw new AdminRequestError(400,'invalid_request');
      const { result } = await this.modelWrites.submitCommand('admin.resource.remove', {
        kind,id,now:Date.now(),...(kind==='channels'?{expectedRevision:value.expectedRevision}:{})
      });
      for (const code of ['not_found','credential_in_use','model_in_use','route_in_use','conflict']) {
        if (isCommandError(result,code)) throw new AdminRequestError(code==='not_found'?404:409,code);
      }
      return result;
    }
    if (path === '/api/model-gateway/logical-models' && method === 'GET') {
      return this.store.read((db) => (db.prepare('SELECT id,display_name AS displayName,enabled,required_capabilities AS requiredCapabilities,created_at AS createdAt,updated_at AS updatedAt FROM logical_models WHERE deleted_at IS NULL ORDER BY id').all() as Row[])
        .map((row) => ({ ...row, enabled: Number(row.enabled) === 1, requiredCapabilities: JSON.parse(String(row.requiredCapabilities)) })));
    }
    if (path === '/api/model-gateway/logical-models' && method === 'POST') {
      const value = this.#object(body);
      const allowed = new Set(['id','displayName','requiredCapabilities','enabled']);
      if (Object.keys(value).some((key) => !allowed.has(key)) || typeof value.id !== 'string' || typeof value.displayName !== 'string'
        || (value.enabled !== undefined && typeof value.enabled !== 'boolean') || !this.#capabilities(value.requiredCapabilities ?? [])) throw new AdminRequestError(400,'invalid_logical_model');
      await this.modelWrites.submitCommand('model.logical_model.create', {
        id: value.id,
        displayName: value.displayName,
        ...(value.requiredCapabilities !== undefined ? { requiredCapabilities: value.requiredCapabilities as ModelCapability[] } : {}),
        ...(value.enabled !== undefined ? { enabled: value.enabled as boolean } : {}),
      });
      return { id:value.id,enabled:value.enabled !== false };
    }
    if (path === '/api/model-gateway/channels' && method === 'GET') {
      return this.store.read((db) => (db.prepare(`SELECT c.id,c.name,c.protocol,c.enabled,c.priority,c.weight,c.timeout_ms AS timeoutMs,c.max_concurrent_requests AS maxConcurrentRequests,c.current_revision AS currentRevision,
        r.credential_ref AS credentialRef,r.adapter_config AS adapterConfig,c.retry_policy AS retryPolicy,h.state AS healthState,h.consecutive_failures AS consecutiveFailures,h.cooldown_until AS cooldownUntil
        FROM channels c JOIN channel_revisions r ON r.channel_id=c.id AND r.revision=c.current_revision LEFT JOIN channel_health h ON h.channel_id=c.id WHERE c.deleted_at IS NULL ORDER BY c.priority,c.id`).all() as Row[])
        .map((row) => ({ ...row,enabled:Number(row.enabled)===1,adapterConfig:JSON.parse(String(row.adapterConfig)),retryPolicy:JSON.parse(String(row.retryPolicy)) })));
    }
    if (path === '/api/model-gateway/channel-models' && method === 'GET') {
      return this.store.read((db) => (db.prepare(`SELECT cm.id,cm.channel_id AS channelId,cm.channel_revision AS channelRevision,cm.logical_model_id AS logicalModelId,
        cm.upstream_model_id AS upstreamModelId,cm.enabled,cm.priority,cm.weight,cm.capabilities FROM channel_models cm JOIN logical_models lm ON lm.id=cm.logical_model_id JOIN channels c ON c.id=cm.channel_id WHERE cm.deleted_at IS NULL AND lm.deleted_at IS NULL AND c.deleted_at IS NULL ORDER BY cm.logical_model_id,cm.priority,cm.id`).all() as Row[])
        .map((row) => ({ ...row,enabled:Number(row.enabled)===1,capabilities:JSON.parse(String(row.capabilities)) })));
    }
    if (path === '/api/model-gateway/channels' && method === 'POST') {
      const value = this.#channelValue(body);
      const command = await this.modelWrites.submitCommand('model.channel.create', value);
      const revision = command.result as number;
      return { id:value.id,revision };
    }
    const channelRoute = /^\/api\/model-gateway\/channels\/([^/]+)$/.exec(path);
    if (channelRoute && method === 'PATCH') {
      const channelId = this.#decode(channelRoute[1]!);
      const value = this.#object(body);
      if (!Number.isSafeInteger(value.expectedRevision) || Number(value.expectedRevision)<1) throw new AdminRequestError(400,'invalid_channel_revision');
      const channel = this.#channelValue({ ...value, id:channelId }, true);
      const command = await this.modelWrites.submitCommand('model.channel.revise', { channel, expectedRevision: Number(value.expectedRevision) });
      return command.result;
    }
    if (path === '/api/model-gateway/channel-models' && method === 'POST') {
      const value = this.#object(body);
      const allowed = new Set(['id','channelId','logicalModelId','upstreamModelId','enabled','priority','weight','capabilities']);
      if (Object.keys(value).some((key)=>!allowed.has(key)) || typeof value.channelId!=='string' || typeof value.logicalModelId!=='string'
        || typeof value.upstreamModelId!=='string' || (value.enabled!==undefined&&typeof value.enabled!=='boolean')
        || !this.#isObject(value.capabilities) || !this.#capabilities(value.capabilities.supported)) throw new AdminRequestError(400,'invalid_channel_model');
      const input: ChannelModelInput = { ...(typeof value.id==='string'?{id:value.id}:{}),channelId:value.channelId,logicalModelId:value.logicalModelId,upstreamModelId:value.upstreamModelId,
        ...(typeof value.enabled==='boolean'?{enabled:value.enabled}:{}),...(Number.isSafeInteger(value.priority)?{priority:Number(value.priority)}:{}),...(Number.isSafeInteger(value.weight)?{weight:Number(value.weight)}:{}),
        capabilities:{ supported:value.capabilities.supported as ModelCapability[], ...(Number.isSafeInteger(value.capabilities.contextWindow)?{contextWindow:Number(value.capabilities.contextWindow)}:{}),...(Number.isSafeInteger(value.capabilities.maxOutputTokens)?{maxOutputTokens:Number(value.capabilities.maxOutputTokens)}:{}) } };
      const command = await this.modelWrites.submitCommand('model.channel_model.create', input);
      return { id: command.result as string };
    }
    const policyRoute = /^\/api\/model-gateway\/logical-models\/([^/]+)\/routing$/.exec(path);
    if (policyRoute && method === 'GET') {
      const logicalModelId = this.#decode(policyRoute[1]!);
      const row = this.store.read((db) => db.prepare('SELECT strategy,max_attempts AS maxAttempts,preserve_affinity AS preserveAffinity,policy FROM routing_policies WHERE logical_model_id=?').get(logicalModelId)) as Row | undefined;
      if (!row) throw new AdminRequestError(404,'logical_model_routing_not_found');
      const policy = JSON.parse(String(row.policy)) as Row;
      return { logicalModelId,strategy:String(row.strategy),maxAttempts:Number(row.maxAttempts),preserveAffinity:Number(row.preserveAffinity)===1,
        allowFailover:policy.allowFailover===true,allowCrossProviderFailover:policy.allowCrossProviderFailover===true,
        ...(typeof policy.fixedChannelId==='string'?{fixedChannelId:policy.fixedChannelId}:{}) };
    }
    if (policyRoute && method === 'PUT') {
      const logicalModelId = this.#decode(policyRoute[1]!);
      const value = this.#object(body);
      const strategy = String(value.strategy);
      if (Object.keys(value).some((key)=>!['strategy','fixedChannelId','maxAttempts','preserveAffinity','allowFailover','allowCrossProviderFailover'].includes(key))
        || !['fixed','priority','weighted'].includes(strategy)
        || (value.maxAttempts!==undefined&&(!Number.isSafeInteger(value.maxAttempts)||Number(value.maxAttempts)<1))
        || (value.preserveAffinity!==undefined&&typeof value.preserveAffinity!=='boolean')
        || (value.allowFailover!==undefined&&typeof value.allowFailover!=='boolean')
        || (value.allowCrossProviderFailover!==undefined&&typeof value.allowCrossProviderFailover!=='boolean')
        || strategy==='fixed'&&(value.allowFailover===true||value.allowCrossProviderFailover===true)
        || value.allowCrossProviderFailover===true&&value.allowFailover!==true
        || (strategy==='fixed'&&(typeof value.fixedChannelId!=='string'||!value.fixedChannelId.trim()||value.fixedChannelId.length>256))
        || (strategy!=='fixed'&&value.fixedChannelId!==undefined)) throw new AdminRequestError(400,'invalid_routing_policy');
      const input: RoutingPolicyInput = { strategy:strategy as RoutingPolicyInput['strategy'],
        maxAttempts:Number(value.maxAttempts??1),preserveAffinity:value.preserveAffinity!==false,
        allowFailover:value.allowFailover===true,allowCrossProviderFailover:value.allowCrossProviderFailover===true,
        ...(typeof value.fixedChannelId==='string'?{fixedChannelId:value.fixedChannelId}:{}) };
      try {
        const command = await this.modelWrites.submitCommand('model.routing_policy.update', { logicalModelId, ...input });
        return command.result;
      }
      catch (error) {
        if (isStorageWriteError(error, ModelRoutingPolicyError.name)) {
          const code = (error as Error & { code?: string; remoteErrorCode?: string }).remoteErrorCode
            ?? (error as Error & { code?: string }).code;
          if (code) throw new AdminRequestError(code === 'fixed_channel_not_mapped' ? 409 : 400, code);
        }
        throw error;
      }
    }
    const pricingRoute = /^\/api\/model-gateway\/channel-models\/([^/]+)\/pricing$/.exec(path);
    if(pricingRoute){
      const channelModelId=this.#decode(pricingRoute[1]!);
      if(method==='GET')return this.modelPricing.list(channelModelId);
      if(method==='POST'){
        const value=this.#object(body);
        if(Object.keys(value).some((key)=>!['currency','inputMicrosPerMillion','outputMicrosPerMillion','cachedInputMicrosPerMillion','effectiveAt'].includes(key))
          ||typeof value.currency!=='string'||!Number.isSafeInteger(value.inputMicrosPerMillion)||Number(value.inputMicrosPerMillion)<0
          ||!Number.isSafeInteger(value.outputMicrosPerMillion)||Number(value.outputMicrosPerMillion)<0
          ||(value.cachedInputMicrosPerMillion!==undefined&&value.cachedInputMicrosPerMillion!==null&&(!Number.isSafeInteger(value.cachedInputMicrosPerMillion)||Number(value.cachedInputMicrosPerMillion)<0))
          ||(value.effectiveAt!==undefined&&(!Number.isSafeInteger(value.effectiveAt)||Number(value.effectiveAt)<0)))throw new AdminRequestError(400,'invalid_pricing');
        const command = await this.modelWrites.submitCommand('model.pricing.create', {
          channelModelId, currency:value.currency, inputMicrosPerMillion:Number(value.inputMicrosPerMillion), outputMicrosPerMillion:Number(value.outputMicrosPerMillion),
          ...(value.cachedInputMicrosPerMillion!==undefined?{cachedInputMicrosPerMillion:value.cachedInputMicrosPerMillion===null?null:Number(value.cachedInputMicrosPerMillion)}:{}),
          ...(Number.isSafeInteger(value.effectiveAt)?{effectiveAt:Number(value.effectiveAt)}:{}),
        });
        return command.result as ModelPricing;
      }
    }
    if (method === 'GET' && path === '/api/model-gateway/budget') {
      return this.budgetReconciliation.summary();
    }
    const reconcileUsageRoute = /^\/api\/model-gateway\/usage\/([^/]+)\/reconcile(?:\?.*)?$/.exec(path);
    if (reconcileUsageRoute && method === 'POST') {
      const value = this.#object(body);
      const allowed = new Set(['expectedRevision', 'inputTokens', 'outputTokens', 'costMicros', 'currency', 'evidenceRef', 'reason', 'attempts']);
      const attemptsValid = value.attempts === undefined || Array.isArray(value.attempts) && value.attempts.every((item) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
        const attempt = item as Record<string, unknown>;
        return Object.keys(attempt).every((key) => ['attemptId', 'inputTokens', 'outputTokens', 'costMicros', 'currency'].includes(key))
          && typeof attempt.attemptId === 'string' && attempt.attemptId.length > 0
          && Number.isSafeInteger(attempt.inputTokens) && Number(attempt.inputTokens) >= 0
          && Number.isSafeInteger(attempt.outputTokens) && Number(attempt.outputTokens) >= 0
          && Number.isSafeInteger(attempt.costMicros) && Number(attempt.costMicros) >= 0
          && typeof attempt.currency === 'string' && /^[A-Za-z]{3}$/.test(attempt.currency.trim());
      });
      if (Object.keys(value).some((key) => !allowed.has(key))
        || !Number.isSafeInteger(value.expectedRevision) || Number(value.expectedRevision) < 0
        || !Number.isSafeInteger(value.inputTokens) || Number(value.inputTokens) < 0
        || !Number.isSafeInteger(value.outputTokens) || Number(value.outputTokens) < 0
        || !Number.isSafeInteger(value.costMicros) || Number(value.costMicros) < 0
        || typeof value.currency !== 'string' || !/^[A-Za-z]{3}$/.test(value.currency.trim())
        || typeof value.evidenceRef !== 'string' || !value.evidenceRef.trim() || value.evidenceRef.trim().length > 2048
        || typeof value.reason !== 'string' || !value.reason.trim() || value.reason.trim().length > 1000 || !attemptsValid) {
        throw new AdminRequestError(400, 'invalid_usage_reconciliation');
      }
      const command = await this.modelWrites.submitCommand('model.usage.reconcile', {
        invocationId: this.#decode(reconcileUsageRoute[1]!), principalId: localAdministratorPrincipalId, expectedRevision: Number(value.expectedRevision),
        inputTokens: Number(value.inputTokens), outputTokens: Number(value.outputTokens), costMicros: Number(value.costMicros),
        currency: value.currency, evidenceRef: value.evidenceRef, reason: value.reason,
        ...(Array.isArray(value.attempts) ? { attempts: value.attempts.map((item) => {
          const attempt = item as Record<string, unknown>;
          return { attemptId: String(attempt.attemptId), inputTokens: Number(attempt.inputTokens), outputTokens: Number(attempt.outputTokens),
            costMicros: Number(attempt.costMicros), currency: String(attempt.currency) };
        }) } : {}),
      });
      return command.result;
    }
    if (path.startsWith('/api/model-gateway/usage')) {
      if (method !== 'GET') throw new AdminRequestError(405, 'method_not_allowed');
      const url = new URL(path, 'http://admin.local');
      if (url.pathname !== '/api/model-gateway/usage') throw new AdminRequestError(404, 'not_found');
      const allowed = new Set(['limit','offset','botId','logicalModelId','channelId','usageStatus','costStatus','from','to']);
      const params = [...url.searchParams.keys()];
      if (params.some((key) => !allowed.has(key)) || new Set(params).size !== params.length) throw new AdminRequestError(400, 'invalid_usage_query');
      const integerParam = (name: string, fallback?: number): number | undefined => {
        const value = url.searchParams.get(name);
        if (value === null) return fallback;
        if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new AdminRequestError(400, 'invalid_usage_query');
        return Number(value);
      };
      const limit = integerParam('limit', 50)!;
      const offset = integerParam('offset', 0)!;
      const from = integerParam('from');
      const to = integerParam('to');
      const usageStatus = url.searchParams.get('usageStatus');
      const costStatus = url.searchParams.get('costStatus');
      if (limit < 1 || limit > 200 || usageStatus && !['known','tokens_only','unknown'].includes(usageStatus)
        || costStatus && !['unknown','estimated','reconciled'].includes(costStatus) || from !== undefined && to !== undefined && from > to) {
        throw new AdminRequestError(400, 'invalid_usage_query');
      }
      const filters: string[] = [];
      const values: Array<string | number> = [];
      const add = (sql: string, value: string | number | undefined) => { if (value !== undefined) { filters.push(sql); values.push(value); } };
      add('r.bot_id=?', url.searchParams.get('botId') ?? undefined);
      add('EXISTS (SELECT 1 FROM model_attempts af JOIN channel_models cmf ON cmf.id=af.channel_model_id WHERE af.invocation_id=i.id AND cmf.logical_model_id=?)', url.searchParams.get('logicalModelId') ?? undefined);
      add('EXISTS (SELECT 1 FROM model_attempts af WHERE af.invocation_id=i.id AND af.channel_id=?)', url.searchParams.get('channelId') ?? undefined);
      add('u.usage_status=?', usageStatus ?? undefined);
      add('u.cost_status=?', costStatus ?? undefined);
      add('i.created_at>=?', from);
      add('i.created_at<=?', to);
      const where = filters.length ? ' WHERE ' + filters.join(' AND ') : '';
      return this.store.read((db) => {
        const total = Number(db.prepare(`SELECT COUNT(*) AS count FROM usage u
          JOIN model_invocations i ON i.id=u.invocation_id JOIN runs r ON r.id=i.run_id${where}`)
          .get(...values)?.count ?? 0);
        const summary = db.prepare(`SELECT u.usage_status AS usageStatus,u.cost_status AS costStatus,u.currency,
          COUNT(*) AS invocationCount,SUM(u.input_tokens) AS inputTokens,SUM(u.output_tokens) AS outputTokens,
          SUM(u.total_tokens) AS totalTokens,SUM(u.cached_input_tokens) AS cachedInputTokens,
          SUM(u.cache_write_tokens) AS cacheWriteTokens,SUM(u.reasoning_tokens) AS reasoningTokens,
          SUM(u.cost_micros) AS costMicros FROM usage u JOIN model_invocations i ON i.id=u.invocation_id
          JOIN runs r ON r.id=i.run_id LEFT JOIN model_attempts a ON a.invocation_id=i.id AND a.attempt_number=1
          LEFT JOIN channel_models cm ON cm.id=a.channel_model_id${where}
          GROUP BY u.usage_status,u.cost_status,u.currency ORDER BY u.usage_status,u.cost_status,u.currency`).all(...values) as Row[];
        const series = db.prepare(`SELECT strftime('%Y-%m-%d',i.created_at / 1000,'unixepoch') AS day,
          u.cost_status AS costStatus,u.currency,COUNT(*) AS invocationCount,
          SUM(u.input_tokens) AS inputTokens,SUM(u.output_tokens) AS outputTokens,SUM(u.total_tokens) AS totalTokens,
          SUM(u.cached_input_tokens) AS cachedInputTokens,SUM(u.cache_write_tokens) AS cacheWriteTokens,
          SUM(u.reasoning_tokens) AS reasoningTokens,SUM(u.cost_micros) AS costMicros
          FROM usage u JOIN model_invocations i ON i.id=u.invocation_id JOIN runs r ON r.id=i.run_id
          LEFT JOIN model_attempts a ON a.invocation_id=i.id AND a.attempt_number=1
          LEFT JOIN channel_models cm ON cm.id=a.channel_model_id${where}
          GROUP BY day,u.cost_status,u.currency ORDER BY day`).all(...values) as Row[];
        const items = db.prepare(`SELECT u.invocation_id AS invocationId,i.run_id AS runId,r.bot_id AS botId,b.name AS botName,i.ordinal,
          i.provider AS protocol,i.model AS upstreamModelId,i.status AS invocationStatus,i.transport_status AS transportStatus,
          i.request_digest AS requestDigest,i.created_at AS createdAt,i.dispatched_at AS dispatchedAt,i.settled_at AS settledAt,
          a.channel_id AS channelId,a.channel_revision AS channelRevision,cm.logical_model_id AS logicalModelId,
          lm.display_name AS logicalModelName,c.name AS channelName,c.protocol AS channelProtocol,
          a.channel_model_id AS channelModelId,a.pricing_revision AS attemptPricingRevision,
          u.input_tokens AS inputTokens,u.output_tokens AS outputTokens,u.total_tokens AS totalTokens,
          u.cached_input_tokens AS cachedInputTokens,u.cache_write_tokens AS cacheWriteTokens,u.reasoning_tokens AS reasoningTokens,
          u.usage_status AS usageStatus,u.usage_source AS usageSource,u.usage_completeness AS usageCompleteness,
          u.cost_micros AS costMicros,u.currency,u.cost_status AS costStatus,u.pricing_revision AS pricingRevision,
          ur.revision AS reconciliationRevision,ur.principal_id AS reconciledBy,ur.created_at AS reconciledAt,
          ur.evidence_ref AS reconciliationEvidenceRef,ur.reason AS reconciliationReason
          FROM usage u JOIN model_invocations i ON i.id=u.invocation_id JOIN runs r ON r.id=i.run_id
          LEFT JOIN bots b ON b.id=r.bot_id
          LEFT JOIN model_attempts a ON a.invocation_id=i.id AND a.attempt_number=1
          LEFT JOIN channel_models cm ON cm.id=a.channel_model_id
          LEFT JOIN logical_models lm ON lm.id=cm.logical_model_id
          LEFT JOIN channels c ON c.id=a.channel_id
          LEFT JOIN usage_reconciliations ur ON ur.invocation_id=i.id AND ur.revision=(SELECT MAX(ur2.revision) FROM usage_reconciliations ur2 WHERE ur2.invocation_id=i.id)
          ${where}
          ORDER BY i.created_at DESC,i.id DESC LIMIT ? OFFSET ?`).all(...values, limit, offset) as Row[];
        const attempts = new Map<string, Row[]>();
        for (const item of items) {
          const invocationId=String(item.invocationId);
          const rows=db.prepare(`SELECT a.id AS attemptId,a.attempt_number AS attemptNumber,a.channel_id AS channelId,a.channel_revision AS channelRevision,
              a.channel_model_id AS channelModelId,a.upstream_model_id AS upstreamModelId,a.status,a.transport_status AS transportStatus,
              a.upstream_request_id AS upstreamRequestId,a.request_digest AS requestDigest,a.created_at AS createdAt,
              a.started_at AS startedAt,a.settled_at AS settledAt,a.reserved_micros AS reservedMicros,
              cm.logical_model_id AS logicalModelId,lm.display_name AS logicalModelName,c.name AS channelName,c.protocol AS channelProtocol,
              u.input_tokens AS inputTokens,u.output_tokens AS outputTokens,u.total_tokens AS totalTokens,u.cached_input_tokens AS cachedInputTokens,
              u.cache_write_tokens AS cacheWriteTokens,u.reasoning_tokens AS reasoningTokens,u.usage_status AS usageStatus,
              u.cost_micros AS costMicros,u.currency,u.cost_status AS costStatus,u.pricing_revision AS pricingRevision,
              u.usage_source AS usageSource,u.usage_completeness AS usageCompleteness
            FROM model_attempts a LEFT JOIN model_attempt_usage u ON u.attempt_id=a.id
            LEFT JOIN channel_models cm ON cm.id=a.channel_model_id
            LEFT JOIN logical_models lm ON lm.id=cm.logical_model_id
            LEFT JOIN channels c ON c.id=a.channel_id
            WHERE a.invocation_id=? ORDER BY a.attempt_number`).all(invocationId) as Row[];
          attempts.set(invocationId,rows);
        }
        return {
          items: items.map((item) => ({ ...item, attempts: attempts.get(String(item.invocationId)) ?? [] })),
          summary,
          series,
          total,
          limit,
          offset,
        };
      });
    }

    const heartbeatRoute = /^\/api\/bots\/([^/]+)\/heartbeat$/.exec(path);
    if (heartbeatRoute) {
      const botId = this.#decode(heartbeatRoute[1]!);
      if (method === 'GET') return this.runtime.getHeartbeat(localAdministratorPrincipalId, botId);
      if (method === 'PATCH') {
        const value = this.#object(body);
        if (Object.keys(value).some((key) => !['expectedRevision','enabled','intervalMs'].includes(key))
          || !Number.isSafeInteger(value.expectedRevision) || Number(value.expectedRevision) < 0
          || value.enabled !== undefined && typeof value.enabled !== 'boolean'
          || value.intervalMs !== undefined && (!Number.isSafeInteger(value.intervalMs) || Number(value.intervalMs) < 1_000 || Number(value.intervalMs) > 31_536_000_000)
          || value.enabled === undefined && value.intervalMs === undefined) throw new AdminRequestError(400, 'invalid_heartbeat');
        const response = await this.modelWrites.submitCommand('runtime.heartbeat.update', {
          principalId: localAdministratorPrincipalId, botId, expectedRevision: Number(value.expectedRevision), update: {
          ...(typeof value.enabled === 'boolean' ? { enabled: value.enabled } : {}),
          ...(Number.isSafeInteger(value.intervalMs) ? { intervalMs: Number(value.intervalMs) } : {}),
          },
        }, { priority: 'critical' });
        z.strictObject({ updated: z.literal(true) }).parse(response.result);
        return this.runtime.getHeartbeat(localAdministratorPrincipalId, botId);
      }
      throw new AdminRequestError(405, 'method_not_allowed');
    }

    const botMemory = /^\/api\/bots\/([^/]+)\/memory(?:\/([^/]+))?$/.exec(path);
    if (botMemory) {
      const botId = this.#decode(botMemory[1]!);
      const entryId = botMemory[2] ? this.#decode(botMemory[2]) : undefined;
      if (!entryId && method === 'GET') return this.runtime.listMemory(localAdministratorPrincipalId, botId);
      const value = this.#object(body);
      if (method === 'POST' && !entryId) {
        this.#validateMemoryValue(value, true, false);
        const response = await this.modelWrites.submitCommand('runtime.memory.put', {
          principalId: localAdministratorPrincipalId,
          botId, key: String(value.key), value: value.value,
          ...(typeof value.contentTrust === 'string' ? { contentTrust: value.contentTrust as 'trusted' | 'untrusted' | 'mixed' | 'unknown' } : {}),
          ...(Array.isArray(value.provenance) ? { provenance: value.provenance } : {}),
        }, { priority: 'critical' });
        const revision = z.strictObject({ revision: z.number().int().positive() }).parse(response.result).revision;
        return this.runtime.listMemory(localAdministratorPrincipalId, botId).find((entry) => entry.key === String(value.key).trim() && entry.revision === revision);
      }
      if (entryId && method === 'PATCH') {
        this.#validateMemoryValue(value, false, true);
        if (!Number.isSafeInteger(value.expectedRevision) || Number(value.expectedRevision) < 1) throw new AdminRequestError(400, 'invalid_memory_revision');
        const response = await this.modelWrites.submitCommand('runtime.memory.revise', {
          principalId: localAdministratorPrincipalId,
          botId, entryId, expectedRevision: Number(value.expectedRevision),
          ...(Object.hasOwn(value, 'value') ? { value: value.value } : {}),
          ...(typeof value.contentTrust === 'string' ? { contentTrust: value.contentTrust as 'trusted' | 'untrusted' | 'mixed' | 'unknown' } : {}),
          ...(Array.isArray(value.provenance) ? { provenance: value.provenance } : {}),
        }, { priority: 'critical' });
        return z.record(z.string(), z.unknown()).parse(response.result);
      }
      if (entryId && method === 'DELETE') {
        if (Object.keys(value).some((key) => key !== 'expectedRevision') || (!Number.isSafeInteger(value.expectedRevision) || Number(value.expectedRevision) < 1)) throw new AdminRequestError(400, 'invalid_memory_revision');
        const response = await this.modelWrites.submitCommand('runtime.memory.revise', {
          principalId: localAdministratorPrincipalId, botId, entryId,
          expectedRevision: Number(value.expectedRevision), deleted: true,
        }, { priority: 'critical' });
        return z.record(z.string(), z.unknown()).parse(response.result);
      }
    }

    const globalMemory = /^\/api\/global\/memory(?:\/([^/]+))?$/.exec(path);
    if (globalMemory) {
      const entryId = globalMemory[1] ? this.#decode(globalMemory[1]) : undefined;
      if (!entryId && method === 'GET') return this.runtime.listMemory(localAdministratorPrincipalId);
      const value = this.#object(body);
      if (method === 'POST' && !entryId) {
        this.#validateMemoryValue(value, true, false);
        const response = await this.modelWrites.submitCommand('runtime.memory.put', {
          principalId: localAdministratorPrincipalId,
          key: String(value.key), value: value.value,
          ...(typeof value.contentTrust === 'string' ? { contentTrust: value.contentTrust as 'trusted' | 'untrusted' | 'mixed' | 'unknown' } : {}),
          ...(Array.isArray(value.provenance) ? { provenance: value.provenance } : {}),
        }, { priority: 'critical' });
        const revision = z.strictObject({ revision: z.number().int().positive() }).parse(response.result).revision;
        return this.runtime.listMemory(localAdministratorPrincipalId).find((entry) => entry.key === String(value.key).trim() && entry.revision === revision);
      }
      if (entryId && method === 'PATCH') {
        this.#validateMemoryValue(value, false, true);
        if (!Number.isSafeInteger(value.expectedRevision) || Number(value.expectedRevision) < 1) throw new AdminRequestError(400, 'invalid_memory_revision');
        const response = await this.modelWrites.submitCommand('runtime.memory.revise', {
          principalId: localAdministratorPrincipalId,
          entryId, expectedRevision: Number(value.expectedRevision),
          ...(Object.hasOwn(value, 'value') ? { value: value.value } : {}),
          ...(typeof value.contentTrust === 'string' ? { contentTrust: value.contentTrust as 'trusted' | 'untrusted' | 'mixed' | 'unknown' } : {}),
          ...(Array.isArray(value.provenance) ? { provenance: value.provenance } : {}),
        }, { priority: 'critical' });
        return z.record(z.string(), z.unknown()).parse(response.result);
      }
      if (entryId && method === 'DELETE') {
        if (Object.keys(value).some((key) => key !== 'expectedRevision') || (!Number.isSafeInteger(value.expectedRevision) || Number(value.expectedRevision) < 1)) throw new AdminRequestError(400, 'invalid_memory_revision');
        const response = await this.modelWrites.submitCommand('runtime.memory.revise', {
          principalId: localAdministratorPrincipalId, entryId,
          expectedRevision: Number(value.expectedRevision), deleted: true,
        }, { priority: 'critical' });
        return z.record(z.string(), z.unknown()).parse(response.result);
      }
    }

    const jobsForBot = /^\/api\/bots\/([^/]+)\/jobs$/.exec(path);
    if (jobsForBot) {
      const botId = this.#decode(jobsForBot[1]!);
      if (method === 'GET') return this.runtime.listJobs(localAdministratorPrincipalId, botId);
      if (method === 'POST') {
        const value = this.#object(body);
        const allowed = new Set(['id','name','intervalMs','cron','timezone','missedTriggerPolicy','overlapPolicy','maxPendingRuns','content']);
        if (Object.keys(value).some((key) => !allowed.has(key))
          || typeof value.name !== 'string' || !value.name.trim() || value.name.trim().length > 256
          || typeof value.content !== 'string' || !value.content.trim() || value.content.trim().length > 20_000
          || value.id !== undefined && typeof value.id !== 'string'
          || (value.cron === undefined ? !Number.isSafeInteger(value.intervalMs) || Number(value.intervalMs) < 1_000
            : typeof value.cron !== 'string' || !value.cron.trim() || value.cron.length > 120 || value.intervalMs !== undefined)
          || value.timezone !== undefined && (typeof value.timezone !== 'string' || value.timezone.length > 100 || value.cron === undefined)
          || value.maxPendingRuns !== undefined && !Number.isSafeInteger(value.maxPendingRuns)
          || value.missedTriggerPolicy !== undefined && !['skip','coalesce'].includes(String(value.missedTriggerPolicy))
          || value.overlapPolicy !== undefined && !['skip','coalesce'].includes(String(value.overlapPolicy))) throw new AdminRequestError(400, 'invalid_job');
        try {
          if (typeof value.cron === 'string') parseCron(value.cron, typeof value.timezone === 'string' ? value.timezone : 'UTC');
        } catch { throw new AdminRequestError(400, 'invalid_cron'); }
        const admission = await this.modelWrites.submitCommand('runtime.job.create', {
          principalId: localAdministratorPrincipalId, botId, input: {
          ...(typeof value.id === 'string' ? { id: value.id } : {}),
          name: value.name,
          ...(typeof value.cron === 'string' ? { cron: value.cron, timezone: typeof value.timezone === 'string' ? value.timezone : 'UTC' } : { intervalMs: Number(value.intervalMs) }),
          content: value.content,
          ...(typeof value.missedTriggerPolicy === 'string' ? { missedTriggerPolicy: value.missedTriggerPolicy as 'skip' | 'coalesce' } : {}),
          ...(typeof value.overlapPolicy === 'string' ? { overlapPolicy: value.overlapPolicy as 'skip' | 'coalesce' } : {}),
          ...(Number.isSafeInteger(value.maxPendingRuns) ? { maxPendingRuns: Number(value.maxPendingRuns) } : {}),
          },
        }, { priority: 'critical' });
        const jobId = z.strictObject({ jobId: z.string().min(1) }).parse(admission.result).jobId;
        return this.runtime.getJob(localAdministratorPrincipalId, jobId);
      }
      throw new AdminRequestError(405, 'method_not_allowed');
    }
    if (method === 'GET' && path === '/api/jobs') return this.runtime.listJobs(localAdministratorPrincipalId);
    const jobMatch = /^\/api\/jobs\/([^/]+)(?:\/(pause|resume|delete|run))?$/.exec(path);
    if (jobMatch) {
      const jobId = this.#decode(jobMatch[1]!);
      const action = jobMatch[2];
      if (!action && method === 'GET') return this.runtime.getJob(localAdministratorPrincipalId, jobId);
      const value = this.#object(body);
      if (action === 'run' && method === 'POST') {
        if (Object.keys(value).some((key) => key !== 'expectedRevision' && key !== 'idempotencyKey')
          || !Number.isSafeInteger(value.expectedRevision) || Number(value.expectedRevision) < 1
          || typeof value.idempotencyKey !== 'string' || !value.idempotencyKey.trim() || value.idempotencyKey.trim().length > 200) {
          throw new AdminRequestError(400, 'invalid_manual_job_request');
        }
        const admission = await this.modelWrites.submitCommand('runtime.job.admit_manual', {
          principalId: localAdministratorPrincipalId,
          jobId,
          expectedJobRevision: Number(value.expectedRevision),
          idempotencyKey: value.idempotencyKey,
        }, { priority: 'critical' });
        const admitted = parseRunReference(admission.result);
        if (admitted.status === 'queued') {
          void this.agentLoop.enqueueBot(admitted.botId).catch((error) => this.logger.error(
            { event: 'gateway.job.manual_dispatch_failed', botId: admitted.botId, runId: admitted.runId, err: error },
            'Manual Job Run dispatch failed',
          ));
        }
        return admitted;
      }
      if (!action && method === 'PATCH') {
        const allowed = new Set(['expectedRevision','update']);
        if (Object.keys(value).some((key) => !allowed.has(key)) || !Number.isSafeInteger(value.expectedRevision)) throw new AdminRequestError(400, 'invalid_job_revision');
        const update = this.#object(value.update);
        const fields = new Set(['name','intervalMs','cron','timezone','missedTriggerPolicy','overlapPolicy','maxPendingRuns','content']);
        if (Object.keys(update).some((key) => !fields.has(key))
          || update.name !== undefined && (typeof update.name !== 'string' || !update.name.trim() || update.name.trim().length > 256)
          || update.intervalMs !== undefined && (!Number.isSafeInteger(update.intervalMs) || Number(update.intervalMs) < 1_000)
          || update.cron !== undefined && (typeof update.cron !== 'string' || !update.cron.trim() || update.cron.length > 120 || update.intervalMs !== undefined)
          || update.timezone !== undefined && (typeof update.timezone !== 'string' || !update.timezone || update.timezone.length > 100)
          || update.maxPendingRuns !== undefined && !Number.isSafeInteger(update.maxPendingRuns)
          || update.content !== undefined && (typeof update.content !== 'string' || !update.content.trim() || update.content.trim().length > 20_000)
          || update.missedTriggerPolicy !== undefined && !['skip','coalesce'].includes(String(update.missedTriggerPolicy))
          || update.overlapPolicy !== undefined && !['skip','coalesce'].includes(String(update.overlapPolicy))) throw new AdminRequestError(400, 'invalid_job_update');
        try {
          if (typeof update.cron === 'string' || typeof update.timezone === 'string') {
            parseCron(typeof update.cron === 'string' ? update.cron : '* * * * *', typeof update.timezone === 'string' ? update.timezone : 'UTC');
          }
        } catch { throw new AdminRequestError(400, 'invalid_cron'); }
        const result = await this.modelWrites.submitCommand('runtime.job.update', {
          principalId: localAdministratorPrincipalId, jobId, expectedRevision: Number(value.expectedRevision),
          update: update as {
          name?: string; intervalMs?: number; cron?: string; timezone?: string; missedTriggerPolicy?: 'skip' | 'coalesce'; overlapPolicy?: 'skip' | 'coalesce'; maxPendingRuns?: number; content?: string;
          },
        }, { priority: 'critical' });
        z.strictObject({ updated: z.literal(true) }).parse(result.result);
        return this.runtime.getJob(localAdministratorPrincipalId, jobId);
      }
      if (action && method === 'POST') {
        if (Object.keys(value).length !== 1 || !Number.isSafeInteger(value.expectedRevision) || Number(value.expectedRevision) < 1) throw new AdminRequestError(400, 'invalid_job_revision');
        const result = await this.modelWrites.submitCommand('runtime.job.set_status', {
          principalId: localAdministratorPrincipalId, jobId, expectedRevision: Number(value.expectedRevision),
          status: action === 'pause' ? 'paused' : action === 'resume' ? 'enabled' : 'deleted',
        }, { priority: 'critical' });
        z.strictObject({ updated: z.literal(true) }).parse(result.result);
        return this.runtime.getJob(localAdministratorPrincipalId, jobId);
      }
      throw new AdminRequestError(405, 'method_not_allowed');
    }

    if (method === 'GET' && path === '/api/permission-tools') {
      const capabilities = resolveToolCapabilities(this.config);
      const builtins: PermissionToolDescriptor[] = capabilities.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        kind: 'builtin',
      }));
      const plugins: PermissionToolDescriptor[] = this.pluginTools.descriptors().map((tool) => ({
        name: tool.name,
        description: tool.description,
        kind: 'plugin',
      }));
      const tools = [...builtins, ...plugins];
      if (plugins.length) {
        tools.push({
          name: 'plugins',
          description: '允许插件工具；shell 和 memory 工具仍需单独授权，MCP 调用需要审批。',
          kind: 'capability',
        });
      }
      const modes: PermissionMode[] = ['read_only', 'standard', 'trusted'];
      for (const tool of tools) {
        const scopes = tool.name === 'memory_write' ? ['bot', 'global']
          : tool.name === 'shell' ? ['network']
          : ['read', 'write', 'edit', 'grep'].includes(tool.name) ? ['outside'] : [];
        tool.defaults = Object.fromEntries(modes.map(mode => [mode, Object.fromEntries(
          ['', ...scopes].map(scope => {
            const args: Record<string, unknown> = tool.name === 'shell' ? { command: 'pwd', ...(scope === 'network' ? { network: true } : {}) }
              : tool.name === 'memory_write' ? { scope: scope === 'global' ? 'global' : 'bot', action: 'add' } : {};
            const decision = tool.kind === 'capability' ? mode === 'read_only' ? 'deny' : 'allow'
              : decideToolPermission({ name: tool.name, args, profile: { mode }, interactive: true,
                outsideWorkspace: scope === 'outside', plugin: this.pluginTools.get(tool.name) }).decision;
            return [scope || 'default', decision];
          }),
        )])) as NonNullable<PermissionToolDescriptor['defaults']>;
      }
      return { executionProfile: capabilities.executionProfile, tools };
    }
    if (method === 'GET' && path === '/api/permission-defaults') {
      return this.runtime.getPermissionProfileDefaults();
    }
    if (method === 'PATCH' && path === '/api/permission-defaults') {
      const value = this.#object(body);
      if (Object.keys(value).some((key) => key !== 'expectedRevision' && key !== 'profile')
        || !Number.isSafeInteger(value.expectedRevision) || Number(value.expectedRevision) < 0
        || !this.#isObject(value.profile)) {
        throw new AdminRequestError(400, 'invalid_request');
      }
      const result = await this.modelWrites.submitCommand('runtime.permission_defaults.set', {
        principalId: localAdministratorPrincipalId,
        expectedRevision: Number(value.expectedRevision),
        profile: value.profile,
      }, { priority: 'critical' });
      z.strictObject({ revision: z.number().int().positive() }).parse(result.result);
      return this.runtime.getPermissionProfileDefaults();
    }

    if (method === 'GET' && path === '/api/bots') {
      return this.store.read((db) => db.prepare("SELECT id,name,lifecycle_status AS lifecycleStatus,workspace_path AS workspacePath,model,config_revision AS configRevision,context_version AS contextVersion,history_revision AS historyRevision,avatar_type AS avatarType,avatar_color AS avatarColor FROM bots WHERE lifecycle_status <> 'deleted' ORDER BY name,id").all());
    }
    if (method === 'POST' && path === '/api/bots') {
      const value = this.#object(body);
      const allowed = new Set(['id', 'name', 'workspacePath', 'model', 'soul', 'permissionProfile', 'avatarType', 'avatarColor']);
      if (Object.keys(value).some((key) => !allowed.has(key))
        || typeof value.name !== 'string' || typeof value.workspacePath !== 'string' || typeof value.model !== 'string'
        || (value.id !== undefined && typeof value.id !== 'string')
        || (value.soul !== undefined && typeof value.soul !== 'string')
        || (value.permissionProfile !== undefined && !this.#isObject(value.permissionProfile))
        || (value.avatarType !== undefined && !isBotAvatarShape(value.avatarType))
        || (value.avatarColor !== undefined && !isBotAvatarColor(value.avatarColor))) {
        throw new AdminRequestError(400, 'invalid_request');
      }
      const workspace = await this.#prepareBotWorkspace(value.workspacePath, undefined, value.name);
      const admission = await this.modelWrites.submitCommand('runtime.bot.create', {
        principalId: localAdministratorPrincipalId, input: {
        ...(typeof value.id === 'string' ? { id: value.id } : {}),
        name: value.name,
        workspacePath: workspace,
        model: value.model,
        ...(typeof value.soul === 'string' ? { soul: value.soul } : {}),
        ...(this.#isObject(value.permissionProfile) ? { permissionProfile: value.permissionProfile } : {}),
        ...(typeof value.avatarType === 'string' ? { avatarType: value.avatarType } : {}),
        ...(typeof value.avatarColor === 'string' ? { avatarColor: value.avatarColor } : {}),
        },
      }, { priority: 'critical' });
      const botId = z.strictObject({ botId: z.string().min(1) }).parse(admission.result).botId;
      return this.runtime.getBot(botId);
    }
    const botMatch = /^\/api\/bots\/([^/]+)(?:\/(permissions|reset|pause|resume|workspace\/clear))?$/.exec(path);
    if (botMatch) {
      const botId = this.#decode(botMatch[1]!);
      const subresource = botMatch[2];
      if (subresource === 'workspace/clear' && method === 'POST') {
        const value = this.#object(body);
        const bot = this.runtime.getBot(botId);
        if (Object.keys(value).some((key) => !['confirmPath','expectedConfigRevision'].includes(key))
          || value.confirmPath !== bot.workspacePath || value.expectedConfigRevision !== bot.configRevision)
          throw new AdminRequestError(409, 'workspace_confirmation_conflict');
        if (!['paused','deleting'].includes(String(bot.lifecycleStatus))) throw new AdminRequestError(409, 'workspace_requires_paused_bot');
        const busy = this.store.read((db) => db.prepare("SELECT 1 FROM runs WHERE bot_id=? AND status IN ('queued','running','awaiting_approval','cancelling','recovering','manual_review') LIMIT 1").get(botId));
        if (busy) throw new AdminRequestError(409, 'workspace_has_runs');
        const workspace = resolve(String(bot.workspacePath));
        const home = await realpath(homedir());
        const inside = (parent: string, child: string) => {
          const part = relative(parent, child);
          return part === '' || (!part.startsWith(`..${sep}`) && part !== '..' && !isAbsolute(part));
        };
        const protectedPaths = [resolve(this.config.dataDir), resolve(process.cwd())];
        if (process.platform !== 'linux' || workspace === home || !inside(home, workspace)
          || protectedPaths.some((p) => inside(p, workspace) || inside(workspace, p)))
          throw new AdminRequestError(409, 'unsafe_workspace_path');
        const others = this.store.read((db) => db.prepare("SELECT workspace_path AS path FROM bots WHERE id<>? AND lifecycle_status<>'deleted'").all(botId)) as Array<{path:string}>;
        const otherPaths = await Promise.all(others.map(async ({path: other}) => {
          try { return await realpath(other); } catch { return resolve(other); }
        }));
        if (otherPaths.some((other) => inside(workspace, other) || inside(other, workspace)))
          throw new AdminRequestError(409, 'workspace_shared');
        let clearDirectory: string;
        try { clearDirectory = resolveBotWorkDirectory(workspace); }
        catch { throw new AdminRequestError(409, 'unsafe_workspace_path'); }
        const info = await lstat(clearDirectory);
        if (!info.isDirectory() || await realpath(clearDirectory) !== clearDirectory || info.uid !== process.getuid?.())
          throw new AdminRequestError(409, 'unsafe_workspace_path');
        const mounts = await readFile('/proc/self/mountinfo', 'utf8');
        const mountPaths = mounts.split('\n').map((line) => line.split(' ')[4]?.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8))));
        if (mountPaths.some((p) => p && inside(workspace, p))) throw new AdminRequestError(409, 'workspace_contains_mount');
        const directory = await open(clearDirectory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        try {
          const opened = await directory.stat();
          if (opened.dev !== info.dev || opened.ino !== info.ino) throw new AdminRequestError(409, 'unsafe_workspace_path');
          await this.#audit('bot.workspace_clear', 'started', { workspace: clearDirectory, botRoot: workspace }, botId);
          const anchored = `/proc/self/fd/${directory.fd}`;
          const entries = await readdir(anchored);
          for (const entry of entries) await rm(join(anchored, entry), { recursive: true, force: true });
          await this.#audit('bot.workspace_clear', 'allow', { workspace: clearDirectory, botRoot: workspace, entries: entries.length }, botId);
          return { botId, cleared: true, entries: entries.length };
        } finally { await directory.close(); }
      }
      if (!subresource && method === 'GET') return this.runtime.getBot(botId);
      if (!subresource && method === 'DELETE') {
        const actor = {principalId:localAdministratorPrincipalId,botId};
        const before = this.runtime.getBot(botId);
        if (before.lifecycleStatus==='deleted') return {botId,deleted:true};
        if (before.lifecycleStatus!=='deleting')
          await this.modelWrites.submitCommand('runtime.bot.delete.begin',actor,{priority:'critical'});
        // Retain user workspace files and recovery evidence when removing the Bot.
        await this.modelWrites.submitCommand('runtime.bot.delete.complete',{...actor,workspaceCleanupComplete:false,workspaceRetained:true},{priority:'critical'});
        return {botId,deleted:true};
      }
      if (!subresource && method === 'PATCH') {
        const value = this.#object(body);
        const allowed = new Set(['expectedConfigRevision', 'update']);
        if (Object.keys(value).some((key) => !allowed.has(key)) || !Number.isSafeInteger(value.expectedConfigRevision)) throw new AdminRequestError(400, 'invalid_request');
        const update = this.#object(value.update);
        const fields = new Set(['name', 'workspacePath', 'model', 'soul', 'permissionProfile', 'avatarType', 'avatarColor']);
        if (Object.keys(update).some((key) => !fields.has(key))
          || (update.name !== undefined && typeof update.name !== 'string')
          || (update.workspacePath !== undefined && typeof update.workspacePath !== 'string')
          || (update.model !== undefined && typeof update.model !== 'string')
          || (update.soul !== undefined && typeof update.soul !== 'string')
          || (update.permissionProfile !== undefined && !this.#isObject(update.permissionProfile))
          || (update.avatarType !== undefined && !isBotAvatarShape(update.avatarType))
          || (update.avatarColor !== undefined && update.avatarColor !== null && !isBotAvatarColor(update.avatarColor))) throw new AdminRequestError(400, 'invalid_update');
        if (typeof update.workspacePath === 'string') {
          const botName = typeof update.name === 'string' ? update.name : String(this.runtime.getBot(botId).name);
          update.workspacePath = await this.#prepareBotWorkspace(update.workspacePath, botId, botName);
        }
        const result = await this.modelWrites.submitCommand('runtime.bot.configure', {
          principalId: localAdministratorPrincipalId, botId, expectedConfigRevision: Number(value.expectedConfigRevision),
          update: update as {
          name?: string; workspacePath?: string; model?: string; soul?: string; permissionProfile?: Record<string, unknown>;
          avatarType?: string; avatarColor?: string | null;
          },
        }, { priority: 'critical' });
        z.strictObject({ updated: z.literal(true) }).parse(result.result);
        return this.runtime.getBot(botId);
      }
      if (subresource === 'permissions' && method === 'GET') {
        const row = this.store.read((db) => db.prepare('SELECT p.id AS profileId,p.version AS version,p.profile AS profile FROM bots b JOIN permission_profiles p ON p.bot_id=b.id AND p.id=b.current_permission_profile_id WHERE b.id=?').get(botId)) as Row | undefined;
        if (!row) throw new AdminRequestError(404, 'not_found');
        return { profileId: row.profileId, version: row.version, profile: JSON.parse(String(row.profile)) };
      }
      if (subresource === 'permissions' && method === 'PATCH') {
        const value = this.#object(body);
        if (Object.keys(value).some((key) => key !== 'expectedConfigRevision' && key !== 'profile')
          || !Number.isSafeInteger(value.expectedConfigRevision) || !this.#isObject(value.profile)) throw new AdminRequestError(400, 'invalid_request');
        const result = await this.modelWrites.submitCommand('runtime.bot.configure', {
          principalId: localAdministratorPrincipalId, botId, expectedConfigRevision: Number(value.expectedConfigRevision),
          update: { permissionProfile: value.profile },
        }, { priority: 'critical' });
        z.strictObject({ updated: z.literal(true) }).parse(result.result);
        return this.runtime.getBot(botId);
      }
      if (subresource === 'reset' && method === 'POST') {
        const response = await this.modelWrites.submitCommand('runtime.bot.context.reset', {
          principalId: localAdministratorPrincipalId, botId,
        }, { priority: 'critical' });
        const contextVersion = z.strictObject({ contextVersion: z.number().int().positive() }).parse(response.result).contextVersion;
        return { botId, contextVersion };
      }
      if (subresource === 'pause' && method === 'POST') {
        const response = await this.modelWrites.submitCommand('runtime.bot.lifecycle.set', {
          principalId: localAdministratorPrincipalId, botId, target: 'paused',
        }, { priority: 'critical' });
        z.strictObject({ updated: z.literal(true) }).parse(response.result);
        return { botId, lifecycleStatus: 'paused' };
      }
      if (subresource === 'resume' && method === 'POST') {
        const response = await this.modelWrites.submitCommand('runtime.bot.lifecycle.set', {
          principalId: localAdministratorPrincipalId, botId, target: 'enabled',
        }, { priority: 'critical' });
        z.strictObject({ updated: z.literal(true) }).parse(response.result);
        return { botId, lifecycleStatus: 'enabled' };
      }
    }
    if (method === 'POST' && path === '/api/api-keys') return this.#issueApiKey(body);
    if (method === 'GET' && path === '/api/api-keys') {
      return this.store.read((db) => db.prepare('SELECT k.id AS apiKeyId,k.principal_id AS principalId,p.name AS name,p.scope AS scope,k.status AS status,k.expires_at AS expiresAt,p.created_at AS createdAt,k.revoked_at AS revokedAt FROM api_keys k JOIN principals p ON p.id=k.principal_id WHERE k.deleted_at IS NULL ORDER BY p.created_at DESC,k.id').all());
    }
    if (method === 'GET' && path === '/api/audit') {
      return this.store.read((db) => db.prepare('SELECT id,principal_id AS principalId,bot_id AS botId,run_id AS runId,action,decision,payload,created_at AS createdAt FROM audit_log ORDER BY id DESC LIMIT 100').all());
    }
    if (method === 'GET' && path === '/api/secrets') {
      return this.store.read((db) => db.prepare('SELECT id,name,provider,external_ref AS externalRef,status,created_at AS createdAt,updated_at AS updatedAt FROM secret_refs WHERE deleted_at IS NULL ORDER BY name').all());
    }
    const secretMatch = /^\/api\/secrets\/([^/]+)$/.exec(path);
    if (secretMatch) {
      const name = this.#decode(secretMatch[1]!);
      if (!/^[a-z][a-z0-9._-]{0,127}$/.test(name)) throw new AdminRequestError(400, 'invalid_secret_name');
      if (method === 'PUT') {
        const value = this.#object(body);
        if (Object.keys(value).some((key) => key !== 'provider' && key !== 'externalRef')
          || value.provider !== 'env' || typeof value.externalRef !== 'string'
          || !/^env:[A-Z][A-Z0-9_]{0,127}$/.test(value.externalRef)) throw new AdminRequestError(400, 'invalid_secret_reference');
        const externalRef = value.externalRef as string;
        const result = await this.modelWrites.submitCommand('admin.secret.put', { id: randomUUID(), name, externalRef, now: Date.now() });
        return result.result;
      }
      if (method === 'DELETE') {
        const result = await this.modelWrites.submitCommand('admin.secret.revoke', { name, now: Date.now() });
        if (isCommandError(result.result, 'not_found')) throw new AdminRequestError(404, 'not_found');
        return result.result;
      }
    }
    const keyMatch = /^\/api\/api-keys\/([^/]+)$/.exec(path);
    if (method === 'DELETE' && keyMatch) {
      const id = this.#decode(keyMatch[1]!);
      const result = await this.modelWrites.submitCommand('admin.api_key.revoke', { apiKeyId: id, now: Date.now() });
      if (isCommandError(result.result, 'not_found')) throw new AdminRequestError(404, 'not_found');
      return result.result;
    }
    if (method === 'POST' && path === '/api/bots') throw new AdminRequestError(409, 'method_not_allowed');
    throw new AdminRequestError(404, 'not_found');
  }

  #validateMemoryValue(value: Record<string, unknown>, requireKey: boolean, requireRevision: boolean): void {
    const allowed = new Set(['key','value','contentTrust','provenance',...(requireRevision ? ['expectedRevision'] : [])]);
    if (Object.keys(value).some((key) => !allowed.has(key))) throw new AdminRequestError(400, 'invalid_memory_request');
    if (requireKey && (typeof value.key !== 'string' || !value.key.trim() || value.key.trim().length > 256)) throw new AdminRequestError(400, 'invalid_memory_key');
    if (!Object.hasOwn(value, 'value') || value.value === undefined) throw new AdminRequestError(400, 'memory_value_required');
    if (value.contentTrust !== undefined && !['trusted','untrusted','mixed','unknown'].includes(String(value.contentTrust))) throw new AdminRequestError(400, 'invalid_memory_trust');
    if (value.provenance !== undefined && (!Array.isArray(value.provenance) || value.provenance.length > 128)) throw new AdminRequestError(400, 'invalid_memory_provenance');
  }

  #capabilities(value: unknown): value is ModelCapability[] {
    const supported = ['text','tools','vision','json','streaming','reasoning'];
    return Array.isArray(value) && value.length <= supported.length && value.every((item) => typeof item === 'string' && supported.includes(item)) && new Set(value).size === value.length;
  }

  #channelValue(body: unknown, revision = false): ChannelInput {
    const value = this.#object(body);
    const allowed = new Set(['id','name','protocol','enabled','priority','weight','timeoutMs','maxConcurrentRequests','credentialRef','adapterConfig','retryPolicy',...(revision?['expectedRevision']:[])]);
    if (Object.keys(value).some((key)=>!allowed.has(key)) || typeof value.id!=='string' || !value.id.trim() || typeof value.name!=='string'
      || !['mock','openai-responses','openai-chat','anthropic-messages','google-generate-content'].includes(String(value.protocol))
      || (value.enabled!==undefined&&typeof value.enabled!=='boolean') || (value.priority!==undefined&&(!Number.isSafeInteger(value.priority)||Number(value.priority)<0))
      || (value.weight!==undefined&&(!Number.isSafeInteger(value.weight)||Number(value.weight)<1)) || (value.timeoutMs!==undefined&&(!Number.isSafeInteger(value.timeoutMs)||Number(value.timeoutMs)<1))
      || (value.maxConcurrentRequests!==undefined&&value.maxConcurrentRequests!==null&&(!Number.isSafeInteger(value.maxConcurrentRequests)||Number(value.maxConcurrentRequests)<1))
      || (value.credentialRef!==undefined&&value.credentialRef!==null&&typeof value.credentialRef!=='string')
      || (value.adapterConfig!==undefined&&!this.#isObject(value.adapterConfig)) || (value.retryPolicy!==undefined&&!this.#isObject(value.retryPolicy))) throw new AdminRequestError(400,'invalid_channel');
    return { id:value.id,name:value.name,protocol:value.protocol as AdapterProtocol,...(typeof value.enabled==='boolean'?{enabled:value.enabled}:{}),
      ...(Number.isSafeInteger(value.priority)?{priority:Number(value.priority)}:{}),...(Number.isSafeInteger(value.weight)?{weight:Number(value.weight)}:{}),
      ...(Number.isSafeInteger(value.timeoutMs)?{timeoutMs:Number(value.timeoutMs)}:{}),...(value.maxConcurrentRequests===null?{maxConcurrentRequests:null}:Number.isSafeInteger(value.maxConcurrentRequests)?{maxConcurrentRequests:Number(value.maxConcurrentRequests)}:{}),
      ...(typeof value.credentialRef==='string'||value.credentialRef===null?{credentialRef:value.credentialRef as string|null}:{}),...(this.#isObject(value.adapterConfig)?{adapterConfig:value.adapterConfig}:{}),...(this.#isObject(value.retryPolicy)?{retryPolicy:value.retryPolicy}:{}) };
  }

  async #issueApiKey(body: unknown): Promise<unknown> {
    const value = this.#object(body);
    const allowed = new Set(['name', 'roles', 'botIds', 'allBots', 'expiresAt']);
    if (Object.keys(value).some((key) => !allowed.has(key))) throw new AdminRequestError(400, 'invalid_request');
    if (typeof value.name !== 'string' || !value.name.trim() || value.name.trim().length > 160
      || !Array.isArray(value.roles) || !value.roles.length || value.roles.some((role) => role !== 'client' && role !== 'approver')
      || !Array.isArray(value.botIds) || value.botIds.length > 500
      || (value.allBots !== undefined && typeof value.allBots !== 'boolean')
      || (value.allBots === true && value.botIds.length > 0)
      || value.botIds.some((id) => typeof id !== 'string' || !id.trim())
      || new Set(value.roles).size !== value.roles.length || new Set(value.botIds).size !== value.botIds.length) {
      throw new AdminRequestError(400, 'invalid_scope');
    }
    const roles = value.roles as Array<'client' | 'approver'>;
    const botIds = value.botIds as string[];
    const name = (value.name as string).trim();
    if (value.expiresAt !== undefined && value.expiresAt !== null
      && (typeof value.expiresAt !== 'number' || !Number.isSafeInteger(value.expiresAt) || value.expiresAt <= Date.now())) {
      throw new AdminRequestError(400, 'invalid_expiration');
    }
    const expiresAt: number | null = typeof value.expiresAt === 'number' ? value.expiresAt : null;
    const principalId = randomUUID();
    const apiKeyId = randomUUID();
    const apiKey = randomBytes(32).toString('base64url');
    const now = Date.now();
    const result = await this.modelWrites.submitCommand('admin.api_key.issue', {
      principalId, apiKeyId, name, roles, botIds, ...(value.allBots === true ? { allBots: true } : {}), keyHash: createHash('sha256').update(apiKey).digest('hex'), expiresAt, now,
    });
    if (isCommandError(result.result, 'bot_scope_not_found')) throw new AdminRequestError(404, 'bot_scope_not_found');
    return { apiKeyId, principalId, apiKey, expiresAt };
  }

  async #audit(action: string, decision: string, payload: Record<string, unknown>, botId?: string): Promise<void> {
    await this.modelWrites.submitCommand('admin.audit.append', { action, decision, payload, ...(botId ? { botId } : {}), now: Date.now() });
  }

  #backupRetentionReferences(): Array<{ backupId: string; destination: string; createdAt: string; manifestSha256: string }> {
    return this.store.read((database) => database.prepare(`SELECT json_extract(payload,'$.backupId') AS backupId,
        json_extract(payload,'$.destination') AS destination,json_extract(payload,'$.createdAt') AS createdAt,
        json_extract(payload,'$.manifestSha256') AS manifestSha256 FROM audit_log
      WHERE action='backup.created' AND decision='allow' ORDER BY id`).all() as Row[])
      .filter((row): row is Row & { backupId: string; destination: string; createdAt: string; manifestSha256: string } =>
        typeof row.backupId === 'string' && /^[0-9a-f-]{36}$/i.test(row.backupId)
        && typeof row.destination === 'string' && isAbsolute(row.destination)
        && typeof row.createdAt === 'string' && typeof row.manifestSha256 === 'string' && /^[0-9a-f]{64}$/.test(row.manifestSha256))
      .map((row) => ({ backupId: row.backupId, destination: resolve(row.destination), createdAt: row.createdAt, manifestSha256: row.manifestSha256 }));
  }

  #protectedBackupIds(): ReadonlySet<string> {
    const ids = this.store.read((database) => database.prepare(`SELECT json_extract(payload,'$.backupId') AS backupId FROM audit_log
      WHERE decision='allow' AND action IN ('restore.resume','restore.run_disposition')`).all() as Row[])
      .map((row) => row.backupId)
      .filter((backupId): backupId is string => typeof backupId === 'string' && /^[0-9a-f-]{36}$/i.test(backupId));
    return new Set(ids);
  }

  async #operationsStatus(): Promise<Record<string, unknown>> {
    const backupIntent = await this.quiescentBackup.getIntent();
    const restoreState = await readRestoreState(this.config.dataDir);
    if (!backupIntent && !restoreState) await this.persistentAlerts.reconcile();
    let diagnostics: ReturnType<GatewayStore['getDiagnostics']> | undefined;
    let runsByStatus: Array<{ status: string; count: number }> = [];
    let unknownInvocations = 0;
    let unknownUsage = 0;
    if (this.store.isHealthy) {
      try {
        diagnostics = this.store.getDiagnostics();
        const snapshot = this.store.read((db) => ({
          runs: db.prepare('SELECT status,COUNT(*) AS count FROM runs GROUP BY status ORDER BY status').all() as Row[],
          invocations: db.prepare("SELECT COUNT(*) AS count FROM model_invocations WHERE status='unknown'").get() as Row,
          usage: db.prepare("SELECT COUNT(*) AS count FROM usage WHERE usage_status='unknown' OR cost_status='unknown'").get() as Row,
        }));
        runsByStatus = snapshot.runs.map((row) => ({ status: String(row.status), count: Number(row.count) }));
        unknownInvocations = Number(snapshot.invocations.count);
        unknownUsage = Number(snapshot.usage.count);
      } catch {
        // Keep the remaining liveness and filesystem observations available when SQLite is unhealthy.
      }
    }
    const fileSize = async (path: string): Promise<number | null> => {
      try { return (await stat(path)).size; }
      catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 0 : null; }
    };
    let filesystemFreeBytes: number | null = null;
    try {
      const filesystem = await statfs(this.config.dataDir);
      const free = filesystem.bavail * filesystem.bsize;
      if (Number.isSafeInteger(free)) filesystemFreeBytes = free;
    } catch { /* Filesystem statistics are best-effort observations, not a safety guarantee. */ }
    const statuses = Object.fromEntries(runsByStatus.map(({ status, count }) => [status, count]));
    const minFreeDiskBytes = this.config.workspace?.global.min_free_disk_bytes ?? warningFreeBytes;
    const storageObservation = classifyDataFilesystemFreeBytes(filesystemFreeBytes, minFreeDiskBytes);
    const unresolvedRunCount = ['recovering', 'manual_review', 'awaiting_approval', 'cancelling']
      .reduce((total, status) => total + (statuses[status] ?? 0), 0);
    const readiness = this.readiness.snapshot();
    let alertSummary: ReturnType<PersistentAlertService['getSummary']> | undefined;
    let workspaceUsage: Record<string, unknown> = { status: 'unavailable', botCount: 0, staleBotCount: 0, totals: null, statusCounts: {} };
    if (this.store.isHealthy) {
      try { alertSummary = this.persistentAlerts.getSummary(); }
      catch { /* Keep operational status available if the Alert query fails. */ }
      try {
        const items = this.workspaceUsage.list();
        const botCount = Number(this.store.read((db) => (db.prepare('SELECT COUNT(*) AS count FROM bots').get() as Row).count));
        const scanInterval = this.config.workspace?.protection.scan_interval ?? '60s';
        const staleBefore = Date.now() - Number(scanInterval.slice(0, -1)) * 1_000 * 2;
        const statusCounts = Object.fromEntries([...new Set(items.map((item) => item.scanStatus))]
          .sort().map((status) => [status, items.filter((item) => item.scanStatus === status).length]));
        const accounted = items.filter((item) => item.scanStatus !== 'unavailable');
        const totalBytes = accounted.reduce((sum, item) => sum + item.totalBytes, 0);
        const totalFiles = accounted.reduce((sum, item) => sum + item.fileCount, 0);
        workspaceUsage = {
          status: items.length === botCount && items.every((item) => item.scannedAt >= staleBefore) ? 'current' : 'stale',
          botCount,
          scannedBotCount: items.length,
          staleBotCount: items.filter((item) => item.scannedAt < staleBefore).length + Math.max(0, botCount - items.length),
          totals: { bytes: totalBytes, files: totalFiles },
          statusCounts,
          items: items.slice(0, 200),
          itemsTruncated: items.length > 200,
        };
      } catch { /* Usage is best-effort accounting; it must not hide operational status. */ }
    }
    const databaseBytes = await fileSize(this.store.databasePath);
    const walBytes = await fileSize(`${this.store.databasePath}-wal`);
    const toolCapabilities = resolveToolCapabilities(this.config);
    const resourceSafety = await observeNativeResources(this.store);
    return {
      observedAt: Date.now(),
      liveness: 'alive',
      readiness,
      capability: { ...toolCapabilities, tools: toolCapabilities.tools.map((tool) => tool.name), modelAdapter: readiness.modelAdapter },
      resourceSafety,
      recovery: { runCountsByStatus: statuses, unresolvedRunCount, unknownModelInvocations: unknownInvocations, unknownUsageRecords: unknownUsage },
      storage: {
        status: storageObservation.status,
        databasePath: this.store.databasePath,
        databaseBytes,
        walBytes,
        filesystemFreeBytes,
        lowSpaceThresholdBytes: minFreeDiskBytes,
        admissionGate: {
          status: storageObservation.status === 'unavailable' ? 'blocked_unknown' : storageObservation.status === 'available' ? 'open' : 'blocked_low_space',
          minFreeBytes: minFreeDiskBytes,
          criticalThresholdBytes: criticalFreeBytes,
        },
        diagnostics: diagnostics ?? null,
        runStorageCapacity: { ...this.runStorageCapacity.snapshot(), capacityBlockedRuns: this.agentLoop.capacityBlockedRunCount },
      },
      workspaceUsage,
      walMaintenance: this.walMaintenance.snapshot(),
      alerts: { status: alertSummary ? 'available' : 'unavailable', ...(alertSummary ?? {}) },
      maintenanceMode: {
        status: 'supported',
        mode: this.store.getSystemMode(),
        backupIntent: backupIntent ? { backupId: backupIntent.backupId, stage: backupIntent.stage, createdAt: backupIntent.createdAt } : null,
        restoreQuarantine: restoreState ? {
          backupId: restoreState.backupId,
          stage: restoreState.stage,
          createdAt: restoreState.createdAt,
          updatedAt: restoreState.updatedAt,
          dataEpochBefore: restoreState.dataEpochBefore,
          dataEpochAfter: restoreState.dataEpochAfter,
          historicalRunsInManualReview: restoreState.historicalRunsInManualReview,
          queuedRunsAborted: restoreState.queuedRunsAborted,
          completedComponents: restoreState.completedComponents,
        } : null,
      },
    };
  }

  async #prepareBotWorkspace(input: string, excludeBotId?: string, botName = 'QorkBot'): Promise<string> {
    if (!input.trim() || !isAbsolute(input)) throw new AdminRequestError(400, 'invalid_workspace_path');
    const workspace = resolve(input);
    if (workspace === dirname(workspace)) throw new AdminRequestError(400, 'invalid_workspace_path');
    const data = resolve(this.config.dataDir);
    const inside = (parent: string, child: string) => {
      const rel = relative(parent, child);
      return !rel || rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
    };
    if (inside(workspace, data) || inside(data, workspace) && !inside(resolve(data, 'workspaces'), workspace)
      || workspace === resolve(data, 'workspaces')) throw new AdminRequestError(400, 'unsafe_workspace_path');
    const existing = this.store.read((db) => db.prepare("SELECT id FROM bots WHERE workspace_path=? AND lifecycle_status<>'deleted' AND (? IS NULL OR id<>?)")
      .get(workspace, excludeBotId ?? null, excludeBotId ?? null));
    if (existing) throw new AdminRequestError(409, 'workspace_in_use');
    if (this.store.read((db) => retainedWorkspaceHasUnresolvedExecutions(db, workspace))) {
      throw new AdminRequestError(409, 'workspace_recovery_pending');
    }
    let ancestor = workspace;
    try {
      while (true) {
        try {
          const info = await lstat(ancestor);
          if (!info.isDirectory() || await realpath(ancestor) !== ancestor) throw new AdminRequestError(400, 'invalid_workspace_path');
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || ancestor === dirname(ancestor)) throw error;
          ancestor = dirname(ancestor);
        }
      }
      await mkdir(workspace, { recursive: true, mode: 0o700 });
      if (await realpath(workspace) !== workspace || !(await lstat(workspace)).isDirectory()) throw new AdminRequestError(400, 'invalid_workspace_path');
      if (!isSafeWorkspaceRoot(workspace, data)) throw new AdminRequestError(400, 'unsafe_workspace_path');
      await initializeBotWorkspace(workspace, botName);
    } catch (error) {
      if (error instanceof AdminRequestError) throw error;
      throw new AdminRequestError(400, 'workspace_create_failed');
    }
    return workspace;
  }

  #object(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new AdminRequestError(400, 'invalid_request');
    return value as Record<string, unknown>;
  }

  #isObject(value: unknown): value is Record<string, unknown> { return Boolean(value && typeof value === 'object' && !Array.isArray(value)); }

  #decode(value: string): string {
    try { return decodeURIComponent(value); }
    catch { throw new AdminRequestError(400, 'invalid_path'); }
  }

  async #removeStaleSocket(): Promise<void> {
    let info;
    try { info = await lstat(this.socketPath); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    if (!info.isSocket()) throw new Error('Refusing to replace a non-socket at the Admin Socket path.');
    const active = await new Promise<boolean>((resolve, reject) => {
      const client = createConnection(this.socketPath);
      client.once('connect', () => { client.destroy(); resolve(true); });
      client.once('error', (error: NodeJS.ErrnoException) => {
        if (error.code === 'ECONNREFUSED' || error.code === 'ENOENT') resolve(false);
        else reject(error);
      });
      client.setTimeout(1000, () => client.destroy(new Error('Timed out probing existing Admin Socket.')));
    });
    if (active) throw new Error('Another Gateway is already listening on the Admin Socket.');
    await unlink(this.socketPath);
  }

  async close(): Promise<void> {
    const server = this.#server;
    if (!server) return;
    this.#server = undefined;
    if (server.listening) {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
    try {
      const info = await lstat(this.socketPath);
      if (this.#inode && info.isSocket() && info.dev === this.#inode.dev && info.ino === this.#inode.ino) await unlink(this.socketPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    this.#inode = undefined;
  }
}
