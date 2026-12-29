import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { liveRows, plan, type Row } from "../../ratchet/live-schedule";
import type { Observation } from "../../src/fable/core";
import { models, observed } from "../fable/fixtures";
import { childEnv } from "../support/child-process";

const ID = "hub_refuses_with_room", minute = 60_000;
const [fable, opus, sonnet] = models;
const later = (ms = 24 * 60 * minute) => new Date(Date.now() + ms).toISOString();
const quota = (model: string, retry_at = later()) => ({ scope: "model", model_key: model, reason: "quota", retry_at });
type Usage = { week?: number; five?: number | null; fable?: number; extra?: object[] };
const usage = ({ week = 10, five = 10, fable, extra = [] }: Usage) => ({
  five_hour: five === null ? null : { utilization: five, resets_at: later(60 * minute) },
  limits: [
    { kind: "weekly_all", percent: week, resets_at: later(), scope: null },
    ...(fable === undefined ? [] : [{ kind: "weekly_scoped", percent: fable, resets_at: later(), scope: { model: { id: null, display_name: "Fable" }, surface: null } }]),
    ...extra,
  ],
});

// The row's own command against a stand-in hub; HOME is empty, so no real credentials, state file or hub are read.
let files: unknown, answers: Record<string, unknown>, reads: string[], writes: string[];
let server: ReturnType<typeof Bun.serve>, home: string;
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "hub-refusals-"));
  server = Bun.serve({ port: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    if (req.method === "GET" && path === "/v8/management/credentials") return Response.json({ files });
    if (path !== "/v8/management/requests/api-call") { writes.push(`${req.method} ${path}`); return Response.json({}); }
    const id = ((await req.json()) as { auth_index: string }).auth_index;
    reads.push(id);
    const answer = answers[id];
    return Response.json(typeof answer === "number" ? { status_code: answer, body: "private" } : { status_code: 200, body: JSON.stringify(answer) });
  } });
});
afterAll(() => { server.stop(true); rmSync(home, { recursive: true, force: true }); });

const account = (id: string, ...cooldowns: object[]) =>
  ({ ...observed(id), provider: "claude", account_type: "oauth", email: `${id}-private`, cooldowns }) as Observation;
