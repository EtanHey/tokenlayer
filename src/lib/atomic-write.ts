import { chmodSync, closeSync, fsyncSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { chmod, rename, rm, writeFile } from 'node:fs/promises';

/**
 * Put a complete new file in the place of `path`, or throw, leave `path` as it was and remove the temporary file.
 * writeFileSync writes until every byte is in; writeSync only returns a smaller number when the disk is full.
 * The fixed temporary name is for a file with one writer at a time; otherwise pass a `temp` name of your own.
 */
export function replaceFileSync(path: string, data: string | Uint8Array, mode: number, temp = `${path}.tmp`): void {
  rmSync(temp, {force:true}); // left by a killed run
  const fd = openSync(temp, 'wx', mode);
  try {
    try { writeFileSync(fd, data); fsyncSync(fd); } finally { closeSync(fd); }
    chmodSync(temp, mode);
    renameSync(temp, path);
  } catch (error) {
    try { rmSync(temp, {force:true}); } catch { /* the first error is the one to report */ }
    throw error;
  }
}

export async function writeAtomic(path: string, text: string, mode: number) {
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(tmp, text, {mode, flag:'wx'});
    await chmod(tmp, mode);
    await rename(tmp, path);
  } finally { await rm(tmp, {force:true}); }
}
