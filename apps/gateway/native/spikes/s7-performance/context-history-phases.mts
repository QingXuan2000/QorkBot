import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { GatewayStore } from '../../../src/modules/store/sqlite-store.ts';
import { TestBotRuntime } from '../../../tests/helpers/bot-runtime.ts';
import { DEFAULT_MODEL_CONTEXT_CHARACTER_LIMIT, MAX_CONTEXT_HISTORY_RUNS } from '../../../src/modules/context-limits.ts';
import { ContextBuilder } from '../../../src/modules/model/context-builder.ts';
import { StorageWriteCommandProcessor } from '../../../src/modules/store/storage-write-processor.ts';
import { StorageWriteCommandQueue } from '../../../src/modules/store/storage-write-command-queue.ts';
import { registerRuntimeStorageCommands } from '../../../src/modules/runtime/storage-commands.ts';

const depths = [50, 250, 512, 750];
const historyRuns = 750;
const userText = 'u'.repeat(120);
const answerText = 'a'.repeat(240);
const toolArguments = JSON.stringify({ path: 'src/main.ts' });
const toolResult = JSON.stringify({ text: 't'.repeat(1_500) });
const digest = 'ab'.repeat(32);
const historySql = `
WITH recent_runs AS (
  SELECT id, admission_sequence FROM runs
  WHERE bot_id=? AND context_version=? AND admission_sequence<=?
  ORDER BY admission_sequence DESC LIMIT ?
), run_sizes AS (
  SELECT rr.id AS runId, rr.admission_sequence AS admissionSequence,
    SUM(length(COALESCE(m.content,''))) AS characters
  FROM recent_runs rr
  CROSS JOIN messages m ON m.run_id=rr.id AND m.bot_id=? AND m.visibility='public'
  WHERE m.role<>'tool' AND NOT (m.role='assistant' AND EXISTS(
    SELECT 1 FROM tool_calls prior_tool_call WHERE prior_tool_call.invocation_id=m.model_invocation_id))
  GROUP BY rr.id,rr.admission_sequence
), budgeted_runs AS (
  SELECT runId,admissionSequence,
    SUM(characters) OVER (ORDER BY admissionSequence DESC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS cumulativeCharacters
  FROM run_sizes
)
SELECT m.id, m.run_id AS runId, b.admissionSequence AS admissionSequence,
  m.message_ordinal AS messageOrdinal,m.role,m.source,m.content, NULL AS logicalResult, NULL AS providerToolCallId, '[]' AS toolCalls,m.content_trust AS contentTrust,
  m.instruction_authority AS instructionAuthority, m.provenance, m.tool_call_id AS toolCallId
FROM budgeted_runs b CROSS JOIN messages m ON m.run_id=b.runId
WHERE (b.cumulativeCharacters<=? OR b.admissionSequence=?)
  AND m.visibility='public' AND m.role<>'tool' AND NOT (m.role='assistant' AND EXISTS(
    SELECT 1 FROM tool_calls prior_tool_call WHERE prior_tool_call.invocation_id=m.model_invocation_id))
ORDER BY b.admissionSequence, m.message_ordinal`;

