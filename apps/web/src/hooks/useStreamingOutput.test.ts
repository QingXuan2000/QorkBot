import { describe, expect, it } from 'vitest';
import {
  loadStreamingOutputPreference,
  saveStreamingOutputPreference,
  STREAMING_OUTPUT_STORAGE_KEY,
} from './useStreamingOutput';

function memoryStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
  };
}

describe('streaming output preference', () => {
  it('defaults to enabled when no preference has been stored', () => {
    expect(loadStreamingOutputPreference(memoryStorage())).toBe(true);
    expect(loadStreamingOutputPreference(memoryStorage({ [STREAMING_OUTPUT_STORAGE_KEY]: 'true' }))).toBe(true);
    expect(loadStreamingOutputPreference(memoryStorage({ [STREAMING_OUTPUT_STORAGE_KEY]: 'unexpected' }))).toBe(true);
  });

  it('only disables streaming for the explicit false value', () => {
    expect(loadStreamingOutputPreference(memoryStorage({ [STREAMING_OUTPUT_STORAGE_KEY]: 'false' }))).toBe(false);
  });

  it('persists the selected value', () => {
    const storage = memoryStorage();
    saveStreamingOutputPreference(false, storage);
    expect(loadStreamingOutputPreference(storage)).toBe(false);
    saveStreamingOutputPreference(true, storage);
    expect(loadStreamingOutputPreference(storage)).toBe(true);
  });

  it('keeps the default enabled when storage is unavailable', () => {
    const blocked = {
      getItem: () => { throw new Error('blocked'); },
      setItem: () => { throw new Error('blocked'); },
    };
    expect(loadStreamingOutputPreference(blocked)).toBe(true);
    expect(() => saveStreamingOutputPreference(false, blocked)).not.toThrow();
  });
});
