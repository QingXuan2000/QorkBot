import { homedir } from 'node:os';
import { isIP } from 'node:net';
import { isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import { parse } from 'yaml';
import { z } from 'zod';

const defaultConfigPath = fileURLToPath(new URL('../../../config.yaml', import.meta.url));

const capabilitySchema=z.enum(['text','tools','vision','json','streaming','reasoning']);
const modelProviderSchema=z.strictObject({
  name:z.string().min(1).max(128).optional(),
  api:z.string().min(1).optional(),
  key_env:z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/).optional(),
  api_mode:z.enum(['mock','chat_completions','responses','anthropic_messages','google_generate_content']),
  model:z.string().min(1).optional(),
  models:z.record(z.string().min(1),z.strictObject({
    capabilities:z.array(capabilitySchema).max(6).optional(),
    context_window:z.number().int().positive().optional(),
    max_output_tokens:z.number().int().positive().optional(),
    provider_options:z.record(z.string(),z.record(z.string(),z.json())).optional(),
  }).default({})).refine((models)=>Object.keys(models).length>0,'At least one model must be configured.'),
  models_discovered:z.boolean().default(false),
  default_model:z.string().min(1),
  priority:z.number().int().min(0).default(100),
});
const providersSchema=z.record(z.string().regex(/^[a-z][a-z0-9._-]{0,63}$/),modelProviderSchema).refine((providers)=>Object.keys(providers).length>0,'At least one provider must be configured.');
const configSchema = z.strictObject({
  server: z.strictObject({
    host: z.string().min(1).default('127.0.0.1'),
    port: z.number().int().min(1).max(65_535).default(4317),
  }).default({ host: '127.0.0.1', port: 4317 }),
  dataDir: z.string().min(1).default('~/.local/share/qorkbot/dev'),
  logLevel: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'silent']).default('info'),
  default_provider:z.string().regex(/^[a-z][a-z0-9._-]{0,63}$/).default('mock'),
  providers:providersSchema.default({mock:{api_mode:'mock',models:{default:{}},default_model:'default',models_discovered:false,priority:100}}),
  tools: z.strictObject({
    mode: z.enum(['mock', 'sandboxed_read', 'sandboxed_mutation', 'disabled']).default('mock'),
    shellFilesystem: z.enum(['workspace', 'host']).default('workspace'),
    plugins: z.strictObject({
      search: z.strictObject({
        enabled: z.boolean().default(true),
        endpoint: z.string().url().optional(),
      }).optional(),
      fetch: z.strictObject({
        enabled: z.boolean().default(true),
        allowPrivateNetwork: z.boolean().default(false),
      }).optional(),
      skills: z.strictObject({
        directories: z.array(z.string().min(1).max(512)).max(16).default([]),
        approved_sha256: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(1024).default([]),
      }).optional(),
      mcpServers: z.array(z.strictObject({
        name: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
        command: z.string().min(1).max(512),
        args: z.array(z.string().max(256)).max(32).default([]),
      })).max(16).optional(),
      terminal: z.strictObject({
        enabled: z.boolean().default(true),
      }).optional(),
    }).optional(),
  }).default({ mode: 'mock', shellFilesystem: 'workspace' }),
  storage: z.strictObject({
    control_plane: z.strictObject({
      run_reservation_bytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).default(536_870_912),
      emergency_reserve_bytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).default(536_870_912),
      emergency_reserve_inodes: z.number().int().positive().max(100_000).default(2_048),
    }).default({ run_reservation_bytes: 536_870_912, emergency_reserve_bytes: 536_870_912, emergency_reserve_inodes: 2_048 }),
    wal: z.strictObject({
      checkpoint_threshold_bytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).default(67_108_864),
      pressure_threshold_bytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).default(268_435_456),
      recovery_threshold_bytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).default(134_217_728),
    }).default({ checkpoint_threshold_bytes: 67_108_864, pressure_threshold_bytes: 268_435_456, recovery_threshold_bytes: 134_217_728 }),
  }).default({ control_plane: { run_reservation_bytes: 536_870_912, emergency_reserve_bytes: 536_870_912, emergency_reserve_inodes: 2_048 }, wal: { checkpoint_threshold_bytes: 67_108_864, pressure_threshold_bytes: 268_435_456, recovery_threshold_bytes: 134_217_728 } }),
  retention: z.strictObject({
    enabled: z.boolean().default(true),
    streaming_events: z.string().regex(/^[1-9][0-9]*d$/).refine((value)=>Number(value.slice(0,-1))<=3650,'Must be at most 3650 days.').default('7d'),
    unreferenced_tool_output: z.string().regex(/^[1-9][0-9]*d$/).refine((value)=>Number(value.slice(0,-1))<=3650,'Must be at most 3650 days.').default('30d'),
    settled_job_runs: z.string().regex(/^[1-9][0-9]*d$/).refine((value)=>Number(value.slice(0,-1))<=3650,'Must be at most 3650 days.').default('30d'),
    operation_ledger: z.string().regex(/^[1-9][0-9]*d$/).refine((value)=>Number(value.slice(0,-1))<=3650,'Must be at most 3650 days.').default('7d'),
    backups: z.strictObject({ keep_last: z.number().int().min(1).max(100).default(7) }).default({ keep_last: 7 }),
  }).default({ enabled: true, streaming_events: '7d', unreferenced_tool_output: '30d', settled_job_runs: '30d', operation_ledger: '7d', backups: { keep_last: 7 } }),
  workspace: z.strictObject({
    protection: z.strictObject({
      mode: z.literal('best_effort').default('best_effort'),
      soft_limit_bytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).default(5_368_709_120),
      stop_threshold_bytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).default(8_589_934_592),
      max_files: z.number().int().positive().max(200_000).default(200_000),
      max_single_file_bytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).default(134_217_728),
      scan_interval: z.string().regex(/^[1-9][0-9]*s$/).default('60s'),
    }).default({
      mode: 'best_effort', soft_limit_bytes: 5_368_709_120, stop_threshold_bytes: 8_589_934_592,
      max_files: 200_000, max_single_file_bytes: 134_217_728, scan_interval: '60s',
    }),
    global: z.strictObject({
      min_free_disk_bytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).default(5_368_709_120),
    }).default({ min_free_disk_bytes: 5_368_709_120 }),
  }).default({
    protection: {
      mode: 'best_effort', soft_limit_bytes: 5_368_709_120, stop_threshold_bytes: 8_589_934_592,
      max_files: 200_000, max_single_file_bytes: 134_217_728, scan_interval: '60s',
    },
    global: { min_free_disk_bytes: 5_368_709_120 },
  }),
});

