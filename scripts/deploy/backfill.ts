import { spawnSync } from 'node:child_process';
import { readFileSync, statSync, type Stats } from 'node:fs';
import { join } from 'node:path';
import { ClickHouse, fixed } from '../../src/lib/clickhouse';
import { expandHome, loadEnvFiles } from '../../src/lib/env';
import { installErrorHandlers, writeErr, writeOut } from '../../src/lib/egress';
import { sha256Hex } from '../../src/lib/hash';
import { verifySessionSchema } from '../../src/lib/session-schema';
import { lockShipState } from '../../src/lib/state-lock';
import { listJsonl, logicalSessionPath, shipOnce, type ShipRoot } from '../../src/ship/ship';
import { loadState, type ShipState } from '../../src/ship/state';

export const lockBackfill = (statePath: string) => lockShipState('tokenlayer-backfill', statePath, 'Let that backfill end first.');

export const FREE_FLOOR = 35 * 1024 ** 3;
const spaceRefusal = 'backfill refused: hub free space after projected import must be >= 35 GiB';
const unreachable = 'The store could not be reached.';

// Use the journal-aware reader, but leave legacy migration to the writer after preflight.
function readProgress(path: string): ShipState {
  const legacy = 'Unsupported backfill state version.';
  try { return loadState(path, legacy); }
  catch (error) {
    if (!(error instanceof Error) || error.message !== legacy) throw error;
    const snapshot = JSON.parse(readFileSync(path, 'utf8'));
    if (snapshot.version !== 1 && snapshot.version !== 2) throw error;
    return { version: 3, files: {}, legacyReplay: Object.keys(snapshot.files) };
  }
}

function archiveResumeCheck(statePath: string) {
  const { files, legacyReplay } = readProgress(statePath);
  const legacy = new Set(legacyReplay);
  const journal = readProgress(statePath + '.generations').files;
  return (archive: string, st: Stats) => {
    const path = logicalSessionPath(archive);
    const cp = files[path], recorded = journal[path];
    if (!cp) return !!recorded || legacy.has(path);
    if (recorded && (recorded.generation !== cp.generation || recorded.offset > cp.offset)) return true;
    // Match shipOnce's complete-archive shortcut. A replaced file needs prefix verification.
    return !cp.compressed?.complete || cp.compressed.size !== st.size ||
      cp.inode !== st.ino || cp.birthtimeMs !== st.birthtimeMs ||
      cp.mtimeMs !== st.mtimeMs || cp.ctimeMs !== st.ctimeMs ||
      cp.identity !== sha256Hex(`${st.ino}:${st.birthtimeMs}`).slice(0, 16);
  };
}

