import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadConfig, protocolForApiMode } from '../src/config.js';

describe('root model provider default', () => {
  it('uses the configured DeepSeek provider and its default model', async () => {
    const configPath = fileURLToPath(new URL('../../../config.yaml', import.meta.url));
    const config = await loadConfig({ configPath });

    expect(config.default_provider).toBe('deepseek');
    const cliProxy = config.providers['cli-proxy-api'];
    expect(cliProxy).toMatchObject({
      name: 'CLI Proxy API',
      api: 'http://192.168.100.5:8317/v1',
      key_env: 'CLI_PROXY_API_API_KEY',
      api_mode: 'chat_completions',
      default_model: 'gpt-6-luna',
    });
    expect(cliProxy?.models['gpt-6-luna']).toBeDefined();
    const provider = config.providers[config.default_provider];
    expect(provider).toBeDefined();
    expect(provider.default_model).toBe('deepseek-flash');
    expect(provider.models[provider.default_model]).toBeDefined();
    expect(protocolForApiMode(provider.api_mode)).toBe('openai-responses');
    expect(provider.models['deepseek-flash']).toMatchObject({ context_window: 131_072, max_output_tokens: 8_192 });
    expect(config.storage?.control_plane).toEqual({
      run_reservation_bytes: 536_870_912,
      emergency_reserve_bytes: 536_870_912,
      emergency_reserve_inodes: 2_048,
    });
    expect(config.storage?.wal).toEqual({
      checkpoint_threshold_bytes: 67_108_864,
      pressure_threshold_bytes: 268_435_456,
      recovery_threshold_bytes: 134_217_728,
    });
    expect(config.retention).toEqual({ enabled: true, streaming_events: '7d', unreferenced_tool_output: '30d', settled_job_runs: '30d', operation_ledger: '7d', backups: { keep_last: 7 } });
  });
});
