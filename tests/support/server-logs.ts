import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';

// Snapshot before exit cleanup removes the directories. Bound the read as well as the output.
function tail(path: string): string {
  try {
    const fd = openSync(path, 'r');
    try {
      const bytes = Buffer.alloc(1024);
      const offset = Math.max(0, fstatSync(fd).size - bytes.length);
      const length = readSync(fd, bytes, 0, bytes.length, offset);
      return bytes.toString('utf8', 0, length).trimEnd().split('\n').slice(-3).join('\n');
    } finally { closeSync(fd); }
  } catch { return 'unavailable'; }
}

export function serverLogs(dir: string): string {
  return ['server.log', 'server.err.log'].map(name => name + '=' + JSON.stringify(tail(join(dir, name)))).join(' ');
}
