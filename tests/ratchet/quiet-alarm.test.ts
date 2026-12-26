// A quiet alarm job means that it measured and that all is well. Each test runs ratchet/live-schedule.ts as a process
// with an invented state file, outbox, hub and ssh; nothing live is read.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { liveRows, type Row } from "../../ratchet/live-schedule";
import { observed } from "../fable/fixtures";
import { childEnv } from "../support/child-process";

const minute = 60_000, ago = (min: number) => new Date(Date.now() - min * minute).toISOString();
const rows = liveRows(JSON.parse(readFileSync("ratchet/rows.json", "utf8")).rows as Row[]);
const skipAll = Object.fromEntries(rows.map((r) => [r.id, "skip"]));
/** The posted lines without the sender and the time. */
const said = (outbox: string) => (existsSync(outbox) ? readFileSync(outbox, "utf8") : "").split("\n").filter((l) => l.startsWith("### "))
  .map((l) => l.replace(/^### tokenlayer-ratchet → @tokenlayer-lead @orc — \S+Z /, ""));

let home: string;
beforeAll(() => { home = realpathSync(mkdtempSync(join(tmpdir(), "quiet-alarm-"))); });
afterAll(() => rmSync(home, { recursive: true, force: true }));
let count = 0;
const fresh = () => { const dir = join(home, `case-${count++}`); mkdirSync(dir); return dir; };

async function job(cwd: string, env: Record<string, string>) {
  const p = Bun.spawn([process.execPath, "ratchet/live-schedule.ts"], { cwd, env: childEnv(env), stdout: "pipe", stderr: "pipe" });
  const [exit, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { exit, out, err };
}

describe("an alarm that turns into its opposite", () => {
  const ID = "claude_burn_2h";
  const now = Math.floor(Date.now() / 1000), start = now - 7200, reset = now + 37 * 3600;
  const base = (u: number) => ({ account: "a", base: 1, bucket: 0, u, reset, at: start - 600 });
  const at = (min: number, u: number) => ({ account: "a", base: 0, bucket: start + min * 60, u, reset, at: start + min * 60 + 30 });
  // About 1%/h is the target. Idle for two hours; a burst in the last hour, at two different speeds; on target.
  const idle = [base(0.55), at(105, 0.55)], burst = [base(0.48), at(45, 0.48), at(75, 0.51), at(105, 0.55)];
  const faster = [base(0.46), at(45, 0.46), at(75, 0.51), at(105, 0.55)], fine = [base(0.53), at(45, 0.54), at(105, 0.55)];

  test("too little use, then too much: each posts once, whatever the numbers do, and one cleared ends it", async () => {
    // The job and burnVerdict are the real ones; only the reading of the store is replaced.
    const dir = fresh(), outbox = join(dir, "outbox.md");
    cpSync("ratchet", join(dir, "ratchet"), { recursive: true });
    symlinkSync(resolve("src"), join(dir, "src"));
    writeFileSync(join(dir, "ratchet/rows.json"), JSON.stringify({ schema: 1, rows: rows.filter((r) => r.id === ID) }));
    writeFileSync(join(dir, "ratchet/live.ts"), `import { readFileSync } from "node:fs"; import { burnVerdict } from "./burn";
      const points = JSON.parse(readFileSync("points.json", "utf8"));
      console.log(points ? JSON.stringify(burnVerdict(points, { pct: 8, from: "file" }, ${now})) : "skip");`);
    const steps = [idle, idle, burst, faster, null, burst, idle, fine], posted: string[][] = [];
    for (const points of steps) {
      const before = said(outbox).length;
      writeFileSync(join(dir, "points.json"), JSON.stringify(points));
      expect((await job(dir, { TOKENLAYER_RATCHET_OUTBOX: outbox, TOKENLAYER_RATCHET_STATE: join(dir, "state.json"), TOKENLAYER_RATCHET_OVERRIDE: "" })).exit).toBe(0);
      posted.push(said(outbox).slice(before).map((l) => l.replace(/:? Claude ran .*/, "")));
    }
    const under = `FAIL ${ID}: under half the target`, over = `FAIL ${ID}: over twice the target`;
    expect(posted).toEqual([[under], [], [over], [], [], [], [under], [`cleared ${ID}`]]);
  }, 20_000);
});

describe("a damaged state file", () => {
  const A = "shipper_live_lag_s", B = "jev_unreconciled_24h", D = "usage_json_age_s";
  const unsent = `### tokenlayer-ratchet → @tokenlayer-lead @orc — ${ago(15).replace(/\.\d{3}Z$/, "Z")} FAIL m1_disk_free_gb: value 9, threshold ≥ 20 GB`;
  const whole = { version: 3, updated_at: ago(15), rows: { [A]: "fail", [B]: "pass" }, waiting: {}, unsent: [unsent] };
  const values = (jev: number) => JSON.stringify({ ...Object.fromEntries(rows.map((r) => [r.id, r.ceiling])), [D]: "skip", [B]: jev });
  const run = (dir: string, override: string) => job(resolve("."), { TOKENLAYER_RATCHET_OUTBOX: join(dir, "outbox.md"), TOKENLAYER_RATCHET_STATE: join(dir, "state.json"), TOKENLAYER_RATCHET_OVERRIDE: override });
  const text = JSON.stringify(whole, null, 2);
  const cases: [string, string, boolean][] = [
    ["a lone brace", "{", false],
    ["nothing at all", "", false],
    ["a list", "[]", false],
    ["cut off after a line that was not sent yet", text.slice(0, text.indexOf(unsent) + unsent.length + 1), true],
    ["a row that is true", JSON.stringify({ ...whole, rows: { [A]: "fail", [B]: true } }), true],
    ["a row in a state nobody knows", JSON.stringify({ ...whole, rows: { [A]: "fial" } }), true],
    ["no rows", JSON.stringify({ ...whole, rows: undefined }), true],
    ["a waiting text", JSON.stringify({ ...whole, waiting: { ch_live_query_p95_ms: "300" } }), true],
    ["a line that is no text among those not sent", JSON.stringify({ ...whole, unsent: [7, unsent] }), true],
  ];
  for (const [name, content, hasLine] of cases) test(`${name}: every row is still measured and posted, and the owner is told once`, async () => {
    const dir = fresh(), outbox = join(dir, "outbox.md");
    writeFileSync(join(dir, "state.json"), content);
    expect(await run(dir, values(1))).toMatchObject({ exit: 0, err: "" });
    const first = said(outbox);
    expect(first).toEqual([
      ...(hasLine ? ["FAIL m1_disk_free_gb: value 9, threshold ≥ 20 GB"] : []),
      expect.stringMatching(/^NOTE .*damaged.* state\.json\.damaged/),
      `FAIL ${B}: value 1, threshold ≤ 0 calls (override)`,
      // The rows that are good: an alarm of theirs may have been open, so they are said to be good.
      expect.stringMatching(new RegExp(`^cleared 14 rows, measured again and good: .*${A}`)),
    ]);
    expect(readFileSync(join(dir, "state.json.damaged"), "utf8")).toBe(content);
    // Nothing is repeated, and the row that slept through the damaged run is told apart from a good one until it is read.
    await run(dir, values(2));
    expect(said(outbox)).toEqual(first);
    await run(dir, JSON.stringify({ ...skipAll, [D]: 30 }));
    expect(said(outbox).slice(first.length)).toEqual([`cleared ${D}: value 30, threshold ≤ 120 s (override)`]);
    // Damaged again: the copy is replaced, not added to.
    writeFileSync(join(dir, "state.json"), "{{");
    await run(dir, values(0));
    expect(readFileSync(join(dir, "state.json.damaged"), "utf8")).toBe("{{");
    expect(readdirSync(dir).sort()).toEqual(["outbox.md", "state.json", "state.json.damaged"]);
  }, 20_000);

  test("one that cannot even be opened is moved aside", async () => {
    const dir = fresh();
    mkdirSync(join(dir, "state.json"));
    expect((await run(dir, values(1))).exit).toBe(0);
    expect(said(join(dir, "outbox.md"))).toHaveLength(3);
    await run(dir, values(1));
    expect(said(join(dir, "outbox.md"))).toHaveLength(3);
  });

  test("one of which no copy can be kept still silences nothing", async () => {
    const dir = fresh();
    writeFileSync(join(dir, "state.json"), "{");
    mkdirSync(join(dir, "state.json.damaged"));
    writeFileSync(join(dir, "state.json.damaged/x"), "");
    expect((await run(dir, values(1))).exit).toBe(0);
    expect(said(join(dir, "outbox.md"))[0]).toMatch(/^NOTE .*damaged.*no copy/);
  });

  test("no state file is a first run, not a damaged one", async () => {
    const dir = fresh();
    await run(dir, values(0));
    expect(said(join(dir, "outbox.md"))).toEqual([]);
  });
});

describe("the job, the real probe, a stand-in hub and a stand-in ssh", () => {
  const REFUSES = "hub_refuses_with_room", TRUTH = "hub_tells_the_truth";
  const DENIED = "someone@m4: Permission denied (publickey).\n", TIMEOUT = "ssh: connect to host m4 port 22: Operation timed out\n";
  const account = (o: object = {}) => ({ ...observed("a"), provider: "claude", account_type: "oauth", cooldowns: [], ...o });
  const status = (o: object = {}) => JSON.stringify({ version: 1, at: ago(0.5), t3: true, problem: null, problemSince: null, waiting: 0, waitingSince: null, upSince: ago(600), unsure: 0, held: 0, heldUntil: null, woke: 0, byHand: 0, ...o });
  const parked = (n: number) => status({ waiting: n, waitingSince: ago(30 + n) });
  type World = { files?: unknown; m1?: string; m4?: string; ssh?: string };
  let server: ReturnType<typeof Bun.serve>, files: unknown;
  beforeAll(() => {
    server = Bun.serve({ port: 0, fetch: (req) => Response.json(new URL(req.url).pathname.endsWith("/credentials") ? { files } : {}) });
  });
  afterAll(() => { server.stop(true); });

  /** One row for real, run after run; `later` moves the job's own memory back, as if that many minutes had passed. */
  function world(id: string) {
    const dir = fresh(), outbox = join(dir, "outbox.md"), state = join(dir, "state.json");
    mkdirSync(join(dir, ".config/tokenlayer"), { recursive: true }); mkdirSync(join(dir, "bin"));
    writeFileSync(join(dir, "bin/ssh"), '#!/bin/sh\n[ -s "$HOME/m4.err" ] && { cat "$HOME/m4.err" >&2; exit 255; }\ncat "$HOME/m4.txt"\n'); chmodSync(join(dir, "bin/ssh"), 0o755);
    const { [id]: _, ...others } = skipAll;
    return {
      state: () => JSON.parse(readFileSync(state, "utf8")),
      later(min: number) {
        const s = JSON.parse(readFileSync(state, "utf8")), since = s.unreadable?.[id];
        writeFileSync(state, JSON.stringify({ ...s, ...(since ? { unreadable: { [id]: new Date(Date.parse(since) - min * minute).toISOString() } } : {}) }));
      },
      async run(w: World = {}) {
        files = "files" in w ? w.files : [account()];
        const now = Math.floor(Date.now() / 1000), before = said(outbox).length;
        writeFileSync(join(dir, ".config/tokenlayer/hub-serving.json"), JSON.stringify({ version: 1, at: ago(0.5), signIn: { missing: false, since: ago(600) }, models: {}, outages: [] }));
        writeFileSync(join(dir, ".config/tokenlayer/wake-status.json"), w.m1 ?? status());
        writeFileSync(join(dir, "m4.txt"), `wake { sec = ${now - 9999}, usec = 0 }\nboot { sec = 1, usec = 0 }\nnow ${now}\n${w.m4 ?? status()}`);
        writeFileSync(join(dir, "m4.err"), w.ssh ?? "");
        const r = await job(resolve("."), {
          HOME: dir, PATH: `${join(dir, "bin")}:${process.env.PATH}`, TOKENLAYER_HUB_URL: server.url.origin, CLIPROXY_MGMT_KEY: "fixture",
          TOKENLAYER_SERVING_FILE: join(dir, ".config/tokenlayer/hub-serving.json"),
          TOKENLAYER_RATCHET_OUTBOX: outbox, TOKENLAYER_RATCHET_STATE: state, TOKENLAYER_RATCHET_OVERRIDE: JSON.stringify(others),
        });
        expect(r).toMatchObject({ exit: 0 });
        return said(outbox).slice(before);
      },
    };
  }

  for (const [name, broken, why] of [
    ["cooldowns that cannot be read", [account({ cooldowns: null })], "cooldown or usage unreadable for 1 of 1 accounts"],
    ["an empty list of accounts", [], "the hub lists no Claude account"],
  ] as const) test(`${name}: held for an hour, then MISSING, once; a real zero clears it`, async () => {
    const w = world(REFUSES);
    expect(await w.run()).toEqual([]);
    expect(await w.run({ files: broken })).toEqual([]);
    w.later(45);
    expect(await w.run({ files: broken })).toEqual([]);
    w.later(15);
    expect(await w.run({ files: broken })).toEqual([`FAIL ${REFUSES}: value MISSING, threshold ≤ 0 pairs; ${why}, for 60 min`]);
    w.later(600);
    expect(await w.run({ files: broken })).toEqual([]);
    expect(await w.run()).toEqual([expect.stringMatching(new RegExp(`^cleared ${REFUSES}: `))]);
    expect(w.state().unreadable).toBeUndefined();
  }, 20_000);

  test("one readable run in between starts the hour again", async () => {
    const w = world(REFUSES), broken = [account({ cooldowns: null })];
    await w.run({ files: broken });
    w.later(50);
    expect(await w.run()).toEqual([]);
    expect(await w.run({ files: broken })).toEqual([]);
    w.later(50);
    expect(await w.run({ files: broken })).toEqual([]);
  }, 20_000);

  test("an M4 whose ssh refuses the key did not just wake: MISSING after an hour. One that sleeps never is", async () => {
    const refused = world(TRUTH);
    await refused.run();
    expect(await refused.run({ ssh: DENIED })).toEqual([]);
    refused.later(60);
    expect(await refused.run({ ssh: DENIED })).toEqual([`FAIL ${TRUTH}: value MISSING, threshold ≤ 0 faults; the M4 answered without its clock (ssh refused, cut off or broken), for 60 min`]);
    const asleep = world(TRUTH);
    await asleep.run();
    for (let i = 0; i < 3; i++) { expect(await asleep.run({ ssh: TIMEOUT })).toEqual([]); asleep.later(600); }
    expect(asleep.state().unreadable).toBeUndefined();
  }, 20_000);

  test("faults of the two Macs do not hide each other, and an M4 that falls asleep does not end its own", async () => {
    const w = world(TRUTH);
    const m1 = "agent threads on the M1 still stopped", m4 = "agent threads on the M4 still stopped", open = "not looked at now, still open: M4 threads";
    const post = async (o: World) => (await w.run(o)).map((l) => [m1, m4, open].filter((t) => l.includes(t)).join(" + ") || l.split(":")[0]);
    expect(await post({ m1: parked(2) })).toEqual([m1]);
    expect(await post({ m1: parked(3) })).toEqual([]); // Another number, the same fault.
    expect(await post({ m1: parked(3), m4: parked(2) })).toEqual([`${m1} + ${m4}`]);
    expect(await post({ m1: parked(3), ssh: TIMEOUT })).toEqual([]);
    expect(await post({ m1: parked(3), m4: parked(2) })).toEqual([]);
    // The M1's fault changes its kind while the M4 sleeps: the line says that the M4's is still open.
    expect(await post({ m1: "{", ssh: TIMEOUT })).toEqual([open]);
    expect(await post({ m4: parked(2) })).toEqual([m4]);
    expect(await post({})).toEqual([`cleared ${TRUTH}`]);
  }, 30_000);
});
