import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { basename, delimiter, isAbsolute, join } from 'node:path';

// vite-plus links bun to vp. Keep PATH order for real installations and CI fixtures.
// Relative and empty PATH entries are skipped: a tree under measurement must never supply its own bun.
export function bunPath() {
  if (process.versions.bun) return process.execPath;
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir || !isAbsolute(dir)) continue;
    const file = join(dir, 'bun');
    try {
      accessSync(file, constants.X_OK);
      if (statSync(file).isFile() && basename(realpathSync(file)) !== 'vp') return file;
    } catch { /* missing or inaccessible PATH entry */ }
  }
  throw Error('No executable Bun found on PATH outside the vite-plus shim');
}
