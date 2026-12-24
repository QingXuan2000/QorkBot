export type GatewayState = 'starting' | 'ready' | 'stopping' | 'stopped' | 'failed';

export interface ReadinessSnapshot {
  status: GatewayState;
  ready: boolean;
  systemMode: 'ready' | 'paused' | 'unavailable';
  modelAdapter: 'mock' | 'openai-responses' | 'openai-chat' | 'anthropic-messages' | 'google-generate-content';
  tools: 'mock' | 'disabled' | 'sandboxed_read' | 'sandboxed_mutation';
  realExecutionEnabled: boolean;
  capabilityStatus: 'available' | 'unavailable';
  storage: { status: 'available' | 'warning' | 'low_space' | 'unavailable'; freeBytes: number | null };
  storageWriter: 'available' | 'unavailable';
  wal: { status: 'available' | 'busy' | 'pressure' | 'unavailable'; checkedAt: number | null; walBytes: number | null; checkpointThresholdBytes: number; pressureThresholdBytes: number; recoveryThresholdBytes: number };
}

export class ReadinessService {
  #state: GatewayState = 'starting';
  #systemMode: () => 'ready' | 'paused' = () => 'ready';
  #storage: ReadinessSnapshot['storage'] = { status: 'unavailable', freeBytes: null };
  #storageWriterAvailable = false;
  #tools: () => ReadinessSnapshot['tools'] = () => 'mock';
  #capabilityAvailable: () => boolean = () => true;
  #storageProvider: (() => ReadinessSnapshot['storage']) | undefined;
  #walProvider: (() => ReadinessSnapshot['wal']) | undefined;
  #wal: ReadinessSnapshot['wal'] = { status: 'unavailable', checkedAt: null, walBytes: null, checkpointThresholdBytes: 67_108_864, pressureThresholdBytes: 268_435_456, recoveryThresholdBytes: 134_217_728 };

  constructor(private readonly modelAdapter: 'mock' | 'openai-responses' | 'openai-chat' | 'anthropic-messages' | 'google-generate-content' = 'mock') {}

  get state(): GatewayState {
    return this.#state;
  }

  setSystemModeProvider(provider: () => 'ready' | 'paused'): void {
    this.#systemMode = provider;
  }

  setToolsProvider(provider: () => ReadinessSnapshot['tools']): void {
    this.#tools = provider;
  }

  setCapabilityProvider(provider: () => boolean): void {
    this.#capabilityAvailable = provider;
  }

  setStorageProvider(provider: () => ReadinessSnapshot['storage']): void {
    this.#storageProvider = provider;
  }

  setWalProvider(provider: () => ReadinessSnapshot['wal']): void {
    this.#walProvider = provider;
  }

  setStorageWriterAvailable(available: boolean): void {
    this.#storageWriterAvailable = available;
  }

  markReady(): void {
    if (this.#state !== 'starting') throw new Error(`Cannot mark Gateway ready from ${this.#state}.`);
    this.#state = 'ready';
  }

  markStopping(): void {
    if (this.#state === 'stopped' || this.#state === 'failed') return;
    this.#state = 'stopping';
  }

  markStopped(): void {
    this.#state = 'stopped';
  }

  markFailed(): void {
    this.#state = 'failed';
  }

  snapshot(): ReadinessSnapshot {
    const tools = this.#tools();
    const capabilityAvailable = this.#capabilityAvailable();
    let systemMode: ReadinessSnapshot['systemMode'];
    try { systemMode = this.#systemMode(); }
    catch { systemMode = 'unavailable'; }
    try { this.#storage = this.#storageProvider?.() ?? this.#storage; }
    catch { this.#storage = { status: 'unavailable', freeBytes: null }; }
    try { this.#wal = this.#walProvider?.() ?? this.#wal; }
    catch { this.#wal = { ...this.#wal, status: 'unavailable', checkedAt: null, walBytes: null }; }
    return {
      status: this.#state,
      ready: this.#state === 'ready' && capabilityAvailable && systemMode === 'ready' && this.#storage.status === 'available' && this.#storageWriterAvailable && this.#wal.status !== 'unavailable' && this.#wal.status !== 'pressure',
      systemMode,
      modelAdapter: this.modelAdapter,
      tools,
      realExecutionEnabled: tools === 'sandboxed_read' || tools === 'sandboxed_mutation',
      capabilityStatus: capabilityAvailable ? 'available' : 'unavailable',
      storage: this.#storage,
      storageWriter: this.#storageWriterAvailable ? 'available' : 'unavailable',
      wal: this.#wal,
    };
  }
}
