import { canonicalToolName } from './permitted-tools.js';

/** Resolve the parent's requested tool switches. These never grant authority:
 * exposure and execution must also intersect with the parent's own policy. */
export function delegationTools(spec: { tools?: string[]; permissions?: Record<string, boolean> }): Set<string> {
  const allowed = new Set((spec.tools ?? []).map(canonicalToolName));
  for (const [name, enabled] of Object.entries(spec.permissions ?? {})) {
    const canonical = canonicalToolName(name);
    if (enabled === true) allowed.add(canonical);
    else allowed.delete(canonical);
  }
  allowed.delete('task');
  return allowed;
}
