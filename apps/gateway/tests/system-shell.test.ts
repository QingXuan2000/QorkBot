import { expect, it } from 'vitest';
import { shellBubblewrapArgs } from '../src/modules/plugins/system-shell.js';

function hasPair(args: string[], flag: string, source: string, target: string): boolean {
  for (let index = 0; index + 2 < args.length; index += 1) {
    if (args[index] === flag && args[index + 1] === source && args[index + 2] === target) return true;
  }
  return false;
}

const root = '/opt/QorkBot/bots/QorkBot/workspace';

it('keeps the default shell sandbox scoped to the workspace', () => {
  const args = shellBubblewrapArgs({
    root,
    writable: true,
    hostFilesystem: false,
    network: false,
    masks: ['--tmpfs', '/workspace/bot/.git'],
    command: 'pwd',
  });
  expect(hasPair(args, '--ro-bind', '/usr', '/usr')).toBe(true);
  expect(hasPair(args, '--bind', root, '/workspace/bot')).toBe(true);
  expect(hasPair(args, '--bind', '/', '/')).toBe(false);
  expect(args).toContain('/workspace/bot/.git');
  expect(args.slice(args.indexOf('--chdir'))).toEqual(['--chdir', '/workspace/bot', '--', '/bin/sh', '-c', 'pwd']);
  expect(args).not.toContain('--share-net');
});

it('mounts the complete host filesystem when explicitly enabled', () => {
  const args = shellBubblewrapArgs({
    root,
    writable: true,
    hostFilesystem: true,
    network: false,
    masks: ['--tmpfs', '/workspace/bot/.git'],
    command: 'ls /home',
    home: '/home/qingxuanjun',
  });
  expect(hasPair(args, '--bind', '/', '/')).toBe(true);
  expect(hasPair(args, '--bind', root, '/workspace/bot')).toBe(false);
  expect(args).not.toContain('/workspace/bot');
  expect(args).not.toContain('/workspace/bot/.git');
  expect(args.slice(args.indexOf('--setenv'))).toContain('/home/qingxuanjun');
  expect(args.slice(args.indexOf('--chdir'))).toEqual(['--chdir', root, '--', '/bin/sh', '-c', 'ls /home']);
});

it('makes the host filesystem read-only when workspace writes are disabled', () => {
  const args = shellBubblewrapArgs({
    root,
    writable: false,
    hostFilesystem: true,
    network: true,
    masks: [],
    command: 'pwd',
  });
  expect(hasPair(args, '--ro-bind', '/', '/')).toBe(true);
  expect(hasPair(args, '--bind', '/', '/')).toBe(false);
  expect(args).toContain('--share-net');
});
