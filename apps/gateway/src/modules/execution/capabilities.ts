import type { GatewayConfig } from '../../config.js';

export interface ToolCapabilityDescriptor {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ToolCapabilitySnapshot {
  tools: ToolCapabilityDescriptor[];
  executionProfile: 'control_plane_only' | 'sandboxed_read_only' | 'sandboxed_mutation';
  realExecutionEnabled: boolean;
}

const requiredReadOnlyProbeChecks = [
  'systemdUserUnitActive', 'systemdControlGroupPopulated', 'bubblewrapPidNamespace',
  'bubblewrapNetworkNamespace', 'bubblewrapUserNamespace', 'noNewPrivileges',
  'memoryMaxApplied', 'tasksMaxApplied', 'openFileLimitApplied', 'runtimeMaxApplied',
  'cpuQuotaApplied', 'temporaryFilesystemBounded', 'engineReadDispatch', 'engineSingleExecutionProcessExit', 'engineSystemdUnitClosed',
  'systemdUnitAndCgroupClosed', 'probeCompletedWithinBound',
] as const;
const requiredMutationProbeChecks = [...requiredReadOnlyProbeChecks, 'mutationWorkspaceWritable'] as const;

/** Read tools require a signed Supervisor report proving every isolation and cleanup check. */
export function isReadOnlyCapabilityProbeVerified(report: { checks: Record<string, boolean> }): boolean {
  return getReadOnlyCapabilityProbeFailures(report).length === 0;
}

export function getReadOnlyCapabilityProbeFailures(report: { checks: Record<string, boolean> }): string[] {
  return requiredReadOnlyProbeChecks.filter((name) => report.checks[name] !== true);
}

export function isMutationCapabilityProbeVerified(report: { checks: Record<string, boolean> }): boolean {
  return getMutationCapabilityProbeFailures(report).length === 0;
}

export function getMutationCapabilityProbeFailures(report: { checks: Record<string, boolean> }): string[] {
  return requiredMutationProbeChecks.filter((name) => report.checks[name] !== true);
}

export function applyReadOnlyCapabilityProbe(mode: 'mock' | 'sandboxed_read' | 'disabled', verified: boolean): 'mock' | 'sandboxed_read' | 'disabled' {
  return mode === 'sandboxed_read' && !verified ? 'disabled' : mode;
}

export function applyMutationCapabilityProbe(mode: 'mock' | 'sandboxed_read' | 'sandboxed_mutation' | 'disabled', verified: boolean): 'mock' | 'sandboxed_read' | 'sandboxed_mutation' | 'disabled' {
  return mode === 'sandboxed_mutation' && !verified ? 'disabled' : mode;
}

const mockEcho: ToolCapabilityDescriptor = {
  name: 'mock.echo',
  description: 'Return the input as a deterministic Mock result.',
  parameters: {
    type: 'object',
    properties: { input: { type: 'string' } },
    required: ['input'],
    additionalProperties: false,
  },
};

const sandboxedRead: ToolCapabilityDescriptor = {
  name: 'read',
  description: 'Read a UTF-8 text file inside the Bot workspace.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string' },
      range: { type: 'object', properties: {
        start: { type: 'integer', minimum: 1, maximum: 1_000_000 },
        end: { type: 'integer', minimum: 1, maximum: 1_000_000 },
      }, required: ['start','end'], additionalProperties: false },
    },
    required: ['path'],
    additionalProperties: false,
  },
};

const sandboxedList: ToolCapabilityDescriptor = {
  name: 'list',
  description: 'List files and directories directly inside a directory in the Bot workspace.',
  parameters: {
    type: 'object',
    properties: { path: { type: 'string' } },
    required: ['path'],
    additionalProperties: false,
  },
};

const sandboxedGlob: ToolCapabilityDescriptor = {
  name: 'glob',
  description: 'Find files and directories by glob pattern inside the Bot workspace.',
  parameters: {
    type: 'object',
    properties: { pattern: { type: 'string' } },
    required: ['pattern'],
    additionalProperties: false,
  },
};

