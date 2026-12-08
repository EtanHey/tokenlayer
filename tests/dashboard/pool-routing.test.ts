import { overviewSource } from "../../src/dashboard/overview-source";
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
const ctx: any = createContext({ Intl, Date, Math, Number, String, Object, Array, Set, Map, JSON, isFinite, Promise, Error, setTimeout, clearTimeout });
runInContext(overviewSource(readFileSync('src/dashboard/overview.js', 'utf8')), ctx);
const TL = ctx.TL, H = 3600000, now = Math.floor(Date.now()/H)*H;
const iso = (t: number) => new Date(t).toISOString();
function model(label: string, pct: number, per: number | null, resetHours: number) {
 const acct = {label, credential: label, status:'active', role:'all', weekly:{state: per === null ? 'held':'fresh', pct, observed_at:iso(now), reset_at:iso(now+resetHours*H)}};
 return TL.accountModel(acct, {weekly:{per_hour:per,pace_24h:{per_hour:per}}}, [], now+168*H);
}
test('routing spillover: idle B takes the pool demand after A empties', () => {
 const pool=TL.poolModel([model('account-a',77,1,92),model('account-b',0,null,123)],now,now+168*H, {mode:"off",applied:"OFF"});
 expect(TL.valueAt(pool.proj,now+30*H,'after')).toBeCloseTo(107,6);
 expect(pool.notes.join(' ')).not.toContain('held flat');
 expect(pool.notes.join(' ')).toContain('waiting behind account-a');
 expect(pool.demand).toBe(1);
});
test('fill-first keeps input order and returns to A after its refill', () => {
 const pool=TL.poolModel([model('account-a',77,1,92),model('account-b',0,0,123)],now,now+168*H, {mode:'off',applied:'OFF'});
 expect(TL.valueAt(pool.routes['account-b'].pts,now+92*H,'before')).toBeCloseTo(69,6);
 expect(TL.valueAt(pool.routes['account-a'].pts,now+92*H,'after')).toBe(0);
 expect(TL.valueAt(pool.routes['account-a'].pts,now+93*H,'after')).toBeCloseTo(1,6);
 expect(TL.valueAt(pool.routes['account-b'].pts,now+93*H,'after')).toBeCloseTo(69,6);
 const reverse=TL.poolModel([model('account-b',0,0,123),model('account-a',77,1,92)],now,now+168*H,{mode:'off',applied:'OFF'});
 expect(TL.valueAt(reverse.routes['account-b'].pts,now+30*H,'after')).toBeCloseTo(30,6);
 expect(TL.valueAt(reverse.routes['account-a'].pts,now+30*H,'after')).toBeCloseTo(77,6);
});
test('unknown combined demand has no invented zero-pace forecast', () => {
 const pool=TL.poolModel([model('account-a',77,null,92),model('account-b',0,null,123)],now,now+168*H, {mode:"off",applied:"OFF"});
 expect(pool.demand).toBeNull();
 expect(pool.proj).toEqual([]);
 expect(pool.notes.join(' ')).toContain('Pool demand unknown');
});

