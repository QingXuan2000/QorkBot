import { createHash } from 'node:crypto';
import { canonicalJson } from '../../supervisor/evidence.js';

export interface SandboxExecutionProfile {
  version: 1;
  filesystem: {
    workspaceRoot: '/workspace/bot';
    readableRoots: ['/workspace/bot'];
    writableRoots: [] | ['/workspace/bot'];
    runtimeRoots: ['/usr'] | ['/usr', '/opt/node'];
    privateTemporaryDirectory: true;
    maxTemporaryDirectoryBytes: 8_388_608;
    allowExternalFilesystem: false;
  };
  process: { allowProcessExecution: boolean; noNewPrivileges: true; isolatedPidNamespace: true };
  network: { mode: 'none'; independentNamespace: true };
  resources: {
    maxMemoryBytes: 134_217_728;
    maxProcesses: 32;
    cpuQuotaPercent: 50;
    maxDurationMs: 15_000;
    maxOpenFiles: 64;
    maxSingleFileBytes: 65_536;
  };
  environment: { inheritHostEnvironment: false; allowedVariables: Record<string, string> };
  output: { maxStdoutBytes: 1_048_576; maxStderrBytes: 262_144; maxResultBytes: 1_048_576 };
}

/** @deprecated Use SandboxExecutionProfile, which also describes Bash and mutation profiles. */
export type ReadOnlySandboxProfile = SandboxExecutionProfile;

export interface EffectiveSandboxProfile {
  profile: SandboxExecutionProfile;
  effectiveProfileDigest: string;
  sandboxProfileDigest: string;
}

const digest = (value: string): string => createHash('sha256').update(value).digest('hex');

/** Fixed P0 Read-only profile. The host workspace path is supplied separately and never changes sandbox policy. */
export function createReadOnlySandboxProfile(): EffectiveSandboxProfile {
  return createSandboxProfile('read_only');
}

/** Process writes are isolated in a disposable overlay, never the host directory. */
export function createBashSandboxProfile(): EffectiveSandboxProfile {
  return createSandboxProfile('bash_overlay');
}

/** Persistent workspace writes are reserved for the atomic Native Engine mutation protocol. */
export function createMutationSandboxProfile(): EffectiveSandboxProfile {
  return createSandboxProfile('mutation');
}

function createSandboxProfile(mode: 'read_only' | 'bash_overlay' | 'mutation'): EffectiveSandboxProfile {
  const processMode = mode === 'bash_overlay';
  const writable = mode !== 'read_only';
  const profile: SandboxExecutionProfile = {
    version: 1,
    filesystem: {
      workspaceRoot: '/workspace/bot',
      readableRoots: ['/workspace/bot'],
      writableRoots: writable ? ['/workspace/bot'] : [],
      runtimeRoots: processMode ? ['/usr', '/opt/node'] : ['/usr'],
      privateTemporaryDirectory: true,
      maxTemporaryDirectoryBytes: 8_388_608,
      allowExternalFilesystem: false,
    },
    process: { allowProcessExecution: processMode, noNewPrivileges: true, isolatedPidNamespace: true },
    network: { mode: 'none', independentNamespace: true },
    resources: {
      maxMemoryBytes: 134_217_728,
      maxProcesses: 32,
      cpuQuotaPercent: 50,
      maxDurationMs: 15_000,
      maxOpenFiles: 64,
      maxSingleFileBytes: 65_536,
    },
    environment: { inheritHostEnvironment: false, allowedVariables: {} },
    output: { maxStdoutBytes: 1_048_576, maxStderrBytes: 262_144, maxResultBytes: 1_048_576 },
  };
  Object.freeze(profile.filesystem.readableRoots);
  Object.freeze(profile.filesystem.writableRoots);
  Object.freeze(profile.filesystem.runtimeRoots);
  Object.freeze(profile.filesystem);
  Object.freeze(profile.process);
  Object.freeze(profile.network);
  Object.freeze(profile.resources);
  Object.freeze(profile.environment.allowedVariables);
  Object.freeze(profile.environment);
  Object.freeze(profile.output);
  Object.freeze(profile);
  return {
    profile,
    effectiveProfileDigest: digest(canonicalJson(profile)),
    // Field order intentionally matches the Rust SandboxExecutionProfile serialization.
    sandboxProfileDigest: digest(JSON.stringify(profile)),
  };
}
