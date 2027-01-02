import { expect, test } from "bun:test";
import { fakeHub } from "../fable/fixtures";
import { createHandler } from "../../src/dashboard/server";

test("retired and invalid sections fail before a read", async () => {
  let reads = 0;
  const hub = fakeHub();
  const handle = createHandler({ path: "/nonexistent-sections/state.json", logins: ["one"],
    origin: "https://dash.test", secret: "s",
    hub: { ...hub, observations: async () => { reads++; return hub.obs; } } as never,
    ch: { queryJSON: async () => { reads++; return []; } } });
  const get = (url: string) => handle(new Request("https://dash.test/api/" + url,
    { headers: { "Tailscale-User-Login": "one" } }));
  for (const url of ["overview?agents=7d&section=agents", "overview?spend=week&section=spend", "spend?span=week&section=spend",
    "overview?agents=7d&section=spend", "overview?spend=week&section=agents",
    "overview?section=other", "overview?section=agents&section=spend", "spend?span=week&section=agents",
    "overview?section=spend&span=week", "spend?section=spend&agents=7d"])
    expect((await get(url)).status).toBe(400);
  expect(reads).toBe(0);
});
