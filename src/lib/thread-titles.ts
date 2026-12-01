export const THREAD_CAP = 2000;
export const TITLE_CAP = 200;
export const THREAD_ID = /^[A-Za-z0-9][A-Za-z0-9:._%~-]{0,255}$/u;
export const TITLE_CONTROLS = /[\p{Cc}\p{Bidi_Control}]/gu;

/** Strip control characters and cut to TITLE_CAP UTF-16 units (the length the M1 checks), never leaving half a surrogate pair. */
export function capTitle(title: string) {
  return title.trim().replace(TITLE_CONTROLS, "").slice(0, TITLE_CAP).replace(/[\uD800-\uDBFF]$/u, "").trim();
}
