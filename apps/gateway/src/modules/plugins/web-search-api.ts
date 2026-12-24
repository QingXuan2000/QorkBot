import { PluginApiError, type PluginApiRegistry } from '../api/plugin-api-registry.js';
import type { GatewayStore } from '../store/sqlite-store.js';
import type { StorageWriteCommandQueue } from '../store/storage-write-command-queue.js';
import {
  readWebSearchSettings,
  storedWebSearchSettingsSchema,
  webSearchEngineSelectionSchema,
} from './web-search-settings.js';

const settingsPath = '/api/plugins/web-search/settings';

export function registerWebSearchPluginApi(
  apis: PluginApiRegistry,
  dependencies: { store: GatewayStore; writes: StorageWriteCommandQueue },
): () => void {
  return apis.register('web-search', [
    {
      method: 'GET',
      path: settingsPath,
      handler: () => readWebSearchSettings(dependencies.store),
    },
    {
      method: 'PATCH',
      path: settingsPath,
      handler: async ({ body }) => {
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw new PluginApiError(400, 'invalid_request');
        }
        const value = body as Record<string, unknown>;
        if (Object.keys(value).some((key) => key !== 'expectedRevision' && key !== 'engines')
          || !Number.isSafeInteger(value.expectedRevision) || Number(value.expectedRevision) < 0) {
          throw new PluginApiError(400, 'invalid_request');
        }
        const engines = webSearchEngineSelectionSchema.safeParse(value.engines);
        if (!engines.success) throw new PluginApiError(400, 'invalid_search_engines');
        const command = await dependencies.writes.submitCommand('plugin.web_search.settings.set', {
          expectedRevision: Number(value.expectedRevision),
          engines: engines.data,
          now: Date.now(),
        });
        if (command.result && typeof command.result === 'object' && 'error' in command.result
          && command.result.error === 'conflict') {
          throw new PluginApiError(409, 'conflict');
        }
        const settings = storedWebSearchSettingsSchema.safeParse(command.result);
        if (!settings.success) throw new PluginApiError(500, 'internal_error');
        return settings.data;
      },
    },
  ]);
}
