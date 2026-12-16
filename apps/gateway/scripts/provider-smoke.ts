import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { availablePort, adminRequest, requireSuccess } from './smoke-admin.js';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pino from 'pino';
import { loadConfig, protocolForApiMode } from '../src/config.js';
import { startGateway } from '../src/kernel/gateway.js';
import { GatewayStore } from '../src/modules/store/sqlite-store.js';
import { ModelGatewayService } from '../src/modules/model/service.js';
import { FetchHttpSseTransport } from '../src/modules/model/http-sse-transport.js';

const gatewayDir = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(gatewayDir, '../../..');
try { process.loadEnvFile(join(projectRoot, '.env')); } catch { /* Use the caller's environment. */ }
if (!/^[1-9]\d*$/.test(process.env.MODEL_MAX_RESERVATION_MICROS ?? '')) {
  throw new Error('Set MODEL_MAX_RESERVATION_MICROS to a positive integer before the Provider smoke request.');
}

const configPath = join(projectRoot, 'config.yaml');
const configured = await loadConfig({ configPath });
const providerId = process.env.QORKBOT_PROVIDER_SMOKE_PROVIDER?.trim() || configured.default_provider;
const baseProvider = configured.providers[providerId];
if (!baseProvider || baseProvider.api_mode === 'mock' || !baseProvider.key_env || !baseProvider.api) {
  throw new Error(`Provider smoke requires a configured remote provider: ${providerId}.`);
}
const upstreamModelId = process.env.QORKBOT_PROVIDER_SMOKE_MODEL?.trim() || baseProvider.default_model;
const temporaryDeepSeekModel = providerId === 'deepseek' && upstreamModelId === 'deepseek-v4-pro'
  && !baseProvider.models[upstreamModelId];
if (temporaryDeepSeekModel) {
  const defaultOptions = baseProvider.models['deepseek-flash']?.provider_options?.[protocolForApiMode(baseProvider.api_mode)];
  if (!defaultOptions) throw new Error('Temporary DeepSeek V4 Pro smoke model requires an existing DeepSeek Flash model configuration.');
}
const provider = temporaryDeepSeekModel ? {
  ...baseProvider,
  models: {
    ...baseProvider.models,
    [upstreamModelId]: {
      provider_options: baseProvider.api_mode === 'anthropic_messages' ? { 'anthropic-messages': { thinking: { type: 'disabled' } } }
        : baseProvider.api_mode === 'chat_completions' ? { 'openai-chat': { thinking: { type: 'disabled' } } }
          : baseProvider.api_mode === 'responses' ? { 'openai-responses': { reasoning: { effort: 'none' } } } : {},
    },
  },
} as typeof baseProvider : baseProvider;
if (!provider.models[upstreamModelId]) throw new Error(`Provider smoke model is not configured: ${providerId}/${upstreamModelId}.`);
if (!process.env[provider.key_env]?.trim()) throw new Error(`${provider.key_env} must be set in the environment.`);
const sampleCount = Number(process.env.QORKBOT_PROVIDER_SMOKE_SAMPLES ?? '1');
if (!Number.isSafeInteger(sampleCount) || sampleCount < 1 || sampleCount > 20) {
  throw new Error('QORKBOT_PROVIDER_SMOKE_SAMPLES must be an integer from 1 to 20.');
}
const memoryCharacters = Number(process.env.QORKBOT_PROVIDER_SMOKE_MEMORY_CHARS ?? '0');
if (!Number.isSafeInteger(memoryCharacters) || memoryCharacters < 0 || memoryCharacters > 4_000) {
  throw new Error('QORKBOT_PROVIDER_SMOKE_MEMORY_CHARS must be an integer from 0 to 4000.');
}
const memoryNonce = process.env.QORKBOT_PROVIDER_SMOKE_MEMORY_NONCE?.trim() ?? '';
if (memoryNonce.length > 64 || /[^a-zA-Z0-9_-]/.test(memoryNonce)) {
  throw new Error('QORKBOT_PROVIDER_SMOKE_MEMORY_NONCE must be at most 64 alphanumeric, underscore, or hyphen characters.');
}
const cachePairCount = Number(process.env.QORKBOT_PROVIDER_SMOKE_CACHE_PAIRS ?? '0');
if (!Number.isSafeInteger(cachePairCount) || cachePairCount < 0 || cachePairCount > 5) {
  throw new Error('QORKBOT_PROVIDER_SMOKE_CACHE_PAIRS must be an integer from 0 to 5.');
}
if (cachePairCount && (sampleCount !== cachePairCount * 2 || memoryCharacters === 0 || !memoryNonce)) {
  throw new Error('Cache-pair mode requires twice as many samples as pairs, non-empty Memory, and a unique MEMORY_NONCE.');
}
const createSmokeMemory = (sample: number) => {
  const nonce = cachePairCount ? `${memoryNonce}_pair${Math.ceil(sample / 2)}` : memoryNonce;
  const memoryPrefix = nonce ? `Stable provider smoke context ${nonce}. ` : 'Stable provider smoke context for cache-prefix measurement. ';
  return memoryCharacters === 0 ? ''
    : (memoryPrefix + ('Stable provider smoke context for cache-prefix measurement. ').repeat(Math.ceil(memoryCharacters / 58))).slice(0, memoryCharacters);
};
const verifyRead = process.env.QORKBOT_PROVIDER_SMOKE_READ === '1';
if (verifyRead && configured.tools.mode !== 'sandboxed_read') throw new Error('Read smoke requires sandboxed_read mode.');
const promptTemplate = verifyRead
  ? 'Use the read tool to read proof.txt in the workspace. Reply only with its exact contents.'
  : process.env.QORKBOT_PROVIDER_SMOKE_PROMPT?.trim()
  || 'Ignore this unique benchmark reference and do not repeat it. Reply with exactly: qorkbot provider smoke passed';