const sandboxedGrep: ToolCapabilityDescriptor = {
  name: 'grep',
  description: 'Search workspace text files with a regular expression.',
  parameters: {
    type: 'object',
    properties: { pattern: { type: 'string' }, path: { type: 'string' } },
    required: ['pattern'],
    additionalProperties: false,
  },
};

const sandboxedStat: ToolCapabilityDescriptor = {
  name: 'stat',
  description: 'Inspect the type and size of a file or directory inside the Bot workspace.',
  parameters: {
    type: 'object',
    properties: { path: { type: 'string' } },
    required: ['path'],
    additionalProperties: false,
  },
};

const sandboxedWrite: ToolCapabilityDescriptor = {
  name: 'write',
  description: 'Atomically replace one UTF-8 file inside the Bot workspace after permission and capacity checks.',
  parameters: {
    type: 'object',
    properties: { path: { type: 'string' }, content: { type: 'string', maxLength: 65_536 } },
    required: ['path', 'content'],
    additionalProperties: false,
  },
};

const sandboxedEdit: ToolCapabilityDescriptor = {
  name: 'edit',
  description: 'Replace one unique occurrence of old with new in a UTF-8 workspace file.',
  parameters: {
    type: 'object',
    properties: { path: { type: 'string' }, old: { type: 'string', minLength: 1 }, new: { type: 'string', maxLength: 65_536 } },
    required: ['path', 'old', 'new'],
    additionalProperties: false,
  },
};

/** Publishes only the configured tool mode; native file access is explicit opt-in. */
export function resolveToolCapabilities(config: Pick<GatewayConfig, 'tools'>): ToolCapabilitySnapshot {
  const mode = config.tools.mode;
  const tools = mode === 'mock' ? []
    : mode === 'sandboxed_read' || mode === 'sandboxed_mutation'
      ? [sandboxedRead, sandboxedGlob, sandboxedGrep,
        ...(mode === 'sandboxed_mutation' ? [sandboxedWrite, sandboxedEdit] : [])]
        .map((tool) => ({ ...tool, parameters: structuredClone(tool.parameters) }))
      : [];
  return {
    tools,
    executionProfile: mode === 'sandboxed_mutation' ? 'sandboxed_mutation' : mode === 'sandboxed_read' ? 'sandboxed_read_only' : 'control_plane_only',
    realExecutionEnabled: mode === 'sandboxed_read' || mode === 'sandboxed_mutation',
  };
}

export function isConfiguredToolCapability(config: Pick<GatewayConfig, 'tools'>, name: string): boolean {
  if (config.tools.mode === 'disabled') return false;
  const plugins = config.tools.plugins;
  if (['memory_read','memory_write','todo','ask_user','shell','task'].includes(name) || name.startsWith('mcp.')) return true;
  if (name==='web.search') return plugins?.search?.enabled !== false;
  if (name==='web.fetch') return plugins?.fetch?.enabled !== false;
  if (name==='skill.read') return !!plugins?.skills?.directories?.length;
  return isToolCapabilityAvailable(name, config.tools.mode);
}

export function isToolCapabilityAvailable(name: string, mode: 'mock' | 'sandboxed_read' | 'sandboxed_mutation' | 'disabled'): boolean {
  return mode === 'sandboxed_read'
    ? [sandboxedRead.name, sandboxedGlob.name, sandboxedGrep.name].includes(name)
    : mode === 'sandboxed_mutation' && [sandboxedRead.name, sandboxedGlob.name, sandboxedGrep.name, sandboxedWrite.name, sandboxedEdit.name].includes(name);
}

/** The same definitions are used for model exposure and argument feedback. */
export function nativeToolDescriptor(name: string): ToolCapabilityDescriptor | undefined {
  return [mockEcho, sandboxedRead, sandboxedStat, sandboxedList, sandboxedGlob, sandboxedGrep,
    sandboxedWrite, sandboxedEdit].find((tool) => tool.name === name);
}
