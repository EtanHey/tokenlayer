import { expect, spyOn, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CAUSES, liveRows, main, plan, type Cause, type Row, type State, type Waiting } from "../../ratchet/live-schedule";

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
    "jev_unreconciled_24h: value 2, threshold ≤ 0 calls", "shipper_live_lag_s: value MISSING, threshold ≤ 60 s",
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
  // Posted as slow, then not measured: that is news too, or the last line would still say slow.
  expect(words([400, 400, null, 120])).toEqual(["", "FAIL", "FAIL", "cleared"]);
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
  for (const row of plain) {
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

test("a report-only row is in the job's log at every reading, over its limit and missing too, and never a fail, a post or a state", () => {
  expect(quietRows.map((r) => r.id)).toEqual(["ch_live_query_trip_p95_ms"]);
  const row = quietRows[0]!, at = new Date("2026-12-26T03:00:00Z"), jev = plain.find((r) => r.id === B)!;
  const one = (value: Reading, previous: State = {}) => plan([{ row, value, load: 24.51 }], previous, at);
  const log = (text: string) => ({ lines: [], state: {}, reports: { [row.id]: `${text}; load 24.5; report only` } });
  expect(one(302.2)).toEqual(log("value 302.2, threshold ≤ 5000 ms"));
  expect(one(61_000)).toEqual(log("value 61000, threshold ≤ 5000 ms; over the limit"));
  expect(one(null)).toEqual(log("value MISSING, threshold ≤ 5000 ms"));
  expect(one("skip")).toEqual({ lines: [], state: {} });
  // It does not count among the rows that share one line when several are missing.
  expect(runs([{ ...all([A, B], null), [row.id]: null }])[0]!.posts).toEqual([A, B].map((id) => expect.stringContaining(`FAIL ${id}: value MISSING`)));
  // A row made report-only while its alarm is open: nothing else would close the alarm.
  expect(one(1, { [row.id]: "fail" }).lines).toEqual([`${PREFIX}2026-12-26T03:00:00Z cleared ${row.id}: no longer checked`]);
  expect(plan([{ row: { ...jev, reportOnly: false }, value: 2 }], {}, at).lines).toHaveLength(1);
});

// Rows that could not be measured. Every other live row can go missing on its first run; ch_live_query_p95_ms waits one,
// and a report-only row never posts.
const quietRows = liveRows(rows).filter((r) => r.reportOnly);
const plain = liveRows(rows).filter((r) => r.id !== slowRow.id && !r.reportOnly);
const good = (row: Row) => row.ceiling, over = (row: Row) => row.direction === "min" ? row.ceiling - 1 : row.ceiling + 1;
/** One run after another over the same rows; each step gives the readings of the rows it names, the others are good. */
function runs(steps: Record<string, Reading>[], load = 96.04, among = liveRows(rows)) {
  let state: State = {}, waiting: Waiting | undefined;
  return steps.map((step, i) => {
    const results = among.map((row) => ({ row, value: row.id in step ? step[row.id]! : good(row), load }));
    const r = plan(results, state, new Date(Date.UTC(2026, 11, 26, 2, 42 + i * 23)), waiting);
    ({ state, waiting } = r);
    return { ...r, posts: r.lines.map((l) => l.slice(PREFIX.length + "2026-12-26T02:42:00Z ".length)) };
  });
}
const all = (ids: string[], value: Reading) => Object.fromEntries(ids.map((id) => [id, value]));
const A = "shipper_live_lag_s", B = "jev_unreconciled_24h", C = "m1_disk_free_gb", D = "usage_json_age_s";

test("the night of 26 December 2026: twelve FAIL lines are two, ten cleared lines are one, and the real alarm comes first", () => {
  // Which rows they were is invented; how many is not: eleven missing and one over its limit, then ten good again.
  const real = plain[0]!, missing = plain.slice(1, 12).map((r) => r.id), still = missing[10]!, back = missing.slice(0, 10);
  const [night, later] = runs([{ ...all(missing, null), [real.id]: over(real) }, { [still]: null, [real.id]: over(real) }]);
  expect(night!.posts).toEqual([
    `FAIL ${real.id}: value ${over(real)}, threshold ≤ ${real.ceiling} ${real.unit}`,
    `FAIL 11 rows could not be measured: ${missing.join(", ")}; load 96.0`,
  ]);
  expect(night!.lines.every((l) => l.startsWith(`${PREFIX}2026-12-26T02:42:00Z FAIL `))).toBe(true);
  expect(later!.posts).toEqual([`cleared 10 rows, measured again and good: ${back.join(", ")}; load 96.0; still not measured: ${still}`]);
});

test("one or two missing rows keep their own lines, three are one line", () => {
  const own = (id: string) => `FAIL ${id}: value MISSING, threshold`;
  expect(runs([{ [A]: null }])[0]!.posts).toEqual([expect.stringContaining(own(A))]);
  expect(runs([{ [A]: null, [B]: null }])[0]!.posts.map((p) => p.split(" ≤")[0])).toEqual([own(A), own(B)]);
  expect(runs([{ [A]: null, [B]: null, [D]: null }])[0]!.posts).toHaveLength(1);
  // The load is the highest that was read after a row that could not be measured, not after a good one.
  const loads = [[A, null, 3], [B, null, 41.26], [D, null, 7], [C, 100, 88]] as const;
  const { lines } = plan(loads.map(([id, value, load]) => ({ row: plain.find((r) => r.id === id)!, value, load })), {}, new Date());
  expect(lines).toEqual([expect.stringMatching(/; load 41\.3$/)]);
});

test("rows that go missing or come back later still show: alone on their own line, together in one", () => {
  const three = all([A, B, C], null), others = plain.filter((r) => ![A, B, C, D].includes(r.id)).map((r) => r.id);
  const [, one, , two] = runs([three, { ...three, [D]: null }, { ...three, [D]: null }, { ...three, [D]: null, ...all(others.slice(0, 2), null) }]);
  expect(one!.posts).toEqual([`FAIL ${D}: value MISSING, threshold ≤ 120 s`]);
  expect(two!.posts).toEqual([`FAIL 2 more rows could not be measured, 6 in all: ${others.slice(0, 2).join(", ")}; load 96.0`]);
  // Two of three back: one line that names the third. Then the third: its own line with its number.
  const [, back, last] = runs([three, { [C]: null }, {}]);
  expect(back!.posts).toEqual([`cleared 2 rows, measured again and good: ${A}, ${B}; load 96.0; still not measured: ${C}`]);
  expect(last!.posts).toEqual([`cleared ${C}: value 20, threshold ≥ 20 GB`]);
});

test("an alarm that was open when the row went missing is named, and clears or fails again on its own line", () => {
  const three = all([A, B, C], null);
  const [, gone, back] = runs([{ [A]: 61 }, three, {}]);
  expect(gone!.posts).toEqual([`FAIL 3 rows could not be measured: ${A}, ${B}, ${C}; load 96.0; over the limit when last measured: ${A}`]);
  expect(back!.posts).toEqual([`cleared ${A}: value 60, threshold ≤ 60 s`, `cleared 2 rows, measured again and good: ${B}, ${C}; load 96.0`]);
  // Missing, then over: always its own FAIL, whether or not it was over before.
  expect(runs([{ [A]: 61 }, three, { [A]: 62, [B]: 1 }])[2]!.posts).toEqual([
    `FAIL ${A}: value 62, threshold ≤ 60 s`, `FAIL ${B}: value 1, threshold ≤ 0 calls`, `cleared ${C}: value 20, threshold ≥ 20 GB`,
  ]);
});

test("the live query joins the one line when others are missing with it, and waits a run when it is alone", () => {
  const three = all([A, B, slowRow.id], null);
  const [first, second, third] = runs([three, three, {}]);
  expect(first!.posts).toEqual([expect.stringMatching(/^FAIL 3 rows could not be measured: .*ch_live_query_p95_ms/)]);
  expect(first!.waiting).toBeUndefined();
  expect(first!.reports?.[slowRow.id]).toBeUndefined();
  expect(second!.posts).toEqual([]);
  expect(third!.posts).toEqual([expect.stringMatching(/^cleared 3 rows, /)]);
  // One other row: two lines at most, so nothing is grouped and the live query waits as before.
  expect(runs([all([A, slowRow.id], null)])[0]!.posts).toEqual([expect.stringContaining(`FAIL ${A}: value MISSING`)]);
  // A slow run is a number: it waits, and is never in that line.
  const slow = runs([{ ...all([A, B, C], null), [slowRow.id]: 300 }])[0]!;
  expect(slow.lines.join()).not.toContain(slowRow.id);
  expect(slow.waiting).toEqual({ [slowRow.id]: 300 });
});

/** All a reader has: the lines. A row never named is good. */
function read(lines: string[], known: Record<string, string>) {
  for (const line of lines) {
    const [, word, rest] = /^### tokenlayer-ratchet → @tokenlayer-lead @orc — \S+Z (FAIL|cleared|NOTE) (.*)$/.exec(line)!;
    if (word === "NOTE") continue;
    const list = /^\d+ (?:more )?rows(?: could not be measured|, measured again and good)(?:, \d+ in all)?: ([^;]+)/.exec(rest!);
    if (list) for (const id of list[1]!.replace(" (override)", "").split(", ")) known[id] = word === "FAIL" ? "missing" : "good";
    else known[rest!.split(":")[0]!] = word === "cleared" ? "good" : rest!.includes(": value MISSING, ") ? "missing"
      : overFor(CAUSES.filter((c) => new RegExp(`\\b${c}\\b`).test(rest!.split(/because|still open/).slice(1).join())));
  }
}
const overFor = (causes: readonly Cause[]) => ["over its limit", ...causes].join(", ");

test("over many random runs of the job, whoever reads only the lines knows the state of every row after each run, and why it fails", () => {
  mkdirSync(".local", { recursive: true });
  const dir = realpathSync(mkdtempSync(".local/live-schedule-")), outbox = join(dir, "outbox.md"), state = join(dir, "state.json");
  const env = (values: object) => ({ TOKENLAYER_RATCHET_OUTBOX: outbox, TOKENLAYER_RATCHET_STATE: state, TOKENLAYER_RATCHET_OVERRIDE: JSON.stringify(values) });
  const quiet = spyOn(console, "log").mockImplementation(() => {});
  let seed = 20261226;
  const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647, one = <T,>(of: readonly T[]) => of[Math.floor(random() * of.length)]!;
  const BURN = "claude_burn_2h", TRUTH = "hub_tells_the_truth", REFUSES = "hub_refuses_with_room";
  const real: Record<string, string> = {}, known: Record<string, string> = {}, seen = { turned: 0, damaged: 0, expired: 0, still: 0, ended: 0 };
  // `remembered`: the M4's faults the job knows of while the M4 sleeps; `here`: all others. `lost`: rows whose state was
  // lost and not read since; `stale`: the live query's was, and no alarm or end of one has been told since.
  let stale = false, remembered: Cause[] = [], here: Cause[] = [], lost = new Set<string>(), printed = 0, waits = false, left = 0, unreadable = 0;
  try {
    for (let run = 0; run < 800; run++) {
      // Calm, mixed and overloaded runs in turn, so rows change one by one and all at once.
      const worse = one([0.03, 0.3, 0.9]), was = { ...real }, values: Record<string, unknown> = {};
      const damaged = run > 0 && random() < 0.05;
      if (damaged) {
        const text = readFileSync(state, "utf8"), whole = JSON.parse(text);
        const wrong = { ...whole, rows: { ...whole.rows, [one(plain).id]: one([true, null, "fial", {}]) } };
        writeFileSync(state, one(["", "{", "null", text.slice(0, Math.floor(random() * (text.length - 3))), JSON.stringify(wrong)]));
        remembered = []; here = []; waits = false; stale = true; unreadable = 0; lost = new Set(plain.map((r) => r.id)); seen.damaged++;
      }
      for (const row of liveRows(rows)) {
        const what = random() < 0.1 ? "skip" : random() >= worse ? "good" : random() < ([BURN, TRUTH].includes(row.id) ? 0.2 : 0.75) ? "missing" : "over";
        values[row.id] = what === "skip" ? "skip" : what === "missing" ? null : what === "over" ? over(row) : good(row);
        if (what !== "skip") real[row.id] = what === "over" ? overFor([]) : what;
        if (row.id === BURN && what === "over") {
          const cause = one(["under", "over", "no target"] as const);
          values[BURN] = { value: random(), threshold: 0.5, fail: true, cause: [cause], say: `ran ${random()} because ${cause}` };
          real[BURN] = overFor([cause]);
        }
        if (row.id === TRUTH && what === "good" && random() < 0.5) {
          // Nothing is wrong, and the M4 sleeps: what was wrong elsewhere has ended, and nothing more is known.
          values[TRUTH] = { value: "skip", unread: ["M4"], say: "the M4 sleeps" };
          real[TRUTH] = !here.length ? was[TRUTH] ?? "good" : remembered.length ? overFor(remembered) : "good";
          if (here.length) seen.ended++;
          here = [];
        } else if (row.id === TRUTH && what === "good") remembered = here = [];
        if (row.id === TRUTH && what === "over") {
          const asleep = random() < 0.5; here = one<Cause[]>([["M1 job"], ["M1 threads"], ["answer 401", "M1 job"]]);
          const cause = [...here, ...(asleep ? [] : one<Cause[]>([[], ["M4 job"], ["M4 threads"]]))];
          values[TRUTH] = { value: cause.length, threshold: 0, cause, unread: asleep ? ["M4"] : [], say: `${random()} because ${cause.join(" and ")}` };
          if (!asleep) remembered = cause.filter((c) => c.startsWith("M4"));
          else if (remembered.length) seen.still++;
          real[TRUTH] = overFor(CAUSES.filter((c) => cause.includes(c) || remembered.includes(c)));
        }
        if (row.id !== REFUSES) continue;
        // Answers that cannot be read come in rows of runs; from the fifth one on, an hour after the first, they are MISSING.
        if (!left && random() < 0.08) left = 1 + Math.floor(random() * 8);
        if (!left) { unreadable = 0; continue; }
        left--;
        real[REFUSES] = ++unreadable >= 5 ? "missing" : was[REFUSES] ?? "good";
        values[REFUSES] = { value: "skip", unreadable: "nobody can read it" };
        if (unreadable === 5) seen.expired++;
      }
      main(env(values), new Date(Date.UTC(2026, 11, 26, 0, run * 15)));
      const text = existsSync(outbox) ? readFileSync(outbox, "utf8") : "", lines = posts(text.slice(printed));
      printed = text.length;
      read(lines, known);
      expect(lines.filter((l) => l.includes(" NOTE "))).toHaveLength(damaged ? 1 : 0);
      for (const row of quietRows) expect(lines.join()).not.toContain(row.id);
      const told = (id: string) => known[id] ?? "good", truth = (id: string) => real[id] ?? "good";
      expect({ run, told: plain.map((r) => `${r.id} ${told(r.id)}`) }).toEqual({ run, told: plain.map((r) => `${r.id} ${truth(r.id)}`) });
      // The live query may be one failing run behind, never two.
      const behind = told(slowRow.id) !== truth(slowRow.id);
      if (behind) expect({ run, told: stale ? "good" : told(slowRow.id), again: waits && values[slowRow.id] !== "skip" }).toEqual({ run, told: "good", again: false });
      waits = behind;
      if (!behind && values[slowRow.id] !== "skip") stale = false;
      const held = (id: string) => values[id] === "skip" || (id === TRUTH && (values[id] as { value?: unknown } | null)?.value === "skip" && truth(id) === (was[id] ?? "good"));
      // A row over its limit has one line when it gets there or the reason changes, and none while both stay.
      for (const { id } of plain) if (truth(id).startsWith("over") && !held(id) && !(id === REFUSES && unreadable)) {
        const news = truth(id) !== was[id];
        if (news && was[id]?.startsWith("over")) seen.turned++;
        expect({ run, id, lines: lines.filter((l) => l.includes(` FAIL ${id}: `)).length }).toEqual({ run, id, lines: news || lost.has(id) ? 1 : 0 });
      }
      for (const { id } of plain) if (!held(id) && !(id === REFUSES && unreadable && unreadable < 5)) lost.delete(id);
      expect(lines.filter((l) => /MISSING|could not be measured/.test(l)).length).toBeLessThanOrEqual(2);
    }
  } finally { quiet.mockRestore(); }
  // Each of the cases this test is for did come up.
  expect(Object.entries(seen).filter(([, times]) => times < 10)).toEqual([]);
}, 30_000);

test("killed around the append: the next run posts nothing twice, and still posts cleared", () => {
  mkdirSync(".local", { recursive: true });
  const source = readFileSync("ratchet/live-schedule.ts", "utf8"), append = /^.*\bappendFileSync\(outbox.*$/m, kill = "process.kill(process.pid, 'SIGKILL');";
  expect(source).toMatch(append);
  const values = (jev: number) => ({ ...Object.fromEntries(liveRows(rows).map((r) => [r.id, "skip"])), [B]: jev });
  for (const [moment, patched] of [["after", source.replace(append, (l) => `${l}\n${kill}`)], ["before", source.replace(append, (l) => `${kill}\n${l}`)]] as const) {
    for (const next of [2, 0]) {
      const dir = realpathSync(mkdtempSync(".local/live-schedule-")), outbox = join(dir, "outbox.md");
      cpSync("ratchet", join(dir, "ratchet"), { recursive: true });
      const run = (code: string, jev: number) => {
        writeFileSync(join(dir, "ratchet/live-schedule.ts"), code);
        return Bun.spawnSync([process.execPath, "ratchet/live-schedule.ts"], {
          cwd: dir, env: { ...process.env, TOKENLAYER_RATCHET_OUTBOX: outbox, TOKENLAYER_RATCHET_STATE: join(dir, "state.json"), TOKENLAYER_RATCHET_OVERRIDE: JSON.stringify(values(jev)) },
        });
      };
      expect(run(patched, 1).signalCode).toBe("SIGKILL");
      expect(existsSync(outbox)).toBe(moment === "after");
      for (const again of [1, 2]) {
        expect(run(source, next).exitCode).toBe(0);
        const said = posts(readFileSync(outbox, "utf8")).map((l) => l.split(" ").slice(7, 11).join(" "));
        expect({ moment, next, again, said }).toEqual({ moment, next, again, said: [`FAIL ${B}: value 1,`, ...(next ? [] : [`cleared ${B}: value 0,`])] });
      }
    }
  }
}, 30_000);

test("an outbox that cannot be written loses nothing: its lines are posted by the next run that can", () => {
  mkdirSync(".local", { recursive: true });
  const dir = realpathSync(mkdtempSync(".local/live-schedule-")), outbox = join(dir, "folder/outbox.md"), state = join(dir, "state.json");
  const quiet = spyOn(console, "log").mockImplementation(() => {});
  const run = (jev: number, minute: number) => main({
    TOKENLAYER_RATCHET_OUTBOX: outbox, TOKENLAYER_RATCHET_STATE: state,
    TOKENLAYER_RATCHET_OVERRIDE: JSON.stringify({ ...Object.fromEntries(liveRows(rows).map((r) => [r.id, "skip"])), [B]: jev }),
  }, new Date(Date.UTC(2026, 11, 26, 2, minute)));
  try {
    // A state file from before this version: no `unsent`.
    writeFileSync(state, JSON.stringify({ updated_at: "2026-12-26T01:45:00Z", rows: { [A]: "fail", [B]: "pass" }, waiting: {} }));
    expect(() => run(1, 0)).toThrow();
    expect(() => run(0, 15)).toThrow();
    mkdirSync(join(dir, "folder"));
    run(0, 30);
    run(0, 45);
  } finally { quiet.mockRestore(); }
  expect(posts(readFileSync(outbox, "utf8")).map((l) => l.slice(PREFIX.length).split(":").slice(1, 3).join(":"))).toEqual([`00:00Z FAIL ${B}`, `15:00Z cleared ${B}`]);
  expect(JSON.parse(readFileSync(state, "utf8")).rows).toEqual({ [A]: "missing", [B]: "pass" });
});

test("the job itself: one line with the Mac's real load, and its log counts a missing row as failing", () => {
  mkdirSync(".local", { recursive: true });
  const dir = realpathSync(mkdtempSync(".local/live-schedule-")), outbox = join(dir, "outbox.md");
  const values = { ...Object.fromEntries(liveRows(rows).map((r) => [r.id, "skip"])), ...all([A, B, C], null) };
  const p = Bun.spawnSync([process.execPath, "ratchet/live-schedule.ts"], {
    env: { ...process.env, TOKENLAYER_RATCHET_OUTBOX: outbox, TOKENLAYER_RATCHET_STATE: join(dir, "state.json"), TOKENLAYER_RATCHET_OVERRIDE: JSON.stringify(values) },
  });
  expect(p.exitCode, p.stderr.toString()).toBe(0);
  expect(posts(readFileSync(outbox, "utf8"))).toEqual([
    expect.stringMatching(/Z FAIL 3 rows could not be measured: shipper_live_lag_s, jev_unreconciled_24h, m1_disk_free_gb; load \d+\.\d \(override\)$/),
  ]);
  expect(JSON.parse(p.stdout.toString())).toMatchObject({ posted: 1, fail: [A, B, C] });
});

test("a state that cannot be saved does not silence an alarm: it is posted, and the run fails", () => {
  mkdirSync(".local", { recursive: true });
  const dir = realpathSync(mkdtempSync(".local/live-schedule-")), outbox = join(dir, "outbox.md"), state = join(dir, "state.json");
  mkdirSync(`${state}.tmp`);
  const values = { ...Object.fromEntries(liveRows(rows).map((r) => [r.id, "skip"])), [B]: 1 };
  expect(() => main({ TOKENLAYER_RATCHET_OUTBOX: outbox, TOKENLAYER_RATCHET_STATE: state, TOKENLAYER_RATCHET_OVERRIDE: JSON.stringify(values) })).toThrow();
  expect(posts(readFileSync(outbox, "utf8"))).toEqual([expect.stringContaining(` FAIL ${B}: value 1, `)]);
});

/** The job, a run every 15 minutes over one state file; in a run that is `stuck` the state cannot be saved, and the job throws. */
function stubborn() {
  mkdirSync(".local", { recursive: true });
  const dir = realpathSync(mkdtempSync(".local/live-schedule-")), outbox = join(dir, "outbox.md"), state = join(dir, "state.json");
  const text = () => existsSync(outbox) ? readFileSync(outbox, "utf8") : "";
  let runs = 0;
  const next = () => Date.UTC(2026, 11, 26, 3, runs++ * 15);
  const job = (step: Record<string, Reading>, at: number) => {
    const quiet = spyOn(console, "log").mockImplementation(() => {});
    const env = { TOKENLAYER_RATCHET_OUTBOX: outbox, TOKENLAYER_RATCHET_STATE: state, TOKENLAYER_RATCHET_OVERRIDE: JSON.stringify({ ...all(liveRows(rows).map((r) => r.id), "skip"), ...step }) };
    try { main(env, new Date(at)); } finally { quiet.mockRestore(); }
  };
  return {
    state, outbox, posts: () => posts(text()),
    run(step: Record<string, Reading>, stuck = false, at = next()) {
      const was = text().length, once = () => job(step, at);
      if (stuck) { mkdirSync(`${state}.tmp`); try { expect(once).toThrow(/state\.json\.tmp/); } finally { rmdirSync(`${state}.tmp`); } } else once();
      return posts(text().slice(was));
    },
    // A run with a folder in the outbox's place: it can be neither read nor written, and the job says so.
    dark(step: Record<string, Reading>, at = next()) {
      const there = existsSync(outbox);
      if (there) renameSync(outbox, `${outbox}.away`);
      mkdirSync(outbox);
      try { expect(() => job(step, at)).toThrow(/EISDIR/); } finally {
        rmdirSync(outbox);
        if (there) renameSync(`${outbox}.away`, outbox);
      }
    },
    // A run that may append to the outbox and not read it. It fails only when lines are waiting.
    writeOnly(step: Record<string, Reading>, waiting = true) {
      const once = () => job(step, next());
      chmodSync(outbox, 0o200);
      try { if (waiting) expect(once).toThrow(/EACCES/); else once(); } finally { chmodSync(outbox, 0o600); }
    },
    // As if the last run had been killed around the append of these lines: the state has them as not sent.
    unsent(lines: string[], states: State = {}) {
      const saved = JSON.parse(readFileSync(state, "utf8"));
      writeFileSync(state, JSON.stringify({ ...saved, rows: { ...saved.rows, ...states }, unsent: lines }));
    },
  };
}
const brief = (lines: string[]) => lines.map((l) => l.slice(PREFIX.length + "2026-12-26T03:00:00Z ".length).split(": value")[0]);

test("a cleared line waits until its state is saved, so the next failure is never kept quiet", () => {
  const again = stubborn();
  expect(brief(again.run({ [B]: 1 }))).toEqual([`FAIL ${B}`]);
  expect(again.run({ [B]: 0 }, true)).toEqual([]);
  // It fails again: the last word anyone saw is still FAIL.
  expect([...again.run({ [B]: 1 }), ...again.run({ [B]: 1 })]).toEqual([]);
  expect(brief(again.run({ [B]: 0 }))).toEqual([`cleared ${B}`]);

  const good = stubborn();
  good.run({ [B]: 1 });
  expect([...good.run({ [B]: 0 }, true), ...good.run({ [B]: 0 }, true)]).toEqual([]);
  expect(brief(good.run({ [B]: 0 }))).toEqual([`cleared ${B}`]);
  expect(good.run({ [B]: 0 })).toEqual([]);
});

test("a mixed run whose state cannot be saved posts only what fails, and every row's last word comes right after", () => {
  const w = stubborn();
  w.run({ [A]: 61, [B]: 0, [C]: 30 });
  expect(brief(w.run({ [A]: 1, [B]: 1, [C]: 30 }, true))).toEqual([`FAIL ${B}`]);
  // The alarm of B was seen although no state has it, so its end is told too.
  expect(brief(w.run({ [A]: 1, [B]: 0, [C]: 30 }))).toEqual([expect.stringMatching(new RegExp(`^cleared ${A}`)), `cleared ${B}`]);
  expect(w.run({ [A]: 1, [B]: 0, [C]: 30 })).toEqual([]);
  // Alarms that end together, in one line: that waits as well.
  w.run(all([A, B, C], null));
  expect(w.run({ [A]: 1, [B]: 0, [C]: 30 }, true)).toEqual([]);
  expect(brief(w.run({ [A]: 1, [B]: 0, [C]: 30 }))).toEqual([expect.stringMatching(/^cleared 3 rows, measured again and good: /)]);
});

test("a clock that was set back does not make a saved alarm look unsaved: no line is repeated at every run", () => {
  const at = (hour: number, min: number) => Date.UTC(2026, 11, 26, hour, min), quarters = [0, 1, 2, 3, 4, 5, 6, 7];
  for (const [value, lines] of [[0, [`cleared ${B}`]], [1, []]] as const) {
    const w = stubborn();
    expect(brief(w.run({ [B]: 1 }, false, at(14, 0)))).toEqual([`FAIL ${B}`]);
    // The clock goes back two hours: runs from 12:00 to 13:45.
    expect({ value, lines: brief(quarters.flatMap((q) => w.run({ [B]: value }, false, at(12, q * 15)))) }).toEqual({ value, lines: [...lines] });
    // When it passes the old alarm's time again the row is told once more, truly, and then never again.
    expect(quarters.flatMap((q) => w.run({ [B]: value }, false, at(14, q * 15))).length).toBeLessThanOrEqual(1);
  }
  // What the look into the outbox is for: an alarm of a run that could not save still gets its end, once.
  const w = stubborn();
  w.run({ [B]: 0 }, false, at(12, 0));
  expect(brief(w.run({ [B]: 1 }, true, at(12, 15)))).toEqual([`FAIL ${B}`]);
  expect(brief(quarters.flatMap((q) => w.run({ [B]: 0 }, false, at(12, 30 + q * 15))))).toEqual([`cleared ${B}`]);
});

test("without a state file, alarms in an old outbox say nothing about now", () => {
  const w = stubborn();
  writeFileSync(w.outbox, `\n${PREFIX}2026-12-25T03:00:00Z FAIL ${B}: value 1, threshold ≤ 0 calls\n\n${PREFIX}2026-12-25T03:15:00Z cleared ${B}: value 0, threshold ≤ 0 calls\n`);
  expect(w.run({ [B]: 0 })).toEqual([]);
});

test("lines that were waiting to be sent are not lost by a state that cannot be saved, nor sent twice", () => {
  const w = stubborn();
  w.run({ [A]: 61, [B]: 1 });
  // Killed before the append: the state has B as good, and the line that says so is still to be sent.
  const pending = `${PREFIX}2026-12-26T03:05:00Z cleared ${B}: value 0, threshold ≤ 0 calls`, saved = JSON.parse(readFileSync(w.state, "utf8"));
  writeFileSync(w.state, JSON.stringify({ ...saved, rows: { ...saved.rows, [B]: "pass" }, unsent: [pending] }));
  expect(brief(w.run({ [A]: 1, [B]: 1 }, true))).toEqual([`cleared ${B}`, `FAIL ${B}`]);
  expect(brief(w.run({ [A]: 1, [B]: 0 }))).toEqual([`cleared ${A}`, `cleared ${B}`]);
  expect(JSON.parse(readFileSync(w.state, "utf8")).unsent).toBeUndefined();
});

const timed = (lines: string[]) => lines.map((l) => l.slice(PREFIX.length + "2026-12-26T".length).split(": value")[0]!);

test("an outbox that can be neither read nor written loses no line: all come later, in order, with their own times", () => {
  const w = stubborn();
  w.dark({ [A]: 0, [B]: 1 });
  // Another row turns red and the first one is good again, while the first line still waits.
  w.dark({ [A]: 61, [B]: 0 });
  w.run({ [A]: 0, [B]: 0 });
  w.run({ [A]: 0, [B]: 0 });
  expect(timed(w.posts())).toEqual([`03:00:00Z FAIL ${B}`, `03:15:00Z FAIL ${A}`, `03:15:00Z cleared ${B}`, `03:30:00Z cleared ${A}`]);
  expect(JSON.parse(readFileSync(w.state, "utf8")).unsent).toBeUndefined();
});

test("a day without the outbox keeps every line, its time and the order", () => {
  const w = stubborn(), wanted: string[] = [];
  for (let run = 0, last = false; run < 100; run++) {
    const over = run % 7 < 4;
    if (over !== last) wanted.push(`${new Date(Date.UTC(2026, 11, 26, 3, run * 15)).toISOString().slice(0, 19)}Z ${over ? "FAIL" : "cleared"} ${B}`);
    w.dark({ [B]: Number(over) });
    last = over;
  }
  w.run({});
  expect(wanted.length).toBeGreaterThan(25);
  expect(w.posts().map((l) => l.slice(PREFIX.length).split(": value")[0]!)).toEqual(wanted);
});

test("a line that was posted, and the job killed before it could note that, is not sent twice by an outbox that cannot be read", () => {
  for (const how of ["dark", "writeOnly"] as const) {
    const w = stubborn(), first = w.run({ [B]: 1 });
    w.unsent(first);
    w[how]({ [B]: 0 });
    // Nothing is appended before the job can see what is there.
    expect(w.posts()).toEqual(first);
    w.run({ [B]: 0 });
    expect({ how, lines: timed(w.posts()) }).toEqual({ how, lines: [`03:00:00Z FAIL ${B}`, `03:15:00Z cleared ${B}`] });
  }
});

test("an alarm of a run that could not save still ends, once, when the outbox cannot be read right after it", () => {
  for (const [dark, end] of [
    [[0], [`03:45:00Z cleared ${B}`]],
    [[1, 0], [`03:30:00Z FAIL ${B}`, `03:45:00Z cleared ${B}`]],
  ] as const) {
    const w = stubborn();
    w.run({ [A]: 61, [B]: 0 });
    w.unsent([`${PREFIX}2026-12-26T03:05:00Z cleared ${A}: value 0, threshold ≤ 60 s`], { [A]: "pass" });
    // It cannot save, so only the outbox knows of the alarm of B.
    expect(brief(w.run({ [A]: 1, [B]: 1 }, true))).toEqual([`cleared ${A}`, `FAIL ${B}`]);
    for (const value of dark) w.dark({ [A]: 1, [B]: value });
    expect(timed([...w.run({ [A]: 1, [B]: 0 }), ...w.run({ [A]: 1, [B]: 0 })])).toEqual([...end]);
  }
  // The same when no line was waiting yet.
  const w = stubborn();
  w.run({ [A]: 1, [B]: 0 });
  expect(brief(w.run({ [A]: 1, [B]: 1 }, true))).toEqual([`FAIL ${B}`]);
  w.dark({ [A]: 61, [B]: 0 });
  expect(timed([...w.run({ [A]: 61, [B]: 0 }), ...w.run({ [A]: 61, [B]: 0 })])).toEqual([`03:30:00Z FAIL ${A}`, `03:45:00Z cleared ${B}`]);
});

test("a clock set back meanwhile does not leave an alarm open: what counts is the order in the outbox, not the times", () => {
  const at = (minute: number) => Date.UTC(2026, 11, 26, 3, minute), w = stubborn();
  w.run({ [B]: 0 }, false, at(15));
  // Killed before the append of an alarm; then the outbox is away while the row is good again: both lines wait.
  w.unsent([`${PREFIX}2026-12-26T03:15:00Z FAIL ${B}: value 1, threshold ≤ 0 calls`], { [B]: "fail" });
  w.dark({ [B]: 0 }, at(45));
  // The clock goes back, and this run cannot save: its alarm stands behind a line with a later time.
  expect(timed(w.run({ [B]: 1 }, true, at(30)))).toEqual([`03:15:00Z FAIL ${B}`, `03:45:00Z cleared ${B}`, `03:30:00Z FAIL ${B}`]);
  expect(timed(w.run({ [B]: 0 }, false, at(60)))).toEqual([`04:00:00Z cleared ${B}`]);
  expect(w.run({ [B]: 0 }, false, at(75))).toEqual([]);
});

test("an alarm of a run that could not save ends also when the clock was set back while the outbox was away", () => {
  const at = (minute: number) => Date.UTC(2026, 11, 26, 3, minute), w = stubborn();
  w.run({ [A]: 1, [B]: 0 }, false, at(60));
  // An hour back: the state's own time is now ahead of the clock.
  w.dark({ [A]: 61, [B]: 0 }, at(0));
  expect(timed(w.run({ [A]: 61, [B]: 1 }, true, at(15)))).toEqual([`03:00:00Z FAIL ${A}`, `03:15:00Z FAIL ${B}`]);
  expect(timed(w.run({ [A]: 61, [B]: 0 }, false, at(30)))).toEqual([`03:30:00Z cleared ${B}`]);
});

test("a waiting line that looks like an old one, because the clock was set back, is posted all the same", () => {
  const at = (minute: number) => Date.UTC(2026, 11, 26, 3, minute), w = stubborn();
  w.run({ [B]: 1 }, false, at(0));
  w.run({ [B]: 0 }, false, at(15));
  w.unsent([`${PREFIX}2026-12-26T03:15:00Z FAIL ${A}: value 61, threshold ≤ 60 s`], { [A]: "fail" });
  // The same row, the same value, the same second as at first.
  w.dark({ [B]: 1 }, at(0));
  expect(timed(w.run({ [B]: 1 }, false, at(30)))).toEqual([`03:15:00Z FAIL ${A}`, `03:00:00Z FAIL ${B}`]);
});

test("an alarm of a run that could not save ends also after a run that could write the outbox and not read it", () => {
  const w = stubborn();
  w.run({ [A]: 1, [B]: 0 });
  expect(brief(w.run({ [A]: 1, [B]: 1 }, true))).toEqual([`FAIL ${B}`]);
  w.writeOnly({ [A]: 61, [B]: 0 }, false);
  // The row that failed meanwhile is told once more: nothing says that its line came from a run that did save.
  expect(timed(w.run({ [A]: 61, [B]: 0 }))).toEqual([`03:45:00Z FAIL ${A}`, `03:45:00Z cleared ${B}`]);
  expect(w.run({ [A]: 61, [B]: 0 })).toEqual([]);
});

test("an outbox that comes back while the rows are measured is used: a new alarm is posted although the state cannot be saved", () => {
  mkdirSync(".local", { recursive: true });
  const dir = realpathSync(mkdtempSync(".local/live-schedule-")), outbox = join(dir, "outbox.md"), state = join(dir, "state.json");
  cpSync("ratchet", join(dir, "ratchet"), { recursive: true });
  writeFileSync(join(dir, "ratchet/rows.json"), JSON.stringify({ schema: 1, rows: [A, B].map((id) => rows.find((r: { id: string }) => r.id === id)) }));
  // The probe of A takes away the folder that was in the outbox's place. A is good again, B fails.
  writeFileSync(join(dir, "ratchet/live.ts"), `if (process.argv[2] === "${A}") require("node:fs").rmdirSync(${JSON.stringify(outbox)}); console.log(1);`);
  writeFileSync(state, JSON.stringify({ version: 3, updated_at: "2026-12-26T03:15:00Z", rows: { [A]: "fail", [B]: "pass" }, waiting: {},
    unsent: [`${PREFIX}2026-12-26T03:15:00Z FAIL ${A}: value 61, threshold ≤ 60 s`] }));
  mkdirSync(outbox);
  mkdirSync(`${state}.tmp`);
  const p = Bun.spawnSync([process.execPath, "ratchet/live-schedule.ts"], {
    cwd: dir, env: { ...process.env, TOKENLAYER_RATCHET_OUTBOX: outbox, TOKENLAYER_RATCHET_STATE: state, TOKENLAYER_RATCHET_OVERRIDE: "" },
  });
  expect(p.exitCode).toBe(1);
  expect(p.stderr.toString()).toContain("state.json.tmp");
  expect(brief(existsSync(outbox) ? posts(readFileSync(outbox, "utf8")) : [])).toEqual([`FAIL ${A}`, `FAIL ${B}`]);
});

test("a damaged state and an outbox that cannot be read: the waiting line and the note are kept, and posted once", () => {
  const w = stubborn(), first = w.run({ [B]: 1 });
  w.unsent([first[0]!.replace("03:00:00Z", "03:05:00Z")]);
  writeFileSync(w.state, readFileSync(w.state, "utf8").slice(0, -2));
  w.dark({ [B]: 1 });
  w.run({ [B]: 0 });
  w.run({ [B]: 0 });
  expect(timed(w.posts())).toEqual([`03:00:00Z FAIL ${B}`, `03:05:00Z FAIL ${B}`, expect.stringMatching(/^03:15:00Z NOTE /), `03:15:00Z FAIL ${B}`, `03:30:00Z cleared ${B}`]);
});

test("a damaged file that was moved aside is put back when the new state cannot be saved, so no open alarm is forgotten", () => {
  const w = stubborn();
  // It cannot be opened or copied, only moved.
  mkdirSync(w.state);
  expect(w.run({ [B]: 0 }, true)).toEqual([expect.stringContaining(" NOTE ")]);
  expect(brief(w.run({ [B]: 0 }))).toEqual([expect.stringContaining("NOTE "), `cleared ${B}`]);
});

test("whatever runs cannot save, a reader never takes a failing row for good, and knows every row after a run that could save", () => {
  const w = stubborn(), known: Record<string, string> = {}, seen = { late: 0, stuck: 0 };
  let seed = 7;
  const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  const good: Record<string, number> = { [A]: 1, [B]: 0, [C]: 30 }, over: Record<string, number> = { [A]: 61, [B]: 1, [C]: 9 };
  w.run(good);
  for (let run = 0; run < 400; run++) {
    const stuck = random() < 0.4, truth: Record<string, string> = {}, step: Record<string, Reading> = {};
    for (const id of [A, B, C]) {
      const what = random();
      truth[id] = what < 0.5 ? "good" : what < 0.75 ? "missing" : overFor([]);
      step[id] = truth[id] === "good" ? good[id]! : truth[id] === "missing" ? null : over[id]!;
    }
    // A run with nothing to post saves too, and fails when it cannot.
    read(w.run(step, stuck), known);
    if (stuck) seen.stuck++;
    for (const id of [A, B, C]) {
      const told = known[id] ?? "good";
      if (truth[id] === "good" && stuck) { if (told !== "good") seen.late++; } else expect({ run, id, told }).toEqual({ run, id, told: truth[id]! });
    }
  }
  expect(Math.min(...Object.values(seen))).toBeGreaterThan(50);
}, 30_000);

/** The job over a state file from before missing rows were a state: a `fail` there can mean either. */
function afterInstall(old: string[], steps: Record<string, Reading>[]) {
  mkdirSync(".local", { recursive: true });
  const dir = realpathSync(mkdtempSync(".local/live-schedule-")), outbox = join(dir, "outbox.md"), state = join(dir, "state.json");
  writeFileSync(outbox, "");
  writeFileSync(state, JSON.stringify({ updated_at: "2026-12-26T02:42:00Z", rows: all(old, "fail" as "skip"), waiting: {} }));
  const quiet = spyOn(console, "log").mockImplementation(() => {});
  try {
    return steps.map((step, i) => {
      const before = posts(readFileSync(outbox, "utf8")).length;
      main({ TOKENLAYER_RATCHET_OUTBOX: outbox, TOKENLAYER_RATCHET_STATE: state, TOKENLAYER_RATCHET_OVERRIDE: JSON.stringify({ ...all(liveRows(rows).map((r) => r.id), "skip"), ...step }) },
        new Date(Date.UTC(2026, 11, 26, 3, i * 15)));
      return posts(readFileSync(outbox, "utf8")).slice(before).map((l) => l.slice(PREFIX.length + "2026-12-26T03:00:00Z ".length));
    });
  } finally { quiet.mockRestore(); }
}

test("after the install: a row that failed in an old state file and is now over its limit posts its FAIL, once", () => {
  // The old job may have posted "value MISSING" for it, so silence here would hide a real alarm for as long as it lasts.
  const FAIL = `FAIL ${B}: value 2, threshold ≤ 0 calls (override)`, cleared = `cleared ${B}: value 0, threshold ≤ 0 calls (override)`;
  expect(afterInstall([B], [{ [B]: 2 }, { [B]: 3 }, { [B]: 0 }])).toEqual([[FAIL], [], [cleared]]);
  expect(afterInstall([B], [{}, { [B]: 2 }])).toEqual([[], [FAIL]]);
  expect(afterInstall([B], [{ [B]: 0 }])).toEqual([[cleared]]);
});

test("after the install: rows that failed in an old state file and stay missing post nothing until they can be measured", () => {
  const three = all([A, B, C], null);
  const [first, second, third] = afterInstall([A, B, C], [three, three, { [A]: 60, [B]: 0, [C]: null }]);
  expect([first, second]).toEqual([[], []]);
  expect(third).toEqual([expect.stringMatching(new RegExp(`^cleared 2 rows, measured again and good: ${A}, ${B}; .*still not measured: ${C} `))]);
});

test("a row taken out of the table with its alarm open is closed once, not called good, and starts fresh if it returns", () => {
  const less = liveRows(rows).filter((r) => ![A, B, C, D, slowRow.id].includes(r.id));
  const at = new Date("2026-12-26T03:00:00Z"), good = less.map((row) => ({ row, value: row.ceiling }));
  const open: State = { [A]: "fail", [B]: "missing", [C]: "fail, missing", [D]: "pass", [slowRow.id]: "pass" };
  const gone = plan(good, open, at, { [slowRow.id]: 300 });
  expect(gone.lines).toEqual([A, B, C].map((id) => `${PREFIX}2026-12-26T03:00:00Z cleared ${id}: no longer checked`));
  expect(gone.waiting).toBeUndefined();
  expect(plan(good, gone.state, at).lines).toEqual([]);
  const row = plain.find((r) => r.id === A)!;
  expect(plan([...good, { row, value: 60 }], gone.state, at).lines).toEqual([]);
  expect(plan([...good, { row, value: 61 }], gone.state, at).lines).toEqual([expect.stringContaining(`FAIL ${A}: value 61, `)]);
});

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
