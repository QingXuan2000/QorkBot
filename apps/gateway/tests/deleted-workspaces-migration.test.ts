import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { applyMigrations } from '../src/modules/store/migration-runner.js';
import { gatewayMigrations } from '../src/modules/store/migrations/index.js';

describe('deleted workspace migration', () => {
  it('releases legacy deleted paths while retaining the original and protecting active claims', () => {
    const db = new DatabaseSync(':memory:');
    try {
      applyMigrations(db, gatewayMigrations.filter((migration) => migration.version <= 47));
      const insert = db.prepare(`INSERT INTO bots(id,name,lifecycle_status,workspace_path,model,created_at,updated_at)
        VALUES (?,?,?,?,'default',1,1)`);
      insert.run('old', 'Old', 'deleted', '/work/old');
      insert.run('active', 'Active', 'enabled', '/work/active');
      applyMigrations(db, gatewayMigrations);
      expect(db.prepare('SELECT workspace_path,retained_workspace_path FROM bots WHERE id=?').get('old'))
        .toMatchObject({ workspace_path: 'deleted-bot:old', retained_workspace_path: '/work/old' });
      insert.run('new', 'New', 'enabled', '/work/old');
      expect(() => insert.run('duplicate', 'Duplicate', 'enabled', '/work/active')).toThrow();
      applyMigrations(db, gatewayMigrations);
      expect(db.prepare('SELECT workspace_path FROM bots WHERE id=?').get('new')).toMatchObject({ workspace_path: '/work/old' });
    } finally { db.close(); }
  });
});
