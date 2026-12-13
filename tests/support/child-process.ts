import { delimiter, dirname } from "node:path";

// Put the runner's Bun before vite-plus, which downloads Bun again in an empty HOME.
export function childEnv(extra: Record<string, string>) {
  const env = { ...process.env, ...extra };
  return { ...env, PATH: [dirname(process.execPath), env.PATH].filter(Boolean).join(delimiter) };
}
