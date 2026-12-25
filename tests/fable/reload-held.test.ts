// A reload that a hub upgrade holds back says so where a person looks: the status reason and the controller's log.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate } from "../../src/fable/baseline";
import type { State } from "../../src/fable/core";
import { executeDrain, releaseBindings, RELOAD_INTERVAL_MS } from "../../src/fable/drain";
import { restoreOff } from "../../src/fable/off";
import { reloadWithHubupdateLock } from "../../src/fable/reload";
import { parseServing } from "../../src/fable/serving";
import { status } from "../../src/fable/status";
import { locked, save } from "../../src/fable/storage";
import { flockLock } from "../../src/lib/flock";
import { fixtureHubConfig, spawnFableCli } from "../support/fable-cli";
import { fakeHub, models, state } from "./fixtures";

const PENDING = "partition active; affinity refresh pending";
const UNFINISHED = "routing reload held back: a hub upgrade is unfinished";
const UNREADABLE = "routing reload held back: upgrade state unreadable";
let dir: string, config: string, upgrade: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "reload-held-"));
  config = join(dir, "hub.conf"); writeFileSync(config, fixtureHubConfig);
  // The upgrade's state after its rollback failed: every later run stops at the halt, so the journal stays.
  upgrade = join(dir, "state.json");
  writeFileSync(upgrade, JSON.stringify({ halted: { reason: "rollback_failed" }, journal: { step: "rolling_back" } }));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function pending(mode: "partition" | "drain" = "partition") {
  const s = state(), hub = fakeHub();
  s.mode = mode; s.requested.mode = mode; s.schemaVersion = 2;
  s.reload = { from: "a", to: "b", retryAt: 0, failures: 0 };
  return { s, hub: { ...hub, reloadBindings: async () => reloadWithHubupdateLock(config, join(dir, "run.lock")) } };
}
const pass = (s: State, hub: ReturnType<typeof pending>["hub"]) => executeDrain(s, hub, () => {});
/** As if the five minutes between two tries had gone by. */
const later = (s: State) => { s.lastReloadAttemptAt = Date.now() - RELOAD_INTERVAL_MS; s.reload!.retryAt = 0; };

