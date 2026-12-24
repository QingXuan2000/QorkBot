import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { canonicalJson } from '../src/supervisor/evidence.js';
import { createMutationSandboxProfile, createReadOnlySandboxProfile } from '../src/modules/execution/sandbox-profile.js';

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

describe('Read-only Sandbox Profile', () => {
  it('creates a deterministic no-network, read-only profile with bounded resources', () => {
    const first = createReadOnlySandboxProfile();
    const second = createReadOnlySandboxProfile();
    expect(first).toEqual(second);
    expect(Object.isFrozen(first.profile)).toBe(true);
    expect(Object.isFrozen(first.profile.filesystem.readableRoots)).toBe(true);
    expect(first.profile.filesystem).toEqual({
      workspaceRoot: '/workspace/bot', readableRoots: ['/workspace/bot'], writableRoots: [],
      runtimeRoots: ['/usr'], privateTemporaryDirectory: true, maxTemporaryDirectoryBytes: 8_388_608,
      allowExternalFilesystem: false,
    });
    expect(first.profile.network).toEqual({ mode: 'none', independentNamespace: true });
    expect(first.profile.resources).toEqual({
      maxMemoryBytes: 134_217_728, maxProcesses: 32, cpuQuotaPercent: 50, maxDurationMs: 15_000,
      maxOpenFiles: 64, maxSingleFileBytes: 65_536,
    });
    expect(first.effectiveProfileDigest).toBe(sha256(canonicalJson(first.profile)));
    expect(first.sandboxProfileDigest).toBe(sha256(JSON.stringify(first.profile)));
    expect(first.effectiveProfileDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(first.sandboxProfileDigest).toMatch(/^[a-f0-9]{64}$/);
    const sharedFixture = JSON.parse(readFileSync(new URL('../native/protocol-fixtures/read-only-sandbox-profile.json', import.meta.url), 'utf8')) as unknown;
    expect(first.profile).toEqual(sharedFixture);
  });
});

describe('Mutation Sandbox Profile', () => {
  it('allows only the bounded workspace to be writable without process or network access', () => {
    const mutation = createMutationSandboxProfile();
    const readOnly = createReadOnlySandboxProfile();
    expect(mutation.profile.filesystem).toMatchObject({
      workspaceRoot: '/workspace/bot', readableRoots: ['/workspace/bot'], writableRoots: ['/workspace/bot'],
      runtimeRoots: ['/usr'], privateTemporaryDirectory: true, maxTemporaryDirectoryBytes: 8_388_608,
      allowExternalFilesystem: false,
    });
    expect(mutation.profile.process).toEqual({ allowProcessExecution: false, noNewPrivileges: true, isolatedPidNamespace: true });
    expect(mutation.profile.network).toEqual({ mode: 'none', independentNamespace: true });
    expect(mutation.profile.resources).toEqual(readOnly.profile.resources);
    expect(mutation.effectiveProfileDigest).toBe(sha256(canonicalJson(mutation.profile)));
    expect(mutation.sandboxProfileDigest).toBe(sha256(JSON.stringify(mutation.profile)));
    expect(mutation.sandboxProfileDigest).not.toBe(readOnly.sandboxProfileDigest);
  });
});
