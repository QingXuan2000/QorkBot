import { isAbsolute } from 'node:path';
import { loadConfig } from './config.js';
import { installBackupOffline } from './modules/ops/restore-installer.js';

const [backupPath, ...extra] = process.argv.slice(2);
const validWorkspaceRoot = extra.length === 2 && extra[0] === '--workspace-root' && isAbsolute(extra[1]!);
const validArguments = extra.length === 0 || validWorkspaceRoot;
const workspaceRoot = validWorkspaceRoot ? extra[1] : undefined;
if (!backupPath || !validArguments) {
  process.stderr.write('Usage: node dist/restore-cli.js <verified-backup-directory> [--workspace-root <absolute-path>]\n');
  process.exitCode = 2;
} else {
  try {
    const config = await loadConfig();
    const result = await installBackupOffline(backupPath, config, workspaceRoot ? { workspaceRoot } : {});
    process.stdout.write(`${JSON.stringify({ ok: true, result }, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : 'Restore failed.'}\n`);
    process.exitCode = 1;
  }
}
