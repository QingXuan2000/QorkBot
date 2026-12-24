import { z } from 'zod';
import type { StorageWriteCommandProcessor } from '../store/storage-write-processor.js';
import { configuredMonthlyModelLimit } from '../ops/budget-reconciliation.js';

const extraction = z.strictObject({ runId: z.string().min(1), botId: z.string().min(1), text: z.string().max(8000) });
const summary = z.strictObject({ botId: z.string().min(1), revision: z.number().int().nonnegative(),
  summary: z.string().max(12000), document: z.string().max(64000), runIds: z.array(z.string()).min(1).max(64) });

export function registerLocalMemoryCommands(processor: StorageWriteCommandProcessor): void {
  processor.register('memory.local.reserve', value => z.strictObject({
    id: z.string(), botId: z.string(), amount: z.number().int().nonnegative().safe(),
  }).parse(value), (db, input) => {
    const now = Date.now();
    const limit = configuredMonthlyModelLimit() ?? Number.MAX_SAFE_INTEGER;
    const period = new Date(now).toISOString().slice(0, 7);
    if (input.amount > limit) throw new Error('memory_budget_exceeded');
    if (input.amount) {
      const result = db.prepare(`INSERT INTO model_budget_periods(period,reserved_micros) VALUES (?,?)
        ON CONFLICT(period) DO UPDATE SET reserved_micros=reserved_micros+excluded.reserved_micros
        WHERE reserved_micros<=?`).run(period, input.amount, limit - input.amount);
      if (!result.changes) throw new Error('memory_budget_exceeded');
    }
    db.prepare("INSERT INTO local_memory_calls(id,bot_id,reserved_micros,status,created_at) VALUES (?,?,?,'unknown',?)")
      .run(input.id, input.botId, input.amount, now);
    return { reserved: true };
  });
  processor.register('memory.local.finish', value => z.strictObject({
    id: z.string(), usage: z.record(z.string(), z.unknown()).nullable(),
  }).parse(value), (db, input) => {
    db.prepare("UPDATE local_memory_calls SET status='completed',usage_json=? WHERE id=?")
      .run(JSON.stringify(input.usage), input.id);
    return { saved: true };
  });
  processor.register('memory.local.extract', value => extraction.parse(value), (db, input) => {
    const run = db.prepare("SELECT 1 FROM runs WHERE id=? AND bot_id=? AND status='completed' AND trigger_type='interactive'").get(input.runId, input.botId);
    if (!run) return { saved: false };
    db.prepare("INSERT INTO local_memory_extractions(run_id,bot_id,state,extraction) VALUES (?,?,'extracted',?) ON CONFLICT(run_id) DO UPDATE SET state='extracted',extraction=excluded.extraction WHERE state='pending'")
      .run(input.runId, input.botId, input.text);
    return { saved: true };
  });
  processor.register('memory.local.retry', value => z.strictObject({ runId: z.string(), botId: z.string() }).parse(value), (db, input) => {
    db.prepare(`INSERT INTO local_memory_extractions(run_id,bot_id,state,attempts,retry_at)
      VALUES (?,?,'pending',1,?) ON CONFLICT(run_id) DO UPDATE SET attempts=attempts+1,
      retry_at=excluded.retry_at WHERE state='pending'`).run(input.runId, input.botId, Date.now() + 300_000);
    return { saved: true };
  });
  processor.register('memory.local.consolidate', value => summary.parse(value), (db, input) => {
    const current = db.prepare('SELECT revision FROM local_memory_summaries WHERE bot_id=?').get(input.botId);
    if (Number(current?.revision ?? 0) !== input.revision) return { saved: false };
    db.prepare(`INSERT INTO local_memory_summaries(bot_id,revision,summary,document,updated_at) VALUES (?,?,?,?,?)
      ON CONFLICT(bot_id) DO UPDATE SET revision=excluded.revision,summary=excluded.summary,document=excluded.document,updated_at=excluded.updated_at`)
      .run(input.botId, input.revision + 1, input.summary, input.document, Date.now());
    const mark = db.prepare("UPDATE local_memory_extractions SET state='consolidated' WHERE bot_id=? AND run_id=? AND state='extracted'");
    for (const runId of input.runIds) mark.run(input.botId, runId);
    db.prepare("INSERT INTO events(bot_id,run_id,type,payload,created_at) VALUES (?,NULL,'bot.memory_updated',?,?)")
      .run(input.botId, JSON.stringify({ source: 'local', revision: input.revision + 1 }), Date.now());
    return { saved: true };
  });
}
