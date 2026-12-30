// Decisions the rollup makes before writing, without ClickHouse: which recomputed rows it publishes, which stored rows it
// supersedes, and which stored groups it leaves alone. Cases from the #303 reviews (R1 and R2) plus ordinary controls.
import { describe, expect, test } from "bun:test";
import { recentDay } from "../support/recent-day";
import { planRollupWrites } from "../../src/usage-daily/plan";
import { DAILY_COUNTERS, dailyRowKey, type UsageDailyRow } from "../../src/usage-daily/types";

const DAY = recentDay(2);
const RETAINED_FROM = recentDay(28);
type Patch = Partial<UsageDailyRow>;
const vec = (n: number) => ({ input_tokens: n, output_tokens: n, cache_read_tokens: n, cache_creation_tokens: n, reasoning_tokens: n });
const row = (n: number, patch: Patch = {}): UsageDailyRow => ({
  day: DAY, machine: "m1", harness: "t3", client: "t3-code", project: "tokenlayer", model: "",
  sessions: 1, messages: 1, ...vec(n), source: "rollup", source_paths: 1, ...patch,
});
const agy = (n: number, patch: Patch = {}) => row(n, { harness: "antigravity", ...patch });
const claude = (n: number, patch: Patch = {}) =>
  row(n, { harness: "claude", client: "claude-code", project: "voicelayer", model: "claude-opus-5-5", ...patch });

/** Plan, then apply it the way writeDailyDiff does: upsert published rows, zero superseded ones. */
function run(stored: UsageDailyRow[], computed: UsageDailyRow[], owned = (_: UsageDailyRow) => true, fromGits: UsageDailyRow[] = []) {
  const plan = planRollupWrites({ computed, fromGits, existing: stored, owned, retainedFromDay: RETAINED_FROM });
  const after = new Map(stored.map(r => [dailyRowKey(r), r]));
  const published = new Set(plan.rows.map(dailyRowKey));
  for (const prev of stored) if (!published.has(dailyRowKey(prev)) && plan.tombstone(prev)) after.delete(dailyRowKey(prev));
  for (const r of plan.rows) after.set(dailyRowKey(r), r);
  return { plan, after: [...after.values()] };
}
/** Every counter per machine x day x project x model, across harness and client. */
function vectors(rows: UsageDailyRow[]) {
  const out: Record<string, number[]> = {};
  for (const r of rows) {
    const k = `${r.machine}|${r.day}|${r.project}|${r.model}`;
    const v = (out[k] ??= DAILY_COUNTERS.map(() => 0));
    DAILY_COUNTERS.forEach((c, i) => { v[i] = v[i]! + r[c]; });
  }
  return out;
}
const labels = (rows: UsageDailyRow[]) =>
  rows.map(r => `${r.day} ${r.harness}/${r.client} ${r.project}/${r.model || "-"} ${r.input_tokens} ${r.source}`).sort();

test("only copies in the same daily row can explain a stamped loss, counter by counter", () => {
  const current = claude(6, { client: "t3-stamped" });
  const old = { ...current, ...vec(14) };
  const copy = { ...current, ...vec(8) };
  const plan = (stored = old, copied = [copy], retainedFromDay = RETAINED_FROM) =>
    planRollupWrites({ existing: [stored], computed: [current], copied, fromGits: [], owned: () => true, retainedFromDay });
  expect(plan().held).toEqual([]);
  expect(plan().rows).toEqual([current]);
  for (const counter of DAILY_COUNTERS) {
    expect(plan({ ...old, [counter]: 15 }).held[0]?.reason).toBe("would-lower");
  }
  expect(plan(old, [{ ...copy, project: "other" }]).held[0]?.reason).toBe("would-lower");
  expect(plan(old, [copy], recentDay(1)).held[0]?.reason).toBe("near-expiry");
  expect(JSON.stringify(plan(old, []))).toBe(JSON.stringify(run([old], [current]).plan));
});

test("without copy evidence the plan lowers ordinary Claude rows but holds SDK and stamped families", () => {
  for (const client of ["claude-code", "claude-code-scripted", "agent-sdk", "t3-stamped"] as const) {
    const stored = Array.from({ length: 7 }, (_, i) => claude(14, {
      day: recentDay(i), client, messages: 14, source_paths: 3,
    }));
    const computed = stored.map(r => ({ ...r, ...vec(6), messages: 6 }));
    const { plan, after } = run(stored, computed);
    if (client === "agent-sdk" || client === "t3-stamped") {
      expect(plan.held.map(h => [h.day, h.reason])).toEqual(stored.map(r => [r.day, "would-lower"]));
      expect(plan.rows).toEqual([]);
      expect(after).toEqual(stored);
    } else {
      expect(plan.held).toEqual([]);
      expect(plan.rows).toEqual(computed);
      expect(after).toEqual(computed);
    }
  }
});

