export type PluginApiMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface PluginApiRequest {
  method: string;
  path: string;
  body?: unknown;
}

export interface PluginApiRoute {
  method: PluginApiMethod;
  path: string;
  handler: (request: PluginApiRequest) => Promise<unknown> | unknown;
}

export class PluginApiError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
    this.name = 'PluginApiError';
  }
}

export type PluginApiDispatchResult =
  | { matched: false }
  | { matched: true; ok: true; result: unknown }
  | { matched: true; ok: false; status: number; code: string };

const methods = new Set<PluginApiMethod>(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);

export class PluginApiRegistry {
  readonly #routes = new Map<string, PluginApiRoute['handler']>();

  register(pluginId: string, routes: readonly PluginApiRoute[]): () => void {
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(pluginId)) throw new Error('plugin_api_id_invalid');
    const prefix = '/api/plugins/' + pluginId + '/';
    const registered: string[] = [];
    try {
      for (const route of routes) {
        if (!methods.has(route.method) || !route.path.startsWith(prefix)
          || route.path.includes('?') || route.path.includes('#') || route.path.includes('..')) {
          throw new Error('plugin_api_route_invalid');
        }
        const key = route.method + ' ' + route.path;
        if (this.#routes.has(key)) throw new Error('plugin_api_route_duplicate');
        this.#routes.set(key, route.handler);
        registered.push(key);
      }
    } catch (error) {
      for (const key of registered) this.#routes.delete(key);
      throw error;
    }
    return () => {
      for (const key of registered) {
        if (this.#routes.get(key) === routes.find((route) => route.method + ' ' + route.path === key)?.handler) {
          this.#routes.delete(key);
        }
      }
    };
  }

  async dispatch(request: PluginApiRequest): Promise<PluginApiDispatchResult> {
    let pathname: string;
    try {
      pathname = new URL(request.path, 'http://plugin.local').pathname;
    } catch {
      return { matched: false };
    }
    const handler = this.#routes.get(request.method + ' ' + pathname);
    if (!handler) return { matched: false };
    try {
      return { matched: true, ok: true, result: await handler(request) };
    } catch (error) {
      if (error instanceof PluginApiError) {
        return { matched: true, ok: false, status: error.status, code: error.code };
      }
      return { matched: true, ok: false, status: 500, code: 'internal_error' };
    }
  }
}
