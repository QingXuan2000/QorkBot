import { z } from 'zod';
import type { StorageWriteCommandProcessor } from '../store/storage-write-processor.js';

const localAdministratorPrincipalId = 'local-admin';
const localAdministratorSchema = z.strictObject({ now: z.number().int().nonnegative() });
const apiKeyIssueSchema = z.strictObject({
  principalId: z.string().uuid(), apiKeyId: z.string().uuid(), name: z.string().min(1).max(160),
  roles: z.array(z.enum(['client', 'approver'])).min(1).max(2), botIds: z.array(z.string().min(1)).max(500),
  allBots: z.boolean().optional(),
  keyHash: z.string().regex(/^[a-f0-9]{64}$/), expiresAt: z.number().int().positive().nullable(), now: z.number().int().nonnegative(),
});
const revokeKeySchema = z.strictObject({ apiKeyId: z.string().min(1), now: z.number().int().nonnegative() });
const secretPutSchema = z.strictObject({ name: z.string().min(1).max(128), externalRef: z.string().regex(/^env:[A-Z][A-Z0-9_]{0,127}$/), id: z.string().uuid(), now: z.number().int().nonnegative() });
const secretRevokeSchema = z.strictObject({ name: z.string().min(1).max(128), now: z.number().int().nonnegative() });
const auditSchema = z.strictObject({ action: z.string().min(1).max(128), decision: z.string().min(1).max(64), payload: z.record(z.string(), z.unknown()), botId: z.string().min(1).optional(), now: z.number().int().nonnegative() });

