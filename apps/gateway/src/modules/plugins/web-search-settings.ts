import { z } from 'zod';
import type { GatewayStore } from '../store/sqlite-store.js';

export const WEB_SEARCH_ENGINE_IDS = ['baidu', 'bing', '360', 'google', 'yahoo', 'duckduckgo'] as const;
export type WebSearchEngineId = typeof WEB_SEARCH_ENGINE_IDS[number];

export const webSearchEngineSelectionSchema = z.strictObject({
  baidu: z.boolean(),
  bing: z.boolean(),
  '360': z.boolean(),
  google: z.boolean(),
  yahoo: z.boolean(),
  duckduckgo: z.boolean(),
});

export type WebSearchEngineSelection = z.infer<typeof webSearchEngineSelectionSchema>;

export const storedWebSearchSettingsSchema = z.strictObject({
  revision: z.number().int().positive(),
  engines: webSearchEngineSelectionSchema,
});

export type WebSearchSettings = z.infer<typeof storedWebSearchSettingsSchema>;

export const WEB_SEARCH_SETTINGS_STATE_KEY = 'plugin.web_search.settings';

export const DEFAULT_WEB_SEARCH_ENGINES: WebSearchEngineSelection = {
  baidu: true,
  bing: true,
  '360': true,
  google: true,
  yahoo: true,
  duckduckgo: true,
};

export function readWebSearchSettings(store: GatewayStore): WebSearchSettings {
  const row = store.read((database) => database.prepare(
    'SELECT value FROM system_state WHERE state_key=?',
  ).get(WEB_SEARCH_SETTINGS_STATE_KEY) as { value?: unknown } | undefined);
  if (!row) {
    return { revision: 0, engines: { ...DEFAULT_WEB_SEARCH_ENGINES } };
  }
  let value: unknown;
  try {
    value = JSON.parse(String(row.value));
  } catch {
    throw new Error('web_search_settings_invalid');
  }
  const parsed = storedWebSearchSettingsSchema.safeParse(value);
  if (!parsed.success) throw new Error('web_search_settings_invalid');
  return parsed.data;
}
