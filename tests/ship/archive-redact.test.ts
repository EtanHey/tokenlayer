import { expect, test } from "bun:test";
import { redactArchiveLine, redactText } from "../../src/ship/archive-redact";
import { FIXTURE_HOME, recentDay } from "../support/recent-day";

// Invented fixtures only: none of these is a real credential.
const bearer = "SYNTHETICarchiveToken0123456789";
// Built from parts so no literal looks like a credential to the publication guard.
const apiKey = ["sk", "ant-api03-SYNTHETICfake01234567890123456789"].join("-");
const ghToken = ["ghp", "SYNTHETICfakeSYNTHETICfake0123456789"].join("_");
const pemLine = (edge: string) => `-----${edge} ${"PRIVATE"} KEY-----`;
const pem = `${pemLine("BEGIN")}\nSYNTHETICpemBody0123456789\n${pemLine("END")}`;
const word = "paperorchid42";
const red = (s: string) => redactArchiveLine(Buffer.from(s)).toString("utf8");

const claude = JSON.stringify({
  type: "user", sessionId: "6f1c2b9e-1d2a-4c3b-9e8f-0a1b2c3d4e5f", cwd: `${FIXTURE_HOME}/Gits/tokenlayer/.worktrees/lane`,
  uuid: "0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0", message: { role: "user", content: [{
    type: "tool_result", tool_use_id: "toolu_01ABCDEFGHIJKLMNOPQRSTUV",
    content: `curl -H "Authorization: Bearer ${bearer}" https://api.example.invalid\nANTHROPIC_API_KEY=${apiKey}\n${pem}\ngit remote: https://bot:${word}@example.invalid/x.git`,
  }] },
}) + "\n";
const codex = JSON.stringify({
  timestamp: `${recentDay(1)}T10:00:00.000Z`, type: "response_item",
  payload: { type: "function_call_output", call_id: "call_ABCDEFGHIJKLMNOP", output: `{"output":"export GITHUB_TOKEN=${ghToken}\\npassword: ${word}","metadata":{"exit_code":0}}` },
}) + "\n";
const kiro = JSON.stringify({ payload: { type: "tool_result", content: `Authorization: Bearer ${bearer}` } });

test("Claude, Codex and Kiro lines keep no planted secret and stay valid JSON", () => {
  for (const [line, secrets] of [[claude, [bearer, apiKey, "SYNTHETICpemBody", word]], [codex, [ghToken, word]], [kiro, [bearer]]] as const) {
    const out = red(line);
    for (const s of secrets) expect(out).not.toContain(s);
    expect(out).toContain("[redacted]");
    expect(() => JSON.parse(out)).not.toThrow();
  }
});

test("everything outside the secrets is unchanged: ids, paths, hashes, framing and line ending", () => {
  const a = JSON.parse(claude), b = JSON.parse(red(claude));
  for (const k of ["type", "sessionId", "cwd", "uuid"]) expect(b[k]).toBe(a[k]);
  expect(b.message.content[0].tool_use_id).toBe(a.message.content[0].tool_use_id);
  expect(red(claude).endsWith("}\n")).toBe(true);
  expect(red(codex).startsWith(`{"timestamp":"${recentDay(1)}T10:00:00.000Z","type":"response_item","payload":{"type":"function_call_output","call_id":"call_ABCDEFGHIJKLMNOP","output":`)).toBe(true);
});

test("sensitive JSON keys are replaced whole; token counts and usage are not", () => {
  const line = JSON.stringify({ config: { password: word, api_key: "short1", Authorization: `Basic ${word}`, cookie: "a=b" }, note: "ok" });
  const out = JSON.parse(red(line));
  expect(out.config).toEqual({ password: "[redacted]", api_key: "[redacted]", Authorization: "[redacted]", cookie: "[redacted]" });
  expect(out.note).toBe("ok");
});

test("prose about 1Password is not a password assignment", () => {
  const line = Buffer.from(JSON.stringify({ text: "1Password: unlock with Touch ID, then retry" }));
  expect(redactArchiveLine(line)).toBe(line);
});

