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
const isKey = (k: unknown) => KEY.test(String(k).toLowerCase().replace(/[^a-z0-9]/g, ""));
const decoder = new TextDecoder("utf-8", { fatal: true });
const COLON = /\s*:\s*/y;

export function redactText(text: string): string {
  if (!HINT.test(text)) return text;
  for (const rule of SHAPES) text = typeof rule === "function" ? rule(text) : text.replace(...rule);
  return text;
}

function parse(text: string): unknown {
  try { return JSON.parse(text); } catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
  }
}

// Repeated regex alternation can silently stop matching on multi-megabyte strings.
function quoteEnd(line: string, i: number) {
  while (i < line.length && line[i] !== '"') i += line[i] === "\\" ? 2 : 1;
  return Math.min(i, line.length);
}

function redactJson(line: string): string {
  if (!HINT.test(line) && !line.includes("\\")) return line;
  // Only inspect structural bytes between quoted strings. Each array owns
  // its open blocks, keyed by field for records or null for plain strings.
  const track = /BEGIN|\\/.test(line);
  const stack: (Map<string | null, boolean> | null)[] = [];
  let field = "";
  let out = "", from = 0, secretAt = -1;
  for (let end = 0, at; (at = line.indexOf('"', end)) >= 0;) {
    if (track) for (const c of line.slice(end, at)) {
      if (c === "[" || c === "{") stack.push(c === "[" ? new Map() : null);
      else if (c === "]" || c === "}") stack.pop();
    }
    end = quoteEnd(line, at + 1) + 1;
    const value: string = JSON.parse(line.slice(at, end));
    COLON.lastIndex = end;
    if (COLON.test(line)) {
      field = value;
      if (isKey(value)) secretAt = COLON.lastIndex;
      continue;
    }
    const key = stack.at(-1) ? null : field;
    const blocks = stack.at(-1) ?? stack.at(-2);
    // redactText keeps prose on the opening line. Only continuations need a full mask.
    const hide = blocks?.has(key);
    if (blocks) for (const [, removed, edge] of value.matchAll(/(^-)?-----(BEGIN|END) [A-Z ]*PRIVATE KEY-----/g)) {
      // A deleted closing line can only end a block opened on a deleted line.
      if (edge === "BEGIN") blocks.set(key, !!removed);
      else if (!removed || blocks.get(key)) blocks.delete(key);
    }
    const next = hide || (at === secretAt && value) ? MARK : redactText(value);
    if (next === value) continue;
    out += line.slice(from, at) + JSON.stringify(next);
    from = end;
  }
  return out + line.slice(from);
}

function redactTorn(text: string) {
  // Match fields independently of earlier quotes. Leave the value's opening
  // quote available as a possible key start if this name isn't sensitive.
  const key = /("[^"]{1,128}")\s*:\s*(?=")/g;
  for (let pass = 0; pass < 4; pass++) {
    let out = "", from = 0, m;
    while ((m = key.exec(text))) {
      if (!isKey(parse(m[1]) ?? m[1])) continue;
      const at = key.lastIndex + 1;
      key.lastIndex = quoteEnd(text, at);
      if (at === key.lastIndex) continue;
      out += text.slice(from, at) + MARK;
      from = key.lastIndex;
    }
    // A key block can span multiple quoted pieces or expose another match.
    const next = redactText(out + text.slice(from));
    if (next === text) return text;
    text = next;
  }
  return MARK;
}

/** Return the line with secrets replaced, or the same Buffer when nothing changes. */
export function redactArchiveLine(raw: Buffer): Buffer {
  let line: string;
  try { line = decoder.decode(raw); } catch { return raw; }
  const eol = line.match(/\r?\n$/)?.[0] ?? "";
  try {
    // A field value may contain the start of a larger text match.
    const out = parse(line) === undefined
      ? redactTorn(redactText(line.replace(/\r?\n$/, ""))) + eol
      : redactJson(line);
    return out === line ? raw : Buffer.from(out);
  } catch {
    return Buffer.from(MARK + eol);
  }
}
