import { useCallback, useState } from 'react';

export const STREAMING_OUTPUT_STORAGE_KEY = 'qorkbot.web.streamingOutput';

interface PreferenceStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function loadStreamingOutputPreference(storage?: PreferenceStorage): boolean {
  try {
    const target = storage ?? window.localStorage;
    return target.getItem(STREAMING_OUTPUT_STORAGE_KEY) !== 'false';
  } catch {
    return true;
  }
}

export function saveStreamingOutputPreference(enabled: boolean, storage?: PreferenceStorage): void {
  try {
    const target = storage ?? window.localStorage;
    target.setItem(STREAMING_OUTPUT_STORAGE_KEY, String(enabled));
  } catch {
    // The preference still applies for the current page when storage is blocked.
  }
}

export function useStreamingOutput() {
  const [enabled, setEnabledState] = useState(loadStreamingOutputPreference);
  const setEnabled = useCallback((next: boolean) => {
    setEnabledState(next);
    saveStreamingOutputPreference(next);
  }, []);
  return [enabled, setEnabled] as const;
}
