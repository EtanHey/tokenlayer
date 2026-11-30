import { basename, dirname } from 'node:path';

/** A ratchet baseline can be nested under root; its servers belong to another runner. */
export function isOwnedServerDirectory(root: string, dir: string, before: Set<string>): boolean {
  return dirname(dir) === root && basename(dir).startsWith('ch-it-') && !before.has(basename(dir));
}
