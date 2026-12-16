import { writeSync } from 'node:fs';
import { join } from 'node:path';
import { ExecutionReceiptSpool } from '../../src/modules/execution/receipt-spool.ts';

const [dataDir, sha256, phase] = process.argv.slice(2);
const boundaries = {
  linked: 'quarantine_linked',
  synced: 'quarantine_directories_synced',
  unlinked: 'quarantine_source_unlinked',
  'final-linked': 'quarantine_linked',
  'final-synced': 'quarantine_directories_synced',
  'final-unlinked': 'quarantine_source_unlinked',
};
const expectedBoundary = boundaries[phase];
if (!dataDir || !/^[a-f0-9]{64}$/.test(sha256 ?? '') || !expectedBoundary) {
  throw new Error('data directory, unresolved receipt digest, and quarantine crash phase are required');
}

const spool = new ExecutionReceiptSpool(join(dataDir, 'execution', 'receipts'), undefined, undefined, false, (boundary) => {
  if (boundary !== expectedBoundary) return;
  writeSync(1, boundary);
  process.kill(process.pid, 'SIGKILL');
});
if (phase.startsWith('final-')) await spool.quarantineUnresolvedFinalReceipt(sha256);
else await spool.quarantineUnresolvedTemporaryReceipt(sha256);
throw new Error('SIGKILL did not terminate the quarantine child');
