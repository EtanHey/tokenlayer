import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const fixtureHubConfig = 'routing:\n  session-affinity-ttl: "1h"\n  strategy: fill-first\n';

// All fable CLI subprocess tests share this boundary. Never inherit live paths.
export function fableCliEnv(dir: string, hubUrl: string, statePath = join(dir, "state")) {
  const config = join(dir, "hub.conf");
  if (!existsSync(config)) writeFileSync(config, fixtureHubConfig);
  return {
    ...process.env,
    TOKENLAYER_ENV_FILES: "",
    TOKENLAYER_FABLE_STATE: statePath,
    TOKENLAYER_FABLE_ACCOUNT: "a",
    TOKENLAYER_FABLE_EVENTS: join(dir, "events"),
    TOKENLAYER_HUB_URL: hubUrl,
    CLICKHOUSE_URL: hubUrl,
    CLIPROXY_MGMT_KEY: "fixture-only",
    TOKENLAYER_HUB_CONFIG: config,
    TOKENLAYER_HUBUPDATE_LOCK: join(dir, "run.lock"),
    TOKENLAYER_SERVING_FILE: join(dir, "hub-serving.json"),
  };
}

export function spawnFableCli(
  args: string[], dir: string, hubUrl: string, statePath?: string,
  options?: { withoutFableAccount: boolean },
) {
  const env: NodeJS.ProcessEnv = fableCliEnv(dir, hubUrl, statePath);
  if (options?.withoutFableAccount) delete env.TOKENLAYER_FABLE_ACCOUNT;
  return Bun.spawn([process.execPath, "src/fable/main.ts", ...args], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
}
