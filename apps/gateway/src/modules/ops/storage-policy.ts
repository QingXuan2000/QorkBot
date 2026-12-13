import { statfsSync } from 'node:fs';
import { dirname } from 'node:path';

export const warningFreeBytes = 5_368_709_120;
export const criticalFreeBytes = 536_870_912;

export type StorageObservation =
  | { status: 'available'; freeBytes: number }
  | { status: 'warning'; freeBytes: number }
  | { status: 'low_space'; freeBytes: number }
  | { status: 'unavailable'; freeBytes: null };

export function classifyDataFilesystemFreeBytes(freeBytes: number | null, minFreeBytes = warningFreeBytes): StorageObservation {
  if (!Number.isSafeInteger(minFreeBytes) || minFreeBytes < 1) return { status: 'unavailable', freeBytes: null };
  if (freeBytes === null || !Number.isSafeInteger(freeBytes) || freeBytes < 0) return { status: 'unavailable', freeBytes: null };
  if (freeBytes < criticalFreeBytes) return { status: 'low_space', freeBytes };
  if (freeBytes < minFreeBytes) return { status: 'warning', freeBytes };
  return { status: 'available', freeBytes };
}

export function isStorageAdmissionAvailable(observation: StorageObservation): boolean {
  return observation.status === 'available';
}

/** Keep the configured filesystem reserve intact after the atomic replacement's peak temporary growth. */
export function hasWorkspaceMutationDiskHeadroom(observation: StorageObservation, growthBytes: number, minFreeBytes: number): boolean {
  return observation.status === 'available' && Number.isSafeInteger(growthBytes) && growthBytes >= 0
    && Number.isSafeInteger(minFreeBytes) && minFreeBytes >= 1
    && Number.isSafeInteger(minFreeBytes + growthBytes) && observation.freeBytes >= minFreeBytes + growthBytes;
}

export function observeDataFilesystem(dataDir: string, minFreeBytes = warningFreeBytes): StorageObservation {
  if (!Number.isSafeInteger(minFreeBytes) || minFreeBytes < 1) return { status: 'unavailable', freeBytes: null };
  try {
    const filesystem = statfsSync(dataDir);
    const freeBytes = filesystem.bavail * filesystem.bsize;
    return classifyDataFilesystemFreeBytes(freeBytes, minFreeBytes);
  } catch {
    return { status: 'unavailable', freeBytes: null };
  }
}

/** Observe a Bot workspace filesystem; when the workspace has not been created, use its existing parent. */
export function observeWorkspaceFilesystem(workspacePath: string, minFreeBytes = warningFreeBytes): StorageObservation {
  if (!Number.isSafeInteger(minFreeBytes) || minFreeBytes < 1) return { status: 'unavailable', freeBytes: null };
  try {
    const filesystem = statfsSync(workspacePath);
    return classifyDataFilesystemFreeBytes(filesystem.bavail * filesystem.bsize, minFreeBytes);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') return { status: 'unavailable', freeBytes: null };
    try {
      const filesystem = statfsSync(dirname(workspacePath));
      return classifyDataFilesystemFreeBytes(filesystem.bavail * filesystem.bsize, minFreeBytes);
    } catch { return { status: 'unavailable', freeBytes: null }; }
  }
}
