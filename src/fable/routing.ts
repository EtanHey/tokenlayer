import { join } from "node:path";
import { hubTarget } from "../hubupdate/target";
import type { ClickHouse } from "../lib/clickhouse";
import { writeErr } from "../lib/egress";
import { migrate } from "./baseline";
import { controllerIntent, plan, type State } from "./core";
import { shipBestEffort } from "./events";
import { routingActivity, weeklyHistory } from "./history";
import { execute, Hub, type ExecutorHub } from "./io";
import { offReadback, restoreOff } from "./off";
import { reloadWithHubupdateLock } from "./reload";
import { event, save } from "./storage";

export function routingHub(env: Record<string, string | undefined>, ch: ClickHouse) {
  return new Hub(
    env.TOKENLAYER_HUB_URL ?? "http://127.0.0.1:8317",
    env.CLIPROXY_MGMT_KEY ?? "",
    weeklyHistory(ch),
    routingActivity(ch),
    async () => reloadWithHubupdateLock(
      env.TOKENLAYER_HUB_CONFIG ?? "/opt/homebrew/etc/cliproxyapi.conf",
      env.TOKENLAYER_HUBUPDATE_LOCK ?? join(hubTarget().stateDir, "run.lock"),
    ),
  );
}

/** Caller holds the controller lock for this state file. */
export async function applyRouting(
  s: State,
  command: "off" | "partition" | "run",
  hub: ExecutorHub,
  options: { account?: string; path?: string; events?: string; who?: "dashboard"; ch?: Pick<ClickHouse, "insert"> },
) {
  const persist = (state: State) => save(state, options.path);
  const emit = (entry: unknown) => event(options.who ? { ...entry as object, who: options.who } : entry, options.events);
  const before = JSON.stringify(s);
  if (command !== "off") controllerIntent(s, options.account, command === "partition");
  if (s.mode === "off" || command === "off") {
    const confirmed = command === "run" && s.applied === "OFF" && !s.pending &&
      await offReadback(s, hub).then(() => true, () => false);
    if (!confirmed) await restoreOff(s, hub, s.pending?.op ?? crypto.randomUUID(), persist, emit);
  } else {
    s = await migrate(s, hub);
    controllerIntent(s, options.account, command === "partition");
    if (command === "partition" && s.pending) {
      // A new partition request supersedes any unfinished legacy or OFF operation.
      delete s.ops[s.pending.op];
      delete s.pending;
    }
    const proposed = plan(s, await hub.observations());
    if (JSON.stringify(s) !== before) {
      s.applied = "APPLYING";
      persist(s);
    }
    const op = s.pending?.op ?? crypto.randomUUID();
    if (command === "partition") emit({ op, stage: "partition", status: "intent", at: new Date().toISOString() });
    await execute(s, proposed, hub, op, persist);
    if (command === "partition") emit({ op, stage: "partition", status: "readback", at: new Date().toISOString() });
  }
  if (options.ch) await shipBestEffort(options.ch, writeErr, options.events);
  return s;
}
