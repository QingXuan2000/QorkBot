import { writeSync } from 'node:fs';
import { GatewayStore } from '../../src/modules/store/sqlite-store.ts';
import { BotRuntime } from '../../src/modules/runtime/bot-runtime.ts';

const [dataDir, runId, action, point] = process.argv.slice(2);
const store = await GatewayStore.open(dataDir);
const runtime = new BotRuntime(store, { now: () => 10001, authorizeAdministrator() {} });
const crash = () => {
  writeSync(1, action + '/' + point);
  process.kill(process.pid, 'SIGKILL');
};
store.transaction(db => {
  const trigger = {
    message: 'INSERT ON messages',
    status: 'UPDATE OF status ON runs',
    pointer: 'UPDATE OF active_run_id ON bots',
    event: 'INSERT ON events',
  }[point];
  if (trigger) {
    db.function('interrupt_owner', crash);
    db.exec(`CREATE TEMP TRIGGER interrupt_owner AFTER ${trigger} BEGIN SELECT interrupt_owner(); END`);
  }
  if (action === 'admit') runtime.admitMessageInTransaction(db, {
    principalId: 'client', botId: 'bot-a', idempotencyKey: 'admission-crash', expectedHistoryRevision: 1, content: 'hello',
  });
  else if (action === 'claim') runtime.claimNextInTransaction(db, 'bot-a');
  else runtime.settleRunInTransaction(db, { runId, target: 'completed', finalContent: 'done' });
  if (point === 'before_commit') crash();
});
if (point === 'committed') crash();
throw new Error('Ownership transition did not reach crash point');
