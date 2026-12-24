import { lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { hardProtectedPath, sensitivePath } from './tool-permission-engine.js';

/** Keep Bot mounts away from Gateway state, except the provisioned workspaces tree. */
export function isSafeWorkspaceRoot(workspace: string, dataDirectory: string): boolean {
  try {
    const root = realpathSync(workspace), data = realpathSync(dataDirectory);
    const inside = (parent: string, child: string) => {
      const rel = relative(parent, child);
      return !rel || rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
    };
    if (root === resolve(root, sep) || inside(root, data)) return false;
    if (!inside(data, root)) return true;
    const workspaces = realpathSync(resolve(data, 'workspaces'));
    return root !== workspaces && inside(workspaces, root) && inside(data, workspaces);
  } catch { return false; }
}

/** Resolve existing ancestors for new files too. Execution must still enforce its own boundary. */
export function filePathPolicy(name: string, args: Record<string, unknown>, workspace: string): {
  outsideWorkspace: boolean; protectedPath: boolean; sensitive?: boolean; resolvedPath?: string;
} {
  if (!['read','write','edit','grep','list','stat'].includes(name) || typeof args.path !== 'string') {
    return { outsideWorkspace: false, protectedPath: false };
  }
  try {
    const root = realpathSync(workspace);
    const target = resolve(root, args.path);
    let existing = target;
    const suffix: string[] = [];
    let real: string;
    for (;;) {
      try { real = realpathSync(existing); break; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        // A dangling symlink must not be treated as a new file.
        try { lstatSync(existing); throw new Error('path_unresolvable'); }
        catch (statError) { if ((statError as NodeJS.ErrnoException).code !== 'ENOENT') throw statError; }
        const parent = dirname(existing);
        if (parent === existing) throw new Error('path_unresolvable');
        suffix.unshift(existing.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
        existing = parent;
      }
    }
    real = resolve(real, ...suffix);
    const rel = relative(root, real);
    const outsideWorkspace = rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel);
    const systemPath = process.platform === 'linux' && ['/etc','/proc','/sys','/dev','/run','/root','/boot','/usr','/var/lib']
      .some(prefix => real === prefix || real.startsWith(prefix + '/'));
    return {
      outsideWorkspace, resolvedPath: real,
      protectedPath: hardProtectedPath(target) || hardProtectedPath(real) || outsideWorkspace && systemPath,
      sensitive: sensitivePath(target) || sensitivePath(real),
    };
  } catch {
    return { outsideWorkspace: true, protectedPath: true };
  }
}
