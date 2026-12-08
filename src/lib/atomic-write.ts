import { chmod, rename, rm, writeFile } from 'node:fs/promises';

export async function writeAtomic(path: string, text: string, mode: number) {
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(tmp, text, {mode, flag:'wx'});
    await chmod(tmp, mode);
    await rename(tmp, path);
  } finally { await rm(tmp, {force:true}); }
}