describe("ordinary relabelling of legacy T3 rows the rollup wrote", () => {
  const usage = (project: string, n: number, harness = "codex", patch: Patch = {}) =>
    row(0, { project, harness, input_tokens: n, ...patch });
  const old = usage("A", 300, "t3"), a = usage("A", 300), b = usage("B", 300);
  const backfill = { ...old, source: "backfill" as const };
  const twin = { ...b, source: "backfill" as const };
  const local = agy(0, { project: "A", input_tokens: 300 });
  const inbound = agy(0, { project: "C", output_tokens: 50 });
  const moved = usage("D", 300, "t3");
  const legacy = usage("C", 400, "claude"), refreshed = usage("C", 399, "claude");
  const arrival = usage("C", 300, "t3"), split = agy(0, { project: "C", input_tokens: 100 });
  const linked = [old, twin, legacy, { ...split, project: "D", source: "backfill" as const }];
  const genericTwin = { ...backfill, project: "B" };
  const extraOutput = { ...old, output_tokens: 1 };
  const controls = [{ ...old, machine: "m2" }, { ...old, model: "other" }];
  const kept = "300 tokens kept, some may be counted twice";
  const cases: [string, UsageDailyRow[], UsageDailyRow[], UsageDailyRow[], UsageDailyRow[]?, string?, number?][] = [
    ["both keys change", [old], [b], [b]],
    ["split or lost history", [old], [usage("A", 200), usage("B", 150)], [old, usage("B", 150)], [], kept],
    ["one gain for two labels", [old, usage("D", 300)], [b], [old, b], [], undefined, 1],
    ["backfilled sender", [backfill], [b], [backfill, b]],
    ["whole loss exceeds net", [old], [usage("A", 100), b], [old, b], [], kept],
    ["net match", [old], [usage("A", 200), usage("B", 100)], [usage("A", 200), usage("B", 100)]],
    ["net output short", [extraOutput], [usage("A", 200), usage("B", 100)], [extraOutput, usage("B", 100)], [], "301 tokens kept, some may be counted twice"],
    ["no computed peer", [old, usage("D", 50, "claude")], [], [old], [], "", 1],
    ["unverified twin", [old, { ...b, project: "D", source: "backfill" }], [b],
      [old, { ...b, project: "D", source: "backfill" }], [], ""],
    ["withheld twin and an independent local relabel", [old, twin], [a, local], [twin, local], [], "", 1],
    ["withheld twin and a verified move", [old, twin], [a, moved], [twin, moved], [], "", 1],
    ["withheld twin blocks an inbound move", [old, twin, inbound], [a, { ...inbound, project: "A" }], [old, twin, inbound]],
    ["withheld twins at both ends of a move", linked, [a, arrival, split], linked],
    ["legacy-only refresh beside a withheld twin", [legacy, genericTwin], [refreshed, arrival], [refreshed, genericTwin], [], "", 1],
    ["history gone", [old], [], [old], [], ""],
    ["same project", [old], [a], [a]],
    ["same project grows", [old], [usage("A", 350)], [usage("A", 350)]],
    ["generic remainder", [old], [usage("A", 100, "t3"), usage("A", 250)], [usage("A", 100, "t3"), usage("A", 250)]],
    ["short by one", [old], [usage("A", 299)], [old]],
    ["known arrival", [{ ...old, project: "Gits" }], [usage("B", 350)], [usage("B", 350)], [b]],
    ["backfilled", [backfill], [a], [backfill]],
    ["already native", [a], [b], [b]],
    ["never reverse", [a], [usage("B", 300, "t3")], [a, usage("B", 300, "t3")]],
    ["different clients", [a], [agy(0, { project: "B", input_tokens: 300 })], [a, agy(0, { project: "B", input_tokens: 300 })]],
    ["surplus at named repo", [old], [usage("B", 350)], [old, usage("B", 350)]],
    ["short at new repo", [old], [usage("B", 299)], [old, usage("B", 299)]],
    ["two destinations", [old], [b, usage("C", 300)], [old, b, usage("C", 300)]],
    ["two losses", [old, usage("C", 300, "t3")], [b], [old, usage("C", 300, "t3"), b]],
    ["counter short", [extraOutput], [b], [extraOutput, b]],
    ["held destination", [old, { ...backfill, project: "B" }], [b], [old, { ...backfill, project: "B" }], [], ""],
    ["unknown destination", [old], [usage("(other)", 400, "t3")], [usage("(other)", 400, "t3")]],
    ["Gits destination", [old], [usage("Gits", 400, "t3")], [usage("Gits", 400, "t3")]],
  ];
  for (const [name, stored, computed, expected, arrivals, warning, held] of cases) {
    test(`daily moves: ${name}`, () => {
      const next = [...computed, ...controls];
      const { after, plan } = run([...stored, ...controls], next, undefined, arrivals);
      const total = (rows: UsageDailyRow[]) => rows.reduce((sum, r) => sum + r.input_tokens, 0);
      expect(total(after) - total(controls)).toBe(total(expected));
      expect(new Set(after)).toEqual(new Set([...expected, ...controls]));
      expect(plan.held.length).toBe(held ?? (expected.some(r => stored.includes(r)) ? stored.length : 0));
      if (warning !== undefined) expect(plan.held[0]?.warning ?? "").toBe(warning);
      expect(run(after, next, undefined, arrivals).after).toEqual(after);
    });
  }

  test("daily moves: a withheld twin cannot erase a balanced local relabel on retry", () => {
    const stored = [old, twin];
    let state = stored;
    for (let attempt = 0; attempt < 3; attempt++) {
      const { after, plan } = run(state, [a]);
      expect(after.reduce((sum, r) => sum + r.input_tokens, 0)).toBe(600);
      expect(after).toEqual(stored);
      expect(plan.rows).toEqual([]);
      expect(plan.held.map(h => [h.project, h.reason, h.warning]).sort()).toEqual([
        ["A", "would-lower", kept], ["B", "unverified-source", undefined],
      ]);
      state = after;
    }
  });

  test("daily moves: a withheld twin keeps a legacy sender skipped by the first pass", () => {
    const sender = usage("C", 50, "claude");
    const stored = [old, twin, sender];
    const computed = [a, { ...sender, project: "A" }];
    let state = stored;
    for (let attempt = 0; attempt < 3; attempt++) {
      const { after, plan } = run(state, computed);
      expect(after.reduce((sum, r) => sum + r.input_tokens, 0)).toBe(650);
      expect(after).toEqual(stored);
      expect(plan.rows).toEqual([]);
      expect(plan.held.find(h => h.project === "C")?.reason).toBe("would-lower");
      expect(plan.held.find(h => h.project === "A")?.warning).toBe(kept);
      state = after;
    }
  });

  test("daily moves: a withheld twin blocks D to C to A but leaves E to F alone", () => {
    // C looks balanced because D replaces all five counters. Visit D's move first.
    const upstream = agy(50, { project: "D" });
    const middle = row(50, { project: "C", harness: "claude" });
    const independent = row(7, { project: "E", client: "t3-stamped" });
    const destination = { ...independent, project: "F" };
    const retained = [upstream, middle, old, twin];
    const computed = [{ ...upstream, project: "C" }, { ...middle, project: "A" }, a, destination];
    let state = [...retained, independent];
    for (let attempt = 0; attempt < 3; attempt++) {
      const { after, plan } = run(state, computed);
      expect(plan.rows).toEqual([destination]);
      expect(after).toEqual([...retained, destination]);
      expect(plan.held.map(h => h.project).sort()).toEqual(["A", "B", "C", "D"]);
      state = after;
    }
  });

  for (const counter of DAILY_COUNTERS) {
    test(`daily moves: a withheld twin cannot cover a local drop in ${counter}`, () => {
      const generic = row(10, { project: "A" });
      const native = row(1, { project: "A", harness: "codex" });
      const stored = [generic, { ...native, project: "B", source: "backfill" as const }];
      expect(run(stored, [{ ...generic, [counter]: 9 }, native]).after).toEqual(stored);
    });
  }

  test("daily moves: a later hold keeps the warning for a published destination", () => {
    const peer = usage("B", 10, "t3");
    const first = run([old, peer], [peer, usage("B", 299)]);
    const second = run(first.after, [peer, usage("B", 250)]);
    expect(second.after).toEqual([old, peer, usage("B", 299)]);
    for (const { plan } of [first, second]) {
      expect(plan.held.find(h => h.project === "A")?.warning).toBe("300 tokens may be counted twice");
    }
  });

  test("a legacy day survives missing history, then moves to Codex and its corrected project once", () => {
    const stored = [row(300)];
    const codex = [row(300, { harness: "codex" })];
    const corrected = [row(300, { harness: "codex", project: "brainlayer" })];
    expect(run(stored, []).after).toEqual(stored);
    expect(run(stored, [row(299, { harness: "codex" })]).after).toEqual(stored);
    const relabelled = run(stored, codex).after;
    expect(relabelled).toEqual(codex);
    const moved = run(relabelled, corrected).after;
    expect(moved).toEqual(corrected);
    expect(run(moved, corrected).after).toEqual(corrected);
  });

  test("T3 Codex cannot double a backfill, erase missing history or fund a loss with new generic usage", () => {
    const codex = (n: number) => row(n, { harness: "codex" });
    const backfill = [row(300, { source: "backfill" })];
    expect(run(backfill, [codex(300)]).after).toEqual(backfill);
    expect(run([row(300)], []).after).toEqual([row(300)]);
    const split = [row(100), codex(200)];
    expect(run([row(300)], split).after).toEqual(split);
    expect(run(split, [row(200), codex(100)]).after).toEqual(split);
  });

  test("an equal legacy row moves to Antigravity in T3 with every counter, and a retry changes nothing", () => {
    const stored = [row(300)];
    const { plan, after } = run(stored, [agy(300)]);
    expect(plan.held).toEqual([]);
    expect(labels(after)).toEqual([`${DAY} antigravity/t3-code tokenlayer/- 300 rollup`]);
    expect(vectors(after)).toEqual(vectors(stored));
    const retry = run(after, [agy(300)]);
    expect(retry.plan.held).toEqual([]);
    expect(labels(retry.after)).toEqual(labels(after));
  });

  test("a mixed generic and native legacy row splits when both have grown, keeping exact models", () => {
    const stored = [row(300, { model: "gemini-4-neon" })];
    const { plan, after } = run(stored, [row(100, { model: "gemini-4-neon" }), agy(250, { model: "gemini-4-neon" })]);
    expect(plan.held).toEqual([]);
    expect(labels(after)).toEqual([
      `${DAY} antigravity/t3-code tokenlayer/gemini-4-neon 250 rollup`, `${DAY} t3/t3-code tokenlayer/gemini-4-neon 100 rollup`]);
  });

  test("rows outside the T3 family keep the rollup's usual behaviour (a late harness change moves its key)", () => {
    const { plan, after } = run([claude(100, { client: "other" })], [claude(100, { harness: "t3", client: "t3-code" })]);
    expect(plan.held).toEqual([]);
    expect(labels(after)).toEqual([`${DAY} t3/t3-code voicelayer/claude-opus-5-5 100 rollup`]);
  });
});