test("a Codex token_count line is returned as the same bytes", () => {
  const line = Buffer.from(JSON.stringify({ timestamp: `${recentDay(1)}T10:00:00.000Z`, type: "event_msg", payload: { type: "token_count", info: {
    total_token_usage: { input_tokens: 1200, cached_input_tokens: 800, output_tokens: 90, reasoning_output_tokens: 40, total_tokens: 1290 },
    last_token_usage: { input_tokens: 12, cached_input_tokens: 8, output_tokens: 9, reasoning_output_tokens: 4, total_tokens: 21 },
    model_context_window: 258400 }, rate_limits: { primary: { used_percent: 4, window_minutes: 300 } } } }) + "\n");
  expect(redactArchiveLine(line)).toBe(line);
});

test("invalid UTF-8 and secret-free lines come back as the same Buffer", () => {
  for (const b of [Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x7d]), Buffer.from('{"type":"user","text":"hello"}\n'), Buffer.from("plain text, no secret\n")])
    expect(redactArchiveLine(b)).toBe(b);
});

test("a torn or non-JSON line is redacted as plain text", () => {
  for (const line of [`not json Authorization: Bearer ${bearer}`, `{"broken": "Authorization: Bearer ${bearer} more\n`, `{"a":"\\q Bearer ${bearer} ${apiKey}"}`]) {
    const out = red(line);
    expect(out).not.toContain(bearer);
    expect(out).not.toContain(apiKey);
  }
});

test("redaction is stable: a second pass changes nothing", () => {
  for (const line of [claude, codex, kiro]) expect(red(red(line))).toBe(red(line));
});

test("redacts before, inside and after a multi-megabyte JSON string", () => {
  const pad = "x".repeat(8 * 1024 * 1024);
  const line = JSON.stringify({ password: word, before: ghToken, text: pad + " " + apiKey, after: ghToken, cookie: word });
  const expected = JSON.stringify({ password: "[redacted]", before: "[redacted]", text: pad + " [redacted]", after: "[redacted]", cookie: "[redacted]" });
  expect(red(line) === expected).toBe(true);
});

test("redacts a long escape-filled value under an escaped key", () => {
  const value = '\\"'.repeat(2 * 1024 * 1024) + word;
  const line = '{"pa\\u0073sword":' + JSON.stringify(value) + ',"tail":"😀"}\n';
  expect(red(line) === '{"pa\\u0073sword":"[redacted]","tail":"😀"}\n').toBe(true);
});

test("torn lines and prose with nothing to hide keep the original Buffer", () => {
  for (const line of ['{"note":"unfinished\\', '{"note":"\\q"}', '{"text":"the token budget for this ta{"type":"user"}\n',
    'a 5" screen and a password prompt\n', '{"text":"Bearer [redacted]\n']) {
    const raw = Buffer.from(line);
    expect(redactArchiveLine(raw) === raw).toBe(true);
  }
});

test("torn and malformed values keep their surroundings and stay redacted on a second pass", () => {
  for (const [line, expected] of [
    ['{"cookie":"abc\\\r\n', '{"cookie":"[redacted]\r\n'],
    ['{"cookie":"abc","keep":1', '{"cookie":"[redacted]","keep":1'],
    ['{"pa\\u0073sword":"abc"', '{"pa\\u0073sword":"[redacted]"'],
    ['{"cookie":"a\\q","keep":1}', '{"cookie":"[redacted]","keep":1}'],
    ['{"text":"password=' + "q".repeat(10) + ' ta\n', '{"text":"password=[redacted] ta\n'],
    ['{"text":"\\q Bearer ' + bearer + '"}', '{"text":"\\q Bearer [redacted]"}'],
    ['{"text":"Bearer ' + bearer + '\n', '{"text":"Bearer [redacted]\n'],
    ['prefix "ok" Bearer ' + bearer + '\n', 'prefix "ok" Bearer [redacted]\n'],
  ]) {
    const once = red(line);
    expect(once === expected).toBe(true);
    expect(red(once) === once).toBe(true);
  }
});

test("archive hides key blocks across array entries and stops at the array boundary", () => {
  const mark = "[redacted]";
  for (const prefix of ["", "+", "-", " "]) {
    const [begin, body, end] = pem.split("\n").map(s => prefix + s);
    const lines = ["before", begin, body, "", end, "after"];
    const input = { groups: [lines, [begin, body], ["keep"]], note: "ok" };
    const hidden = ["before", prefix + mark, mark, mark, mark, "after"];
    const expected = { groups: [hidden, [prefix + mark, mark], ["keep"]], note: "ok" };
    expect(red(JSON.stringify(input)) === JSON.stringify(expected)).toBe(true);
    const rows = (values: string[]) => values.map((line, i) => ({ i, line, kind: "context" }));
    expect(red(JSON.stringify(rows(lines))) === JSON.stringify(rows(hidden))).toBe(true);
  }
});

