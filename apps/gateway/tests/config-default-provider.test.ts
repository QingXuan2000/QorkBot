import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { loadConfig, protocolForApiMode } from '../src/config.js';

it('loads the configured default provider and model', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'qorkbot-config-'));
  try {
    const configPath = join(directory, 'config.yaml');
    await writeFile(configPath, `default_provider: example
providers:
  example:
    api_mode: responses
    api: https://example.com/v1
    key_env: EXAMPLE_API_KEY
    default_model: example-model
    models:
      example-model:
        context_window: 131072
        max_output_tokens: 8192
`);
    const config = await loadConfig({ configPath });
    expect(config.default_provider).toBe('example');
    const provider = config.providers[config.default_provider]!;
    expect(protocolForApiMode(provider.api_mode)).toBe('openai-responses');
    expect(provider.models[provider.default_model]).toMatchObject({ context_window: 131072, max_output_tokens: 8192 });
    expect(config.storage?.control_plane.run_reservation_bytes).toBe(536_870_912);
    expect(config.tools.shellFilesystem).toBe('workspace');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

it('accepts explicit host filesystem access for the shell tool', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'qorkbot-config-'));
  try {
    const configPath = join(directory, 'config.yaml');
    await writeFile(configPath, `tools:
  mode: sandboxed_mutation
  shellFilesystem: host
`);
    const config = await loadConfig({ configPath });
    expect(config.tools.shellFilesystem).toBe('host');
  } finally { await rm(directory, { recursive: true, force: true }); }
});