describe("days stored under `Gits`, T3's newer worktree folder, move to the real repo", () => {
  const stamped = (n: number, patch: Patch = {}) => row(n, { client: "t3-stamped", model: "claude-opus-5-6", ...patch });
  const generic = (n: number, patch: Patch = {}) => row(n, { model: "claude-opus-5-6", ...patch });
  const gits = { project: "Gits" }, brainlayer = { project: "brainlayer" }, golems = { project: "golems" };
  const move = (stored: UsageDailyRow[], computed: UsageDailyRow[], fromGits: UsageDailyRow[]) => run(stored, computed, undefined, fromGits);
  /** Every counter per machine x day x harness x client x model, over all projects. */
  const totals = (rows: UsageDailyRow[]) => vectors(rows.map(r => ({ ...r, project: `${r.harness}/${r.client}` })));

  test("a T3-stamped row moves and is not counted under both names; a second run changes nothing", () => {
    const stored = [stamped(300, gits)];
    const computed = [stamped(200, brainlayer), stamped(100, { project: "etanheyman.com" })];
    const { plan, after } = move(stored, computed, computed);
    expect(plan.held).toEqual([]);
    expect(labels(after)).toEqual(labels(computed));
    expect(totals(after)).toEqual(totals(stored));
    const retry = move(after, computed, computed);
    expect(retry.plan.held).toEqual([]);
    expect(retry.after).toEqual(after);
  });

  test("tokens join a repo that already has its own row, with stamped, generic and Antigravity rows on the same day", () => {
    const stored = [stamped(300, gits), generic(40, gits), agy(9, { model: "claude-opus-5-6", ...gits }), stamped(50, brainlayer), generic(7, golems), claude(5)];
    const fromGits = [stamped(300, brainlayer), generic(40, brainlayer), agy(9, { model: "claude-opus-5-6", ...golems })];
    const computed = [stamped(350, brainlayer), generic(40, brainlayer), agy(9, { model: "claude-opus-5-6", ...golems }), generic(7, golems), claude(5)];
    const { plan, after } = move(stored, computed, fromGits);
    expect(plan.held).toEqual([]);
    expect(labels(after)).toEqual(labels(computed));
    expect(totals(after)).toEqual(totals(stored));
    expect(move(after, computed, fromGits).after).toEqual(after);
  });

  test("a generic row moves with its unit: it is never dropped while its repo is held", () => {
    // golems lost stamped tokens on its own, so its recomputed rows cannot be published; the Gits row must then stay.
    const stored = [generic(40, gits), stamped(50, golems)];
    const { plan, after } = move(stored, [generic(40, golems), stamped(20, golems)], [generic(40, golems)]);
    expect(plan.held.map(h => [h.project, h.reason])).toEqual([["Gits", "would-lower"]]);
    expect(after).toEqual(stored);
  });

  test("another repo's own new usage cannot hide tokens missing from the Gits sessions", () => {
    const stored = [stamped(300, gits), stamped(50, brainlayer)];
    const { plan, after } = move(stored, [stamped(390, brainlayer)], [stamped(299, brainlayer)]);
    expect(plan.held.map(h => h.reason)).toEqual(["would-lower"]);
    expect(after).toEqual(stored);
  });

  test("tokens arriving from Gits cannot hide a loss in the repo they join", () => {
    const stored = [stamped(300, gits), stamped(50, brainlayer)];
    const { plan, after } = move(stored, [stamped(349, brainlayer)], [stamped(300, brainlayer)]);
    expect(plan.held.map(h => h.reason)).toEqual(["would-lower"]);
    expect(after).toEqual(stored);
  });

  test("a repo no Gits session went to is still judged alone, and its refusal does not stop the move", () => {
    const stored = [stamped(300, gits), stamped(50, golems)];
    const { plan, after } = move(stored, [stamped(300, brainlayer), stamped(20, golems)], [stamped(300, brainlayer)]);
    expect(plan.held.map(h => [h.project, h.reason])).toEqual([["golems", "would-lower"]]);
    expect(labels(after)).toEqual(labels([stamped(300, brainlayer), stamped(50, golems)]));
  });

  test("Gits rows a backfill wrote, or on a day about to expire, stay as stored and nothing is added", () => {
    for (const [patch, reason] of [[{ source: "backfill" }, "unverified-source"], [{ day: recentDay(29) }, "near-expiry"]] as const) {
      const day = "day" in patch ? { day: patch.day } : {};
      const stored = [generic(300, { ...gits, ...patch })];
      const { plan, after } = move(stored, [generic(300, { ...brainlayer, ...day })], [generic(300, { ...brainlayer, ...day })]);
      expect(plan.held.map(h => h.reason)).toEqual([reason]);
      expect(after).toEqual(stored);
    }
  });
});