test("archive preserves prose around a complete key inside a record", () => {
  const rows = (text: string) => JSON.stringify([{ text: `before ${text} after` }, { text: "keep" }]);
  expect(red(rows(pem)) === rows("[redacted]")).toBe(true);
});

test("archive hides both versions when a diff shares the opening line", () => {
  const end = pemLine("END"), mark = "[redacted]";
  const lines = [" " + pemLine("BEGIN"), "-" + word, "-" + end, "\\ No newline at end of file",
    "+" + word, "+" + end, "keep"];
  expect(red(JSON.stringify(lines)) === JSON.stringify([" " + mark, mark, mark, mark, mark, mark, "keep"])).toBe(true);
});

test("archive tracks decoded array markers and keeps sibling values intact", () => {
  const b = pemLine("BEGIN"), e = pemLine("END"), mark = "[redacted]";
  const raw = JSON.stringify([b, word, e + b, word, e, "keep", pem, "tail"]).replaceAll("BEGIN", "\\u0042EGIN");
  expect(red(raw) === JSON.stringify([mark, mark, mark, mark, mark, "keep", mark, "tail"])).toBe(true);
});

test("non-JSON key blocks span quoted pieces and keep the line ending", () => {
  const b = pemLine("BEGIN"), e = pemLine("END");
  for (const line of [
    '{"lines":' + JSON.stringify([b, word, e]) + ',"x":"to\n',
    '{"lines":' + JSON.stringify([b, word]) + ',"x":"to\r\n',
    "printf " + [b, word, e].map(s => JSON.stringify(s)).join(" "),
  ]) {
    const once = red(line);
    expect(once.includes(word)).toBe(false);
    expect(once.endsWith(line.match(/\r?\n$/)?.[0] ?? "")).toBe(true);
    expect(red(once) === once).toBe(true);
  }
});

test("non-JSON fields cannot erase the start of a text match before it is hidden", () => {
  const lines = [
    '"clientSecret":"s\\\\one...Secret":  "[' + word + '"}',
    '"cookie": "t one' + pemLine("BEGIN") + '","' + word + '","' + pemLine("END") + '"]',
  ];
  expect(lines.map(line => redactText(line).includes(word))).toEqual([false, false]);
  expect(lines.map(line => red(line).includes(word))).toEqual([false, false]);
});

test("non-JSON sensitive fields survive missing or stray earlier quotes", () => {
  for (const key of ["cookie", "token", "id_token", "password", "authorization"]) {
    for (const prefix of ['{"text":"the budget for this ta{"type":"user",', 'rest of text",', '{"text":"B\\{"type":"user",']) {
      for (const suffix of ['","y":1}\n', "\n"]) {
        const start = prefix + JSON.stringify(key) + ' : "';
        const once = red(start + word.slice(0, 3) + suffix);
        expect(once === start + "[redacted]" + suffix).toBe(true);
        expect(red(once) === once).toBe(true);
      }
    }
  }
  const joined = '{"text":"' + pemLine("BEGIN") + '\\{"type":"user","token":"' + word + '"}\n';
  const once = red(joined);
  expect(once.includes(word)).toBe(false);
  expect(red(once) === once).toBe(true);
});

