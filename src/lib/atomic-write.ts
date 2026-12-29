import * as fs from 'node:fs';
import { chmod, rename, rm, writeFile } from 'node:fs/promises';

/**
 * Put a complete new file in the place of `path`, or throw, leave `path` as it was and remove the temporary file.
 * writeFileSync writes until every byte is in; writeSync only returns a smaller number when the disk is full.
 * The fixed temporary name is for a file with one writer at a time; otherwise pass a `temp` name of your own.
 */
export function replaceFileSync(path: string, data: string | Uint8Array, mode: number, temp = `${path}.tmp`): void {
  fs.rmSync(temp, {force:true}); // left by a killed run
  replaceWithNewTempSync(path, data, mode, temp);
}

/** Leave an existing temporary copy alone. Only its exclusive writer can tell if it is stale. */
export function replaceWithNewTempSync(path: string, data: string | Uint8Array, mode: number, temp = `${path}.tmp`): void {
  const fd = fs.openSync(temp, 'wx', mode);
  try {
    try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.chmodSync(temp, mode);
    fs.renameSync(temp, path);
  } catch (error) {
    try { fs.rmSync(temp, {force:true}); } catch { /* the first error is the one to report */ }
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
