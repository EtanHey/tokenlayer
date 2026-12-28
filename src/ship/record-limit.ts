/** Importer guard only, in non-LF bytes. Unset readers keep their legacy bounds. */
export const HISTORY_DEFAULT_RECORD_BYTES = 1024 ** 2;
export const HISTORY_MAX_RECORD_BYTES = 16 * HISTORY_DEFAULT_RECORD_BYTES;
export function recordLimit(value = HISTORY_DEFAULT_RECORD_BYTES) {
  if (!Number.isSafeInteger(value) || value < 1 || value > HISTORY_MAX_RECORD_BYTES)
    throw Error('record limit must be between 1 byte and 16 MiB');
  return value;
}
/** Carries only a byte count, never record contents. CR counts toward the cap. */
export function recordGuard(max: number) {
  recordLimit(max);
  let bytes = 0;
  return (chunk: Uint8Array) => {
    for (let start = 0; start < chunk.length;) {
      // Include the possible LF immediately after the last allowed byte.
      const end = start + Math.max(0, max - bytes) + 1;
      const window = end < chunk.length ? chunk.subarray(0, end) : chunk;
      const lf = window.indexOf(10, start);
      if (lf >= 0) {
        bytes = 0;
        start = lf + 1;
        continue;
      }
      bytes += window.length - start;
      if (bytes > max) throw Error(`history record exceeds ${max / HISTORY_DEFAULT_RECORD_BYTES} MiB`);
      return;
    }
  };
}
