import { expect, test, setSystemTime } from "bun:test";
import { observed, state, models } from "../fable/fixtures";
import { currentReadings } from "../../src/fable/current-readings";
import { labelHash } from "../../src/lib/hash";
import * as core from "../../src/fable/core";
import * as dash from "../../src/dashboard/server";
import { enrich } from "../../src/usage/projection";
import { recoveryEnvelope } from "../../src/usage/recovery-transfer";
import { limitsAnswer } from "../../src/limits/answer";

const now = Math.floor(Date.now() / 1000) * 1000,
  H = 3600000,
  p = "anthropic-ratelimit-unified-",
  F = models[0]!;

const iso = (t: number) => new Date(t).toISOString();
const hash = labelHash("a");
let seed = 0x47503f;
function pick<T>(...xs: T[]): T {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  return xs[(seed >>> 0) % xs.length];
}
const counts: Record<string, Record<string, number>> = {};
function count(k: string, v: string) {
  const b = (counts[k] ??= {});
  b[v] = (b[v] ?? 0) + 1;
}
type Header = { age: number } & Record<string, string | number>;
const claims = ["none", "5h", "five_hour", "7d", "seven_day", "7d_oi"];
function draw(tag: string) {
  const st = pick("none", "allowed", "rejected", "rejected", "allowed", "omitted");
  if (st === "none") return;
  const claim = pick(...claims);
  const directWindow = tag === "a" ? "7d" : "7d_oi";
  const w = pick(directWindow, directWindow, "none", "7d_oi", "none");
  const age = pick(1, 60, 299, 300, 301, 600, 3600, 7200);
  const reset = pick("none", "past", "ahead", "ahead");
  const u = pick("none", "none", "0.2", "0.99", "1");
  const q: Header = { age };
  if (claim !== "none") q["representative-claim"] = claim;
  const direct = w === "none" ? "" : w + "-";
  if (st !== "omitted") q[direct + "status"] = st;
  if (u !== "none") q[direct + "utilization"] = u;
  if (reset !== "none") q[direct + "reset"] = reset;
  if (direct && claim !== "none" && pick(0, 1)) {
    q.status = pick("allowed", "rejected");
    if (reset !== "none") q.reset = reset;
  }
  return q;
}
function random() {
  const x = {
    clock: "",
    reason: "",
    when: "",
    a: draw("a"),
    f: draw("f"),
    pair: pick(false, true),
    flag: pick(false, false, false, false, true),
    cd: pick("none", "none", "none", "none", "cred", "fable", "other"),
    clear: pick("none", "none", "none", "gone", "listed"),
    rows: pick("none", "room", "full", "room"),
    week: pick("none", "none", "room", "full", "unused"),
    oi: pick("none", "none", "room", "full", "unused"),
  };
  if (x.cd !== "none") {
    x.clock = pick("date", "seconds", "past");
    x.reason = pick("quota", "quota", "retry");
  }
  if (x.week !== "none" || x.oi !== "none") x.when = pick("older", "newer");
  if (x.clear === "listed" && !x.a && !x.f) x.a = { age: 7200, "7d-status": "rejected" };
  return x;
}
function header(q: Header | undefined) {
  if (!q) return;
  const { age = 1, ...fields } = q;
  const signals: Record<string, string> = {};
  for (const [k, v] of Object.entries(fields))
    signals[p + k] = k.endsWith("reset") ? String((now + (v === "past" ? -1000 : H)) / 1000) : String(v);
  return { observed_at: iso(now - age * 1000), signals };
}
function fixture(x: ReturnType<typeof random>) {
  const a: core.Observation = {
    ...observed("a"),
    provider: "claude",
    account_type: "oauth",
    quota: header(x.a),
    model_quotas: x.f ? { [F]: header(x.f)! } : {},
  };
  if (x.flag) a.quota_blocked = true;
  if (x.cd && x.cd !== "none")
    a.cooldowns = [
      {
        scope: x.cd === "cred" ? "credential" : "model",
        model_key: x.cd === "other" ? models[1] : F,
        reason: x.reason ?? "quota",
        ...(x.clock === "seconds"
          ? { remaining_seconds: 1800 }
          : { retry_at: iso(now + (x.clock === "past" ? -H : H)) }),
      },
    ];
  const at = now - (x.when === "older" ? 3 * H : 500);
  const r: core.RecoveryCheck = { index: "a", checkedAt: at, result: "checked" };
  if (x.clear && x.clear !== "none") {
    r.superseded = x.clear === "listed" ? [a.quota, a.model_quotas![F]].filter(Boolean).map(core.quotaKey) : ["old"];
    r.result = "cleared";
  }
  const unused: ("weekly" | "fable")[] = [];
  for (const [k, v] of [
    ["weekly", x.week],
    ["fable", x.oi],
  ] as const) {
    if (v === "unused") unused.push(k);
    if (v === "full" || v === "room")
      (r.meters ??= {})[k] = { source: "usage", observedAt: at, utilization: v === "full" ? 1 : 0.05, reset: now + H };
  }
  if (unused.length)
    r.idle = {
      at,
      weekly: r.meters?.weekly?.utilization ?? 0,
      five: 0,
      fable: r.meters?.fable?.utilization ?? 0,
      unused,
    };
  const s: core.State = { ...state(), mode: "partition", fableSplit: "reset-first", recovery: { a: r } };
  const b: core.Observation = { ...observed("b", 0.3, 0.3), provider: "claude", account_type: "oauth" };
  b.quota!.signals![p + "7d-reset"] = String((now + 2 * H) / 1000);
  const obs = x.pair ? [a, b] : [a];
  const rows =
    !x.rows || x.rows === "none"
      ? []
      : ["weekly", "fable"].map((meter) => ({
          meter,
          credential: hash,
          at: now - 4 * H,
          u: x.rows === "full" ? 1 : 0.4,
          reset: now + H,
        }));
  return { a, r, s, obs, rows };
}
async function read(x: ReturnType<typeof random>) {
  const { a, r, s, obs, rows } = fixture(x);

  // Ask the planner again with only weekly signals so unrelated holds cannot prove weekly exhaustion.
  const rank = core.drainRank(s, a, now).rank,
    stripped = structuredClone(core.currentQuota(s, a, now));
  stripped.quota_blocked = false;
  stripped.cooldowns = [];
  const z = stripped.quota?.signals ?? {};
  for (const k of Object.keys(z))
    if (
      !k.startsWith(p + "7d-") &&
      !(
        ["7d", "seven_day"].includes(z[p + "representative-claim"]) &&
        ["status", "reset", "utilization", "representative-claim"].includes(k.slice(p.length))
      )
    )
      delete z[k];
  const week = core.drainRank(
    { ...s, recovery: { a: { index: "a", checkedAt: r.checkedAt, result: "checked", meters: r.meters } } },
    stripped,
    now,
  ).rank;
  const f = dash.fableLimited(s, a, true, now);
  const files = obs.map((c: core.Observation) => currentReadings(s.recovery![c.id], c, now).shown);
  const transfer = { files, recovery_meters: recoveryEnvelope(s, now, obs) };
  const account = enrich(JSON.parse(JSON.stringify(transfer)), [], now).accounts.find((c) => c.label === hash)!;
  const ch = { queryJSON: async <T,>(sql: string) => (sql.includes("proxy_usage") ? rows : []) as T[] };
  const limits = (
    await limitsAnswer(ch, {
      observations: async () => obs,
      quota: dash.quota,
      ranks: dash.selectorRanks,
      model: F,
      state: () => s,
    })()
  ).cards[0]!.limits;
  return {
    rank,
    week,
    f,
    file: [account.left_pct, account.fable_left_pct],
    page: limits.map((l) => l.each.find((c) => c.account === hash)?.left ?? null),
    pool: limits.map((l) => l.left),
  };
}
function failures(x: ReturnType<typeof random>, y: Awaited<ReturnType<typeof read>>) {
  const { rank, week, f, file, page, pool } = y,
    bad: string[] = [];
  const room = (i: number) => (file[i] ?? 0) > 0 || (page[i] ?? 0) > 0;
  const weeklyClaim = ["7d", "seven_day"].includes(String(x.a?.["representative-claim"])) && x.a?.reset !== "past";
  const rep = weeklyClaim && x.a?.status === "rejected";
  // A newer usage read can precede the clear of an old representative hold.
  const early =
    weeklyClaim && (rep || x.a?.utilization === "1") &&
    (x.a?.age ?? 0) > 300 &&
    x.when === "newer" &&
    x.week === "room";
  if (rank === 2 && week === 2 && !early) {
    count(
      "weekly",
      rep ? (x.a?.["7d-utilization"] ? "rep+direct" : "rep") : x.a?.["7d-status"] === "rejected" ? "direct" : "full",
    );
    if (room(0)) bad.push("week");
    if ((page[1] ?? 0) > 0) bad.push("week-gate");
  }
  if (f === true) {
    const refusal = (q: Header | undefined) =>
      q?.["7d_oi-status"] === "rejected" || (q?.["representative-claim"] === "7d_oi" && q.status === "rejected");
    count("Fable", refusal(x.a) && !refusal(x.f) ? "F-account" : refusal(x.f) && !refusal(x.a) ? "F-model" : "F-both");
    if (room(1)) bad.push("Fable");
    if (x.a?.["7d_oi-utilization"] && !x.a?.["7d_oi-status"] && refusal(x.f)) count("Fable", "F-silent");
  }
  // A refusal can age out of planning before its reset. Earlier room still cannot fill the gap.
  const refused = (q: Header) => {
    const main = q["representative-claim"] === "7d_oi";
    return (q["7d_oi-status"] ?? (main && q.status)) === "rejected" &&
      (q["7d_oi-reset"] ?? (main && q.reset)) !== "past";
  };
  const last = [x.a, x.f].filter((q): q is Header => !!q && (refused(q) || !!q["7d_oi-utilization"]))
    .sort((a, b) => a.age - b.age)[0];
  if (x.clear !== "listed" && last && last.age > 300 && refused(last) && !last["7d_oi-utilization"] &&
      !(x.when === "newer" && x.oi !== "none")) {
    count("older", "refused");
    if (room(1)) bad.push("older-refusal");
  }
  const live = x.cd && x.cd !== "none" && x.clock !== "past" && x.reason !== "retry";
  if (!x.flag && !live && x.clear !== "none") {
    for (const [i, key] of [
      [0, "week"],
      [1, "oi"],
    ] as const)
      if (
        (!x[key] || x[key] === "none") &&
        (x.clear === "listed" || (!x.a && (i === 0 || !x.f))) &&
        (file[i] !== null || pool[i] !== null)
      )
        bad.push("cleared-" + key);
  }
  if ((x.flag || (live && x.cd === "cred")) && !x.a && (room(0) || (page[1] ?? 0) > 0)) bad.push("unexplained");
  if (live && x.cd === "fable" && !x.f && !x.a && room(1)) bad.push("F-hold");
  if (x.pair)
    for (let i = 0; i < 2; i++)
      if (pool[i] != null && Math.abs(pool[i]! - (page[i] ?? 0) - 70) > 0.001) bad.push("pool");
  return bad;
}
test("current room follows weekly rank and the Fable plan across seeded observations", async () => {
  setSystemTime(now);
  try {
    const hits: Record<string, number> = {};
    let first;
    for (let i = 0; i < 1200; i++) {
      const x = random(),
        y = await read(x),
        bad = failures(x, y);
      if (bad.length) first ??= { x, y, bad };
      for (const k of bad) hits[k] = (hits[k] ?? 0) + 1;
    }
    expect(counts.weekly).toEqual({ rep: 64, full: 185, direct: 89, "rep+direct": 15 });
    expect(counts.Fable).toEqual({ "F-account": 33, "F-model": 86, "F-both": 14, "F-silent": 5 });
    expect(counts.older).toEqual({ refused: 35 });
    expect({ hits, first }).toEqual({ hits: {}, first: undefined });
  } finally {
    setSystemTime();
  }
});
