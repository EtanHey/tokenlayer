import { test, expect, spyOn } from "bun:test";
import { locked, Hub } from "../../src/fable/io";
import { readFileSync, readdirSync } from "node:fs";
test("two concurrent writers never interleave", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(tmpdir() + "/fable-lock-");
  const seen: number[] = [];
  const path = dir + "/state";
  let second: Promise<void> | undefined;
  try {
    await locked(async () => {
      seen.push(1);
      // Only the contender sleeps here, after flock refused it.
      const busy = Promise.withResolvers<void>(), sleep = Bun.sleep;
      const retry = spyOn(Bun, "sleep").mockImplementationOnce(ms => {
        busy.resolve();
        return sleep(ms);
      });
      try {
        second = locked(async () => { seen.push(2, 2); }, path);
        await Promise.race([busy.promise, second]);
        expect(retry).toHaveBeenCalled();
        seen.push(1);
      } finally {
        retry.mockRestore();
      }
    }, path);
    await second;
    expect(seen).toEqual([1, 1, 2, 2]);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("Fable source never references credential-file directory", () => {
  for (const path of readdirSync("src/fable")) {
    if (path.endsWith(".ts"))
      expect(readFileSync("src/fable/" + path, "utf8")).not.toContain(
        ".cli-proxy-api",
      );
  }
});
test("Hub rejects HTTP 200 with empty models", async () => {
  const server = Bun.serve({
    port: 0,
    fetch: () => Response.json({ models: [] }),
  });
  try {
    await expect(
      new Hub(server.url.origin, "test").catalog("known"),
    ).rejects.toThrow("empty");
  } finally {
    server.stop(true);
  }
});