function inventory(roots: ShipRoot[], sinceMs: number, missingZstdStatePath?: string) {
  let compressedFiles = 0;
  let needsResume: ReturnType<typeof archiveResumeCheck> | undefined;
  const bytes = roots.flatMap(root => listJsonl(root.dir, root.kind === 'codex')).reduce((sum, path) => {
    const st = statSync(path);
    if (st.mtimeMs < sinceMs) {
      // Resumes bypass --since in shipOnce, but do not change the initial space projection.
      if (missingZstdStatePath && path.endsWith('.zst')) {
        needsResume ??= archiveResumeCheck(missingZstdStatePath);
        if (needsResume(path, st)) compressedFiles++;
      }
      return sum;
    }
    const { size } = st;
    if (!path.endsWith('.zst')) return sum + size;
    compressedFiles++;
    // -lv sums frame content sizes, including concatenated frames, without decompressing.
    const info = spawnSync('zstd', ['-lv', '--', path], { encoding: 'utf8', timeout: 30_000 });
    const decoded = info.status === 0 ? info.stdout.match(/^Decompressed Size:.*\((\d+) B\)/m)?.[1] : undefined;
    // Unknown frame size / unavailable CLI: conservatively budget 6x compressed bytes.
    return sum + (decoded === undefined ? size * 6 : Number(decoded));
  }, 0);
  return { bytes, compressedFiles };
}
export function inventoryBytes(roots: ShipRoot[], sinceMs: number) {
  return inventory(roots, sinceMs).bytes;
}
export async function checkSpace(ch: ClickHouse, bytes: number) {
  fixed(ch);
  const [disk] = await ch.queryJSON<{ free_space: string; keep_free_space: string; compressed: string; uncompressed: string }>(`SELECT free_space, keep_free_space,
    (SELECT sum(data_compressed_bytes) FROM system.parts WHERE database='tokenlayer' AND table='session_events' AND active) AS compressed,
    (SELECT sum(data_uncompressed_bytes) FROM system.parts WHERE database='tokenlayer' AND table='session_events' AND active) AS uncompressed
    FROM system.disks WHERE name='default'`);
  if (!disk || [disk.free_space, disk.keep_free_space, disk.compressed, disk.uncompressed].some(v => !/^\d+$/.test(String(v)))) throw Error('cannot measure hub data-volume headroom');
  const free = Number(disk.free_space), reserve = Number(disk.keep_free_space), compressed = Number(disk.compressed), uncompressed = Number(disk.uncompressed);
  // At >= 1 GiB active uncompressed data, projected = decoded inventory * max(observed ratio, 0.30) * 1.25.
  // The ratio floor limits compression credit; 25% covers merge/index overhead. Smaller samples use 2x.
  const factor = uncompressed >= 1024 ** 3 ? Math.max(compressed / uncompressed, 0.30) * 1.25 : 2;
  const projected = Math.ceil(bytes * factor);
  // ClickHouse 26.10 free_space excludes keep_free_space; add it back to count the 35 GiB floor once.
  const realFree = free + reserve;
  if (![free, reserve, realFree, compressed, uncompressed, projected].every(Number.isSafeInteger) || projected < 0 || realFree - projected < FREE_FLOOR) throw Error(spaceRefusal);
  return factor;
}
export class BackfillClient extends ClickHouse {
  override async insert(table: string, rows: readonly unknown[], token?: string) {
    // Serialized size also includes derived metadata and escaping, exceeding the source bytes.
    try {
      await checkSpace(this, Buffer.byteLength(JSON.stringify(rows)));
      return await super.insert(table, rows, token);
    } catch (error) {
      // The plain client has no retries. Preserve a fixed reason before shipOnce drops the code.
      if (error instanceof Error && 'code' in error && ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'].includes(String(error.code)))
        throw Error(unreachable);
      throw error;
    }
  }
}
if (import.meta.main) {
  installErrorHandlers();
  const args = process.argv.slice(2);
  const value = (flag: string) => { const i = args.indexOf(flag); return i < 0 ? undefined : args[i + 1]; };
  const since = value('--since'), rate = value('--rate-mb');
  const sinceMs = since ? Date.parse(since) : NaN, rateBytesPerSec = rate ? Number(rate) * 1024 ** 2 : NaN;
  if (!Number.isFinite(sinceMs)) throw Error('--since requires a valid date');
  if (!Number.isFinite(rateBytesPerSec) || rateBytesPerSec <= 0) throw Error('--rate-mb requires a finite positive number');
  const env = loadEnvFiles((process.env.TOKENLAYER_ENV_FILES ?? '~/.config/tokenlayer/ship.env:~/.config/tokenlayer/clickhouse.env').split(':'));
  if (!env.TOKENLAYER_MACHINE) throw Error('TOKENLAYER_MACHINE is required');
  const statePath = expandHome(env.TOKENLAYER_SHIP_STATE ?? join('~/.config/tokenlayer', 'backfill-state.json'));
  lockBackfill(statePath);
  const ch = new BackfillClient(ClickHouse.fromEnv(env).config);
  const roots: ShipRoot[] = [
    { kind: 'claude', dir: expandHome(env.TOKENLAYER_CLAUDE_DIR ?? '~/.claude/projects') },
    { kind: 'codex', dir: expandHome(env.TOKENLAYER_CODEX_DIR ?? '~/.codex/sessions') },
  ];
  const missingZstd = !Bun.which('zstd');
  const { bytes, compressedFiles } = inventory(roots, sinceMs, missingZstd ? statePath : undefined);
  if (compressedFiles && missingZstd) {
    writeErr(`Backfill requires zstd on PATH to read ${compressedFiles} compressed file${compressedFiles === 1 ? '' : 's'}.`);
    process.exit(1);
  }
  const factor = await checkSpace(ch, bytes);
  writeOut(`backfill inventory_bytes=${bytes} projected_bytes=${Math.ceil(bytes * factor)}; projected=ceil(decoded_inventory*(uncompressed>=1GiB?max(compressed/uncompressed,0.30)*1.25:2)); floor=35 GiB real free; real_free=free_space+keep_free_space`);
  await verifySessionSchema(ch);
  const result = await shipOnce({ machine: env.TOKENLAYER_MACHINE, roots, clickhouse: ch, statePath, sinceMs, rateBytesPerSec, log: writeErr }).catch(error => {
    if (!(error instanceof AggregateError)) throw error;
    // Child errors can contain paths and data. Emit only fixed descriptions and counts.
    const others = error.errors.filter(e => !(e instanceof Error &&
      e.message.endsWith('zstd decode failed (corrupt, truncated or unreadable stream)')));
    if (others.length === error.errors.length) throw error;
    writeErr('Backfill failed: corrupt, truncated or unreadable zstd archive.');
    if (others.length) writeErr(others.length + ' other file' + (others.length === 1 ? '' : 's') + ' also failed.');
    if (others.some(e => e instanceof Error && (e.name === 'StoreUnreachableError' || e.message.endsWith(unreachable))))
      writeErr(unreachable);
    if (others.some(e => e instanceof Error && e.message.endsWith(spaceRefusal)))
      writeErr('Backfill refused: projected free space below 35 GiB.');
    process.exit(1);
  });
  writeOut(`backfill files=${result.files} lines=${result.lines} bytes=${result.bytes}`);
}
