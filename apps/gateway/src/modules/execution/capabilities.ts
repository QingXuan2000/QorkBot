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
    properties: { path: { type: 'string' } },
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
    properties: { pattern: { type: 'string' } },
    required: ['pattern'],
    additionalProperties: false,
  },
};

export function validBashArguments(args: Record<string, unknown>): boolean {
  return typeof args.command === 'string' && args.command.trim().length > 0 && !args.command.includes('\0')
    && Buffer.byteLength(args.command) <= 8192 && Object.keys(args).every(key => key === 'command' || key === 'mode')
    && (args.mode === undefined || args.mode === 'process' || args.mode === 'gnu');
}

const sandboxedBash: ToolCapabilityDescriptor = {
  name: 'bash',
  description: 'Run a bounded Bash-compatible command. The default interpreter supports selected shell syntax and builtins, including variables, integer arithmetic, indexed arrays, common parameter expansions, case and conditional expressions, loops, and workspace file tests (-e/-f/-d/-s); external commands require bash_process permission and mode process or gnu. GNU mode invokes system Bash. Each call uses a fresh shell; workspace writes are discarded, networking is disabled, and unsupported syntax returns an explicit error.',
  parameters: {
    type: 'object',
    properties: { command: { type: 'string', maxLength: 8192 }, mode: { type: 'string', enum: ['process', 'gnu'] } },
    required: ['command'],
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
  description: 'Replace the UTF-8 content of one file inside the Bot workspace after permission and capacity checks.',
  parameters: {
    type: 'object',
    properties: { path: { type: 'string' }, content: { type: 'string', maxLength: 65_536 } },
    required: ['path', 'content'],
    additionalProperties: false,
  },
};

/** Publishes only the configured tool mode; native file access is explicit opt-in. */
export function resolveToolCapabilities(config: Pick<GatewayConfig, 'tools'>): ToolCapabilitySnapshot {
  const mode = config.tools.mode;
  const tools = mode === 'mock' ? [{ ...mockEcho, parameters: structuredClone(mockEcho.parameters) }]
    : mode === 'sandboxed_read' || mode === 'sandboxed_mutation'
      ? [sandboxedRead, sandboxedStat, sandboxedList, sandboxedGlob, sandboxedGrep, sandboxedBash,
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
  return isToolCapabilityAvailable(name, config.tools.mode);
}

export function isToolCapabilityAvailable(name: string, mode: 'mock' | 'sandboxed_read' | 'sandboxed_mutation' | 'disabled'): boolean {
  return mode === 'mock' ? name === mockEcho.name : mode === 'sandboxed_read'
    ? [sandboxedRead.name, sandboxedStat.name, sandboxedList.name, sandboxedGlob.name, sandboxedGrep.name, sandboxedBash.name].includes(name)
    : mode === 'sandboxed_mutation' && [sandboxedRead.name, sandboxedStat.name, sandboxedList.name, sandboxedGlob.name, sandboxedGrep.name, sandboxedBash.name, sandboxedWrite.name, sandboxedEdit.name].includes(name);
}
