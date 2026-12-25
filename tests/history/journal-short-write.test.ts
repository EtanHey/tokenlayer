import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditLog } from "../../scripts/history/journal";
import { TOO_BIG, underFileLimit } from "../support/file-limit";

let dir: string, path: string;
beforeEach(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), "journal-short-"))); path = join(dir, "receipts.ndjson"); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const space = () => ({ bsize: 1n, bavail: 1n << 60n }); // The check of the free space passes; the write is cut all the same.
const child = `import { AuditLog } from "./scripts/history/journal"; const log = new AuditLog(args[0], undefined, ${space});
  const big = { id: "cut", text: "x".repeat(${TOO_BIG}) }; log.append({ id: "old" });`;

test("a rotation that does not fit throws and leaves the active history as it was", async () => {
  expect(await underFileLimit(`${child} done(await attempt(() => log.rotate([big])) ?? "");`, path)).toBe("EFBIG");
  expect(readFileSync(path, "utf8").slice(0, 100)).toBe('{"id":"old"}\n');
});

test("an append that does not fit throws, and the next receipt still refuses to go on after the piece", async () => {
  expect(await underFileLimit(`${child} done(await attempt(() => log.append(big)) ?? "");`, path)).toBe("EFBIG");
  expect(readFileSync(path, "utf8").slice(0, 25)).toBe('{"id":"old"}\n{"id":"cut",');
  expect(() => new AuditLog(path, undefined, space).receipt({ id: "next" })).toThrow("torn history receipt");
});
