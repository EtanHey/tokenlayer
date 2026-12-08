import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
const ctx:any=createContext({Intl,Date,Math,Number,String,Object,Array,Set,Map,JSON,isFinite});
runInContext(readFileSync('src/dashboard/overview.js','utf8'),ctx);
const TL=ctx.TL,H=3600000,now=Math.floor(Date.now()/H)*H;
const iso=(t:number)=>new Date(t).toISOString();
const rng={now,T0:now-24*H,T1:now+168*H};
function account(id:string,inferred=false,per:number|null=null) {
 const pct=id==='a'?77:0, reset=now+(id==='a'?92:123)*H;
 const acct={label:'Account '+id.toUpperCase(),credential:id,route_rank:id==='a'?0:1,blocked:null,status:'active',
  weekly:{pct,state:inferred?'inferred-full':'held',inferred_from:inferred?iso(now-H):undefined,observed_at:iso(now),reset_at:iso(reset)}};
 const burn={weekly:{per_hour:per,next_reset:{pct:0,projected:false},pace_24h:{per_hour:per}}};
 return TL.accountModel(acct,burn,[],rng.T1);
}
for(const inferred of [false,true]) {
 test(`Recent pace ${inferred?'inferred-full':'idle'} reset gain already follows routed spillover after #314`,()=>{
  const models=[account('a',false,1),account('b',inferred)];
  const pool=TL.poolModel(models,now,rng.T1,{mode:'off',applied:'OFF'});
  const lab=TL.accountLab(models[1],rng,pool);
  expect(lab.st.nextReset.gain).toBe('+69%');
  expect(TL.valueAt(lab.chart.remaining.proj,now+123*H,'before')).toBe(31);
 });
 test(`Usual week ${inferred?'inferred-full':'idle'} reset gain comes from the displayed account forecast`,()=>{
  const model=account('b',inferred),base=TL.accountLab(model,rng);
  const f={points:[{t:now,v:0},{t:now+123*H,v:60}],stop:{at:now+123*H,why:'reset'},weeks:{min:2,max:3},history_days:30};
  const lab=TL.usualLab(base,f,rng);
  expect(TL.valueAt(lab.chart.remaining.proj,now+123*H,'before')).toBe(40);
  expect(lab.st.nextReset.gain).toBe('+60%');
  expect(lab.st.nextReset.sub).not.toContain('gain unknown');
  const zero={...f,points:[{t:now,v:0},{t:now+123*H,v:0}]};
  expect(TL.usualLab(base,zero,rng).st.nextReset.gain).toBe('+0%');
  expect(TL.usualLab(base,{points:null,reason:'sparse'},rng).st.nextReset.gain).toBeNull();
  expect(TL.usualLab(base,{points:null,reason:'sparse'},rng).st.nextReset.sub).toContain('gain unknown');
  const full={...f,points:[{t:now,v:0},{t:now+20*H,v:100}],stop:{at:now+20*H,why:'full'}};
  expect(TL.usualLab(base,full,rng).st.nextReset.gain).toBe('+100%');
  const short={...f,points:[{t:now,v:0},{t:now+20*H,v:10}],stop:{at:now+20*H,why:'horizon'}};
  expect(TL.usualLab(base,short,rng).st.nextReset.gain).toBeNull();
  expect(TL.usualLab(base,{points:null,reason:'sparse',rough:{...f,method:'recent-pace',lookback_hours:24,span_hours:24,readings:8,rate_per_hour:60/123}},rng).st.nextReset.gain).toBe('+60%');
 });
}
test('Recent pace unknown routed demand explicitly says reset gain unknown',()=>{
 const models=[account('a'),account('b',true)];
 const pool=TL.poolModel(models,now,rng.T1,{mode:'off',applied:'OFF'});
 const lab=TL.accountLab(models[1],rng,pool);
 expect(lab.st.nextReset.gain).toBeNull();
 expect(lab.st.nextReset.sub).toContain('gain unknown');
});

test('independent Recent pace gains use their drawn line and abstain for an inferred start or missing pace',()=>{
 for(const inferred of [false,true]) {
  const model=account('b',inferred);
  const lab=TL.accountLab(model,rng);
  expect(lab.st.nextReset.gain).toBeNull();
  expect(lab.st.nextReset.sub).toContain('gain unknown');
 }
 const known=TL.accountLab(account('b',false,1),rng);
 expect(known.st.nextReset.gain).toBe('+100%');
 expect(TL.accountLab(account('b',false,0),rng).st.nextReset.gain).toBe('+0%');
});
