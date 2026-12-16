import { describe, expect, it } from 'vitest';
import { ReadinessService } from '../src/modules/core/readiness.js';

describe('Readiness WAL capacity gate', () => {
  it('closes readiness for unknown WAL state and pressure, then reopens after recovery', () => {
    const readiness = new ReadinessService();
    readiness.setStorageProvider(() => ({ status: 'available', freeBytes: 10_000_000_000 }));
    readiness.setStorageWriterAvailable(true);
    readiness.setWalProvider(() => ({
      status: 'unavailable', checkedAt: null, walBytes: null,
      checkpointThresholdBytes: 64, pressureThresholdBytes: 256, recoveryThresholdBytes: 128,
    }));
    readiness.markReady();
    expect(readiness.snapshot().ready).toBe(false);

    readiness.setWalProvider(() => ({
      status: 'pressure', checkedAt: 1, walBytes: 256,
      checkpointThresholdBytes: 64, pressureThresholdBytes: 256, recoveryThresholdBytes: 128,
    }));
    expect(readiness.snapshot()).toMatchObject({ ready: false, wal: { status: 'pressure', walBytes: 256 } });

    readiness.setWalProvider(() => ({
      status: 'available', checkedAt: 2, walBytes: 127,
      checkpointThresholdBytes: 64, pressureThresholdBytes: 256, recoveryThresholdBytes: 128,
    }));
    expect(readiness.snapshot()).toMatchObject({ ready: true, wal: { status: 'available', walBytes: 127 } });
  });
});
