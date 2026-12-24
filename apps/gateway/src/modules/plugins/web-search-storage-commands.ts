import { z } from 'zod';
import type { StorageWriteCommandProcessor } from '../store/storage-write-processor.js';
import {
  storedWebSearchSettingsSchema,
  WEB_SEARCH_SETTINGS_STATE_KEY,
  webSearchEngineSelectionSchema,
  type WebSearchSettings,
} from './web-search-settings.js';

const setWebSearchSettingsSchema = z.strictObject({
  expectedRevision: z.number().int().nonnegative(),
  engines: webSearchEngineSelectionSchema,
  now: z.number().int().nonnegative(),
});

function decodeCurrent(value: unknown): WebSearchSettings | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const parsed = storedWebSearchSettingsSchema.safeParse(JSON.parse(value));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export function registerWebSearchStorageCommands(processor: StorageWriteCommandProcessor): void {
  processor.register('plugin.web_search.settings.set', (value) => setWebSearchSettingsSchema.parse(value), (database, input) => {
    const row = database.prepare('SELECT value FROM system_state WHERE state_key=?')
      .get(WEB_SEARCH_SETTINGS_STATE_KEY) as { value?: unknown } | undefined;
    let currentRevision = 0;
    if (row) {
      const current = decodeCurrent(row.value);
      if (!current) throw new Error('web_search_settings_invalid');
      currentRevision = current.revision;
    }
    if (currentRevision !== input.expectedRevision) return { error: 'conflict' };
    const settings: WebSearchSettings = {
      revision: currentRevision + 1,
      engines: input.engines,
    };
    database.prepare(`INSERT INTO system_state(state_key,value,updated_at) VALUES (?,?,?)
      ON CONFLICT(state_key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`)
      .run(WEB_SEARCH_SETTINGS_STATE_KEY, JSON.stringify(settings), input.now);
    database.prepare(`INSERT INTO audit_log(principal_id,action,decision,payload,created_at)
      VALUES ('local-admin',?,'allow',?,?)`)
      .run('web_search.settings.update', JSON.stringify({
        expectedRevision: input.expectedRevision,
        revision: settings.revision,
        engines: settings.engines,
      }), input.now);
    return settings;
  });
}
