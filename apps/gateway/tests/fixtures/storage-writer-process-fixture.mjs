import { encodeStorageWriteResult, parseStorageWriteRequest } from '../../src/modules/store/async-writer-protocol.ts';
import { readFileSync, writeFileSync } from 'node:fs';

const mode = process.argv[2] ?? 'normal';
if (mode === 'startup-failure') process.exit(71);
process.send({ type: 'ready', schemaVersion: 27 });

process.on('message', (message) => {
  if (message?.type === 'stop') {
    if (mode === 'hang-on-stop') return;
    process.send({ type: 'stopped' });
    setTimeout(() => process.exit(0), 10);
    return;
  }
  if (message?.type !== 'write_frame' || !Number.isSafeInteger(message.id) || typeof message.frame !== 'string') {
    process.exit(65);
  }
  if (mode === 'crash-on-write' || mode === 'crash-on-every-write') process.kill(process.pid, 'SIGKILL');
  const request = parseStorageWriteRequest(message.frame);
  const resultFrame = encodeStorageWriteResult({
    protocolVersion: 1, operationId: request.operationId, outcome: 'committed',
    result: { accepted: true },
  });
  if (mode === 'commit-then-exit-once') {
    const ledgerPath = process.argv[3];
    let ledger;
    try { ledger = JSON.parse(readFileSync(ledgerPath, 'utf8')); } catch { ledger = undefined; }
    if (!ledger) {
      writeFileSync(ledgerPath, JSON.stringify({ operationId: request.operationId,
        payloadSha256: request.payloadSha256, resultFrame, observedOperationIds: [request.operationId] }));
      process.kill(process.pid, 'SIGKILL');
    }
    if (ledger.operationId !== request.operationId || ledger.payloadSha256 !== request.payloadSha256) process.exit(65);
    ledger.observedOperationIds.push(request.operationId);
    writeFileSync(ledgerPath, JSON.stringify(ledger));
    process.send({ type: 'storage.result', id: message.id, frame: ledger.resultFrame });
    return;
  }
  const respond = () => process.send({ type: 'storage.result', id: message.id, frame: resultFrame });
  if (mode === 'delayed') setTimeout(respond, 40);
  else respond();
});