const TORN_CASES = 400;
test("seeded non-JSON cuts hide sensitive fields and text matches on the first pass", () => {
  let seed = 454;
  const pick = (items: string[]) => {
    seed = (Math.imul(seed, 1664525) + 12345) >>> 0;
    return items[(seed >>> 8) % items.length];
  };
  let named = 0, visible = 0, changed = 0, checked = 0, erased = 0;
  for (let i = 0; i < TORN_CASES; i++) {
    const secret = word + i, body = "orchidBody" + i;
    const key = pick(["token", "cookie", "id_token", "password", "authorization", "api_key"]);
    const value = pick(['a\\"b', "c\\", 'd"', ""]) + secret;
    const shape = pick(["Bearer " + bearer, apiKey, ghToken, "password=" + body, "https://bot:" + body + "@example.invalid"]);
    const fields = JSON.stringify({ [key]: value, text: shape });
    const block = JSON.stringify([pemLine("BEGIN"), body, pemLine("END")]);
    const line = [
      fields.slice(0, -1), 'tail",' + fields.slice(1), '{"note":"ok"}' + fields,
      fields + ',"lines":' + block, '{"note":"\\' + fields.slice(0, -2),
    ][i % 5] + pick(["\n", "\r\n", ""]);
    expect(() => JSON.parse(line)).toThrow();
    const plain = redactText(line), once = red(line);
    if (once.trim() === "[redacted]") erased++;
    if (once.includes(secret)) named++;
    for (const plant of [bearer, apiKey, ghToken, body]) {
      if (line.includes(plant) && !plain.includes(plant)) {
        checked++;
        if (once.includes(plant)) visible++;
      }
    }
    if (red(once) !== once) changed++;
  }
  expect(checked).toBeGreaterThanOrEqual(TORN_CASES);
  expect({ named, visible, changed, erased }).toEqual({ named: 0, visible: 0, changed: 0, erased: 0 });
});

test("non-JSON scans stay fast across 4 MiB of sensitive fields or quotes", () => {
  const field = '"cookie":"' + word + "x".repeat(500) + '",';
  for (const part of [field, '"']) {
    const raw = Buffer.from("token " + part.repeat(Math.ceil(4 * 1024 * 1024 / part.length)));
    const start = performance.now();
    const out = redactArchiveLine(raw);
    expect(performance.now() - start).toBeLessThan(1500);
    expect(out.includes(word)).toBe(false);
    expect(out.toString().startsWith("token ")).toBe(true);
  }
});

test("repeated JWT prefixes stay linear and tokens after hyphens and dots are hidden", () => {
  const part = ["ey", "J", word].join("");
  const jwt = [part, part, word].join(".");
  const run = "eyJ-".repeat(32768);
  const start = performance.now();
  expect(red(run) === run).toBe(true);
  expect(performance.now() - start).toBeLessThan(250);
  expect(red("x-" + jwt + " x." + jwt) === "x-[redacted] x.[redacted]").toBe(true);
  expect(red("Bearer x-" + jwt) === "Bearer [redacted]").toBe(true);
});

test("Neon r1: private_key spellings, escaped-slash URLs and a non-JSON line ending in } are redacted", () => {
  const leaks = [
    JSON.stringify({ private_key: "deadbeef0123456789" }),
    JSON.stringify({ privateKey: "deadbeef0123456789" }),
    JSON.stringify({ input_tokens: 1, output: "SSH_PRIVATE_KEY=deadbeef0123456789" }),
    `{"url":"https:\\/\\/bot:${word}@example.invalid\\/x.git"}`,
    `curl -H "Authorization: Bearer ${bearer}" {"ok":1}`,
    `401 Bearer ${bearer} [retry]`,
  ];
  for (const line of leaks) {
    const out = red(line);
    for (const s of ["deadbeef0123456789", word, bearer]) expect(out).not.toContain(s);
  }
  // JSON inside a JSON string: the raw line carries the slashes as `:\\/\\/`.
  const nested = JSON.stringify({ output: `{"url":"https:\\/\\/bot:${word}@example.invalid"}` });
  expect(red(nested)).not.toContain(word);
  expect(JSON.parse(red(leaks[3]!)).url).toBe("https://bot:[redacted]@example.invalid/x.git");
});

test("Neon r1: a PWD path is history, not a password", () => {
  const line = Buffer.from(JSON.stringify({ env: { PWD: `${FIXTURE_HOME}/Gits/tokenlayer` } }));
  expect(redactArchiveLine(line)).toBe(line);
});

test("Neon r1: long dotted, scheme-like or colon runs stay linear", () => {
  for (const s of ["x.".repeat(20000) + " password", "a+".repeat(20000) + " token", "://" + ":".repeat(40000), `"a"${" ".repeat(200)}:"password=x"`]) {
    const t = performance.now(); redactArchiveLine(Buffer.from(s));
    expect(performance.now() - t).toBeLessThan(100);
  }
});
