// A disk with room for only a part of a file: no cut backup, no cut config, no cut state, and no copy left beside them.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { TOO_BIG, underFileLimit } from "../support/file-limit";
import { seed, setup, state } from "./world";

let dir: string, target: Awaited<ReturnType<typeof setup>>["target"], w: Awaited<ReturnType<typeof setup>>["w"];
beforeEach(async () => { ({ dir, target, w } = await setup()); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const CONFIG = "server:\n  port: 8317\n" + "#".repeat(TOO_BIG), CHANGED = "server:\n  port: 1\n";
const beside = () => readdirSync(dir).sort();
/** One real run on the fake world in a child under the file limit. */
const limited = () => underFileLimit<{ decision: string; mutations: string[][] }>(`
  import { World } from "./tests/hubupdate/world"; import { run } from "./src/hubupdate/run";
  const w = new World(args[0]), http = async () => ({ status: 200, body: JSON.stringify({ in_flight: 0, by_provider: {} }) });
  const out = await run(w.deps({ http }), JSON.parse(args[1]));
  done({ decision: out.decision, mutations: w.mutations() });`, dir, JSON.stringify(target));
/** An upgrade that died after its backup; since then the config has changed. */
function interrupted() {
  const at = new Date(w.clock).toISOString(), plist = readFileSync(target.plistPath, "utf8"), backup = `${target.stateDir}/backups/one`;
  seed(dir, { journal: { id: "one", from: "8.0.64", to: "8.0.70", step: "upgrading", startedAt: at, updatedAt: at, oldPid: 100, kegsBefore: ["8.0.64"],
    configSha: sha(CONFIG), plistSha: sha(plist), configMode: 0o640, plistMode: statSync(target.plistPath).mode & 0o7777 } });
  mkdirSync(backup, { recursive: true }); writeFileSync(`${backup}/config`, CONFIG); writeFileSync(`${backup}/plist`, plist);
}
const FILES = ["enabled", "hub.conf", "hub.plist", "state"];

test("a backup that does not fit stops the upgrade before it changes anything", async () => {
  writeFileSync(target.configPath, CONFIG);
  expect(await limited()).toEqual({ decision: "save_failed", mutations: [] });
  expect(readFileSync(target.configPath, "utf8") === CONFIG).toBe(true); expect(state(dir).journal).toBeUndefined();
  expect(readdirSync(`${target.stateDir}/backups`)).toEqual([]);
});

test("a restore that does not fit leaves the live config as it was and halts with restore_failed", async () => {
  interrupted(); writeFileSync(target.configPath, CHANGED);
  expect((await limited()).decision).toBe("rollback_failed");
  expect(readFileSync(target.configPath, "utf8").slice(0, 100)).toBe(CHANGED);
  expect(state(dir).halted).toMatchObject({ reason: "rollback_failed", commandError: { step: "restore_failed", kind: "check_failed" } });
  expect(beside()).toEqual(FILES);
});

test("a restore whose rename fails leaves no copy of the config beside it", async () => {
  const { run } = await import("../../src/hubupdate/run");
  interrupted(); rmSync(target.configPath); mkdirSync(target.configPath); // A folder where the config belongs.
  expect((await run(w.deps(), target)).decision).toBe("rollback_failed");
  expect(state(dir).halted.commandError).toMatchObject({ step: "restore_failed", kind: "check_failed" });
  expect(beside()).toEqual(FILES); rmdirSync(target.configPath);
});

test("a restore that fits puts the saved bytes and mode back", async () => {
  const { run } = await import("../../src/hubupdate/run");
  interrupted(); writeFileSync(target.configPath, CHANGED);
  expect((await run(w.deps(), target)).decision).toBe("recovered");
  expect(readFileSync(target.configPath, "utf8") === CONFIG).toBe(true); expect(statSync(target.configPath).mode & 0o7777).toBe(0o640);
  expect(beside()).toEqual(FILES);
});

test("the upgrade's own state: a save that does not fit throws and keeps the old state", async () => {
  const old = { failed: { "8.0.70": { at: "", reason: "probe_failed", step: "probing" } }, cleared: [{ at: "", what: "x".repeat(TOO_BIG) }] };
  seed(dir, old);
  expect(await underFileLimit(`import { World } from "./tests/hubupdate/world"; import { clear } from "./src/hubupdate/run";
    done(await attempt(() => clear(new World(args[0]).deps(), JSON.parse(args[1]), { failed: "8.0.70" })));`, dir, JSON.stringify(target))).toBe("EFBIG");
  expect(readFileSync(`${target.stateDir}/state.json`, "utf8") === JSON.stringify(old)).toBe(true);
  expect(readdirSync(target.stateDir)).toEqual(["state.json"]);
});
