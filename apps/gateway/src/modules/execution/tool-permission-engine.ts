import { canonicalToolName, isToolPermitted, isToolVisible } from '../model/permitted-tools.js';
import type { RegisteredPluginTool } from '../plugins/tool-registry.js';

export type PermissionMode = 'read_only' | 'standard' | 'trusted';
export type PermissionDecision = 'allow' | 'ask' | 'deny';
export interface PermissionRule {
  tool: string;
  decision: PermissionDecision;
  scope?: 'bot' | 'global' | 'outside' | 'network';
}
export interface PermissionVerdict {
  decision: PermissionDecision;
  rule: string;
  onceOnly: boolean;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function validatePermissionProfile(profile: Record<string, unknown>): void {
  if (profile.mode !== undefined && !['read_only','standard','trusted'].includes(String(profile.mode))) {
    throw new TypeError('Invalid permission mode.');
  }
  if (profile.rules !== undefined && (!Array.isArray(profile.rules) || profile.rules.length > 512
    || profile.rules.some(value => {
      const rule = record(value);
      return typeof rule.tool !== 'string' || !rule.tool || rule.tool.length > 128
        || !['allow','ask','deny'].includes(String(rule.decision))
        || rule.scope !== undefined && !['bot','global','outside','network'].includes(String(rule.scope))
        || Object.keys(rule).some(key => !['tool','decision','scope'].includes(key));
    }))) throw new TypeError('Invalid permission rules.');
}

export function permissionMode(profile: Record<string, unknown>): PermissionMode {
  return profile.mode === 'read_only' || profile.mode === 'trusted' ? profile.mode : 'standard';
}

/** Only simple commands from a fixed list qualify for automatic shell approval.
 * Everything else, including shell expansion and compound syntax, requires review.
 */
export function shellRisk(command: unknown): 'low' | 'high' {
  if (typeof command !== 'string' || /[\r<>\x60$(){}\\'"!*?\[\]~]|&(?!&)/.test(command)) return 'high';
  const segments = command.split(/&&|\|\||[;|\n]/).map(part => part.trim());
  return segments.length > 0 && segments.every(part => {
    if (!/^(?:pwd|ls|whoami|date|uname)(?:\s+[-a-zA-Z0-9_./]+)*$/.test(part)) return false;
    if (/(?:^|\s)\/|(?:^|\/)\.\.(?:\/|\s|$)/.test(part)) return false;
    if (/^date(?:\s|$)/.test(part) && part !== 'date' && part !== 'date -u') return false;
    return true;
  }) ? 'low' : 'high';
}

export function sensitivePath(path: unknown): boolean {
  if (typeof path !== 'string') return false;
  const parts = path.replace(/\\/g, '/').toLowerCase().split('/');
  return parts.some(part => /^\.env(?:\.|$)|^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.|$)|\.(?:pem|key|p12|pfx)$|^credentials(?:\.|$)|^\.(?:ssh|aws|gnupg|git|npmrc|netrc|pypirc|kube|docker)$/.test(part));
}

/** System credential stores and repository control data cannot be approved. */
export function hardProtectedPath(path: unknown): boolean {
  if (typeof path !== 'string') return false;
  return path.replace(/\\/g, '/').toLowerCase().split('/').some(part =>
    /^\.(?:ssh|aws|gnupg|git|kube|docker|password-store)$/.test(part));
}

export function permissionScope(name: string, args: Record<string, unknown>): PermissionRule['scope'] {
  if (name === 'memory_write') return args.scope === 'global' ? 'global' : 'bot';
  if (name === 'shell' && args.network === true) return 'network';
  return undefined;
}

export function decideToolPermission(input: {
  name: string; args: Record<string, unknown>; profile: Record<string, unknown>;
  plugin?: RegisteredPluginTool; interactive: boolean;
  outsideWorkspace?: boolean; protectedPath?: boolean; sensitive?: boolean; sessionGrant?: boolean;
}): PermissionVerdict {
  const { name, args, profile, interactive } = input;
  const mode = permissionMode(profile);
  const scope = input.outsideWorkspace ? 'outside' : permissionScope(name, args);
  const high = name === 'shell' && (shellRisk(args.command) === 'high' || args.network === true)
    || name.startsWith('mcp.') || name === 'memory_write' && args.action === 'delete';
  const result = (decision: PermissionDecision, rule: string): PermissionVerdict => ({
    decision: decision === 'ask' && !interactive ? 'deny' : decision,
    rule: decision === 'ask' && !interactive ? 'unattended:' + rule : rule,
      onceOnly: name === 'schedule' || high || input.sensitive === true || sensitivePath(args.path) || sensitivePath(args.key)
      || scope === 'global' || scope === 'outside' || scope === 'network' || name === 'ask_user',
  });
  if (['permissions','approval','audit','secret'].includes(name) || name.startsWith('admin.')
    || name.startsWith('memory.global.') || input.protectedPath || hardProtectedPath(args.path) || hardProtectedPath(args.key)) {
    return result('deny', 'hard_prohibition');
  }
  const rules = Array.isArray(profile.rules) ? profile.rules.map(record).filter(rule =>
    typeof rule.tool === 'string' && (canonicalToolName(rule.tool) === name || rule.tool === '*')
      && (rule.scope === undefined || rule.scope === scope)) : [];
  if (rules.some(rule => rule.decision === 'deny')) return result('deny', 'rule:deny');
  if (name === 'schedule') {
    if (!isToolVisible(profile, name)) return result('deny', 'tool_disabled');
    if (mode === 'read_only' || !interactive) return result('deny', 'schedule:unattended_or_read_only');
    if (rules.some(rule => rule.decision === 'ask')) return result('ask', 'rule:ask');
    if (rules.some(rule => rule.decision === 'allow')) return result('allow', 'rule:allow');
    return result(mode === 'trusted' ? 'allow' : 'ask', 'schedule:create');
  }
  for (const decision of ['deny','ask','allow'] as const) {
    if (rules.some(rule => rule.decision === decision)) {
      if (decision === 'allow' && (high || input.sensitive || sensitivePath(args.path) || sensitivePath(args.key)
        || scope === 'global' || scope === 'outside' || scope === 'network'))
        return result('ask', 'protected_operation');
      return result(decision, 'rule:' + decision);
    }
  }
  if (mode === 'read_only' && (input.outsideWorkspace || scope === 'global' || scope === 'network')) {
    return result('deny', 'mode:read_only');
  }
  if (input.sensitive || sensitivePath(args.path) || sensitivePath(args.key)) {
    return result(mode === 'read_only' && ['write','edit'].includes(name) ? 'deny' : 'ask', 'sensitive_path');
  }
  // Legacy explicit controls remain restrictive when supplied.
  const explicit = profile.tools !== undefined || profile.askTools !== undefined;
  if (explicit && !isToolVisible(profile, name)) return result('deny', 'tool_disabled');
  if (explicit && isToolPermitted(profile.askTools, name)) return result('ask', 'configured_ask');
  if (scope === 'outside' || scope === 'network' || scope === 'global') {
    return result(mode === 'read_only' ? 'deny' : 'ask', 'scope:' + scope);
  }
  if (name === 'ask_user') return result('allow', 'user_question');
  if (name.startsWith('mcp.') || input.plugin?.risk === 'approval' && name !== 'shell') {
    return result(mode === 'read_only' ? 'deny' : 'ask', 'external_tool');
  }
  if (['read','glob','grep','memory_read','todo','skill.list','skill.read'].includes(name)) return result('allow', 'read');
  if (name === 'shell') {
    if (mode === 'read_only') return result('deny', 'mode:read_only');
    if (high) return result('ask', 'shell:high_risk');
    return result(mode === 'trusted' ? 'allow' : 'ask', 'shell:' + mode);
  }
  if (['write','edit','memory_write','task'].includes(name)) {
    if (mode === 'read_only') return result('deny', 'mode:read_only');
    if (name === 'memory_write' && args.action === 'delete') return result('ask', 'memory:delete');
    if (name === 'task') return result(mode === 'trusted' ? 'allow' : 'ask', 'task:' + mode);
    return result(name === 'memory_write' || mode === 'trusted' ? 'allow' : 'ask', 'mode:' + mode);
  }
  if (['web.search','web.fetch'].includes(name)) return result(mode === 'read_only' ? 'deny' : 'allow', 'web:' + mode);
  return result('deny', 'unknown_tool');
}
