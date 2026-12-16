import { writeSync } from 'node:fs';
import { createConnection } from 'node:net';
import { startGateway } from '../../src/kernel/gateway.ts';
import { QuiescentBackupService } from '../../src/modules/ops/backup.ts';

const [encoded, destination, stopAt] = process.argv.slice(2);
const config = JSON.parse(encoded);
const create = QuiescentBackupService.prototype.create;
QuiescentBackupService.prototype.create = function (...args) {
  this.faultPoint = point => {
    if (point !== stopAt) return;
    writeSync(1, point);
    process.kill(process.pid, 'SIGKILL');
  };
  return create.apply(this, args);
};
const gateway = await startGateway({ config });
const socket = createConnection(gateway.adminSocketPath, () => {
  socket.end(JSON.stringify({ method: 'POST', path: '/api/ops/backup', body: { destination } }) + '\n');
});
socket.on('data', chunk => process.stderr.write(chunk));
socket.on('end', () => { throw new Error('Backup did not reach crash point'); });
