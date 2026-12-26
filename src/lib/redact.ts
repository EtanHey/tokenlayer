/**
 * The egress redaction choke point for logs, errors, rejects, usage.json and exports.
 * Ingest rows and their spool preserve exact text; redaction happens only at egress.
 * API keys, bearer/OAuth tokens, JWTs, private keys, auth-file JSON and email addresses are replaced
 * with REDACTED. `redactDeep` recurses through objects, arrays and strings; `redactText` covers free text,
 * including JSON (or escaped JSON) embedded in a string.
 */
export const REDACTED = "[redacted]";

// Match key families regardless of case/separators. Usage counters are metadata, not credentials.
const KEY_NAME = "[a-z_][\\w.-]*";
const ASSIGNMENT = new RegExp(String.raw`(?:(?<!\\)\\+[nrt]|(?<![\w.-]))(?:--(${KEY_NAME})(?:[ \t]+|(?:\\+t)+|=[ \t]*)|(${KEY_NAME})(?:\\*["'])?[ \t]*[=:][ \t]*)`, "gi");
const SENSITIVE_NAME = /password|passwd|passphrase|pwd|secret|token|key|auth|cookie|credential|session|bearer/i;
const normalizeKey = (k: string) => k.toLowerCase().replace(/[^a-z0-9]/g, "");
const withoutProductName = (text: string) => text.replace(/tokenlayer/gi, ' ');
const sensitiveKey = (key: string) => SENSITIVE_NAME.test(normalizeKey(withoutProductName(key))) && !/^(?:(?:input|output|total|cached|cachereadinput|cachecreationinput)tokens(?:details)?|tokencount|totaltokenusage|lasttokenusage|sessionid|parentsessionid|clientkeyhash|authtype)$/.test(normalizeKey(key));

/** Shell arguments can join quoted/unquoted segments and escape otherwise separating bytes. */
function shellArgumentEnd(text: string, start: number, wrapped = false): number {
  let quote = "";
  let i = start;
  for (; i < text.length; i++) {
    const ch = text[i];
    if (wrapped && ch === "'") return i + 1;
    if (ch === "\\" && quote !== "'") { i++; continue; }
    if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/[\s;&|<>()]/.test(ch)) break;
  }
  return Math.min(i, text.length);
}

/** Consume an entire quoted value, including escaped quotes at any JSON-string nesting depth. */
function valueEnd(text: string, start: number, line: boolean, wrapper: number, folded = false): { start: number; end: number } {
  function slashes(i: number) {
    while (text[i - 1] === "\\") i--;
    return i;
  }
  let open = start;
  while (text[open] === "\\") open++;
  const quote = text[open];
  if (!line && /["']/.test(quote)) {
    const depth = open - start;
    start = open + 1;
    for (let i = start; i < text.length; i++) {
      if (text[i] !== quote) continue;
      const end = slashes(i);
      // Quotes escaped inside the value have more slashes than its opening delimiter.
      if (i - end === depth) return { start, end };
    }
    return { start, end: text.length }; // Truncated secret: redact to end.
  }
  let end = start;
  const stop = /[\s"'&,;{}\]\\]/;
  if (!line && text.startsWith(REDACTED, start)) {
    const end = start + REDACTED.length;
    if (end === text.length || stop.test(text[end])) return { start, end };
  }
  const depth = wrapper - slashes(wrapper);
  while (end < text.length) {
    const ch = text[end];
    if (!line) {
      if (stop.test(ch)) break;
    } else if (/[\r\n]/.test(ch)) {
      const next = end + (text.startsWith("\r\n", end) ? 2 : 1);
      if (folded && /[ \t]/.test(text[next] ?? "")) { end = next; continue; }
      break;
    } else if (ch === text[wrapper] && /["']/.test(ch)) {
      const at = slashes(end);
      if (end - at === depth) return { start, end: at };
    }
    end++;
  }
  return { start, end };
}

/** Find the end of a JSON object or array without treating delimiters in strings as structure. */
function jsonContainerEnd(text: string, start: number): number {
  const closing: string[] = [];
  let quoted = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === "\\") i++;
      else if (ch === '"') quoted = false;
    } else if (ch === '"') quoted = true;
    else if (ch === "{" || ch === "[") closing.push(ch === "{" ? "}" : "]");
    else if (ch === "}" || ch === "]") {
      if (ch !== closing.pop()) break;
      if (!closing.length) return i + 1;
    }
  }
  return text.length; // An incomplete sensitive container can still contain opaque values.
}

