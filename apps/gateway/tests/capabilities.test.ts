import { describe, expect, it } from 'vitest';
import { applyMutationCapabilityProbe, applyReadOnlyCapabilityProbe, isConfiguredToolCapability, isMutationCapabilityProbeVerified,
  isReadOnlyCapabilityProbeVerified, resolveToolCapabilities } from '../src/modules/execution/capabilities.js';
import { decideToolPermission } from '../src/modules/execution/tool-permission-engine.js';

describe('Gateway tool capability resolver', () => {
  it('requires every isolation, Engine, resource, and cleanup probe check before enabling real Read-only tools', () => {
    const checks = Object.fromEntries([
      'systemdUserUnitActive', 'systemdControlGroupPopulated', 'bubblewrapPidNamespace',
      'bubblewrapNetworkNamespace', 'bubblewrapUserNamespace', 'noNewPrivileges',
      'memoryMaxApplied', 'tasksMaxApplied', 'openFileLimitApplied', 'runtimeMaxApplied',
      'cpuQuotaApplied', 'temporaryFilesystemBounded', 'engineReadDispatch', 'engineSingleExecutionProcessExit', 'engineSystemdUnitClosed',
      'systemdUnitAndCgroupClosed', 'probeCompletedWithinBound',
    ].map((name) => [name, true]));
    expect(isReadOnlyCapabilityProbeVerified({ checks })).toBe(true);
    expect(isReadOnlyCapabilityProbeVerified({ checks: { ...checks, bubblewrapNetworkNamespace: false } })).toBe(false);
    expect(isReadOnlyCapabilityProbeVerified({ checks: { ...checks, temporaryFilesystemBounded: false } })).toBe(false);
    const { engineReadDispatch: _missing, ...missingEngineDispatch } = checks;
    expect(isReadOnlyCapabilityProbeVerified({ checks: missingEngineDispatch })).toBe(false);
    expect(applyReadOnlyCapabilityProbe('sandboxed_read', false)).toBe('disabled');
    expect(applyReadOnlyCapabilityProbe('sandboxed_read', true)).toBe('sandboxed_read');
    expect(applyReadOnlyCapabilityProbe('mock', false)).toBe('mock');
  });

  it('requires a signed writable-workspace probe before publishing mutation tools', () => {
    const checks = Object.fromEntries([
      'systemdUserUnitActive', 'systemdControlGroupPopulated', 'bubblewrapPidNamespace',
      'bubblewrapNetworkNamespace', 'bubblewrapUserNamespace', 'noNewPrivileges',
      'memoryMaxApplied', 'tasksMaxApplied', 'openFileLimitApplied', 'runtimeMaxApplied',
      'cpuQuotaApplied', 'temporaryFilesystemBounded', 'engineReadDispatch', 'engineSingleExecutionProcessExit',
      'engineSystemdUnitClosed', 'systemdUnitAndCgroupClosed', 'probeCompletedWithinBound', 'mutationWorkspaceWritable',
    ].map((name) => [name, true]));
    expect(isMutationCapabilityProbeVerified({ checks })).toBe(true);
    expect(isMutationCapabilityProbeVerified({ checks: { ...checks, mutationWorkspaceWritable: false } })).toBe(false);
    const { mutationWorkspaceWritable: _missing, ...missingMutationProbe } = checks;
    expect(isMutationCapabilityProbeVerified({ checks: missingMutationProbe })).toBe(false);
    expect(applyMutationCapabilityProbe('sandboxed_mutation', false)).toBe('disabled');
    expect(applyMutationCapabilityProbe('sandboxed_mutation', true)).toBe('sandboxed_mutation');

    {
      const mutation = resolveToolCapabilities({ tools: { mode: 'sandboxed_mutation' } });
      expect(mutation.executionProfile).toBe('sandboxed_mutation');
      expect(mutation.tools.map((tool) => tool.name)).toEqual(['read', 'glob', 'grep', 'write', 'edit']);
      expect(isConfiguredToolCapability({ tools: { mode: 'sandboxed_mutation' } }, 'write')).toBe(true);
      expect(isConfiguredToolCapability({ tools: { mode: 'sandboxed_mutation' } }, 'edit')).toBe(true);
      expect(isConfiguredToolCapability({ tools: { mode: 'sandboxed_read' } }, 'write')).toBe(false);
    }
  });

  it('publishes configured file tools', () => {
    expect(resolveToolCapabilities({ tools: { mode: 'mock' } }).tools).toEqual([]);
    expect(resolveToolCapabilities({ tools: { mode: 'sandboxed_read' } }).tools.map(t => t.name)).toEqual(['read','glob','grep']);
    expect(isConfiguredToolCapability({ tools: { mode: 'sandboxed_read' } }, 'shell')).toBe(true);
    expect(isConfiguredToolCapability({ tools: { mode: 'sandboxed_read' } }, 'bash')).toBe(false);
  });
});

describe('Agent permission decisions', () => {
  const decide = (name: string, mode: string, args: Record<string, unknown> = {}, rules: unknown[] = []) =>
    decideToolPermission({ name, args, profile: { mode, rules }, interactive: true });

  it('applies mode defaults and restricts risky shell grants', () => {
    expect(decide('read', 'read_only').decision).toBe('allow');
    expect(decide('write', 'read_only').decision).toBe('deny');
    expect(decide('write', 'standard').decision).toBe('ask');
    expect(decide('write', 'trusted').decision).toBe('allow');
    expect(decide('shell', 'trusted', { command: 'pwd' }).decision).toBe('allow');
    expect(decide('shell', 'trusted', { command: 'pwd && rm file' }, [{ tool: 'shell', decision: 'allow' }]))
      .toMatchObject({ decision: 'ask', onceOnly: true });
    expect(decide('memory_write', 'trusted', { scope: 'global' }))
      .toMatchObject({ decision: 'ask', onceOnly: true });
  });

  it('enforces prohibition and rule precedence, including unattended requests', () => {
    const rules = [{ tool: 'read', decision: 'allow' }, { tool: 'read', decision: 'ask' }, { tool: 'read', decision: 'deny' }];
    expect(decide('read', 'trusted', { path: 'file' }, rules).decision).toBe('deny');
    expect(decide('read', 'trusted', { path: '.ssh/id_ed25519' }, [{ tool: 'read', decision: 'allow' }]).decision).toBe('deny');
    expect(decide('read', 'trusted', { path: '.env' }).decision).toBe('ask');
    expect(decideToolPermission({ name: 'write', args: { path: 'file' }, profile: {}, interactive: false }).decision).toBe('deny');
  });

  it('separates user questions from permissions and denies external access in read only mode', () => {
    expect(decide('ask_user', 'read_only').decision).toBe('allow');
    expect(decideToolPermission({ name: 'read', args: { path: '/outside/.env' }, profile: { mode: 'read_only' },
      outsideWorkspace: true, sensitive: true, interactive: true }).decision).toBe('deny');
    expect(decideToolPermission({ name: 'memory_write', args: { scope: 'global' }, profile: { mode: 'read_only' },
      interactive: true }).decision).toBe('deny');
  });
});
