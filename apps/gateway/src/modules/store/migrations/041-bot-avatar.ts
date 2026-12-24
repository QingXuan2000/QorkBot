import type { Migration } from '../migration-runner.js';

export const botAvatarMigration: Migration = {
  version: 41,
  name: 'bot-avatar',
  sql: `
    ALTER TABLE bots ADD COLUMN avatar_type TEXT
      CHECK (avatar_type IS NULL OR avatar_type IN (
        'clover','flower','triangle','square','blob','ghost','circle','drop','star',
        'droid','mech','alien','hexagon','cat','cloud','pill','pebble','puddle'
      ));
    ALTER TABLE bots ADD COLUMN avatar_color TEXT
      CHECK (avatar_color IS NULL OR (
        length(avatar_color) = 7
        AND avatar_color GLOB '#[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'
      ));
  `,
};
