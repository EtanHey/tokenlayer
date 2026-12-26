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
const norm = (k: string) => k.toLowerCase().replace(/[^a-z0-9]/g, "");
const decoder = new TextDecoder("utf-8", { fatal: true });
const COLON = /\s*:/y, SPACE = /\s*/y;

export function redactText(text: string): string {
  if (!HINT.test(text)) return text;
  for (const [re, to] of SHAPES) text = text.replace(re, to);
  return text;
}

/** Rewrite only JSON strings that hold a secret. The caller handles malformed lines as text. */
function redactJson(line: string): string | null {
  let out = "", copied = 0, key = "", keyEnd = -1;
  // A repeated regex alternation can silently stop matching on multi-megabyte strings.
  // Visit every opening quote and skip exactly one code unit after each backslash.
  for (let end = 0; end < line.length;) {
    const at = line.indexOf('"', end);
    if (at < 0) break;
    end = at + 1;
    while (end < line.length && line[end] !== '"') end += line[end] === "\\" ? 2 : 1;
    if (end >= line.length) return null;
    end++;
    const value: string = JSON.parse(line.slice(at, end));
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
  out += line.slice(copied);
  try { JSON.parse(out); } catch (error) {
    // A complete scan can still be prose with quoted fragments. If we found
    // a secret before the record tore, the text fallback must hide it too.
    if (copied || !(error instanceof SyntaxError)) return null;
    return redactText(line);
  }
  return out;
}

/** Return the line with secrets replaced, or the same Buffer when nothing changes. */
export function redactArchiveLine(raw: Buffer): Buffer {
  let line: string;
  try { line = decoder.decode(raw); } catch { return raw; }
  // Escapes can hide the hint itself, including inside a key.
  const hinted = HINT.test(line);
  if (!hinted && !line.includes("\\")) return raw;
  let out: string | null;
  try { out = redactJson(line); } catch { out = null; }
  if (out === null) {
    // A backslash alone is no reason to erase non-JSON text. Check the
    // original independently so a failed scan of valid JSON still masks.
    if (!hinted) {
      try { JSON.parse(line); } catch (error) {
        if (error instanceof SyntaxError) return raw;
      }
    }
    out = redactText(line);
    // Plain-text rules can miss short JSON values.
    if (out === line) out = MARK + (line.match(/\r?\n$/)?.[0] ?? "");
  }
  return out === line ? raw : Buffer.from(out, "utf8");
}