export type GatewayConfig = Omit<z.infer<typeof configSchema>, 'workspace' | 'storage' | 'retention' | 'tools'> & {
  tools: Omit<z.infer<typeof configSchema>['tools'], 'shellFilesystem'> & {
    shellFilesystem?: z.infer<typeof configSchema>['tools']['shellFilesystem'];
  };
  workspace?: z.infer<typeof configSchema>['workspace'];
  storage?: z.infer<typeof configSchema>['storage'];
  retention?: z.infer<typeof configSchema>['retention'];
  dataDir: string;
  configPath?: string;
};

export type ConfiguredModelProtocol = 'mock'|'openai-chat'|'openai-responses'|'anthropic-messages'|'google-generate-content';
const apiModeProtocols = {
  mock:'mock',chat_completions:'openai-chat',responses:'openai-responses',
  anthropic_messages:'anthropic-messages',google_generate_content:'google-generate-content',
} as const;
export function protocolForApiMode(mode: keyof typeof apiModeProtocols): ConfiguredModelProtocol { return apiModeProtocols[mode]; }

function isPrivateIpv4(host:string):boolean {
  const octets=host.split('.').map(Number);
  return octets.length===4&&(octets[0]===10||octets[0]===127||octets[0]===192&&octets[1]===168
    ||octets[0]===172&&octets[1]>=16&&octets[1]<=31||octets[0]===169&&octets[1]===254);
}
export function validateProviderApi(value:string):boolean {
  try {
    const url=new URL(value);
    if((url.protocol!=='https:'&&url.protocol!=='http:')||url.username||url.password||url.search||url.hash)return false;
    if(url.protocol==='https:')return true;
    const host=url.hostname.toLowerCase().replace(/^\[|\]$/g,'');
    const privateHost=host==='localhost'||host.endsWith('.localhost')
      ||isIP(host)===4&&isPrivateIpv4(host)
      ||isIP(host)===6&&(host==='::1'||host.startsWith('fc')||host.startsWith('fd')||host.startsWith('fe80:'));
    return privateHost;
  } catch { return false; }
}

export class GatewayConfigurationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'GatewayConfigurationError';
  }
}

