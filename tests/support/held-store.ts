import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { refusedUrl } from "./refused-port";

const repo = join(import.meta.dir, "../..");

/**
 * A stand-in ClickHouse that holds the first insert into `table` until `release()`. The process that sent it has read
 * its state file and not yet saved it: the moment at which a second process on that file does its harm.
 */
export function heldStore(table: string, afterSchema?: "space" | "offline") {
  const held = Promise.withResolvers<void>(), answer = Promise.withResolvers<void>();
  const inserts: Record<string, unknown>[] = [], waiting: { count: number; done: () => void }[] = [];
  let beats = 0, requests = 0, checked = false;
  const columns = [...readFileSync(join(repo, "schema/004_session_events.sql"), "utf8")
    .matchAll(/^    (\w+)\s+(\w+(?:\((?:[^()\n]|\([^()\n]*\))*\))?)/gm)].filter(m => m[1] !== "INDEX")
    .map(m => JSON.stringify({ name: m[1], type: m[2].trim() })).join("\n");
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    requests++;
    const body = await req.text(), query = new URL(req.url).searchParams.get("query") ?? "";
    // Keep our port while the next POST follows a redirect to a real TCP refusal.
    if (checked && afterSchema === "offline") return Response.redirect(refusedUrl, 307);
    if (body.includes("FROM system.disks") && !query) return Response.json({
      free_space: String((checked && afterSchema === "space" ? 10 : 100) * 1024 ** 3), keep_free_space: "0", compressed: "0", uncompressed: "0",
    });
    if (body.includes("system.tables")) return Response.json({ sorting_key: "machine, path, generation, byte_offset, content_hash", engine: "ReplacingMergeTree" });
    if (body.includes("system.columns")) {
      checked = true;
      return new Response(columns);
    }
    if (query.startsWith("INSERT INTO tokenlayer.ship_heartbeat ")) {
      beats++;
      for (const w of waiting) if (beats >= w.count) w.done();
      return new Response("");
    }
    if (!query.startsWith(`INSERT INTO tokenlayer.${table} `)) return new Response("unexpected fixture query", { status: 400 });
    const first = inserts.length === 0;
    inserts.push(...body.trim().split("\n").map(line => JSON.parse(line)));
    if (first) { held.resolve(); await answer.promise; }
    return new Response("");
  } });
  return {
    url: server.url.origin, inserts, held: held.promise, release: answer.resolve,
    requests: () => requests, beats: () => beats,
    /** Resolves when the daemon has ended `count` passes in all. */
    beat: (count: number) => new Promise<void>(done => { if (beats >= count) done(); else waiting.push({ count, done }); }),
    stop: () => { answer.resolve(); server.stop(true); },
  };
}

/** Start a program of this repo with nothing of this Mac's environment. It is killed after 8 s at the latest. */
export function program(path: string, env: Record<string, string>, args: string[] = []) {
  const child = Bun.spawn([process.execPath, join(repo, path), ...args], {
    env: { PATH: [dirname(process.execPath), process.env.PATH].join(":"), TOKENLAYER_ENV_FILES: "/dev/null", TOKENLAYER_MACHINE: "synthetic", ...env },
    stdout: "pipe", stderr: "pipe", timeout: 8_000, killSignal: "SIGKILL",
  });
  const out = new Response(child.stdout).text(), err = new Response(child.stderr).text();
  return { child, ended: (async () => ({ code: await child.exited, out: await out, err: await err }))() };
}
