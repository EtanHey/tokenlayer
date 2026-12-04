// Routing chart incident shape: two OFF readbacks 23 minutes apart, about 20 days with no event while the split was
// switched back on unlogged, a third OFF readback, and the chart read 38 minutes later. The gaps are the incident's
// exact gaps, placed against the test clock so the fixture carries no fixed date. Synthetic op IDs.
const SEC = 1000, MIN = 60 * SEC, HOUR = 60 * MIN, DAY = 24 * HOUR;
export const offGapNow = Math.floor(Date.now() / HOUR) * HOUR + 17 * MIN;
const lastOff = offGapNow - (38 * MIN + 16 * SEC + 744);
export const offGapEvents = [
  lastOff - (20 * DAY + 5 * HOUR + 18 * MIN + 54 * SEC + 97),
  lastOff - (20 * DAY + 4 * HOUR + 56 * MIN + 9 * SEC + 932),
  lastOff,
].map((t, i) => ({ op: `off-${i}`, stage: "off", status: "readback", at: new Date(t).toISOString() }));