export interface LoadConfigOptions {
  configPath?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

function expandHome(path: string): string {
  if (path === '~') return homedir();
  if (path.startsWith('~/')) return resolve(homedir(), path.slice(2));
  return isAbsolute(path) ? path : resolve(path);
}

export async function loadConfig(options: LoadConfigOptions = {}): Promise<GatewayConfig> {
  const env = options.env ?? process.env;
  const configPath = resolve(options.configPath ?? (env.QORKBOT_CONFIG?.trim() || defaultConfigPath));

  let document: unknown;
  try {
    document = parse(await readFile(configPath, { encoding: 'utf8', signal: options.signal }));
  } catch (cause) {
    throw new GatewayConfigurationError(`Unable to load configuration file: ${configPath}`, { cause });
  }

  if (document === null || document === undefined) document = {};
  if (typeof document !== 'object' || Array.isArray(document)) {
    throw new GatewayConfigurationError(`Configuration must be a YAML mapping: ${configPath}`);
  }

  const raw = document as Record<string, unknown>;
  // Old installations may retain this setting. Shell networking now requires
  // approval for each request and never inherits the legacy setting.
  const rawTools = raw.tools && typeof raw.tools === 'object' && !Array.isArray(raw.tools)
    ? { ...raw.tools as Record<string, unknown> } : raw.tools;
  if (rawTools && typeof rawTools === 'object' && !Array.isArray(rawTools)) delete (rawTools as Record<string, unknown>).bashNetwork;
  const rawServer = typeof raw.server === 'object' && raw.server !== null
    ? raw.server as Record<string, unknown>
    : {};
  const rawProviders=typeof raw.providers==='object'&&raw.providers!==null&&!Array.isArray(raw.providers)?raw.providers as Record<string,unknown>:{mock:{api_mode:'mock',models:{default:{}},default_model:'default'}};
  const rawDefaultProvider=raw.default_provider??(Object.keys(rawProviders).length===1?Object.keys(rawProviders)[0]:undefined);
  const parsed = configSchema.safeParse({
    ...raw,
    ...(rawTools !== undefined ? { tools: rawTools } : {}),
    providers: rawProviders,
    ...(rawDefaultProvider!==undefined?{default_provider:rawDefaultProvider}:{}),
    server: {
      ...rawServer,
      ...(env.QORKBOT_HOST ? { host: env.QORKBOT_HOST } : {}),
      ...(env.QORKBOT_PORT ? { port: Number(env.QORKBOT_PORT) } : {}),
    },
    ...(env.QORKBOT_DATA_DIR ? { dataDir: env.QORKBOT_DATA_DIR } : {}),
    ...(env.QORKBOT_LOG_LEVEL ? { logLevel: env.QORKBOT_LOG_LEVEL } : {}),
  });

  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new GatewayConfigurationError(`Invalid gateway configuration (${configPath}): ${details}`);
  }

  const {default_provider,providers,storage}=parsed.data;
  if(storage.wal.recovery_threshold_bytes>=storage.wal.pressure_threshold_bytes)throw new GatewayConfigurationError('storage.wal.recovery_threshold_bytes must be lower than pressure_threshold_bytes.');
  if(storage.wal.checkpoint_threshold_bytes>=storage.wal.pressure_threshold_bytes)throw new GatewayConfigurationError('storage.wal.checkpoint_threshold_bytes must be lower than pressure_threshold_bytes.');
  if(!Object.hasOwn(providers,default_provider))throw new GatewayConfigurationError('default_provider must name a configured provider.');
  for(const [id,provider] of Object.entries(providers)){
    const mode=provider.api_mode;
    if(!Object.hasOwn(provider.models,provider.default_model))throw new GatewayConfigurationError('providers.'+id+'.default_model must name a configured model.');
    const configuredProtocol=protocolForApiMode(mode);
    for(const [modelId,model] of Object.entries(provider.models)){
      if(model.provider_options&&Object.keys(model.provider_options).some((protocol)=>protocol!==configuredProtocol))
        throw new GatewayConfigurationError('providers.'+id+'.models.'+modelId+'.provider_options must target its configured adapter '+configuredProtocol+'.');
    }
    if(provider.model&&!Object.hasOwn(provider.models,provider.model))throw new GatewayConfigurationError('providers.'+id+'.model must name a configured model.');
    if(provider.model&&provider.default_model!==provider.model)throw new GatewayConfigurationError('providers.'+id+'.model and default_model must match when both are set.');
    if(mode==='mock'){
      if(provider.api!==undefined||provider.key_env!==undefined)throw new GatewayConfigurationError('Mock provider '+id+' cannot configure an API URL or credential.');
      if(id!=='mock')throw new GatewayConfigurationError('The Mock Protocol Adapter must use provider id mock.');
    }else{
      if(!provider.api||!validateProviderApi(provider.api))throw new GatewayConfigurationError('providers.'+id+'.api must be HTTPS or a private/local HTTP endpoint without credentials, query, or fragment.');
      if(!provider.key_env)throw new GatewayConfigurationError('providers.'+id+'.key_env is required.');
    }
  }
  if(Object.keys(providers).length>1&&rawDefaultProvider===undefined)throw new GatewayConfigurationError('model.default_provider is required when multiple providers are configured.');
  return { ...parsed.data, dataDir: expandHome(parsed.data.dataDir), configPath };
}
