import { expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { liveRows, plan, type State, type Waiting } from "../../ratchet/live-schedule";

const rows = JSON.parse(readFileSync("ratchet/rows.json", "utf8")).rows;
const PREFIX = "### tokenlayer-ratchet → @tokenlayer-lead @orc — ";
const posts = (text: string) => text.split("\n").filter((line) => line.startsWith("### "));

test("schedules every live.ts row, including the Jev unreconciled alert, and nothing else", () => {
  const ids = liveRows(rows).map((r) => r.id);
  expect(ids).toContain("jev_unreconciled_24h");
  expect(ids).toContain("m1_disk_free_gb");
  expect(ids.length).toBe(rows.filter((r: { command: string }) => r.command.startsWith("bun ratchet/live.ts ")).length);
  expect(ids).not.toContain("sessions-between-p95-ms-m1");
});

test("posts once per state change: fail, still failing, cleared", () => {
  const jev = liveRows(rows).find((r) => r.id === "jev_unreconciled_24h")!;
  const now = new Date("2026-11-19T06:00:00Z");
  const red = plan([{ row: jev, value: 2 }], {}, now);
  expect(red.lines).toEqual([`${PREFIX}2026-11-19T06:00:00Z FAIL jev_unreconciled_24h: value 2, threshold ≤ 0 calls`]);
  expect(plan([{ row: jev, value: 3 }], red.state, now).lines).toEqual([]);
  const green = plan([{ row: jev, value: 0 }], red.state, now);
  expect(green.lines).toEqual([`${PREFIX}2026-11-19T06:00:00Z cleared jev_unreconciled_24h: value 0, threshold ≤ 0 calls`]);
  expect(plan([{ row: jev, value: 0 }], {}, now).lines).toEqual([]);
  expect(plan([{ row: jev, value: null }], {}, now).lines[0]).toContain("FAIL jev_unreconciled_24h: value MISSING, threshold ≤ 0 calls");
});

test("forced-failing run posts one line, a repeat posts nothing, recovery posts one cleared line", () => {
  mkdirSync(".local", { recursive: true });
  const dir = realpathSync(mkdtempSync(".local/live-schedule-"));
  const outbox = join(dir, "outbox.md"), state = join(dir, "state.json");
  writeFileSync(outbox, "# temp outbox copy\n");
  const values = (jev: number) => Object.fromEntries(liveRows(rows).map((r) => [r.id, r.id === "jev_unreconciled_24h" ? jev : r.direction === "min" ? r.ceiling : 0]));
  const run = (jev: number) => {
    const p = Bun.spawnSync([process.execPath, "ratchet/live-schedule.ts"], {
      env: { ...process.env, TOKENLAYER_RATCHET_OUTBOX: outbox, TOKENLAYER_RATCHET_STATE: state, TOKENLAYER_RATCHET_OVERRIDE: JSON.stringify(values(jev)) },
    });
    expect(p.exitCode, p.stderr.toString()).toBe(0);
    return posts(readFileSync(outbox, "utf8"));
  };
  expect(run(1)).toHaveLength(1);
  expect(run(1)[0]).toMatch(/^### tokenlayer-ratchet → @tokenlayer-lead @orc — \S+ FAIL jev_unreconciled_24h: value 1, threshold ≤ 0 calls \(override\)$/);
  expect(run(1)).toHaveLength(1);
  const after = run(0);
  expect(after).toHaveLength(2);
  expect(after[1]).toContain("cleared jev_unreconciled_24h: value 0");
});

test("a broken JSON line is MISSING for its own row only: the others are judged and posted, and the line is never logged", () => {
  mkdirSync(".local", { recursive: true });
  const dir = realpathSync(mkdtempSync(".local/live-schedule-")), outbox = join(dir, "outbox.md");
  cpSync("ratchet", join(dir, "ratchet"), { recursive: true });
  const printed = { shipper_live_lag_s: '{"value": private', jev_unreconciled_24h: "2", m1_disk_free_gb: "100" };
  writeFileSync(join(dir, "ratchet/rows.json"), JSON.stringify({ schema: 1, rows: Object.keys(printed).map((id) => rows.find((r: { id: string }) => r.id === id)) }));
  writeFileSync(join(dir, "ratchet/live.ts"), `console.log((${JSON.stringify(printed)} as Record<string, string>)[process.argv[2]!]);`);
  const p = Bun.spawnSync([process.execPath, "ratchet/live-schedule.ts"], {
    cwd: dir, env: { ...process.env, TOKENLAYER_RATCHET_OUTBOX: outbox, TOKENLAYER_RATCHET_STATE: join(dir, "state.json"), TOKENLAYER_RATCHET_OVERRIDE: "" },
  });
  const err = p.stderr.toString();
  expect(p.stdout.toString() + err).not.toContain("private");
  expect({ exit: p.exitCode, err }).toEqual({ exit: 0, err: "shipper_live_lag_s: last line is not valid JSON\n" });
  expect(posts(readFileSync(outbox, "utf8")).map((l) => l.replace(/^.* FAIL /, ""))).toEqual([
    "shipper_live_lag_s: value MISSING, threshold ≤ 60 s", "jev_unreconciled_24h: value 2, threshold ≤ 0 calls",
  ]);
  expect(JSON.parse(readFileSync(join(dir, "state.json"), "utf8")).rows.m1_disk_free_gb).toBe("pass");
});

// ch_live_query_p95_ms posts when two runs in a row fail. Runs are 15 min apart; each step is what one run measured.
const slowRow = liveRows(rows).find((r) => r.id === "ch_live_query_p95_ms")!;
type Reading = number | null | "skip";
function inTurn(readings: Reading[], row = slowRow) {
  let state: State = {}, waiting: Waiting | undefined;
  return readings.map((value, i) => {
    const at = new Date(Date.UTC(2026, 11, 25, 11, i * 15));
    const r = plan([{ row, value, ...(typeof value === "number" ? { say: "load 20.0" } : {}) }], state, at, waiting);
    ({ state, waiting } = r);
    return { ...r, posts: r.lines.map((l) => l.slice(PREFIX.length)) };
  });
}
const words = (readings: Reading[], row = slowRow) => inTurn(readings, row).map((r) => r.posts.map((p) => p.split(" ")[1]).join());

test("the live query: one slow run between good ones posts nothing, not even cleared, and its number stays in the record", () => {
  const runs = inTurn([174, 288, 174, 877, 136]);
  expect(runs.flatMap((r) => r.posts)).toEqual([]);
  expect(runs.map((r) => r.state)).toEqual(Array(5).fill({ ch_live_query_p95_ms: "pass" }));
  expect(runs.map((r) => r.reports?.ch_live_query_p95_ms)).toEqual([
    "value 174, threshold ≤ 250 ms; load 20.0",
    "value 288, threshold ≤ 250 ms; load 20.0; not posted: posts if the next run fails too",
    "value 174, threshold ≤ 250 ms; load 20.0",
    "value 877, threshold ≤ 250 ms; load 20.0; not posted: posts if the next run fails too",
    "value 136, threshold ≤ 250 ms; load 20.0",
  ]);
});

test("the live query: of the five alarms of 25 December 2026, one is left", () => {
  // The run after 504 posted no "cleared", so it was not good either; its number is not on record, 251 stands in.
  const day = [288, 174, 504, 251, 122, 480, 160, 339, 47, 877, 136];
  expect(words(day).filter(Boolean)).toEqual(["FAIL", "cleared"]);
});

test("the live query: a lasting slowdown posts on its second run, once, with both numbers; recovery posts cleared once", () => {
  const runs = inTurn([120, 504, 480, 510, 122, 119, 300, 118]);
  expect(runs.map((r) => r.posts)).toEqual([
    [], [], ["2026-12-25T11:30:00Z FAIL ch_live_query_p95_ms: value 480, threshold ≤ 250 ms; load 20.0; the run before: 504"], [],
    ["2026-12-25T12:00:00Z cleared ch_live_query_p95_ms: value 122, threshold ≤ 250 ms; load 20.0"], [], [], [],
  ]);
  // The limit itself still passes: the row is not looser.
  expect(words([250, 250, 250.1, 250.1])).toEqual(["", "", "", "FAIL"]);
});

test("the live query: a run that could not measure is not good: it never clears, and with a slow run it posts", () => {
  expect(words([120, 400, null, 120])).toEqual(["", "", "FAIL", "cleared"]);
  expect(words([120, null, 400])).toEqual(["", "", "FAIL"]);
  // A query so slow that every run hits the time limit gives no number at all.
  expect(words([120, null, null, null])).toEqual(["", "", "FAIL", ""]);
  expect(words([400, 400, null, 120])).toEqual(["", "FAIL", "", "cleared"]);
  expect(words([120, null, 120])).toEqual(["", "", ""]);
  expect(inTurn([null, null])[1]!.posts[0]).toEndWith("value MISSING, threshold ≤ 250 ms; the run before: MISSING");
  expect(inTurn([null])[0]!.reports).toEqual({ ch_live_query_p95_ms: "value MISSING, threshold ≤ 250 ms; not posted: posts if the next run fails too" });
  // A skipped run says nothing either way.
  expect(words([400, "skip", 400])).toEqual(["", "", "FAIL"]);
  expect(words([400, "skip", 120, 400])).toEqual(["", "", "", ""]);
});

test("the live query: an alarm that was already posted when this rule is installed clears once, and is not posted again", () => {
  const at = new Date("2026-12-25T11:00:00Z");
  expect(plan([{ row: slowRow, value: 300 }], { ch_live_query_p95_ms: "fail" }, at).lines).toEqual([]);
  expect(plan([{ row: slowRow, value: 100 }], { ch_live_query_p95_ms: "fail" }, at).lines).toHaveLength(1);
});

test("every other row still posts on its first failing run", () => {
  for (const row of liveRows(rows).filter((r) => r.id !== slowRow.id)) {
    const bad = row.direction === "min" ? row.ceiling - 1 : row.ceiling + 1;
    expect([row.id, words([row.ceiling, bad, bad, row.ceiling], row)]).toEqual([row.id, ["", "FAIL", "", "cleared"]]);
    expect([row.id, words([null], row)]).toEqual([row.id, ["FAIL"]]);
  }
});

test("the job remembers the first failing run between runs, and keeps it out of the rows' own states", () => {
  mkdirSync(".local", { recursive: true });
  const dir = realpathSync(mkdtempSync(".local/live-schedule-"));
  const outbox = join(dir, "outbox.md"), state = join(dir, "state.json");
  writeFileSync(outbox, "");
  const run = (value: number) => {
    const values = { ...Object.fromEntries(liveRows(rows).map((r) => [r.id, "skip"])), [slowRow.id]: value };
    const p = Bun.spawnSync([process.execPath, "ratchet/live-schedule.ts"], {
      env: { ...process.env, TOKENLAYER_RATCHET_OUTBOX: outbox, TOKENLAYER_RATCHET_STATE: state, TOKENLAYER_RATCHET_OVERRIDE: JSON.stringify(values) },
    });
    expect(p.exitCode, p.stderr.toString()).toBe(0);
    const { rows: saved, waiting } = JSON.parse(readFileSync(state, "utf8"));
    return { log: JSON.parse(p.stdout.toString()), saved, waiting, posts: posts(readFileSync(outbox, "utf8")).map((l) => l.split(" ")[7]) };
  };
  const first = run(288);
  expect(first).toMatchObject({ saved: { [slowRow.id]: "pass" }, waiting: { [slowRow.id]: 288 }, posts: [] });
  expect(first.log).toMatchObject({ posted: 0, fail: [], say: { [slowRow.id]: "value 288, threshold ≤ 250 ms; not posted: posts if the next run fails too" } });
  expect(run(504)).toMatchObject({ saved: { [slowRow.id]: "fail" }, waiting: {}, posts: ["FAIL"] });
  expect(run(120)).toMatchObject({ saved: { [slowRow.id]: "pass" }, waiting: {}, posts: ["FAIL", "cleared"] });
}, 15_000);

test("refuses to run without an explicit outbox", () => {
  const p = Bun.spawnSync([process.execPath, "ratchet/live-schedule.ts"], { env: { ...process.env, TOKENLAYER_RATCHET_OUTBOX: "" } });
  expect(p.exitCode).not.toBe(0);
  expect(p.stderr.toString()).toContain("TOKENLAYER_RATCHET_OUTBOX");
});

test("a skipped measurement (the M4 asleep) holds the row's state and posts nothing", () => {
  const usage = liveRows(rows).find((r) => r.id === "usage_json_age_s")!;
  const now = new Date("2026-11-19T06:00:00Z");
  expect(plan([{ row: usage, value: "skip" }], { usage_json_age_s: "fail" }, now)).toEqual({ lines: [], state: { usage_json_age_s: "fail" } });
  expect(plan([{ row: usage, value: "skip" }], { usage_json_age_s: "pass" }, now)).toEqual({ lines: [], state: { usage_json_age_s: "pass" } });
  expect(plan([{ row: usage, value: "skip" }], {}, now)).toEqual({ lines: [], state: {} });
  // Asleep all night: one FAIL before, nothing while asleep, one cleared after the wake.
  let state = plan([{ row: usage, value: null }], {}, now).state;
  for (let i = 0; i < 30; i++) expect(plan([{ row: usage, value: "skip" }], state, now).lines).toEqual([]);
  expect(plan([{ row: usage, value: 4 }], state, now).lines[0]).toContain("cleared usage_json_age_s: value 4");
});
