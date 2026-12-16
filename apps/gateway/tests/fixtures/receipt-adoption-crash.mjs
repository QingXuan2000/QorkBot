import { readFileSync, writeSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { ExecutionReceiptSpool } from '../../src/modules/execution/receipt-spool.ts';
import { GatewayStore } from '../../src/modules/store/sqlite-store.ts';

const [dataDir, executionId, phase] = process.argv.slice(2);
if (!dataDir || !executionId || !['temp-synced', 'temp-linked', 'publish', 'adopt', 'cleanup'].includes(phase)) {
  throw new Error('data directory, execution id, and crash phase are required');
}

const directory = join(dataDir, 'execution', 'receipts');
if (phase === 'temp-synced' || phase === 'temp-linked') {
  const stage = phase === 'temp-synced' ? 'receipt_temp_synced' : 'receipt_linked';
  const spool = new ExecutionReceiptSpool(directory, undefined, undefined, false, (boundary) => {
    if (boundary !== stage) return;
    writeSync(1, boundary);
    process.kill(process.pid, 'SIGKILL');
  });
  const receipt = JSON.parse(readFileSync(process.env.QORKBOT_TEST_RECEIPT_JSON, 'utf8'));
  await spool.persist(receipt);
} else if (phase === 'publish') {
  const name = (await readdir(directory)).find(entry => entry.endsWith('.reserve'));
  if (!name) throw new Error('receipt reservation was not found');
  const receipt = JSON.parse(readFileSync(join(directory, name), 'utf8'));
  const spool = new ExecutionReceiptSpool(directory, undefined, undefined, false, () => {
    writeSync(1, 'receipt-linked');
    process.kill(process.pid, 'SIGKILL');
  });
  await spool.persist(receipt);
} else {
  const store = await GatewayStore.open(dataDir);
  const spool = new ExecutionReceiptSpool(directory);
  if (phase === 'adopt') {
    await spool.reconcileOrphanReservations(store);
    await spool.importAndAdoptFromSpool(store, executionId);
    writeSync(1, 'adopted');
  } else {
    await spool.acknowledgeAdopted(store, executionId, Date.now(), {
      submitCommand: async (name) => {
        if (name !== 'execution.receipt.spool_deleted') throw new Error('unexpected command');
        writeSync(1, 'spool-unlinked');
        process.kill(process.pid, 'SIGKILL');
      },
    });
  }
}
process.kill(process.pid, 'SIGKILL');
throw new Error('SIGKILL did not terminate the receipt adoption child');
