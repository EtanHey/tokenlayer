import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { dirname, join } from "node:path";
import { sha256Hex } from "../../src/lib/hash";
import { shipOnce, type ShipOptions, type ShipRoot } from "../../src/ship/ship";
import { loadState, saveState } from "../../src/ship/state";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function fixture(kind: ShipRoot["kind"], relative: string) {
  fs.mkdirSync(".local", { recursive: true });
  const base = fs.mkdtempSync(join(process.cwd(), ".local/source-head-"));
  dirs.push(base);
  const dir = join(base, "sessions", "root");
  const path = join(dir, relative);
  fs.mkdirSync(dirname(path), { recursive: true });
  const rows: unknown[] = [];
  const opts: ShipOptions = {
    machine: "fixture", roots: [{ kind, dir }], statePath: join(base, "state"),
    cursorT3StatePath: join(base, "absent"), kiroT3StatePath: join(base, "absent"),
    clickhouse: { async insert(_table: string, batch: unknown[]) { rows.push(...batch); } } as ShipOptions["clickhouse"],
  };
  return { opts, path, rows };
}

// The batch and verified prefix are both shorter than the 64 KiB detection window.
async function headReads(opts: ShipOptions) {
  const read = spyOn(fs, "readSync");
  try {
    const result = await shipOnce(opts);
    const calls = read.mock.calls.filter((args: readonly unknown[]) => args[3] === 64 * 1024 && args[4] === 0);
    return { result, reads: calls.length };
  } finally { read.mockRestore(); }
}

const transcript = "s/.system_generated/logs/transcript.jsonl";
for (const [kind, relative, harness, reads] of [
  ["cursor", "project/agent-transcripts/s/s.jsonl", "cursor", 0],
  ["kiro", "workspace/s/messages.jsonl", "kiro", 0],
  ["antigravity-cli", transcript, "antigravity", 0],
  ["t3-antigravity", "provider/antigravity-acp/brain/" + transcript, "t3", 0],
  ["claude", "s.jsonl", "t3", 1],
  ["codex", "s.jsonl", "t3", 1],
] as const) {
  test(`${kind} reads a head only for content detection on fresh and undecided progress`, async () => {
    const { opts, path, rows } = fixture(kind, relative);
    const line = JSON.stringify({ created_at: new Date().toISOString(), entrypoint: "sdk-ts",
      type: "session_meta", payload: { originator: "T3 Code" }, text: "שלום" }) + "\n";
    const bytes = Buffer.byteLength(line);
    fs.writeFileSync(path, line);
    const { dev, ino, birthtimeMs } = fs.statSync(path);
    const generation = sha256Hex(`${dev}:${ino}:${birthtimeMs}`).slice(0, 16);
    const counts = [];
    for (const offset of [0, bytes]) {
      if (offset) {
        const state = loadState(opts.statePath);
        state.files[path]!.harnessDecided = false;
        saveState(opts.statePath, state);
        fs.appendFileSync(path, line);
      }
      const pass = await headReads(opts);
      counts.push(pass.reads);
      expect(pass.result).toEqual({ files: 1, lines: 1, bytes, resets: 0 });
      expect(rows).toHaveLength(offset ? 2 : 1);
      expect(rows.at(-1)).toMatchObject({ machine: "fixture", path, generation, harness,
        byte_offset: offset, line_bytes: bytes, content_hash: sha256Hex(line) });
      expect(loadState(opts.statePath).files[path]).toMatchObject({ offset: offset + bytes, harnessDecided: true });
    }
    expect(counts).toEqual([reads, reads]);
  });
}

test("an unreadable empty reset keeps acknowledged progress and schedules a file retry", async () => {
  const { opts, path, rows } = fixture("cursor", "project/agent-transcripts/s/s.jsonl");
  opts.fileFailureBackoff = true;
  fs.writeFileSync(path, "{}\n");
  await shipOnce(opts);
  const before = loadState(opts.statePath).files[path];
  fs.truncateSync(path);
  const read = spyOn(fs, "readSync").mockImplementationOnce(() => { throw Error("fixture read failed"); });
  try {
    await expect(shipOnce(opts)).rejects.toThrow("ship failed for some files");
  } finally { read.mockRestore(); }
  const state = loadState(opts.statePath);
  expect(state.files[path]).toEqual(before);
  expect(state.failures?.[path]).toMatchObject({ failures: 1, source: "file" });
  expect(rows).toHaveLength(1);
});