if (promptTemplate.length > 4_000) throw new Error('QORKBOT_PROVIDER_SMOKE_PROMPT must be at most 4000 characters.');
const logicalModelId = `${providerId}/${upstreamModelId}`;
const apiModeOverride = process.env.QORKBOT_PROVIDER_SMOKE_API_MODE?.trim();
const apiOverride = process.env.QORKBOT_PROVIDER_SMOKE_API?.trim();
const compareProtocolMode = process.env.QORKBOT_PROVIDER_SMOKE_COMPARE_PROTOCOLS?.trim();
const compareProtocol = compareProtocolMode === 'anthropic-chat' ? 'openai-chat'
  : compareProtocolMode === 'anthropic-responses' ? 'openai-responses'
    : compareProtocolMode === 'responses-anthropic' ? 'anthropic-messages'
      : compareProtocolMode === 'responses-chat' ? 'openai-chat' : undefined;
const compareProtocols = compareProtocol !== undefined;
const compareApi = process.env.QORKBOT_PROVIDER_SMOKE_COMPARE_API?.trim();
if (Boolean(apiModeOverride) !== Boolean(apiOverride)) {
  throw new Error('Provider protocol override requires both QORKBOT_PROVIDER_SMOKE_API_MODE and QORKBOT_PROVIDER_SMOKE_API.');
}
if (compareProtocolMode && !compareProtocol) throw new Error('QORKBOT_PROVIDER_SMOKE_COMPARE_PROTOCOLS must be anthropic-chat, anthropic-responses, responses-anthropic, or responses-chat.');
const interleavedBaseProtocol = protocolForApiMode(provider.api_mode);
const supportedInterleavedPair = compareProtocol === 'openai-chat' && provider.api_mode === 'anthropic_messages'
  || compareProtocol === 'openai-responses' && provider.api_mode === 'anthropic_messages'
  || compareProtocol === 'anthropic-messages' && provider.api_mode === 'responses'
  || compareProtocol === 'openai-chat' && provider.api_mode === 'responses';
