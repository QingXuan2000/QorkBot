import { describe, expect, it } from 'vitest';
import { decodeProviderToolName, encodeProviderToolName, isWireCompatibleToolName } from '../src/modules/model/provider-tool-name.js';

describe('provider tool wire names', () => {
  it('passes through names that already satisfy upstream patterns', () => {
    for (const name of ['read', 'grep', 'bash', 'mock_echo']) {
      expect(isWireCompatibleToolName(name)).toBe(true);
      expect(encodeProviderToolName(name)).toBe(name);
      expect(decodeProviderToolName(name)).toBe(name);
    }
  });

  it('passes through already-canonical dotted names used by older fixtures', () => {
    expect(decodeProviderToolName('mock.echo')).toBe('mock.echo');
    expect(decodeProviderToolName('memory.global.write')).toBe('memory.global.write');
  });

  it('encodes dotted plugin names to reversible wire-safe values', () => {
    for (const name of ['mock.echo', 'web.search', 'memory.global.write', 'terminal.open']) {
      const wire = encodeProviderToolName(name);
      expect(isWireCompatibleToolName(wire)).toBe(true);
      expect(wire).not.toContain('.');
      expect(wire.length).toBeLessThanOrEqual(64);
      expect(decodeProviderToolName(wire, [name])).toBe(name);
    }
    expect(encodeProviderToolName('mock.echo')).toBe('qtn_mocku2e_echo');
    expect(encodeProviderToolName('memory.global.write')).toBe('qtn_memoryu2e_globalu2e_write');
  });

  it('round-trips names that contain the old ambiguous u2e sequence', () => {
    for (const name of ['u2e.search', 'status.u2e', 'u2e', 'queue.u2e_status']) {
      const wire = encodeProviderToolName(name);
      expect(isWireCompatibleToolName(wire)).toBe(true);
      expect(decodeProviderToolName(wire)).toBe(name);
    }
    expect(encodeProviderToolName('u2e.search')).not.toBe(encodeProviderToolName('.search'));
    expect(decodeProviderToolName(encodeProviderToolName('u2e.search'))).toBe('u2e.search');
    expect(decodeProviderToolName(encodeProviderToolName('status.u2e'))).toBe('status.u2e');
  });

  it('hashes overflow names and restores them from the request catalog', () => {
    const long = `mcp.server.${'tool.'.repeat(20)}read`;
    const wire = encodeProviderToolName(long);
    expect(isWireCompatibleToolName(wire)).toBe(true);
    expect(wire.length).toBeLessThanOrEqual(64);
    expect(wire.startsWith('qtnh_')).toBe(true);
    expect(decodeProviderToolName(wire)).toBe(wire);
    expect(decodeProviderToolName(wire, [long, 'web.search'])).toBe(long);
  });
});