test("the status says why the reload is held back, also on the passes between two tries, until it succeeds", async () => {
  const { s, hub } = pending();
  await pass(s, hub);
  expect(s.reason).toBe(`${PENDING} (${UNFINISHED})`); expect(s.applied).toBe("ON");
  const { retryAt, failures } = s.reload!; expect(failures).toBe(1);
  await pass(s, hub); // Too early for another try.
  expect(s.reason).toBe(`${PENDING} (${UNFINISHED})`); expect(s.reload).toMatchObject({ retryAt, failures });
  const restarted = await migrate(JSON.parse(JSON.stringify(s)), hub);
  await pass(restarted, hub); expect(restarted.reason).toBe(`${PENDING} (${UNFINISHED})`);

  writeFileSync(upgrade, "{"); later(s); await pass(s, hub);
  expect(s.reason).toBe(`${PENDING} (${UNREADABLE})`); expect(s.reload!.failures).toBe(2);

  rmSync(upgrade); later(s); await pass(s, hub);
  expect(readFileSync(config, "utf8")).toContain("3599s");
  expect(s.reload).toBeUndefined(); expect(JSON.stringify(s)).not.toContain("held back");
});
test("fable status says it too", async () => {
  const { s, hub } = pending(); await pass(s, hub);
  expect((await status(structuredClone(s), hub)).reason).toBe(`${PENDING} (${UNFINISHED})`);
  delete s.reload;
  expect((await status(structuredClone(s), hub)).reason).toStartWith("partition: ");
});
test("any other error of the reload keeps the general text, and drops the words of an earlier hold", async () => {
  const { s, hub } = pending(); await pass(s, hub);
  for (const text of ["ENOENT: open '/private/never-print-7f3a'", `${UNFINISHED} never-print-7f3a`]) {
    later(s); await pass(s, { ...hub, reloadBindings: async () => { throw Error(text); } });
    expect(s.reason).toBe(PENDING); expect(JSON.stringify(s)).not.toMatch(/never-print|held back/);
  }
});
test("a new reason for the same reload keeps the words", async () => {
  // Partition: A loses a model while the release waits. Drain: the other account takes the lead.
  const split = pending(); await pass(split.s, split.hub);
  split.hub.rules.a!.length = 0; await pass(split.s, split.hub);
  expect(split.hub.rules.a).toEqual(models.slice(1)); expect(split.s.reason).toContain(UNFINISHED);

  const drain = pending("drain"); drain.s.drainTop = "a"; drain.s.reload!.from = "b"; drain.s.reload!.to = "a";
  drain.s.reload!.heldBack = UNFINISHED; drain.s.lastReloadAttemptAt = Date.now();
  drain.hub.obs[0]!.quota!.signals!["Anthropic-Ratelimit-Unified-7d-Utilization"] = "1";
  await pass(drain.s, drain.hub);
  expect(drain.s.drainTop).toBe("b"); expect(drain.s.reload).toMatchObject({ from: "a", to: "b", retryAt: 0, failures: 0 });
  expect(drain.s.reason).toBe(`drain active; affinity refresh pending (${UNFINISHED})`);
});
test("the words go when the reload waits for another account's room instead of the upgrade", async () => {
  const { s, hub } = pending(); await pass(s, hub);
  expect(s.reason).toBe(`${PENDING} (${UNFINISHED})`);
  // The upgrade is cleared, but B's allowance is no longer known when the next try is due.
  const quota = hub.obs[1]!.quota!, fresh = quota.observed_at;
  rmSync(upgrade); quota.observed_at = new Date(Date.now() - 2 * RELOAD_INTERVAL_MS).toISOString(); later(s);
  const { lastReloadAttemptAt } = s, { failures } = s.reload!, alone = structuredClone(s);
  await pass(s, hub);
  expect(s.reason).toBe(PENDING); expect(s).toMatchObject({ applied: "ON", lastReloadAttemptAt, reload: { failures } });
  expect(readFileSync(config, "utf8")).toBe(fixtureHubConfig);
  // A retry outside a pass saves that too, once.
  const saved: State["reload"][] = [], persist = (now: State) => { saved.push({ ...now.reload! }); };
  await releaseBindings(alone, hub, persist); await releaseBindings(alone, hub, persist);
  expect(saved).toHaveLength(1); expect(saved[0]).not.toHaveProperty("heldBack");

  quota.observed_at = fresh; await pass(s, hub);
  expect(s.reload).toBeUndefined(); expect(readFileSync(config, "utf8")).toContain("3599s");
});
test("a state file from before this field loads, and OFF clears the words", async () => {
  const { s, hub } = pending(); s.lastReloadAttemptAt = Date.now();
  const old = await migrate(JSON.parse(JSON.stringify(s)), hub);
  await pass(old, hub); expect(old.reason).toBe(PENDING);
  later(old); await pass(old, hub); expect(old.reason).toContain(UNFINISHED);
  await restoreOff(old, hub, "off", () => {}, () => {});
  expect(old.applied).toBe("OFF"); expect(JSON.stringify(old)).not.toContain("held back");
});
/**
 * The real controller (`fable run`) on a stand-in hub, about one pass a second, or only the first with `again: false`.
 * `during` runs inside each pass, `list` at each look at the accounts, `usage` answers the usage check in percent.
 */
