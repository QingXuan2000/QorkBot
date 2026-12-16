import type { Logger } from 'pino';
import type { GatewayStore, WalCheckpointResult } from '../store/sqlite-store.js';

export interface WalMaintenanceSnapshot {
  status: 'available' | 'busy' | 'pressure' | 'unavailable';
  checkedAt: number | null;
  busy: number | null;
  logPages: number | null;
  checkpointedPages: number | null;
  walBytes: number | null;
  checkpointThresholdBytes: number;
  pressureThresholdBytes: number;
  recoveryThresholdBytes: number;
}

export interface WalMaintenancePolicy {
  checkpoint_threshold_bytes: number;
  pressure_threshold_bytes: number;
  recovery_threshold_bytes: number;
}

export class WalMaintenanceService {
  #timer: NodeJS.Timeout | undefined;
  #operation: Promise<void> | undefined;
  #started = false;
  #stopped = false;
  #paused = false;
  #pressureLatched = false;
  #signal: AbortSignal | undefined;
  #snapshot: WalMaintenanceSnapshot = {
    status: 'unavailable', checkedAt: null, busy: null, logPages: null, checkpointedPages: null, walBytes: null,
    checkpointThresholdBytes: 67_108_864, pressureThresholdBytes: 268_435_456, recoveryThresholdBytes: 134_217_728,
  };

  constructor(
    private readonly store: GatewayStore,
    private readonly logger: Logger,
    private readonly intervalMs = 60_000,
    private readonly now: () => number = Date.now,
    private readonly policy: WalMaintenancePolicy = { checkpoint_threshold_bytes: 67_108_864, pressure_threshold_bytes: 268_435_456, recovery_threshold_bytes: 134_217_728 },
  ) {
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 1_000) throw new RangeError('WAL maintenance interval must be a positive bounded integer.');
    if (![policy.checkpoint_threshold_bytes, policy.pressure_threshold_bytes, policy.recovery_threshold_bytes].every((value) => Number.isSafeInteger(value) && value > 0)
      || policy.checkpoint_threshold_bytes >= policy.pressure_threshold_bytes
      || policy.recovery_threshold_bytes >= policy.pressure_threshold_bytes) throw new RangeError('WAL maintenance thresholds must be positive, with checkpoint and recovery below pressure.');
    this.#snapshot = { ...this.#snapshot, checkpointThresholdBytes: policy.checkpoint_threshold_bytes, pressureThresholdBytes: policy.pressure_threshold_bytes, recoveryThresholdBytes: policy.recovery_threshold_bytes };
  }

  async start(signal?: AbortSignal, initiallyPaused = false): Promise<void> {
    if (this.#started || this.#stopped) return;
    this.#started = true;
    this.#signal = signal;
    this.#paused = initiallyPaused;
    signal?.addEventListener('abort', () => { void this.stop(); }, { once: true });
    if (this.#paused) return;
    await this.reconcile();
    this.#schedule();
  }

  async pause(): Promise<void> {
    if (this.#stopped) return;
    this.#paused = true;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
    await this.#operation;
  }

  async resume(): Promise<void> {
    if (this.#stopped || !this.#paused) return;
    this.#paused = false;
    if (!this.#started) this.#started = true;
    await this.reconcile();
    this.#schedule();
  }

  async stop(): Promise<void> {
    if (this.#stopped) return this.#operation;
    this.#stopped = true;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
    await this.#operation;
  }

  async reconcile(): Promise<void> {
    if (this.#stopped || this.#paused || this.#signal?.aborted || !this.store.isHealthy) return;
    if (this.#operation) return this.#operation;
    this.#operation = this.store.checkpointWal('PASSIVE').then(async (result) => {
      let observed = result;
      if (result.walBytes >= this.policy.checkpoint_threshold_bytes) {
        try { observed = await this.store.checkpointWal('TRUNCATE'); }
        catch (error) { this.logger.warn({ event: 'gateway.wal.truncate_failed', err: error, walBytes: result.walBytes }, 'Bounded WAL truncate checkpoint failed'); }
      }
      this.#snapshot = this.#toSnapshot(observed);
      if (this.#snapshot.status === 'pressure') this.logger.error({ event: 'gateway.wal.capacity_pressure', ...this.#snapshot }, 'WAL capacity pressure closed new dispatch');
      else if (observed.busy > 0) this.logger.warn({ event: 'gateway.wal.checkpoint_busy', ...this.#snapshot }, 'WAL checkpoint could not advance all frames');
      else this.logger.debug({ event: 'gateway.wal.checkpoint_completed', ...this.#snapshot }, 'WAL checkpoint completed');
    }).catch((error: unknown) => {
      this.#snapshot = { ...this.#snapshot, status: 'unavailable', checkedAt: this.now(), busy: null, logPages: null, checkpointedPages: null, walBytes: null };
      this.logger.error({ event: 'gateway.wal.checkpoint_failed', err: error }, 'WAL checkpoint failed');
    }).finally(() => { this.#operation = undefined; });
    return this.#operation;
  }

  snapshot(): WalMaintenanceSnapshot { return { ...this.#snapshot }; }

  #schedule(): void {
    if (this.#stopped || this.#paused || this.#timer || this.#signal?.aborted) return;
    this.#timer = setInterval(() => { void this.reconcile(); }, this.intervalMs);
    this.#timer.unref();
  }

  #toSnapshot(result: WalCheckpointResult): WalMaintenanceSnapshot {
    const values = [result.busy, result.logPages, result.checkpointedPages, result.walBytes];
    if (values.some((value) => !Number.isSafeInteger(value) || value < 0)) {
      return { ...this.#snapshot, status: 'unavailable', checkedAt: this.now(), busy: null, logPages: null, checkpointedPages: null, walBytes: null };
    }
    if (result.walBytes >= this.policy.pressure_threshold_bytes) this.#pressureLatched = true;
    else if (this.#pressureLatched && result.walBytes < this.policy.recovery_threshold_bytes) this.#pressureLatched = false;
    const status = this.#pressureLatched ? 'pressure' : result.busy > 0 ? 'busy' : 'available';
    return {
      ...this.#snapshot, status, checkedAt: this.now(), busy: result.busy,
      logPages: result.logPages, checkpointedPages: result.checkpointedPages, walBytes: result.walBytes,
    };
  }
}
