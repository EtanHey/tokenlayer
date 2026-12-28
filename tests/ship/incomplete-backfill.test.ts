import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

for (const mode of ["folders", "SIGINT", "SIGTERM", "complete"] as const) {
  test("backfill exit and acknowledged progress: " + mode, async () => {
    const dir = mkdtempSync(join(process.env.TOKENLAYER_TEST_ROOT ?? tmpdir(), "backfill-"));
    const source = join(dir, "source"), state = join(dir, "state"), preload = join(dir, "receipt.ts");
    mkdirSync(source);
    const line = JSON.stringify({ type: "user", sessionId: "synthetic", message: { role: "user", content: "fixture" } }) + "\n";
    for (const file of ["a.jsonl", "b.jsonl"]) writeFileSync(join(source, file), line);
    const blocked = mode === "folders" ? ["private-one", "private-two"].map(name => join(source, name)) : [];
    for (const path of blocked) mkdirSync(path, { mode: 0 });
    const signal = mode === "SIGINT" || mode === "SIGTERM" ? mode : undefined;
    writeFileSync(preload, signal ? 'process.on("' + signal + '", () => console.log("received"));' : "");
    const schema = readFileSync(resolve(import.meta.dir, "../../schema/004_session_events.sql"), "utf8");
    const columns = [...schema.matchAll(/^    (\w+)\s+(\w+(?:\((?:[^()\n]|\([^()\n]*\))*\))?)/gm)]
      .map(([, name, type]) => JSON.stringify({ name, type })).join("\n");
    const inserts: string[] = [];
    const received = Promise.withResolvers<void>();
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
      const body = await req.text();
      if (body.includes("system.tables")) return Response.json({ sorting_key: "machine, path, generation, byte_offset, content_hash", engine: "ReplacingMergeTree" });
      if (body.includes("system.columns")) return new Response(columns);
      inserts.push(JSON.parse(body).path);
      if (signal && inserts.length === 1) {
        child.kill(signal);
        await received.promise;
      }
      return new Response("");
    } });
    const child = Bun.spawn([process.execPath, "--preload", preload, resolve(import.meta.dir, "../../src/ship/main.ts"), "--backfill"], {
      env: { HOME: dir, PATH: process.env.PATH, TOKENLAYER_ENV_FILES: "/dev/null", TOKENLAYER_MACHINE: "synthetic",
        CLICKHOUSE_URL: server.url.origin, TOKENLAYER_SHIP_STATE: state, TOKENLAYER_CLAUDE_DIR: source,
        TOKENLAYER_CODEX_DIR: join(source, "a.jsonl"), TOKENLAYER_SHIP_RATE_MB: "0" },
      stdout: "pipe", stderr: "pipe",
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
    try {
      let output = "";
      for await (const chunk of child.stdout) {
        output += Buffer.from(chunk).toString();
        if (output.includes("received")) received.resolve();
      }
      const err = await new Response(child.stderr).text();
      expect(inserts).toHaveLength(signal ? 1 : 2);
      const files = JSON.parse(readFileSync(state, "utf8")).files;
      for (const path of inserts) expect(files[path].offset).toBe(Buffer.byteLength(line));
      expect(await child.exited).toBe(mode === "complete" ? 0 : 1);
      if (signal) expect(err).toContain("backfill stopped early");
      else if (mode === "folders") {
        expect(err).toContain("scan incomplete");
        expect(err).toContain("EACCES=2");
        expect(err + output).not.toContain("private-");
      } else expect(err).toBe("");
    } finally {
      clearTimeout(timer);
      received.resolve();
      if (child.exitCode === null) child.kill("SIGKILL");
      await child.exited;
      server.stop(true);
      for (const path of blocked) chmodSync(path, 0o700);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 10000);
}
