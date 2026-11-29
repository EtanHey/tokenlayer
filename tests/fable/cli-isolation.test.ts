import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fableCliEnv, fixtureHubConfig } from "../support/fable-cli";

// Source-only: never launch the CLI to detect an unsafe test environment.
test("fable CLI tests use the isolated spawn helper", async () => {
  const entry = ["src", "fable", "main.ts"].join("/");
  const unsafe: string[] = [];
  for await (const file of new Bun.Glob("**/*.ts").scan({ cwd: new URL("..", import.meta.url).pathname, absolute: true })) {
    if (file.endsWith("/support/fable-cli.ts")) continue;
    if (readFileSync(file, "utf8").includes(entry)) unsafe.push(file);
  }
  expect(unsafe).toEqual([]);
});

test("CLI test config and lock are explicitly isolated", () => {
  const source = readFileSync(new URL("./cli.test.ts", import.meta.url), "utf8");
  expect(source.includes("spawnFableCli(") ||
    (source.includes("TOKENLAYER_HUB_CONFIG:") && source.includes("TOKENLAYER_HUBUPDATE_LOCK:"))).toBe(true);
});

test("spawn environment pins config and lock to its temp fixture without resetting TTL", () => {
  const dir = mkdtempSync(join(tmpdir(), "fable-cli-isolation-"));
  try {
    const env = fableCliEnv(dir, "http://127.0.0.1:12345");
    expect(env.TOKENLAYER_HUB_CONFIG).toBe(join(dir, "hub.conf"));
    expect(env.TOKENLAYER_HUBUPDATE_LOCK).toBe(join(dir, "run.lock"));
    expect(env.TOKENLAYER_ENV_FILES).toBe("");
    expect(readFileSync(env.TOKENLAYER_HUB_CONFIG, "utf8")).toBe(fixtureHubConfig);
    const changed = fixtureHubConfig.replace('"1h"', '"3599s"');
    writeFileSync(env.TOKENLAYER_HUB_CONFIG, changed);
    fableCliEnv(dir, "http://127.0.0.1:12345");
    expect(readFileSync(env.TOKENLAYER_HUB_CONFIG, "utf8")).toBe(changed);
  } finally {
    rmSync(dir, { recursive: true });
  }
});
