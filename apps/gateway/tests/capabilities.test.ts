import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { applyMutationCapabilityProbe, applyReadOnlyCapabilityProbe, isConfiguredToolCapability, isMutationCapabilityProbeVerified,
  isReadOnlyCapabilityProbeVerified, resolveToolCapabilities } from '../src/modules/execution/capabilities.js';
import { toolsPlugin } from '../src/plugins/tools.js';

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

    const configPath = fileURLToPath(new URL('../../../config.yaml', import.meta.url));
    return loadConfig({ configPath }).then((config) => {
      const mutation = resolveToolCapabilities({ ...config, tools: { mode: 'sandboxed_mutation' } });
      expect(mutation.executionProfile).toBe('sandboxed_mutation');
      expect(mutation.tools.map((tool) => tool.name)).toEqual(['read', 'stat', 'list', 'glob', 'grep', 'bash', 'write', 'edit']);
      expect(isConfiguredToolCapability({ ...config, tools: { mode: 'sandboxed_mutation' } }, 'write')).toBe(true);
      expect(isConfiguredToolCapability({ ...config, tools: { mode: 'sandboxed_mutation' } }, 'edit')).toBe(true);
      expect(isConfiguredToolCapability({ ...config, tools: { mode: 'sandboxed_read' } }, 'write')).toBe(false);
    });
  });

  it('keeps Mock mode closed to native tools and publishes the configured read-only tools', async () => {
    const mockCapabilities = resolveToolCapabilities({ tools: { mode: 'mock' } });
    expect(mockCapabilities.executionProfile).toBe('control_plane_only');
    expect(mockCapabilities.realExecutionEnabled).toBe(false);
    expect(mockCapabilities.tools.map((tool) => tool.name)).toEqual(['mock.echo']);
    expect(isConfiguredToolCapability({ tools: { mode: 'mock' } }, 'read')).toBe(false);

    const configPath = fileURLToPath(new URL('../../../config.yaml', import.meta.url));
    const config = await loadConfig({ configPath });
    const capabilities = resolveToolCapabilities(config);
    expect(capabilities.executionProfile).toBe('sandboxed_read_only');
    expect(capabilities.realExecutionEnabled).toBe(true);
    expect(capabilities.tools.map((tool) => tool.name)).toEqual(['read', 'stat', 'list', 'glob', 'grep', 'bash']);
    expect(isConfiguredToolCapability(config, 'write')).toBe(false);
    expect(isConfiguredToolCapability(config, 'bash')).toBe(true);
  });

  it('publishes only verified read-only file tools in the explicit sandboxed_read mode', async () => {
    const configPath = fileURLToPath(new URL('../../../config.yaml', import.meta.url));
    const config = await loadConfig({ configPath });
    const capabilities = resolveToolCapabilities({ ...config, tools: { mode: 'sandboxed_read' } });
    expect(capabilities).toEqual({
      tools: [{
        name: 'read',
        description: 'Read a UTF-8 text file inside the Bot workspace.',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string' } },
          required: ['path'],
          additionalProperties: false,
        },
      }, {
        name: 'stat',
        description: 'Inspect the type and size of a file or directory inside the Bot workspace.',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string' } },
          required: ['path'],
          additionalProperties: false,
        },
      }, {
        name: 'list',
        description: 'List files and directories directly inside a directory in the Bot workspace.',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string' } },
          required: ['path'],
          additionalProperties: false,
        },
      }, {
        name: 'glob',
        description: 'Find files and directories by glob pattern inside the Bot workspace.',
        parameters: {
          type: 'object',
          properties: { pattern: { type: 'string' } },
          required: ['pattern'],
          additionalProperties: false,
        },
      }, {
        name: 'grep',
        description: 'Search workspace text files with a regular expression.',
        parameters: {
          type: 'object',
          properties: { pattern: { type: 'string' } },
          required: ['pattern'],
          additionalProperties: false,
        },
      }, {
        name: 'bash',
        description: 'Run a bounded Bash-compatible command. The default interpreter supports selected shell syntax and builtins, including variables, integer arithmetic, indexed arrays, common parameter expansions, case and conditional expressions, loops, and workspace file tests (-e/-f/-d/-s); external commands require bash_process permission and mode process or gnu. GNU mode invokes system Bash. Each call uses a fresh shell; workspace writes are discarded, networking is disabled, and unsupported syntax returns an explicit error.',
        parameters: {
          type: 'object',
          properties: { command: { type: 'string', maxLength: 8192 }, mode: { type: 'string', enum: ['process', 'gnu'] } },
          required: ['command'],
          additionalProperties: false,
        },
      }],
      executionProfile: 'sandboxed_read_only',
      realExecutionEnabled: true,
    });
    expect(isConfiguredToolCapability({ ...config, tools: { mode: 'sandboxed_read' } }, 'read')).toBe(true);
    expect(isConfiguredToolCapability({ ...config, tools: { mode: 'sandboxed_read' } }, 'stat')).toBe(true);
    expect(isConfiguredToolCapability({ ...config, tools: { mode: 'sandboxed_read' } }, 'list')).toBe(true);
    expect(isConfiguredToolCapability({ ...config, tools: { mode: 'sandboxed_read' } }, 'glob')).toBe(true);
    expect(isConfiguredToolCapability({ ...config, tools: { mode: 'sandboxed_read' } }, 'grep')).toBe(true);
    expect(isConfiguredToolCapability({ ...config, tools: { mode: 'sandboxed_read' } }, 'write')).toBe(false);
    expect(isConfiguredToolCapability({ ...config, tools: { mode: 'sandboxed_read' } }, 'edit')).toBe(false);
    expect(isConfiguredToolCapability({ ...config, tools: { mode: 'sandboxed_read' } }, 'bash')).toBe(true);
    expect(isConfiguredToolCapability({ ...config, tools: { mode: 'sandboxed_read' } }, 'mock.echo')).toBe(false);
  });

  it('logs the configured native tool set without claiming that startup verification is already complete', () => {
    const info = vi.fn();
    const set = vi.fn();
    const context = {
      gatewayConfig: { tools: { mode: 'sandboxed_read' } },
      gatewayLogger: { info },
      set,
    };
    toolsPlugin(context as never, undefined as never);
    expect(info).toHaveBeenCalledWith(expect.objectContaining({
      configuredMode: 'sandboxed_read',
      advertisedTools: ['read', 'stat', 'list', 'glob', 'grep', 'bash'],
    }), expect.any(String));
    const log = info.mock.calls[0]![0] as Record<string, unknown>;
    expect(log).not.toHaveProperty('realExecutionEnabled');
  });
});
