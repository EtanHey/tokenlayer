import { status } from "./status";
import { limitDaemonLog } from "../lib/daemon-log";
import { reconcile } from "./recovery";
import { resetPressed, type ResetState } from "./reset";
import { shipBestEffort } from "./events";
import { ClickHouse } from "../lib/clickhouse";
import { event } from "./io";
import { writeOut, writeErr } from "../lib/egress";
import { existsSync, readFileSync } from "node:fs";
import { loadEnvFiles } from "../lib/env";
import { controllerIntent, defaults, plan } from "./core";
import { readResets, validResetDate } from "./reset-ledger";
import { migrate, adopt } from "./baseline";
import { policyFingerprint, policyThenReconcile, waitForPolicyChange } from "./schedule";
import { applyRouting, hubupdateLock, routingHub } from "./routing";
import { settleAnswer } from "./answer";
import { reloadHolds } from "./reload";
import { publishServing } from "./serving";
import { statePath, save, locked } from "./io";
const args = process.argv.slice(2),
  command = args.shift();
if (command === "run") limitDaemonLog("fable");
const resetAction = ["resets", "baseline"].includes(command ?? "")
  ? args.shift()
  : undefined;
const flags = new Map<string, string>();
while (args.length) {
  const k = args.shift()!;
  if (
    ![
      "--non-fable-spill",
      "--fable-on-a",
      "--reset-first",
      "--no-non-fable-spill",
      "--json",
      "--credential",
      "--allow-non-fable-on-fable-account",
      "--protect-fable-reserve",
      "--op-id",
      "--unconfirmed",
      "--skip-count",
      "--left",
      "--kind",
      "--expires",
      "--confirmed",
      "--account",
      "--strict",
      "--no-strict",
      "--spillover",
      "--no-spillover",
      "--auto-spillover",
      "--weekly-exhausted-at",
      "--fable-cap-at",
    ].includes(k)
  )
    throw Error("unknown option");
  flags.set(
    k,
    k.startsWith("--no-") ||
      [
        "--non-fable-spill",
        "--fable-on-a",
        "--reset-first",
        "--json",
        "--allow-non-fable-on-fable-account",
        "--protect-fable-reserve",
        "--strict",
        "--spillover",
        "--auto-spillover",
        "--unconfirmed",
        "--confirmed",
        "--skip-count",
      ].includes(k)
      ? "true"
      : (args.shift() ?? ""),
  );
}
if (flags.has("--fable-on-a") && flags.has("--reset-first")) {
  writeErr("choose only one of --fable-on-a and --reset-first");
  process.exit(1);
}
const split = flags.has("--fable-on-a") ? "fable-on-a" : flags.has("--reset-first") ? "reset-first" : undefined;
if (split && command !== "partition") {
  writeErr("use --fable-on-a or --reset-first with fable partition");
  process.exit(1);
}
if(command==='set') {
  writeErr('fable set is retired; use tokenlayer fable partition');
  process.exit(1);
}
const env = loadEnvFiles(
  (
    process.env.TOKENLAYER_ENV_FILES ??
    "~/.config/tokenlayer/hub.env:~/.config/tokenlayer/clickhouse.env"
  ).split(":"),
);
const ch = ClickHouse.fromEnv(env);
const hub = routingHub(env, ch);
async function tick() {
  return locked(async () => {
    const readState = (): ResetState => JSON.parse(readFileSync(statePath(), "utf8"));
    const existed = existsSync(statePath());
    let s: ResetState = existed ? readState() : defaults();
    await policyThenReconcile(async () => {
    if (command === "reconcile") {
      await reconcile(s, hub, () => save(s), Date.now, event);
      writeOut(JSON.stringify({ recovery: Object.values(s.recovery ?? {}).map(r => ({ result: r.result, checkedAt: r.checkedAt, attempt: r.attempted?.outcome })) }));
      return;
    }
    if (command === "off" || command === "partition" || command === "drain" || command === "run") {
      if (flags.has("--weekly-exhausted-at") || flags.has("--fable-cap-at"))
        throw Error("thresholds are plan-only");
      if (split) s.fableSplit = split;
      try {
        s = await applyRouting(s, command === "drain" ? "partition" : command, hub, {
          account: env.TOKENLAYER_FABLE_ACCOUNT, ch,
        });
      } catch (error) {
        if (
          command === "off" &&
          error instanceof Error &&
          error.message === "hub transport failure"
        ) {
          writeErr(
            "OFF requested and saved; it will apply as soon as the hub is reachable",
          );
          process.exitCode = 3;
          return;
        }
        throw error;
      }
      if(command === "run") reportHold(s.reload?.heldBack);
      else writeOut(
        JSON.stringify({
          requested: s.requested,
          applied: s.applied,
          reason: s.reason,
        }),
      );
      return;
    }
    if (command === "baseline") {
      if (resetAction !== "adopt" || !flags.get("--credential"))
        throw Error("baseline adopt requires credential");
      await adopt(s, hub, flags.get("--credential")!);
      save(s);
      return;
    }
    if (command === "resets") {
      const account = flags.get("--account");
      const rawLeft = flags.get("--left");
      const left = Number(rawLeft);
      const kind = flags.get("--kind") ?? "unknown";
      const expiresAt = flags.get("--expires");
      if (
        resetAction !== "set" ||
        !account ||
        !rawLeft?.trim() ||
        !Number.isSafeInteger(left) ||
        left < 0 ||
        !flags.has("--confirmed")
      )
        throw Error(
          "resets set requires account, nonnegative left and confirmed",
        );
      if (flags.has("--kind") && kind !== "fable" && kind !== "weekly")
        throw Error("reset kind must be fable or weekly");
      if (expiresAt !== undefined && !validResetDate(expiresAt))
        throw Error("reset expiry must be ISO format");
      const matching = (await hub.observations()).filter(c => c.email === account);
      if (matching.length !== 1) throw Error("account not found");
      s.resets ??= {};
      const prior = s.resets[account];
      s.resets[account] = {
        left, kind: kind as "fable" | "weekly" | "unknown", expiresAt,
        confirmedByEtan: true, confirmedZero: left === 0,
        checkedAt: prior?.checkedAt, lastUsedAt: prior?.lastUsedAt, source: "etan",
      };
      // A new authoritative count already accounts for events before this seed.
      const check = s.recovery?.[matching[0].id];
      if (check) delete check.meters;
      save(s);
      event({ op: crypto.randomUUID(), at: new Date().toISOString(), account,
        stage: "resets-set", status: "idempotent-set", left, kind, expiresAt, source: "etan" });
      return;
    }
    if (command === "reset-pressed") {
      const account = flags.get("--account"),
        op = flags.get("--op-id");
      if (!account || !op)
        throw Error("reset-pressed requires account and op-id");
      const c = (await hub.observations()).find((c) => c.email === account);
      if (!c?.auth_index) throw Error("account not found");
      await resetPressed(
        s,
        account,
        c.auth_index,
        op,
        hub,
        () => save(s),
        event,
      );
      await shipBestEffort(ClickHouse.fromEnv(env), writeErr);
      writeOut(JSON.stringify(s.resetOps![op]));
      return;
    }
    if (command === "status") {
      s = await status(s, hub, state => controllerIntent(state, env.TOKENLAYER_FABLE_ACCOUNT));
      const desired = (p: typeof s.policy) =>
        p && {
          ...p,
          desired: Object.entries(p.desired).map(([id, fields], index) => ({
            account: index,
            email: s.baseline[id]?.email,
            ...fields,
          })),
        };
      writeOut(
        JSON.stringify({
          requested: s.requested,
          applied: s.applied,
          reason: s.reason,
          policy: desired(s.policy),
          resets: readResets(s.resets),
          pending: s.pending && {
            op: s.pending.op,
            plan: { ...s.pending.plan, ...desired(s.pending.plan) },
          },
        }),
      );
      return;
    }
    if (command !== "plan")
      throw Error("fable status|off|partition|plan|run|reconcile");
    controllerIntent(s, env.TOKENLAYER_FABLE_ACCOUNT);
    s = await migrate(s, hub);
    controllerIntent(s, env.TOKENLAYER_FABLE_ACCOUNT);
    for (const [key, flag] of [
      ["weeklyExhaustedAt", "--weekly-exhausted-at"],
      ["fableCapAt", "--fable-cap-at"],
    ] as const) {
      if (flags.has(flag)) {
        const n = Number(flags.get(flag));
        if (!Number.isFinite(n) || n <= 0 || n > 2)
          throw Error("threshold must be >0 and <=2 (dry-run only)");
        s.thresholds[key] = n;
      }
    }
    const obs = await hub.observations();
    writeOut(JSON.stringify(plan(s, obs)));
    }, async failed => {
      if (command !== "run") return;
      if (failed) {
        // The pass worked on a copy and saved it as it went, so `s` is older than the file: go on from the file.
        // Only a first run has none yet. One that is damaged or gone is left alone, never saved over.
        try { if (existed || existsSync(statePath())) s = readState(); }
        catch { writeErr("fable: state file unreadable after a failed pass; usage check skipped"); return; }
        // A failed pass can say what holds the reload back, but it never ends a hold.
        if (s.reload?.heldBack) reportHold(s.reload.heldBack);
      }
      // After the usage reads, and also when they failed: a file that stops moving is itself a sign.
      try { await reconcile(s, hub, () => save(s), Date.now, event); } finally {
        try { publishServing(s, await hub.observations()); }
        catch { writeErr("fable: could not write which models are served"); }
      }
    }, error => report(error, "usage check after a failed pass failed too: "));
    if(command === "run") writeOut(JSON.stringify({requested:s.requested,applied:s.applied,reason:s.reason}));
  });
}
const safeReasons = [
  "hub transport failure",
  "OFF readback unconfirmed",
  "OFF clear unconfirmed",
  "third credential adoption refused",
  "controller busy",
  "account not found",
  "thresholds are plan-only",
  "reset kind must be fable or weekly",
  "reset expiry must be ISO format",
  "credential inventory changed",
  "credential inventory changed; adopt baseline",
  "catalog unreadable or empty",
  "catalog unreadable or changed; adopt baseline",
  "baseline catalog changed; adopt baseline",
  "baseline adoption unconfirmed",
  "write unconfirmed; catalog or priority mismatch",
  "policy changed; expansion required",
  "policy changed; retry required",
  "last usable route; restriction refused",
  "hub answer unreadable",
  "hub answer kept: accounts unreadable",
  "hub answer kept: a hub upgrade is running",
  "hub answer kept: a hub upgrade is unfinished",
  "hub answer kept: upgrade state unreadable",
  "hub answer not changed: the hub refused or lost the write",
  ...reloadHolds,
];
function report(error: unknown, where = "") {
  const message = error instanceof Error ? error.message : "";
  writeErr(
    "fable: " + where +
      (safeReasons.includes(message) || /^hub HTTP [0-9]{3}$/.test(message) ||
        /^Fable account unset: expected one @heyman\.net baseline credential, found \d+$/.test(message)
        ? message
        : "invalid state or operation; inspect controller state"),
  );
}
let heldBack: string | undefined;
/** The routing goes on without the reload, so nothing throws: say it here, once per change of the reason. */
function reportHold(now: string | undefined) {
  if (now && now !== heldBack) report(Error(now));
  heldBack = now;
}
let routingKey: string | undefined;
async function routingFingerprint() {
 const obs=await hub.observations();
 const activity=await hub.activity?.(obs).catch(()=>undefined);
 return policyFingerprint(obs,activity?.rejected);
}
/** Before the tick, which can take a while, and apart from it: neither may keep the other from running. */
async function answerPass() {
  try {
    const change = await settleAnswer(hub, hubupdateLock(env));
    if (change) writeOut(JSON.stringify({ hubAnswer: change.to, was: change.from }));
  } catch (error) { report(error); }
}
do {
  if (command === "run") await answerPass();
  try {
    if(command === "run" && routingKey===undefined) routingKey=await routingFingerprint();
    await tick();
  } catch (error) {
    report(error);
    if (command !== "run") process.exitCode = 1;
  }
  if(command === "run") {
    try {routingKey=await waitForPolicyChange(routingKey ?? "",routingFingerprint,ms=>Bun.sleep(ms));}
    catch {await Bun.sleep(1000);}
  }
} while(command === "run");
