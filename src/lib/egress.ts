import { redactText, redactVerifiedFilePath } from './redact';
import type { BackfillResult } from '../usage-daily/backfill';
import { closeSync, lstatSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, dirname, isAbsolute } from 'node:path';

// Keep values private and append registrations so overridden startup-file values are safe too.
const secretForms = new Set<string>();
let exactPattern: RegExp | undefined;
export function registerSecrets(env: Record<string, string | undefined>): void {
  for (const [name, value] of Object.entries(env)) {
    if (!/(^|_)(password|secret|token|key|auth)(_|$)/i.test(name) || !value) continue;
    const encoded = encodeURIComponent(value);
    for (const form of [value, encoded, encoded.replace(/%[0-9A-F]{2}/g, v => v.toLowerCase()),
      new URLSearchParams({ v: value }).toString().slice(2),
      Buffer.from(value).toString('base64'), Buffer.from(value).toString('base64url')]) secretForms.add(form);
  }
  exactPattern = secretForms.size ? new RegExp([...secretForms].sort((a, b) => b.length - a.length)
    .map(v => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g') : undefined;
}
registerSecrets(process.env);
export function sanitizeOutput(text: string): string {
  return redactText(exactPattern ? text.replace(exactPattern, '[redacted]') : text);
}

/** The owner's command that signs an account in. Its path is long enough for the redactor to take it for a token. */
export const SIGNIN = '~/Gits/tokenlayer/scripts/signin';
/** Sanitize, but let that command and these exact account addresses through. The caller has checked them with accountEmail. */
export function sanitizeNaming(text: string, addresses: string[]): string {
  // Registered secrets go first, so one that contains an address is still removed whole.
  let out = text.replace(/[\uE000-\uF8FF]/g, '');
  if (exactPattern) out = out.replace(exactPattern, '[redacted]');
  // Private-use characters stand in for the kept texts while everything around them is redacted.
  const named = [SIGNIN, ...addresses].filter(Boolean).slice(0, 0x1000);
  named.forEach((address, i) => { out = out.replaceAll(address, String.fromCharCode(0xE000 + i)); });
  return sanitizeOutput(out).replace(/[\uE000-\uF8FF]/g, c => named[c.charCodeAt(0) - 0xE000] ?? '');
}

/** The owner's own sign-in screen (scripts/signin): the only place that prints account addresses to a terminal. */
export function writeSignin(text: string, addresses: string[] = []): void {
  process.stdout.write(sanitizeNaming(text, addresses) + '\n');
}
/** Claude's sign-in page for that screen. Its one-time state and challenge would be redacted, and are no use without the owner. */
export function writeSigninLink(url: string): void {
  if (!/^https:\/\/claude\.(ai|com)\/[\x21-\x7e]*$/.test(url) || (exactPattern && url.replace(exactPattern, '') !== url)) throw Error('unexpected sign-in link');
  process.stdout.write(url + '\n');
}
/** The same screen, already sanitized by the same command on the M1, shown on the M4. */
export function relaySignin(bytes: Uint8Array): void {
  process.stdout.write(bytes);
}

/** Sanitize output copies only. Never use these helpers on archive/ingest data. */
export function formatError(error: unknown): string {
  return sanitizeOutput(error instanceof Error ? error.stack ?? error.message : String(error));
}
export function writeOut(message: string): void {
  process.stdout.write(sanitizeOutput(message) + '\n');
}

// Keep numeric sessions and reasoning_tokens out of the text assignment matcher.
export function writeBackfillReport(report: BackfillResult): void {
  process.stdout.write(JSON.stringify(report, (_key, value: unknown) =>
    typeof value === 'string' ? sanitizeOutput(value) : value, 2) + '\n');
}

export type ReadCostReceipt = {
  model: string;
  route: "subscription" | "metered" | "mixed" | "unknown";
  route_basis: { oauth: number; api_key: number; other: number; window_days: number; last_ts: string | null };
  tokens_per_image: number | null;
  tokens_per_image_basis: { sessions: number; images: number; requests: number; tokens: number; source: "proxy_usage sessions" } | null;
  usd_per_image: number | null;
  weekly_pct_per_mtok: null;
  weekly_basis: null;
  notes: string[];
};

/** The read-cost wire schema includes numeric counters named like credentials.
 * Sanitize string values before serialization so those counters keep their types.
 */
export function writeReadCostReceipt(receipt: ReadCostReceipt): void {
  process.stdout.write(JSON.stringify(receipt, (_key, value: unknown) =>
    typeof value === 'string' ? sanitizeOutput(value) : value) + '\n');
}

export function writeErr(message: unknown): void {
  process.stderr.write(formatError(message) + '\n');
}
/** Install before initialization, including startup awaits. Fatal failures stay fatal. */
export function installErrorHandlers(): void {
  const fatal = (error: unknown) => { writeErr(error); process.exit(1); };
  process.on('uncaughtException', fatal);
  process.on('unhandledRejection', fatal);
}

export function hashFile(file: string): string {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(256 * 1024);
  const fd = openSync(file, 'r');
  try {
    let n;
    while ((n = readSync(fd, buffer, 0, buffer.length, null))) hash.update(buffer.subarray(0, n));
    return hash.digest('hex');
  } finally { closeSync(fd); }
}

/** Only a hash-verified local restore bundle can use the structured path channel.
 * Remote diagnostics always use writeOut/writeErr and the unchanged opaque guard.
 * Shape/assignment and registered-secret stripping still apply to this path.
 */
export function writeVerifiedRestoreReceipt(receipt: {
  file: string; sha256: string; bytes: number; rows: number;
  scope: string; sourceComplete: string; redactedLines: number; byteExact: boolean;
}): void {
  const { file, sha256, bytes, rows, scope, sourceComplete, redactedLines, byteExact } = receipt;
  if (!isAbsolute(file) || /[\r\n\x00]/.test(file) || basename(file) !== 'session.jsonl'
    || !/^restore-[A-Za-z0-9]{6}$/.test(basename(dirname(file)))
    || !/^[a-f0-9]{64}$/.test(sha256) || !Number.isSafeInteger(bytes) || bytes < 0
    || !Number.isSafeInteger(redactedLines) || redactedLines < 0 || redactedLines > rows || byteExact !== (redactedLines === 0)
    || !Number.isSafeInteger(rows) || rows < 1 || scope !== 'archived-contiguous-prefix' || sourceComplete !== 'unknown') {
    throw new Error('invalid structured restore receipt');
  }
  const stat = lstatSync(file);
  if (!stat.isFile() || (stat.mode & 0o777) !== 0o600 || stat.size !== bytes || realpathSync(file) !== file) {
    throw new Error('invalid structured restore file');
  }
  const privateReceipt = JSON.parse(readFileSync(dirname(file) + '/receipt.json', 'utf8'));
  for (const key of ['file', 'sha256', 'bytes', 'rows', 'scope', 'sourceComplete', 'redactedLines', 'byteExact'] as const) {
    if (privateReceipt[key] !== receipt[key]) throw new Error('restore receipt mismatch');
  }
  if (hashFile(file) !== sha256) throw new Error('restore file hash mismatch');
  const safePath = redactVerifiedFilePath(exactPattern ? file.replace(exactPattern, '[redacted]') : file);
  const summary = `${redactedLines} redacted line${redactedLines === 1 ? '' : 's'}, ${byteExact ? 'byte-exact archived prefix' : 'file is not byte-exact'}`;
  process.stdout.write(`file=${safePath}\n` + sanitizeOutput(`sha256=${sha256}\nbytes=${bytes}\nrows=${rows}\nscope=${scope}\nsourceComplete=${sourceComplete}\n${summary}`) + '\n');
}

/** Narrow machine-data channel for the dashboard's sign-in reveal and meter comparison. Its source is sent to the
 * quota-source Mac and writes only to the SSH pipe consumed by the dashboard, never its diagnostic logger. Keep it
 * self-contained; the remote program has no module loader for this repo. Identity is neither registered nor logged. */
export function writeIdentityWireReply(value: unknown, mode: 'email' | 'proof' = 'email'): void {
  if (mode === 'proof') {
    const proof = typeof value === 'string' && /^[a-f0-9]{32}$/.test(value) ? value : null;
    process.stdout.write(JSON.stringify({proof}));
    return;
  }
  const email = typeof value === 'string' && value.length <= 254 && /^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(value) ? value : null;
  process.stdout.write(JSON.stringify({email}));
}
