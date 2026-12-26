import { readFileSync } from "node:fs";
import { join } from "node:path";
import { hubTarget } from "../hubupdate/target";
import type { ClickHouse } from "../lib/clickhouse";
import { writeErr } from "../lib/egress";
import { migrate } from "./baseline";
import { controllerIntent, plan, type State } from "./core";
import { shipBestEffort } from "./events";
import { routingActivity, weeklyHistory } from "./history";
import { execute, Hub, type ExecutorHub } from "./io";
import { flushReadbacks, offReadback, restoreOff } from "./off";
import { reloadWithHubupdateLock } from "./reload";
import { event, eventPath, save } from "./storage";

/** The lock every hub upgrade holds from start to end; the upgrade's state file lies beside it. */
export const hubupdateLock = (env: Record<string, string | undefined>) =>
  env.TOKENLAYER_HUBUPDATE_LOCK ?? join(hubTarget().stateDir, "run.lock");

export function routingHub(env: Record<string, string | undefined>, ch: ClickHouse) {
  return new Hub(
    env.TOKENLAYER_HUB_URL ?? "http://127.0.0.1:8317",
    env.CLIPROXY_MGMT_KEY ?? "",
    weeklyHistory(ch),
    routingActivity(ch),
    async () => reloadWithHubupdateLock(
      env.TOKENLAYER_HUB_CONFIG ?? "/opt/homebrew/etc/cliproxyapi.conf",
      hubupdateLock(env),
    ),
  );
}

/** Caller holds the controller lock for this state file. */
export async function applyRouting(
  s: State,
  command: "off" | "partition" | "run",
  hub: ExecutorHub,
  options: { account?: string; path?: string; events?: string; who?: "dashboard"; ch?: Pick<ClickHouse, "insert"> },
): Promise<State & { historyWriteFailed?: boolean }> {
  let historyFailure: { error: unknown } | undefined;
  const persist = (state: State) => save(state, options.path);
  const owed = new Set(s.pendingReadbacks);
  const flush = (state: State) => flushReadbacks(state, persist, entry => {
    const path = options.events ?? eventPath();
    // A previous process may have appended the line and stopped before clearing it.
    if (owed.has(entry)) {
      try {
        if (readFileSync(path, "utf8").split("\n").includes(JSON.stringify(entry))) return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    event(entry, path);
  });
  const emit = (entry: unknown) => event(options.who ? { ...entry as object, who: options.who } : entry, options.events);
  const before = JSON.stringify(s);
  const wasOff = s.applied === "OFF";
  if (command !== "off") controllerIntent(s, options.account, command === "partition");
  if (s.mode === "off" || command === "off") {
    const confirmed = command === "run" && s.applied === "OFF" && !s.pending &&
      await offReadback(s, hub).then(() => true, () => false);
    if (confirmed) {
      // An already confirmed OFF needs no further hub writes, even if history is still down.
      flush(s);
    } else {
      historyFailure = await restoreOff(s, hub, s.pending?.op ?? crypto.randomUUID(), persist, emit, options.who, flush);
    }
  } else {
    s = await migrate(s, hub);
    controllerIntent(s, options.account, command === "partition");
    if (command === "partition" && s.pending) {
      // A new partition request supersedes any unfinished legacy or OFF operation.
      delete s.ops[s.pending.op];
      delete s.pending;
    }
    const proposed = plan(s, await hub.observations());
    const retry = s.pendingReadbacks?.at(-1)?.stage === "partition";
    const recordPartition = command === "partition" || wasOff || (!s.partitionReadbackLogged && !retry);
    // The first readback on legacy state can discover an existing ON. Its timestamp
    // confirms the current state without dating the original transition.
    const observation = !wasOff && !s.partitionReadbackLogged ? { observed: true } : {};
    if (JSON.stringify(s) !== before) {
      s.applied = "APPLYING";
      persist(s);
    }
    const op = s.pending?.op ?? crypto.randomUUID();
    if (recordPartition) emit({ op, stage: "partition", status: "intent", at: new Date().toISOString() });
    let applying = false;
    await execute(s, proposed, hub, op, state => {
      if (state.applied === "APPLYING") applying = true;
      if (recordPartition && applying && state.applied === "ON") {
        state.partitionReadbackLogged = false;
        (state.pendingReadbacks ??= []).push({
          op, stage: "partition", status: "readback", at: new Date().toISOString(), who: options.who, ...observation,
        });
        applying = false;
      }
      persist(state);
    });
    historyFailure = flush(s);
  }
  if (historyFailure && command === "run") throw historyFailure.error;
  if (options.ch) await shipBestEffort(options.ch, writeErr, options.events);
  if (historyFailure) {
    return {
      ...s, historyWriteFailed: true,
      reason: `${s.reason}. The hub confirmed the change. The controller could not write routing history.`,
    };
  }
  return s;
}
