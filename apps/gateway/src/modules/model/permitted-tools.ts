/** Match the runtime's two permission formats. Only literal true enables a map entry. */
export function permittedToolNames(policy: unknown): Set<string> {
  if (Array.isArray(policy)) return new Set(policy.filter((name): name is string => typeof name === 'string'));
  if (!policy || typeof policy !== 'object') return new Set();
  return new Set(Object.entries(policy).filter(([, enabled]) => enabled === true).map(([name]) => name));
}
