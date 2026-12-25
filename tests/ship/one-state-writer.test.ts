import { afterEach, beforeEach, expect, test } from "bun:test";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { heldStore, program } from "../support/held-store";

let dir: string, state: string, store: ReturnType<typeof heldStore>;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "one-writer-")); state = join(dir, "state/ship-state.json"); store = heldStore("session_events"); });
afterEach(() => { store.stop(); rmSync(dir, { recursive: true, force: true }); });

/** The shipper with one session file of its own, named after it. */
function ship(name: string, args: string[] = []) {
  const sources = join(dir, name), absent = join(dir, "absent");
  mkdirSync(sources, { recursive: true });
  writeFileSync(join(sources, `${name}.jsonl`), JSON.stringify({ type: "user", sessionId: name, message: { role: "user", content: "owned fixture" } }) + "\n");
  return program("src/ship/main.ts", { HOME: dir, CLICKHOUSE_URL: store.url, TOKENLAYER_SHIP_STATE: state, TOKENLAYER_CLAUDE_DIR: sources,
    TOKENLAYER_CODEX_DIR: absent, TOKENLAYER_CURSOR_DIR: absent, TOKENLAYER_CURSOR_T3_STATE: absent, TOKENLAYER_KIRO_DIR: absent, TOKENLAYER_KIRO_T3_STATE: absent,
    TOKENLAYER_ANTIGRAVITY_CLI_DIR: absent, TOKENLAYER_T3_ANTIGRAVITY_DIR: absent, TOKENLAYER_SHIP_RATE_MB: "0", TOKENLAYER_SHIP_INTERVAL_MS: "100" }, args);
}
const shipped = () => Object.entries(JSON.parse(readFileSync(state, "utf8")).files as Record<string, { offset: number }>)
  .filter(([, checkpoint]) => checkpoint.offset > 0).map(([path]) => basename(path)).sort();
const folder = () => Object.fromEntries(readdirSync(join(dir, "state")).sort().map(name => [name, readFileSync(join(dir, "state", name), "utf8")]));
const inUse = () => `tokenlayer-ship: ${state} is in use by another process (its pid is in ship-state.json.lock). Nothing was changed. `;

test("a backfill beside the daemon is refused and changes nothing", async () => {
  const daemon = ship("daemon");
  await store.held; // It has read the state and not saved it.
  const before = folder(), requests = store.requests();
  const second = await ship("backfill", ["--backfill"]).ended;
  const after = folder(), asked = store.requests() - requests;
  store.release();
  await store.beat(1);
  daemon.child.kill("SIGTERM");
  expect((await daemon.ended).code).toBe(0);
  // A run that ended well has its checkpoint in the file. Without the lock the daemon's save dropped it.
  const lost = second.code === 0 && !shipped().includes("backfill.jsonl");
  expect({ code: second.code, err: second.err, lost }).toEqual({ code: 1, lost: false,
    err: `${inUse()}Give this backfill a state file of its own with TOKENLAYER_SHIP_STATE.\n` });
  expect(after).toEqual(before);
  expect(asked).toBe(0);
  expect(JSON.parse(before["ship-state.json.lock"]).pid).toBe(daemon.child.pid);
  expect(shipped()).toEqual(["daemon.jsonl"]);
}, 10_000);

test("a second name for the daemon's file, by a link, is refused and stays a link", async () => {
  const daemon = ship("daemon"), alias = join(dir, "state/alias.json"), own = state;
  await store.held;
  symlinkSync("ship-state.json", alias);
  state = alias;
  const second = await ship("backfill", ["--backfill"]).ended;
  state = own;
  store.release();
  await store.beat(1);
  daemon.child.kill("SIGTERM");
  expect((await daemon.ended).code).toBe(0);
  expect({ code: second.code, link: lstatSync(alias).isSymbolicLink() }).toEqual({ code: 1, link: true });
  expect(second.err).toContain(`${alias} is a link`);
  expect(shipped()).toEqual(["daemon.jsonl"]);
}, 10_000);

test("a daemon that finds the lock taken runs again by itself once it is free", async () => {
  // launchd starts the daemon again after every exit, whatever its code. This loop does the same, without the wait.
  const plist = readFileSync(join(import.meta.dir, "../../launchd/com.tokenlayer.ship.plist.template"), "utf8");
  expect(plist).toMatch(/<key>KeepAlive<\/key>\s*<true\/>/);
  const backfill = ship("backfill", ["--backfill"]);
  await store.held;
  const refused: { code: number; err: string }[] = [];
  let daemon = ship("daemon");
  const passed = store.beat(1).then(() => undefined);
  for (;;) {
    const end = await Promise.race([daemon.ended, passed]);
    if (!end) break;
    refused.push({ code: end.code, err: end.err });
    if (refused.length === 2) { store.release(); await backfill.ended; }
    daemon = ship("daemon");
  }
  daemon.child.kill("SIGTERM");
  store.release();
  expect((await daemon.ended).code).toBe(0);
  expect(refused).toEqual(Array(2).fill({ code: 1, err: `${inUse()}The launchd job tries again by itself; if this goes on, stop that process.\n` }));
  expect((await backfill.ended).code).toBe(0);
  expect(shipped()).toEqual(["backfill.jsonl", "daemon.jsonl"]);
}, 10_000);

test("a killed daemon leaves no lock behind", async () => {
  const daemon = ship("daemon");
  await store.held;
  daemon.child.kill("SIGKILL");
  await daemon.child.exited;
  const next = await ship("backfill", ["--backfill"]).ended;
  expect({ code: next.code, err: next.err }).toEqual({ code: 0, err: "" });
  expect(shipped()).toEqual(["backfill.jsonl"]);
}, 10_000);