describe("a session's folder appears or disappears", () => {
  const use = (project: string, output_tokens = 100, patch: Patch = {}) =>
    row(0, { client: "t3-stamped", project, output_tokens, ...patch });
  const total = (rows: UsageDailyRow[]) => rows.reduce((sum, r) => sum + r.output_tokens, 0);

  for (const [before, now, fromGits] of [
    ["Gits", "(other)", false], ["(other)", "repo", true], ["repo", "(other)", false],
    ["Gits", "repo", true], // control: the former rule still accounts for the whole move
  ] as const) {
    test(`${before} to ${now} counts 100 once, even on retry`, () => {
      let stored = [use(before)];
      const computed = [use(now)];
      for (let attempt = 0; attempt < 2; attempt++) {
        const { after, plan } = run(stored, computed, undefined, fromGits ? computed : []);
        expect(total(after)).toBe(100);
        expect(after).toEqual(computed);
        expect(plan.held).toEqual([]);
        stored = after;
      }
    });
  }

  test("one of two sessions moves into an existing key while another project grows", () => {
    const stored = [use("(other)", 120, { sessions: 2, messages: 2 }), use("repo", 30), use("third", 8)];
    const computed = [use("(other)", 20), use("repo", 130, { sessions: 2, messages: 2 }), use("third", 15)];
    const { after, plan } = run(stored, computed, undefined, [use("repo")]);
    expect(total(after)).toBe(165);
    expect(after).toEqual(computed);
    expect(plan.held).toEqual([]);
  });

  test("partial evidence keeps only the loss and reports a possible double count", () => {
    const old = use("(other)", 100, { input_tokens: 10 });
    const growth = use("repo", 13, { model: "another" });
    const computed = [use("repo", 100, { input_tokens: 9 }), growth];
    const { after, plan } = run([old], computed);
    expect(after).toEqual([old, ...computed]);
    expect(plan.held).toMatchObject([{ project: "(other)", day: DAY, reason: "would-lower",
      warning: "110 tokens may be counted twice" }]);
  });

  test("new use in the sending and receiving projects is still published", () => {
    const stored = [use("repo"), use("(other)", 30)];
    const computed = [use("repo", 17), use("(other)", 141)];
    expect(run(stored, computed).after).toEqual(computed);
  });

  test("a warning counts reasoning inside output and names a reasoning-only loss", () => {
    const old = use("repo", 100, { reasoning_tokens: 20 });
    expect(run([old], [use("repo", 90)]).plan.held[0]?.warning).toBe("10 tokens may be counted twice");
    expect(run([old], [use("repo")]).plan.held[0]?.warning).toBe("20 reasoning tokens may be counted twice");
  });

  test("two indistinguishable destinations both publish, even on retry", () => {
    const old = use("(other)");
    let stored = [old];
    const computed = [use("one"), use("two")];
    for (let i = 0; i < 2; i++) {
      const { after, plan } = run(stored, computed);
      expect(after).toEqual([old, ...computed]);
      expect(plan.held).toMatchObject([{ project: "(other)", reason: "would-lower" }]);
      stored = after;
    }
  });

  test("a hold in the receiving project also keeps the sending key", () => {
    const stored = [use("(other)"), use("repo", 30, { client: "agent-sdk", harness: "claude" })];
    const { after, plan } = run(stored, [use("repo")]);
    expect(after).toEqual(stored);
    expect(plan.held.map(h => h.project).sort()).toEqual(["(other)", "repo"]);
  });

  const rows = (amounts: Record<string, number>, patch: Patch = {}) =>
    Object.entries(amounts).map(([project, n]) => use(project, n, patch));
  for (const [name, before, first, next, expected, held] of [
    ["a one-token loss", { A: 100, B: 50 }, { A: 99, B: 50000, C: 90000 }, { A: 99, B: 50000, C: 90000 }, 140100, ["A"]],
    ["two possible destinations", { "(other)": 100, third: 8 }, { repo: 105, third: 15 }, { repo: 1000, third: 2000 }, 3100, ["(other)"]],
    ["a surplus between named projects", { A: 100, B: 30 }, { B: 135 }, { B: 5000 }, 5100, ["A"]],
    ["two losses with exact gains", { A: 100, C: 40 }, { B: 100, D: 40 }, { B: 100, D: 40, E: 7000 }, 7280, ["A", "C"]],
  ] as const) {
    test(`unrelated growth still lands after ${name}`, () => {
      const once = run(rows(before), rows(first));
      const twice = run(once.after, rows(next));
      expect(total(twice.after)).toBe(expected);
      expect(total(once.after)).toBeGreaterThanOrEqual(total(rows(first)));
      expect(twice.plan.held.map(h => h.project)).toEqual([...held]);
      if (expected === 140100) expect(twice.plan.held[0]?.warning).toBe("1 token may be counted twice");
    });
  }

  test("a backfilled Codex key refreshes even as a second project grows", () => {
    const codex = { harness: "codex", client: "codex-cli" };
    const before = [use("A", 100, { ...codex, source: "backfill" }), use("B", 10, codex)];
    const { after, plan } = run(before, rows({ A: 90, B: 5000 }, codex));
    expect(total(after)).toBe(5090);
    expect(plan.held).toEqual([]);
  });

  test("outside T3 only a vanished backfilled key stops an exact transfer", () => {
    const codex = { harness: "codex", client: "codex-cli" };
    const backfilled = use("A", 100, { ...codex, source: "backfill" });
    expect(run([backfilled], [use("B", 100, codex)]).after).toEqual([backfilled]);
    const fresh = rows({ A: 90, B: 5000 }, codex);
    const { after, plan } = run([use("A", 100, codex)], fresh);
    expect(after).toEqual(fresh);
    expect(plan.held).toEqual([]);
  });

  test("the known Gits share moves alongside a session that lost its folder", () => {
    const known = use("repo", 40);
    const computed = [known, use("(other)", 60)];
    for (const name of ["Gits", "gits"]) {
      const { after, plan } = run([use(name)], computed, undefined, [known]);
      expect(after).toEqual(computed);
      expect(plan.held).toEqual([]);
    }
  });

  for (const label of [{ client: "t3-stamped" }, { client: "agent-sdk", harness: "claude" }]) {
    for (const [project, other] of [["Gits", "gits"], ["gits", "Gits"]] as const) {
      const backfill = { ...label, source: "backfill" as const };
      const stored = [use(project, 100, backfill), use(other, 100, backfill)];

      test(`case-sensitive ${label.client} backfills both survive with ${project} first`, () => {
        const { after, plan } = run(stored, []);
        expect(after).toEqual(stored);
        expect(plan.held.map(h => h.project).sort()).toEqual(["Gits", "gits"]);
      });

      test(`case-sensitive ${label.client} refresh updates only ${project}`, () => {
        const fresh = use(project, 125, label);
        const { after, plan } = run(stored, [fresh]);
        expect(after).toEqual([fresh, stored[1]]);
        expect(plan.held).toMatchObject([{ project: other, reason: "unverified-source" }]);
      });
    }

    test(`a backfilled ${label.client} can refresh but cannot move`, () => {
      for (const project of ["Gits", "(other)", "repo"]) {
        const stored = [use(project, 100, { ...label, source: "backfill" })];
        const computed = [use("destination", 100, label)];
        const { after, plan } = run(stored, computed, undefined, computed);
        expect(after).toEqual(stored);
        expect(plan.held).toMatchObject([{ reason: "unverified-source" }]);
        const refreshed = [use(project, 125, label)];
        expect(run(stored, refreshed).after).toEqual(refreshed);
      }
    });
  }

  for (const label of [{ harness: "codex", client: "codex-cli" }, { client: "t3-stamped" }]) {
    test(`a withheld ${label.client} arrival keeps its existing 50 tokens on both runs`, () => {
      const initial = [use("A", 100, { ...label, source: "backfill" }), use("B", 50, label)];
      let stored = initial;
      for (let attempt = 0; attempt < 2; attempt++) {
        const { after, plan } = run(stored, [use("B", 150, label)]);
        expect(total(after)).toBe(150);
        expect(after).toEqual(initial);
        expect(plan.held[0]?.warning).toBeUndefined();
        stored = after;
      }
    });
  }

  for (const label of [{ client: "t3-stamped" }, { harness: "claude", client: "agent-sdk" }]) {
    test(`a backfilled ${label.client} Gits row stays while the repo grows`, () => {
      const old = use("Gits", 100, { ...label, source: "backfill" });
      const fresh = use("repo", 5000, label);
      let stored = [old, use("repo", 10, label)];
      for (let attempt = 0; attempt < 2; attempt++) {
        const { after, plan } = run(stored, [fresh], undefined, [use("repo", 100, label)]);
        expect(total(after)).toBe(5100);
        expect(after).toEqual([old, fresh]);
        expect(plan.held).toMatchObject([{ project: "Gits", reason: "unverified-source", warning: "100 tokens may be counted twice" }]);
        stored = after;
      }
    });
  }

  test("a generic T3 backfill still holds its joined repo", () => {
    const generic = { client: "t3-code" };
    const stored = [use("Gits", 100, { ...generic, source: "backfill" }), use("repo", 10, generic)];
    expect(run(stored, [use("repo", 5000, generic)], undefined, [use("repo", 100, generic)]).after).toEqual(stored);
  });

  test("seed 157: days with moves, real losses and growth stay between truth and main", () => {
    let seed = 157;
    const pick = (n: number) => ((seed = (Math.imul(seed, 1664525) + 0x3c6ef35f) >>> 0) >>> 8) % n;
    let holds = 0, moves = 0;
    for (let trial = 0; trial < 60; trial++) {
      const day = recentDay(1 + pick(20));
      const projects = ["(other)", "alpha", "beta", "gamma", "sdk"];
      let truth = projects.map(() => 100 + pick(100));
      let main = [...truth];
      const daily = () => projects.map((p, i) => use(p, truth[i]!, p === "sdk"
        ? { day, client: "agent-sdk", harness: "claude" } : { day }));
      let stored = daily();
      for (let step = 0; step < 10; step++) {
        if (step === 1 || step === 5) {
          const dest = 1 + pick(2);
          truth[0]! -= 40;
          truth[dest]! += 40;
        }
        if (step === 3) truth[3]! -= 50; // a correction, not a move
        if (step !== 1) truth = truth.map(n => n + 1 + pick(20));
        // With one separate label and one counter per project, main retains each project's high-water mark.
        main = main.map((n, i) => Math.max(n, truth[i]!));
        const { after, plan } = run(stored, daily());
        if (plan.held.length) holds++;
        const published = total(after);
        const upper = main.reduce((sum, n) => sum + n, 0);
        expect(published).toBeGreaterThanOrEqual(truth.reduce((sum, n) => sum + n, 0));
        expect(published).toBeLessThanOrEqual(upper);
        if (published < upper) moves++;
        stored = after;
      }
    }
    expect(holds).toBeGreaterThan(0);
    expect(moves).toBeGreaterThan(0);

    // Two backfills on the same day. One exact twin is withheld, the other repo has independent growth.
    for (let trial = 0; trial < 60; trial++) {
      const day = recentDay(1 + pick(20));
      const a = 1 + pick(200), b = 1 + pick(100), g = 1 + pick(200);
      const label = pick(2) ? { day, client: "t3-stamped" } : { day, harness: "claude", client: "agent-sdk" };
      const codex = { day, harness: "codex", client: "codex-cli" };
      const old = [use("A", a, { ...codex, source: "backfill" }), use("B", b, codex),
        use("Gits", g, { ...label, source: "backfill" })];
      let state = [...old, use("repo", b, label)];
      for (let step = 0; step < 2; step++) {
        const repo = use("repo", b + g + 1 + pick(1000) + step * 1000, label);
        state = run(state, [use("B", a + b, codex), repo], undefined, [use("repo", g, label)]).after;
        expect(state).toEqual([...old, repo]);
      }
    }
  });
});

