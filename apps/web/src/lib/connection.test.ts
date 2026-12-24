import { describe, expect, it } from 'vitest';
import { validateConnection } from './connection';

describe('validateConnection', () => {
  it('normalizes origin-only Gateway addresses', () => {
    expect(validateConnection({
      baseUrl: ' http://127.0.0.1:4317/ ',
      apiKey: '  secret-key  ',
    })).toEqual({
      baseUrl: 'http://127.0.0.1:4317',
      apiKey: 'secret-key',
    });
  });

  it('rejects missing keys, non-origin URLs and unsupported protocols', () => {
    expect(() => validateConnection({ baseUrl: 'http://127.0.0.1:4317', apiKey: ' ' }))
      .toThrow('Client API Key');
    expect(() => validateConnection({ baseUrl: 'http://127.0.0.1:4317/api', apiKey: 'key' }))
      .toThrow('不要包含路径');
    expect(() => validateConnection({ baseUrl: 'file:///tmp/gateway.sock', apiKey: 'key' }))
      .toThrow('http 或 https');
  });
});