// A private-use closing delimiter preserves the length, word boundaries and
// normalized context of REDACTED until the existing shape and tail rules finish.
const PENDING = "[redacted\uE000";
function redactAssignments(text: string, nesting = 0, finish = false): string {
  const parts: string[] = [];
  let copied = 0;
  // Walk JSON string tokens once, in step with assignments. Decode only a token containing an
  // assignment, so real encoded newlines are boundaries while literal backslash+n/r stays secret.
  // A local matcher keeps recursive decoding from changing the outer scan's cursor.
  const scan = finish ? /\[redacted\uE000/g : new RegExp(ASSIGNMENT);
  const strings = /"(?:[^"\\\r\n]|\\.)*"/g;
  const counter = /\d{1,9}(?=[ \r\n]|$)/y;
  const tabAfterDigits = /\d+\t[ \t]*/y;
  const scheme = /(["']?)(bearer|basic|token|digest|negotiate|ntlm|oauth|apikey|dpop)\1(?=[ \t])/iy;
  const gap = /(?:[ \t]|\\\r?\n)+/y;
  const field = new RegExp(ASSIGNMENT, "iy");
  function replace(start: number, end: number, mask = REDACTED) {
    parts.push(text.slice(copied, start), mask);
    copied = scan.lastIndex = end;
  }
  let string: RegExpExecArray | null | undefined, bad: RegExpExecArray | undefined;
  for (let match; (match = scan.exec(text));) {
    const { index, 0: prefix, 1: flag, 2: key } = match;
    if (!finish && !sensitiveKey(flag ?? key)) { // Rescan a flag's trailing tab escape or a backslashed key.
      const tab = prefix.search(/(?<!\\)(?:\\+t)+$/i);
      if (tab > 0) scan.lastIndex = index + tab;
      else if (prefix[0] === "\\") scan.lastIndex = index + prefix.search(/[^\\]/);
      continue;
    }
    while (string === undefined || (string && strings.lastIndex <= index)) string = strings.exec(text);
    if (string && string !== bad && string.index < index && scan.lastIndex < strings.lastIndex) {
      try {
        const decoded = JSON.parse(string[0]) as string;
        const safe = nesting < 32 ? redactAssignments(decoded, nesting + 1, finish) : REDACTED;
        replace(string.index, strings.lastIndex, JSON.stringify(safe));
        continue;
      } catch {
        // Keep scanning raw text without retrying this token at every assignment or mark.
        bad = string;
      }
    }
    // Only extend masks in the already sanitized text. Never skip an assignment
    // in the original scan or scan an unbounded quoted word just to discard it.
    if (finish) {
      gap.lastIndex = scan.lastIndex;
      while (gap.test(text)) {
        const next = scheme.lastIndex = field.lastIndex = gap.lastIndex;
        if (scheme.test(text)) {
          gap.lastIndex = scheme.lastIndex;
          continue;
        }
        const name = field.exec(text)?.[2];
        if (text[next] === "-" || (name && sensitiveKey(name))) break;
        const end = shellArgumentEnd(text, next, /-c '[^']*$/.test(text.slice(copied, index)));
        if (end > next) scan.lastIndex = end;
        break;
      }
      replace(index, scan.lastIndex);
      continue;
    }
    // Quoted object keys have JSON value boundaries; unquoted headers own folded lines.
    const colon = prefix.includes(":");
    const header = colon && !/["']/.test(prefix);
    let start = scan.lastIndex;
    let tabTailAt = 0;
    // Steer prints a short, space-delimited integer. A tab can be part of an opaque value.
    if (/^credentials=$/i.test(prefix)) {
      counter.lastIndex = tabAfterDigits.lastIndex = start;
      if (counter.test(text)) continue;
      if (tabAfterDigits.test(text)) tabTailAt = tabAfterDigits.lastIndex;
    }
    if (colon && prefix.includes('"')) {
      while (text[start] && /[ \t\r\n]/.test(text[start])) start++;
      if (text[start] === "{" || text[start] === "[") {
        replace(start, jsonContainerEnd(text, start), JSON.stringify(REDACTED));
        continue;
      }
    }
    // An empty header can put its entire value on the following, unindented line.
    if (header && /[\r\n]/.test(text[start] ?? "")) {
      const next = start + (text.startsWith("\r\n", start) ? 2 : 1);
      if (text[next] && !/\s/.test(text[next])) start = next;
    }
    const equals = prefix.includes("=");
    const env = !!key && equals && /^[ \t]*(?:export[ \t]+)?$/.test(text.slice(text.lastIndexOf("\n", index - 1) + 1, index));
    const span = tabTailAt || flag || (!env && equals && !/[?&]/.test(text[index - 1] ?? ""))
      ? { start, end: shellArgumentEnd(text, tabTailAt || start) }
      : valueEnd(text, start, header || env, index - 1, header);
    // A shell word may cross physical lines inside quotes or after a backslash.
    if (env) span.end = Math.max(span.end, shellArgumentEnd(text, start));
    if (span.end <= span.start) continue;
    scheme.lastIndex = start;
    const mark = flag && !/-(type|scheme)$/i.test(flag) && scheme.test(text);
    replace(span.start, span.end, mark ? PENDING : REDACTED);
  }
  return copied ? parts.join("") + text.slice(copied) : text;
}

// With no closing marker, every later opening would scan the same suffix.
const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g;
// Keep all slashes before an escape in place. Only its final slash needs to match.
const RULES: [RegExp, string][] = [
  [/(\\(?:[nrtbf]|u[0-9a-fA-F]{4})|\b)(bearer\s+)[\w.~+/=-]{8,}/gi, `$1$2${REDACTED}`],
  [/(\\(?:[nrtbf]|u[0-9a-fA-F]{4})|\b)(Basic\s+)[A-Za-z0-9+/]{16,}={0,2}/g, `$1$2${REDACTED}`],
  // Check the scheme backwards once per separator, even for long runs of dots and pluses.
  [/:(?<=\b[a-z][a-z0-9+.-]*:)\/\/[^\s/@:]*:[^\s/@]*@/gi, `://${REDACTED}@`],
  [
    /(\\(?:[nrtbf]|u[0-9a-fA-F]{4})|\b)(?:sk-[\w-]{8,}|sk_(?:live|test)_[A-Za-z0-9]{8,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|glpat-[\w-]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[\w-]{30,}|ya29\.[\w-]{10,})/g,
    `$1${REDACTED}`,
  ],
  [/(\\(?:[nrtbf]|u[0-9a-fA-F]{4})|\b)1\/\/0[\w-]{20,}/g, `$1${REDACTED}`],
];

/** Defense in depth for opaque tails near a sensitive name; never a global entropy scrub. */
function redactTails(text: string): string {
  return text.replace(/[\w+/-]{24,}={0,2}/g, (run, at: number) => {
    const before = text.slice(Math.max(0, at - 64), at);
    const after = text.slice(at + run.length, at + run.length + 64);
    const nearby = normalizeKey(withoutProductName(`${before} ${after}`));
    if (!SENSITIVE_NAME.test(nearby)) return run;
    // Keep identifiable paths, git hashes, UUIDs and numbers even near sensitive prose.
    if (/^[0-9]+$/.test(run) || /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(run)
      || (/^[0-9a-f]{40,64}$/i.test(run) && /\b(?:git|sha|sha1|sha256|commit|hash)[\s:=_-]*$/i.test(before))
      || (/^\//.test(run) && /\b(?:path|file|cwd|docs)[\s:=]*$/i.test(before)) || /[\\/]/.test(text[at - 1] ?? "")) return run;
    const classes = [/[a-z]/, /[A-Z]/, /[0-9]/].filter((re) => re.test(run)).length;
    const counts = new Map<string, number>();
    for (const ch of run) counts.set(ch, (counts.get(ch) ?? 0) + 1);
    let entropy = 0;
    for (const count of counts.values()) { const p = count / run.length; entropy -= p * Math.log2(p); }
    return entropy >= (/^[0-9a-f]+$/i.test(run) ? 3 : classes < 2 ? 4.2 : 3.5) ? REDACTED : run;
  });
}

function redact(text: string, tails: boolean): string {
  // Recognize the entire PEM block before a header assignment can consume its opening line.
  let out = redactAssignments(text.replace(PRIVATE_KEY, (block, end) => end ? REDACTED : block));
  for (const [re, replacement] of RULES) out = out.replace(re, replacement);
  // All starts in a failed header share its next dot. Leave that whole header intact.
  out = out.replace(/(\\(?:[nrtbf]|u[0-9a-fA-F]{4})|\b)eyJ[\w-]{5,}(\.[\w-]{5,}\.[\w-]{5,})?/g,
    (run, prefix, tail) => tail ? prefix + REDACTED : run);
  // Skip long failed local parts in one match. Short words need no callback,
  // and requiring a left boundary would miss adjacent addresses.
  if (out.includes("@")) out = out.replace(/[\w.%+-]+(@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,})|[\w.%+-]{24,}/gi,
    (word, domain) => domain ? REDACTED : word);
  if (tails) out = redactTails(out);
  return out.includes(PENDING) ? redactAssignments(out, 0, true) : out;
}

/** Shape/assignment redaction for a locally verified file-receipt path only. */
export function redactVerifiedFilePath(text: string): string {
  return redact(text, false);
}

export function redactText(text: string): string {
  return redact(text, true);
}

export function redactDeep(value: unknown, opts: { extraKeys?: readonly string[] } = {}): unknown {
  const extra = new Set((opts.extraKeys ?? []).map(normalizeKey));
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return redactText(v);
    if (Array.isArray(v)) return v.map(walk);
    if (!v || typeof v !== "object") return v;
    const out: Record<string, unknown> = {};
    for (const [k, inner] of Object.entries(v as Record<string, unknown>)) {
      const key = normalizeKey(k);
      const secret = sensitiveKey(k) || extra.has(key);
      out[redactText(k)] = secret && inner !== "" && inner !== null && (typeof inner === "string" || typeof inner === "object") ? REDACTED : walk(inner);
    }
    return out;
  };
  return walk(value);
}
