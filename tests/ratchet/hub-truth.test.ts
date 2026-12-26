import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wakePart } from "../../ratchet/hub-truth";
import { liveRows, plan, type Row } from "../../ratchet/live-schedule";
import { observed } from "../fable/fixtures";
import { childEnv } from "../support/child-process";

/** In what must never be printed. A plain word will not do: a Mac's own temporary folder is under /private. */
const SECRET = "never-print-7f3a";
const ID = "hub_tells_the_truth", minute = 60_000, ago = (min: number) => new Date(Date.now() - min * minute).toISOString();
const account = (id: string, o: object = {}) => ({ ...observed(id), provider: "claude", account_type: "oauth", email: `${id}-${SECRET}`, ...o });
const signIn = account("a", { requires_sign_in: true, status: "error", unavailable: true });

// The row's own command against a stand-in hub, an empty HOME and a stand-in ssh: nothing live is read.
let server: ReturnType<typeof Bun.serve>, home: string, files: unknown, code: unknown, writes: string[];
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "hub-truth-")); mkdirSync(join(home, ".config/tokenlayer"), { recursive: true }); mkdirSync(join(home, "bin"));
  writeFileSync(join(home, "bin/ssh"), '#!/bin/sh\ncat "$HOME/m4.txt"\n[ -f "$HOME/m4.err" ] && { cat "$HOME/m4.err" >&2; exit 255; }\nexit 0\n'); chmodSync(join(home, "bin/ssh"), 0o755);
  server = Bun.serve({ port: 0, fetch(req) {
    const path = new URL(req.url).pathname;
    if (req.method !== "GET") writes.push(path);
    if (path === "/v8/management/credentials") return Response.json({ files });
    if (path === "/v8/management/config/routing") return code === "down" ? new Response(SECRET, { status: 500 }) : Response.json(code === 0 ? {} : { cooldown: { "status-code": code } });
    return new Response("", { status: 404 });
  } });
});
afterAll(() => { server.stop(true); rmSync(home, { recursive: true, force: true }); });

