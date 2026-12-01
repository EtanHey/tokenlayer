// The pinned base's own write handlers, run for comparison. fixtures/legacy-app.js is main's src/dashboard/app.js at
// 587c9b6, byte for byte (its git blob id is pinned below), so the Routing render test can press the same controls on
// the new page and on main's handlers and assert the two send equal request bodies. Harness as the deleted
// forms.test.ts ran it: the handlers execute for real; only the DOM forms, confirm() and fetch are stubbed.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";

export const LEGACY_APP = import.meta.dir + "/fixtures/legacy-app.js";
/** `git rev-parse 587c9b6:src/dashboard/app.js`. */
export const LEGACY_BLOB = "88a2ac5b9ffeb35175b61304067990ef6ea64e65";
export function blobId(bytes: Buffer) {
  return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

export type Press =
  | { switch: { on: boolean; account: string; strict: boolean; spillover: "auto" | "true" | "false"; allow: boolean; nonFableSpill: boolean } }
  | { spill: boolean }
  | { press: { account: string; fail?: boolean } }
  | { retry: true }
  | { count: { account: string; left: number; confirmed: boolean } };

/** Run main's handlers for these presses; returns every request they sent, in order, plus what each confirm said. */
export async function legacyPresses(presses: Press[]) {
  const source = readFileSync(LEGACY_APP);
  if (blobId(source) !== LEGACY_BLOB) throw Error("fixtures/legacy-app.js is not main's app.js at 587c9b6");
  const calls: { path: string; body: any }[] = [];
  const asked: string[] = [];
  const form = () => ({ account: { value: "" }, strict: { checked: false }, spillover: { value: "auto" },
    allowNonFableOnFableAccount: { checked: false }, nonFableSpill: { checked: true },
    left: { value: "0" }, confirmed: { checked: false }, opId: { value: "" } });
  const dom: any = { "#switch": form(), "#counts": form(), "#pressed": form(), 'meta[name="csrf-token"]': { content: "csrf" },
    "#session-window": { value: "3h" }, "#sessions": {}, "#retry": { hidden: true }, "#notice": {}, "#non-fable-spill": { checked: true } };
  let fail = false;
  const context: any = { document: { querySelector: (s: string) => dom[s] },
    confirm: (message: string) => { asked.push(message); return true; },
    crypto: { randomUUID: () => crypto.randomUUID() }, setInterval: () => {},
    fetch: async (path: string, options: any) => {
      calls.push({ path, body: JSON.parse(options.body) });
      return { ok: !fail, json: async () => (fail ? { error: "fixture unavailable" } : {}) };
    } };
  createContext(context);
  const code = source.toString("utf8").replace(/^refresh\(\);$/m, "").replace(/^refreshSessions\(\);$/m, "").replace(/^refreshTools\(\);$/m, "");
  runInContext(code + "\nrefresh = async function refreshed() {};", context);
  const submit = (id: string) => dom["#" + id].onsubmit({ preventDefault() {}, target: dom["#" + id] });
  for (const p of presses) {
    fail = false;
    if ("switch" in p) {
      const s = p.switch, f = dom["#switch"];
      runInContext(`latestState = { state: { requested: { mode: ${JSON.stringify(s.on ? "off" : "partition")} } } };`, context);
      Object.assign(f, { account: { value: s.account }, strict: { checked: s.strict }, spillover: { value: s.spillover },
        allowNonFableOnFableAccount: { checked: s.allow }, nonFableSpill: { checked: s.nonFableSpill } });
      await submit("switch");
    } else if ("spill" in p) {
      await dom["#non-fable-spill"].onchange.call({ checked: p.spill });
    } else if ("press" in p) {
      dom["#pressed"].account = { value: p.press.account };
      fail = !!p.press.fail;
      await submit("pressed");
    } else if ("retry" in p) {
      await dom["#retry"].onclick();
    } else {
      Object.assign(dom["#counts"], { account: { value: p.count.account }, left: { value: String(p.count.left) },
        confirmed: { checked: p.count.confirmed } });
      await submit("counts");
    }
  }
  return { calls, asked, retryHidden: dom["#retry"].hidden };
}

/** Operation ids are random on both sides: name each by its order of first use (op1, op2…), so equality still proves that
 * two presses used two ids and a retry reused its press's id. */
export function normalizeOps<T extends { body: any }>(calls: T[]) {
  const ids = new Map<string, string>();
  return calls.map((c) => c.body?.opId === undefined ? c : {
    ...c, body: { ...c.body, opId: ids.get(c.body.opId) ?? (ids.set(c.body.opId, "op" + (ids.size + 1)), ids.get(c.body.opId)) } });
}
