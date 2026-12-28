import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { recentDay } from "../support/recent-day";

test("offline backfill JSON preserves numeric counters and masks machine text", () => {
  mkdirSync(".local", { recursive: true });
  const home = mkdtempSync(resolve(".local/backfill-json-"));
  const file = join(home, "one.jsonl");
  try {
    writeFileSync(file, JSON.stringify({
      type: "assistant", timestamp: recentDay(2) + "T12:00:00Z", sessionId: "one", entrypoint: "cli",
      message: { role: "assistant", id: "msg", model: "example",
        usage: { output_tokens: 100, output_tokens_details: { thinking_tokens: 60 } } },
    }) + "\n");
    const result = Bun.spawnSync([process.execPath, "src/usage-daily/main.ts", "backfill", "--offline", "--json"], {
      env: { HOME: home, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0", TOKENLAYER_ENV_FILES: "", TOKENLAYER_CLAUDE_DIR: home,
        TOKENLAYER_MACHINE: "sk-" + "inventedvalue.privateword", TEST_SECRET: "privateword" },
    });
    expect(result.exitCode).toBe(0);
    const report = JSON.parse(result.stdout.toString());
    expect(report.allByClientMonth[0].sessions).toBe(1);
    expect(report.allByClientMonth[0].reasoning_tokens).toBe(60);
    expect(report.machine).toBe("[redacted].[redacted]");
  } finally {
    unlinkSync(file);
    rmdirSync(home);
  }
});