describe("legacy rows whose provenance cannot be proven stay as they are, and independent usage still lands", () => {
  test("R1-1: a backfill-written legacy row is kept and its native twin is not added, so nothing counts twice", () => {
    const stored = [row(100, { source: "backfill" })];
    const { plan, after } = run(stored, [agy(100)]);
    expect(after).toEqual(stored);
    expect(plan.held).toEqual([{ machine: "m1", day: DAY, client: "t3-code", project: "tokenlayer", model: "", reason: "unverified-source" }]);
  });

  test("R2-1: new usage in another project/model cannot fund a loss in the legacy group", () => {
    const stored = [row(300, { source: "backfill" })];
    const { plan, after } = run(stored, [agy(100), claude(200)]);
    expect(vectors(after)).toEqual({ ...vectors(stored), ...vectors([claude(200)]) });
    expect(labels(after)).toEqual([
      `${DAY} claude/claude-code voicelayer/claude-opus-5-5 200 rollup`, `${DAY} t3/t3-code tokenlayer/- 300 backfill`]);
    expect(plan.held.map(h => h.reason)).toEqual(["unverified-source"]);
  });

  test("R2-2: an equal-total mixed backfill row (native + vanished generic) is not erased by a native recompute", () => {
    const stored = [row(300, { source: "backfill" })];
    const { after } = run(stored, [agy(300)]);
    expect(after).toEqual(stored);
  });

  test("R2-3: a lowered legacy group is held while unrelated usage on the same day is published, on every retry", () => {
    let state = [row(300)];
    const computed = [agy(100), claude(50)];
    for (let retry = 0; retry < 3; retry++) {
      const { plan, after } = run(state, computed);
      expect(plan.held).toEqual([{ machine: "m1", day: DAY, client: "t3-code", project: "tokenlayer", model: "", reason: "would-lower" }]);
      state = after;
    }
    expect(vectors(state)).toEqual({ ...vectors([row(300)]), ...vectors([claude(50)]) });
  });

  test("R1-2: a group on a day whose earliest events may have expired is held even when the totals match", () => {
    const old = recentDay(29);
    const stored = [row(300, { day: old })];
    const { plan, after } = run(stored, [agy(300, { day: old })]);
    expect(after).toEqual(stored);
    expect(plan.held.map(h => h.reason)).toEqual(["near-expiry"]);
  });

  test("a drop in any single counter holds the group (reasoning here), even when the others grew", () => {
    const stored = [row(100, { reasoning_tokens: 10 })];
    const { plan, after } = run(stored, [agy(200, { reasoning_tokens: 5 })]);
    expect(after).toEqual(stored);
    expect(plan.held.map(h => h.reason)).toEqual(["would-lower"]);
  });

  test("a backfill-written native row is overwritten by its own recompute like any key the rollup owns", () => {
    const { plan, after } = run([agy(100, { source: "backfill" })], [agy(150)]);
    expect(plan.held).toEqual([]);
    expect(labels(after)).toEqual([`${DAY} antigravity/t3-code tokenlayer/- 150 rollup`]);
  });
});

