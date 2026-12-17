import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPayrollDay, payrollSheetPlan, markOneJobSubs } from '../lib/payroll-layout.js';
// 12/17/26: Puma's crew (Puma + Moscar) on JC-2264 Vantage only. One job = no breakout; Subs line uses the day box.
const day='2026-12-17';
const world=(d,jobsFor)=>({crew:[{id:2,name:'Puma',kind:'sub',day_rate:400},{id:3,name:'Moscar',kind:'sub',boss_id:2,day_rate:300}],crewDays:[],
  jobs:[{id:158,tag:'JC',address:'2264 Vantage',title:'Remaining skylight'},{id:20,tag:'UC',address:'331 Sutton Pl',title:'Metal wall panels'}],
  stops:jobsFor.map(([crew_id,job_id],i)=>({id:i+1,crew_id,job_id,work_date:d,day_scope:''}))});
test('one-job sub from 12/17 on: marked box, no breakout rows written',()=>{
  const m=markOneJobSubs(buildPayrollDay(world(day,[[2,158],[3,158]]),day),day);
  assert.equal(m.allocations.length,1); assert.equal(m.allocations[0].box,true);
  const p=payrollSheetPlan(m,{sheetId:1,col:17,subRow:37,subCapacity:6,allocationRow:40});
  assert.ok(!p.verification.some(v=>v.row>=40));
  assert.ok(p.green.length>0);
});
test('days before 12/17 keep their breakout',()=>{
  const d='2026-12-10'; const m=markOneJobSubs(buildPayrollDay(world(d,[[2,158],[3,158]]),d),d);
  assert.equal(m.allocations[0].box,undefined);
  assert.ok(payrollSheetPlan(m,{sheetId:1,col:17,subRow:37,subCapacity:6,allocationRow:40}).verification.some(v=>v.row>=40));
});
test('a sub on two jobs is still broken out',()=>{
  const m=markOneJobSubs(buildPayrollDay(world(day,[[2,158],[3,20]]),day),day);
  assert.equal(m.allocations.length,2); assert.ok(m.allocations.every(a=>!a.box));
});
