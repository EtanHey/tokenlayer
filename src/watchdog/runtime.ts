import { access, appendFile, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { initialState, TAILSCALE, Watchdog, type Result, type State } from './m4-hub';

/** Keep at most one rotated file plus the active file. Never log command output. */
export async function appendLog(path: string, row: Record<string, unknown>, limit = 3 * 1024 * 1024) {
  await mkdir(dirname(path), { recursive: true });
  const line = JSON.stringify(row) + '\n';
  if (Buffer.byteLength(line) > limit) throw new Error('watchdog log entry exceeds rotation limit');
  let size = 0;
  try { size = (await stat(path)).size; } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  if (size + Buffer.byteLength(line) > limit) await rename(path, path + '.1');
  await appendFile(path, line, { mode: 0o600 });
}
export async function loadState(path: string): Promise<State> {
  let text: string;
  try { text = await readFile(path, 'utf8'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return initialState();
    throw error;
  }
  const s = JSON.parse(text);
  const timestamp = (v: unknown) => v === null || (typeof v === 'number' && Number.isFinite(v) && v >= 0);
  if (s.version !== 1 || !timestamp(s.downSince) || !timestamp(s.lastRestart) || !Array.isArray(s.restarts)
    || !s.restarts.every((v: unknown) => v !== null && timestamp(v)) || typeof s.gaveUp !== 'boolean'
    || !(s.hubOfflineAlerted === undefined || typeof s.hubOfflineAlerted === 'boolean')
    || !(s.alerted === null || typeof s.alerted === 'string') || !(s.probes === null || typeof s.probes === 'string')) {
    throw new Error('invalid watchdog state; preserve file and investigate');
  }
  return s;
}
export async function saveState(path: string, state: State) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path + '.tmp', JSON.stringify(state) + '\n', { mode: 0o600 });
  await rename(path + '.tmp', path);
}
/** Fixed argv, no shell; bound every subprocess, including osascript and scutil. */
export async function runCommand(argv: string[], timeoutMs = 12_000): Promise<Result> {
  const proc = Bun.spawn(argv, { stdout: 'pipe', stderr: 'ignore', stdin: 'ignore' });
  const timer = setTimeout(() => proc.kill('SIGKILL'), timeoutMs);
  try {
    const [code, stdout] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
    return { code, stdout };
  } finally { clearTimeout(timer); }
}
/** Dated outbox line is durable; notifications contain only fixed diagnostic text. */
export async function alert(outbox: string, message: string, run = runCommand) {
  // Must already exist: do not create a misleading new outbox if the checkout is absent.
  const handle = await import('node:fs/promises').then(fs => fs.open(outbox, constants.O_WRONLY | constants.O_APPEND));
  try { await handle.appendFile(`\n- ${new Date().toISOString()} ${message}\n`); } finally { await handle.close(); }
  const result = await run(['/usr/bin/osascript', '-e', `display notification ${JSON.stringify(message)} with title "TokenLayer M4 watchdog"`]);
  if (result.code !== 0) throw new Error('watchdog notification failed (outbox written)');
}
export async function main() {
  if (process.platform !== 'darwin' || process.env.TOKENLAYER_WATCHDOG_HOME !== homedir()) throw new Error('watchdog is M4-user only');
  const home = homedir(), outbox = process.env.TOKENLAYER_WATCHDOG_OUTBOX;
  if (!outbox?.startsWith('/')) throw new Error('absolute watchdog outbox path required');
  const url = process.env.TOKENLAYER_WATCHDOG_HUB_URL, peer = process.env.TOKENLAYER_WATCHDOG_PEER;
  if (!url || !peer || !/^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(peer)) throw new Error('watchdog target required');
  const targetUrl = new URL(url);
  if (targetUrl.protocol !== 'https:' || targetUrl.username || targetUrl.password) throw new Error('invalid watchdog URL');
  const logPath = join(home, 'Library/Logs/tokenlayer/m4-hub-watchdog.jsonl');
  const statePath = join(home, 'Library/Application Support/tokenlayer/m4-hub-watchdog-state.json');
  const log = (row: Record<string, unknown>) => appendLog(logPath, row);
  try {
    await access(TAILSCALE, constants.X_OK); // Resolve the app executable explicitly, never use PATH.
    const watchdog = new Watchdog(await loadState(statePath), { run: runCommand, now: Date.now,
      sleep: ms => Bun.sleep(ms), log, save: state => saveState(statePath, state), alert: message => alert(outbox, message) }, TAILSCALE, { url, peer });
    while (true) { await watchdog.check(); await Bun.sleep(30_000); }
  } catch {
    try {
      await log({ at: new Date().toISOString(), event: 'fatal', reason: 'runtime failure; inspect state, paths and permissions' });
    } catch { /* Logging itself may have stopped the watchdog. Still alert. */ }
    await alert(outbox, 'BLOCKED M4 hub watchdog stopped; inspect state, paths and permissions');
    throw new Error('M4 watchdog stopped');
  }
}
if (import.meta.main) await main();