function median(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

const dir = await mkdtemp(join(tmpdir(), 'qorkbot-history-phases-'));
const store = await GatewayStore.open(dir);
const now = 1_700_000_000_000;
store.transaction((db) => {
  db.prepare("INSERT INTO principals(id,type,name,scope,status,created_at) VALUES ('admin','user','Admin','{}','active',?)").run(now);
  db.prepare("INSERT INTO principals(id,type,name,scope,status,created_at) VALUES ('client','user','Client','{}','active',?)").run(now);
  db.prepare("INSERT INTO logical_models(id,display_name,enabled,required_capabilities,created_at,updated_at) VALUES ('default','Default',1,'[\"text\"]',?,?)").run(now, now);
});
const runtime = new TestBotRuntime(store, { authorizeAdministrator: (id) => { if (id !== 'admin') throw new Error('not admin'); } });
runtime.createBot('admin', { id: 'history-bot', name: 'History', workspacePath: '/tmp/history-bot', model: 'default' });
const bot = runtime.getBot('history-bot');

store.transaction((db) => {
  const insertRun = db.prepare(`INSERT INTO runs(id,bot_id,permission_profile_id,admission_sequence,context_version,status,trigger_type,trigger_snapshot,created_at,updated_at)
    VALUES (?,?,?,?,?,'completed','interactive','{}',?,?)`);
  const insertInvocation = db.prepare(`INSERT INTO model_invocations(id,run_id,ordinal,provider,model,status,transport_status,usage_status,request_digest,request_snapshot,created_at)
    VALUES (?,?,?,'mock','mock','completed','succeeded','not_reported',?,'{}',?)`);
  const insertTool = db.prepare(`INSERT INTO tool_calls(id,bot_id,run_id,invocation_id,provider_tool_call_id,ordinal,tool_name,arguments,request_digest,status,idempotency_class,logical_result,created_at,updated_at)
    VALUES (?,?,?,?,?,1,'read',?,?, 'succeeded','read_only',?,?,?)`);
  const insertMessage = db.prepare(`INSERT INTO messages(id,bot_id,run_id,tool_call_id,model_invocation_id,message_ordinal,role,source,content,visibility,content_trust,instruction_authority,provenance,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,'public',?,?, '[]',?)`);
  for (let sequence = 1; sequence <= historyRuns; sequence += 1) {
    const runId = 'run-' + sequence;
    const toolInvocationId = 'inv-tool-' + sequence;
    const answerInvocationId = 'inv-answer-' + sequence;
    insertRun.run(runId, bot.id, bot.currentPermissionProfileId, sequence, bot.contextVersion, now, now);
    insertInvocation.run(toolInvocationId, runId, 1, digest, now);
    insertInvocation.run(answerInvocationId, runId, 2, digest, now);
    insertTool.run('tool-' + sequence, bot.id, runId, toolInvocationId, 'call-' + sequence, toolArguments, digest, toolResult, now, now);
    insertMessage.run('user-' + sequence, bot.id, runId, null, null, 1, 'user', 'client_input', userText, 'untrusted', 'authorized_user', now);
    insertMessage.run('assistant-tool-' + sequence, bot.id, runId, null, toolInvocationId, 2, 'assistant', 'provider_response', '', 'trusted', 'data', now);
    insertMessage.run('tool-message-' + sequence, bot.id, runId, 'tool-' + sequence, null, 3, 'tool', 'tool_reference', null, 'unknown', 'data', now);
    insertMessage.run('assistant-answer-' + sequence, bot.id, runId, null, answerInvocationId, 4, 'assistant', 'provider_response', answerText, 'trusted', 'data', now);
  }
  db.prepare('UPDATE bots SET next_admission_sequence=?, history_revision=? WHERE id=?').run(historyRuns + 1, historyRuns + 1, bot.id);
  db.exec('ANALYZE');
});

const statement = store.read((db) => db.prepare(historySql));
const queryPlan = store.read((db) => db.prepare('EXPLAIN QUERY PLAN ' + historySql)
  .all(bot.id, bot.contextVersion, historyRuns, MAX_CONTEXT_HISTORY_RUNS, bot.id, DEFAULT_MODEL_CONTEXT_CHARACTER_LIMIT, historyRuns));
function loadHistory(sequence: number): Array<Record<string, unknown>> {
  return store.read((db) => statement.all(bot.id, bot.contextVersion, sequence, MAX_CONTEXT_HISTORY_RUNS, bot.id, DEFAULT_MODEL_CONTEXT_CHARACTER_LIMIT, sequence) as Array<Record<string, unknown>>);
}

const samples = depths.map((depth) => {
  const sqlMs: number[] = [];
  const serializeMs: number[] = [];
  const commitMs: number[] = [];
  let rows: Array<Record<string, unknown>> = [];
  let snapshotBytes = 0;
  for (let attempt = 0; attempt < 7; attempt += 1) {
    const sqlStarted = performance.now();
    rows = loadHistory(depth);
    const sqlElapsed = performance.now() - sqlStarted;
    const serializeStarted = performance.now();
    const serialized = JSON.stringify({
      version: 1, runId: 'run-' + depth, botId: bot.id, messages: rows, memory: [], globalMemory: [], soul: '',
    });
    const serializeElapsed = performance.now() - serializeStarted;
    snapshotBytes = Buffer.byteLength(serialized);
    const commitStarted = performance.now();
    store.transaction((db) => {
      db.prepare('UPDATE runs SET input_snapshot=? WHERE id=?').run(serialized, 'run-' + depth);
    });
    const commitElapsed = performance.now() - commitStarted;
    if (attempt >= 2) {
      sqlMs.push(sqlElapsed);
      serializeMs.push(serializeElapsed);
      commitMs.push(commitElapsed);
    }
  }
  const buildStarted = performance.now();
  const built = new ContextBuilder().build({
    runId: 'run-' + depth, botId: bot.id, model: 'default', soul: '', memory: [], globalMemory: [],
    messages: rows.map((row) => ({ ...row, instructionAuthority: row.instructionAuthority, contentTrust: row.contentTrust })),
  });
  return {
    depth,
    selectedMessages: rows.length,
    includedByBuilder: built.includedMessageIds.length,
    snapshotBytes,
    sqlMedianMs: Number(median(sqlMs).toFixed(3)),
    serializeMedianMs: Number(median(serializeMs).toFixed(3)),
    commitMedianMs: Number(median(commitMs).toFixed(3)),
    contextBuildMs: Number((performance.now() - buildStarted).toFixed(3)),
  };
});

const admitted = runtime.admitMessage({
  principalId: 'client', botId: bot.id, idempotencyKey: 'history-claim', expectedHistoryRevision: historyRuns + 1, content: 'current question',
});
const processor = new StorageWriteCommandProcessor(store);
registerRuntimeStorageCommands(processor, runtime);
const writes = new StorageWriteCommandQueue(processor);
const writerStarted = performance.now();
await writes.submitCommand('runtime.run.claim', { botId: bot.id });
const writerClaimMs = performance.now() - writerStarted;
const claimedSnapshot = store.read((db) => db.prepare('SELECT length(input_snapshot) AS bytes FROM runs WHERE id=?').get(admitted.runId) as { bytes: number });
await writes.close();
store.close();
await rm(dir, { recursive: true, force: true });

const result = {
  measuredAt: new Date().toISOString(),
  store: 'wsl-tmpdir',
  historyRuns,
  messageShape: { userChars: userText.length, answerChars: answerText.length, excludedToolResultChars: toolResult.length },
  characterBudget: DEFAULT_MODEL_CONTEXT_CHARACTER_LIMIT,
  historyRunCap: MAX_CONTEXT_HISTORY_RUNS,
  queryPlan,
  samples,
  writerClaimMs: Number(writerClaimMs.toFixed(3)),
  claimedSnapshotBytes: claimedSnapshot.bytes,
};
const outputPath = new URL('./results-context-history-phases-' + Date.now() + '.json', import.meta.url);
await writeFile(outputPath, JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
console.log('wrote ' + outputPath.pathname);
