import { loadConfig } from '../../src/config.ts';
import { installBackupOffline } from '../../src/modules/ops/restore-installer.ts';
import { writeSync } from 'node:fs';

const [backup, configPath, component, point] = process.argv.slice(2);
const config = await loadConfig({ configPath, env: {} });
await installBackupOffline(backup, config, {
  faultPoint(name, phase) {
    if (phase === point && (name === component || (component === 'workspace' && name.startsWith('workspace-')))) {
      writeSync(1, component + '/' + point);
      process.kill(process.pid, 'SIGKILL');
    }
  },
});
throw new Error('Restore completed without reaching requested crash point');
