export type PermissionProfile = Record<string, unknown>;
export type PermissionToolKind = 'builtin' | 'plugin' | 'capability';

export interface PermissionToolDescriptor {
  name: string;
  description: string;
  kind: PermissionToolKind;
  defaults?: Record<'read_only' | 'standard' | 'trusted', Record<string, 'allow' | 'ask' | 'deny'>>;
}

export interface PermissionToolState {
  allow: boolean;
  ask: boolean;
}

function policyMap(policy: unknown): Record<string, unknown> {
  if (Array.isArray(policy)) {
    return Object.fromEntries(
      policy.filter((name): name is string => typeof name === 'string').map((name) => [name, true]),
    );
  }
  return policy && typeof policy === 'object' ? { ...(policy as Record<string, unknown>) } : {};
}

export function parsePermissionProfile(value: string): PermissionProfile | undefined {
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as PermissionProfile
      : undefined;
  } catch {
    return undefined;
  }
}

export function permissionToolState(profile: PermissionProfile, name: string): PermissionToolState {
  const tools = policyMap(profile.tools);
  const askTools = policyMap(profile.askTools);
  const allow = tools[name] === true;
  return {
    allow,
    ask: !allow && askTools[name] === true,
  };
}

export function setPermissionToolAccess(
  profile: PermissionProfile,
  name: string,
  access: 'allow' | 'ask',
  enabled: boolean,
): PermissionProfile {
  const tools = policyMap(profile.tools);
  const askTools = policyMap(profile.askTools);
  if (access === 'allow') {
    if (enabled) {
      tools[name] = true;
      delete askTools[name];
    } else {
      delete tools[name];
    }
  } else if (enabled) {
    delete tools[name];
    askTools[name] = true;
  } else {
    delete askTools[name];
  }
  return { ...profile, tools, askTools };
}
