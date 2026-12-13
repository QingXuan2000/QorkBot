import { describe, expect, it } from 'vitest';
import { classifyDataFilesystemFreeBytes, criticalFreeBytes, hasWorkspaceMutationDiskHeadroom, isStorageAdmissionAvailable,
  observeWorkspaceFilesystem, warningFreeBytes } from '../src/modules/ops/storage-policy.js';

describe('C3 storage admission policy', () => {
  it('blocks new admissions below the 5 GiB reserve and when the capacity probe is unknown', () => {
    const warning = classifyDataFilesystemFreeBytes(warningFreeBytes - 1);
    expect(warning).toEqual({ status: 'warning', freeBytes: warningFreeBytes - 1 });
    expect(isStorageAdmissionAvailable(warning)).toBe(false);

    const boundary = classifyDataFilesystemFreeBytes(criticalFreeBytes);
    expect(boundary).toEqual({ status: 'warning', freeBytes: criticalFreeBytes });
    expect(isStorageAdmissionAvailable(boundary)).toBe(false);

    const critical = classifyDataFilesystemFreeBytes(criticalFreeBytes - 1);
    expect(critical).toEqual({ status: 'low_space', freeBytes: criticalFreeBytes - 1 });
    expect(isStorageAdmissionAvailable(critical)).toBe(false);

    const unknown = classifyDataFilesystemFreeBytes(null);
    expect(unknown).toEqual({ status: 'unavailable', freeBytes: null });
    expect(isStorageAdmissionAvailable(unknown)).toBe(false);
    expect(isStorageAdmissionAvailable(classifyDataFilesystemFreeBytes(warningFreeBytes))).toBe(true);
    expect(isStorageAdmissionAvailable(classifyDataFilesystemFreeBytes(criticalFreeBytes + 1))).toBe(false);
  });

  it('uses the configured global minimum free-space reserve consistently', () => {
    const configuredMinimum = 2_000_000_000;
    expect(classifyDataFilesystemFreeBytes(configuredMinimum - 1, configuredMinimum))
      .toEqual({ status: 'warning', freeBytes: configuredMinimum - 1 });
    expect(isStorageAdmissionAvailable(classifyDataFilesystemFreeBytes(configuredMinimum - 1, configuredMinimum))).toBe(false);
    expect(isStorageAdmissionAvailable(classifyDataFilesystemFreeBytes(configuredMinimum, configuredMinimum))).toBe(true);
    expect(classifyDataFilesystemFreeBytes(criticalFreeBytes - 1, configuredMinimum).status).toBe('low_space');
    expect(classifyDataFilesystemFreeBytes(criticalFreeBytes, 0)).toEqual({ status: 'unavailable', freeBytes: null });
  });

  it('keeps the configured free-space reserve after a mutation temporary-file peak', () => {
    expect(hasWorkspaceMutationDiskHeadroom({ status: 'available', freeBytes: 1_025 }, 25, 1_000)).toBe(true);
    expect(hasWorkspaceMutationDiskHeadroom({ status: 'available', freeBytes: 1_024 }, 25, 1_000)).toBe(false);
    expect(hasWorkspaceMutationDiskHeadroom({ status: 'warning', freeBytes: 1_025 }, 25, 1_000)).toBe(false);
    expect(hasWorkspaceMutationDiskHeadroom({ status: 'unavailable', freeBytes: null }, 0, 1_000)).toBe(false);
    expect(hasWorkspaceMutationDiskHeadroom({ status: 'available', freeBytes: 1_025 }, -1, 1_000)).toBe(false);
    expect(hasWorkspaceMutationDiskHeadroom({ status: 'available', freeBytes: Number.MAX_SAFE_INTEGER }, 1, Number.MAX_SAFE_INTEGER)).toBe(false);
  });

  it('checks a not-yet-created Workspace against the filesystem of its existing parent', () => {
    const observation = observeWorkspaceFilesystem(`${process.cwd()}/not-created-workspace`, 1);
    expect(observation.status).toBe('available');
    expect(observation.freeBytes).toEqual(expect.any(Number));
    expect(observeWorkspaceFilesystem(`${process.cwd()}/missing-parent/not-created-workspace`, 1))
      .toEqual({ status: 'unavailable', freeBytes: null });
  });
});
