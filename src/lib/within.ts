export const READ_LIMIT_MS = 5_000;
/** The work's own result, or a TIMEOUT error after the limit. The work itself goes on: a file that never answers cannot be
 * called back, and keeps its process alive. */
export async function within<T>(work: Promise<T>, ms = READ_LIMIT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Object.assign(Error('timed out'), {code:'TIMEOUT'})), ms); });
  try { return await Promise.race([work, late]); } finally { clearTimeout(timer); }
}
export const timedOut = (error: unknown) => (error as {code?: unknown})?.code === 'TIMEOUT';
