import { z } from 'zod';
import type { StorageWriteCommandProcessor } from '../store/storage-write-processor.js';

const restoreInstallPrepareSchema = z.strictObject({
  expectedEpoch: z.string().min(1).max(256),
  newEpoch: z.string().min(1).max(256),
  workspaceTargets: z.array(z.strictObject({
    botId: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/),
    path: z.string().min(1).max(4096),
  })).max(10_000),
});

/** Registers the sole write command used to prepare an offline Restore staging database. */
export function registerOfflineRestoreStorageCommands(processor: StorageWriteCommandProcessor): void {
  processor.register('ops.restore.install_prepare', (value) => restoreInstallPrepareSchema.parse(value), (db, input) => {
    const epoch = db.prepare("SELECT value FROM system_state WHERE state_key='data_epoch'").get() as { value?: string } | undefined;
    if (!epoch || JSON.parse(epoch.value ?? 'null') !== input.expectedEpoch) throw new Error('restore_data_epoch_mismatch');
    const now = Date.now();
    const workspaceUpdate = db.prepare("UPDATE bots SET workspace_path=?,updated_at=? WHERE id=? AND lifecycle_status<>'deleted'");
    const ids = new Set<string>();
    const paths = new Set<string>();
    for (const workspace of input.workspaceTargets) {
      if (ids.has(workspace.botId) || paths.has(workspace.path)) throw new Error('restore_workspace_mapping_duplicate');
      ids.add(workspace.botId);
      paths.add(workspace.path);
      const collision = db.prepare('SELECT id FROM bots WHERE workspace_path=? AND id<>?').get(workspace.path, workspace.botId) as { id?: string } | undefined;
      if (collision) throw new Error(`Restore Workspace target for ${workspace.botId} conflicts with Bot ${collision.id}.`);
      const changed = workspaceUpdate.run(workspace.path, now, workspace.botId);
      if (Number(changed.changes) !== 1) throw new Error(`Restore Workspace mapping has no active Bot record: ${workspace.botId}`);
    }

    const queued = db.prepare("SELECT id,bot_id AS botId FROM runs WHERE status='queued' ORDER BY created_at,id")
      .all() as Array<{ id: string; botId: string }>;
    const owned = db.prepare("SELECT id,bot_id AS botId,status FROM runs WHERE status IN ('running','awaiting_approval','cancelling','recovering') ORDER BY created_at,id")
      .all() as Array<{ id: string; botId: string; status: string }>;
    for (const run of queued) {
      db.prepare("UPDATE runs SET status='aborted',updated_at=? WHERE id=? AND status='queued'").run(now, run.id);
      db.prepare("INSERT INTO events(bot_id,run_id,type,payload,created_at) VALUES (?,?, 'run.aborted',?,?)")
        .run(run.botId, run.id, JSON.stringify({ runId: run.id, reason: 'restore_quarantine' }), now);
    }
    db.prepare("UPDATE runs SET status='manual_review',updated_at=? WHERE status IN ('running','awaiting_approval','cancelling','recovering')").run(now);
    db.prepare("UPDATE bots SET active_run_id=NULL,updated_at=? WHERE active_run_id IN (SELECT id FROM runs WHERE status='manual_review')").run(now);
    db.prepare("DELETE FROM run_storage_reservations WHERE run_id IN (SELECT id FROM runs WHERE status='manual_review')").run();
    db.prepare("DELETE FROM workspace_storage_reservations WHERE run_id IN (SELECT id FROM runs WHERE status='manual_review')").run();
    for (const run of owned) {
      db.prepare("INSERT INTO events(bot_id,run_id,type,payload,created_at) VALUES (?,?, 'run.restore_quarantined',?,?)")
        .run(run.botId, run.id, JSON.stringify({ runId: run.id, previousStatus: run.status, currentStatus: 'manual_review' }), now);
    }
    db.prepare("UPDATE system_state SET value=?,updated_at=? WHERE state_key='data_epoch'").run(JSON.stringify(input.newEpoch), now);
    const modeRow = db.prepare("SELECT value FROM system_state WHERE state_key='system_mode'").get() as { value?: string } | undefined;
    let previousMode = 'unknown';
    try { previousMode = String(JSON.parse(String(modeRow?.value)).mode); } catch { /* Replaced by fail-closed paused mode below. */ }
    db.prepare("UPDATE system_state SET value=?,updated_at=? WHERE state_key='system_mode'").run(JSON.stringify({ mode: 'paused' }), now);
    db.prepare("INSERT INTO events(bot_id,run_id,type,payload,created_at) VALUES (NULL,NULL,'system.mode_changed',?,?)")
      .run(JSON.stringify({ previous: previousMode, current: 'paused', reason: 'restore_quarantine' }), now);
    return { manualReviewRuns: owned.length, abortedQueuedRuns: queued.length };
  });
}
