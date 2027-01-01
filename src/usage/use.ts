// What each tool was actually used for, counted from tokenlayer.session_events. Kiro is still counted here for its
// history, but usage.json joins counts only to providers with a quota slot (src/usage/main.ts), so Kiro's are not
// published. Grok Build (key `cursor`) sessions are not shipped, so it gets none.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { parseEnv } from 'node:util';
import { codexTotalSql as totalSql } from '../lib/codex-total';

export type UseWindow = { sessions: number; requests: number; input_tokens: number | null; output_tokens: number | null; credits: number | null };
export type Use = { observed_at: string | null; source: string; last_error?: string; failed_at?: string; '24h'?: UseWindow; '7d'?: UseWindow };
const VENDORS = ['antigravity', 'kiro', 'codex'], source = 'clickhouse:session_events';
const readLimit = 'too much to read';

// Recent replay/revision dedup plus capped history for active Codex paths (both window cuts).
export const useSql = (now: number) => `WITH fromUnixTimestamp64Milli(${Math.trunc(now)})-INTERVAL 1 DAY AS d,
recent AS (SELECT if(match(path,'/[.](gemini/antigravity-cli/brain|t3/userdata/providers/antigravity)/'),
'antigravity',extract(path,'/[.](kiro|codex)/sessions/')) v,(machine,path) p,
if(message_id='',content_hash,message_id) h,
argMax((ts,input_tokens,output_tokens,credits,type IN ('PLANNER_RESPONSE','kiro:assistant') OR
(type='event_msg' AND role='token_count' AND JSONType(raw,'payload','info','last_token_usage')='Object'),${totalSql}),ingested_at) x,
x.1 t,x.6 total FROM tokenlayer.session_events
WHERE harness IN ('t3','codex','antigravity','kiro') AND ts>=d-INTERVAL 6 DAY AND ts<=d+INTERVAL 1 DAY AND v!=''
GROUP BY v,p,h),
firsts AS (SELECT (machine,path) p,${totalSql} total,min((ts,content_hash)) first
FROM tokenlayer.session_events WHERE (machine,path) IN (SELECT p FROM recent WHERE v='codex')
AND harness IN ('t3','codex') AND type='event_msg' AND role='token_count' AND ts<=d+INTERVAL 1 DAY
AND total!='{}' GROUP BY p,total)
SELECT v,uniqExactIf(p,t>=d) s1,uniqExact(p) s7,countIf(r AND t>=d) r1,countIf(r) r7,
sumIf(i,t>=d) i1,sum(i) i7,sumIf(o,t>=d) o1,sum(o) o7,sumIf(x.4,t>=d) c1,sum(x.4) c7
FROM (SELECT *,x.5 AND (v!='codex' OR (total!='{}' AND (t,h)=first)) r,
if(v='codex' AND NOT r,0,x.2) i,if(v='codex' AND NOT r,0,x.3) o
FROM recent LEFT JOIN firsts USING (p,total)) GROUP BY v
SETTINGS max_rows_to_read=20000000,max_bytes_to_read=8e9,read_overflow_mode='throw',max_memory_usage=${2 * 10 ** 9},max_execution_time=20`;

// Kiro rows carry credits, never tokens; the others carry tokens, never credits.
export function useBlocks(rows: Record<string, any>[], observed_at: string | null): Record<string, Use> {
  const win = (r: Record<string, any>, w: string, kiro: boolean): UseWindow => ({ sessions: +(r['s' + w] ?? 0), requests: +(r['r' + w] ?? 0),
    input_tokens: kiro ? null : +(r['i' + w] ?? 0), output_tokens: kiro ? null : +(r['o' + w] ?? 0), credits: kiro && r['c' + w] != null ? +r['c' + w] : null });
  return Object.fromEntries(VENDORS.map(v => {
    const r = rows.find(x => x.v === v) ?? {};
    return [v, { observed_at, source, ...(observed_at ? { '24h': win(r, '1', v === 'kiro'), '7d': win(r, '7', v === 'kiro') } : { last_error: 'store unavailable' }) }];
  }));
}

// Only these two counted providers are published. Never copy unknown fields from the prior file.
function validWindow(w?: UseWindow): w is UseWindow & { input_tokens: number; output_tokens: number } {
  return !!w && Object.keys(w).length === 5 && w.credits === null &&
    [w.sessions, w.requests, w.input_tokens, w.output_tokens].every(n => n !== null && Number.isSafeInteger(n) && n >= 0);
}

// Both windows aggregate the same rows, with an extra time filter for the day.
function consistentWindows({ '24h': day, '7d': week }: Use) {
  return validWindow(day) && validWindow(week) &&
    day.sessions <= week.sessions && day.requests <= week.requests &&
    day.input_tokens <= week.input_tokens && day.output_tokens <= week.output_tokens;
}

export async function publishedUse(path: string, now = Date.now()): Promise<Record<string, Use>> {
  try {
    const { vendors } = await Bun.file(path).json();
    const codex: Use = vendors.codex.use, antigravity: Use = vendors.antigravity.use;
    const failed = codex.observed_at === null;
    const at = codex.observed_at ?? codex.failed_at ?? '';
    const age = now - Date.parse(at);
    const limited = codex.last_error === readLimit;
    const interval = !failed ? 300_000 : limited ? 86_400_000 : 3_600_000;
    // Allow ten seconds of timer jitter.
    if (age >= 0 && age < interval - 10_000 && new Date(at).toISOString() === at &&
      [codex, antigravity].every(u => u.source === source && Object.keys(u).length === 4 &&
        (failed ? u.observed_at === null && u.failed_at === at && u.last_error === (limited ? readLimit : 'store unavailable')
          : u.observed_at === at && consistentWindows(u)))) {
      return { codex, antigravity };
    }
  } catch { /* Missing or unreadable snapshot. */ } // read-failure: Query the store again instead of trusting cached counts.
  return readUse(now);
}

const files = () => Object.assign({}, ...['ship', 'clickhouse'].map(f => {
  try { return parseEnv(readFileSync(`${homedir()}/.config/tokenlayer/${f}.env`, 'utf8')); } catch { return {}; } // read-failure: Missing store configuration yields an explicit unavailable reading.
}));
// Never throws: without the store's address (ship.env), or on any failure, each vendor says so.
export async function readUse(now = Date.now(), env: Record<string, string> = files()) {
  let reason = 'store unavailable';
  try {
    if (!env.CLICKHOUSE_URL) return useBlocks([], null);
    const res = await fetch(`${env.CLICKHOUSE_URL}/?wait_end_of_query=1&default_format=JSON`, { method: 'POST', body: useSql(now),
      headers: { 'X-ClickHouse-User': env.CLICKHOUSE_USER ?? '', 'X-ClickHouse-Key': env.CLICKHOUSE_PASSWORD ?? '' }, signal: AbortSignal.timeout(25000) });
    const code = res.headers.get('x-clickhouse-exception-code');
    if (code === '307' || code === '158') reason = readLimit;
    if (!res.ok || code !== null) throw 0;
    return useBlocks((await res.json()).data, new Date(now).toISOString());
  } catch {
    const blocks = useBlocks([], null);
    blocks.codex!.last_error = blocks.antigravity!.last_error = reason;
    blocks.codex!.failed_at = blocks.antigravity!.failed_at = new Date(now).toISOString();
    return blocks;
  }
}
