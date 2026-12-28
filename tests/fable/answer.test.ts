import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { judge } from "../../src/wake/filter";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAnswer, settleAnswer, wantedAnswer } from "../../src/fable/answer";
import type { Observation } from "../../src/fable/core";
import { nextServing, parseServing, publishServing, type Serving } from "../../src/fable/serving";
import { flockLock } from "../../src/lib/flock";
import { spawnFableCli } from "../support/fable-cli";
import { models, observed, state } from "./fixtures";

/** In the hub's reply, which must never be printed. Not a word that a Mac's own paths hold. */
const SECRET = "never-print-7f3a";
const hour = 3600_000, opus = models[1]!;
let dir: string, lock: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "hub-answer-")); lock = join(dir, "run.lock"); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const account = (id: string, o: object = {}) => ({ ...observed(id), provider: "claude", account_type: "oauth", ...o }) as Observation;
const usedUp = (id: string, hours: number) => account(id, { status: "error", quota_blocked: true,
  cooldowns: [{ scope: "credential", reason: "credential_quota", retry_at: new Date(Date.now() + hours * hour).toISOString() }] });
/** Its sign-in is refused while its token still works for a while: the account check's "needs sign-in". */
const signIn = (id: string, o: object = {}) => account(id, { requires_sign_in: true, status: "error", unavailable: true, status_message: "invalid_grant", ...o });

/** The two hub calls the job makes, with the hub's own shape for each. */
function hub(accounts: unknown, code = 0) {
  const h = { accounts, code, writes: [] as unknown[], refuse: false, lie: false,
    async observations() { if (!Array.isArray(h.accounts)) throw Error("credentials unreadable"); return h.accounts as Observation[]; },
    async request<T>(method: string, path: string, body?: unknown): Promise<T> {
      if (method === "PUT") {
        expect(path).toBe("/config/routing/cooldown/status-code");
        h.writes.push(body); if (h.refuse) throw Error("500"); if (!h.lie) h.code = body as number;
        return { "secret-key": SECRET } as T;
      }
      expect(path).toBe("/config/routing");
      return { strategy: "fill-first", ...(h.code ? { cooldown: { "status-code": h.code } } : {}) } as T;
    } };
  return h;
}
const settle = (h: ReturnType<typeof hub>) => settleAnswer(h, lock);

test("one account needs a sign-in, the other is used up until later: 401, never a 429 with that time", async () => {
  const h = hub([signIn("a"), usedUp("b", 9)]);
  expect(await settle(h)).toEqual({ from: 429, to: 401 }); expect(h.code).toBe(401);
});
test("at once: the sign-in is lost while the other account still serves", async () => {
  const h = hub([signIn("a"), account("b")]);
  await settle(h); expect(h.code).toBe(401);
});
test("both only used up: stays 429, and nothing is written", async () => {
  const h = hub([usedUp("a", 9), usedUp("b", 2)]);
  expect(await settle(h)).toBeUndefined(); expect(h.writes).toEqual([]);
});
test("sign-in done: back to 429; a second pass writes nothing", async () => {
  const h = hub([signIn("a"), usedUp("b", 9)]); await settle(h);
  h.accounts = [account("a"), usedUp("b", 9)];
  expect(await settle(h)).toEqual({ from: 401, to: 429 }); expect(h.code).toBe(0);
  expect(await settle(h)).toBeUndefined(); expect(h.writes).toEqual([401, 0]);
});
test("an account switched off in the hub does not count, and a stray setting is put right", async () => {
  expect(wantedAnswer([signIn("a", { disabled: true }), usedUp("b", 9)])).toBe(429);
  const h = hub([account("a")], 503); await settle(h); expect(h.code).toBe(0);
});

