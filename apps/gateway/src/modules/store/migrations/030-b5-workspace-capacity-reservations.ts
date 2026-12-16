import type { Migration } from '../migration-runner.js';

export const b5WorkspaceCapacityReservationsMigration: Migration = {
  version: 30,
  name: 'b5-workspace-filesystem-capacity-reservations',
  sql: String.raw`CREATE TABLE workspace_storage_reservations (
  run_id TEXT PRIMARY KEY NOT NULL,
  filesystem_device TEXT NOT NULL CHECK (length(filesystem_device) > 0),
  reserved_bytes INTEGER NOT NULL CHECK (reserved_bytes > 0),
  reserved_at INTEGER NOT NULL CHECK (reserved_at >= 0),
  FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE
) STRICT;
CREATE INDEX workspace_storage_reservations_device ON workspace_storage_reservations(filesystem_device,reserved_bytes);
CREATE TRIGGER release_workspace_storage_reservation_after_terminal
AFTER UPDATE OF status ON runs
WHEN NEW.status IN ('completed','failed','aborted','abandoned') AND OLD.status NOT IN ('completed','failed','aborted','abandoned')
BEGIN
  DELETE FROM workspace_storage_reservations WHERE run_id=NEW.id;
END;
`,
};
