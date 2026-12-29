import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";
import { lockShipState } from "../../src/lib/state-lock";
import { shipOnce, type ShipOptions } from "../../src/ship/ship";
import { loadState, saveState } from "../../src/ship/state";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const done of cleanup.splice(0)) done(); });

const first = '{"type":"session_meta","payload":{"originator":"cli"}}\n';
const pending = '{"type":"event_msg"}';

async function fixture() {
  fs.mkdirSync(".local", { recursive: true });
  const dir = fs.mkdtempSync(".local/progress-");
  const path = join(dir, "a.jsonl"), statePath = join(dir, "state");
  const release = lockShipState("fixture", statePath, "exclusive fixture");
  cleanup.push(release, () => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path, first + pending);
  const rows: unknown[] = [];
  const opts: ShipOptions = {
    statePath, machine: "fixture", roots: [{ dir, kind: "codex" }], cache: {},
    fileFailureBackoff: true, rateBytesPerSec: 0, now: () => 10_000,
    clickhouse: { async insert(_table: string, batch: unknown[]) {
      rows.push(...batch);
    } } as ShipOptions["clickhouse"],
  };
  const pass = () => shipOnce(opts);
  expect((await pass()).lines).toBe(1);
  expect((await pass()).lines).toBe(0);
  const original = loadState(statePath).files[path];
  expect(original.offset).toBe(first.length);
  rows.length = 0;
  return { path, statePath, opts, pass, rows, original };
}

test("quiet locked passes leave identical progress in place until LF", async () => {
  const { path, statePath, pass, rows, original } = await fixture();
  const image = fs.readFileSync(statePath);
  const renames = spyOn(fs, "renameSync");
  const replacements = () => renames.mock.calls.filter(([, dest]) => dest === statePath).length;
  try {
    const passes = 8;
    for (let i = 0; i < passes; i++) {
      expect(await pass()).toEqual({ files: 0, lines: 0, bytes: 0, resets: 0 });
      expect(fs.readFileSync(statePath).equals(image)).toBe(true);
    }
    const quiet = replacements();
    console.log({ passes, progressBytes: image.length, replacements: quiet, writtenBytes: quiet * image.length });
    expect(rows).toHaveLength(0);
    fs.appendFileSync(path, "\n");
    expect((await pass()).lines).toBe(1);
    expect((await pass()).lines).toBe(0);
    expect(rows).toEqual([expect.objectContaining({ byte_offset: first.length, generation: original.generation })]);
    expect(loadState(statePath).files[path].offset).toBe(first.length + pending.length + 1);
    expect(replacements() - quiet).toBe(1);
    expect(quiet).toBe(0);
  } finally { renames.mockRestore(); }
});

test("a full prefix verification and a changed retry deadline both reach disk", async () => {
  const { path, statePath, opts, pass, original } = await fixture();
  const state = loadState(statePath);
  Object.assign(state.files[path], { verifyPrefix: true });
  saveState(statePath, state);
  expect((await pass()).lines).toBe(0);
  expect(loadState(statePath).files[path]).toEqual(original);
  fs.appendFileSync(path, "\n");
  opts.clickhouse.insert = async () => { throw new Error("fixture insert failure"); };
  await expect(pass()).rejects.toThrow("ship failed");
  expect(loadState(statePath).failures?.[path]?.nextRetryAt).toBe(40_000);
  opts.now = () => 40_000;
  await expect(pass()).rejects.toThrow("ship failed");
  expect(loadState(statePath).failures?.[path]?.nextRetryAt).toBe(100_000);
  expect(loadState(statePath).files[path].offset).toBe(original.offset);
});

for (const change of ["replace", "remove", "touch", "permissions"] as const) {
  test(`a progress ${change} between load and save requires a new private file`, async () => {
    const { statePath, opts, pass } = await fixture();
    const image = fs.readFileSync(statePath);
    let changed: number | undefined;
    opts.stat = file => {
      if (change === "replace") {
        fs.writeFileSync(statePath + ".new", image, { mode: 0o600 });
        fs.renameSync(statePath + ".new", statePath);
      } else if (change === "remove") fs.unlinkSync(statePath);
      else if (change === "touch") fs.utimesSync(statePath, 1, 1);
      else fs.chmodSync(statePath, 0o644);
      changed = fs.lstatSync(statePath, { throwIfNoEntry: false })?.ino ?? 0;
      return fs.statSync(file);
    };
    await pass();
    expect(changed).toBeDefined();
    expect(fs.lstatSync(statePath).ino).not.toBe(changed);
    expect(fs.lstatSync(statePath).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(statePath).equals(image)).toBe(true);
  });
}

test("a failed replacement propagates and the next pass retries even for equal bytes", async () => {
  const { statePath, opts, pass } = await fixture();
  const before = fs.statSync(statePath).ino;
  opts.stat = file => {
    fs.utimesSync(statePath, 1, 1);
    fs.mkdirSync(statePath + ".tmp");
    return fs.statSync(file);
  };
  await expect(pass()).rejects.toThrow();
  expect(fs.statSync(statePath).ino).toBe(before);
  fs.rmdirSync(statePath + ".tmp");
  delete opts.stat;
  await pass();
  expect(fs.statSync(statePath).ino).not.toBe(before);
});

test("equivalent parsed JSON and an offline pass still replace progress", async () => {
  const { statePath, opts, pass } = await fixture();
  const bytes = fs.readFileSync(statePath, "utf8");
  fs.appendFileSync(statePath, "\n");
  await pass();
  expect(fs.readFileSync(statePath, "utf8")).toBe(bytes);
  const before = fs.statSync(statePath).ino;
  await shipOnce({ ...opts, cache: undefined, fileFailureBackoff: false });
  expect(fs.statSync(statePath).ino).not.toBe(before);
});
