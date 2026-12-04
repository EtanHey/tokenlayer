// Routing chart incident fixture. These are controller readback timestamps, with synthetic op IDs.
export const offGapNow = Date.parse("2026-12-04T01:17:00Z");
export const offGapEvents = [
  "2026-11-13T19:19:49.159Z",
  "2026-11-13T19:42:33.324Z",
  "2026-12-04T00:38:43.256Z",
].map((at, i) => ({ op: `off-${i}`, stage: "off", status: "readback", at }));
