import { expect, test } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";
import { shipOnce, type ShipOptions } from "../../src/ship/ship";
import { loadState } from "../../src/ship/state";

// CI uses a fresh discovery cache each pass as the eager reader. The benchmark can supply main.
export function compareQuiet(eager: typeof shipOnce) {
  for (const change of ["append twice", "cut", "replace", "pack", "unpack", "new file", "deep folder",
    "pre-cutoff", "restart", "clock backward", "clock forward", "stat failure", "store failure"]) {
    test("quiet passes agree with eager shipping after " + change, async () => {
      fs.mkdirSync(".local", { recursive: true });
      const dir = fs.mkdtempSync(join(process.cwd(), ".local/quiet-change-"));
      const root = join(dir, "tree"), sub = join(root, "a/b/c"), file = join(sub, "old.jsonl");
      fs.mkdirSync(sub, { recursive: true });
      const line = (n: number) => JSON.stringify({ type: "user", n, timestamp: new Date().toISOString() }) + "\n";
      const first = line(0), original = first + line(1);
      if (change === "unpack") fs.writeFileSync(file + ".zst", Bun.zstdCompressSync(Buffer.from(original)));
      else fs.writeFileSync(file, original);
      if (change === "pre-cutoff") fs.utimesSync(file, 1, 1);
      let now = Date.now() + 2 * 86_400_000;
      let failing = false;
      function reader(name: string) {
        const rows: unknown[] = [];
        const opts: ShipOptions = {
          roots: [{ kind: "codex", dir: root }], machine: "test", statePath: join(dir, name),
          now: () => now, sinceMs: now - 3 * 86_400_000, cache: {}, rateBytesPerSec: 0, fileFailureBackoff: true,
          stat(path) {
            if (failing && change === "stat failure") throw Object.assign(Error("fixture"), { code: "EIO" });
            return fs.statSync(path);
          },
          clickhouse: { async insert(_table: string, batch: Record<symbol, Buffer>[]) {
            if (failing && change === "store failure") throw Error("dropped");
            // Each checkout owns a different RAW_BYTES symbol. Compare its contents as well.
            for (const row of batch) {
              const symbols = Object.getOwnPropertySymbols(row);
              expect(symbols).toHaveLength(1);
              rows.push([Object.fromEntries(Object.entries(row)), row[symbols[0]]]);
            }
          } } as ShipOptions["clickhouse"],
        };
        return { rows, opts };
      }
      const a = reader("eager"), b = reader("scheduled");
      async function tick() {
        now += 10_000;
        a.opts.cache = {};
        for (const run of [() => eager(a.opts), () => shipOnce(b.opts)]) {
          if (failing) await expect(run()).rejects.toThrow("ship failed");
          else await run();
        }
      }
      function compare() {
        expect(b.rows).toEqual(a.rows);
        for (const suffix of ["", ".generations"]) {
          expect(loadState(b.opts.statePath + suffix)).toEqual(loadState(a.opts.statePath + suffix));
        }
      }
      await tick();
      await tick();
      await tick();
      compare();
      const before = a.rows.length;
      switch (change) {
        case "cut": fs.truncateSync(file, Buffer.byteLength(first)); break;
        case "replace":
          fs.writeFileSync(join(dir, "next"), line(4));
          fs.renameSync(join(dir, "next"), file);
          break;
        case "pack":
          fs.writeFileSync(file + ".zst", Bun.zstdCompressSync(Buffer.from(original + line(2))));
          fs.unlinkSync(file);
          break;
        case "unpack":
          fs.writeFileSync(file, original + line(2));
          fs.unlinkSync(file + ".zst");
          break;
        case "new file": fs.writeFileSync(join(sub, "new.jsonl"), line(3)); break;
        case "deep folder":
          fs.mkdirSync(join(sub, "d/e"), { recursive: true });
          fs.writeFileSync(join(sub, "d/e/new.jsonl"), line(3));
          break;
        default:
          fs.appendFileSync(file, line(2));
          if (change === "clock backward") now -= 120_000;
          if (change === "clock forward") now += 120_000;
          if (change === "restart") b.opts.cache = {};
          if (change.endsWith("failure")) {
            // An explicit admission must bypass an existing idle deadline.
            a.opts.files = b.opts.files = [file];
            failing = true;
            await tick();
            compare();
            failing = false;
            delete a.opts.files;
            delete b.opts.files;
          }
      }
      await tick();
      if (change === "append twice") fs.appendFileSync(file, line(3));
      if (["new file", "deep folder", "restart", "clock backward", "clock forward"].includes(change)) compare();
      for (let i = 1; i < 6; i++) await tick();
      // A newly eligible pre-cutoff file has no checkpoint, so all three lines enter together.
      expect(a.rows.length - before).toBe(change === "pre-cutoff" ? 3 : change === "append twice" ? 2 : 1);
      compare();
    });
  }
}