test("accounts or setting unreadable: the setting is left alone", async () => {
  for (const accounts of [null, [], [account("a", { disabled: true })], [account("a"), {}]]) {
    const h = hub(accounts, 401); await expect(settle(h)).rejects.toThrow(); expect(h.writes).toEqual([]);
  }
  for (const answer of [null, [], "x", { cooldown: { "status-code": "401" } }])
    await expect(readAnswer({ request: async () => answer as never })).rejects.toThrow("hub answer unreadable");
});
test("no write while an upgrade runs, has a journal open, or its state cannot be read", async () => {
  const h = hub([signIn("a"), usedUp("b", 9)]), upgrade = flockLock(lock)!;
  await expect(settle(h)).rejects.toThrow("hub answer kept: a hub upgrade is running"); upgrade();
  const say = (text: string) => writeFileSync(join(dir, "state.json"), text);
  say(JSON.stringify({ journal: { step: "swap" } })); await expect(settle(h)).rejects.toThrow("hub answer kept: a hub upgrade is unfinished");
  for (const text of ["", "{", "[]", "null", '"x"']) { say(text); await expect(settle(h)).rejects.toThrow("hub answer kept: upgrade state unreadable"); }
  rmSync(join(dir, "state.json")); writeFileSync(join(dir, "state.json"), "{}", { mode: 0o000 });
  await expect(settle(h)).rejects.toThrow("hub answer kept: upgrade state unreadable");
  expect(h.writes).toEqual([]);
  rmSync(join(dir, "state.json")); say(JSON.stringify({ halted: null, journal: null })); await settle(h); expect(h.code).toBe(401);
});
test("an upgrade cannot start on top of the write, and the lock is free afterwards", async () => {
  const h = hub([signIn("a"), usedUp("b", 9)]), request = h.request;
  h.request = async (method, path, body) => { if (method === "PUT") expect(flockLock(lock)).toBeFalsy(); return request(method, path, body) as never; };
  await settle(h);
  const free = flockLock(lock); expect(free).toBeTruthy(); free!();
});
test("a write that is refused, or that the hub does not keep, is an error without the hub's reply", async () => {
  for (const how of ["refuse", "lie"] as const) {
    const h = hub([signIn("a"), usedUp("b", 9)]); h[how] = true;
    const error = await settle(h).then(() => null, e => String(e));
    expect(error).toContain("the hub refused or lost the write"); expect(error).not.toContain(SECRET);
  }
});

test("the running controller switches the real setting over HTTP, both ways, within a second or two", async () => {
  const h = hub([signIn("a"), account("b")]);
  const reset = new Date(Date.now() + 72 * hour).toISOString();
  const file = join(dir, "hub-serving.json");
  let polled = false;
  writeFileSync(join(dir, "state"), JSON.stringify(state()));
  const server = Bun.serve({ port: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === "/v8/management/config/routing") return Response.json(await h.request("GET", "/config/routing"));
    if (path.startsWith("/v8/management/config/")) return Response.json(await h.request("PUT", path.slice("/v8/management".length), await req.json()));
    if (path.endsWith("/credentials/models")) return Response.json({ models: models.map(id => ({ id })) });
    if (path.includes("model-definitions")) return Response.json({ models: models.map(id => ({ id })) });
    if (path.endsWith("/requests/api-call")) return Response.json({ status_code: 200, header: {}, body: JSON.stringify({ five_hour: null, seven_day: { utilization: 20, resets_at: reset }, limits: [{ kind: "weekly_all", percent: 20, resets_at: reset, scope: null }] }) });
    if (path.startsWith("/v8/management/credentials") && req.method === "GET") {
      const reply = Response.json({ files: h.accounts });
      if (path.endsWith("/credentials") && existsSync(file)) polled = true;
      return reply;
    }
    return Response.json({ status: "ok" });
  } });
  const p = spawnFableCli(["run"], dir, server.url.origin), out = new Response(p.stdout).text(), err = new Response(p.stderr).text();
  const until = async (ok: () => boolean) => { for (const end = Date.now() + 8000; Date.now() < end && !ok();) await Bun.sleep(20); return ok(); };
  try {
    expect(await until(() => h.code === 401)).toBe(true);
    expect(await until(() => existsSync(file))).toBe(true);
    const said = parseServing(readFileSync(file, "utf8"));
    expect(said.signIn.missing).toBe(true); expect(said.models[opus]!.serves).toBe(true);
    // The tick publishes the file after its last read. Let the first poll see no change.
    expect(await until(() => polled)).toBe(true);
    h.accounts = [account("a"), account("b")]; const asked = Date.now();
    expect(await until(() => h.code === 0)).toBe(true); expect(Date.now() - asked).toBeLessThan(5000);
    expect(h.writes).toEqual([401, 0]);
  } finally { p.kill(); await p.exited; server.stop(true); }
  expect(await out + await err).not.toContain(SECRET);
});

