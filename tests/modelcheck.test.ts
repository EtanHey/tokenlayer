import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { hubTarget } from "../src/hubupdate/target";
import { check, newest } from "../src/modelcheck/main";

const tag = "v0.1.18-nightly.20261221.10";
const older = "v0.1.18-nightly.20261221.9";
const manifest = {
  currentModels: { claudeAgent: ["claude-opus-5-6"] },
  providers: { claudeAgent: { models: [{ slug: "claude-haiku-4-5", status: "legacy", aliases: ["haiku"] }] } },
};
const key = "fixture-private-value";
function fixture(now = new Date()) {
  const dir = mkdtempSync(tmpdir() + "/modelcheck-");
  const target = hubTarget(dir);
  target.envFile = dir + "/fixture";
  writeFileSync(target.envFile, target.accessKeyVar + "=" + key);
  const inbox = dir + "/inbox";
  const lines: string[] = [];
  const options = {
    target, inbox, state: dir, log: (line: string) => lines.push(line),
    now, latest: () => tag, installed: () => older,
    get: async (url: string, headers: HeadersInit) => {
      if (!url.endsWith("/v1/models")) return Response.json(manifest);
      if (new Headers(headers).get("authorization") !== "Bearer " + key) return new Response(key, { status: 401 });
      return Response.json({ data: [{ id: "claude-haiku-4-5" }] });
    },
  };
  return { options, lines, alarm: () => existsSync(inbox) ? readFileSync(inbox, "utf8") : "",
    [Symbol.dispose]: () => rmSync(dir, { recursive: true }) };
}

test("numeric nightly order and a gap shared by both tags, once per Jerusalem day and set", async () => {
  expect(newest([tag, older])).toBe(tag);
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jerusalem" });
  const after = new Date();
  after.setUTCSeconds(0, 0);
  const today = day.format(after);
  while (day.format(after) === today) after.setUTCMinutes(after.getUTCMinutes() + 1);
  const before = new Date(after.getTime() - 60_000);
  using f = fixture(before);
  expect(await check(f.options)).toBe(1);
  expect(await check(f.options)).toBe(1);
  expect(f.alarm()).toContain("MODEL GAP: claude-opus-5-6");
  expect(f.alarm()).toContain("The hub refuses these models until its catalog lists them.");
  expect(f.alarm()).toContain(older);
  expect(f.alarm()).toContain(tag);
  expect(f.alarm().match(/### /g)).toHaveLength(1);
  f.options.get = async url => Response.json(url.endsWith("/models") ? { data: [] } : manifest);
  expect(await check(f.options)).toBe(1);
  expect(f.alarm()).toContain("claude-haiku-4-5");
  f.options.now = after;
  expect(await check(f.options)).toBe(1);
  expect(f.alarm().match(/### /g)).toHaveLength(3);
});

test("all canonical models covered, no alarm for aliases", async () => {
  using f = fixture();
  f.options.get = async url => Response.json(url.endsWith("/models")
    ? { data: [{ id: "claude-opus-5-6" }, { id: "claude-haiku-4-5" }] } : manifest);
  expect(await check(f.options)).toBe(0);
  expect(f.alarm()).toBe("");
});

test("unreadable sources alarm separately once and never echo credentials", async () => {
  using f = fixture();
  await check(f.options);
  f.options.get = async url => {
    if (url.endsWith("/models")) throw Error("Bearer " + key);
    return Response.json({});
  };
  expect(await check(f.options)).toBe(2);
  expect(await check(f.options)).toBe(2);
  expect(f.alarm().match(/### /g)).toHaveLength(2);
  expect(f.alarm()).toContain("UNREADABLE");
  expect(f.alarm().split("UNREADABLE").at(-1)).not.toContain("The hub refuses");
  expect(f.lines.join("") + f.alarm()).not.toContain(key);
});

test("CLI requires an inbox before looking up tags or contacting the hub", () => {
  using f = fixture();
  const result = Bun.spawnSync([process.execPath, "src/modelcheck/main.ts"], {
    env: { HOME: f.options.state, PATH: f.options.state },
  });
  expect(result.exitCode).toBe(2);
  expect(result.stdout.toString()).toBe("--inbox is required\n");
});
