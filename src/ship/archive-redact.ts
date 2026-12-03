// Redact high-confidence secrets inside a session line before it is archived (#81).
// Only JSON string tokens are rewritten, so every other byte, and the line's validity, stays.
// Ids, hashes, paths and token counts are untouched: unlike diagnostics, the archive keeps prose.
const MARK = "[redacted]";
const KEY = /^(?:password|passwd|passphrase|pwd|secret|clientsecret|apikey|xapikey|accesstoken|refreshtoken|idtoken|authtoken|sessiontoken|privatekey|authorization|proxyauthorization|cookie|setcookie|token)$/;
const HINT = /pass|secret|api.?key|token|bearer|basic |authoriz|cookie|private key|sk-|gh[pousr]_|github_pat_|xox|AKIA|AIza|ya29\.|glpat-|eyJ|:\/\/[^\s/@"]+:[^\s/@"]+@|"pwd"/i;
const SHAPES: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, MARK],
  [/\b((?:proxy-)?authorization\\*["']?\s*[:=]\s*\\*["']?(?:(?:bearer|basic|token|digest)\s+)?)[^\s"'\\,]{8,}/gi, `$1${MARK}`],
  [/\b(bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi, `$1${MARK}`],
  [/\b(?:sk-ant-[\w-]{16,}|sk-(?:proj-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_\w{40,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[\w-]{35}|ya29\.[\w-]{20,}|glpat-[\w-]{20,}|eyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{10,})/g, MARK],
  [/\b([a-z][a-z0-9+.-]*:\/\/[^\s/@:"']+:)[^\s/@"']+@/gi, `$1${MARK}@`],
  [/\b(?!1password)([\w.-]*(?:password|passwd|passphrase|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|private[_-]?key)\\*["']?\s*[:=]\s*\\*["']?)(?!\[redacted\])[^\s"'\\,;&]{6,}/gi, `$1${MARK}`],
];
const STRING = /"(?:[^"\\]|\\.)*"/g;
const norm = (k: string) => k.toLowerCase().replace(/[^a-z0-9]/g, "");
const decoder = new TextDecoder("utf-8", { fatal: true });

export function redactText(text: string): string {
  if (!HINT.test(text)) return text;
  for (const [re, to] of SHAPES) text = text.replace(re, to);
  return text;
}

const parses = (s: string) => { try { JSON.parse(s); return true; } catch { return false; } };

/** Rewrite only the JSON string tokens that hold a secret; null when the line is not JSON text. */
function redactJson(line: string): string | null {
  let out = "", copied = 0, key = "", keyEnd = -1;
  for (const m of line.matchAll(STRING)) {
    const at = m.index!, end = at + m[0].length;
    let value: string;
    try { value = JSON.parse(m[0]); } catch { return null; }
    const colon = /^\s*:/.exec(line.slice(end, end + 64));
    if (colon) { key = value; keyEnd = end + colon[0].length; continue; }
    // A string that directly follows `"key":` is that key's value.
    const sensitive = keyEnd >= 0 && !line.slice(keyEnd, at).trim() && KEY.test(norm(key));
    const next = sensitive && value && value !== MARK ? MARK : redactText(value);
    keyEnd = -1;
    if (next === value) continue;
    out += line.slice(copied, at) + JSON.stringify(next);
    copied = end;
  }
  if (!copied) return /[}\]]$/.test(line.trimEnd()) ? line : null;
  out += line.slice(copied);
  return parses(out) ? out : parses(line) ? line : null;
}

/** Return the line with secrets replaced, or the same Buffer when nothing changes. */
export function redactArchiveLine(raw: Buffer): Buffer {
  let line: string;
  try { line = decoder.decode(raw); } catch { return raw; }
  if (!HINT.test(line)) return raw;
  // A torn or non-JSON line has no framing to keep: redact it as plain text.
  const out = redactJson(line) ?? redactText(line);
  return out === line ? raw : Buffer.from(out, "utf8");
}
