import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { PluginTool } from './tool-registry.js';

const key = z.string().trim().min(1).max(128);
const readSchema = z.strictObject({
  query: z.string().max(128).optional(),
  scope: z.enum(['all', 'bot', 'global']).optional(),
});
const writeSchema = z.strictObject({
  action: z.enum(['add', 'update', 'delete']),
  scope: z.enum(['bot', 'global']).optional(),
  key,
  content: z.string().trim().min(1).max(4096).optional(),
  expectedRevision: z.number().int().nonnegative(),
}).refine(value => value.action === 'delete' ? value.content === undefined : value.content !== undefined);

export function isMemoryTool(name: string): boolean {
  return name === 'memory_read' || name === 'memory_write';
}

export function memoryTools(): PluginTool[] {
  return [
    {
      risk: 'read',
      descriptor: {
        name: 'memory_read',
        description: 'Search private and global memory. Scope defaults to all; private entries take precedence.',
        parameters: z.toJSONSchema(readSchema) as Record<string, unknown>,
      },
      validate: args => readSchema.safeParse(args).success,
      async execute() { return { ok: true }; },
    },
    {
      risk: 'policy',
      descriptor: {
        name: 'memory_write',
        description: 'Add, update or delete memory. Scope defaults to bot. Global changes require approval. Never store secrets. Supply the current revision, or 0 for a new key.',
        parameters: z.toJSONSchema(writeSchema) as Record<string, unknown>,
      },
      validate: args => writeSchema.safeParse(args).success,
      async execute() { return { ok: true }; },
    },
  ];
}

/** Apply memory changes in the same writer transaction as the tool result. */
export function applyMemoryTool(db: DatabaseSync, runId: string, callId: string, now: number): unknown {
  const call = db.prepare(`SELECT t.tool_name,t.arguments,r.bot_id FROM tool_calls t
    JOIN runs r ON r.id=t.run_id AND r.bot_id=t.bot_id JOIN bots b ON b.id=r.bot_id AND b.active_run_id=r.id
    WHERE t.id=? AND r.id=? AND r.status='running' AND t.status='executing'`).get(callId, runId);
  if (!call || !isMemoryTool(String(call.tool_name))) throw new Error('inactive_memory_call');
  const bot = String(call.bot_id);
  const raw: unknown = JSON.parse(String(call.arguments));
  if (call.tool_name === 'memory_read') {
    const args = readSchema.parse(raw);
    const scope = args.scope ?? 'all';
    const entries = new Map<string, unknown>();
    for (const global of [true, false]) {
      if ((global && scope === 'bot') || (!global && scope === 'global')) continue;
      const table = global ? 'global_memory_entries' : 'memory_entries';
      const filter = global ? '' : 'bot_id=? AND ';
      const rows = db.prepare(`SELECT id,memory_key AS key,revision,value_json,provenance,created_at AS createdAt
        FROM ${table} WHERE ${filter}is_current=1 AND status='active'
        ${global && scope === 'all' ? `AND NOT EXISTS (SELECT 1 FROM memory_entries b WHERE b.bot_id=?
          AND b.memory_key=global_memory_entries.memory_key AND b.is_current=1 AND b.status='active')` : ''}
        AND (? IS NULL OR instr(lower(memory_key || ' ' || value_json),lower(?))>0)
        ORDER BY memory_key LIMIT 100`).all(...(global ? scope === 'all' ? [bot] : [] : [bot]), args.query ?? null, args.query ?? null);
      for (const row of rows) entries.set(String(row.key), {
        id: row.id, key: row.key, revision: row.revision, content: JSON.parse(String(row.value_json)),
        scope: global ? 'global' : 'bot', createdAt: row.createdAt, updatedAt: row.createdAt,
        source: JSON.parse(String(row.provenance)),
      });
    }
    return { ok: true, entries: [...entries.values()].slice(0, 100) };
  }
  const args = writeSchema.parse(raw);
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[A-Z0-9]{16})\b|(?:password|passwd|api[_ -]?key|access[_ -]?token)\s*[:=]\s*\S+/i.test(args.key + '\n' + (args.content ?? ''))) {
    return { ok: false, error: 'memory_sensitive_content_rejected' };
  }
  const global = args.scope === 'global';
  if (global && !db.prepare(`SELECT 1 FROM approvals WHERE tool_call_id=? AND run_id=?
    AND status='consumed' AND decision='approved'`).get(callId, runId)) throw new Error('global_memory_approval_required');
  const table = global ? 'global_memory_entries' : 'memory_entries';
  const filter = global ? '' : 'bot_id=? AND ';
  const params = global ? [] : [bot];
  const current = db.prepare(`SELECT id,revision,status,content_trust FROM ${table}
    WHERE ${filter}memory_key=? AND is_current=1`).get(...params, args.key);
  const active = current?.status === 'active';
  if ((active ? Number(current.revision) : 0) !== args.expectedRevision
    || (args.action === 'add' ? active : !active)) return { ok: false, error: 'memory_revision_conflict' };
  if (active && current.content_trust === 'trusted') return { ok: false, error: 'trusted_memory_requires_admin' };
  const revision = Number(current?.revision ?? 0) + 1;
  const status = args.action === 'delete' ? 'deleted' : 'active';
  if (current) db.prepare(`UPDATE ${table} SET is_current=0 WHERE id=?`).run(String(current.id));
  db.prepare(`INSERT INTO ${table}(id,${global ? '' : 'bot_id,'}memory_key,revision,value_json,content_trust,instruction_authority,provenance,status,is_current,created_at)
    VALUES (?,${global ? '' : '?,'}?,?,?,'untrusted','data',?,?,1,?)`).run(
    randomUUID(), ...params, args.key, revision, JSON.stringify(args.content ?? null),
    JSON.stringify([{ botId: bot, runId, toolCallId: callId }]), status, now);
  const payload = JSON.stringify({ key: args.key, revision, toolCallId: callId });
  db.prepare('INSERT INTO events(bot_id,run_id,type,payload,created_at) VALUES (?,?,?,?,?)').run(
    global ? null : bot, global ? null : runId,
    global ? (status === 'deleted' ? 'global_memory.deleted' : 'global_memory.updated')
      : (status === 'deleted' ? 'bot.memory_deleted' : 'bot.memory_updated'), payload, now);
  db.prepare("INSERT INTO audit_log(bot_id,run_id,action,decision,payload,created_at) VALUES (?,?,'memory_write','allow',?,?)")
    .run(bot, runId, payload, now);
  return { ok: true, key: args.key, revision, status };
}
