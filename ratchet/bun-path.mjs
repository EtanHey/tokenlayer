import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { basename, delimiter, resolve } from 'node:path';

// vite-plus links bun to vp. Keep PATH order for real installations and CI fixtures.
export function bunPath(cwd = process.cwd()) {
  if (process.versions.bun) return process.execPath;
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    const file = resolve(cwd, dir, 'bun');
    try {
      accessSync(file, constants.X_OK);
      if (statSync(file).isFile() && basename(realpathSync(file)) !== 'vp') return file;
    } catch { /* missing or inaccessible PATH entry */ }
  }
  throw Error('No executable Bun found on PATH outside the vite-plus shim');
}
