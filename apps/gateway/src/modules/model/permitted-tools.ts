const nativeToolNames = new Set(['read', 'glob', 'grep', 'write', 'edit', 'shell']);

export function canonicalToolName(name: string): string {
  return ({ web_search: 'web.search', web_fetch: 'web.fetch', skill: 'skill.read' } as Record<string, string>)[name] ?? name;
}

/** Match the runtime's two permission formats. Only literal true enables a map entry. */
export function permittedToolNames(policy: unknown): Set<string> {
  if (Array.isArray(policy)) return new Set(policy.filter((name): name is string => typeof name === 'string'));
  if (!policy || typeof policy !== 'object') return new Set();
  return new Set(Object.entries(policy).filter(([, enabled]) => enabled === true).map(([name]) => name));
}

/** Host terminal tools always require an explicit permission entry. */
export function isToolPermitted(policy: unknown, name: string): boolean {
  const publicNames: Record<string, string> = {
    'web.search': 'web_search', 'web.fetch': 'web_fetch', 'skill.read': 'skill',
  };
  const alias = Object.hasOwn(publicNames, name) ? publicNames[name] : undefined;
  const allowed = permittedToolNames(policy);
  if (alias && policy && typeof policy === 'object' && !Array.isArray(policy) && Object.hasOwn(policy, alias)) {
    return (policy as Record<string, unknown>)[alias] === true;
  }
  if (alias && allowed.has(alias)) return true;
  if (allowed.has(name)) return true;
  if (policy && typeof policy === 'object' && !Array.isArray(policy) && Object.hasOwn(policy, name)) return false;
  return Boolean(policy && typeof policy === 'object' && !Array.isArray(policy)
    && (policy as Record<string, unknown>).plugins === true
    && (['web.search','web.fetch','skill.read'].includes(name) || name.startsWith('mcp.')) && !nativeToolNames.has(name)
    && !name.startsWith('memory_') && !name.startsWith('memory.') && !name.startsWith('terminal.'));
}

/** Visibility permits requesting approval. Execution still checks each policy separately. */
export function isToolVisible(profile: Record<string, unknown> | undefined, name: string): boolean {
  const rules = Array.isArray(profile?.rules) ? profile.rules.filter((rule): rule is Record<string, unknown> =>
    !!rule && typeof rule === 'object' && !Array.isArray(rule)) : [];
  const matching = rules.filter(rule => rule.scope === undefined && typeof rule.tool === 'string'
    && (rule.tool === '*' || canonicalToolName(rule.tool) === name));
  if (matching.some(rule => rule.decision === 'deny')) return false;
  if (matching.some(rule => rule.decision === 'allow' || rule.decision === 'ask')) return true;
  if (!profile || (profile.tools === undefined && profile.askTools === undefined)) {
    return profile?.mode !== 'read_only' || ['read','glob','grep','memory_read','todo','skill.list','skill.read','ask_user'].includes(name);
  }
  return isToolPermitted(profile?.tools, name) || isToolPermitted(profile?.askTools, name);
}
