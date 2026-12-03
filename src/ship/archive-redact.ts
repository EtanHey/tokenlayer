// Redact high-confidence secrets inside a session line before it is archived (#81).
// Only JSON string tokens are rewritten, so every other byte, and the line's validity, stays.
// Ids, hashes, paths and token counts are untouched: unlike diagnostics, the archive keeps prose.
const MARK = "[redacted]";
const KEY = /^(?:password|passwd|passphrase|secret|clientsecret|apikey|xapikey|accesstoken|refreshtoken|idtoken|authtoken|sessiontoken|privatekey|authorization|proxyauthorization|cookie|setcookie|token)$/;
// `tokens`/`token_count`/`token_usage` are usage counts, so they do not send a line through redaction.
// A URL hint also matches JSON-escaped slashes, nested too (`:\/\/`, `:\\/\\/`); its user part excludes `:` so a run of colons stays linear.
const HINT = /pass|secret|api.?key|token(?!s|_(?:count|usage))|bearer|authoriz|cookie|private.?key|sk-|gh[pousr]_|github_pat_|xox|AKIA|AIza|ya29\.|glpat-|eyJ|:(?:\\*\/){2}[^\s/@":\\]+:[^\s/@"]+@/i;
const SHAPES: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, MARK],
  [/\b((?:proxy-)?authorization\\*["']?\s*[:=]\s*\\*["']?(?:(?:bearer|basic|token|digest)\s+)?)[^\s"'\\,]{8,}/gi, `$1${MARK}`],
  [/\b(bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi, `$1${MARK}`],
  [/\b(?:sk-ant-[\w-]{16,}|sk-(?:proj-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_\w{40,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[\w-]{35}|ya29\.[\w-]{20,}|glpat-[\w-]{20,}|eyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{10,})/g, MARK],
  // Each rule starts only where its run starts, so a long dotted or base64 run is scanned once, not per `\b`.
  [/(?<![a-z0-9+.-])([a-z][a-z0-9+.-]{0,30}:(?:\\?\/){2}[^\s/@:"'\\]+:)[^\s/@"']+@/gi, `$1${MARK}@`],
  [/(?<![\w.-])(?!1password)([\w.-]*(?:password|passwd|passphrase|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|private[_-]?key)\\*["']?\s*[:=]\s*\\*["']?)(?!\[redacted\])[^\s"'\\,;&]{6,}/gi, `$1${MARK}`],
];
const STRING = /"(?:[^"\\]|\\.)*"/g;
const norm = (k: string) => k.toLowerCase().replace(/[^a-z0-9]/g, "");
const decoder = new TextDecoder("utf-8", { fatal: true });
const COLON = /\s*:/y, SPACE = /\s*/y;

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
    COLON.lastIndex = end;
    if (COLON.test(line)) { key = value; keyEnd = COLON.lastIndex; continue; }
    // A string that directly follows `"key":` is that key's value.
    SPACE.lastIndex = keyEnd;
    const sensitive = keyEnd >= 0 && SPACE.test(line) && SPACE.lastIndex === at && KEY.test(norm(key));
    const next = sensitive && value && value !== MARK ? MARK : redactText(value);
    keyEnd = -1;
    if (next === value) continue;
    out += line.slice(copied, at) + JSON.stringify(next);
    copied = end;
  }
  // Nothing to rewrite in the strings: keep the line only if it really is JSON, else redact it as text.
  if (!copied) return parses(line) ? line : null;
  out += line.slice(copied);
  return parses(out) ? out : null;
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