test('idle account Runway, Next reset, dashed line and 24h line use the same dispatched load', () => {
 const models=[model('account-a',77,1,92),model('account-b',0,null,123)];
 const pool=TL.poolModel(models,now,now+168*H,{mode:'off',applied:'OFF'});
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
 const pool=TL.poolModel(models,now,now+168*H,{mode:'off',applied:'OFF'});
 const lab=TL.accountLab(models[1],{now,T0:now-24*H,T1:now+168*H},pool);
 expect(lab.chart.remaining.proj).toEqual([]);
 expect(lab.chart.remaining.proj24).toBeNull();
 expect(lab.st.nextReset.gain).toBeNull();
 expect(lab.st.poolEmpty.value).toBe('Unknown');
 const zero=TL.poolModel([model('account-a',77,0,92),model('account-b',0,null,123)],now,now+30*H,{mode:'off',applied:'OFF'});
 expect(zero.demand).toBe(0);
 expect(zero.proj.at(-1).v).toBe(77);
});
test('all exhausted is empty now; refill and simultaneous resets stay vertical', () => {
 const pool=TL.poolModel([model('account-a',100,1,1),model('account-b',100,null,1)],now,now+2*H,{mode:'off',applied:'OFF'});
 expect(pool.poolEmpty).toBe(now);
 expect(pool.proj.filter((p:any)=>p.t===now+H).map((p:any)=>p.v)).toEqual([200,0]);
 expect(pool.proj.at(-1).v).toBe(1);
});
test('credential cooling moves demand to B, then recovers A; disabled A is skipped', () => {
 const models=[model('account-a',77,1,92),model('account-b',0,0,123)];
 models[0].acct.cooldown_until=iso(now+2*H);
 let pool=TL.poolModel(models,now,now+4*H,{mode:'off',applied:'OFF'});
 expect(pool.routes['account-a'].pts.at(-1).v).toBe(79);
 expect(pool.routes['account-b'].pts.at(-1).v).toBe(2);
 models[0].acct.status='disabled';
 pool=TL.poolModel(models,now,now+4*H,{mode:'off',applied:'OFF'});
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
 const pool=TL.poolModel(models,now,now+30*H,{mode:'off',applied:'OFF'});
 expect(pool.split).toBe(now);
 expect(pool.proj.at(-1).v).toBe(107);
});

test('quota error recovers at cooldown or reset while auth errors stay blocked', () => {
 const models=[model('account-a',77,1,92),model('account-b',0,0,123)];
 Object.assign(models[0].acct,{status:'error',blocked:null,cooldown_until:iso(now+2*H)});
 let pool=TL.poolModel(models,now,now+4*H,{mode:'off',applied:'OFF'});
 expect(pool.routes['account-a'].pts.at(-1).v).toBe(79);
 expect(pool.routes['account-b'].pts.at(-1).v).toBe(2);
 models[0]=model('account-a',100,1,2);
 Object.assign(models[0].acct,{status:'error',blocked:null});
 pool=TL.poolModel(models,now,now+4*H,{mode:'off',applied:'OFF'});
 expect(pool.routes['account-a'].pts.at(-1).v).toBe(2);
 Object.assign(models[0].acct,{blocked:'auth'});
 pool=TL.poolModel(models,now,now+4*H,{mode:'off',applied:'OFF'});
 expect(pool.routes['account-a'].pts.at(-1).v).toBe(0);
});
test('pool empty ignores quota stranded on disabled and auth-failed accounts', () => {
 for(const blocked of ['disabled','auth']) {
  const models=[model('account-a',0,null,92),model('account-b',98,1,123)];
  Object.assign(models[0].acct,{status:blocked==='disabled'?'disabled':'error',blocked});
  const pool=TL.poolModel(models,now,now+4*H,{mode:'off',applied:'OFF'});
  expect(pool.poolEmpty).toBe(now+2*H);
 }
});
test('only confirmed OFF dispatches; unsettled state discloses its applied state', () => {
 const models=[model('account-a',77,1,92),model('account-b',0,null,123)];
 for(const applied of ['UNKNOWN','ON',undefined]) {
  const pool=TL.poolModel(models,now,now+30*H,{mode:'off',applied});
  expect(pool.fillFirst).toBe(false);
  expect(pool.proj.at(-1).v).toBe(100);
  if(applied!=='ON') expect(pool.notes.join(' ')).toContain('Routing state unconfirmed');
 }
});
test('server rank dispatches regardless of management order, notes skip blocked and measured pace stays local', () => {
 const models=[model('account-a',77,1,92),model('account-b',0,null,123),model('disabled',0,null,123),model('auth-failed',0,null,123)];
 models.forEach((m:any,i:number)=>m.acct.route_rank=i);
 Object.assign(models[2].acct,{status:'disabled',blocked:'disabled'});
 Object.assign(models[3].acct,{status:'error',blocked:'auth'});
 const pool=TL.poolModel([models[1],models[0],models[2],models[3]],now,now+30*H,{mode:'off',applied:'OFF'});
 expect(pool.routes['account-b'].pts.at(-1).v).toBe(7);
 expect(pool.notes.join(' ')).toContain('account-b waiting behind account-a');
 expect(pool.notes.join(' ')).not.toContain('disabled waiting');
 expect(pool.notes.join(' ')).not.toContain('auth-failed waiting');
 expect(pool.notes.join(' ')).not.toContain('assumed');
 const lab=TL.accountLab(models[1],{now,T0:now-24*H,T1:now+30*H},pool);
 expect(lab.st.burn.value).toBe('Unknown');
 expect(lab.st.burn.sub).toContain('Pool demand: 1%/h');
});

