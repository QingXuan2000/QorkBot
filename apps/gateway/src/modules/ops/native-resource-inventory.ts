import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { GatewayStore } from '../store/sqlite-store.js';

const run = promisify(execFile);
type Unit = { unit: string; active: string; sub: string };

async function listExecutionUnits(): Promise<Unit[]> {
  const { stdout } = await run('/usr/bin/systemctl', ['--user', 'list-units', '--all', '--no-pager', '--output=json', 'qorkbot-exec-*.service'],
    { timeout: 3_000, maxBuffer: 1024 * 1024, encoding: 'utf8' });
  const parsed: unknown = JSON.parse(stdout);
  if (!Array.isArray(parsed)) throw new Error('Invalid systemd unit inventory.');
  return parsed.map((item) => {
    if (!item || typeof item !== 'object' || typeof item.unit !== 'string'
      || !/^qorkbot-exec-[a-zA-Z0-9-]{1,200}\.service$/.test(item.unit)
      || typeof item.active !== 'string' || typeof item.sub !== 'string') throw new Error('Invalid systemd unit inventory.');
    return { unit: item.unit, active: item.active, sub: item.sub };
  });
}

// Observation only: systemd lists loaded units, not all host processes. An absent
// unit is never treated as signed closure evidence for an Execution.
export async function observeNativeResources(store: GatewayStore) {
  const observedAt = Date.now();
  const scope = 'systemd_user_execution_units' as const;
  const unavailable = { status: 'unavailable' as const, scope, observedAt };
  if (process.platform !== 'linux' || !store.isHealthy) return unavailable;
  try {
    const units = await listExecutionUnits();
    const keys = units.map(({ unit }) => unit.slice('qorkbot-exec-'.length, -'.service'.length));
    const rows = store.read((db) => db.prepare(`SELECT id,anchor_key,lifecycle_status FROM execution_instances
      WHERE anchor_key IN (SELECT value FROM json_each(?))`).all(JSON.stringify(keys)));
    const byKey = new Map(rows.map((row) => [String(row.anchor_key), row]));
    let findings = units.flatMap((unit, index) => {
      if (unit.active === 'inactive' || unit.active === 'failed') return [];
      const row = byKey.get(keys[index]!);
      const reason = !row ? 'unregistered_unit' : ['stopped', 'not_started'].includes(String(row.lifecycle_status))
        ? 'unit_after_execution_closed' : null;
      return reason ? [{ ...unit, executionId: row ? String(row.id) : null, reason }] : [];
    });
    if (findings.length) {
      // A unit may have stopped between the systemd snapshot and the Store read.
      const stillActive = new Set((await listExecutionUnits())
        .filter((unit) => unit.active !== 'inactive' && unit.active !== 'failed').map((unit) => unit.unit));
      findings = findings.filter((finding) => stillActive.has(finding.unit));
    }
    return { status: 'observed' as const, scope, observedAt, loadedUnitCount: units.length,
      findingsCount: findings.length, findings: findings.slice(0, 50), findingsTruncated: findings.length > 50 };
  } catch {
    return unavailable;
  }
}