async function row(accounts: unknown, usages: Record<string, unknown> = {}) {
  files = accounts; answers = usages; reads = []; writes = [];
  const p = Bun.spawn([process.execPath, "ratchet/live.ts", ID], {
    env: childEnv({ HOME: home, TOKENLAYER_HUB_URL: server.url.origin, CLIPROXY_MGMT_KEY: "fixture" }), stdout: "pipe", stderr: "pipe",
  });
  const [exit, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
  expect(out + err).not.toContain("private");
  expect(writes).toEqual([]);
  const last = out.trim().split("\n").pop()!;
  return { exit, last, err, ...(last.startsWith("{") ? JSON.parse(last) as { value: number; say: string } : { value: undefined, say: "" }) };
}

const unreadable = (n: number, of: number) => ({ value: "skip" as unknown as number, unreadable: `cooldown or usage unreadable for ${n} of ${of} accounts` });

test("room and a cooldown: one, naming the model and no account", async () => {
  const r = await row([account("a", quota(opus)), account("b")], { a: usage({}) });
  expect(r.value).toBe(1); expect(r.say).toContain(opus);
  expect(reads).toEqual(["a"]);
});
test("a full week and a cooldown: zero", async () => {
  expect((await row([account("a", quota(opus))], { a: usage({ week: 100 }) })).value).toBe(0);
  expect((await row([account("a", quota(opus))], { a: usage({ week: 99 }) })).value).toBe(0); // Rounded; the switch calls 99% spent too.
});
test("a full five-hour window and a cooldown: zero", async () => {
  expect((await row([account("a", quota(opus))], { a: usage({ five: 100 }) })).value).toBe(0);
});
test("no idle five-hour window is not a full one", async () => {
  expect((await row([account("a", quota(opus))], { a: usage({ five: null }) })).value).toBe(1);
});
test("no quota cooldown that lasts: zero without a usage read", async () => {
  expect((await row([account("a"), account("b")])).value).toBe(0); expect(reads).toEqual([]);
  const short = account("a", quota(opus, later(9 * minute)), { ...quota(sonnet), reason: "rate_limit" });
  expect((await row([short])).value).toBe(0); expect(reads).toEqual([]);
  expect((await row([{ ...account("a", quota(opus)), disabled: true }])).value).toBe(0); expect(reads).toEqual([]);
});
test("a list without a single Claude account is unreadable, not a zero", async () => {
  for (const files of [[], [{ ...account("a", quota(opus)), provider: "codex" }]]) {
    expect(await row(files)).toMatchObject({ exit: 0, value: "skip", unreadable: "the hub lists no Claude account" }); expect(reads).toEqual([]);
  }
});
test("each account is read once and every pair counts", async () => {
  const r = await row([account("a", quota(opus), quota(sonnet), quota(opus)), account("b", quota(opus))], { a: usage({}), b: usage({}) });
  expect(r.value).toBe(3); expect(reads.sort()).toEqual(["a", "b"]);
});
test("an account that is switched off by its status only is refused nothing", async () => {
  const off = { ...account("a", quota(opus)), disabled: undefined, status: "disabled" };
  expect((await row([off], { a: usage({}) })).value).toBe(0); expect(reads).toEqual([]);
  // Beside it a real refusal still counts, also on an account whose status says something else is wrong.
  const failing = { ...account("b", quota(opus)), status: "error" };
  expect((await row([off, failing], { a: usage({}), b: usage({}) })).value).toBe(1); expect(reads).toEqual(["b"]);
});
test("a cooldown of the whole account counts once, under the hub's own label for it", async () => {
  const whole = { scope: "credential", reason: "credential_quota", retry_at: later() };
  const r = await row([account("a", whole)], { a: usage({}) });
  expect(r.value).toBe(1); expect(r.say).toContain("the whole account");
  expect((await row([account("a", whole)], { a: usage({ week: 100 }) })).value).toBe(0);
  // The hub says plain "quota" for a whole account it holds no per-model state for.
  expect((await row([account("a", { ...whole, reason: "quota" })], { a: usage({}) })).value).toBe(1);
});
for (const [name, reason] of [["no", undefined], ["an empty", ""], ["a non-text", 7]] as const) test(`a cooldown with ${name} reason is unreadable, not ignored`, async () => {
  const odd = { ...quota(sonnet), reason };
  const r = await row([account("a", odd)]);
  expect(r).toMatchObject({ exit: 0, ...unreadable(1, 1) }); expect(reads).toEqual([]);
  // It hides neither a proven refusal on the same account nor its own unreadable state behind a zero.
  expect((await row([account("a", odd, quota(opus))], { a: usage({}) })).value).toBe(1);
  expect(await row([account("a", odd, quota(opus))], { a: usage({ week: 100 }) })).toMatchObject(unreadable(1, 1));
});
test("the line prints a model name only when it looks like one, and promises no clear", async () => {
  const r = await row([account("a", quota("private@mail.example"), quota("claude-private@mail.example"), quota("Claude-Private"), quota(opus))], { a: usage({}) });
  expect(r.value).toBe(4);
  expect(r.say).toContain(`(an unrecognised model, ${opus})`);
  expect(r.say).not.toMatch(/daemon|should|within/);
});
test("Fable's own limit holds only Fable; a full shared week holds Fable too", async () => {
  const both = [account("a", quota(fable), quota(opus))];
  const own = await row(both, { a: usage({ fable: 100 }) });
  expect(own.value).toBe(1); expect(own.say).toContain(opus); expect(own.say).not.toContain(fable);
  expect((await row(both, { a: usage({ fable: 20 }) })).value).toBe(2);
  expect((await row(both, { a: usage({ week: 100, fable: 20 }) })).value).toBe(0);
});
test("another account-wide limit that is full counts as full", async () => {
  expect((await row([account("a", quota(opus))], { a: usage({ extra: [{ kind: "other", percent: 100, resets_at: later() }] }) })).value).toBe(0);
});
for (const [name, answer] of [
  ["refused", 429], ["empty", {}], ["with a malformed limit", { ...usage({}), limits: [{ kind: "weekly_all", percent: "10", resets_at: later() }] }],
  ["without a weekly limit", { five_hour: null, limits: [] }],
  ["with an unreadable five-hour window", { ...usage({}), five_hour: { utilization: "0", resets_at: later() } }],
  ["with a full limit on an unnamed model", usage({ extra: [{ kind: "weekly_scoped", percent: 100, resets_at: later(), scope: null }] })],
] as const) test(`usage ${name}: unreadable with a reason, never zero`, async () => {
  const r = await row([account("a", quota(opus)), account("b", quota(opus))], { a: answer, b: usage({ week: 100 }) });
  expect(r).toMatchObject({ exit: 0, ...unreadable(1, 2) });
});
test("a proven refusal counts although another account is unreadable", async () => {
  expect((await row([account("a", quota(opus)), account("b", quota(opus))], { a: 429, b: usage({}) })).value).toBe(1);
});
test("an unreadable cooldown is said to be one, and an unreadable credential list fails the probe", async () => {
  expect(await row([account("a", quota(opus, "soon"))])).toMatchObject(unreadable(1, 1));
  expect(await row([{ ...account("a"), cooldowns: null }])).toMatchObject(unreadable(1, 1));
  const broken = await row({}); expect(broken.exit).not.toBe(0); expect(broken.last).toBe("");
});

test("the 15-minute job runs the row: ceiling 0, time for slow reads, one line per change", async () => {
  const listed = liveRows(JSON.parse(readFileSync("ratchet/rows.json", "utf8")).rows as Row[]).find(r => r.id === ID)!;
  expect(listed).toMatchObject({ direction: "max", ceiling: 0 });
  expect(listed.timeout_s).toBeGreaterThanOrEqual(60); // The list and two usage reads, 15 s each at worst.
  const held = await row([account("a", quota(opus))], { a: usage({}) });
  const red = plan([{ row: listed, value: held.value!, threshold: 0, say: held.say }], {}, new Date());
  expect(red.lines).toHaveLength(1); expect(red.lines[0]).toContain(`FAIL ${ID}: `);
  expect(plan([{ row: listed, value: "skip" }], red.state, new Date()).lines).toEqual([]);
});