test('waiting labels omit blocked accounts and the account pace is not replaced by pool demand', () => {
 const models=[model('account-a',77,1,92),model('account-b',0,null,123),model('disabled',0,null,123)];
 models[2].acct.status='disabled';
 const pool=TL.poolModel(models,now,now+30*H,{mode:'off',applied:'OFF'});
 expect(pool.notes.join(' ')).not.toContain('disabled waiting');
 const lab=TL.accountLab(models[1],{now,T0:now-24*H,T1:now+30*H},pool);
 expect(lab.st.burn.value).toBe('Unknown');
 expect(lab.st.burn.sub).toContain('Pool demand: 1%/h');
});

// R1: temporary cooling changes the selector, never the capacity remaining.
test('two-minute cooling is not pool or first exhaustion', () => {
 const models=[model('account-a',10,1,160),model('account-b',0,0,160)];
 models[0].acct.cooldown_until=iso(now+2*60000);
 models[1].acct.status='disabled';
 const pool=TL.poolModel(models,now,now+100*H,{mode:'off',applied:'OFF'});
 expect(pool.poolEmpty).toBe(now+90*H+2*60000);
 const stats=TL.poolStats(models,pool,now,now+100*H,'7d');
 expect(stats.poolEmpty.value).not.toBe('Now');
 expect(stats.firstEmpty.value).not.toBe('Now');
});
test('unknown serving pace plus measured idle zero leaves recent and 24h demand unknown', () => {
 const models=[model('account-a',10,null,160),model('account-b',0,0,160)];
 const pool=TL.poolModel(models,now,now+100*H,{mode:'off',applied:'OFF'});
 expect(pool.demand).toBeNull();
 expect(pool.proj).toEqual([]);
 expect(pool.proj24).toBeNull();
 const stats=TL.poolStats(models,pool,now,now+100*H,'7d');
 expect(stats.poolEmpty.value).toBe('Unknown');
 expect(stats.firstEmpty.value).toBe('Unknown');
});
test('no serving-capable account is empty Now with the account reasons, even with unknown demand', () => {
 for(const per of [1,null]) {
  const models=[model('account-a',0,per,92),model('account-b',0,null,123)];
  Object.assign(models[0].acct,{status:'disabled',blocked:'disabled'});
  Object.assign(models[1].acct,{status:'error',blocked:'auth'});
  const pool=TL.poolModel(models,now,now+168*H,{mode:'off',applied:'OFF'});
  const stats=TL.poolStats(models,pool,now,now+168*H,'7d');
  expect(stats.poolEmpty.value).toBe('Now');
  expect(stats.poolEmpty.sub).toContain('no account can serve');
  expect(stats.poolEmpty.sub).toContain('account-a disabled');
  expect(stats.poolEmpty.sub).toContain('account-b signed out');
 }
});

 test('temporary all-account cooling retains capacity, reports recovery, and empties only after recovery', () => {
  const models=[model('account-a',98,1,92),model('account-b',0,0,123)];
  Object.assign(models[0].acct,{blocked:null,cooldown_until:iso(now+H/30)});
  Object.assign(models[1].acct,{blocked:'disabled'});
  const pool=TL.poolModel(models,now,now+4*H,{mode:'off',applied:'OFF'});
  expect(pool.unavailable).toBeNull();
  expect(pool.poolEmpty).toBeCloseTo(now+H/30+2*H,3);
  expect(pool.notes.join(' ')).toContain('account-a cooling until');
  const stats=TL.poolStats(models,pool,now,now+4*H,'7d');
  expect(stats.poolEmpty.value).not.toBe('Now');
  expect(stats.poolEmpty.sub).toContain('account-a cooling until');
 });