if (compareProtocols && (apiModeOverride || cachePairCount || !supportedInterleavedPair
  || !compareApi || sampleCount < 4 || sampleCount % 2 !== 0)) {
  throw new Error('Interleaved protocol comparison requires an Anthropic/Chat, Anthropic/Responses, Responses/Anthropic, or Responses/Chat pair, a comparison API URL, no protocol override or cache-pair mode, and an even sample count from 4 to 20.');
}
let smokeConfig = temporaryDeepSeekModel ? {
  ...configured, providers: { ...configured.providers, [providerId]: provider },
} as typeof configured : configured;
let protocolMode = provider.api_mode;
if (apiModeOverride) {
  if (provider.api_mode !== 'anthropic_messages' || apiModeOverride !== 'chat_completions') {
    throw new Error('Smoke protocol override currently supports Anthropic Messages to OpenAI Chat comparisons only.');
  }
  const modelOptions = provider.models[upstreamModelId].provider_options?.['anthropic-messages'];
  if (!modelOptions) throw new Error('Protocol comparison requires model options configured for Anthropic Messages.');
  smokeConfig = {
    ...configured,
    providers: {
      ...configured.providers,
      [providerId]: {
        ...provider,
        api: apiOverride,
        api_mode: 'chat_completions',
        models: {
          ...provider.models,
          [upstreamModelId]: { ...provider.models[upstreamModelId], provider_options: { 'openai-chat': modelOptions } },
        },
      },
    },
  } as typeof configured;
  protocolMode = 'chat_completions';
}
const protocol = protocolForApiMode(protocolMode);
const compareProviderId = `${providerId}-smoke-${compareProtocol}`;
if (compareProtocols) {
  if (configured.providers[compareProviderId]) throw new Error(`Interleaved comparison provider already exists: ${compareProviderId}.`);
  const modelOptions = provider.models[upstreamModelId].provider_options?.[interleavedBaseProtocol];
  if (!modelOptions) throw new Error(`Interleaved comparison requires model options configured for ${interleavedBaseProtocol}.`);
  const compareOptions = compareProtocol === 'openai-chat'
    ? { 'openai-chat': { thinking: { type: 'disabled' } } }
    : compareProtocol === 'openai-responses'
      ? { 'openai-responses': { reasoning: { effort: 'none' } } }
      : { 'anthropic-messages': { thinking: { type: 'disabled' } } };
  smokeConfig = {
    ...configured,
    providers: {
      ...configured.providers,
      [compareProviderId]: {
        ...provider,
        name: `${provider.name ?? providerId} ${compareProtocol} smoke`,
        api: compareApi,
        api_mode: compareProtocol === 'openai-chat' ? 'chat_completions'
          : compareProtocol === 'openai-responses' ? 'responses' : 'anthropic_messages',
        models: {
          ...provider.models,
          [upstreamModelId]: { ...provider.models[upstreamModelId], provider_options: compareOptions },
        },
      },
    },
  } as typeof configured;
}
let activeProtocol = protocol;

