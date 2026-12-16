import { z } from 'zod';
import type { StorageWriteCommandProcessor } from '../store/storage-write-processor.js';

const localAdministratorPrincipalId = 'local-admin';
const localAdministratorSchema = z.strictObject({ now: z.number().int().nonnegative() });
const apiKeyIssueSchema = z.strictObject({
  principalId: z.string().uuid(), apiKeyId: z.string().uuid(), name: z.string().min(1).max(160),
  roles: z.array(z.enum(['client', 'approver'])).min(1).max(2), botIds: z.array(z.string().min(1)).max(500),
  keyHash: z.string().regex(/^[a-f0-9]{64}$/), expiresAt: z.number().int().positive().nullable(), now: z.number().int().nonnegative(),
});
const revokeKeySchema = z.strictObject({ apiKeyId: z.string().min(1), now: z.number().int().nonnegative() });
const secretPutSchema = z.strictObject({ name: z.string().min(1).max(128), externalRef: z.string().regex(/^env:[A-Z][A-Z0-9_]{0,127}$/), id: z.string().uuid(), now: z.number().int().nonnegative() });
const secretRevokeSchema = z.strictObject({ name: z.string().min(1).max(128), now: z.number().int().nonnegative() });
const auditSchema = z.strictObject({ action: z.string().min(1).max(128), decision: z.string().min(1).max(64), payload: z.record(z.string(), z.unknown()), botId: z.string().min(1).optional(), now: z.number().int().nonnegative() });

export function registerAdminStorageCommands(processor: StorageWriteCommandProcessor): void {
  processor.register('admin.local_administrator.ensure', (value) => localAdministratorSchema.parse(value), (db, input) => {
    db.prepare("INSERT INTO principals(id,type,name,scope,status,created_at) VALUES (?,'user','Local Administrator','{\"roles\":[\"admin\"],\"botIds\":[]}','active',?) ON CONFLICT(id) DO NOTHING")
      .run(localAdministratorPrincipalId, input.now);
    const principal = db.prepare('SELECT type,name,scope,status FROM principals WHERE id=?').get(localAdministratorPrincipalId) as Record<string, unknown> | undefined;
    if (!principal || principal.type !== 'user' || principal.name !== 'Local Administrator'
      || principal.scope !== '{"roles":["admin"],"botIds":[]}' || principal.status !== 'active') throw new Error('Reserved local administrator Principal is inconsistent.');
    return { ensured: true };
  });
  processor.register('admin.api_key.issue', (value) => apiKeyIssueSchema.parse(value), (db, input) => {
    if (new Set(input.roles).size !== input.roles.length || new Set(input.botIds).size !== input.botIds.length) throw new Error('invalid_scope');
    if (input.botIds.length) {
      const placeholders = input.botIds.map(() => '?').join(',');
      const existing = db.prepare(`SELECT COUNT(*) AS n FROM bots WHERE id IN (${placeholders}) AND lifecycle_status <> 'deleted'`).get(...input.botIds)?.n;
      if (Number(existing) !== input.botIds.length) return { error: 'bot_scope_not_found' };
    }
    db.prepare("INSERT INTO principals(id,type,name,scope,status,created_at) VALUES (?,'user',?,?,'active',?)")
      .run(input.principalId, input.name, JSON.stringify({ roles: input.roles, botIds: input.botIds }), input.now);
    db.prepare("INSERT INTO api_keys(id,principal_id,key_hash,status,expires_at) VALUES (?,?,?,'active',?)")
      .run(input.apiKeyId, input.principalId, input.keyHash, input.expiresAt);
    appendAudit(db, { action: 'api_key.issue', decision: 'allow', payload: { apiKeyId: input.apiKeyId, principalId: input.principalId, roles: input.roles, botIds: input.botIds, expiresAt: input.expiresAt }, now: input.now });
    return { apiKeyId: input.apiKeyId, principalId: input.principalId };
  });
  processor.register('admin.api_key.revoke', (value) => revokeKeySchema.parse(value), (db, input) => {
    const changed = db.prepare("UPDATE api_keys SET status='revoked',revoked_at=? WHERE id=? AND status='active'").run(input.now, input.apiKeyId);
    if (changed.changes !== 1) return { error: 'not_found' };
    appendAudit(db, { action: 'api_key.revoke', decision: 'allow', payload: { apiKeyId: input.apiKeyId }, now: input.now });
    return { apiKeyId: input.apiKeyId, status: 'revoked' };
  });
  processor.register('admin.secret.put', (value) => secretPutSchema.parse(value), (db, input) => {
    db.prepare("INSERT INTO secret_refs(id,name,provider,external_ref,status,created_at,updated_at) VALUES (?,?,'env',?,'active',?,?) ON CONFLICT(name) DO UPDATE SET provider='env',external_ref=excluded.external_ref,status='active',updated_at=excluded.updated_at")
      .run(input.id, input.name, input.externalRef, input.now, input.now);
    appendAudit(db, { action: 'secret_ref.update', decision: 'allow', payload: { name: input.name, provider: 'env' }, now: input.now });
    return db.prepare('SELECT id,name,provider,external_ref AS externalRef,status,created_at AS createdAt,updated_at AS updatedAt FROM secret_refs WHERE name=?').get(input.name);
  });
  processor.register('admin.secret.revoke', (value) => secretRevokeSchema.parse(value), (db, input) => {
    const changed = db.prepare("UPDATE secret_refs SET status='revoked',updated_at=? WHERE name=? AND status='active'").run(input.now, input.name);
    if (changed.changes !== 1) return { error: 'not_found' };
    appendAudit(db, { action: 'secret_ref.revoke', decision: 'allow', payload: { name: input.name }, now: input.now });
    return { name: input.name, status: 'revoked' };
  });
  processor.register('admin.audit.append', (value) => auditSchema.parse(value), (db, input) => {
    appendAudit(db, input);
    return { appended: true };
  });
}

function appendAudit(db: import('node:sqlite').DatabaseSync, input: { action: string; decision: string; payload: Record<string, unknown>; botId?: string; now: number }): void {
  db.prepare('INSERT INTO audit_log(principal_id,bot_id,action,decision,payload,created_at) VALUES (?,?,?,?,?,?)')
    .run(localAdministratorPrincipalId, input.botId ?? null, input.action, input.decision, JSON.stringify(input.payload), input.now);
}