const status = (o: object = {}) => JSON.stringify({ version: 1, at: ago(0.5), t3: true, problem: null, problemSince: null, waiting: 0, waitingSince: null, upSince: ago(600), unsure: 0, held: 0, heldUntil: null, woke: 0, byHand: 0, ...o });
const serving = (missing: boolean, since: string, at = ago(0.5)) => JSON.stringify({ version: 1, at, signIn: { missing, since }, models: {}, outages: [] });
type Case = { files?: unknown; code?: unknown; serving?: string; m1?: string; m4?: string; awake?: number; gone?: string };
async function row(c: Case = {}) {
  files = "files" in c ? c.files : [account("a"), account("b")]; code = c.code ?? 0; writes = [];
  const put = (path: string, text?: string) => text === undefined ? rmSync(join(home, path), { force: true }) : writeFileSync(join(home, path), text);
  const now = Math.floor(Date.now() / 1000), woke = now - (c.awake ?? 9999);
  put(".config/tokenlayer/hub-serving.json", c.serving ?? serving(false, ago(600)));
  put(".config/tokenlayer/wake-status.json", "m1" in c ? c.m1 : status());
  put("m4.txt", `wake { sec = ${woke}, usec = 0 }\nboot { sec = 1, usec = 0 }\nnow ${now}\n${"m4" in c ? c.m4 ?? "" : status()}`);
  put("m4.err", c.gone);
  const env = childEnv({ HOME: home, TOKENLAYER_HUB_URL: server.url.origin, CLIPROXY_MGMT_KEY: "fixture", TOKENLAYER_SERVING_FILE: "" });
  delete (env as Record<string, unknown>).TOKENLAYER_SERVING_FILE;
  const p = Bun.spawn([process.execPath, "ratchet/live.ts", ID], { env: { ...env, PATH: `${join(home, "bin")}:${env.PATH}` }, stdout: "pipe", stderr: "pipe" });
  const [exit, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
  expect(out + err).not.toContain(SECRET); expect(writes).toEqual([]);
  const last = out.trim().split("\n").pop()!;
  return { exit, last, err, ...(last.startsWith("{") ? JSON.parse(last) as { value: number | "skip"; say: string; unread?: string[] } : { value: undefined, say: "" }) };
}
/** Held: the reason, and which open faults this reading says nothing about. */
const held = async (c: Case) => JSON.parse((await row(c)).last) as unknown;
const skip = (say: string, ...unread: string[]) => ({ value: "skip", say, unread });

test("all is well: zero", async () => {
  expect((await row()).value).toBe(0);
  expect((await row({ files: [signIn, account("b")], code: 401, serving: serving(true, ago(600)) })).value).toBe(0);
});
test("a sign-in is missing for longer than 5 minutes and the hub still says 429: one, in plain words", async () => {
  const r = await row({ files: [signIn, account("b")], serving: serving(true, ago(6)) });
  expect(r.value).toBe(1); expect(r.say).toBe("the hub is set to answer 429 (used up, come back later), but its accounts call for 401 (a sign-in is needed), for 6 min");
  expect((await row({ code: 401, serving: serving(false, ago(7)) })).say).toContain("set to answer 401 (a sign-in is needed)");
});
test("it only just changed: held, neither a pass nor a fault", async () => {
  expect(await held({ files: [signIn, account("b")], serving: serving(true, ago(2)) })).toEqual(skip("the accounts changed less than 5 minutes ago", "answer"));
});
test("a dead or blind controller vouches for nothing: a mismatch is a fault at once", async () => {
  for (const s of [serving(true, ago(1), ago(30)), serving(false, ago(1)), "{"]) {
    const r = await row({ files: [signIn, account("b")], serving: s }); expect(r.value).toBe(1); expect(r.say).toContain("not reporting");
  }
});
test("agents' threads still stopped 10 minutes after an account serves again, on either Mac", async () => {
  expect((await row({ m1: status({ waiting: 1, waitingSince: ago(9) }) })).value).toBe(0);
  // Children that T3 itself holds after a 429: nobody can act on them, so they are no fault, however long it takes.
  expect((await row({ m1: status({ held: 2, heldUntil: ago(-600) }), m4: status({ held: 1 }) })).value).toBe(0);
  const both = await row({ m1: status({ waiting: 1, waitingSince: ago(11) }), m4: status({ waiting: 3, waitingSince: ago(25) }) });
  expect(both.value).toBe(2);
  expect(both.say).toBe("1 agent thread on the M1 still stopped by the hub's refusal, 11 min after an account serves again; 3 agent threads on the M4 still stopped by the hub's refusal, 25 min after an account serves again");
});
test("unreadable is never a pass", async () => {
  expect((await row({ m1: undefined })).say).toBe("the wake job leaves no readable status on the M1");
  expect((await row({ m4: "" })).say).toBe("the wake job leaves no readable status on the M4");
  expect((await row({ m1: status({ at: ago(20) }) })).say).toContain("the wake job on the M1 last reported 20 min ago");
  expect((await row({ m1: status({ problem: "x", problemSince: ago(20) }) })).say).toContain("has had a problem for 20 min");
  expect(await held({ m1: status({ problem: "x", problemSince: ago(2) }) })).toEqual(skip("the wake job on the M1 has had a problem for less than 10 minutes", "M1"));
  // T3 closed: the wake job was read and works; only the threads were not looked at.
  expect(await held({ m4: status({ t3: false }) })).toEqual(skip("T3 does not run on the M4", "M4 threads"));
  // The hub itself unreadable: the probe fails, which the schedule reads as MISSING.
  for (const c of [{ code: "down" }, { files: null }]) { const r = await row(c); expect(r.exit).not.toBe(0); expect(r.last).not.toContain("skip"); }
  // A list without accounts is an answer that says nothing; accounts that are all switched off is one that does.
  expect(await held({ files: [] })).toEqual({ value: "skip", unread: ["answer"], unreadable: "the hub lists no account to judge by" });
  expect(await held({ files: [account("a", { disabled: true })] })).toEqual(skip("every account is switched off", "answer"));
});
test("half a status, or one that contradicts itself, is unreadable too", async () => {
  const whole = JSON.parse(status()) as Record<string, unknown>, bad = "the wake job leaves no readable status on the M1";
  const said = (o: object) => { const part = wakePart("M1", JSON.stringify({ ...whole, ...o }), Date.now()); return typeof part === "object" && "wrong" in part ? part.wrong : part; };
  expect((await row({ m1: JSON.stringify({ version: 1, at: ago(0.5), t3: true, waiting: 0 }) })).say).toBe(bad);
  for (const key of Object.keys(whole)) expect([key, said({ [key]: undefined })]).toEqual([key, bad]);
  for (const o of [{ version: 2 }, { at: "now" }, { t3: "yes" }, { waiting: -1 }, { waiting: 1.5 }, { waiting: 1 }, { waitingSince: ago(1) }, { waiting: 1, waitingSince: "x" }, { problem: "x" },
    { problem: "", problemSince: ago(1) }, { problemSince: ago(1) }, { problem: 1, problemSince: ago(1) }, { upSince: null }, { unsure: "0" }, { held: null }, { heldUntil: ago(-5) }, { held: 1, heldUntil: "soon" }, { woke: -1 }, { byHand: null }])
    expect([o, said(o)]).toEqual([o, bad]);
  expect(said({})).toBe("ok"); expect(said({ held: 1, heldUntil: null })).toBe("ok"); expect(said({ t3: false, upSince: null })).toEqual({ skip: "T3 does not run on the M1", unread: "M1 threads" });
});
test("an M4 that sleeps or just woke holds the state, but hides no fault elsewhere", async () => {
  const gone = "ssh: connect to host m port 22: Operation timed out\n";
  expect(await held({ gone })).toEqual(skip("the M4 is not reachable", "M4"));
  expect(await held({ awake: 60, m4: status({ at: ago(500) }) })).toEqual(skip("the M4 just woke", "M4"));
  expect((await row({ gone, m1: status({ waiting: 1, waitingSince: ago(30) }) })).value).toBe(1);
});
test("the row is in the table and posts its own words", async () => {
  const rows = liveRows((await Bun.file("ratchet/rows.json").json()).rows as Row[]), r = rows.find(x => x.id === ID)!;
  expect(r).toBeDefined();
  expect(plan([{ row: r, value: 1, threshold: 0, say: "in words" }], {}, new Date()).lines[0]).toEndWith(`FAIL ${ID}: in words`);
});
