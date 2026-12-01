import { constants } from "node:fs";
import { mkdir, mkdtemp, open, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { writeErr, writeOut } from "../lib/egress";
import { ANTIGRAVITY_POOLS, obj } from "../usage/vendor-transfer";

const path = () => join(homedir(), ".config/tokenlayer/hand-readings.json");
const MAX_BYTES = 4096;
type Pool = {
  weekly_left: number;
  five_hour_left: number;
  weekly_resets_at?: string;
  five_hour_resets_at?: string;
};
type Reading = { read_at: string; pools: Record<typeof ANTIGRAVITY_POOLS[number], Pool> };

function timestamp(value: unknown): string {
  if (typeof value !== "string") throw Error("Expected an ISO timestamp with a time zone");
  const parts = /^(\d{4}-\d\d-\d\dT\d\d:\d\d)(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/.exec(value);
  const ms = Date.parse(value);
  if (!parts || !Number.isFinite(ms) || new Date(Date.parse(parts[1] + "Z")).toISOString().slice(0, 16) !== parts[1])
    throw Error("Expected an ISO timestamp with a time zone");
  return new Date(ms).toISOString();
}

function percentage(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100)
    throw Error("Expected a percentage left from 0 to 100 for each window");
  return value;
}

function validate(raw: unknown): Reading {
  const r = obj(raw), pools = obj(r.pools);
  const read_at = timestamp(r.read_at);
  if (Date.parse(read_at) > Date.now()) throw Error("The reading time is in the future");
  const reset = (value: unknown) => {
    const at = timestamp(value);
    if (Date.parse(at) <= Date.parse(read_at)) throw Error("Reset times must follow the reading time");
    return at;
  };
  const pool = (id: typeof ANTIGRAVITY_POOLS[number]): Pool => {
    const p = obj(pools[id]);
    return { weekly_left: percentage(p.weekly_left), five_hour_left: percentage(p.five_hour_left),
      ...(p.weekly_resets_at === undefined ? {} : { weekly_resets_at: reset(p.weekly_resets_at) }),
      ...(p.five_hour_resets_at === undefined ? {} : { five_hour_resets_at: reset(p.five_hour_resets_at) }) };
  };
  return { read_at, pools: { gemini: pool("gemini"), other: pool("other") } };
}

export async function readHandReading(file = path()): Promise<Reading | null> {
  try {
    const fd = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    try {
      const st = await fd.stat();
      if (!st.isFile() || (st.mode & 0o777) !== 0o600 || st.size > MAX_BYTES) return null;
      const bytes = Buffer.alloc(MAX_BYTES + 1);
      const { bytesRead } = await fd.read(bytes);
      if (bytesRead > MAX_BYTES) return null;
      return validate(obj(JSON.parse(bytes.toString("utf8", 0, bytesRead))).antigravity);
    } finally {
      await fd.close();
    }
  } catch {
    return null;
  }
}

async function save(reading: Reading) {
  const file = path(), parent = dirname(file);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const tmp = await mkdtemp(join(parent, ".hand-readings-"));
  try {
    const staged = join(tmp, "hand-readings.json");
    const body = JSON.stringify({ antigravity: reading }, null, 2) + "\n";
    const fd = await open(staged, "wx", 0o600);
    try {
      await fd.chmod(0o600);
      await fd.writeFile(body);
    } finally {
      await fd.close();
    }
    await rename(staged, file);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

async function run(args: string[]) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    at: { type: "string" }, show: { type: "boolean" },
    "gemini-weekly": { type: "string" }, "gemini-5h": { type: "string" },
    "other-weekly": { type: "string" }, "other-5h": { type: "string" },
    "gemini-weekly-resets": { type: "string" }, "gemini-5h-resets": { type: "string" },
    "other-weekly-resets": { type: "string" }, "other-5h-resets": { type: "string" },
  } });
  if (positionals.length !== 1 || positionals[0] !== "antigravity") throw Error("Expected the antigravity vendor");
  if (values.show) {
    if (Object.keys(values).length > 1) throw Error("--show takes no reading flags");
    const reading = await readHandReading();
    if (!reading) throw Error("No Antigravity hand reading");
    writeOut(JSON.stringify({ antigravity: reading }, null, 2));
    return;
  }
  const pct = (value: string | undefined) => /^\d{1,3}(\.\d+)?$/.test(value ?? "") ? Number(value) : NaN;
  const pool = (id: typeof ANTIGRAVITY_POOLS[number]) => ({
    weekly_left: pct(values[`${id}-weekly`]), five_hour_left: pct(values[`${id}-5h`]),
    weekly_resets_at: values[`${id}-weekly-resets`], five_hour_resets_at: values[`${id}-5h-resets`],
  });
  const reading = validate({ read_at: values.at, pools: { gemini: pool("gemini"), other: pool("other") } });
  await save(reading).catch(() => { throw Error("Could not save the private hand reading"); });
  writeOut(JSON.stringify({ antigravity: reading }, null, 2));
}

if (import.meta.main) {
  try {
    await run(process.argv.slice(2));
  } catch (error) {
    writeErr(error instanceof Error ? error.message : "Hand reading unavailable");
    process.exitCode = 1;
  }
}