const noon = new Date().setHours(12, 0, 0, 0), at = (n: number) => noon + n * 30_000, iso = (n: number) => new Date(at(n)).toISOString();
test("the serving file: when an outage began, and when the account came back by a real sign", () => {
  // The five-hour window's own reset time passes at step 3; only the read at step 4 shows room.
  const s = state(), reading = (n: number, five: number) => ({ index: "a", five: { utilization: five, reset: at(3) }, meters: { weekly: { utilization: 0.2, reset: at(10_000), observedAt: at(n) } } });
  const steps: Serving[] = [], step = (n: number, five: number, cooldowns: object[]) => {
    s.recovery = { a: { checkedAt: at(n), ...reading(n, five) } } as never;
    steps.push(nextServing(steps.at(-1), s, [{ ...account("a", { cooldowns, quota: undefined, model_quotas: undefined }) }], at(n)));
    return steps.at(-1)!.models[opus]!.serves;
  };
  const cold = [{ scope: "credential", reason: "credential_quota", retry_at: iso(9000) }];
  expect([step(0, 0.5, []), step(1, 1, cold), step(2, 1, cold), step(3, 1, []), step(4, 0.1, [])]).toEqual([true, false, false, false, true]);
  expect(steps[4]!.outages.find(o => o.model === opus)).toEqual({ model: opus, from: iso(0), since: iso(4) });
  expect(steps[4]!.models[opus]!.since).toBe(iso(4));
});
test("a transient serving read failure preserves a sleeping Mac's return", () => {
  const path = join(dir, "serving"), s = state(), accounts = [account("a")];
  s.recovery = { a: { index: "a", result: "checked", checkedAt: at(2), idle: { at: at(2), five: 0, weekly: 0, fable: 0 } } };
  const prior = publishServing(s, accounts, at(2), path);
  prior.outages.push({ model: opus, from: iso(0), since: iso(2) });
  const saved = JSON.stringify(prior);
  writeFileSync(path, saved);
  const read = spyOn(fs, "readFileSync").mockImplementationOnce(() => { throw Object.assign(Error("read failed"), { code: "EIO" }); });
  try { expect(() => publishServing(s, accounts, at(3), path)).toThrow("read failed"); }
  finally { read.mockRestore(); }
  expect(readFileSync(path, "utf8")).toBe(saved);
  const next = publishServing(s, accounts, at(4), path);
  expect(judge([{ id: "test", title: "", project: "", source: "agent", model: opus, settled: false,
    archived: false, snoozedUntil: null, snoozedByT3: false, resumes: false, parent: null, above: [],
    latest: true, unstarted: false, stopped: false, run: 1, startedAt: at(0), refusedAt: at(1), refusal: { status: 503 } }],
    next, {}, [], at(4))[0]).toMatchObject({ wake: true, since: iso(2) });
});
test("the serving file holds no account, and a damaged one starts over", () => {
  const path = join(dir, "hub-serving.json"); writeFileSync(path, "{");
  publishServing(state(), [account("a-private"), signIn("b-private")], at(0), path);
  const text = readFileSync(path, "utf8"); expect(text).not.toContain("private"); expect(parseServing(text).signIn).toEqual({ missing: true, since: iso(0) });
});
