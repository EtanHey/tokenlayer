import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
const ctx: any = createContext({ Intl, Date, Math, Number, String, Object, Array, Set, Map, JSON, isFinite, Promise, Error, setTimeout, clearTimeout });
runInContext(readFileSync('src/dashboard/overview.js', 'utf8'), ctx);
const TL = ctx.TL, H = 3600000, now = Math.floor(Date.now()/H)*H;
const iso = (t: number) => new Date(t).toISOString();
function model(label: string, pct: number, per: number | null, resetHours: number) {
 const acct = {label, credential: label, status:'active', role:'all', weekly:{state: per === null ? 'held':'fresh', pct, observed_at:iso(now), reset_at:iso(now+resetHours*H)}};
 return TL.accountModel(acct, {weekly:{per_hour:per,pace_24h:{per_hour:per}}}, [], now+168*H);
}
test('routing spillover: idle B takes the pool demand after A empties', () => {
 const pool=TL.poolModel([model('account-a',77,1,92),model('account-b',0,null,123)],now,now+168*H, {mode:"off"});
 expect(TL.valueAt(pool.proj,now+30*H,'after')).toBeCloseTo(107,6);
 expect(pool.notes.join(' ')).not.toContain('held flat');
 expect(pool.notes.join(' ')).toContain('waiting behind account-a');
 expect(pool.demand).toBe(1);
});
test('fill-first keeps input order and returns to A after its refill', () => {
 const pool=TL.poolModel([model('account-a',77,1,92),model('account-b',0,0,123)],now,now+168*H, {mode:'off'});
 expect(TL.valueAt(pool.routes['account-b'].pts,now+92*H,'before')).toBeCloseTo(69,6);
 expect(TL.valueAt(pool.routes['account-a'].pts,now+92*H,'after')).toBe(0);
 expect(TL.valueAt(pool.routes['account-a'].pts,now+93*H,'after')).toBeCloseTo(1,6);
 expect(TL.valueAt(pool.routes['account-b'].pts,now+93*H,'after')).toBeCloseTo(69,6);
 const reverse=TL.poolModel([model('account-b',0,0,123),model('account-a',77,1,92)],now,now+168*H,{mode:'off'});
 expect(TL.valueAt(reverse.routes['account-b'].pts,now+30*H,'after')).toBeCloseTo(30,6);
 expect(TL.valueAt(reverse.routes['account-a'].pts,now+30*H,'after')).toBeCloseTo(77,6);
});
test('unknown combined demand has no invented zero-pace forecast', () => {
 const pool=TL.poolModel([model('account-a',77,null,92),model('account-b',0,null,123)],now,now+168*H, {mode:"off"});
 expect(pool.demand).toBeNull();
 expect(pool.proj).toEqual([]);
 expect(pool.notes.join(' ')).toContain('Pool demand unknown');
});

test('idle account Runway, Next reset, dashed line and 24h line use the same dispatched load', () => {
 const models=[model('account-a',77,1,92),model('account-b',0,null,123)];
 const pool=TL.poolModel(models,now,now+168*H,{mode:'off'});
 const lab=TL.accountLab(models[1],{now,T0:now-24*H,T1:now+168*H},pool);
 expect(TL.valueAt(lab.chart.remaining.proj,now+30*H,'after')).toBeCloseTo(93,6);
 expect(TL.valueAt(lab.chart.remaining.proj24,now+30*H,'after')).toBeCloseTo(93,6);
 expect(lab.st.poolEmpty.value).not.toBe('Pace unknown');
 expect(lab.st.nextReset.gain).toBe('+69%');
 expect(lab.st.nextReset.sub).toContain('derived from fill-first');
 const stats=TL.poolStats(models,pool,now,now+168*H,'7d');
 expect(stats.poolEmpty.value).not.toBe('Unknown');
 expect(stats.nextReset.gain).toBe('+100%');
});
test('unknown pool demand suppresses both account and pool lines and reset gains; measured zero remains valid', () => {
 const models=[model('account-a',77,null,92),model('account-b',0,null,123)];
 const pool=TL.poolModel(models,now,now+168*H,{mode:'off'});
 const lab=TL.accountLab(models[1],{now,T0:now-24*H,T1:now+168*H},pool);
 expect(lab.chart.remaining.proj).toEqual([]);
 expect(lab.chart.remaining.proj24).toBeNull();
 expect(lab.st.nextReset.gain).toBeNull();
 expect(lab.st.poolEmpty.value).toBe('Unknown');
 const zero=TL.poolModel([model('account-a',77,0,92),model('account-b',0,null,123)],now,now+30*H,{mode:'off'});
 expect(zero.demand).toBe(0);
 expect(zero.proj.at(-1).v).toBe(77);
});
test('all exhausted is empty now; refill and simultaneous resets stay vertical', () => {
 const pool=TL.poolModel([model('account-a',100,1,1),model('account-b',100,null,1)],now,now+2*H,{mode:'off'});
 expect(pool.poolEmpty).toBe(now);
 expect(pool.proj.filter((p:any)=>p.t===now+H).map((p:any)=>p.v)).toEqual([200,0]);
 expect(pool.proj.at(-1).v).toBe(1);
});
test('credential cooling moves demand to B, then recovers A; disabled A is skipped', () => {
 const models=[model('account-a',77,1,92),model('account-b',0,null,123)];
 models[0].acct.cooldown_until=iso(now+2*H);
 let pool=TL.poolModel(models,now,now+4*H,{mode:'off'});
 expect(pool.routes['account-a'].pts.at(-1).v).toBe(79);
 expect(pool.routes['account-b'].pts.at(-1).v).toBe(2);
 models[0].acct.status='disabled';
 pool=TL.poolModel(models,now,now+4*H,{mode:'off'});
 expect(pool.routes['account-a'].pts.at(-1).v).toBe(77);
 expect(pool.routes['account-b'].pts.at(-1).v).toBe(4);
});
test('non-OFF modes preserve independent projections; held readings start routing at Now', () => {
 const models=[model('account-a',77,1,92),model('account-b',0,null,123)];
 for(const mode of ['partition','auto','manual','drain']) {
  const pool=TL.poolModel(models,now,now+30*H,{mode});
  expect(pool.proj.at(-1).v).toBe(100);
  expect(pool.notes.join(' ')).toContain('each account projected on its own pace');
 }
 for(const m of models) { m.acct.weekly.observed_at=iso(now-2*H); m.lines[0].meter.observed_at=iso(now-2*H); }
 const pool=TL.poolModel(models,now,now+30*H,{mode:'off'});
 expect(pool.split).toBe(now);
 expect(pool.proj.at(-1).v).toBe(107);
});