function controller({ during = () => {}, owed = true, again = owed, first = false, list = () => true, usage = () => undefined }: {
  during?: () => void; owed?: boolean; again?: boolean; first?: boolean; list?: () => boolean; usage?: (account: string) => number | undefined } = {}) {
  const { s, hub } = pending(), path = join(dir, "state");
  if (!owed) delete s.reload; // The first pass takes models from A, which makes a reload due. One pass is enough then.
  if (!first) save(s, path);
  let look = 0;
  const server = Bun.serve({ port: 0, async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname.endsWith("/config/routing")) return Response.json({ strategy: "fill-first" });
    if (url.pathname.endsWith("/credentials/models")) { during(); return Response.json({ models: (await hub.catalog(url.searchParams.get("name")!)).map(id => ({ id })) }); }
    if (url.pathname.endsWith("/requests/api-call")) {
      const used = usage((await req.json() as { auth_index: string }).auth_index);
      if (used === undefined) return Response.json({ status_code: 503, header: {}, body: "" });
      const resets_at = new Date(Date.now() + 3 * 86_400_000).toISOString();
      return Response.json({ status_code: 200, header: {}, body: JSON.stringify({ seven_day: { utilization: used, resets_at }, five_hour: null }) });
    }
    if (req.method === "PATCH") { const { name, ...fields } = await req.json() as { name: string }; await hub.patch(name, fields); return Response.json({ status: "ok" }); }
    if (url.pathname.endsWith("/credentials") && !list()) return new Response("", { status: 500 });
    // A changing five-hour reset makes the controller pass again at its next look, a second later.
    if (url.pathname.endsWith("/credentials")) return Response.json({ files: hub.obs.map(c => ({ ...c, provider: "claude", account_type: "oauth",
      quota: { ...c.quota, signals: { ...c.quota!.signals, ...again && { "Anthropic-Ratelimit-Unified-5h-Reset": String(Math.floor(Date.now() / 1000) + 3600 + look++) } } } })) });
    return Response.json({ status: "ok" });
  } });
  const p = spawnFableCli(["run"], dir, server.url.origin, path);
  let out = "", err = "";
  const read = async (from: ReadableStream<Uint8Array>, add: (text: string) => void) => { const text = new TextDecoder(); for await (const part of from) add(text.decode(part, { stream: true })); };
  const reading = [read(p.stdout, t => { out += t; }), read(p.stderr, t => { err += t; })];
  const reasons = () => out.split("\n").filter(line => line.includes('"reason"') && line.endsWith("}")).map(line => JSON.parse(line).reason as string);
  const until = async (what: string, ok: () => boolean) => {
    for (const end = Date.now() + 15_000; !ok();) { if (Date.now() > end) throw Error(`never: ${what}\n${out}\n${err}`); await Bun.sleep(20); }
  };
  const lines = (text: string) => err.split("\n").filter(line => line.includes(text));
  return { reasons, until, lines, said: () => lines("held back"),
    saved: () => JSON.parse(readFileSync(path, "utf8")) as State,
    passes: (text: string) => reasons().filter(reason => reason === text).length,
    /** Between two passes. */
    edit: (change: (now: State) => void) => locked(async () => { const now = JSON.parse(readFileSync(path, "utf8")); change(now); save(now, path); }, path),
    async stop() { p.kill(); await p.exited; await Promise.all(reading); server.stop(true); } };
}
test("the controller's log says it once per change of the reason, not on every pass", async () => {
  const { reasons, until, said, passes, edit, stop } = controller();
  try {
    await until("three passes that are held back", () => passes(`${PENDING} (${UNFINISHED})`) >= 3);
    expect(said()).toEqual([`fable: ${UNFINISHED}`]);
    await edit(now => { writeFileSync(upgrade, "{"); later(now); });
    await until("two passes with the new reason", () => passes(`${PENDING} (${UNREADABLE})`) >= 2);
    expect(said()).toEqual([`fable: ${UNFINISHED}`, `fable: ${UNREADABLE}`]);
    await edit(now => { rmSync(upgrade); later(now); });
    await until("a pass after the reload", () => reasons().length > 0 && !reasons().at(-1)!.includes("pending"));
    expect(readFileSync(config, "utf8")).toContain("3599s"); expect(said()).toHaveLength(2);
  } finally { await stop(); }
}, 60_000);
/** The pass writes its first event, then finds a folder in the place of the event file when it reports the readback. */
const breakEvents = (events: string) => { if (existsSync(events) && statSync(events).isFile()) { rmSync(events); mkdirSync(events); } };
const FAILED = "invalid state or operation";
test("the log says it also when the pass fails after the refusal, and a failed pass does not end the hold", async () => {
  const events = join(dir, "events"); let broken = true;
  const { until, lines, said, passes, edit, stop } = controller({ during: () => { if (broken) breakEvents(events); } });
  try {
    await until("two failed passes", () => lines(FAILED).length >= 2);
    expect(passes(`${PENDING} (${UNFINISHED})`)).toBe(0); expect(said()).toEqual([`fable: ${UNFINISHED}`]);
    // Without the words in the file, and with a new try due.
    await edit(now => { delete now.reload!.heldBack; delete now.lastReloadAttemptAt; now.reload!.retryAt = 0; });
    const failed = lines(FAILED).length; await until("two more failed passes", () => lines(FAILED).length >= failed + 2);
    broken = false; rmSync(events, { recursive: true });
    await until("two passes that go through", () => passes(`${PENDING} (${UNFINISHED})`) >= 2);
    expect(said()).toHaveLength(1);
  } finally { await stop(); }
}, 60_000);
test("the log says it in the very pass that made the reload due, before that pass's own error", async () => {
  const { until, lines, stop } = controller({ during: () => breakEvents(join(dir, "events")), owed: false });
  try {
    await until("a failed pass", () => lines(FAILED).length >= 1);
    expect(lines("fable: ")[0]).toBe(`fable: ${UNFINISHED}`);
  } finally { await stop(); }
}, 60_000);

