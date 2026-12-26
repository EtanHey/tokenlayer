import { ClickHouse } from "../../src/lib/clickhouse";
import { spyOn } from "bun:test";
import * as fs from "node:fs";
import * as state from "../../src/ship/state";

// Synthetic loopback config only. Pause at the real insert boundary for the parent to SIGKILL.
const { config, options, phase: point, batch } = JSON.parse(process.argv[2]);
const whole = point.startsWith("whole-"), phase = point.replace(/^whole-/, "");
const saveState = state.saveState;
const pause = () => { console.log("CRASH_BOUNDARY"); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000); };
let saves = 0, reservations = 0;
if (whole) options.writeState = (path: string, value: state.ShipState) => {
  if (path.endsWith(".generations") && ++reservations === batch && phase === "journal-before") pause();
  saveState(path, value);
};
const write = fs.writeFileSync, rename = fs.renameSync, truncate = fs.ftruncateSync;
spyOn(fs, "writeFileSync").mockImplementation((file, data, opts) => {
  const record = typeof data === "string" && data.startsWith('{"path":') && ++reservations === batch;
  if (record && phase === "journal-before") pause();
  write(file, data, opts);
  if (record && phase === "appended") pause();
});
spyOn(fs, "renameSync").mockImplementation((from, to) => {
  const progress = to === options.statePath && ++saves === batch;
  const fold = to === options.statePath + ".generations" && reservations === batch;
  if ((progress && phase === "progress") || (fold && phase === "fold-before")) pause();
  rename(from, to);
  if ((progress && phase === "checkpoint") || (fold && phase === "fold-after")) pause();
});
spyOn(fs, "ftruncateSync").mockImplementation((fd, n) => {
  if (reservations === batch && phase === "truncate") pause();
  truncate(fd, n);
});
const { shipOnce } = await import("../../src/ship/ship");
const client = new ClickHouse(config);
const insert = client.insert.bind(client);
let calls = 0;
client.insert = async (...args) => {
  if (++calls !== batch) return insert(...args);
  if (phase !== "before" && phase !== "after") return insert(...args);
  if (phase === "after") await insert(...args);
  console.log("CRASH_BOUNDARY");
  await Bun.sleep(60_000);
  throw new Error("parent failed to kill child");
};
await shipOnce({ ...options, clickhouse: client });
