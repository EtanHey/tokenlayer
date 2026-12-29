import { inventory, type State, type Observation } from "./core";
import { expansionOrder } from "./transitions";
import { migrate } from "./baseline";
import type { ExecutorHub } from "./io";
import { save, event } from "./storage";

/** OFF checks current catalogs, never the historical adoption snapshot. */
export async function offReadback(
  s: State,
  hub: ExecutorHub,
): Promise<Observation[]> {
  if (!inventory(s, await hub.observations()))
    throw Error("credential inventory changed");
  const catalogs: Record<string, string[]> = {};
  for (const id of Object.keys(s.baseline))
    catalogs[id] = await hub.catalog(id);
  const registry = await hub.registry();
  const obs = await hub.observations();
  if (!inventory(s, obs)) throw Error("credential inventory changed");
  const current = [
    ...new Set([...registry, ...Object.values(catalogs).flat()]),
  ];
  if (
    !registry.length ||
    obs.some(
      (c) =>
        !catalogs[c.id].length ||
        Object.hasOwn(c, "priority") ||
        current.some((m) => !catalogs[c.id].includes(m)),
    )
  )
    throw Error("OFF readback unconfirmed");
  return obs.map((c) => ({ ...c, catalog: catalogs[c.id] }));
}

/** Caller holds the lock. Save intent before the first network await, including during legacy import. */
export async function restoreOff(
  s: State,
  hub: ExecutorHub,
  op: string,
  persist = (s: State) => save(s),
  emit = event,
  who?: "dashboard",
  flush = (state: State) => flushReadbacks(state, persist, emit),
) {
  s.mode = "off";
  s.requested = { ...s.requested, mode: "off" };
  delete s.partitionReadbackLogged;
  s.applied = "APPLYING";
  s.reason = "OFF requested; restoring normal routing";
  persist(s);
  try {
    Object.assign(s, await migrate(s, hub));
    const before = await hub.observations();
    if (!inventory(s, before)) throw Error("credential inventory changed");
    const desired = Object.fromEntries(
      Object.keys(s.baseline).map((id) => [
        id,
        { excluded_models: null, priority: null },
      ]),
    );
    s.pending = {
      op,
      plan: { desired, applied: "OFF", reason: "off", exceptions: {} },
    };
    s.ops[op] = "pending";
    persist(s);
    const obs: Observation[] = [];
    for (const c of before) {
      // A failed catalog read must not prevent an OFF restore attempt.
      let catalog: string[] = [];
      try {
        catalog = await hub.catalog(c.id);
      } catch {
        /* Verify after restoration. */
      }
      obs.push({ ...c, catalog });
    }
    // Null both rules even when effective catalogs already look complete: latent rules can exist.
    let clearFailed = false;
    for (const id of expansionOrder(s, obs, desired)) {
      if (!inventory(s, await hub.observations()))
        throw Error("credential inventory changed");
      emit({
        op,
        id,
        stage: "off",
        status: "intent",
        fields: desired[id],
        at: new Date().toISOString(),
      });
      try {
        await hub.patch(id, desired[id]);
      } catch {
        // Current catalogs cannot rule out exclusions for models that are away.
        clearFailed = true;
      }
    }
    if (clearFailed) throw Error("OFF clear unconfirmed");
    await offReadback(s, hub);
    s.policy = { desired, exceptions: {} };
    delete s.drainTop; delete s.reload;
    s.applied = "OFF";
    s.reason = "off";
    delete s.pending;
    for (const key of Object.keys(s.ops))
      if (s.ops[key] === "pending") delete s.ops[key];
    s.ops[op] = "done";
    const done = Object.keys(s.ops).filter((key) => s.ops[key] === "done");
    for (const key of done.slice(0, -200)) delete s.ops[key];
    (s.pendingReadbacks ??= []).push({ op, stage: "off", status: "readback", at: new Date().toISOString(), who });
    persist(s);
  } catch (error) {
    s.applied = "UNKNOWN";
    s.reason =
      error instanceof Error ? error.message : "OFF readback unconfirmed";
    persist(s);
    throw error;
  }
  return flush(s);
}

/** Keep the original operation, confirmation time and actor across restarts. */
export function flushReadbacks(
  s: State, persist: (s: State) => void,
  append: (entry: NonNullable<State["pendingReadbacks"]>[number]) => void,
) {
  while (s.pendingReadbacks?.length) {
    const entry = s.pendingReadbacks[0];
    try { append(entry); }
    catch (error) { return { error }; }
    s.pendingReadbacks.shift();
    if (!s.pendingReadbacks.length) delete s.pendingReadbacks;
    if (entry.stage === "partition" && s.mode === "partition")
      s.partitionReadbackLogged = !s.pendingReadbacks?.some(line => line.stage === "partition");
    persist(s);
  }
}