test("generic T3 growth cannot fund a drop in a family's stored native part", () => {
  const stored = [agy(300), row(10)];
  const { plan, after } = run(stored, [agy(200), row(200)]);
  expect(after).toEqual(stored);
  expect(plan.held.map(h => h.reason)).toEqual(["would-lower"]);
});

describe("Agent SDK runs that named no app leave T3 under the same guard", () => {
  // Entrypoint sdk-ts used to roll up as t3/t3-code; it now rolls up as claude/agent-sdk (launcher not recorded).
  const t3 = (n: number, patch: Patch = {}) => row(n, { model: "claude-opus-5-5", ...patch });
  const sdk = (n: number, patch: Patch = {}) => row(n, { harness: "claude", client: "agent-sdk", model: "claude-opus-5-5", ...patch });

  test("a legacy row the rollup wrote moves to agent-sdk with every counter, and a retry changes nothing", () => {
    const stored = [t3(300)];
    const { plan, after } = run(stored, [sdk(300)]);
    expect(plan.held).toEqual([]);
    expect(labels(after)).toEqual([`${DAY} claude/agent-sdk tokenlayer/claude-opus-5-5 300 rollup`]);
    expect(vectors(after)).toEqual(vectors(stored));
    expect(labels(run(after, [sdk(300)]).after)).toEqual(labels(after));
  });

  test("a backfill-written legacy row is kept and its agent-sdk twin is not added, so nothing counts twice", () => {
    const stored = [t3(100, { source: "backfill" })];
    const { plan, after } = run(stored, [sdk(100)]);
    expect(after).toEqual(stored);
    expect(plan.held).toEqual([{ machine: "m1", day: DAY, client: "t3-code", project: "tokenlayer", model: "claude-opus-5-5", reason: "unverified-source" }]);
  });

  test("a stamped T3 run beside it keeps its T3 row, and only the unnamed part moves", () => {
    const stored = [t3(300)];
    const { plan, after } = run(stored, [t3(120), sdk(180)]);
    expect(plan.held).toEqual([]);
    expect(labels(after)).toEqual([
      `${DAY} claude/agent-sdk tokenlayer/claude-opus-5-5 180 rollup`, `${DAY} t3/t3-code tokenlayer/claude-opus-5-5 120 rollup`]);
  });
});

