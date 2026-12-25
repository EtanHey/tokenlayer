import { join } from "node:path";

/** More bytes than the limit below lets into one file. */
export const TOO_BIG = 4_000_000;

/**
 * Run `code` in a child that may put 1 or 2 MiB (the shell decides the unit) into any one file. A larger write is cut
 * there as on a full disk: write(2) returns the smaller number and no error, and only the write after it fails.
 * `code` reads its arguments from `args` and passes its result to `done`.
 */
export async function underFileLimit<T>(code: string, ...args: string[]): Promise<T> {
  const script = `const args = process.argv.slice(1), done = value => console.log(JSON.stringify(value));
    const attempt = async run => { try { await run(); } catch (error) { return error.code ?? error.message; } };
    ${code}`;
  const child = Bun.spawn(["sh", "-c", `trap '' XFSZ; ulimit -f 2048; exec "$@"`, "sh", process.execPath, "-e", script, ...args], {
    cwd: join(import.meta.dir, "../.."), stdout: "pipe", stderr: "pipe", timeout: 4_000, killSignal: "SIGKILL",
  });
  const [out, err, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (exit !== 0 || err) throw Error(`child under a file limit: exit ${exit}\n${err}`);
  return JSON.parse(out) as T;
}