export function registerAdminStorageCommands(processor: StorageWriteCommandProcessor): void {
  const remove = z.strictObject({
    kind: z.enum(['logical-models','channels','channel-models','api-keys','secrets']),
    id: z.string().min(1), now: z.number().int().nonnegative(),
    expectedRevision: z.number().int().positive().optional(),
  });
  processor.register('admin.resource.remove', value => remove.parse(value), (db, {kind,id,now,expectedRevision}) => {
    const missing = {error:'not_found'};
    let deletedLogicalModelIds: string[] = [];
    if (kind === 'api-keys') {
      const result=db.prepare("UPDATE api_keys SET status='revoked',revoked_at=COALESCE(revoked_at,?),deleted_at=? WHERE id=? AND deleted_at IS NULL")
        .run(now,now,id);
      if (!result.changes) return missing;
    } else if (kind === 'secrets') {
      if (db.prepare(`SELECT 1 FROM channels c JOIN channel_revisions cr ON cr.channel_id=c.id AND cr.revision=c.current_revision
        WHERE cr.credential_ref=? AND c.deleted_at IS NULL AND c.enabled=1`).get(id)) return {error:'credential_in_use'};
      const result=db.prepare("UPDATE secret_refs SET status='revoked',updated_at=?,deleted_at=? WHERE name=? AND deleted_at IS NULL")
        .run(now,now,id);
      if (!result.changes) return missing;
    } else {
      const table = kind==='channels'?'channels':kind==='logical-models'?'logical_models':'channel_models';
      const row=db.prepare('SELECT * FROM '+table+' WHERE id=? AND deleted_at IS NULL').get(id);
      if(!row) return missing;
      if(kind==='channels' && expectedRevision!==row.current_revision) return {error:'conflict'};
      if(kind==='logical-models'){
        if(id==='default'||db.prepare("SELECT 1 FROM bots WHERE lifecycle_status<>'deleted' AND model=?").get(id))
          return {error:'model_in_use'};
      } else {
        const column=kind==='channels'?'cm.channel_id':'cm.id';
        const used=db.prepare(`SELECT 1 FROM channel_models cm
          JOIN channels c ON c.id=cm.channel_id AND c.current_revision=cm.channel_revision
          JOIN logical_models lm ON lm.id=cm.logical_model_id
          LEFT JOIN routing_policies p ON p.logical_model_id=lm.id
          WHERE ${column}=? AND cm.deleted_at IS NULL AND lm.deleted_at IS NULL AND (
            (p.strategy='fixed' AND json_extract(p.policy,'$.fixedChannelId')=cm.channel_id)
            OR (cm.enabled=1 AND c.enabled=1 AND (lm.id='default'
              OR EXISTS (SELECT 1 FROM bots b WHERE b.model=lm.id AND b.lifecycle_status<>'deleted'))))
          LIMIT 1`).get(id);
        if(used) return {error:'route_in_use'};
        if(kind==='channels'){
          const linkedModels=db.prepare(`SELECT DISTINCT cm.logical_model_id AS id FROM channel_models cm
            JOIN logical_models lm ON lm.id=cm.logical_model_id AND lm.deleted_at IS NULL
            WHERE cm.channel_id=? AND cm.deleted_at IS NULL ORDER BY cm.logical_model_id`).all(id) as Array<{id:string}>;
          for(const {id:logicalModelId} of linkedModels){
            const otherChannel=db.prepare(`SELECT 1 FROM channel_models cm
              JOIN channels c ON c.id=cm.channel_id AND c.current_revision=cm.channel_revision
              WHERE cm.logical_model_id=? AND cm.channel_id<>? AND cm.deleted_at IS NULL AND c.deleted_at IS NULL LIMIT 1`).get(logicalModelId,id);
            if(otherChannel) continue;
            if(logicalModelId==='default'||db.prepare("SELECT 1 FROM bots WHERE lifecycle_status<>'deleted' AND model=?").get(logicalModelId))
              return {error:'model_in_use'};
            deletedLogicalModelIds.push(logicalModelId);
          }
        }
      }
      db.prepare('UPDATE '+table+' SET enabled=0,deleted_at=?,updated_at=? WHERE id=?').run(now,now,id);
      if(kind==='channels'){
        db.prepare('UPDATE channel_models SET enabled=0,deleted_at=?,updated_at=? WHERE channel_id=? AND deleted_at IS NULL').run(now,now,id);
        for(const logicalModelId of deletedLogicalModelIds){
          db.prepare('UPDATE logical_models SET enabled=0,deleted_at=?,updated_at=? WHERE id=? AND deleted_at IS NULL').run(now,now,logicalModelId);
          db.prepare('UPDATE channel_models SET enabled=0,deleted_at=?,updated_at=? WHERE logical_model_id=? AND deleted_at IS NULL').run(now,now,logicalModelId);
        }
      }
    }
    appendAudit(db,{action:'admin.resource.remove',decision:'allow',payload:{kind,id,...(kind==='channels'?{deletedLogicalModelIds}:{})},now});
    return {id,kind,deleted:true,...(kind==='channels'?{deletedLogicalModelIds}:{})};
  });
  processor.register('admin.local_administrator.ensure', (value) => localAdministratorSchema.parse(value), (db, input) => {
    db.prepare("INSERT INTO principals(id,type,name,scope,status,created_at) VALUES (?,'user','Local Administrator','{\"roles\":[\"admin\"],\"botIds\":[]}','active',?) ON CONFLICT(id) DO NOTHING")
      .run(localAdministratorPrincipalId, input.now);
    const principal = db.prepare('SELECT type,name,scope,status FROM principals WHERE id=?').get(localAdministratorPrincipalId) as Record<string, unknown> | undefined;
    if (!principal || principal.type !== 'user' || principal.name !== 'Local Administrator'
      || principal.scope !== '{"roles":["admin"],"botIds":[]}' || principal.status !== 'active') throw new Error('Reserved local administrator Principal is inconsistent.');
    return { ensured: true };
  });
  processor.register('admin.api_key.issue', (value) => apiKeyIssueSchema.parse(value), (db, input) => {
    if (input.allBots && input.botIds.length) throw new Error('invalid_scope');
    if (new Set(input.roles).size !== input.roles.length || new Set(input.botIds).size !== input.botIds.length) throw new Error('invalid_scope');
    if (input.botIds.length) {
      const placeholders = input.botIds.map(() => '?').join(',');
      const existing = db.prepare(`SELECT COUNT(*) AS n FROM bots WHERE id IN (${placeholders}) AND lifecycle_status <> 'deleted'`).get(...input.botIds)?.n;
      if (Number(existing) !== input.botIds.length) return { error: 'bot_scope_not_found' };
    }
    db.prepare("INSERT INTO principals(id,type,name,scope,status,created_at) VALUES (?,'user',?,?,'active',?)")
      .run(input.principalId, input.name, JSON.stringify({ roles: input.roles, botIds: input.botIds, ...(input.allBots ? { allBots: true } : {}) }), input.now);
    db.prepare("INSERT INTO api_keys(id,principal_id,key_hash,status,expires_at) VALUES (?,?,?,'active',?)")
      .run(input.apiKeyId, input.principalId, input.keyHash, input.expiresAt);
    appendAudit(db, { action: 'api_key.issue', decision: 'allow', payload: { apiKeyId: input.apiKeyId, principalId: input.principalId, roles: input.roles, botIds: input.botIds, allBots: input.allBots ?? false, expiresAt: input.expiresAt }, now: input.now });
    return { apiKeyId: input.apiKeyId, principalId: input.principalId };
  });
  processor.register('admin.api_key.revoke', (value) => revokeKeySchema.parse(value), (db, input) => {
    const changed = db.prepare("UPDATE api_keys SET status='revoked',revoked_at=? WHERE id=? AND status='active'").run(input.now, input.apiKeyId);
    if (changed.changes !== 1) return { error: 'not_found' };
    appendAudit(db, { action: 'api_key.revoke', decision: 'allow', payload: { apiKeyId: input.apiKeyId }, now: input.now });
    return { apiKeyId: input.apiKeyId, status: 'revoked' };
  });
  processor.register('admin.secret.put', (value) => secretPutSchema.parse(value), (db, input) => {
    db.prepare("INSERT INTO secret_refs(id,name,provider,external_ref,status,created_at,updated_at) VALUES (?,?,'env',?,'active',?,?) ON CONFLICT(name) DO UPDATE SET provider='env',external_ref=excluded.external_ref,status='active',deleted_at=NULL,updated_at=excluded.updated_at")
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
