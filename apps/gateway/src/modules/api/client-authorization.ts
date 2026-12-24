import type { ClientRequest } from './client-transport.js';
import { createHash } from 'node:crypto';
import { isPrincipalScope } from '@qorkbot/gateway-contracts';
import type { GatewayStore } from '../store/sqlite-store.js';
type Row = Record<string, unknown>;
export interface Principal { id: string; roles: string[]; botIds: string[]; allBots: boolean }
export class HttpError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

export class ClientAuthorization {
  constructor(private readonly store: GatewayStore) {}
  authenticate(request: ClientRequest): Principal {
    const value = request.headers.authorization;
    const match = typeof value === 'string' ? /^Bearer ([A-Za-z0-9._~-]{32,512})$/.exec(value) : null;
    if (!match) throw new HttpError(401, 'unauthorized');
    const keyHash = createHash('sha256').update(match[1]!).digest('hex');
    const row = this.store.read((db) => db.prepare(`
      SELECT p.id,p.type,p.scope,p.status AS principalStatus,k.status AS keyStatus,k.expires_at AS expiresAt
      FROM api_keys k JOIN principals p ON p.id=k.principal_id WHERE k.key_hash=?
    `).get(keyHash)) as Row | undefined;
    if (!row || row.principalStatus !== 'active' || row.keyStatus !== 'active'
      || (row.expiresAt !== null && Number(row.expiresAt) <= Date.now())) throw new HttpError(401, 'unauthorized');
    if (row.type !== 'user' && row.type !== 'service') throw new HttpError(403, 'forbidden');
    let scope: unknown;
    try { scope = JSON.parse(String(row.scope)); } catch { throw new HttpError(403, 'forbidden'); }
    if (!isPrincipalScope(scope)) throw new HttpError(403, 'forbidden');
    return { id: String(row.id), roles: scope.roles, botIds: scope.botIds, allBots: scope.allBots === true };
  }

  requireRole(principal: Principal, role: string): void {
    if (!principal.roles.includes(role)) throw new HttpError(403, 'forbidden');
  }

  hasBot(principal: Principal, botId: string): boolean { return principal.allBots || principal.botIds.includes(botId); }

  decodeId(value: string): string {
    try { return decodeURIComponent(value); }
    catch { throw new HttpError(400, 'invalid_path'); }
  }

  uniqueBotIds(values: string[]): string[] { return [...new Set(values)].slice(0, 500); }

}