describe("#307 R1-1: each label that already stood apart keeps every counter, whatever another label gains", () => {
  // One machine/day/project/model bucket holding native T3 Antigravity, the generic legacy T3 row, an Agent SDK run and a
  // T3-stamped Claude run. An empty model is a real shared bucket (native Antigravity records none).
  const t3 = (n: number, patch: Patch = {}) => row(n, patch);
  const sdk = (n: number, patch: Patch = {}) => row(n, { harness: "claude", client: "agent-sdk", ...patch });
  const stamped = (n: number, patch: Patch = {}) => row(n, { client: "t3-stamped", ...patch });

  for (const counter of DAILY_COUNTERS) {
    test(`Agent SDK growth cannot fund a native Antigravity loss in ${counter}`, () => {
      const stored = [agy(100), t3(100)];
      const { plan, after } = run(stored, [agy(100, { [counter]: 50 }), sdk(100, { [counter]: 150 })]);
      expect(plan.held.map(h => h.reason)).toEqual(["would-lower"]);
      expect(after).toEqual(stored);
    });
  }

  test("a native row that disappears cannot be replaced by Agent SDK growth", () => {
    const stored = [agy(100), t3(100)];
    const { plan, after } = run(stored, [sdk(200)]);
    expect(plan.held.map(h => h.reason)).toEqual(["would-lower"]);
    expect(after).toEqual(stored);
  });

  test("the reverse: native growth cannot fund an Agent SDK loss, nor an Agent SDK row vanishing", () => {
    for (const computed of [[sdk(50), agy(150)], [agy(200)]]) {
      const stored = [sdk(100), t3(100)];
      const { plan, after } = run(stored, computed);
      expect(plan.held.map(h => h.reason)).toEqual(["would-lower"]);
      expect(after).toEqual(stored);
    }
  });

  test("a T3-stamped loss cannot be funded by Agent SDK growth, nor the reverse", () => {
    for (const [stored, computed] of [[[stamped(100), t3(100)], [stamped(50), sdk(150)]], [[sdk(100), t3(100)], [sdk(50), stamped(150)]]]) {
      const { plan, after } = run(stored!, computed!);
      expect(plan.held.map(h => h.reason)).toEqual(["would-lower"]);
      expect(after).toEqual(stored);
    }
  });

  test("the generic legacy row may shrink into new labels while every separated label holds or grows, and a retry is stable", () => {
    const stored = [agy(100), sdk(100), t3(300)];
    const computed = [agy(120), sdk(150), stamped(100), t3(130)];
    const { plan, after } = run(stored, computed);
    expect(plan.held).toEqual([]);
    expect(labels(after)).toEqual([
      `${DAY} antigravity/t3-code tokenlayer/- 120 rollup`, `${DAY} claude/agent-sdk tokenlayer/- 150 rollup`,
      `${DAY} t3/t3-code tokenlayer/- 130 rollup`, `${DAY} t3/t3-stamped tokenlayer/- 100 rollup`]);
    expect(labels(run(after, computed).after)).toEqual(labels(after));
  });

  test("an SDK gain must match the generic project's net loss exactly", () => {
    const stored = [t3(300)];
    const exact = [sdk(100), sdk(200, { project: "brainlayer" })];
    expect(run(stored, exact).after).toEqual(exact);
    const surplus = sdk(201, { project: "brainlayer" });
    const { plan, after } = run(stored, [sdk(100), surplus]);
    expect(plan.held.map(h => h.reason)).toEqual(["would-lower"]);
    expect(after).toEqual([...stored, surplus]);
  });

  test("mixed sources: a backfill-written legacy row beside rollup-written native rows holds the family on every retry", () => {
    let state = [agy(100), t3(100, { source: "backfill" })];
    for (let retry = 0; retry < 3; retry++) {
      const { plan, after } = run(state, [agy(100), sdk(100)]);
      expect(plan.held.map(h => h.reason)).toEqual(["unverified-source"]);
      expect(after).toEqual(state);
      state = after;
    }
  });
});

