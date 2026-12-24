import { describe, expect, it } from 'vitest';
import {
  parsePermissionProfile,
  permissionToolState,
  setPermissionToolAccess,
} from './permission-profile';

describe('permission profile helpers', () => {
  it('reads object and array policies while giving allow precedence', () => {
    expect(permissionToolState({ tools: { read: true }, askTools: { write: true } }, 'read'))
      .toEqual({ allow: true, ask: false });
    expect(permissionToolState({ tools: ['read'], askTools: ['write'] }, 'write'))
      .toEqual({ allow: false, ask: true });
    expect(permissionToolState({
      tools: { read: true },
      askTools: { read: true },
    }, 'read')).toEqual({ allow: true, ask: false });
  });

  it('keeps allow and approval mutually exclusive and preserves other policy fields', () => {
    const initial = { tools: ['read'], askTools: ['write'], custom: { enabled: true } };
    const allowed = setPermissionToolAccess(initial, 'write', 'allow', true);
    expect(allowed).toMatchObject({
      tools: { read: true, write: true },
      askTools: {},
      custom: { enabled: true },
    });

    const approval = setPermissionToolAccess(allowed, 'write', 'ask', true);
    expect(permissionToolState(approval, 'write')).toEqual({ allow: false, ask: true });

    const denied = setPermissionToolAccess(approval, 'write', 'ask', false);
    expect(permissionToolState(denied, 'write')).toEqual({ allow: false, ask: false });
  });

  it('rejects malformed JSON without inventing a policy', () => {
    expect(parsePermissionProfile('{')).toBeUndefined();
    expect(parsePermissionProfile('[]')).toBeUndefined();
    expect(parsePermissionProfile('{"tools":{"read":true}}')).toEqual({ tools: { read: true } });
  });
});
