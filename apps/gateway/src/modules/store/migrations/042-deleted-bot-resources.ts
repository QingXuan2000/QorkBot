import type { Migration } from '../migration-runner.js';

// Repair operational resources left active by older Bot deletions.
// Run ownership, receipts, and audit history remain available for recovery.
export const deletedBotResourcesMigration: Migration = {
  version: 42,
  name: 'retire-deleted-bot-resources',
  sql: `
    UPDATE jobs SET status='deleted',revision=revision+1,coalesced_occurrence=NULL
      WHERE status<>'deleted' AND bot_id IN (SELECT id FROM bots WHERE lifecycle_status IN ('deleting','deleted'));
    UPDATE api_keys SET status='revoked',revoked_at=COALESCE(revoked_at,unixepoch()*1000)
      WHERE status='active' AND principal_id IN (
        SELECT p.id FROM principals p
        WHERE COALESCE(json_extract(p.scope,'$.allBots'),0)<>1
          AND EXISTS (SELECT 1 FROM json_each(p.scope,'$.botIds') s JOIN bots b ON b.id=s.value WHERE b.lifecycle_status IN ('deleting','deleted'))
          AND NOT EXISTS (SELECT 1 FROM json_each(p.scope,'$.botIds') s WHERE s.value NOT IN (SELECT id FROM bots WHERE lifecycle_status IN ('deleting','deleted')))
      );
    UPDATE principals SET status='disabled' WHERE COALESCE(json_extract(scope,'$.allBots'),0)<>1
      AND EXISTS (SELECT 1 FROM json_each(scope,'$.botIds') s JOIN bots b ON b.id=s.value WHERE b.lifecycle_status IN ('deleting','deleted'))
      AND NOT EXISTS (SELECT 1 FROM json_each(scope,'$.botIds') s WHERE s.value NOT IN (SELECT id FROM bots WHERE lifecycle_status IN ('deleting','deleted')));
    UPDATE principals AS p SET scope=json_set(p.scope,'$.botIds',json((
      SELECT json_group_array(s.value) FROM json_each(p.scope,'$.botIds') s
      WHERE s.value NOT IN (SELECT id FROM bots WHERE lifecycle_status IN ('deleting','deleted'))
    ))) WHERE COALESCE(json_extract(p.scope,'$.allBots'),0)<>1
      AND EXISTS (SELECT 1 FROM json_each(p.scope,'$.botIds') s JOIN bots b ON b.id=s.value WHERE b.lifecycle_status IN ('deleting','deleted'));
    DELETE FROM provider_states WHERE bot_id IN (SELECT id FROM bots WHERE lifecycle_status='deleted');
  `,
};
