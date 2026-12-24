import { open, mkdir, statfs, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { assertOwnershipInvariant } from '../../../src/modules/store/sqlite-store.ts';

export async function runSoak({ seconds, outputPath, concurrency, contextResetEvery = 0, scenario = {}, dataDir, store, sample, summarize,
  signal, phaseSnapshot, finalSnapshot, resetContext, minimumAvailableBytes = 5_368_709_120 }) {
  if (!Number.isSafeInteger(seconds) || seconds <= 0) throw new Error('Invalid soak duration');
  if (!Number.isSafeInteger(minimumAvailableBytes) || minimumAvailableBytes < 1) throw new Error('Invalid minimum available disk reserve');
  if (contextResetEvery > 0 && typeof resetContext !== 'function') throw new Error('Context rotation callback is required.');
  await mkdir(dirname(outputPath), { recursive: true });
  const file = await open(outputPath, 'wx', 0o600);
  const start = performance.now();
  const elapsed = () => Math.floor(performance.now() - start);
  const databasePath = join(dataDir, 'gateway.db');
  const initialDatabase = await stat(databasePath);
  const initialWal = await stat(databasePath + '-wal').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return { size: 0 };
  });
  const initialFilesystem = await statfs(dataDir);
  const initialStorage = { databaseBytes: initialDatabase.size, walBytes: initialWal.size,
    availableBytes: initialFilesystem.bavail * initialFilesystem.bsize, freeInodes: initialFilesystem.ffree };
  const delay = monitorEventLoopDelay({ resolution: 1 });
  const record = async data => {
    await file.writeFile(JSON.stringify({ at: new Date().toISOString(), elapsedMs: elapsed(), ...data }) + '\n');
    await file.sync();
  };
  const storageObjects = () => {
    try {
      return store.read(db => {
        const objects = db.prepare(`WITH object_pages AS (
          SELECT schema.type, pages.name, SUM(pages.pgsize) AS allocatedBytes,
            SUM(pages.payload) AS payloadBytes, COUNT(*) AS pageCount
          FROM dbstat AS pages JOIN sqlite_schema AS schema ON schema.name=pages.name
          WHERE schema.type IN ('table','index')
          GROUP BY schema.type,pages.name
        )
        SELECT type,name,allocatedBytes,payloadBytes,pageCount,
          SUM(allocatedBytes) OVER () AS accountedBytes
        FROM object_pages ORDER BY allocatedBytes DESC,name LIMIT 32`).all();
        const pageCount = Number((db.prepare('PRAGMA page_count').get()).page_count);
        const pageSize = Number((db.prepare('PRAGMA page_size').get()).page_size);
        const accountedBytes = Number(objects[0]?.accountedBytes ?? 0);
        return { available: true, pageCount, pageSize, databaseBytes: pageCount * pageSize,
          accountedBytes, otherBytes: Math.max(0, pageCount * pageSize - accountedBytes),
          topObjects: objects.map(({ type, name, allocatedBytes, payloadBytes, pageCount: pages }) => ({
            type, name, allocatedBytes: Number(allocatedBytes), payloadBytes: Number(payloadBytes), pages: Number(pages),
          })) };
      });
    } catch (error) {
      return { available: false, error: error instanceof Error ? error.message : String(error) };
    }
  };
  const storageDetailOnExit = () => {
    if (process.env.QORKBOT_S7_STORAGE_DETAIL !== '1') return { enabled: false };
    try {
      const snapshot = storageObjects();
      if (!snapshot.available) return { enabled: true, available: false, error: snapshot.error };
      const tables = snapshot.topObjects.filter((object) => object.type === 'table').slice(0, 12);
      return store.read(db => ({ enabled: true, available: true, tables: tables.map(({ name, allocatedBytes, payloadBytes }) => {
        const identifier = '"' + name.replaceAll('"', '""') + '"';
        const columns = db.prepare(`PRAGMA table_info(${identifier})`).all();
        const payloadColumns = columns.filter((column) => /TEXT|CHAR|CLOB|JSON|BLOB/i.test(column.type));
        const columnBytes = payloadColumns.map((column, index) =>
          `SUM(COALESCE(length(CAST("${column.name.replaceAll('"', '""')}" AS BLOB)),0)) AS c${index}`).join(',');
        const row = db.prepare(`SELECT COUNT(*) AS rowCount${columnBytes ? ',' + columnBytes : ''} FROM ${identifier}`).get();
        return { name, rowCount: Number(row.rowCount), allocatedBytes, payloadBytes,
          payloadBytesByColumn: Object.fromEntries(payloadColumns.map((column, index) => [column.name, Number(row['c' + index] ?? 0)])) };
      }) }));
    } catch (error) {
      return { enabled: true, available: false, error: error instanceof Error ? error.message : String(error) };
    }
  };
  let waves = 0, checked = 0, contextResets = 0, last = 0;
  const supportedTools = ['read', 'glob', 'grep', 'write', 'edit', 'bash'];
  const tools = scenario.tools === undefined ? ['read', 'glob', 'grep'] : scenario.tools;
  if (!Array.isArray(tools) || tools.length === 0 || new Set(tools).size !== tools.length
    || tools.some((tool) => typeof tool !== 'string' || !supportedTools.includes(tool))) {
    throw new Error('Invalid soak tool selection');
  }
  const rows = [];
  try {
    await record({ type: 'start', elapsedMs: 0, seconds, concurrency, contextResetEvery, scenario, tools, minimumAvailableBytes,
      initialStorage, mockProvider: true, node: process.version });
    delay.enable();
    do {
      signal?.throwIfAborted();
      const tool = tools[waves % tools.length];
      const results = await Promise.all(Array.from({ length: concurrency }, (_, lane) => sample(lane, tool, waves)));
      store.read(db => {
        const query = db.prepare(`SELECT e.id, e.anchor_key, e.lifecycle_status, e.launch_status, e.outcome,
          r.adopted_at, r.spool_deleted_at FROM execution_instances e
          LEFT JOIN execution_receipts r ON r.execution_id=e.id WHERE e.tool_call_id=?`);
        for (const result of results) {
          const executions = query.all(result.toolCallId);
          const e = executions[0];
          if (executions.length !== 1 || !e.anchor_key || e.lifecycle_status !== 'stopped'
            || e.launch_status !== 'closed' || e.outcome !== 'succeeded'
            || e.adopted_at == null || e.spool_deleted_at == null) throw new Error('Invalid execution for ' + result.toolCallId);
        }
      });
      checked += results.length;
      contextResets += results.filter((result) => result.contextReset === true).length;
      rows.push(...results.map(row => ({ ...row, tool })));
      waves++;
      if (contextResetEvery > 0 && waves % contextResetEvery === 0) {
        await Promise.all(Array.from({ length: concurrency }, (_, lane) => resetContext(lane)));
      }
      if (waves % tools.length !== 0) continue;
      if (elapsed() - last >= 60000 || elapsed() >= seconds * 1000) {
        store.read(assertOwnershipInvariant);
        const byTool = Object.fromEntries(tools.map(name => {
          const subset = rows.filter(row => row.tool === name);
          return [name, { executor: summarize(subset.map(row => row.nativeToolExecutionMs)),
            http: summarize(subset.map(row => row.endToEndMs)) }];
        }));
        const fs = await statfs(dataDir);
        const db = dataDir + '/gateway.db';
        const wal = await stat(db + '-wal').catch(error => {
          if (error.code !== 'ENOENT') throw error;
          return { size: 0 };
        });
        const storage = { databaseBytes: (await stat(db)).size, walBytes: wal.size,
          availableBytes: fs.bavail * fs.bsize, freeInodes: fs.ffree };
        last = elapsed();
        await record({ type: 'window', elapsedMs: last, storage, storageObjects: storageObjects(), waves, checked, contextResets, byTool, rss: process.memoryUsage().rss,
          eventLoopP95Ms: delay.percentile(95) / 1e6, eventLoopMaxMs: delay.max / 1e6,
          ...(phaseSnapshot ? { phaseDiagnostics: phaseSnapshot() } : {}) });
        rows.length = 0;
        delay.reset();
        if (last >= seconds * 1000) break;
      }
    } while (true);
    const totals = store.read(db => db.prepare('SELECT COUNT(*) AS n, COUNT(DISTINCT anchor_key) AS groups FROM execution_instances').get());
    if (totals.n !== checked || totals.groups !== checked) throw new Error('Execution count or resource group mismatch');
    await record({ type: 'completed', waves, checked, contextResets, duration72h: seconds >= 259200 && last >= 259200000,
      storageDetail: storageDetailOnExit(), ...(finalSnapshot ? { finalDiagnostics: finalSnapshot() } : {}) });
  } catch (error) {
    await record({ type: 'failed', waves, checked, contextResets, error: error.name, storageDetail: storageDetailOnExit(),
      ...(finalSnapshot ? { finalDiagnostics: finalSnapshot() } : {}) });
    throw error;
  } finally {
    delay.disable();
    await file.close();
  }
}
