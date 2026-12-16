import { describe, expect, it, vi } from 'vitest';
import pino from 'pino';
import type { GatewayStore } from '../src/modules/store/sqlite-store.js';
import { WalMaintenanceService } from '../src/modules/ops/wal-maintenance.js';

describe('C3 bounded WAL maintenance', () => {
  it('runs a passive checkpoint on resume, reports progress, and pauses cleanly', async () => {
    const checkpointWal = vi.fn<GatewayStore['checkpointWal']>().mockResolvedValue({
      busy: 0, logPages: 12, checkpointedPages: 12, walBytes: 49_152,
    });
    const store = { isHealthy: true, checkpointWal } as unknown as GatewayStore;
    const service = new WalMaintenanceService(store, pino({ level: 'silent' }), 60_000, () => 1_800_000_000_000);

    await service.start(undefined, true);
    expect(checkpointWal).not.toHaveBeenCalled();
    service.resume();
    await service.reconcile();
    expect(checkpointWal).toHaveBeenCalledTimes(1);
    expect(service.snapshot()).toMatchObject({
      status: 'available', checkedAt: 1_800_000_000_000, busy: 0, logPages: 12, checkpointedPages: 12, walBytes: 49_152,
    });
    await service.pause();
    await service.reconcile();
    expect(checkpointWal).toHaveBeenCalledTimes(1);
    await service.stop();
  });

  it('reports busy or invalid checkpoint observations without claiming capacity is available', async () => {
    const checkpointWal = vi.fn<GatewayStore['checkpointWal']>()
      .mockResolvedValueOnce({ busy: 1, logPages: 10, checkpointedPages: 3, walBytes: 40_960 })
      .mockResolvedValueOnce({ busy: -1, logPages: 0, checkpointedPages: 0, walBytes: 0 });
    const store = { isHealthy: true, checkpointWal } as unknown as GatewayStore;
    const service = new WalMaintenanceService(store, pino({ level: 'silent' }));

    await service.reconcile();
    expect(service.snapshot()).toMatchObject({ status: 'busy', busy: 1, logPages: 10, checkpointedPages: 3 });
    await service.reconcile();
    expect(service.snapshot()).toMatchObject({ status: 'unavailable', busy: null, walBytes: null });
    await service.stop();
  });

  it('tries TRUNCATE at the checkpoint threshold and gates pressure with a recovery hysteresis', async () => {
    const checkpointWal = vi.fn<GatewayStore['checkpointWal']>()
      .mockResolvedValueOnce({ busy: 0, logPages: 150, checkpointedPages: 150, walBytes: 120 })
      .mockResolvedValueOnce({ busy: 1, logPages: 140, checkpointedPages: 80, walBytes: 110 })
      .mockResolvedValueOnce({ busy: 0, logPages: 80, checkpointedPages: 80, walBytes: 70 })
      .mockResolvedValueOnce({ busy: 0, logPages: 80, checkpointedPages: 80, walBytes: 70 })
      .mockResolvedValueOnce({ busy: 0, logPages: 40, checkpointedPages: 40, walBytes: 49 })
      .mockResolvedValueOnce({ busy: 0, logPages: 40, checkpointedPages: 40, walBytes: 49 });
    const store = { isHealthy: true, checkpointWal } as unknown as GatewayStore;
    const policy = { checkpoint_threshold_bytes: 40, pressure_threshold_bytes: 100, recovery_threshold_bytes: 50 };
    const service = new WalMaintenanceService(store, pino({ level: 'silent' }), 60_000, () => 1_800_000_000_000, policy);

    await service.start();
    expect(checkpointWal.mock.calls.map(([mode]) => mode)).toEqual(['PASSIVE', 'TRUNCATE']);
    expect(service.snapshot().status).toBe('pressure');
    await service.reconcile();
    expect(service.snapshot().status).toBe('pressure');
    await service.reconcile();
    expect(service.snapshot().status).toBe('available');
    await service.stop();
  });
});
