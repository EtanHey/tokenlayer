import { expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { liveRows, plan } from "../../ratchet/live-schedule";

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