describe("#307 R1-2: a T3-stamped Claude run moves out of the legacy T3 row under the same guard", () => {
  const legacy = (n: number, patch: Patch = {}) => row(n, { model: "claude-opus-5-5", ...patch });
  const stamped = (n: number, patch: Patch = {}) => row(n, { client: "t3-stamped", model: "claude-opus-5-5", ...patch });

  test("a rollup-written legacy row moves to t3-stamped with every counter", () => {
    const stored = [legacy(300)];
    const { plan, after } = run(stored, [stamped(300)]);
    expect(plan.held).toEqual([]);
    expect(labels(after)).toEqual([`${DAY} t3/t3-stamped tokenlayer/claude-opus-5-5 300 rollup`]);
  });

  test("a legacy row under the old shipper's harness claude moves too, and a backfill-written one is kept as stored", () => {
    expect(labels(run([legacy(300, { harness: "claude" })], [stamped(300, { harness: "claude" })]).after))
      .toEqual([`${DAY} claude/t3-stamped tokenlayer/claude-opus-5-5 300 rollup`]);
    const stored = [legacy(300, { harness: "claude", source: "backfill" })];
    const { plan, after } = run(stored, [stamped(300, { harness: "claude" })]);
    expect(after).toEqual(stored);
    expect(plan.held.map(h => h.reason)).toEqual(["unverified-source"]);
  });
});
