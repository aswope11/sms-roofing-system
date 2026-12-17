// PAYROLL → QUICKBOOKS (11/10/26). The ONE door Daily Payroll uses to put a green day on a ticket's QuickBooks placeholder.
// Separate from work.mts on purpose: the app itself still never writes to QuickBooks (11/5 law) — only the Payroll Robot,
// signed in as the owner's Google account, reaches this. It can only read QuickBooks and create/update an invoice;
// it never sends, never records a payment, never deletes. POST {dry_run:true} does every check and writes nothing.
import {getDatabase} from "@netlify/database";
import {getStore} from "@netlify/blobs";
import type {Config} from "@netlify/functions";
import * as M from "../../lib/money.js";
import * as W from "../../lib/whoswho.js";
import {verifyGoogleCaller,payrollBridgePlan,postPayrollPlaceholder,removePayrollDay,PAYROLL_SOURCE_ID,hasPayrollDay,belongsElsewhere,borrowedRows} from "../../lib/payroll-bridge.js";
const json=(data:unknown,status=200)=>new Response(JSON.stringify(data),{status,headers:{"content-type":"application/json","cache-control":"no-store"}});
const refuse=(error:string,status=400)=>json({error},status);
function norm(v: any): any {
  if (v instanceof Date) {
    if (v.getHours() === 0 && v.getMinutes() === 0 && v.getSeconds() === 0 && v.getMilliseconds() === 0)
      return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, "0")}-${String(v.getDate()).padStart(2, "0")}`;
    return v.toISOString();
  }
  if (Array.isArray(v)) return v.map(norm);
  if (v && typeof v === "object") { const o: any = {}; for (const k in v) o[k] = norm(v[k]); return o; }
  return v;
}

const QB_API = "https://quickbooks.api.intuit.com/v3/company";
async function qbToken() {
  const store = getStore({ name: "qbo", consistency: "strong" });
  const t: any = await store.get("tokens", { type: "json" });
  if (!t) throw new Error("QuickBooks isn't connected — open /api/qbo/connect once.");
  if (Date.now() < Number(t.expires_at) - 120000) return t;
  const basic = Buffer.from(`${Netlify.env.get("QBO_CLIENT_ID")}:${Netlify.env.get("QBO_CLIENT_SECRET")}`).toString("base64");
  const res = await fetch("https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json", authorization: `Basic ${basic}` },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: t.refresh_token }),
  });
  const tok: any = await res.json();
  if (!res.ok) throw new Error("QuickBooks connection expired — open /api/qbo/connect once to reconnect.");
  const next = { ...t, access_token: tok.access_token, refresh_token: tok.refresh_token || t.refresh_token, obtained_at: Date.now(), expires_at: Date.now() + (tok.expires_in || 3600) * 1000 };
  await store.setJSON("tokens", next);
  return next;
}

async function qb(method: string,path: string,payload?: any,_opts?: any) {
 // 12/10/26 his order "Fix the robot": it may also MAKE a new customer (never change one) for a building's first green day.
 const newCustomer=method==="POST"&&path==="customer"&&payload&&!payload.Id&&payload.ParentRef?.value&&payload.Job===true;
 if(method!=="GET" && !(method==="POST" && /^invoice\?requestid=[a-f0-9]{40}$/.test(path)) && !newCustomer)throw new Error("Payroll endpoint cannot perform this QuickBooks operation");
 const t=await qbToken();const sep=path.includes("?")?"&":"?";
 const res=await fetch(`${QB_API}/${t.realm_id}/${path}${sep}minorversion=75`,{method,headers:{authorization:`Bearer ${t.access_token}`,accept:"application/json",...(payload?{"content-type":"application/json"}:{})},body:payload?JSON.stringify(payload):undefined});
 const data:any=await res.json();if(!res.ok)throw new Error("QuickBooks refused payroll: "+(data?.Fault?.Error?.[0]?.Detail||res.status));return data;
}
const qbQuery=(q:string)=>qb("GET",`query?query=${encodeURIComponent(q)}`).then((d:any)=>d.QueryResponse||{});
const qEsc=(s:string)=>String(s||"").replace(/\\/g,"\\\\").replace(/'/g,"\\'");

async function qbNextNumber() {
  const rows = (await qbQuery("SELECT DocNumber FROM Invoice ORDERBY MetaData.CreateTime DESC MAXRESULTS 100")).Invoice || [];
  const nums = rows.map((r: any) => Number(r.DocNumber)).filter((n: number) => Number.isFinite(n) && n > 0);
  return String((nums.length ? Math.max(...nums) : 0) + 1);
}

const NO_PAY_CUSTOMERS = /wortham|standridge|four corners/i;
const noPay = (job: any) => (NO_PAY_CUSTOMERS.test([job?.customer_name, job?.bill_name, job?.c_bill_name].map(s => String(s || "")).join(" ")) || !!job?.c_no_pay)
  ? { AllowOnlinePayment: false, AllowOnlineCreditCardPayment: false, AllowOnlineACHPayment: false, AllowIPNPayment: false } : {};
// BILL TO / SHIP TO (10/8/26): the building's own bill name wins (Four Corners' owner LLCs), else the company's billing card.
// Ship To ALWAYS goes on — tenant on line 1, job address under it — even when no Bill To is on file.
function billTo(job: any) {
  const own = String(job.bill_name || "").trim();
  const name = own || String(job.c_bill_name || "").trim();
  const addr = own ? String(job.bill_addr || "") : String(job.c_bill_addr || "");
  const lines = (arr: string[]) => Object.fromEntries(arr.filter(Boolean).slice(0, 5).map((l, i) => [`Line${i + 1}`, l]));
  const shipAddr = String(job.ship_addr || "").trim() || [job.address, job.city].filter(Boolean).join(", ");
  const shipLines = [String(job.tenant || "").trim(), ...shipAddr.split(/\n/).map(s => s.trim())];
  const out: any = { ShipAddr: lines(shipLines) };
  if (name) out.BillAddr = lines([name, ...addr.split(/\n/).map(s => s.trim())]);
  return out;
}

const mapTicket = (job: any) => ({ property_id: job.property_id, address: job.address, city: job.city, tenant: job.tenant });
async function mapDecisionFor(sql: any, job: any) {
  return W.mapDecision(norm(await sql`SELECT * FROM whoswho`), mapTicket(job));
}
// 11/26/26: no Who's Who confirm needed when the QuickBooks customer already exists (see W.payrollCustomer).
async function payrollDecision(sql: any, job: any) {
  const d = await mapDecisionFor(sql, job);
  let cache: any[] | null = null;
  const p = await W.payrollCustomer({
    decision: d, address: job?.address, city: job?.city, tenant: job?.tenant,
    isActive: async (id: string) => { try { const c = (await qb("GET", `customer/${encodeURIComponent(id)}`)).Customer; return !!c && c.Active !== false; } catch { return false; } },
    customers: async () => {
      if (cache) return cache;
      const all: any[] = [];
      for (let start = 1; ; start += 1000) { const page = (await qbQuery(`SELECT * FROM Customer WHERE Active = true STARTPOSITION ${start} MAXRESULTS 1000`)).Customer || []; all.push(...page); if (page.length < 1000) break; }
      return (cache = all);
    },
  });
  return p.ok ? { ok: true, row: { ...(p.row || {}), qb_customer_id: p.id }, how: p.how } : { ok: false, why: p.why };
}
// NEW BUILDING ON ITS FIRST GREEN DAY (12/10/26, his order "Fix the robot"; 9090 1st Street, Four Corners, had no customer).
// Only when payrollCustomer found NO customer at the building. Company › "Address, City" › "Address - Tenant", read back from QuickBooks.
const NEW_BUILDING_FROM="2026-12-09";
async function placeNewBuilding(job: any, dryRun: boolean) {
  const all: any[] = [];
  for (let start = 1; ; start += 1000) { const page = (await qbQuery(`SELECT * FROM Customer WHERE Active = true STARTPOSITION ${start} MAXRESULTS 1000`)).Customer || []; all.push(...page); if (page.length < 1000) break; }
  const p = W.newBuildingPlan(all, { company: job?.customer_name, address: job?.address, city: job?.city, tenant: job?.tenant });
  if (!p.ok) return { ok: false, why: p.why };
  if (dryRun) return { ok: true, dryRun: true, would: [p.building ? "" : p.buildingName, p.tenantName].filter(Boolean), parent: p.parent.DisplayName };
  const make = async (name: string, parentId: string) => {
    const made = (await qb("POST", "customer", { DisplayName: name, ParentRef: { value: String(parentId) }, Job: true, BillWithParent: false })).Customer;
    const back = (await qb("GET", `customer/${made.Id}`)).Customer;                                     // read it back
    if (!back || String(back.ParentRef?.value || "") !== String(parentId) || back.Active === false) throw new Error(`"${name}" did not read back under its parent in QuickBooks; check it there`);
    return back;
  };
  const made: string[] = [];
  let target = p.building;
  if (!target) { target = await make(p.buildingName, p.parent.Id); made.push(String(target.FullyQualifiedName || target.DisplayName)); }
  if (p.tenantName) { target = await make(p.tenantName, target.Id); made.push(String(target.FullyQualifiedName || target.DisplayName)); }
  return { ok: true, id: String(target.Id), made };
}
// Bill To comes from the map row (it is what he confirmed) — billTo() reads the job's own bill_name first.
const withMapBill = (job: any, row: any) => row && String(row.bill_name || "").trim() ? { ...job, bill_name: row.bill_name, bill_addr: row.bill_addr } : job;

const dayMap = (p: any): Record<string, number> => {
  let d: any = p?.days;
  if (typeof d === "string") { try { d = JSON.parse(d); } catch { d = null; } }
  const out: Record<string, number> = {};
  if (d && typeof d === "object") for (const k of Object.keys(d)) out[String(k).slice(0, 10)] = Number(d[k]) || 0;
  if (!Object.keys(out).length && p?.work_date) out[String(p.work_date).slice(0, 10)] = Number(p.amount) || 0;
  return out;
};

export default async function handler(req:Request) {
 if(req.method!=="POST")return refuse("POST required",405);
 const allowed=Netlify.env.get("PAYROLL_BRIDGE_GOOGLE_EMAIL")||"";
 try{await verifyGoogleCaller({authorization:req.headers.get("authorization"),allowedEmail:allowed});}
 catch(e:any){return refuse(String(e?.message||e),allowed?401:503);}
 let b:any;try{b=await req.json();}catch{return refuse("Invalid JSON");}
 const jid=Number(b?.job_id),date=String(b?.work_date||""),dryRun=b?.dry_run===true;
 if(!Number.isSafeInteger(jid)||jid<=0||!/^\d{4}-\d{2}-\d{2}$/.test(date))return refuse("Invalid payroll ticket or date");
 const db=getDatabase(),sql=db.sql;
 const lock=await db.pool.connect();
 try {
  await lock.query("BEGIN");
  // One posting per ticket at a time — two runs of the robot can never both add the same day.
  await lock.query("SELECT pg_advisory_xact_lock(hashtext($1))",["sms-payroll-qbo:"+jid]);
  const job=norm(await sql`SELECT j.*,p.address,p.city,COALESCE(NULLIF(j.tenant_name,''),p.tenant) AS tenant,p.customer_id,p.bill_name,p.bill_addr,p.ship_addr,c.name AS customer_name,c.bill_name AS c_bill_name,c.bill_addr AS c_bill_addr,c.no_pay AS c_no_pay FROM jobs j JOIN properties p ON p.id=j.property_id JOIN customers c ON c.id=p.customer_id WHERE j.id=${jid}`)[0];
  const greens=norm(await sql`SELECT work_date FROM green_days WHERE green AND work_date=${date}::date`);
  const stops=norm(await sql`SELECT * FROM stops WHERE work_date=${date}::date ORDER BY seq NULLS LAST,id`);
  const crewDays=norm(await sql`SELECT * FROM crew_days WHERE work_date=${date}::date`);
  const crew=norm(await sql`SELECT * FROM crew`);
  const shares=M.stopShares({stops,crew,crewDays});
  // A ticket taken off a posted day (11/12/26): its day comes off the placeholder. Only when the app has NO work for it that day.
  if(b?.remove===true){
   if(b.source_spreadsheet!==PAYROLL_SOURCE_ID)throw new Error("Verified Daily Payroll source required");
   if(!job||!M.canPlaceholder(job.tag))throw new Error("Ticket is not a placeholder ticket");
   if(shares.some((s:any)=>Number(s.job_id)===jid))throw new Error("This ticket still has work that day; nothing taken off");
   const d0=await payrollDecision(sql,job);
   if(!d0.ok)throw new Error(d0.why||"No QuickBooks customer for this ticket; no write made");
   const seats0=norm(await sql`SELECT * FROM invoices WHERE job_id=${jid} AND kind='placeholder' AND amount>0 AND zeroed_by IS NULL ORDER BY id`);
   if(seats0.length!==1||!seats0[0].qb_id)throw new Error("Ticket needs exactly one open QuickBooks placeholder to take a day off");
   const s0=seats0[0];
   const out=await removePayrollDay({workDate:date,jobId:jid},{
    customer:async()=>({id:String(d0.row.qb_customer_id)}),
    existing:async()=>({qbId:s0.qb_id,dayAmount:dayMap(s0)[date]??null}),
    readInvoice:async(qid:string)=>(await qb("GET",`invoice/${encodeURIComponent(qid)}`)).Invoice,
    writeInvoice:async(payload:any,requestId:string)=>(await qb("POST","invoice?requestid="+requestId,payload)).Invoice,
    removed:async({invoice}:any)=>{const days=dayMap(s0);delete days[date];
     await sql`UPDATE invoices SET amount=${Number(invoice.TotalAmt)},days=${JSON.stringify(days)}::jsonb,qb_error='' WHERE id=${s0.id}`;}
   },{dryRun});
   await lock.query("COMMIT");
   return json({...out,job_id:jid,work_date:date});
  }
  const plan=payrollBridgePlan({request:b,job,approved:greens.length===1,shares,billLabor:M.billLabor,menAtHours:M.menAtHours,canPlaceholder:M.canPlaceholder});
  let decision:any=await payrollDecision(sql,job);
  let madeCustomers:string[]=[];
  // Dec 10 (his rule: don't touch anything from the past): a new building is only made for work from 12/9/26 on.
  if(!decision.ok&&date>=NEW_BUILDING_FROM&&/No active QuickBooks customer at this building/.test(String(decision.why||""))){
   const nb=await placeNewBuilding(job,dryRun);
   if(!nb.ok)throw new Error(nb.why||"No QuickBooks customer for this ticket; no write made");
   if(nb.dryRun){await lock.query("COMMIT");return json({verified:false,dryRun:true,action:"would-create-customer",would_create:nb.would,under:nb.parent,job_id:jid,work_date:date});}
   decision={ok:true,row:{qb_customer_id:nb.id},how:"made-on-first-green-day"};madeCustomers=nb.made||[];
  }
  if(!decision.ok)throw new Error(decision.why||"No QuickBooks customer for this ticket; no write made");
  const customerId=String(decision.row.qb_customer_id);
  const customer=(await qb("GET",`customer/${customerId}`)).Customer;
  if(!customer||customer.Active===false)throw new Error("Confirmed QuickBooks customer is inactive or missing");
  // 12/17/26: QuickBooks invoices the app has on OTHER tickets are never this ticket's, and a row of this ticket that
  // points at another ticket's invoice is dropped (it is how CO-2600 Regent was told its day was "already there").
  const allRows=norm(await sql`SELECT id,job_id,qb_id FROM invoices WHERE qb_id IS NOT NULL AND qb_id<>''`);
  const foreign=new Set<string>(allRows.filter((r:any)=>Number(r.job_id)!==jid).map((r:any)=>String(r.qb_id)));
  const borrowed=borrowedRows(allRows).filter((r:any)=>Number(r.job_id)===jid);
  if(borrowed.length&&!dryRun)await sql`DELETE FROM invoices WHERE id=ANY(${borrowed.map((r:any)=>Number(r.id))}::int[]) AND job_id=${jid}`;
  const mineOnly=(inv:any)=>!belongsElsewhere(inv,{marker:plan.marker,memo:plan.memo},foreign);
  const covered=norm(await sql`SELECT number FROM invoices WHERE job_id=${jid} AND kind='real' AND covers_through>=${date}::date`);
  if(covered.length){
// 11/24/26: the ticket was finished after this day was already posted. If QuickBooks already has the day on ONE invoice
// for this customer at the same charge, nothing is written — it is reported as posted so Daily Payroll can green it.
// Anything else (missing, twice, different amount) still stops for a reconcile.
const [yy,mm,dd]=date.split("-");const dayTag=`Date: ${Number(mm)}/${Number(dd)}/${yy.slice(2)}`;
const isDay=(l:any)=>l.DetailType==="SalesItemLineDetail"&&new RegExp("(^|\\n)"+dayTag.replace(/\//g,"\\/")+"(\\s|$|\\n)").test(String(l.Description||""));
const all:any[]=[];
for(let start=1;;start+=1000){const page=(await qbQuery(`SELECT * FROM Invoice WHERE CustomerRef = '${qEsc(customerId)}' STARTPOSITION ${start} MAXRESULTS 1000`)).Invoice||[];all.push(...page);if(page.length<1000)break;}
const hit=all.filter((inv:any)=>hasPayrollDay(inv,plan.marker)&&mineOnly(inv));
const dayCents=hit.length===1?(hit[0].Line||[]).filter(isDay).reduce((n:number,l:any)=>n+Math.round(Number(l.Amount||0)*100),0):-1;
if(hit.length===1&&dayCents===Math.round(plan.charge*100)){
await lock.query("COMMIT");
return json({verified:true,qbId:String(hit[0].Id),number:hit[0].DocNumber,total:Number(hit[0].TotalAmt),charge:plan.charge,cost:plan.cost,reused:true,action:"already-posted",job_id:jid,work_date:date,customer:customer.FullyQualifiedName||customer.DisplayName});
}
// 11/26/26 his answer: a day a sent invoice already covers goes on a placeholder (new one if the ticket has none open),
// dated 2 weeks after the day, memo TAG-date. The sent invoice is never touched.
}
  const skip=new Set(borrowed.map((r:any)=>Number(r.id)));
  const seats=norm(await sql`SELECT * FROM invoices WHERE job_id=${jid} AND kind='placeholder' AND amount>0 AND zeroed_by IS NULL ORDER BY id`).filter((r:any)=>!skip.has(Number(r.id)));
  if(seats.length>1)throw new Error("Ticket has more than one open placeholder; fold them first — no duplicate added");
  const seat=seats[0]||null;
  if(seat&&!seat.qb_id)throw new Error("Open placeholder is not in QuickBooks yet; no second placeholder made");
  const receipt=await postPayrollPlaceholder(plan,{
   customer:async()=>({id:customerId}),
   existing:async()=>seat?{qbId:seat.qb_id,dayAmount:dayMap(seat)[date]??null}:null,
   readInvoice:async(qid:string)=>(await qb("GET",`invoice/${encodeURIComponent(qid)}`)).Invoice,
   // Every invoice this customer has, any date: an interrupted posting may sit on an older one.
   findInvoiceByMarker:async(cid:string,marker:string)=>{
    const all:any[]=[];
    for(let start=1;;start+=1000){
     const page=(await qbQuery(`SELECT * FROM Invoice WHERE CustomerRef = '${qEsc(cid)}' STARTPOSITION ${start} MAXRESULTS 1000`)).Invoice||[];
     all.push(...page);if(page.length<1000)break;
    }
    const hit=all.filter((inv:any)=>hasPayrollDay(inv,marker)&&mineOnly(inv));
    if(hit.length>1)throw new Error("This payroll day is on more than one QuickBooks invoice; reconcile first");
    return hit[0]||null;
   },
   writeInvoice:async(payload:any,requestId:string)=>{
    const full=payload.Id?{...payload,...noPay(job),...noPay(withMapBill(job,decision.row))}:{...payload,DocNumber:await qbNextNumber(),...billTo(withMapBill(job,decision.row)),...noPay(job),...noPay(withMapBill(job,decision.row))};
    return (await qb("POST","invoice?requestid="+requestId,full)).Invoice;
   },
   record:async({invoice,created}:any)=>{
    if(created||!seat){
     await sql`INSERT INTO invoices(job_id,kind,name,number,amount,inv_date,work_date,days,qb_id,memo) VALUES(${jid},'placeholder','',${invoice.DocNumber},${Number(invoice.TotalAmt)},${invoice.TxnDate}::date,${date}::date,${JSON.stringify({[date]:plan.charge})}::jsonb,${String(invoice.Id)},${plan.memo})`;
    } else {
     const days={...dayMap(seat),[date]:plan.charge};
     await sql`UPDATE invoices SET amount=${Number(invoice.TotalAmt)},days=${JSON.stringify(days)}::jsonb,qb_error='' WHERE id=${seat.id}`;
    }
   }
  },{dryRun});
  await lock.query("COMMIT");
  return json({...receipt,job_id:jid,work_date:date,customer:customer.FullyQualifiedName||customer.DisplayName,...(madeCustomers.length?{made_customers:madeCustomers}:{})});
 } catch(e:any){await lock.query("ROLLBACK").catch(()=>{});return refuse(String(e?.message||e),409);}
 finally{lock.release();}
}
export const config:Config={path:"/payroll-bridge/qbo"};
