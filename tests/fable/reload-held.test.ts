// A reload that a hub upgrade holds back says so where a person looks: the status reason and the controller's log.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate } from "../../src/fable/baseline";
import type { State } from "../../src/fable/core";
import { executeDrain, RELOAD_INTERVAL_MS } from "../../src/fable/drain";
import { restoreOff } from "../../src/fable/off";
import { reloadWithHubupdateLock } from "../../src/fable/reload";
import { status } from "../../src/fable/status";
import { locked, save } from "../../src/fable/storage";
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
test("a state file from before this field loads, and OFF clears the words", async () => {
  const { s, hub } = pending(); s.lastReloadAttemptAt = Date.now();
  const old = await migrate(JSON.parse(JSON.stringify(s)), hub);
  await pass(old, hub); expect(old.reason).toBe(PENDING);
  later(old); await pass(old, hub); expect(old.reason).toContain(UNFINISHED);
  await restoreOff(old, hub, "off", () => {}, () => {});
  expect(old.applied).toBe("OFF"); expect(JSON.stringify(old)).not.toContain("held back");
});
test("the controller's log says it once per change of the reason, not on every pass", async () => {
  const { s, hub } = pending(), path = join(dir, "state"); save(s, path);
  let look = 0;
  const server = Bun.serve({ port: 0, async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname.endsWith("/config/routing")) return Response.json({ strategy: "fill-first" });
    if (url.pathname.endsWith("/credentials/models")) return Response.json({ models: (await hub.catalog(url.searchParams.get("name")!)).map(id => ({ id })) });
    if (url.pathname.endsWith("/requests/api-call")) return Response.json({ status_code: 503, header: {}, body: "" });
    if (req.method === "PATCH") { const { name, ...fields } = await req.json() as { name: string }; await hub.patch(name, fields); return Response.json({ status: "ok" }); }
    // A changing five-hour reset makes the controller pass again at its next look, a second later.
    if (url.pathname.endsWith("/credentials")) return Response.json({ files: hub.obs.map(c => ({ ...c, provider: "claude", account_type: "oauth",
      quota: { ...c.quota, signals: { ...c.quota!.signals, "Anthropic-Ratelimit-Unified-5h-Reset": String(Math.floor(Date.now() / 1000) + 3600 + look++) } } })) });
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
  const said = () => err.split("\n").filter(line => line.includes("held back"));
  /** Let the next pass try again, as five minutes later. */
  const retry = (change: () => void) => locked(async () => { change(); const now = JSON.parse(readFileSync(path, "utf8")); later(now); save(now, path); }, path);
  const passes = (text: string) => reasons().filter(reason => reason === text).length;
  try {
    await until("three passes that are held back", () => passes(`${PENDING} (${UNFINISHED})`) >= 3);
    expect(said()).toEqual([`fable: ${UNFINISHED}`]);
    await retry(() => writeFileSync(upgrade, "{"));
    await until("two passes with the new reason", () => passes(`${PENDING} (${UNREADABLE})`) >= 2);
    expect(said()).toEqual([`fable: ${UNFINISHED}`, `fable: ${UNREADABLE}`]);
    await retry(() => rmSync(upgrade));
    await until("a pass after the reload", () => reasons().length > 0 && !reasons().at(-1)!.includes("pending"));
    expect(readFileSync(config, "utf8")).toContain("3599s"); expect(said()).toHaveLength(2);
  } finally { p.kill(); await p.exited; await Promise.all(reading); server.stop(true); }
}, 60_000);
