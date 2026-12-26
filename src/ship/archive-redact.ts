// Redact high-confidence secrets inside a session line before it is archived (#81).
// In valid JSON only string values are rewritten, so every other byte stays.
// Ids, hashes, paths and token counts are untouched: unlike diagnostics, the archive keeps prose.
const MARK = "[redacted]";
const KEY = /^(?:password|passwd|passphrase|secret|clientsecret|apikey|xapikey|accesstoken|refreshtoken|idtoken|authtoken|sessiontoken|privatekey|authorization|proxyauthorization|cookie|setcookie|token)$/;
// `tokens`/`token_count`/`token_usage` are usage counts, so they do not send a line through redaction.
// A URL hint also matches JSON-escaped slashes, nested too (`:\/\/`, `:\\/\\/`); its user part excludes `:` so a run of colons stays linear.
const HINT = /pass|secret|api.?key|token(?!s|_(?:count|usage))|bearer|authoriz|cookie|private.?key|sk-|gh[pousr]_|github_pat_|xox|AKIA|AIza|ya29\.|glpat-|eyJ|:(?:\\*\/){2}[^\s/@":\\]+:[^\s/@"]+@/i;
const SHAPES: ([RegExp, string] | ((text: string) => string))[] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, MARK],
  [/\b((?:proxy-)?authorization\\*["']?\s*[:=]\s*\\*["']?(?:(?:bearer|basic|token|digest)\s+)?)[^\s"'\\,]{8,}/gi, `$1${MARK}`],
  [/\b(bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi, `$1${MARK}`],
  // Keep header rules first. Consume even a failed JWT header once: all eyJ- starts inside it share the next dot.
  text => text.replace(/\beyJ[\w-]{10,}(\.eyJ[\w-]{10,}\.[\w-]{10,})?/g, (run, tail) => tail ? MARK : run),
  [/\b(?:sk-ant-[\w-]{16,}|sk-(?:proj-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_\w{40,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[\w-]{35}|ya29\.[\w-]{20,}|glpat-[\w-]{20,})/g, MARK],
  // Each rule starts only where its run starts, so a long dotted or base64 run is scanned once, not per `\b`.
  [/(?<![a-z0-9+.-])([a-z][a-z0-9+.-]{0,30}:(?:\\?\/){2}[^\s/@:"'\\]+:)[^\s/@"']+@/gi, `$1${MARK}@`],
  [/(?<![\w.-])(?!1password)([\w.-]*(?:password|passwd|passphrase|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|private[_-]?key)\\*["']?\s*[:=]\s*\\*["']?)(?!\[redacted\])[^\s"'\\,;&]{6,}/gi, `$1${MARK}`],
];
const norm = (k: string) => k.toLowerCase().replace(/[^a-z0-9]/g, "");
const decoder = new TextDecoder("utf-8", { fatal: true });
const COLON = /\s*:/y, SPACE = /\s*/y;

export function redactText(text: string): string {
  if (!HINT.test(text)) return text;
  for (const rule of SHAPES) text = typeof rule === "function" ? rule(text) : text.replace(...rule);
  return text;
}

function parse(text: string): unknown {
  try { return JSON.parse(text); } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return undefined;
  }
}

const ending = (s: string) => s.match(/\r?\n$/)?.[0] ?? "";

/** Redact readable strings even when the surrounding record is torn. */
function redactJson(line: string): string {
  let out = "", copied = 0, key = "", keyEnd = -1;
  // A repeated regex alternation can silently stop matching on multi-megabyte strings.
  // Visit every opening quote and skip exactly one code unit after each backslash.
  for (let end = 0; end < line.length;) {
    const at = line.indexOf('"', end);
    if (at < 0) break;
    end = at + 1;
    while (end < line.length && line[end] !== '"') end += line[end] === "\\" ? 2 : 1;
    const closed = end < line.length;
    end = closed ? end + 1 : line.length;
    const piece = line.slice(at, end);
    const value = closed ? parse(piece) : undefined;
    // A string that directly follows `"key":` is that key's value.
    SPACE.lastIndex = keyEnd;
    const sensitive = keyEnd >= 0 && SPACE.test(line) && SPACE.lastIndex === at && KEY.test(norm(key));
    keyEnd = -1;
    let replacement: string;
    if (typeof value === "string") {
      COLON.lastIndex = end;
      if (!sensitive && COLON.test(line)) { key = value; keyEnd = COLON.lastIndex; continue; }
      const next = sensitive && value ? MARK : redactText(value);
      if (next === value) continue;
      replacement = JSON.stringify(next);
    } else {
      // Keep malformed escapes literal and never invent a missing closing quote.
      replacement = sensitive ? '"' + MARK + (closed ? '"' : ending(piece)) : redactText(piece);
      if (replacement === piece) continue;
    }
    out += line.slice(copied, at) + replacement;
    copied = end;
  }
  out += line.slice(copied);
  // Check the original: a replacement may itself have repaired malformed JSON.
  return parse(line) === undefined ? redactText(out) : out;
}

/** Return the line with secrets replaced, or the same Buffer when nothing changes. */
export function redactArchiveLine(raw: Buffer): Buffer {
  let line: string;
  try { line = decoder.decode(raw); } catch { return raw; }
  // Escapes can hide the hint itself, including inside a key.
  try {
    if (!HINT.test(line) && !line.includes("\\")) return raw;
    const out = redactJson(line);
    return out === line ? raw : Buffer.from(out, "utf8");
  } catch {
    return Buffer.from(MARK + ending(line));
  }
}