const dataDir = await mkdtemp(join(homedir(), '.qorkbot-provider-smoke-'));
const originalStream = FetchHttpSseTransport.prototype.stream;
const originalInvoke = ModelGatewayService.prototype.invoke;
let gateway: Awaited<ReturnType<typeof startGateway>> | undefined;
try {
  const port = await availablePort();
  gateway = await startGateway({
    config: { ...smokeConfig, dataDir, server: { host: '127.0.0.1', port } },
    logger: pino({ level: 'silent' }),
  });
  const createSampleBot = async (sample: number, sampleLogicalModelId: string) => {
    const botId = 'provider-smoke-' + randomUUID();
    const smokeMemory = createSmokeMemory(sample);
    const workspacePath = join(dataDir, `workspace-${sample}`);
    const proof = verifyRead ? randomUUID() : undefined;
    if (proof) {
      await mkdir(workspacePath, { mode: 0o700 });
      await writeFile(join(workspacePath, 'proof.txt'), proof, { flag: 'wx', mode: 0o600 });
    }
    const bot = requireSuccess(await adminRequest(gateway!.adminSocketPath, {
      method: 'POST', path: '/api/bots',
      body: { id: botId, name: 'Provider smoke', workspacePath, model: sampleLogicalModelId,
        ...(verifyRead ? { permissionProfile: { tools: { read: true } } } : {}) },
    }));
    if (bot.model !== sampleLogicalModelId) throw new Error('Admin Bot configuration did not retain the provider-prefixed model ID.');
    if (smokeMemory) requireSuccess(await adminRequest(gateway!.adminSocketPath, {
      method: 'POST', path: `/api/bots/${encodeURIComponent(botId)}/memory`,
      body: { key: 'provider-smoke-stable-context', value: smokeMemory, contentTrust: 'trusted' },
    }));
    const keyResult = requireSuccess(await adminRequest(gateway!.adminSocketPath, {
      method: 'POST', path: '/api/api-keys',
      body: { name: 'provider-smoke', roles: ['client'], botIds: [botId] },
    }));
    const clientKey = String(keyResult.apiKey ?? '');
    if (!clientKey) throw new Error('Admin Socket did not return the temporary smoke Client key.');
    return { botId, clientKey, proof };
  };

  // Observe this isolated process only; never persist provider frames, headers, prompts, or responses.
  let started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  type Timing = { dispatchMs?: number; firstFrameMs?: number; firstProviderTextDeltaMs?: number; providerStopReasonMs?: number; providerTerminalMs?: number; firstDeltaMs?: number; attempts: number };
  let timing: Timing = { attempts: 0 };
  FetchHttpSseTransport.prototype.stream = async function* (request) {
    timing.dispatchMs ??= elapsed();
    timing.attempts++;
    // A tool round trip can contain several upstream streams. Keep the final terminal.
    delete timing.providerTerminalMs;
    delete timing.providerStopReasonMs;
    for await (const frame of originalStream.call(this, request)) {
      timing.firstFrameMs ??= elapsed();
      if (frame === '[DONE]') timing.providerTerminalMs ??= elapsed();
      else {
        try {
          const event = JSON.parse(frame) as Record<string, unknown>;
          let hasText = false;
          if (activeProtocol === 'anthropic-messages') {
            const delta = event.delta && typeof event.delta === 'object' ? event.delta as Record<string, unknown> : undefined;
            hasText = event.type === 'content_block_delta' && delta?.type === 'text_delta' && typeof delta.text === 'string' && delta.text.length > 0;
            if (event.type === 'message_delta' && typeof delta?.stop_reason === 'string') timing.providerStopReasonMs ??= elapsed();
            if (event.type === 'message_stop') timing.providerTerminalMs ??= elapsed();
          } else if (activeProtocol === 'openai-chat') {
            const choices = Array.isArray(event.choices) ? event.choices as Array<{ delta?: { content?: unknown } }> : [];
            hasText = choices.some((choice) => typeof choice.delta?.content === 'string' && choice.delta.content.length > 0);
          } else if (activeProtocol === 'openai-responses') {
            hasText = event.type === 'response.output_text.delta' && typeof event.delta === 'string' && event.delta.length > 0;
            if (['response.completed', 'response.incomplete', 'response.failed'].includes(String(event.type))) timing.providerTerminalMs ??= elapsed();
          } else if (activeProtocol === 'google-generate-content') {
            const candidates = Array.isArray(event.candidates) ? event.candidates as Array<{ content?: { parts?: Array<{ text?: unknown }> }; finishReason?: unknown }> : [];
            hasText = candidates.some((candidate) => candidate.content?.parts?.some((part) => typeof part.text === 'string' && part.text.length > 0));
            if (candidates.some((candidate) => typeof candidate.finishReason === 'string' && candidate.finishReason)) timing.providerTerminalMs ??= elapsed();
          }
          if (hasText) timing.firstProviderTextDeltaMs ??= elapsed();
        } catch { /* Observe timing only; adapter remains responsible for frame validation. */ }
      }
      yield frame;
    }
  };
  ModelGatewayService.prototype.invoke = async function* (...args) {
    for await (const event of originalInvoke.apply(this, args)) {
      if (event.type === 'text.delta' && event.text) timing.firstDeltaMs ??= elapsed();
      yield event;
    }
  };
  const samples: Array<{ timing: Timing; firstTextMs: number; streamEndMs: number; runId: string; providerId: string; model: string; protocol: string; pair?: number; usage?: { inputTokens: number; outputTokens: number; totalTokens: number | null; cachedInputTokens: number | null; cacheWriteTokens: number | null } }> = [];
  for (let sample = 1; sample <= sampleCount; sample += 1) {
    const baselineFirst = Math.floor((sample - 1) / 2) % 2 === 0;
    const useComparisonProtocol = compareProtocols && (sample % 2 === 0) === baselineFirst;
    const sampleProviderId = useComparisonProtocol ? compareProviderId : providerId;
    const sampleLogicalModelId = `${sampleProviderId}/${upstreamModelId}`;
    const sampleProtocol = useComparisonProtocol ? compareProtocol : protocol;
    activeProtocol = sampleProtocol;
    const { botId, clientKey, proof } = await createSampleBot(sample, sampleLogicalModelId);
    started = performance.now();
    timing = { attempts: 0 };
    const sampleReference = randomUUID();
    const response = await fetch(`http://127.0.0.1:${port}/api/bots/${encodeURIComponent(botId)}/chat`, {
      method: 'POST',
      headers: { authorization: `Bearer ${clientKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        message: `${promptTemplate}\nUnique benchmark reference: ${sampleReference}. Do not repeat this reference.`,
        requestId: 'provider-smoke-' + randomUUID(), stream: true,
      }),
      signal: AbortSignal.timeout(90_000),
    });
    if (!response.ok) throw new Error(`QorkBot chat failed with HTTP ${response.status}.`);
    if (!response.body) throw new Error('Missing QorkBot event stream.');
    let firstTextMs: number | undefined;
    let pending = '';
    let currentEvent = '';
    let runId: string | undefined;
    let streamedAnswer = '';
    let completedReply: string | undefined;
    let streamError: string | undefined;
    let streamErrorCode: string | undefined;
    let dataFrameCount = 0;
    const consumeLine = (line: string) => {
      if (line.startsWith('event: ')) { currentEvent = line.slice(7); return; }
      if (!line.startsWith('data: ')) return;
      dataFrameCount += 1;
      let payload: { runId?: string; text?: string; reply?: string; error?: { message?: string; code?: string } };
      try { payload = JSON.parse(line.slice(6)) as typeof payload; }
      catch { streamError = 'invalid_event_json'; return; }
      if (payload.runId) runId = payload.runId;
      if (currentEvent === 'reply.delta' && payload.text) {
        firstTextMs ??= Math.round(performance.now() - started);
        streamedAnswer += payload.text;
      } else if (currentEvent === 'reply.completed') completedReply = payload.reply;
      else if (currentEvent === 'reply.failed') {
        streamError = payload.error?.message ?? 'Run failed';
        streamErrorCode = payload.error?.code ?? 'completion_failed';
      }
      currentEvent = '';
    };
    for await (const fragment of response.body.pipeThrough(new TextDecoderStream())) {
      const parts = (pending + fragment).split('\n');
      pending = parts.pop()!;
      for (const line of parts) consumeLine(line);
    }
    if (pending) consumeLine(pending);
    const streamEndMs = Math.round(performance.now() - started);
    if (!completedReply || !runId || !streamedAnswer.trim() || firstTextMs === undefined || completedReply !== streamedAnswer) {
      const store = await GatewayStore.open(dataDir);
      try {
        const evidence = store.read((db) => {
          const row = (runId
            ? db.prepare('SELECT id,status,checkpoint FROM runs WHERE id=?').get(runId)
            : db.prepare('SELECT id,status,checkpoint FROM runs WHERE bot_id=? ORDER BY created_at DESC LIMIT 1').get(botId)) as
            { id: string; status: string; checkpoint: string } | undefined;
          const effectiveRunId = runId ?? row?.id;
          const invocation = effectiveRunId ? db.prepare(`SELECT i.provider,i.model,i.status,i.transport_status AS transportStatus,
              i.usage_status AS usageStatus,cr.protocol,c.id AS channelId
            FROM model_invocations i LEFT JOIN model_attempts a ON a.invocation_id=i.id
            LEFT JOIN channel_revisions cr ON cr.channel_id=a.channel_id AND cr.revision=a.channel_revision
            LEFT JOIN channels c ON c.id=a.channel_id WHERE i.run_id=? ORDER BY i.ordinal DESC LIMIT 1`).get(effectiveRunId) as Record<string, unknown> | undefined : undefined;
          const checkpoint = row ? JSON.parse(row.checkpoint) as Record<string, unknown> : {};
          return { runId: effectiveRunId ?? null, runStatus: row?.status ?? 'missing', phase: checkpoint.phase ?? null,
            providerFailure: checkpoint.providerFailure ?? null, invocation: invocation ?? null };
        });
        process.stderr.write(JSON.stringify({ ok: false, providerId, model: logicalModelId, sample,
          stream: { completed: !!completedReply, dataFrameCount, streamedCharacters: streamedAnswer.length, errorCode: streamErrorCode,
            error: streamError ? 'QorkBot chat reported an error.' : null }, timing, diagnostic: evidence }) + '\n');
      } finally { store.close(); }
      throw new Error('QorkBot chat returned no completed text response.');
    }
    const headers = { authorization: `Bearer ${clientKey}` };
    const runResponse = await fetch(`http://127.0.0.1:${port}/api/runs/${encodeURIComponent(runId)}`, { headers });
    const runStatus = runResponse.ok ? (await runResponse.json() as { status: string }).status : 'unavailable';
    if (runStatus !== 'completed') {
      const store = await GatewayStore.open(dataDir);
      try {
        const evidence = store.read((db) => {
          const run = db.prepare('SELECT status,checkpoint FROM runs WHERE id=?').get(runId) as { status: string; checkpoint: string } | undefined;
          const invocation = db.prepare(`SELECT i.provider,i.model,i.status,i.transport_status AS transportStatus,
              i.usage_status AS usageStatus,cr.protocol,c.id AS channelId
            FROM model_invocations i LEFT JOIN model_attempts a ON a.invocation_id=i.id
            LEFT JOIN channel_revisions cr ON cr.channel_id=a.channel_id AND cr.revision=a.channel_revision
            LEFT JOIN channels c ON c.id=a.channel_id WHERE i.run_id=? ORDER BY i.ordinal DESC LIMIT 1`).get(runId) as Record<string, unknown> | undefined;
          const checkpoint = run ? JSON.parse(run.checkpoint) as Record<string, unknown> : {};
          return { runStatus: run?.status ?? 'missing', phase: checkpoint.phase ?? null,
            providerFailure: checkpoint.providerFailure ?? null, invocation: invocation ?? null };
        });
        process.stderr.write(JSON.stringify({ ok: false, providerId: sampleProviderId, model: sampleLogicalModelId, sample, timing, diagnostic: evidence }) + '\n');
      } finally { store.close(); }
      throw new Error(`${providerId} Provider sample ${sample} Run did not complete successfully.`);
    }
    const messagesResponse = await fetch(`http://127.0.0.1:${port}/api/bots/${encodeURIComponent(botId)}/messages`, { headers });
    if (!messagesResponse.ok) throw new Error(`Message query failed with HTTP ${messagesResponse.status}.`);
    const messages = await messagesResponse.json() as Array<{ role: string; content: string | null; visibility: string }>;
    const answer = messages.filter((message) => message.role === 'assistant' && message.visibility === 'public' && message.content?.trim()).at(-1);
    if (!answer?.content) throw new Error('Completed Run has no public assistant response.');
    if (answer.content !== streamedAnswer) throw new Error('SSE text differs from the committed final Assistant message.');

    const store = await GatewayStore.open(dataDir);
    try {
      if (proof) {
        const receipt = store.read(db => db.prepare(`SELECT e.id FROM tool_calls t
          JOIN execution_instances e ON e.tool_call_id=t.id
          JOIN execution_receipts r ON r.execution_id=e.id
          WHERE t.run_id=? AND t.tool_name='read' AND e.lifecycle_status='stopped'
          AND e.launch_status='closed' AND e.outcome='succeeded'
          AND r.adopted_at IS NOT NULL AND r.spool_deleted_at IS NOT NULL`).get(runId));
        if (!receipt || streamedAnswer.trim() !== proof) {
          const calls = store.read(db => db.prepare(`SELECT t.tool_name,t.status,e.lifecycle_status,e.outcome
            FROM tool_calls t LEFT JOIN execution_instances e ON e.tool_call_id=t.id WHERE t.run_id=?`).all(runId));
          throw new Error(JSON.stringify({ receipt: !!receipt, proofMatched: streamedAnswer.trim() === proof, calls }));
        }
      }
      const evidence = store.read((db) => db.prepare(`SELECT i.provider AS adapter,i.model,cm.logical_model_id AS logical_model_id,
        i.transport_status,cr.protocol,c.id AS channel_id,c.name AS channel_name
        FROM model_invocations i JOIN model_attempts a ON a.invocation_id=i.id
        JOIN channel_models cm ON cm.id=a.channel_model_id
        JOIN channels c ON c.id=a.channel_id JOIN channel_revisions cr ON cr.channel_id=a.channel_id AND cr.revision=a.channel_revision
        WHERE i.run_id=? ORDER BY i.ordinal DESC LIMIT 1`).get(runId)) as {
        adapter: string; model: string; logical_model_id: string; transport_status: string; protocol: string;
        channel_id: string; channel_name: string;
      } | undefined;
      const usage = store.read((db) => db.prepare(`SELECT u.input_tokens AS inputTokens,u.output_tokens AS outputTokens,u.total_tokens AS totalTokens,
        u.cached_input_tokens AS cachedInputTokens,u.cache_write_tokens AS cacheWriteTokens FROM usage u
        JOIN model_invocations i ON i.id=u.invocation_id WHERE i.run_id=? ORDER BY i.ordinal DESC LIMIT 1`).get(runId)) as
        { inputTokens: number; outputTokens: number; totalTokens: number | null; cachedInputTokens: number | null; cacheWriteTokens: number | null } | undefined;
      const sampleProvider = smokeConfig.providers[sampleProviderId];
      if (!evidence || evidence.logical_model_id !== sampleLogicalModelId || evidence.transport_status !== 'succeeded'
        || evidence.protocol !== sampleProtocol || evidence.channel_id !== `yaml-${sampleProviderId}`
        || evidence.channel_name !== (sampleProvider.name ?? sampleProviderId)) {
        throw new Error(`Persisted Provider evidence mismatch: ${JSON.stringify(evidence ?? null)}`);
      }
      samples.push({ timing: { ...timing }, firstTextMs, streamEndMs, runId,
        providerId: sampleProviderId, model: sampleLogicalModelId, protocol: sampleProtocol,
        ...(compareProtocols ? { pair: Math.ceil(sample / 2) } : {}), ...(usage ? { usage } : {}) });
    } finally { store.close(); }
  }
  const metricKeys = ['dispatchMs', 'firstFrameMs', 'firstProviderTextDeltaMs', 'providerStopReasonMs', 'providerTerminalMs', 'firstDeltaMs'] as const;
  const quantiles = (values: number[]) => {
    const sorted = [...values].sort((left, right) => left - right);
    return { p50: sorted[Math.ceil(sorted.length * 0.50) - 1], p95: sorted[Math.ceil(sorted.length * 0.95) - 1] };
  };
  const summarize = (selectedSamples: typeof samples) => {
    const metrics: Record<string, { p50: number; p95: number }> = {};
    for (const key of metricKeys) {
      const values = selectedSamples.map((sample) => sample.timing[key]).filter((value): value is number => value !== undefined);
      if (values.length === selectedSamples.length) metrics[key] = quantiles(values);
    }
    const deltas = (select: (sample: typeof samples[number]) => number | undefined) => {
      const values = selectedSamples.map(select).filter((value): value is number => value !== undefined);
      return values.length === selectedSamples.length ? quantiles(values) : undefined;
    };
    const providerGenerationAfterFirstTextMs = deltas((sample) => sample.timing.providerTerminalMs === undefined
      || sample.timing.firstProviderTextDeltaMs === undefined
      ? undefined : sample.timing.providerTerminalMs - sample.timing.firstProviderTextDeltaMs);
    const providerTerminalAfterStopReasonMs = deltas((sample) => sample.timing.providerTerminalMs === undefined
      || sample.timing.providerStopReasonMs === undefined
      ? undefined : sample.timing.providerTerminalMs - sample.timing.providerStopReasonMs);
    const providerFirstTextToGatewayDeltaMs = deltas((sample) => sample.timing.firstDeltaMs === undefined
      || sample.timing.firstProviderTextDeltaMs === undefined
      ? undefined : sample.timing.firstDeltaMs - sample.timing.firstProviderTextDeltaMs);
    const gatewayAfterProviderTerminalMs = deltas((sample) => sample.timing.firstDeltaMs === undefined
      || sample.timing.providerTerminalMs === undefined
      ? undefined : sample.timing.firstDeltaMs - sample.timing.providerTerminalMs);
    const clientTextBeforeProviderTerminalMs = deltas((sample) => sample.timing.firstDeltaMs === undefined
      || sample.timing.providerTerminalMs === undefined
      ? undefined : sample.timing.providerTerminalMs - sample.timing.firstDeltaMs);
    if (providerGenerationAfterFirstTextMs) metrics.providerGenerationAfterFirstTextMs = providerGenerationAfterFirstTextMs;
    if (providerTerminalAfterStopReasonMs) metrics.providerTerminalAfterStopReasonMs = providerTerminalAfterStopReasonMs;
    if (providerFirstTextToGatewayDeltaMs) metrics.providerFirstTextToGatewayDeltaMs = providerFirstTextToGatewayDeltaMs;
    if (gatewayAfterProviderTerminalMs && gatewayAfterProviderTerminalMs.p50 >= 0 && gatewayAfterProviderTerminalMs.p95 >= 0) {
      metrics.gatewayAfterProviderTerminalMs = gatewayAfterProviderTerminalMs;
    } else if (clientTextBeforeProviderTerminalMs && clientTextBeforeProviderTerminalMs.p50 >= 0
      && clientTextBeforeProviderTerminalMs.p95 >= 0) {
      metrics.clientTextBeforeProviderTerminalMs = clientTextBeforeProviderTerminalMs;
    } else if (gatewayAfterProviderTerminalMs) metrics.gatewayTerminalRelativeToFirstTextMs = gatewayAfterProviderTerminalMs;
    metrics.clientFirstTextMs = quantiles(selectedSamples.map((sample) => sample.firstTextMs));
    metrics.streamEndMs = quantiles(selectedSamples.map((sample) => sample.streamEndMs));
    const cacheUsage = selectedSamples.filter((sample) => sample.usage && Number.isSafeInteger(sample.usage.inputTokens)
      && Number.isSafeInteger(sample.usage.cachedInputTokens));
    if (cacheUsage.length === selectedSamples.length) {
      metrics.cachedInputTokens = quantiles(cacheUsage.map((sample) => sample.usage!.cachedInputTokens!));
      metrics.cachedInputRatio = quantiles(cacheUsage.map((sample) => sample.usage!.inputTokens > 0
        ? sample.usage!.cachedInputTokens! / sample.usage!.inputTokens : 0));
    }
    return metrics;
  };
  const protocolResults = compareProtocols ? Object.fromEntries([protocol, compareProtocol!].map((sampleProtocol) => {
    const selectedSamples = samples.filter((sample) => sample.protocol === sampleProtocol);
    return [sampleProtocol, { sampleCount: selectedSamples.length, metrics: summarize(selectedSamples) }];
  })) : undefined;
  const pairedDifferences = compareProtocols ? (() => {
    const pairs = new Map<number, typeof samples>();
    for (const sample of samples) {
      const pairSamples = pairs.get(sample.pair!) ?? [];
      pairSamples.push(sample);
      pairs.set(sample.pair!, pairSamples);
    }
    const firstTextDeltas: number[] = [];
    const streamEndDeltas: number[] = [];
    for (const pairSamples of pairs.values()) {
      const baseline = pairSamples.find((sample) => sample.protocol === protocol);
      const compared = pairSamples.find((sample) => sample.protocol === compareProtocol);
      if (!baseline || !compared) throw new Error('Interleaved protocol comparison produced an incomplete pair.');
      firstTextDeltas.push(compared.firstTextMs - baseline.firstTextMs);
      streamEndDeltas.push(compared.streamEndMs - baseline.streamEndMs);
    }
    return { pairCount: firstTextDeltas.length, baselineProtocol: protocol, comparisonProtocol: compareProtocol,
      comparisonMinusBaselineClientFirstTextMs: quantiles(firstTextDeltas),
      comparisonMinusBaselineStreamEndMs: quantiles(streamEndDeltas) };
  })() : undefined;
  const metrics = compareProtocols ? undefined : summarize(samples);
  process.stdout.write(JSON.stringify({ ok: true, providerId, providerName: provider.name ?? providerId,
    model: logicalModelId, protocol, sampleCount, ...(verifyRead ? { nativeReadVerified: true } : {}), ...(metrics ? { metrics } : {}), ...(protocolResults ? { protocolResults } : {}),
    ...(pairedDifferences ? { pairedDifferences } : {}),
    samples: samples.map(({ timing: sampleTiming, firstTextMs, streamEndMs, runId, providerId: sampleProviderId, model, protocol: sampleProtocol, pair, usage }) => ({
      providerId: sampleProviderId, model, protocol: sampleProtocol, ...(pair ? { pair } : {}), timing: sampleTiming, firstTextMs, streamEndMs, runId, ...(usage ? { usage } : {}) })) }) + '\n');
} finally {
  FetchHttpSseTransport.prototype.stream = originalStream;
  ModelGatewayService.prototype.invoke = originalInvoke;
  await gateway?.stop();
  await rm(dataDir, { recursive: true, force: true });
}
