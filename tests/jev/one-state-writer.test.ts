import { afterEach, beforeEach, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { heldStore, program } from "../support/held-store";

let dir: string, state: string, store: ReturnType<typeof heldStore>;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "jev-writer-")); state = join(dir, "state/jev-state.json"); mkdirSync(join(dir, "state")); store = heldStore("systemone_calls"); });
afterEach(() => { store.stop(); rmSync(dir, { recursive: true, force: true }); });

/** One pass over a root that holds this ledger alone. */
function jev(ledger: string, ...args: string[]) {
  const roots = join(dir, ledger);
  mkdirSync(roots, { recursive: true });
  copyFileSync(join(import.meta.dir, `../fixtures/jev/${ledger}.usage.jsonl`), join(roots, "usage.jsonl"));
  return program("src/jev/main.ts", { HOME: dir, CLICKHOUSE_URL: store.url, TOKENLAYER_JEV_STATE: state, TOKENLAYER_JEV_ROOTS: roots }, args);
}
const saved = () => Object.keys(JSON.parse(readFileSync(state, "utf8")).rows).sort();
const sent = (from: number, to?: number) => store.inserts.slice(from, to).map(row => String(row.reservation_id)).sort();

test("a pass started by hand beside launchd's is refused; a dry run is not, and the next pass runs", async () => {
  const first = jev("e8-state-live");
  await store.held; // It has read the state and not saved it.
  const count = store.inserts.length, before = readdirSync(join(dir, "state"));
  const second = await jev("e8-state-preflight").ended;
  const dry = await jev("e8-state-preflight", "--dry-run").ended;
  const after = readdirSync(join(dir, "state")), others = sent(count);
  store.release();
  expect((await first.ended).code).toBe(0);
  // A pass that ended well has its rows in the file. Without the lock the first pass's save dropped them.
  const lost = others.filter(id => !saved().includes(id)).length;
  expect({ code: second.code, err: second.err, lost }).toEqual({ code: 1, lost: 0,
    err: `tokenlayer-jev: ${state} is in use by another process (its pid is in jev-state.json.lock). Nothing was changed. Run it again when that one has ended.\n` });
  expect(after).toEqual(before);
  expect({ code: dry.code, err: dry.err }).toEqual({ code: 0, err: "" });
  expect(saved()).toEqual(sent(0, count));
  expect((await jev("e8-state-preflight").ended).code).toBe(0);
  expect(saved()).toEqual(sent(0));
}, 10_000);
