import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { PluginTool } from './tool-registry.js';
import { decideToolPermission } from '../execution/tool-permission-engine.js';
import { nextCronTime, parseCron } from '../runtime/cron-schedule.js';

const schema = z.strictObject({
  name: z.string().trim().min(1).max(120),
  prompt: z.string().trim().min(1).max(20_000).describe('A self-contained recurring task prompt in English.'),
  cron: z.string().trim().min(1).max(120).describe('Five-field Cron expression: minute hour day-of-month month day-of-week.'),
  timezone: z.string().trim().min(1).max(100).optional().describe('IANA time zone, defaults to UTC.'),
});

export function scheduleTool(): PluginTool {
  return {
    risk: 'approval',
    descriptor: {
      name: 'schedule',
      description: 'Create a recurring task for this Bot using a five-field Cron expression and IANA time zone. Use only when the user requests or authorizes recurring work.',
      parameters: z.toJSONSchema(schema) as Record<string, unknown>,
    },
    validate: args => {
      const parsed = schema.safeParse(args);
      if (!parsed.success) return false;
      try { parseCron(parsed.data.cron, parsed.data.timezone); return true; } catch { return false; }
    },
    async execute() { return { ok: true }; },
  };
}

/** Create the job and adopt the tool result in the same Writer transaction. */
export function applyScheduleTool(db: DatabaseSync, runId: string, callId: string, now: number): unknown {
  const call = db.prepare(`SELECT t.arguments,r.bot_id FROM tool_calls t
    JOIN runs r ON r.id=t.run_id AND r.bot_id=t.bot_id
    JOIN bots b ON b.id=r.bot_id AND b.active_run_id=r.id
    WHERE t.id=? AND r.id=? AND t.tool_name='schedule' AND t.status='executing'
      AND r.status='running' AND b.lifecycle_status='enabled'`).get(callId, runId);
  if (!call) throw new Error('inactive_schedule_call');
  const profile = db.prepare(`SELECT p.profile FROM runs r JOIN bots b ON b.id=r.bot_id
    JOIN permission_profiles p ON p.id=b.current_permission_profile_id AND p.bot_id=b.id
    WHERE r.id=? AND r.trigger_type='interactive'`).get(runId);
  const permitted = typeof profile?.profile === 'string'
    && decideToolPermission({ name: 'schedule', args: {}, profile: JSON.parse(profile.profile) as Record<string, unknown>, interactive: true }).decision;
  const approved = db.prepare(`SELECT 1 FROM approvals WHERE tool_call_id=? AND run_id=?
    AND status='consumed' AND decision='approved'`).get(callId, runId);
  if (!profile || permitted === 'deny' || permitted !== 'allow' && !approved) {
    return { ok: false, error: 'schedule_approval_required' };
  }
  const args = schema.parse(JSON.parse(String(call.arguments)));
  const botId = String(call.bot_id);
  const count = Number(db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE bot_id=? AND job_type='interval' AND status IN ('enabled','paused')").get(botId)?.n);
  if (count >= 32) return { ok: false, error: 'schedule_limit_reached' };
  const id = randomUUID();
  const cron = parseCron(args.cron, args.timezone);
  const nextRunAt = nextCronTime(cron.expression, cron.timezone, now);
  db.prepare(`INSERT INTO jobs(id,bot_id,name,job_type,status,revision,interval_ms,next_run_at,
    missed_trigger_policy,overlap_policy,max_pending_runs,trigger_policy,created_at,updated_at,cron_expression,cron_timezone)
    VALUES (?,?,?,'interval','enabled',1,?,?,'coalesce','coalesce',1,?,?,?,?,?)`)
    .run(id, botId, args.name, 60_000, nextRunAt, JSON.stringify({ content: args.prompt }), now, now, cron.expression, cron.timezone);
  const payload = JSON.stringify({ jobId: id, toolCallId: callId, cron: cron.expression, timezone: cron.timezone });
  db.prepare("INSERT INTO events(bot_id,run_id,type,payload,created_at) VALUES (?,?,'job.created',?,?)").run(botId, runId, payload, now);
  db.prepare("INSERT INTO audit_log(bot_id,run_id,action,decision,payload,created_at) VALUES (?,?,'job.create','allow',?,?)").run(botId, runId, payload, now);
  return { ok: true, jobId: id, name: args.name, cron: cron.expression, timezone: cron.timezone, nextRunAt };
}
