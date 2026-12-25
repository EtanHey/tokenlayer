import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadState } from "../../src/ship/state";
import { TOO_BIG, underFileLimit } from "../support/file-limit";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "ship-short-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("a save that does not fit throws, keeps the old state and leaves nothing behind", async () => {
  const path = join(dir, "state.json");
  const error = await underFileLimit(`import { saveState } from "./src/ship/state";
    const save = text => saveState(args[0], { version: 3, files: {}, legacyReplay: [text] });
    save("old"); done(await attempt(() => save("x".repeat(${TOO_BIG}))) ?? "");`, path);
  expect(error).toBe("EFBIG");
  expect(loadState(path).legacyReplay).toEqual(["old"]);
  expect(readdirSync(dir)).toEqual(["state.json"]);
});
