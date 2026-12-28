import { expect, test } from "bun:test";

for (const body of ["", "{}", '{"files":null}', '{"files":""}', '{"files":[]}']) {
  test(`steer --once checks the credentials response ${JSON.stringify(body)}`, async () => {
    const hub = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(body) });
    try {
      const child = Bun.spawn([process.execPath, `${import.meta.dir}/../../src/steer/main.ts`, "--once"], {
        env: {
          TOKENLAYER_ENV: "/dev/null",
          TOKENLAYER_HUB_URL: hub.url.href,
          CLIPROXY_MGMT_KEY: "invented",
        },
        stderr: "pipe",
      });
      const log = await new Response(child.stderr).text();
      const valid = body === '{"files":[]}';
      expect(await child.exited).toBe(valid ? 0 : 1);
      expect(log).toContain(valid ? "credentials=0" : "invalid files array");
    } finally {
      hub.stop(true);
    }
  });
}