// The usage check runs after a failed pass too. It goes on from what that pass saved, not from what it started with.
const serving = () => parseServing(readFileSync(join(dir, "hub-serving.json"), "utf8")).models;
test("a reload that the failed pass itself made due survives the usage check", async () => {
  const { until, lines, saved, stop } = controller({ during: () => breakEvents(join(dir, "events")), owed: false });
  try {
    await until("a failed pass", () => lines(FAILED).length >= 1);
    expect(saved().recovery!.a).toMatchObject({ result: "unknown", failures: 1 }); // The check ran and saved its own.
    expect(saved().reload).toMatchObject({ from: "a", to: "b", failures: 1, heldBack: UNFINISHED });
    expect(lines("failed too")).toEqual([]);
  } finally { await stop(); }
}, 60_000);
test("the count of failed tries survives it", async () => {
  const start = Date.now(), { until, lines, saved, stop } = controller({ during: () => breakEvents(join(dir, "events")), again: false });
  try {
    await until("a failed pass", () => lines(FAILED).length >= 1);
    expect(saved().reload!.failures).toBe(1); expect(saved().reload!.retryAt).toBeGreaterThan(start);
  } finally { await stop(); }
}, 60_000);
test("the five-minute gate survives it, with the rest of what the pass saved", async () => {
  const start = Date.now(), { until, lines, saved, stop } = controller({ during: () => breakEvents(join(dir, "events")), again: false });
  try {
    await until("a failed pass", () => lines(FAILED).length >= 1);
    expect(saved().lastReloadAttemptAt).toBeGreaterThanOrEqual(start);
    expect(saved()).toMatchObject({ applied: "ON", drainTop: expect.any(String), policy: { applied: "ON" } });
  } finally { await stop(); }
}, 60_000);
test("the list of served models follows the routing that the failed pass saved", async () => {
  // The pass takes Opus from A. B still has it, but its usage read says that B is full.
  const { until, lines, saved, stop } = controller({ during: () => breakEvents(join(dir, "events")), owed: false, usage: account => account === "b" ? 100 : 20 });
  try {
    await until("a failed pass", () => lines(FAILED).length >= 1);
    expect(saved().recovery!.b).toMatchObject({ result: "unchanged", meters: { weekly: { utilization: 1 } } });
    expect(serving()).toMatchObject({ "claude-fable-5-2": { serves: true }, "claude-opus-5-5": { serves: false } });
  } finally { await stop(); }
}, 60_000);
/** Fails the first look at the accounts inside a pass, before that pass has saved anything. */
const failFirstLook = (then: () => void) => {
  let done = false;
  return () => {
    if (done) return true;
    const release = flockLock(join(dir, "state.lock"));
    if (release) { release(); return true; } // Nobody holds the controller's lock, so this look is not from a pass.
    done = true; then(); return false;
  };
};
for (const damage of ["damaged", "gone"] as const) test(`a state file that is ${damage} after a failed pass is left alone, and the log says so`, async () => {
  const path = join(dir, "state");
  const { until, lines, stop } = controller({ again: false, list: failFirstLook(() => { if (damage === "gone") rmSync(path); else writeFileSync(path, "{"); }) });
  try {
    await until("the failed pass", () => lines("hub HTTP 500").length >= 1);
    expect(existsSync(path) ? readFileSync(path, "utf8") : "gone").toBe(damage === "gone" ? "gone" : "{");
    expect(existsSync(join(dir, "hub-serving.json"))).toBe(false);
    expect(lines("usage check skipped")).toEqual(["fable: state file unreadable after a failed pass; usage check skipped"]);
  } finally { await stop(); }
}, 60_000);
test("a usage check that fails as well, for another reason, is in the log beside the pass's own error", async () => {
  // The hub fails the pass. The check then has an event left to write, and a folder stands where the event file belongs.
  const path = join(dir, "state");
  const { until, lines, stop } = controller({ again: false, list: failFirstLook(() => {
    mkdirSync(join(dir, "events"));
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), pendingResetEvent: { op: "left" } }));
  }) });
  try {
    await until("the failed pass", () => lines("hub HTTP 500").length >= 1);
    expect(lines("fable: ")).toEqual([`fable: usage check after a failed pass failed too: ${FAILED}; inspect controller state`, "fable: hub HTTP 500"]);
    expect(lines("EISDIR")).toEqual([]); // Never the raw text of the error.
  } finally { await stop(); }
}, 60_000);
test("a first pass that fails before there is a state file is still followed by the usage check", async () => {
  const { until, lines, stop } = controller({ first: true, again: false, list: failFirstLook(() => {}) });
  try {
    await until("the failed pass", () => lines("hub HTTP 500").length >= 1);
    expect(serving()).toEqual({}); expect(lines("skipped")).toEqual([]);
  } finally { await stop(); }
}, 60_000);
