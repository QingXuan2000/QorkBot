import type { GatewayStore } from '../store/sqlite-store.js';
import type { BotRuntime } from '../runtime/bot-runtime.js';
import { HttpError, type Principal } from './client-authorization.js';

type Row = Record<string, unknown>;
const columns = `b.id,b.name,b.lifecycle_status AS lifecycleStatus,b.model,b.config_revision AS configRevision,
  b.context_version AS contextVersion,b.history_revision AS historyRevision,
  b.avatar_type AS avatarType,b.avatar_color AS avatarColor,
  (SELECT m.content FROM messages m JOIN runs r ON r.id=m.run_id
   WHERE m.bot_id=b.id AND m.role='assistant' AND m.visibility='public'
     AND m.content IS NOT NULL AND TRIM(m.content)<>''
   ORDER BY r.context_version DESC,r.admission_sequence DESC,m.message_ordinal DESC LIMIT 1) AS lastAssistantMessageRaw`;

function preview(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  let text = value;
  try {
    const parsed = JSON.parse(value) as { kind?: unknown; parts?: Array<{ type?: unknown; text?: unknown }> };
    if (parsed?.kind === 'qorkbot.content' && Array.isArray(parsed.parts)) {
      text = parsed.parts.flatMap(part => part && part.type === 'text' && typeof part.text === 'string' ? [part.text] : []).join('\n\n');
    }
  } catch { /* Plain text. */ }
  const normalized = text.replace(/\s+/g, ' ').trim();
  return normalized ? normalized.length > 240 ? normalized.slice(0, 239) + '…' : normalized : null;
}

export class ClientBotQueries {
  constructor(private readonly store: GatewayStore, private readonly runtime: BotRuntime) {}
  private payload(row: Row, availability = this.runtime.getAvailability(String(row.id))) {
    const { lastAssistantMessageRaw, avatarType, avatarColor, ...bot } = row;
    return { ...bot, ...(typeof avatarType === 'string' ? { avatarType } : {}),
      ...(typeof avatarColor === 'string' ? { avatarColor } : {}),
      lastAssistantMessage: preview(lastAssistantMessageRaw), availability };
  }
  list(principal: Principal) {
    const ids = [...new Set(principal.botIds)].slice(0, 500);
    if (!principal.allBots && !ids.length) return [];
    const rows = this.store.read(db => db.prepare(`SELECT ${columns} FROM bots b
      WHERE ${principal.allBots ? '1=1' : `b.id IN (${ids.map(() => '?').join(',')})`}
      AND b.lifecycle_status<>'deleted' ORDER BY b.name,b.id`).all(...(principal.allBots ? [] : ids))) as Row[];
    const availability = this.runtime.getAvailabilities(rows.map(row => String(row.id)));
    return rows.map(row => this.payload(row, availability.get(String(row.id)) ?? 'unavailable'));
  }
  get(botId: string) {
    const row = this.store.read(db => db.prepare(`SELECT ${columns} FROM bots b WHERE b.id=? AND b.lifecycle_status<>'deleted'`).get(botId)) as Row | undefined;
    if (!row) throw new HttpError(404, 'not_found');
    return this.payload(row);
  }
  contextUsage(botId: string) {
    const snapshot = this.store.read(db => db.prepare(`SELECT u.input_tokens AS inputTokens,cm.capabilities,i.created_at AS measuredAt
      FROM bots b JOIN runs r ON r.bot_id=b.id AND r.context_version=b.context_version
      JOIN model_invocations i ON i.run_id=r.id JOIN usage u ON u.invocation_id=i.id
      LEFT JOIN model_attempts a ON a.invocation_id=i.id AND a.attempt_number=(SELECT MAX(a2.attempt_number) FROM model_attempts a2 WHERE a2.invocation_id=i.id)
      LEFT JOIN channel_models cm ON cm.id=a.channel_model_id
      WHERE b.id=? AND b.lifecycle_status<>'deleted' AND u.input_tokens IS NOT NULL
      ORDER BY i.created_at DESC,i.id DESC LIMIT 1`).get(botId)) as Row | undefined;
    let window: number | null = null;
    if (typeof snapshot?.capabilities === 'string') {
      try {
        const caps = JSON.parse(snapshot.capabilities) as { contextWindow?: unknown };
        if (Number.isSafeInteger(caps.contextWindow) && Number(caps.contextWindow) > 0) window = Number(caps.contextWindow);
      } catch { /* Unknown capacity. */ }
    }
    return { inputTokens: snapshot ? Number(snapshot.inputTokens) : null, contextWindow: window, measuredAt: snapshot ? Number(snapshot.measuredAt) : null };
  }
}
