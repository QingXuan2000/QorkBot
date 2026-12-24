import type { ConnectionSettings } from '../types';

const STORAGE_KEY = 'qorkbot.web.connection';

export function currentOrigin(): string {
  return window.location.origin;
}

export function validateConnection(input: ConnectionSettings): ConnectionSettings {
  const apiKey = input.apiKey.trim();
  if (!apiKey) throw new Error('请输入 Client API Key。');
  let parsed: URL;
  try {
    parsed = new URL(input.baseUrl.trim());
  } catch {
    throw new Error('请输入有效的 Gateway 地址，例如 http://127.0.0.1:4317。');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Gateway 地址必须使用 http 或 https。');
  }
  if (parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new Error('Gateway 地址只填写协议、主机和端口，不要包含路径或参数。');
  }
  return { baseUrl: parsed.origin, apiKey };
}

export function loadSessionConnection(): ConnectionSettings | undefined {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return undefined;
    const candidate = JSON.parse(raw) as Partial<ConnectionSettings>;
    if (typeof candidate.baseUrl !== 'string' || typeof candidate.apiKey !== 'string') return undefined;
    return validateConnection({ baseUrl: candidate.baseUrl, apiKey: candidate.apiKey });
  } catch {
    return undefined;
  }
}

export function loadEnvironmentConnection(): ConnectionSettings | undefined {
  const apiKey = import.meta.env.VITE_QORKBOT_API_KEY?.trim();
  if (!apiKey) return undefined;
  return validateConnection({
    baseUrl: import.meta.env.VITE_QORKBOT_GATEWAY_URL?.trim() || currentOrigin(),
    apiKey,
  });
}

export function loadInitialConnection(): ConnectionSettings | undefined {
  return loadSessionConnection() ?? loadEnvironmentConnection();
}

export function saveSessionConnection(connection: ConnectionSettings): void {
  sessionStorage.setItem(STORAGE_KEY, JSON.stringify(validateConnection(connection)));
}

export function clearSessionConnection(): void {
  sessionStorage.removeItem(STORAGE_KEY);
}
