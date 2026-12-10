// Step 2 API: schedule, payroll, ledger, AR, invoicing, supply invoices, payments.
// SAVE IS NEVER BLOCKED. ANYWHERE IN THIS APP. EVER. (his words, locked 9/20/26)
// He is a one-man shop and gets information as it comes in, not all at once. Whatever he has filled
// in, the app saves. What is missing rides back on the saved row as `missing` and the screen writes
// it down. The only things still turned away are requests with no record behind them at all (no id,
// an empty list, a thing that isn't on the book) and his own laws — a bid is not work, a JC never
// goes to QuickBooks, a man's day splits to 100%, two houses cannot share one name.
// Every guard here comes from lib/money.js, the same rules the tests check.
import { getDatabase } from "@netlify/database";
import { getStore } from "@netlify/blobs";
import { gate } from "../../lib/gate.mts";
import type { Config } from "@netlify/functions";
import * as M from "../../lib/money.js";
import { buildPayrollDay, payrollSheetPlan, PAYROLL_LAYOUT_VERSION } from "../../lib/payroll-layout.js";
import * as Q from "../../lib/qb-pdf.js";
import * as W from "../../lib/whoswho.js";
import * as CC from "../../lib/complete-copy.js";
import { createHash } from "node:crypto";
import { repushReason } from "../../lib/mail-label.js";
import { jobSiteAddress } from "../../lib/mail-address.js";
import * as TALK from "../../lib/bidtalk.js";
import { addressKey, findProperty, chunkCount, CHUNK_BYTES } from "../../lib/rules.js";
import zlib from "node:zlib";

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const refuse = (why: string[] | string, status = 400) =>
  json({ error: Array.isArray(why) ? "Can't do that yet — missing: " + why.join("; ") : why }, status);

// Dates come back as plain YYYY-MM-DD strings everywhere.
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
// 11/4/26: QuickBooks placeholders come from Daily Payroll now, not from greening a day in the app.
const APP_GREEN_SENDS_QB = false;

// 11/25/26 (his rule): nothing runs on a timer. Greening a day (or taking the green off) in the app is what starts
// Daily Payroll: this asks the Payroll Robot to run its whole sync once (sheet, Subs tab, QuickBooks push).
// The robot answers right away and runs about a minute later. The URL and key live in Netlify settings, never in code.
async function pingPayrollRobot(workDate: string, green: boolean): Promise<string> {
  const url = Netlify.env.get("PAYROLL_ROBOT_URL"), key = Netlify.env.get("PAYROLL_ROBOT_KEY");
  if (!url || !key) return "not set up";
  const ctrl = new AbortController();
  const stop = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ key, work_date: workDate, green }), redirect: "follow", signal: ctrl.signal });
    const text = (await res.text()).trim().slice(0, 40);
    return res.ok ? text || "sent" : `robot answered ${res.status}`;
  } catch (e: any) {
    return ctrl.signal.aborted ? "sent (no answer yet)" : `robot not reached: ${String(e?.message || e).slice(0, 80)}`;
  } finally { clearTimeout(stop); }
}
const today = () => new Date(Date.now() - 5 * 3600 * 1000).toISOString().slice(0, 10); // Central time

const JOB_COLS = (sql: any) => sql`
  SELECT j.*, p.address, p.city, COALESCE(NULLIF(j.tenant_name, ''), p.tenant) AS tenant, p.gc, p.customer_id, p.bill_name, p.bill_addr, p.ship_addr, c.name AS customer_name, c.bill_name AS c_bill_name, c.bill_addr AS c_bill_addr, c.no_pay AS c_no_pay, c.qb_parent AS c_qb_parent, pj.title AS parent_title, pj.tag AS parent_tag
  FROM jobs j JOIN properties p ON p.id = j.property_id JOIN customers c ON c.id = p.customer_id LEFT JOIN jobs pj ON pj.id = j.parent_job_id`;

// ================= QUICKBOOKS =================
// Tokens live in Blobs store "qbo" (saved by /api/qbo/callback). The access key lasts 1 hour; swap it with the refresh key when it's close.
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
// QUICKBOOKS PDF (read only). One CRM invoice → its QuickBooks PDF, named "Invoice <number>.pdf".
// GET only. QuickBooks is not created, updated, sent, voided, or deleted, and this invoice row is not written.
async function invoiceQbPdf(sql: any, invoiceId: number) {
  const [inv] = norm(await sql`SELECT id, kind, number, qb_id FROM invoices WHERE id = ${invoiceId}`);
  const refused = Q.qbPdfRefusal(inv);
  if (refused) return json({ error: refused.error }, refused.status);
  let t: any;
  try { t = await qbToken(); }
  catch (e: any) { return json({ error: String(e?.message || e) }, 401); }
  return Q.serveQbInvoicePdf({ invoice: inv, token: t, fetchImpl: fetch });
}
// QUICKBOOKS IS READ-ONLY FOR THIS APP (11/5/26, his law, "said it 57 times"): the ONLY thing the app may write to
// QuickBooks is a scope of work onto an invoice (qbSetScope). Everything else reaches QuickBooks from the Daily Payroll
// sheet, never from here. No dates, no placeholders, no invoices, no customers, no payments, no "checker" fixes.
// Any other write is refused right here, at the one door every QuickBooks call goes through.
// 12/8/26 his order: Complete on a ticket is the one other door — copy the placeholder into a new invoice, then zero the
// placeholder (lib/complete-copy.js). Only those two exact shapes of write get through with the complete flag.
async function qb(method: string, path: string, payload?: any, opts: { scope?: boolean; complete?: boolean } = {}) {
  if (String(method).toUpperCase() !== "GET" && !opts.scope && !(opts.complete && CC.completeWriteAllowed(method, path, payload))) {
    throw new Error("Blocked: the app only writes scope of work and the Complete copy to QuickBooks. Everything else goes through Daily Payroll.");
  }
  const t = await qbToken();
  const sep = path.includes("?") ? "&" : "?";
  const res = await fetch(`${QB_API}/${t.realm_id}/${path}${sep}minorversion=75`, {
    method, headers: { authorization: `Bearer ${t.access_token}`, accept: "application/json", ...(payload ? { "content-type": "application/json" } : {}) },
    body: payload ? JSON.stringify(payload) : undefined,
  });
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error("QuickBooks said: " + (data?.Fault?.Error?.[0]?.Detail || data?.Fault?.Error?.[0]?.Message || res.status));
  return data;
}
const qbQuery = (q: string) => qb("GET", `query?query=${encodeURIComponent(q)}`).then((d: any) => d.QueryResponse || {});
const qEsc = (s: string) => String(s || "").replace(/\\/g, "\\\\").replace(/'/g, "\\'");
// QuickBooks customer = Company › Building › Tenant (10/9/26, the structure of the app). Placed ONLY by Who's Who below
// (built once 10/22/26 — the old lib/qb-layers.js placer was retired; nothing called it).
// An old customer this building + tenant was already invoiced under always wins; anything new is made in its layer.
// ================= WHO'S WHO (10/11/26, his order: "The app must never guess again.") =================
// Every ticket/invoice is matched to ONE row of the locked customer map (lib/whoswho.js) before anything goes to QuickBooks.
// Confirmed match → that row's QuickBooks customer and Bill To, no exceptions. No confirmed match → STOP: the ticket goes on
// the Who's Who popup for him and nothing is written. The app never creates a QuickBooks customer on its own.
// (The old guess — past placeholder, name lookup, placeCustomer — is gone from every write path.)
const mapTicket = (job: any) => ({ property_id: job.property_id, address: job.address, city: job.city, tenant: job.tenant });
async function mapDecisionFor(sql: any, job: any) {
  return W.mapDecision(norm(await sql`SELECT * FROM whoswho`), mapTicket(job));
}
// Bill To comes from the map row (it is what he confirmed) — billTo() reads the job's own bill_name first.
const withMapBill = (job: any, row: any) => row && String(row.bill_name || "").trim() ? { ...job, bill_name: row.bill_name, bill_addr: row.bill_addr } : job;
async function qbCustomerFor(job: any, sql: any) {
  const d = await mapDecisionFor(sql, job);
  // A locked row pointing at a customer that was made inactive in QuickBooks doesn't count — the job gets placed fresh below.
  if (d.ok) { let live = true; try { live = (await qb("GET", `customer/${d.row.qb_customer_id}`)).Customer?.Active !== false; } catch { live = true; }
    if (live) return { Id: String(d.row.qb_customer_id), DisplayName: d.row.qb_path, row: d.row }; }
  // THE PLACEHOLDER IS THE ANSWER (10/15/26, his order: "these jobs have placeholders... do your job"). No confirmed Who's Who row,
  // but this ticket already has a placeholder in QuickBooks → that placeholder's customer is the answer, newest placeholder first.
  // Only stop and ask when the ticket has NO placeholder in QuickBooks.
  const phs = norm(await sql`SELECT * FROM invoices WHERE job_id = ${job.id} AND kind = 'placeholder' AND COALESCE(qb_id, '') <> '' ORDER BY created_at DESC`);
  for (const p of phs) {
    let ref = "";
    try { ref = String((await qb("GET", `invoice/${p.qb_id}`)).Invoice?.CustomerRef?.value || ""); } catch (e) { if (qbGone(e)) continue; throw e; }
    if (!ref) continue;
    const c = (await qb("GET", `customer/${ref}`)).Customer;
    if (!c?.Active) continue;
    await sql`DELETE FROM whoswho_ask WHERE job_id = ${job.id}`;
    return { Id: String(c.Id), DisplayName: String(c.FullyQualifiedName || c.DisplayName).split(":").map((x: string) => x.trim()).join(" › "), row: null };
  }
  // GREEN DAY PLACEMENT (10/17/26, his rule): nothing is in QuickBooks until labor is on the job and the day is greened.
  // This only runs on that push — the app places it itself: Company › "Address, City" › Tenant (only if there is one). Old customers win.
  const placed = await placeOnGreenDay(sql, job).catch(() => null);
  if (placed) return placed;
  await sql`INSERT INTO whoswho_ask (job_id, why) VALUES (${job.id}, ${d.why}) ON CONFLICT (job_id) DO UPDATE SET why = EXCLUDED.why, asked_at = NOW()`;
  throw new Error(`WHO'S WHO — STOPPED: ${M.ticketName(job)} (ticket #${job.id}): ${d.why}. Nothing went to QuickBooks. Answer the Who's Who popup and it goes.`);
}
async function placeOnGreenDay(sql: any, job: any) {
  const all = await qbAllCustomers();
  const parent = W.companyQbParent(all, job.customer_name);
  if (!parent) return null;                                         // no company customer in QuickBooks → he's asked (rare)
  let bld = W.findBuildingCustomer(all, parent.Id, job.address, job.city);
  if (!bld) { const name = W.newBuildingName(job.address, job.city);
    bld = ((await qbQuery(`SELECT * FROM Customer WHERE DisplayName = '${qEsc(name)}' AND Active = true`)).Customer || [])[0]
      || (await qb("POST", "customer", { DisplayName: name, ParentRef: { value: parent.Id }, Job: true, BillWithParent: false })).Customer; }
  let target = bld;
  if (String(job.tenant || "").trim()) {
    const have = W.findTenantCustomers(all, job.address, job.city, job.tenant);
    if (have.length > 1) return null;                                // two old customers for one tenant → he picks
    target = have[0] || (await qb("POST", "customer", { DisplayName: W.newTenantName(job.address, job.tenant), ParentRef: { value: bld.Id }, Job: true, BillWithParent: false })).Customer;
  }
  await whoswhoAnswer(sql, job, String(target.Id), "", "app (green day)");
  const c = (await qb("GET", `customer/${target.Id}`)).Customer;        // read it back from QuickBooks
  return { Id: String(c.Id), DisplayName: String(c.FullyQualifiedName || c.DisplayName).split(":").map((x: string) => x.trim()).join(" › "), row: null };
}
// THE INVOICE FOLLOWS THE PLACEHOLDER (10/15/26, Playa Bowls: placeholder #4839 was on the right customer, the map pointed at a
// new one, and the real invoice #4899 landed there). If this ticket already has a placeholder in QuickBooks, its customer wins and
// the Who's Who row is corrected to it. Different company at the top → STOP, nothing is written (two tickets for a while, never none).
async function qbRootOf(id: string) {
  let cur = (await qb("GET", `customer/${id}`)).Customer;
  for (let i = 0; i < 6 && cur?.ParentRef?.value; i++) cur = (await qb("GET", `customer/${cur.ParentRef.value}`)).Customer;
  return cur;
}
async function followPlaceholder(sql: any, job: any, cust: any) {
  const phs = norm(await sql`SELECT * FROM invoices WHERE job_id = ${job.id} AND kind = 'placeholder' AND COALESCE(qb_id, '') <> ''
    ORDER BY (zeroed_by IS NULL AND amount > 0) DESC, created_at DESC`);
  for (const p of phs) {
    let ref = "";
    try { ref = String((await qb("GET", `invoice/${p.qb_id}`)).Invoice?.CustomerRef?.value || ""); } catch (e) { if (qbGone(e)) continue; throw e; }
    if (!ref) continue;
    if (ref === String(cust.Id)) return cust;
    const c = (await qb("GET", `customer/${ref}`)).Customer;
    if (!c?.Active) return cust;                                                       // an inactive leftover never wins
    const [a, b] = [await qbRootOf(ref), await qbRootOf(String(cust.Id))];
    const path = String(c.FullyQualifiedName || c.DisplayName).split(":").map((x: string) => x.trim()).join(" › ");
    if (String(a?.Id) !== String(b?.Id)) throw new Error(`${M.ticketName(job)}: its placeholder #${p.number} is on "${path}" but Who's Who says "${cust.DisplayName}" — different companies. Nothing went to QuickBooks. Fix one and it goes.`);
    if (cust.row?.id) {
      await sql`UPDATE whoswho SET qb_customer_id = ${String(c.Id)}, qb_path = ${path}, updated_at = NOW() WHERE id = ${cust.row.id}`;
      await sql`INSERT INTO whoswho_log (row_id, what) VALUES (${cust.row.id}, ${`app: ticket #${job.id} placeholder #${p.number} is on ${path} — row moved there from ${cust.DisplayName}`})`;
    }
    return { Id: String(c.Id), DisplayName: path, row: cust.row ? { ...cust.row, qb_customer_id: String(c.Id), qb_path: path } : cust.row };
  }
  return cust;
}
// THE DUPLICATE IS NOTHING (10/15/26, his order): "whenever the invoice comes in and it's a new number, the old one gets deleted
// like it never existed... The duplicate is just supposed to go into the goddamn job file." FINAL STEP ONLY — the normal process
// (placeholder → work complete → the app writes the invoice → placeholder to $0) is untouched.
// When a bill with money is marked sent, any invoice the app wrote on that same ticket under a DIFFERENT number (unsent, or $0)
// is the duplicate: its QuickBooks PDF goes in the job file (Documents), it is set to $0 in QuickBooks so QuickBooks AR never
// counts it, its placeholders now point at the invoice that was sent, and its row is removed from the app.
async function dropDuplicates(sql: any, sent: any) {
  if (!(Number(sent.amount) > 0)) return [];
  const num = String(sent.number || "").trim();
  const dups = norm(await sql`SELECT * FROM invoices WHERE job_id = ${sent.job_id} AND id <> ${sent.id} AND kind = 'real' AND COALESCE(qb_id, '') <> ''
    AND paid_at IS NULL AND (sent_at IS NULL OR amount <= 0) AND COALESCE(number, '') <> ${num}`);
  const gone: string[] = [];
  for (const d of dups) {
    const t = await qbToken();
    const res = await fetch(`${QB_API}/${t.realm_id}/invoice/${d.qb_id}/pdf?minorversion=75`, { headers: { authorization: `Bearer ${t.access_token}`, accept: "application/pdf" } });
    if (!res.ok) continue;                                                        // no PDF saved → it is NOT removed
    const bytes = Buffer.from(await res.arrayBuffer());
    const name = `Duplicate - Invoice ${d.number || d.qb_id}.pdf`;
    const chunks = chunkCount(bytes.length);
    const key = `job-${d.job_id}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const store = getStore({ name: "job-files", consistency: "strong" });
    for (let n = 0; n < chunks; n++) await store.set(`${key}/${n}`, bytes.subarray(n * CHUNK_BYTES, (n + 1) * CHUNK_BYTES));
    await sql`INSERT INTO files (job_id, drawer, name, content_type, size_bytes, chunks, blob_key, complete)
      VALUES (${d.job_id}, 'Documents', ${name}, 'application/pdf', ${bytes.length}, ${chunks}, ${key}, TRUE)`;
    const cur = (await qb("GET", `invoice/${d.qb_id}`)).Invoice;
    if (Number(cur?.TotalAmt) > 0) {
      const ls = (cur.Line || []).filter((l: any) => l.DetailType === "SalesItemLineDetail")
        .map((l: any) => ({ ...l, Amount: 0, SalesItemLineDetail: { ...l.SalesItemLineDetail, UnitPrice: 0 } }));
      await qb("POST", "invoice", { Id: d.qb_id, SyncToken: cur.SyncToken, sparse: true, Line: ls });
    }
    await sql`UPDATE invoices SET zeroed_by = ${sent.id} WHERE zeroed_by = ${d.id}`;
    await sql`DELETE FROM invoices WHERE id = ${d.id}`;
    gone.push(String(d.number || d.qb_id));
  }
  return gone;
}
// Every active QuickBooks customer (read-only).
async function qbAllCustomers() {
  const out: any[] = [];
  for (let start = 1; start < 10000; start += 1000) {
    const page = (await qbQuery(`SELECT * FROM Customer WHERE Active = true STARTPOSITION ${start} MAXRESULTS 1000`)).Customer || [];
    out.push(...page);
    if (page.length < 1000) break;
  }
  return out;
}
// QuickBooks invoices by Id, read in batches (read-only).
async function qbInvoicesById(ids: string[]) {
  const out: any[] = [];
  const uniq = [...new Set(ids.filter(Boolean).map(String))];
  for (let i = 0; i < uniq.length; i += 100) {
    const list = uniq.slice(i, i + 100).map(x => `'${qEsc(x)}'`).join(",");
    out.push(...((await qbQuery(`SELECT * FROM Invoice WHERE Id IN (${list}) MAXRESULTS 1000`)).Invoice || []));
  }
  return out;
}
// OUTSTANDING = an open ticket, or an unsent / unpaid invoice (placeholder or real) still carrying money. Bids never count.
const OUTSTANDING_JOBS = (sql: any) => sql`${JOB_COLS(sql)} WHERE j.tag <> 'BID' AND (j.done_at IS NULL OR EXISTS (
  SELECT 1 FROM invoices i WHERE i.job_id = j.id AND i.amount > 0 AND i.paid_at IS NULL AND i.zeroed_by IS NULL))`;
// What the map needs to know about one location (building + tenant), from everything already in the app.
function locFrom(job: any, invCust: string[], mail: string[]) {
  return { property_id: job.property_id, customer_id: job.customer_id, company: job.customer_name, qb_parent: job.c_qb_parent,
    address: job.address, city: job.city, tenant: String(job.tenant || "").trim(), suite: "",
    p_bill_name: job.bill_name, p_bill_addr: job.bill_addr, c_bill_name: job.c_bill_name, c_bill_addr: job.c_bill_addr,
    gc: job.gc, mail_from: mail, invoice_customer_ids: invCust };
}
// PRE-FILL (his order: "pre-fill the map yourself from everything already in the app … mark those rows CONFIRMED").
// Only customers with something outstanding. A confirmed row is never touched here — only he changes it.
async function whoswhoPrefill(sql: any) {
  const custs = await qbAllCustomers();
  const idx = W.qbIndex(custs);
  const open = norm(await OUTSTANDING_JOBS(sql));
  const locs = new Map<string, any>();
  for (const j of open) {
    const k = `${j.property_id}|${W.tenantKey(j.tenant)}`;
    if (!locs.has(k)) locs.set(k, j);
  }
  const pids = [...new Set(open.map((j: any) => Number(j.property_id)))];
  // Every invoice ever written at these buildings (open or closed) — where his past invoices actually sit in QuickBooks.
  const invs = pids.length ? norm(await sql`SELECT i.qb_id, i.created_at, j.id AS job_id, j.property_id, COALESCE(NULLIF(j.tenant_name, ''), p.tenant, '') AS tenant
    FROM invoices i JOIN jobs j ON j.id = i.job_id JOIN properties p ON p.id = j.property_id
    WHERE j.property_id = ANY(${pids}::int[]) AND COALESCE(i.qb_id, '') <> ''`) : [];
  const qbInv = new Map((await qbInvoicesById(invs.map((i: any) => i.qb_id))).map((x: any) => [String(x.Id), String(x.CustomerRef?.value || "")]));
  const jobIds = pids.length ? norm(await sql`SELECT id, property_id, COALESCE(NULLIF(tenant_name, ''), '') AS tenant FROM jobs WHERE property_id = ANY(${pids}::int[])`) : [];
  const mail = jobIds.length ? norm(await sql`SELECT job_id, from_addr FROM mail_items WHERE job_id = ANY(${jobIds.map((x: any) => x.id)}::int[]) AND COALESCE(from_addr, '') <> '' ORDER BY sent_at DESC NULLS LAST`) : [];
  const out: any[] = [];
  for (const [k, j] of locs) {
    const tk = W.tenantKey(j.tenant);
    const myInv = invs.filter((i: any) => Number(i.property_id) === Number(j.property_id) && W.tenantKey(i.tenant) === tk).map((i: any) => qbInv.get(String(i.qb_id)) || "").filter(Boolean);
    const myJobs = new Set(open.filter((o: any) => `${o.property_id}|${W.tenantKey(o.tenant)}` === k).map((o: any) => Number(o.id)));
    const myMail = mail.filter((x: any) => myJobs.has(Number(x.job_id))).map((x: any) => x.from_addr);
    const r = W.prefillRow(locFrom(j, myInv, myMail), idx);
    const w = r.row;
    const [saved] = norm(await sql`INSERT INTO whoswho (customer_id, property_id, tenant, tenant_key, building, city, suite, bill_name, bill_addr, called_in,
        qb_customer_id, qb_path, building_qb_id, building_qb_path, status, conflicts, sources, notes, confirmed_by, confirmed_at, updated_at)
      VALUES (${w.customer_id}, ${w.property_id}, ${w.tenant}, ${w.tenant_key}, ${w.building}, ${w.city}, ${w.suite}, ${w.bill_name}, ${w.bill_addr}, ${w.called_in},
        ${w.qb_customer_id}, ${w.qb_path}, ${w.building_qb_id}, ${w.building_qb_path}, ${w.status}, ${JSON.stringify(r.conflicts)}::jsonb, ${JSON.stringify(r.sources)}::jsonb, ${JSON.stringify(r.notes)}::jsonb,
        ${w.status === "confirmed" ? "pre-filled from the app" : ""}, ${w.status === "confirmed" ? new Date().toISOString() : null}, NOW())
      ON CONFLICT (property_id, tenant_key) DO UPDATE SET customer_id = EXCLUDED.customer_id, tenant = EXCLUDED.tenant, building = EXCLUDED.building, city = EXCLUDED.city,
        suite = EXCLUDED.suite, bill_name = EXCLUDED.bill_name, bill_addr = EXCLUDED.bill_addr, called_in = EXCLUDED.called_in, qb_customer_id = EXCLUDED.qb_customer_id,
        qb_path = EXCLUDED.qb_path, building_qb_id = EXCLUDED.building_qb_id, building_qb_path = EXCLUDED.building_qb_path, status = EXCLUDED.status,
        conflicts = EXCLUDED.conflicts, sources = EXCLUDED.sources, notes = EXCLUDED.notes, confirmed_by = EXCLUDED.confirmed_by, confirmed_at = EXCLUDED.confirmed_at, updated_at = NOW()
      WHERE whoswho.status <> 'confirmed'
      RETURNING *`);
    if (saved) out.push(saved);
  }
  // Per company: its QuickBooks tree (for picking a customer) and the flags (duplicates, loose tenants, buildings with no parent).
  const companies: any = {};
  const byCo = new Map<number, any[]>();
  for (const j of locs.values()) { const a = byCo.get(Number(j.customer_id)) || []; a.push(j); byCo.set(Number(j.customer_id), a); }
  for (const [cid, js] of byCo) {
    const j0 = js[0];
    const rule = W.KNOWN.billing.find((b: any) => b.company.test(String(j0.customer_name || "")));
    const rootName = rule?.qbParent || String(j0.c_qb_parent || "").trim() || j0.customer_name;
    const root = idx.byName(rootName);
    const keys = js.map((x: any) => W.canonicalBuilding(x.address, x.city));
    const tree = custs.filter((c: any) => (root && String(idx.root(c)?.Id) === String(root.Id)) || keys.includes(W.canonicalBuilding(W.parseQbName(c.DisplayName).building)))
      .map((c: any) => ({ id: String(c.Id), path: idx.path(c) })).sort((a: any, b: any) => a.path.localeCompare(b.path)).slice(0, 600);
    companies[cid] = { root: root ? idx.path(root) : "", tree, flags: W.qbFlags(custs, keys) };
  }
  await sql`INSERT INTO whoswho_meta (k, v, at) VALUES ('companies', ${JSON.stringify(companies)}::jsonb, NOW()) ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v, at = NOW()`;
  await sql`INSERT INTO whoswho_meta (k, v, at) VALUES ('built', ${JSON.stringify({ at: new Date().toISOString(), locations: locs.size })}::jsonb, NOW()) ON CONFLICT (k) DO NOTHING`;
  return { locations: locs.size, updated: out.length };
}
// The map row for one ticket's location, as HE answered it (popup / screen). Who pays + called in come from the app; the
// QuickBooks spot is his tap. "New tenant under building X" makes that one tenant customer, on his say-so — never on the app's own.
async function whoswhoAnswer(sql: any, job: any, qbCustomerId: string, newUnder: string, by: string) {
  let cust: any;
  if (newUnder) {
    if (!String(job.tenant || "").trim()) throw new Error("This ticket has no tenant — pick the building itself instead.");
    const name = W.newTenantName(job.address, job.tenant);
    const parent = (await qb("GET", `customer/${newUnder}`)).Customer;
    // NEVER A SECOND CUSTOMER FOR THE SAME TENANT (10/15/26, Playa Bowls): search QuickBooks by building + tenant first,
    // any spelling, anywhere. One found → his old customer wins, it's used. More than one → stop, he picks.
    const existing = W.findTenantCustomers(await qbAllCustomers(), job.address, job.city, job.tenant);
    if (existing.length > 1) throw new Error(`${existing.length} QuickBooks customers are already this tenant: ${existing.map((c: any) => `"${c.DisplayName}"`).join(", ")} — pick one, nothing was made.`);
    if (existing.length === 1) cust = (await qb("GET", `customer/${existing[0].Id}`)).Customer;
    else {
      const have = ((await qbQuery(`SELECT * FROM Customer WHERE DisplayName = '${qEsc(name)}'`)).Customer || [])[0];
      cust = have || (await qb("POST", "customer", { DisplayName: name, ParentRef: { value: parent.Id }, Job: true, BillWithParent: false })).Customer;
      cust = (await qb("GET", `customer/${cust.Id}`)).Customer;                    // read it back from QuickBooks
      if (String(cust?.ParentRef?.value || "") !== String(parent.Id)) throw new Error(`"${name}" is in QuickBooks but not under ${parent.DisplayName} — check it there.`);
    }
  } else cust = (await qb("GET", `customer/${qbCustomerId}`)).Customer;
  if (!cust) throw new Error("That QuickBooks customer wasn't found.");
  const path = String(cust.FullyQualifiedName || cust.DisplayName).split(":").map((x: string) => x.trim()).join(" › ");
  const base = W.prefillRow(locFrom(job, [], []), W.qbIndex([])).row;
  const tk = W.tenantKey(job.tenant);
  const [old] = norm(await sql`SELECT * FROM whoswho WHERE property_id = ${job.property_id} AND tenant_key = ${tk}`);
  const bill_name = old?.bill_name || base.bill_name, bill_addr = old?.bill_addr || base.bill_addr, called_in = old?.called_in || base.called_in;
  const [row] = norm(await sql`INSERT INTO whoswho (customer_id, property_id, tenant, tenant_key, building, city, suite, bill_name, bill_addr, called_in, qb_customer_id, qb_path,
      building_qb_id, building_qb_path, status, conflicts, confirmed_by, confirmed_at, updated_at)
    VALUES (${job.customer_id}, ${job.property_id}, ${String(job.tenant || "").trim()}, ${tk}, ${base.building}, ${base.city}, ${base.suite}, ${bill_name}, ${bill_addr}, ${called_in},
      ${String(cust.Id)}, ${path}, ${newUnder || old?.building_qb_id || ""}, ${old?.building_qb_path || ""}, 'confirmed', '[]'::jsonb, ${by}, NOW(), NOW())
    ON CONFLICT (property_id, tenant_key) DO UPDATE SET qb_customer_id = EXCLUDED.qb_customer_id, qb_path = EXCLUDED.qb_path, bill_name = EXCLUDED.bill_name, bill_addr = EXCLUDED.bill_addr,
      called_in = EXCLUDED.called_in, status = 'confirmed', conflicts = '[]'::jsonb, confirmed_by = EXCLUDED.confirmed_by, confirmed_at = NOW(), updated_at = NOW()
    RETURNING *`);
  await sql`INSERT INTO whoswho_log (row_id, what) VALUES (${row.id}, ${`${by}: ticket #${job.id} → ${path}`})`;
  await sql`DELETE FROM whoswho_ask WHERE job_id = ${job.id}`;
  return row;
}
// ================= QUICKBOOKS SPOT FIX (10/12/26, his order: "fix every one of these", approved "push the quickbooks fix button") =================
// Runs ONLY when he taps the button on Who's Who. Open invoices on tenants with no building above them go into Company › Building › Tenant:
// 1) move the old tenant customer itself under its building (its history goes with it — his old customer wins);
// 2) if QuickBooks refuses, use the tenant already under the building, else make "Address - Tenant" there, and move ONLY the open invoices.
// Never deletes anything. Every step is logged on Who's Who and each moved invoice is read back from QuickBooks.
type Fix = { company: string; building: string; invoices: string[]; name: string; alt?: string[]; reparent: boolean };
const QB_SPOT_FIXES: Fix[] = [
  { company: "Four Corners Property Company", building: "1743", invoices: ["4363", "4439"], name: "1480 N. Custer Rd - Burrito Bar", reparent: true },
  { company: "Four Corners Property Company", building: "1743", invoices: ["4863"], name: "1480 N. Custer Rd - Reformed Pilates", reparent: true },
  { company: "Four Corners Property Company", building: "1744", invoices: ["4848"], name: "8155 Custer Rd - 4Korners Jiu Jitsu", reparent: true },
  // Elegant Dentistry's old customer sits under Med-Tech with Med-Tech's history — it stays; only the open invoice moves (his answer: Four Corners).
  { company: "Four Corners Property Company", building: "1750", invoices: ["4882"], name: "3032 FM 720 W - The Elegant Dentistry", reparent: false },
  { company: "Standridge Companies", building: "313", invoices: ["4851"], name: "6101 Windhaven Parkway - Bellezza Spa", alt: ["1732"], reparent: true },
  { company: "Standridge Companies", building: "1742", invoices: ["4859", "4889"], name: "670 W Princeton Dr - Scrambler Cafe Princeton", reparent: true },
  { company: "Standridge Companies", building: "1259", invoices: ["4854"], name: "6751 Abrams Rd - Lake Highlands Cafe", alt: ["1735"], reparent: true },
  { company: "Wortham Bros., Inc.", building: "1753", invoices: ["4852", "4877", "4890", "4892"], name: "216 W. Mulberry St. - MKOA Studio", reparent: true },
];
const fixQuery = async (q: string) => (await qbQuery(q)) || {};
const fixCust = async (id: string) => (await qb("GET", `customer/${id}`)).Customer;
const fixRoot = async (c: any) => { let cur = c; for (let i = 0; i < 6 && cur?.ParentRef?.value; i++) cur = await fixCust(cur.ParentRef.value); return cur; };
async function runFix(f: Fix, log: (s: string) => Promise<void>) {
  let b = await fixCust(f.building);
  const company = ((await fixQuery(`SELECT * FROM Customer WHERE DisplayName = '${qEsc(f.company)}'`)).Customer || [])[0];
  if (!company) return log(`skipped ${f.name}: no company "${f.company}" in QuickBooks`);
  const bRoot = await fixRoot(b);
  if (!b.ParentRef?.value) {
    b = (await qb("POST", "customer", { Id: b.Id, SyncToken: b.SyncToken, sparse: true, DisplayName: b.DisplayName, ParentRef: { value: company.Id }, Job: true })).Customer;
    await log(`building "${b.DisplayName}" put under ${f.company}`);
  } else if (String(bRoot?.Id) !== String(company.Id)) return log(`skipped ${f.name}: building "${b.DisplayName}" sits under ${bRoot?.DisplayName}, not ${f.company}`);

  // The open invoices and the customer they sit on now.
  const invs = (await fixQuery(`SELECT * FROM Invoice WHERE DocNumber IN (${f.invoices.map(n => `'${qEsc(n)}'`).join(",")})`)).Invoice || [];
  const fromIds = [...new Set(invs.map((i: any) => String(i.CustomerRef?.value || "")))].filter(Boolean);
  let target: any = null;
  // 1) move the old tenant customer itself under the building (only when every invoice sits on that one customer)
  if (f.reparent && fromIds.length === 1) {
    const t = await fixCust(fromIds[0]);
    if (String(t.ParentRef?.value || "") === String(b.Id)) target = t;
    else {
      try {
        target = (await qb("POST", "customer", { Id: t.Id, SyncToken: t.SyncToken, sparse: true, DisplayName: t.DisplayName, ParentRef: { value: b.Id }, Job: true })).Customer;
        await log(`"${t.DisplayName}" moved under "${b.DisplayName}" (its history went with it)`);
      } catch (e: any) { await log(`"${t.DisplayName}" could not be moved under "${b.DisplayName}" — ${String(e?.message || e)}; making a tenant under the building instead`); }
    }
  }
  // 2) else the tenant already under the building (alt / same name), or a new one
  if (!target) {
    for (const id of f.alt || []) { try { const a = await fixCust(id); if (a?.Active && String(a.ParentRef?.value || "") === String(b.Id)) { target = a; break; } } catch { /* next */ } }
    if (!target) for (const id of f.alt || []) {
      try {
        const a = await fixCust(id);
        if (a?.Active && !a.ParentRef?.value) { target = (await qb("POST", "customer", { Id: a.Id, SyncToken: a.SyncToken, sparse: true, DisplayName: a.DisplayName, ParentRef: { value: b.Id }, Job: true })).Customer; await log(`"${a.DisplayName}" moved under "${b.DisplayName}"`); break; }
      } catch (e: any) { await log(`"${id}" could not be moved under "${b.DisplayName}" — ${String(e?.message || e)}`); }
    }
    if (!target) {
      const have = ((await fixQuery(`SELECT * FROM Customer WHERE DisplayName = '${qEsc(f.name)}'`)).Customer || [])[0];
      if (have && String(have.ParentRef?.value || "") === String(b.Id)) target = have;
      else if (have) return log(`skipped ${f.name}: a customer with that name already sits somewhere else`);
      else { target = (await qb("POST", "customer", { DisplayName: f.name, ParentRef: { value: b.Id }, Job: true, BillWithParent: false })).Customer; await log(`made "${f.name}" under "${b.DisplayName}"`); }
    }
  }
  for (const inv of invs) {
    if (String(inv.CustomerRef?.value) === String(target.Id)) { await log(`#${inv.DocNumber} now on "${target.FullyQualifiedName || target.DisplayName}"`); continue; }
    try {
      await qb("POST", "invoice", { Id: inv.Id, SyncToken: inv.SyncToken, sparse: true, CustomerRef: { value: target.Id } });
      const back = (await qb("GET", `invoice/${inv.Id}`)).Invoice;
      await log(`#${inv.DocNumber} moved → ${String(back.CustomerRef?.value) === String(target.Id) ? "on" : "NOT on"} "${target.FullyQualifiedName || target.DisplayName}"`);
    } catch (e: any) { await log(`#${inv.DocNumber} could not be moved — ${String(e?.message || e)}`); }
  }
  const missing = f.invoices.filter(n => !invs.some((i: any) => String(i.DocNumber) === n));
  if (missing.length) await log(`not found in QuickBooks: #${missing.join(", #")}`);
}

async function qbNextNumber() {
  const rows = (await qbQuery("SELECT DocNumber FROM Invoice ORDERBY MetaData.CreateTime DESC MAXRESULTS 100")).Invoice || [];
  const nums = rows.map((r: any) => Number(r.DocNumber)).filter((n: number) => Number.isFinite(n) && n > 0);
  return String((nums.length ? Math.max(...nums) : 0) + 1);
}
// Write one real invoice from the app into QuickBooks, then read it back from QuickBooks in a separate request.
// Four Corners rule (9/23): the invoice says the owning LLC + its address top left, and the tenant + tenant address on the right.
// Only when the property has a Bill-to name filled in; otherwise the invoice goes out the way it always has.
// NO "VIEW AND PAY" (10/8/26, his order, every ticket): Wortham, Standridge and Four Corners pay by check/ACH on their own —
// their invoices never carry QuickBooks' online-pay button (cards, bank transfer, PayPal all off).
const NO_PAY_CUSTOMERS = /wortham|standridge|four corners/i;
const noPay = (job: any) => (NO_PAY_CUSTOMERS.test(String(job?.customer_name || "")) || !!job?.c_no_pay)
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
// WHERE THE SCOPE GOES (10/4/26, his rule): Standridge and Four Corners ALWAYS get the scope in the Note to customer
// (bottom left): "Date: <day worked>", then Scope of work, then Roof Assessment. Everybody else: his switch on the ticket.
// In the note, line 1 is left for the crew/hours ("2 men @ 4 hours") — the scope never touches it.
const scopeInNote = (job: any) => /standridge|four\s*corners/i.test(String(job.customer_name || "")) || !!job.scope_note;
const scopeNote = (scope: string, date?: string) => (date ? `Date: ${mdyy(date)}\n\n` : "") + String(scope || "");
// QuickBooks caps the customer note at 1,000 characters (10/8/26: Lake Highlands Cafe's scope + assessment ran 1,064 and never landed).
// Too long for the note → the scope goes on the invoice line instead, the note keeps just the date. Never both places.
const noteFits = (job: any, scope: string, date?: string) => scopeInNote(job) && scopeNote(scope, date).length <= 1000;
// ================= THE INVOICE CHECKER (10/8/26) =================
// His rules, checked by the app instead of remembered by Claude. Reads the invoice back from QuickBooks, fixes what it can
// on the spot, and returns what it fixed + what still needs him. Runs after every push, before Mark sent, and nightly.
//   1. invoice date = due date                       (fixed: due date set to the invoice date)
//   2. no "View and pay" for no-pay companies         (fixed: card/bank/PayPal off)
//   3. Bill To = the company + mailing address        (fixed from the building / billing card; flagged if none on file)
//   4. Ship To = tenant, then job address             (fixed)
//   5. the same scope never in both the line and the bottom-left note (flagged)
//   6. the QuickBooks customer is this building       (flagged — never moved by the checker)
async function checkInvoiceQB(qbId: string, job: any, kind = "real", mapRow: any = null) {
  const fixed: string[] = [], problems: string[] = [];
  const cur = (await qb("GET", `invoice/${qbId}`)).Invoice;
  if (!cur) return { fixed, problems: ["not found in QuickBooks"] };
  const patch: any = {};
  if (cur.DueDate !== cur.TxnDate) { patch.DueDate = cur.TxnDate; fixed.push(`due date ${cur.DueDate} → ${cur.TxnDate} (same as invoice date)`); }
  if (Object.keys(noPay(job)).length) {
    const np = noPay(job);
    if (cur.AllowOnlineCreditCardPayment || cur.AllowOnlineACHPayment || cur.AllowOnlinePayment) { Object.assign(patch, np); fixed.push("View and pay turned off"); }
  }
  if (kind === "real") {
    const want = billTo(job);
    const l1 = (a: any) => String(a?.Line1 || "").trim().toLowerCase();
    if (want.BillAddr) {
      if (l1(cur.BillAddr) !== l1(want.BillAddr)) {
        patch.BillAddr = want.BillAddr; fixed.push(`Bill To → ${want.BillAddr.Line1}`);
      }
    } else problems.push(`no Bill To on file for ${job.customer_name || "this customer"} — fill the billing card on the customer page`);
    if (l1(cur.ShipAddr) !== l1(want.ShipAddr)) {
      patch.ShipAddr = want.ShipAddr; fixed.push(`Ship To → ${want.ShipAddr.Line1}`);
    }
    const memo = String(cur.CustomerMemo?.value || "");
    const memoLines = new Set(memo.split("\n").map((x: string) => x.replace(/^[\s•\-*]+/, "").trim().toLowerCase()).filter((x: string) => x.length > 12));
    const dup = (cur.Line || []).some((ln: any) => String(ln.Description || "").split("\n").some((x: string) => memoLines.has(x.replace(/^[\s•\-*]+/, "").trim().toLowerCase())));
    if (dup) problems.push("the same scope is in the line AND the bottom-left note — take it out of one");
    // 7. RULE 12 — CARD FEE (10/22/26): card on = the customer pays the fee. Added/corrected only while nothing is paid on it.
    const cardOn = !Object.keys(noPay(job)).length && (cur.AllowOnlineCreditCardPayment || cur.AllowOnlinePayment);
    const unpaid = Number(cur.Balance) === Number(cur.TotalAmt);
    const feeLine = (cur.Line || []).find(M.isCardFeeLine);
    const { fee } = M.cardFeeFor(cur.Line || []);
    if (cardOn && fee > 0 && (!feeLine || M.round2(Number(feeLine.Amount)) !== fee)) {
      if (!unpaid) problems.push(`card fee is missing or wrong, but money is already in on it — QuickBooks left as is`);
      else {
        const keep = (cur.Line || []).filter((ln: any) => ln.DetailType !== "SubTotalLineDetail" && !M.isCardFeeLine(ln));
        patch.Line = [...keep, { DetailType: "SalesItemLineDetail", Amount: fee, Description: M.CARD_FEE_DESC,
          SalesItemLineDetail: { ItemRef: { value: "1" }, Qty: 1, UnitPrice: fee } }];
        fixed.push(`card fee line ${feeLine ? "corrected" : "added"}: $${fee.toFixed(2)} (${M.CARD_FEE_PCT}%) — the customer pays it`);
      }
    }
    // A no-pay company never carries the fee line.
    if (!cardOn && feeLine && unpaid) {
      patch.Line = (cur.Line || []).filter((ln: any) => ln.DetailType !== "SubTotalLineDetail" && !M.isCardFeeLine(ln));
      fixed.push("card fee line taken off (no card on this one)");
    }
  }
  // 6. WHO'S WHO (10/11/26): the QuickBooks customer must be the map row's. Never moved by the checker.
  let moved: any = null;
  if (mapRow && mapRow.status === "confirmed" && String(mapRow.qb_customer_id || "")) {
    if (String(cur.CustomerRef?.value || "") !== String(mapRow.qb_customer_id)) moved = { id: String(cur.CustomerRef?.value || ""), name: String(cur.CustomerRef?.name || "") };
  } else {
    const addrKey = String(job.address || "").trim().toLowerCase().split(/[\s,.#]+/).slice(0, 2).join(" ");
    const custName = String(cur.CustomerRef?.name || "").toLowerCase().replace(/[,.#]/g, " ").replace(/\s+/g, " ");
    if (addrKey && !custName.includes(addrKey)) problems.push(`QuickBooks customer "${cur.CustomerRef?.name}" doesn't look like ${job.address}`);
  }
  // 11/5/26: report only — the app never writes these fixes to QuickBooks.
  if (Object.keys(patch).length) { problems.push(...fixed.map((f) => `needs fixing in QuickBooks: ${f}`)); fixed.length = 0; }
  return { fixed, problems, moved };
}
async function checkAndRecord(sql: any, inv: any, job: any) {
  if (!inv?.qb_id) return { fixed: [], problems: [] };
  let r: any;
  let row: any = null;
  try { const d = await mapDecisionFor(sql, job); row = d.row || null; if (d.ok) job = withMapBill(job, d.row); } catch { row = null; }
  try { r = await checkInvoiceQB(String(inv.qb_id), job, inv.kind, row); } catch (e: any) { r = { fixed: [], problems: [`couldn't check: ${String(e?.message || e)}`] }; }
  // CORRECTIONS STICK (10/11/26): the app writes every invoice to the map's customer, so an invoice written AFTER the row was
  // confirmed that now sits on another QuickBooks customer = he moved it. His move becomes the row — never the same mistake twice.
  // An older invoice on the wrong customer is only flagged (the app never moves an invoice).
  if (r.moved && row) {
    const [ir] = norm(await sql`SELECT created_at FROM invoices WHERE id = ${inv.id}`);
    const his = ir?.created_at && row.confirmed_at && String(ir.created_at) > String(row.confirmed_at) && r.moved.id;
    if (his) {
      let path = r.moved.name;
      try { const c = (await qb("GET", `customer/${r.moved.id}`)).Customer; path = String(c?.FullyQualifiedName || c?.DisplayName || path).split(":").map((x: string) => x.trim()).join(" › "); } catch { /* keep the name */ }
      await sql`UPDATE whoswho SET qb_customer_id = ${r.moved.id}, qb_path = ${path}, status = 'confirmed', confirmed_by = 'his move in QuickBooks', confirmed_at = NOW(), updated_at = NOW() WHERE id = ${row.id}`;
      await sql`INSERT INTO whoswho_log (row_id, what) VALUES (${row.id}, ${`invoice #${inv.number} moved in QuickBooks: ${row.qb_path} → ${path} — saved as the rule`})`;
      r.fixed.push(`Who's Who learned your move: ${path}`);
    } else r.problems.push(`QuickBooks customer "${r.moved.name}" is not the Who's Who spot "${row.qb_path}"`);
  }
  await sql`UPDATE invoices SET check_problems = ${r.problems.join(" · ")}, checked_at = NOW() WHERE id = ${inv.id}`;
  return r;
}
// STEP ONE, DONE RIGHT (10/22/26, his order after 206 W. Rusk): before anything is written on a QuickBooks customer, that customer
// must sit under its company (Company › Building › Tenant). 206 W. Rusk was a loose customer with "Wortham Brothers Roofing" in its
// NAME but no Wortham parent. A loose customer whose company has a parent in QuickBooks is moved under it first; the map row follows.
// Never holds anything up: if QuickBooks won't move it, the write goes on as it was.
async function nestUnderCompany(sql: any, job: any, cust: any) {
  try {
    const c = (await qb("GET", `customer/${cust.Id}`)).Customer;
    if (!c || c.ParentRef?.value) return cust;
    const parent = W.companyQbParent(await qbAllCustomers(), job.customer_name);
    if (!parent || String(parent.Id) === String(c.Id)) return cust;
    const out = (await qb("POST", "customer", { Id: c.Id, SyncToken: c.SyncToken, sparse: true, DisplayName: c.DisplayName, ParentRef: { value: parent.Id }, Job: true })).Customer;
    const path = String(out.FullyQualifiedName || out.DisplayName).split(":").map((x: string) => x.trim()).join(" › ");
    await sql`UPDATE whoswho SET qb_path = ${path}, updated_at = NOW() WHERE qb_customer_id = ${String(c.Id)}`;
    await sql`INSERT INTO whoswho_log (row_id, what) VALUES (NULL, ${`moved "${c.DisplayName}" under "${parent.DisplayName}" before writing ${M.ticketName(job)}`})`;
    return { ...cust, DisplayName: path, row: cust.row ? { ...cust.row, qb_path: path } : cust.row };
  } catch { return cust; }
}
// RE-SEND WHAT WHO'S WHO STOPPED (10/22/26): 206 W. Rusk's real invoice was stopped 10/13 for an unconfirmed row, the row was
// confirmed 8 minutes later, and nothing re-sent it — it sat out of QuickBooks for 9 days. Confirming or answering a row now
// pushes every unsent real invoice on those tickets that never made it to QuickBooks.
async function resendStopped(sql: any, jobIds: number[]) {
  const sent: string[] = [], notSent: string[] = [];
  if (!jobIds.length) return { sent, notSent };
  const invs = norm(await sql`SELECT * FROM invoices WHERE job_id = ANY(${jobIds}::int[]) AND kind = 'real' AND COALESCE(qb_id, '') = ''
    AND sent_at IS NULL AND paid_at IS NULL AND amount > 0 ORDER BY id`);
  for (const inv of invs) {
    try { const job = norm((await sql`${JOB_COLS(sql)} WHERE j.id = ${Number(inv.job_id)}`)[0]); const r = await pushInvoiceToQB(sql, inv.id, job); sent.push(`${inv.name || "invoice"} → #${r.number}`); }
    catch (e: any) { notSent.push(`${inv.name || "invoice"}: ${String(e?.message || e)}`); }
  }
  return { sent, notSent };
}
async function pushInvoiceToQB(sql: any, invoiceId: number, job: any) {
  const [inv] = norm(await sql`SELECT * FROM invoices WHERE id = ${invoiceId}`);
  if (!inv) throw new Error("That invoice doesn't exist.");
  if (inv.kind !== "real") throw new Error("Only a real invoice goes to QuickBooks from here.");
  if (inv.qb_id) throw new Error(`Already in QuickBooks as #${inv.number}.`);
  if (!(Number(inv.amount) > 0)) throw new Error("Can't do that yet — missing: the dollar amount");
  try {
    // Four Corners bill-to (LLC + address) gets checked BEFORE the invoice goes to the customer.
    // 10/6/26, his order: it can NEVER hold up work complete — the QB invoice always gets written and the placeholder always zeroed.
    // SAME CUSTOMER AS ITS PLACEHOLDER (10/4/26): the real invoice goes to the QuickBooks customer its placeholder is already on.
    // A name lookup could miss a spelling (6101 Windhaven Pkwy vs Parkway) and make a duplicate customer; the placeholder never lies.
    // WHO'S WHO (10/11/26): the map row's QuickBooks customer and Bill To — no exceptions, no guessing.
    const cust: any = await nestUnderCompany(sql, job, await followPlaceholder(sql, job, await qbCustomerFor(job, sql)));
    job = withMapBill(job, cust.row);
    const DocNumber = await qbNextNumber();
    const made = (await qb("POST", "invoice", {
      CustomerRef: { value: cust.Id }, DocNumber, TxnDate: inv.inv_date, DueDate: inv.inv_date, PrivateNote: inv.memo, ...billTo(job), ...noPay(job),
      ...(noteFits(job, inv.scope, inv.covers_through) ? { CustomerMemo: { value: scopeNote(inv.scope, inv.covers_through) } }
        : scopeInNote(job) && inv.covers_through ? { CustomerMemo: { value: `Date: ${mdyy(inv.covers_through)}` } } : {}),
      Line: [{ DetailType: "SalesItemLineDetail", Amount: Number(inv.amount), Description: noteFits(job, inv.scope, inv.covers_through) ? "" : inv.scope,
        SalesItemLineDetail: { ItemRef: { value: "1" }, Qty: 1, UnitPrice: Number(inv.amount) } }],
    })).Invoice;
    const back = (await qb("GET", `invoice/${made.Id}`)).Invoice;
    if (!back || Number(back.TotalAmt) !== Number(inv.amount) || back.DocNumber !== DocNumber) throw new Error("QuickBooks read-back doesn't match — check invoice #" + DocNumber + " in QuickBooks.");
    await sql`UPDATE invoices SET qb_id = ${made.Id}, number = ${DocNumber}, qb_error = '' WHERE id = ${invoiceId}`;
    const zeroErr = await zeroReplacedPlaceholders(sql, inv, job);
    const chk = await checkAndRecord(sql, { ...inv, qb_id: made.Id }, job);   // the checker reads it back and fixes before he ever sees it
    return { number: DocNumber, customer: cust.DisplayName, zero_error: zeroErr.join(" · "), check_fixed: chk.fixed, check_problems: chk.problems };
  } catch (e: any) {
    await sql`UPDATE invoices SET qb_error = ${String(e?.message || e)} WHERE id = ${invoiceId}`;
    throw e;
  }
}
// THE CONTRACT INVOICE — the contract rule lives in lib/money.js (10/23/26). Entering a JC's contract writes ONE QuickBooks
// invoice for it: name "Contract", the ticket's scope, the contract total, dated 1 week out. Changing the contract later
// updates that invoice while it is unsent; once it is sent it is never changed — the app says so instead.
async function writeContractInvoice(sql: any, job: any) {
  const amt = M.round2(Number(job.job_contract));
  if (job.tag !== "JC" || !(amt > 0)) return null;
  const [cur] = norm(await sql`SELECT * FROM invoices WHERE job_id = ${job.id} AND kind = 'real' AND name = 'Contract' ORDER BY id LIMIT 1`);
  if (cur) {
    if (Number(cur.amount) === amt) return { number: cur.number, note: "" };
    if (cur.sent_at || cur.paid_at) return { number: cur.number, note: `Contract invoice #${cur.number} was already sent at ${M.money(Number(cur.amount))}, so it was not changed.` };
    if (cur.qb_id) {
      const q = (await qb("GET", `invoice/${cur.qb_id}`)).Invoice;
      const ls = qbSalesLines(q);
      if (ls.length !== 1) return { number: cur.number, note: `Contract invoice #${cur.number} has ${ls.length} lines in QuickBooks, so its amount was not changed — fix it there.` };
      ls[0] = { ...ls[0], Amount: amt, SalesItemLineDetail: { ...ls[0].SalesItemLineDetail, Qty: 1, UnitPrice: amt } };
      await qbPutLines(cur.qb_id, q, ls, amt, tixLabel(job), cur.number);
    }
    await sql`UPDATE invoices SET amount = ${amt} WHERE id = ${cur.id}`;
    return { number: cur.number, note: `Contract invoice #${cur.number} changed to ${M.money(amt)}.` };
  }
  const [row] = norm(await sql`INSERT INTO invoices (job_id, kind, name, amount, inv_date, scope, memo)
    VALUES (${job.id}, 'real', 'Contract', ${amt}, ${M.addDays(today(), M.CONTRACT_INVOICE_DAYS_OUT)}, ${String(job.scope || "")}, ${"JC-Contract"}) RETURNING *`);
  const r = await pushInvoiceToQB(sql, row.id, job);
  return { number: r.number, note: `Contract invoice #${r.number} written in QuickBooks for ${M.money(amt)}.` };
}
// HIS LAW (9/28/26): "the invoice CANNOT be zeroed out before the other invoice is created. 2 tickets is fine. zero tickets i go out of business."
// So a placeholder is zeroed ONLY here — after the real invoice is in QuickBooks and read back. If QuickBooks refuses the
// real invoice, nothing is zeroed: two tickets for a while, never none. The placeholders it replaces = this ticket's
// placeholders still carrying money, for days up to what the real invoice covers.
async function zeroReplacedPlaceholders(sql: any, inv: any, job: any) {
  if (job.tag === "JC") return [];   // a JC never has a placeholder — its contract invoice replaces nothing
  const all = norm(await sql`SELECT * FROM invoices WHERE job_id = ${inv.job_id}`);
  const through = String(inv.covers_through || "").slice(0, 10);
  const covered = all.filter((p: any) => p.kind === "placeholder" && Number(p.amount) > 0 && !p.zeroed_by && p.work_date && (!through || String(p.work_date).slice(0, 10) <= through))
    .sort((a: any, b: any) => String(a.work_date).localeCompare(String(b.work_date)));
  const names = all.filter((i: any) => i.kind === "placeholder").map((i: any) => ({ name: i.name }));
  const errs: string[] = [];
  for (const p of covered) {
    const name = M.nextJobCostName(names); names.push({ name });
    await sql`UPDATE invoices SET zeroed_from = amount, zeroed_by = ${inv.id}, amount = 0, name = ${name}, memo = ${p.memo || M.placeholderMemo(job, p.work_date)} WHERE id = ${p.id}`;
    if (p.qb_id) { try { await qbZeroPlaceholder(p.qb_id, name); await qbDeleteInvoice(p.qb_id); } catch (e: any) { errs.push(`placeholder #${p.number} not zeroed/deleted in QuickBooks: ${String(e?.message || e)}`); } }
  }
  return errs;
}
// Mark it sent → the QuickBooks invoice gets the same real date the app gives it.
// SCOPE TO QUICKBOOKS (10/4/26): put the scope on the invoice line in QuickBooks, word for word. Amount untouched.
async function qbSetScope(qbId: string, scope: string, inNote = false, date?: string) {
  const cur = (await qb('GET', `invoice/${qbId}`)).Invoice;
  if (inNote) {   // the note only; line 1 stays his (crew/hours). If line 1 still holds these exact scope words from before, clear them.
    const ls = (cur.Line || []).filter((l: any) => l.DetailType === 'SalesItemLineDetail');
    // NEVER THE SAME SCOPE TWICE (10/8/26, his law): scope in the note → every scope line comes OFF the line description,
    // not just an exact whole-text match. Crew/hours/date lines that aren't scope words stay.
    const scopeLines = new Set(String(scope || '').split('\n').map((s) => s.replace(/^[\s•\-*]+/, '').trim().toLowerCase()).filter(Boolean));
    scopeLines.add('scope of work:'); scopeLines.add('scope of work');
    const d0 = String(ls[0]?.Description || '');
    const kept = d0.split('\n').filter((s) => !scopeLines.has(s.replace(/^[\s•\-*]+/, '').trim().toLowerCase())).join('\n').replace(/\n{3,}/g, '\n\n').trim();
    const clear = ls.length && kept !== d0.trim();
    if (clear) ls[0] = { ...ls[0], Description: kept };
    await qb('POST', 'invoice', { Id: qbId, SyncToken: cur.SyncToken, sparse: true, CustomerMemo: { value: scopeNote(scope, date) }, ...(clear ? { Line: ls } : {}) }, { scope: true });
    return;
  }
  const lines = (cur.Line || []).filter((l: any) => l.DetailType === 'SalesItemLineDetail');
  if (!lines.length) return;
  lines[0] = { ...lines[0], Description: scope };
  await qb('POST', 'invoice', { Id: qbId, SyncToken: cur.SyncToken, sparse: true, Line: lines }, { scope: true });
}
// 11/5/26: the app NEVER changes a QuickBooks date (it kept re-dating sent invoices like #4910 and wrecking his AR). No-op.
async function qbSetDate(_qbId: string, _date: string) { return; }

// Step 2 placeholder into QuickBooks: dated 2 weeks after the day worked, due the same day, memo = type + day, one "Services Rendered - Roof" line.
const mdyy = (iso: string) => { const [y, mo, d] = String(iso).slice(0, 10).split("-"); return `${Number(mo)}/${Number(d)}/${y.slice(2)}`; };
// ONE OPEN PLACEHOLDER PER TICKET (10/7/26, his rule): a non-JC ticket (CO, R, UC) has ONE open QuickBooks placeholder —
// the unsent running total for that ticket. It is found by the ticket (job_id), never by the day. When a day goes green,
// that day's dollars are ADDED to it — in the app and in QuickBooks (one more line on the same invoice). A new QuickBooks
// invoice is made only when the ticket has no open placeholder yet. Several open ones on one ticket (from before this rule)
// are folded into the oldest first. JC tickets never get one. Every failure names the ticket and says why.
const tixLabel = (job: any) => `${M.ticketName(job)} (ticket #${job.id})`;
// The green days a placeholder holds and each day's dollars: {"2026-10-05": 1050}. Old rows hold only their work_date.
const dayMap = (p: any): Record<string, number> => {
  let d: any = p?.days;
  if (typeof d === "string") { try { d = JSON.parse(d); } catch { d = null; } }
  const out: Record<string, number> = {};
  if (d && typeof d === "object") for (const k of Object.keys(d)) out[String(k).slice(0, 10)] = Number(d[k]) || 0;
  if (!Object.keys(out).length && p?.work_date) out[String(p.work_date).slice(0, 10)] = Number(p.amount) || 0;
  return out;
};
// open = a placeholder still carrying money that nothing has zeroed. Oldest first.
async function openPlaceholders(sql: any, jobId: number) {
  return norm(await sql`SELECT * FROM invoices WHERE job_id = ${jobId} AND kind = 'placeholder' AND amount > 0 AND zeroed_by IS NULL ORDER BY work_date NULLS LAST, id`);
}
const qbSalesLines = (inv: any) => (inv?.Line || []).filter((l: any) => l.DetailType === "SalesItemLineDetail");
const qbLine = (amount: number, desc: string) => ({ DetailType: "SalesItemLineDetail", Amount: amount, Description: desc, SalesItemLineDetail: { ItemRef: { value: "1" }, Qty: 1, UnitPrice: amount } });
// One green day on a placeholder (rule 6, 10/21/26): SMS employees go on their own line —
// "Date: 10/6/26 / 2 men @ 4 hours / $400", Qty = man-hours, Rate = $50, no names in QuickBooks.
// Subs (Puma) and material stay on a second line, worded as before. If the price was typed lower than
// the employees' hours, it stays one line at that price (Qty × $50 would not add up).
function placeholderDayLines(o: any, amount: number) {
  const date = `Date: ${mdyy(o.work_date)}`;
  const emp = M.menAtHours(o.labor);
  const mat = o.material_cost ? [`Material ${M.money(o.material_cost)}${o.job.tag === "JC" ? "" : " × 1.2"} = ${M.money(M.billMaterial(o.material_cost, o.job.tag))}`] : [];
  const how = (l: any) => l.how + (l.amount != null ? ` = ${M.money(l.amount)}` : "");
  if (!emp || amount < emp.amount - 0.004) return [qbLine(amount, [date, ...o.labor.map(how), ...mat].join("\n\n"))];
  const out: any[] = [{ DetailType: "SalesItemLineDetail", Amount: emp.amount, Description: [date, emp.words, M.money(emp.amount)].join("\n"),
    SalesItemLineDetail: { ItemRef: { value: "1" }, Qty: emp.qty, UnitPrice: emp.rate } }];
  const rest = M.round2(amount - emp.amount);
  const others = o.labor.filter((l: any) => !(l.kind === "employee" && l.amount != null));
  if (rest > 0) out.push(qbLine(rest, [date, ...others.map(how), ...mat].join("\n\n")));
  return out;
}
async function qbGetPlaceholder(p: any, label: string) {
  let cur: any = null;
  try { cur = (await qb("GET", `invoice/${p.qb_id}`)).Invoice; }
  catch (e: any) { throw new Error(`${label}: placeholder #${p.number || p.id} could not be read from QuickBooks (${qbGone(e) ? "it is not in QuickBooks any more" : String(e?.message || e)}). Nothing was changed and no second placeholder was made.`); }
  if (!cur) throw new Error(`${label}: placeholder #${p.number || p.id} is not in QuickBooks any more. Nothing was changed and no second placeholder was made.`);
  return cur;
}
// Put the lines on one QuickBooks invoice, then read it back in a separate request and check the total.
async function qbPutLines(qbId: string, cur: any, lines: any[], total: number, label: string, number: string) {
  await qb("POST", "invoice", { Id: qbId, SyncToken: cur.SyncToken, sparse: true, CustomerRef: cur.CustomerRef, Line: lines });
  const back = (await qb("GET", `invoice/${qbId}`)).Invoice;
  if (!back || Math.abs(Number(back.TotalAmt) - total) > 0.004) throw new Error(`${label}: QuickBooks read-back on placeholder #${number} says ${M.money(Number(back?.TotalAmt) || 0)}, expected ${M.money(total)} — check it in QuickBooks.`);
}
// FOLD: every open placeholder on this ticket goes into the OLDEST one. QuickBooks first — the oldest gets each extra's
// words as one more line and the summed total, read back. Then the app. Only then are the extras zeroed and renamed
// Job Cost N, the same way zeroReplacedPlaceholders does it. If the oldest can't be updated, nothing is zeroed.
async function foldOpenPlaceholders(sql: any, job: any) {
  const label = tixLabel(job);
  const open = await openPlaceholders(sql, job.id);
  if (open.length < 2) return { folded: 0, into: open[0]?.number || "", total: Number(open[0]?.amount || 0), errors: [] as string[] };
  const [keep, ...extra] = open;
  if (!keep.qb_id) throw new Error(`${label}: the oldest placeholder #${keep.number || keep.id} is not in QuickBooks, so the other ${extra.length} could not be folded into it. Nothing was changed.`);
  const cur = await qbGetPlaceholder(keep, label);
  const lines = [...qbSalesLines(cur)];
  let total = M.round2(Number(cur.TotalAmt) || 0);
  const days = dayMap(keep);
  for (const p of extra) {
    let amt = Number(p.amount), words = String(p.memo || "");
    if (p.qb_id) {
      const pc = await qbGetPlaceholder(p, label);
      amt = Number(pc.TotalAmt) || 0;
      words = qbSalesLines(pc).map((l: any) => String(l.Description || "")).filter(Boolean).join("\n\n") || words;
    }
    lines.push(qbLine(amt, words));
    total = M.round2(total + amt);
    Object.assign(days, dayMap(p));
  }
  await qbPutLines(keep.qb_id, cur, lines, total, label, keep.number);
  await sql`UPDATE invoices SET amount = ${total}, days = ${JSON.stringify(days)}::jsonb WHERE id = ${keep.id}`;
  const names = norm(await sql`SELECT name FROM invoices WHERE job_id = ${job.id} AND kind = 'placeholder'`).map((i: any) => ({ name: i.name }));
  const errors: string[] = [];
  for (const p of extra) {
    const name = M.nextJobCostName(names); names.push({ name });
    await sql`UPDATE invoices SET zeroed_from = amount, zeroed_by = ${keep.id}, amount = 0, name = ${name}, memo = ${p.memo || M.placeholderMemo(job, p.work_date)} WHERE id = ${p.id}`;
    if (p.qb_id) { try { await qbZeroPlaceholder(p.qb_id, name); } catch (e: any) { errors.push(`${label}: placeholder #${p.number} was folded into #${keep.number} but not zeroed in QuickBooks: ${String(e?.message || e)}`); } }
  }
  return { folded: extra.length, into: keep.number, total, errors };
}
// A PLACEHOLDER DELETED IN QUICKBOOKS (10/14/26 — 331 Sutton #4792/#4793 blocked his Send; his answer: "assume you deleted it"):
// it can never block a send again, and its days let go of it, so they come back as owed and show on the ticket's red pill —
// labor is never silently lost. Only rows nothing zeroed; a QuickBooks error that isn't "gone" changes nothing.
async function dropGonePlaceholders(sql: any, jobId: number) {
  const rows = norm(await sql`SELECT * FROM invoices WHERE job_id = ${jobId} AND kind = 'placeholder' AND zeroed_by IS NULL AND COALESCE(qb_id, '') <> ''
    AND (work_date IS NOT NULL OR COALESCE(days, '{}'::jsonb) <> '{}'::jsonb)`);   // one already let go is not checked again
  for (const p of rows) {
    let gone = false;
    try { const r = await qb("GET", `invoice/${p.qb_id}`); gone = !r?.Invoice; } catch (e: any) { gone = qbGone(e); }
    // nothing is deleted (locked rule): the record stays at $0 with its old price and days written in the memo; it just stops holding the days
    if (gone) await sql`UPDATE invoices SET zeroed_from = COALESCE(NULLIF(zeroed_from, 0), amount), amount = 0, days = '{}'::jsonb, work_date = NULL,
      memo = ${`${String(p.memo || "").replace(/ · deleted in QuickBooks.*$/, "")} · deleted in QuickBooks ${today()} — held ${Object.keys(dayMap(p)).join(", ")}`} WHERE id = ${p.id}`;
  }
}
async function pushPlaceholderToQB(sql: any, o: any, amount: number) {
  const label = tixLabel(o.job);
  if (!(amount > 0)) throw new Error(`${label}: can't do that yet — missing: a price — a $0 placeholder puts nothing in AR`);
  if (!M.canPlaceholder(o.job.tag)) throw new Error(`${label}: a JC never gets a placeholder — its labor and material stay in the app (the contract rule, lib/money.js).`);
  const day = String(o.work_date).slice(0, 10);
  const lines = placeholderDayLines(o, amount);
  await dropGonePlaceholders(sql, o.job.id);
  await foldOpenPlaceholders(sql, o.job);
  const [ph] = await openPlaceholders(sql, o.job.id);
  if (ph) { // ADD this day to the ticket's open placeholder — never a second QuickBooks invoice
    if (dayMap(ph)[day] != null) throw new Error(`${label}: ${mdyy(day)} is already on placeholder #${ph.number}.`);
    if (!ph.qb_id) throw new Error(`${label}: its open placeholder #${ph.number || ph.id} is not in QuickBooks yet, so ${mdyy(day)} could not be added to it. No second placeholder was made.`);
    const cur = await qbGetPlaceholder(ph, label);
    const total = M.round2((Number(cur.TotalAmt) || 0) + amount);
    await qbPutLines(ph.qb_id, cur, [...qbSalesLines(cur), ...lines], total, label, ph.number);
    const days = { ...dayMap(ph), [day]: amount };
    const [r] = norm(await sql`UPDATE invoices SET amount = ${total}, days = ${JSON.stringify(days)}::jsonb WHERE id = ${ph.id} RETURNING *`);
    return { number: ph.number, customer: cur.CustomerRef?.name || "", amount, total, added: true, invoice: r };
  }
  // No open placeholder on this ticket → ONE new QuickBooks invoice. The customer follows THIS ticket: the customer its
  // earlier placeholders were on; else the lookup (a change order's own title before its parent job's).
  // WHO'S WHO (10/11/26): a new placeholder goes to the map row's QuickBooks customer — no match, no write.
  let cust: any;
  try { cust = await followPlaceholder(sql, o.job, await qbCustomerFor(o.job, sql)); } catch (e: any) { throw new Error(`${label}: ${String(e?.message || e)}`); }
  cust = await nestUnderCompany(sql, o.job, cust);   // STEP ONE (10/22/26): a loose building customer goes under its company first
  const DocNumber = await qbNextNumber();
  const inv_date = M.addDays(o.work_date, M.PLACEHOLDER_DAYS_OUT);
  const memo = M.placeholderMemo(o.job, o.work_date);
  const made = (await qb("POST", "invoice", {
    CustomerRef: { value: cust.Id }, DocNumber, TxnDate: inv_date, DueDate: inv_date, PrivateNote: memo, ...noPay(o.job),
    Line: lines,
  })).Invoice;
  const back = (await qb("GET", `invoice/${made.Id}`)).Invoice;
  if (!back || Number(back.TotalAmt) !== amount || back.DocNumber !== DocNumber) throw new Error(`${label}: QuickBooks read-back doesn't match — check placeholder #${DocNumber} in QuickBooks.`);
  const [r] = norm(await sql`INSERT INTO invoices (job_id, kind, name, number, amount, inv_date, work_date, memo, qb_id, days)
    VALUES (${o.job.id}, 'placeholder', '', ${DocNumber}, ${amount}, ${inv_date}, ${o.work_date}, ${memo}, ${made.Id}, ${JSON.stringify({ [day]: amount })}::jsonb) RETURNING *`);
  return { number: DocNumber, customer: cust.DisplayName, amount, total: amount, added: false, invoice: r };
}

// Real invoice written → the QuickBooks placeholder it replaces goes to $0 and is renamed Job Cost N, memo kept.
async function qbZeroPlaceholder(qbId: string, name: string) {
  const cur = (await qb("GET", `invoice/${qbId}`)).Invoice;
  // every line's words are kept (9/28: a two-line placeholder lost its second day when only the first line was kept)
  const words = (cur.Line || []).filter((l: any) => l.DetailType === "SalesItemLineDetail").map((l: any) => String(l.Description || "")).filter(Boolean).join("\n\n");
  await qb("POST", "invoice", { Id: qbId, SyncToken: cur.SyncToken, sparse: true, CustomerRef: cur.CustomerRef,
    Line: [{ DetailType: "SalesItemLineDetail", Amount: 0, Description: `${name}\n\n${words}`, SalesItemLineDetail: { ItemRef: { value: "1" }, Qty: 1, UnitPrice: 0 } }] });
}
// COMPLETE → COPY (12/8/26, his order): new invoice = copy of the ticket's open placeholder, dated 2 days out; read it back;
// THEN the placeholder goes to $0 (kept, never deleted). Scope goes on the new invoice only if the scope box is ticked.
// Never sends. If anything doesn't check out, it stops and says why — never zero first, never a second copy.
async function completeCopy(sql: any, job: any) {
  const label = tixLabel(job);
  const rows = norm(await sql`SELECT * FROM invoices WHERE job_id = ${job.id} AND kind = 'placeholder' AND zeroed_by IS NULL AND (COALESCE(qb_id, '') <> '' OR COALESCE(number, '') <> '') ORDER BY id`);
  const found: any[] = [], rowOf = new Map<string, any>();
  for (const r of rows) {
    let inv: any = null;
    try {
      if (r.qb_id) inv = (await qb("GET", `invoice/${r.qb_id}`)).Invoice;
      else inv = ((await qbQuery(`SELECT * FROM Invoice WHERE DocNumber = '${qEsc(String(r.number))}'`)).Invoice || [])[0] || null;
    } catch (e) { if (!qbGone(e)) throw e; }
    if (inv && !rowOf.has(String(inv.Id))) { found.push(inv); rowOf.set(String(inv.Id), r); }
  }
  const pick = CC.pickOpenPlaceholder(found);
  if (pick.error) throw new Error(`${label}: ${pick.error}. Nothing was written to QuickBooks.`);
  const ph = pick.placeholder, row = rowOf.get(String(ph.Id));
  // 12/9/26 his rule: an invoice never goes out with any date but the day it goes out (was 2 days out).
  const txnDate = today();
  const docNumber = await qbNextNumber();
  const payload = CC.buildCopyPayload(ph, { docNumber, txnDate, noPay: noPay(job) });
  // UC (12/8/26, his layout): his scope on line 1, work date + TPO Unit Cost in the bottom-left note, written in the same create.
  const isUC = job.tag === "UC";
  const workIso = CC.workDateOf(ph, row?.work_date || row?.covers_through);
  const ucScope = isUC ? String(job.scope || "").trim() : "";
  if (isUC) CC.applyUnitCostLayout(payload, { scope: ucScope, workIso });
  // 12/10/26 his price on the ticket (R/CO/WT, not UC): one line at his price; the placeholder keeps the cost lines.
  const price = !isUC && Number(job.bill_price) > 0 ? M.round2(Number(job.bill_price)) : 0;
  if (price) CC.applyPrice(payload, price);
  const requestId = createHash("sha256").update(`complete-copy:${ph.Id}:${ph.SyncToken}`).digest("hex").slice(0, 40);
  const made = (await qb("POST", `invoice?requestid=${requestId}`, payload, { complete: true })).Invoice;
  const back = (await qb("GET", `invoice/${made.Id}`)).Invoice;
  const bad = CC.copyMatches(ph, back, { docNumber: String(made.DocNumber), txnDate: String(made.TxnDate), price });
  if (bad) throw new Error(`${label}: new invoice #${made.DocNumber} doesn't match placeholder #${ph.DocNumber} (${bad}). Placeholder NOT zeroed — check QuickBooks.`);
  const scope = isUC ? ucScope : (job.scope_ok && String(job.scope || "").trim() ? String(job.scope) : "");
  const [real] = norm(await sql`INSERT INTO invoices (job_id, kind, name, number, amount, inv_date, memo, scope, qb_id, covers_through)
    VALUES (${job.id}, 'real', ${M.ticketName(job)}, ${String(back.DocNumber)}, ${Number(back.TotalAmt)}, ${back.TxnDate}, ${String(back.PrivateNote || "")}, ${scope}, ${String(back.Id)}, ${workIso || null}) RETURNING *`);
  if (price) await sql`UPDATE jobs SET bill_price = NULL WHERE id = ${job.id}`;   // his price was for this invoice only
  let scopeErr = "";
  // 12/10/26: the repair date goes in the note above the scope (his repair layout: date, then scope), same as every other write.
  if (scope && !isUC) { try { await qbSetScope(String(back.Id), scope, noteFits(job, scope, workIso || undefined), workIso || undefined); } catch (e: any) { scopeErr = `scope not put on #${back.DocNumber}: ${String(e?.message || e)}`; } }
  // only now: the placeholder to $0, read fresh so its SyncToken is current
  let zeroErr = "";
  try {
    const cur = (await qb("GET", `invoice/${ph.Id}`)).Invoice;
    await qb("POST", "invoice", CC.buildZeroPayload(cur), { complete: true });
    const z = (await qb("GET", `invoice/${ph.Id}`)).Invoice;
    if (Number(z?.TotalAmt) !== 0) throw new Error(`still shows ${z?.TotalAmt}`);
    await sql`UPDATE invoices SET zeroed_from = ${Number(ph.TotalAmt)}, zeroed_by = ${real.id}, amount = 0, qb_id = ${String(ph.Id)}, number = ${String(ph.DocNumber)} WHERE id = ${row.id}`;
  } catch (e: any) { zeroErr = `placeholder #${ph.DocNumber} NOT zeroed: ${String(e?.message || e)}`; }
  return { number: String(back.DocNumber), amount: Number(back.TotalAmt), inv_date: back.TxnDate, placeholder: String(ph.DocNumber),
    zeroed: !zeroErr, scope_applied: !!scope && !scopeErr, error: [zeroErr, scopeErr].filter(Boolean).join(" · ") };
}
async function qbRestorePlaceholder(qbId: string, amount: number) {
  const cur = (await qb("GET", `invoice/${qbId}`)).Invoice;
  const line = (cur.Line || []).find((l: any) => l.DetailType === "SalesItemLineDetail") || {};
  const desc = String(line.Description || "").replace(/^Job Cost \d+\n\n/, "");
  await qb("POST", "invoice", { Id: qbId, SyncToken: cur.SyncToken, sparse: true, CustomerRef: cur.CustomerRef,
    Line: [{ DetailType: "SalesItemLineDetail", Amount: amount, Description: desc, SalesItemLineDetail: { ItemRef: { value: "1" }, Qty: 1, UnitPrice: amount } }] });
}
const qbGone = (e: any) => /not found|Object Not Found|was deleted|6240|610/i.test(String(e?.message || e));
// Adam emails and takes payment inside QuickBooks. An invoice the CRM still calls unsent may already have gone out.
async function qbAlreadySentOrPaid(qbId: string) {
  let cur: any;
  try { cur = (await qb("GET", `invoice/${qbId}`)).Invoice; } catch (e) { if (qbGone(e)) return ""; throw e; }
  if (!cur) return "";
  const emailed = String(cur.EmailStatus || "") === "EmailSent";
  const total = Number(cur.TotalAmt), bal = Number(cur.Balance);
  const paidSome = Number.isFinite(total) && Number.isFinite(bal) && total > 0 && bal < total - 0.004;
  if (!emailed && !paidSome) return "";
  const num = cur.DocNumber ? "#" + cur.DocNumber : "that invoice";
  const how = [emailed ? "emailed from QuickBooks" : "", paidSome ? "paid in QuickBooks" : ""].filter(Boolean).join(" and ");
  return `Invoice ${num} was already ${how} — ticket NOT reopened. Nothing was changed.`;
}
async function qbDeleteInvoice(qbId: string) {
  let cur: any;
  try { cur = (await qb("GET", `invoice/${qbId}`)).Invoice; } catch (e) { if (qbGone(e)) return "already gone"; throw e; }
  if (!cur) return "already gone";
  await qb("POST", "invoice?operation=delete", { Id: qbId, SyncToken: cur.SyncToken });
}

// ================= SUPPLY INVOICE → QUICKBOOKS (10/16/26) =================
// His words: "on uc-r-w etc, the invoice needs to go straight into qb. jcs continue to go directly into the job cost sheet on the app only."
// A supply bill's lines on an R / CO / UC / W ticket go onto that ticket's QuickBooks placeholder as money (his 10/4 format:
// "ABC Invoice #… (date)", each item, tax, total, × 1.2). Where: the open placeholder; none open but one zeroed → onto that one
// as money, never zeroed out (his 10/16 answer); none at all → a new placeholder. JC never touches QuickBooks here.
// Saving the bill again swaps that one line (matched word for word), so it is never on QuickBooks twice.
const SUPPLY_QB_TAGS = ["R", "WT", "TC", "CO", "UC", "W"];
async function supplyToQB(sql: any, invId: number, loadJob: (id: number) => Promise<any>) {
  const done: string[] = [], errors: string[] = [];
  const [inv] = norm(await sql`SELECT * FROM supply_invoices WHERE id = ${invId}`);
  if (!inv) return { done, errors };
  const lines = norm(await sql`SELECT l.*, j.tag FROM supply_lines l LEFT JOIN jobs j ON j.id = l.job_id WHERE l.invoice_id = ${invId} ORDER BY l.id`);
  const allSum = M.round2(lines.reduce((a: number, l: any) => a + Number(l.line_total || 0), 0));
  const taxAll = M.round2(Math.max(0, Number(inv.amount || 0) - allSum));
  const prev = norm(await sql`SELECT * FROM supply_qb WHERE invoice_id = ${invId}`);
  const jobIds = [...new Set([...lines.filter((l: any) => l.job_id && !l.shop && SUPPLY_QB_TAGS.includes(l.tag)).map((l: any) => Number(l.job_id)), ...prev.map((p: any) => Number(p.job_id))])];
  const head = `${inv.house || "Supply"} Invoice #${inv.number || "(no number yet)"}${inv.inv_date ? ` (${mdyy(inv.inv_date)})` : ""}`;
  for (const jid of jobIds) {
    const job = norm(await loadJob(jid));
    const label = job ? tixLabel(job) : `ticket #${jid}`;
    try {
      const mine = job && SUPPLY_QB_TAGS.includes(job.tag) ? lines.filter((l: any) => Number(l.job_id) === jid && !l.shop) : [];
      const cost = M.round2(mine.reduce((a: number, l: any) => a + Number(l.line_total || 0), 0));
      const tax = allSum > 0 ? M.round2(taxAll * cost / allSum) : 0;
      const total = M.round2(cost + tax);
      const bill = job ? M.billMaterial(total, job.tag) : 0;
      const desc = [head, ...mine.map((l: any) => `${Number(l.qty) || 0}${l.unit ? " " + l.unit : ""} ${String(l.description || "").trim()}${l.unit_price != null ? ` @ ${M.money(Number(l.unit_price))}` : ""} = ${M.money(Number(l.line_total) || 0)}`),
        ...(tax ? [`Tax ${M.money(tax)}`] : []), `Total ${M.money(total)}`, `× 1.2 = ${M.money(bill)}`].join("\n");
      const was = prev.find((p: any) => Number(p.job_id) === jid);
      if (was && was.description === desc && Math.abs(Number(was.amount) - bill) < 0.005) continue;   // already on QuickBooks exactly like this
      if (was && !(Number(was.amount) > 0) && !(bill > 0)) continue;                                      // already taken off
      if (was) {   // take the old line off the placeholder it went on, then put the new one on the same placeholder
        const [ph] = norm(await sql`SELECT * FROM invoices WHERE id = ${was.placeholder_id}`);
        const cur = await qbGetPlaceholder({ ...ph, qb_id: was.qb_id }, label);
        const keep = qbSalesLines(cur).filter((l: any) => String(l.Description || "") !== String(was.description));
        const next = bill > 0 ? [...keep, qbLine(bill, desc)] : keep;
        const t = M.round2(next.reduce((a: number, l: any) => a + Number(l.Amount || 0), 0));
        if (!next.length) throw new Error(`${label}: taking ${head} off placeholder #${ph?.number} would leave it with no lines — left as is, check it in QuickBooks.`);
        await qbPutLines(was.qb_id, cur, next, t, label, ph?.number || "");
        const delta = M.round2(bill - Number(was.amount));
        if (ph) await sql`UPDATE invoices SET amount = amount + ${delta}, zeroed_from = CASE WHEN zeroed_by IS NULL THEN zeroed_from ELSE COALESCE(zeroed_from, 0) + ${delta} END WHERE id = ${ph.id}`;
        if (bill > 0) await sql`UPDATE supply_qb SET description = ${desc}, amount = ${bill} WHERE id = ${was.id}`;
        else await sql`UPDATE supply_qb SET description = '', amount = 0 WHERE id = ${was.id}`;   // nothing is deleted — the record stays at $0
        done.push(bill > 0 ? `${head} on placeholder #${ph?.number} for ${label} → ${M.money(bill)}` : `${head} taken off placeholder #${ph?.number} for ${label}`);
        continue;
      }
      if (!(bill > 0)) continue;
      // 1) the open placeholder · 2) none open → the newest zeroed one, as money, not zeroed out · 3) none → a new one
      let [ph] = await openPlaceholders(sql, jid);
      let zeroed = false;
      if (!ph) { [ph] = norm(await sql`SELECT * FROM invoices WHERE job_id = ${jid} AND kind = 'placeholder' AND COALESCE(qb_id, '') <> '' ORDER BY created_at DESC, id DESC LIMIT 1`); zeroed = !!ph; }
      if (ph && !ph.qb_id) throw new Error(`${label}: its placeholder #${ph.number || ph.id} is not in QuickBooks yet, so ${head} could not go on it. No second placeholder was made.`);
      if (ph) {
        const cur = await qbGetPlaceholder(ph, label);
        const t = M.round2((Number(cur.TotalAmt) || 0) + bill);
        await qbPutLines(ph.qb_id, cur, [...qbSalesLines(cur), qbLine(bill, desc)], t, label, ph.number);
        await sql`UPDATE invoices SET amount = amount + ${bill}, zeroed_from = CASE WHEN zeroed_by IS NULL THEN zeroed_from ELSE COALESCE(zeroed_from, 0) + ${bill} END WHERE id = ${ph.id}`;
        await sql`INSERT INTO supply_qb (invoice_id, job_id, placeholder_id, qb_id, description, amount) VALUES (${invId}, ${jid}, ${ph.id}, ${ph.qb_id}, ${desc}, ${bill})`;
        done.push(`${head} → placeholder #${ph.number}${zeroed ? " (zeroed one, now carries the money)" : ""} for ${label}: ${M.money(bill)}, now ${M.money(t)}`);
        continue;
      }
      const cust = await followPlaceholder(sql, job, await qbCustomerFor(job, sql));
      const DocNumber = await qbNextNumber();
      const day = String(inv.inv_date || today()).slice(0, 10);
      const memo = M.placeholderMemo(job, day);
      const made = (await qb("POST", "invoice", { CustomerRef: { value: cust.Id }, DocNumber, TxnDate: today(), DueDate: today(), PrivateNote: memo, ...noPay(job), Line: [qbLine(bill, desc)] })).Invoice;
      const back = (await qb("GET", `invoice/${made.Id}`)).Invoice;
      if (!back || Math.abs(Number(back.TotalAmt) - bill) > 0.004 || back.DocNumber !== DocNumber) throw new Error(`${label}: QuickBooks read-back doesn't match — check placeholder #${DocNumber} in QuickBooks.`);
      const [r] = norm(await sql`INSERT INTO invoices (job_id, kind, name, number, amount, inv_date, memo, qb_id, days)
        VALUES (${jid}, 'placeholder', '', ${DocNumber}, ${bill}, ${today()}, ${memo}, ${made.Id}, '{}'::jsonb) RETURNING *`);
      await sql`INSERT INTO supply_qb (invoice_id, job_id, placeholder_id, qb_id, description, amount) VALUES (${invId}, ${jid}, ${r.id}, ${made.Id}, ${desc}, ${bill})`;
      done.push(`${head} → new placeholder #${DocNumber} on ${cust.DisplayName} for ${label}: ${M.money(bill)}`);
    } catch (e: any) { errors.push(`${label}: ${String(e?.message || e)}`); }
  }
  return { done, errors };
}

// ================= THE APP'S OWN GMAIL — READ AND FILE ONLY =================
// It never sends, never replies. Scope is gmail.readonly. What it can't place, it asks about.
async function gmailToken() {
  const store = getStore({ name: "gmail", consistency: "strong" });
  const t: any = await store.get("tokens", { type: "json" });
  if (!t) throw new Error("Gmail isn't connected — open /api/gmail/connect once.");
  if (Date.now() < Number(t.expires_at) - 120000) return t;
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: Netlify.env.get("GMAIL_CLIENT_ID") || "", client_secret: Netlify.env.get("GMAIL_CLIENT_SECRET") || "", refresh_token: t.refresh_token, grant_type: "refresh_token" }),
  });
  const tok: any = await res.json();
  if (!res.ok) throw new Error("Gmail connection expired — open /api/gmail/connect once to reconnect.");
  const next = { ...t, access_token: tok.access_token, obtained_at: Date.now(), expires_at: Date.now() + (tok.expires_in || 3600) * 1000 };
  await store.setJSON("tokens", next);
  return next;
}
async function gmail(path: string) {
  const t = await gmailToken();
  const res = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/${path}`, { headers: { authorization: `Bearer ${t.access_token}` } });
  const data: any = await res.json();
  if (!res.ok) throw new Error("Gmail said: " + (data?.error?.message || res.status));
  return data;
}
const headerOf = (msg: any, name: string) => (msg.payload?.headers || []).find((h: any) => h.name.toLowerCase() === name.toLowerCase())?.value || "";
// Every attachment in the message, however deep Gmail nested it.
function attachmentsOf(part: any, out: any[] = []) {
  if (!part) return out;
  if (part.filename && part.body?.attachmentId) out.push({ name: part.filename, id: part.body.attachmentId, size: part.body.size || 0, type: part.mimeType || "application/octet-stream" });
  for (const p of part.parts || []) attachmentsOf(p, out);
  return out;
}
// Which drawer a file belongs in, by what it is called.
function drawerFor(name: string, type: string) {
  const n = name.toLowerCase();
  if (/^image\//.test(type) || /\.(jpe?g|png|heic|gif)$/.test(n)) return "Photos";
  if (/contract|agreement|subcontract|aia/.test(n)) return "Contract";
  if (/plan|drawing|sheet|spec|detail|\.dwg/.test(n)) return "Plans";
  if (/invoice|\binv[-_ ]?\d/.test(n)) return "Documents";
  if (/bid|proposal|quote|estimate/.test(n)) return "Bid";
  if (/takeoff|take-off/.test(n)) return "Takeoff";
  return "Documents";
}
const BID_WORDS = /invitation to bid|invite to bid|bid invitation|itb\b|request for proposal|\brfp\b|bidding|please bid|bid request|quote request|request for quote|\brfq\b/i;
// File one attachment into a job's drawer, in pieces, the same way the drop box does.
async function fileAttachment(sql: any, jobId: number, msgId: string, att: any) {
  const [have] = norm(await sql`SELECT id FROM files WHERE job_id = ${jobId} AND gmail_message_id = ${msgId} AND name = ${att.name} LIMIT 1`);
  if (have) return have;
  const data = await gmail(`messages/${msgId}/attachments/${att.id}`);
  const bytes = Buffer.from(String(data.data || "").replace(/-/g, "+").replace(/_/g, "/"), "base64");
  const chunks = chunkCount(bytes.length);
  const key = `job-${jobId}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const store = getStore({ name: "job-files", consistency: "strong" });
  for (let n = 0; n < chunks; n++) await store.set(`${key}/${n}`, bytes.subarray(n * CHUNK_BYTES, (n + 1) * CHUNK_BYTES));
  const [f] = norm(await sql`INSERT INTO files (job_id, drawer, name, content_type, size_bytes, chunks, blob_key, complete, gmail_message_id)
    VALUES (${jobId}, ${drawerFor(att.name, att.type)}, ${att.name}, ${att.type}, ${bytes.length}, ${chunks}, ${key}, TRUE, ${msgId}) RETURNING *`);
  return f;
}

// ================= THE FIVE LABELS — THE ONLY MAIL THE APP READS ON ITS OWN (9/21/26) =================
// "Turn off the whole-inbox Gmail read. The app now reads ONLY these five Gmail labels.
//  Nothing else in my inbox is ever read. The label tells you what it is — don't guess."
// He puts SMS/BID, SMS/R, SMS/CO, SMS/JC or SMS/UC on an email. Every 15 minutes the app looks in
// those five labels and nowhere else. An empty label costs nothing: Claude is only called when there
// is an email sitting in one. Each email: its address is matched to a property on file, a ticket with
// the label's tag is made on that property, the email and every attachment go in that job file, and
// the label comes off so it is never read twice. No match on file → it asks him about that one email.
// his labels carry a "!" in front so they sort to the top of Gmail (9/21/26)
const MAIL_LABELS: Record<string, string> = { "!SMS/BID": "BID", "!SMS/R": "R", "!SMS/CO": "CO", "!SMS/JC": "JC", "!SMS/UC": "UC" };
async function gmailPost(path: string, payload: any) {
  const t = await gmailToken();
  const res = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/${path}`, {
    method: "POST", headers: { authorization: `Bearer ${t.access_token}`, "content-type": "application/json" }, body: JSON.stringify(payload) });
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error("Gmail said: " + (data?.error?.message || res.status));
  return data;
}
// the five label ids by name — made in his Gmail if one isn't there yet, so he can start using it
async function sureLabels() {
  const have: any[] = (await gmail("labels")).labels || [];
  const ids: Record<string, string> = {};
  for (const name of Object.keys(MAIL_LABELS)) {
    let l = have.find(x => String(x.name).toLowerCase() === name.toLowerCase());
    if (!l) { try { l = await gmailPost("labels", { name, labelListVisibility: "labelShow", messageListVisibility: "show" }); } catch (e) { l = null; } }
    if (l?.id) ids[name] = l.id;
  }
  return ids;
}
// the words of the email, plain — text part first, the HTML part stripped if that is all there is
function bodyText(part: any): string {
  const dec = (d: string) => Buffer.from(String(d || "").replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
  const walk = (p: any, type: string): string => {
    if (!p) return "";
    if (p.mimeType === type && p.body?.data) return dec(p.body.data);
    for (const c of p.parts || []) { const t = walk(c, type); if (t) return t; }
    return "";
  };
  const plain = walk(part, "text/plain");
  if (plain) return plain;
  return walk(part, "text/html").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ");
}
// the email itself goes in the job file too, whole, as an .eml that opens in Mail
async function fileEmail(sql: any, jobId: number, msgId: string, subject: string, when: string) {
  const name = `${when.slice(0, 10)} - ${(subject || "email").replace(/[\\/:*?"<>|]+/g, " ").slice(0, 90).trim()}.eml`;
  const [have] = norm(await sql`SELECT id FROM files WHERE job_id = ${jobId} AND gmail_message_id = ${msgId} AND name = ${name} LIMIT 1`);
  if (have) return have;
  const raw = await gmail(`messages/${msgId}?format=raw`);
  const bytes = Buffer.from(String(raw.raw || "").replace(/-/g, "+").replace(/_/g, "/"), "base64");
  const chunks = chunkCount(bytes.length);
  const key = `job-${jobId}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const store = getStore({ name: "job-files", consistency: "strong" });
  for (let n = 0; n < chunks; n++) await store.set(`${key}/${n}`, bytes.subarray(n * CHUNK_BYTES, (n + 1) * CHUNK_BYTES));
  await sql`INSERT INTO files (job_id, drawer, name, content_type, size_bytes, chunks, blob_key, complete, gmail_message_id)
    VALUES (${jobId}, 'Emails', ${name}, 'message/rfc822', ${bytes.length}, ${chunks}, ${key}, TRUE, ${msgId})`;
}
// the property the email is about, by its street address — number AND street words, or nothing
function addrHit(props: any[], text: string) {
  const t = text.toLowerCase();
  return props.find((p: any) => {
    const key = addressKey(p.address), num = key.split(" ")[0];
    return key.length > 4 && /^\d/.test(num) && new RegExp(`\\b${num}\\b`).test(t) && key.split(" ").slice(1, 3).every((w: string) => t.includes(w));
  }) || null;
}
// Claude reads the one email — only ever called when an email is actually sitting in a label.
// It picks a property ONLY from the ones already on file, and the app then checks the street
// number is really in the email before it trusts the pick. It writes the ticket name and a short note.
async function claudeRead(mail: { from: string; subject: string; text: string; files: string[] }, props: any[], custs: any[] = []) {
  const key = Netlify.env.get("ANTHROPIC_API_KEY");
  if (!key) return null;
  const base = (Netlify.env.get("ANTHROPIC_BASE_URL") || "https://api.anthropic.com").replace(/\/$/, "");
  const list = props.map((p: any) => `${p.id} | ${p.address}, ${p.city} | ${p.customer_name}`).join("\n");
  const prompt = `A roofing contractor filed this email under a label. Read it and answer in JSON only.

PROPERTIES ON FILE (id | address | customer):
${list}

CUSTOMERS ON FILE (id | name | email):
${custs.map((c: any) => `${c.id} | ${c.name} | ${c.email || ""}`).join("\n")}

EMAIL
From: ${mail.from}
Subject: ${mail.subject}
Attachments: ${mail.files.join(", ") || "none"}
${mail.text.slice(0, 9000)}

Answer with exactly this JSON and nothing else:
{"property_id": <the id from the list whose street address this email is about, or null if none matches — never guess>,
 "customer_id": <the id from CUSTOMERS ON FILE that sent this work or is paying for it — the company in the From line or the company the sender works for (same email domain, same company name) — or null if none of them — never guess>,
 "address_in_email": "<the JOB SITE street address as written in the email, or empty — never the sender's office, a signature block or an architect's address>",
 "job_name": "<the project or building name, e.g. DATCU Little Elm or Liberty Retail Center, or empty>",
 "city": "<the job site city, or empty>",
 "tenant": "<the tenant or business at the job site as the email names it (e.g. Pizzarella, MKOA Studio, Zensmiles) — never the property manager, the owner or the sender's company — or empty>",
 "customer_in_email": "<the company the work is for, or empty>",
 "title": "<what the work is, 60 characters max, plain words, no address>",
 "summary": "<one or two sentences: what they are asking for>",
 "bid_due": "<YYYY-MM-DD if a bid due date is stated, else null>"}`;
  const res = await fetch(`${base}/v1/messages`, { method: "POST",
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: "claude-haiku-4-5", max_tokens: 500, messages: [{ role: "user", content: prompt }] }) });
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error("Claude said: " + (data?.error?.message || res.status));
  const txt = (data.content || []).map((c: any) => c.text || "").join("");
  try { return JSON.parse(txt.slice(txt.indexOf("{"), txt.lastIndexOf("}") + 1)); } catch (e) { return null; }
}
// TALK TO THE APP (10/4/26, his ask: "set the app up with verbal ... and the ability to decipher what I'm doing").
// He talks; Claude picks the ticket from the open ones on file and writes the scope his way. NOTHING is saved here —
// the screen shows him what it will do and only his Yes runs the app's own save / check / done buttons.
async function claudeTalk(said: string, draft: string, tickets: any[], pinned: number | null) {
  const key = Netlify.env.get("ANTHROPIC_API_KEY");
  if (!key) throw new Error("The app has no Claude key set (ANTHROPIC_API_KEY).");
  const base = (Netlify.env.get("ANTHROPIC_BASE_URL") || "https://api.anthropic.com").replace(/\/$/, "");
  const list = tickets.map((t: any) => `${t.id} | ${t.tag} - ${t.title || ""} | ${t.address}, ${t.city || ""} | tenant: ${t.tenant || ""} | ${t.customer_name}${t.done_at ? " | already marked done" : ""}`).join("\n");
  const prompt = `A commercial roofing contractor is talking to his job app from the field (voice, so expect "um", restarts and self-corrections).
Work out which ticket he means and write the scope of work for it.

OPEN TICKETS (id | type - title | address | tenant | customer):
${list}
${pinned ? `He is looking at ticket ${pinned} right now — use it unless he clearly names another.` : ""}
${draft ? `SCOPE ALREADY WRITTEN (he is now correcting it — change ONLY what he asks, keep everything else word for word):\n${draft}\n` : ""}
WHAT HE SAID:
${said.slice(0, 8000)}

Rules for the scope words:
- His words, cleaned up: drop "um/uh", false starts and anything he takes back ("I'll take that part out", "no, remove that"). Fix obvious voice-typing mistakes. Never add work he did not say.
- Layout exactly:
Scope of work:
• one line per item of work
(blank line)
Roof Assessment:
one plain paragraph, never bullets — only if he gave an assessment.
- A sentence he says goes in the Roof Assessment (or "make it the last line") goes there.

Answer with exactly this JSON and nothing else:
{"job_id": <id from the list, or null if you cannot tell — never guess>,
 "scope": "<the full scope text, laid out as above>",
 "check_scope": <true if he says the scope is entered/checked/done, else false>,
 "mark_done": <true if he says the work is done/complete, else false>,
 "question": "<if job_id is null: one short line asking which job, else empty>"}`;
  const res = await fetch(`${base}/v1/messages`, { method: "POST",
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: "claude-haiku-4-5", max_tokens: 1500, messages: [{ role: "user", content: prompt }] }) });
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error("Claude said: " + (data?.error?.message || res.status));
  const txt = (data.content || []).map((c: any) => c.text || "").join("");
  try { return JSON.parse(txt.slice(txt.indexOf("{"), txt.lastIndexOf("}") + 1)); } catch (e) { throw new Error("Couldn't read that — say it again."); }
}
// WHO IT IS FOR — worked out from who sent it (9/21/26: "They should be able to figure that out").
// The sender's company email domain is matched to a customer: a customer's own email, or mail from that
// same domain already filed on that customer's jobs. Then the company name. Exactly one hit, or nothing.
const FREE_MAIL = /^(gmail|googlemail|yahoo|outlook|hotmail|icloud|aol|live|msn|me|smsroofingdfw)\./i;
async function customerFor(sql: any, from: string, claudeId: any, saidName: string) {
  const custs = norm(await sql`SELECT id, name, email FROM customers`);
  const dom = (String(from).match(/@([A-Za-z0-9.-]+)/) || [])[1]?.toLowerCase() || "";
  if (dom && !FREE_MAIL.test(dom)) {
    const byEmail = custs.filter((c: any) => String(c.email || "").toLowerCase().endsWith("@" + dom));
    if (byEmail.length === 1) return byEmail[0];
    const past = norm(await sql`SELECT DISTINCT p.customer_id FROM mail_items mi JOIN jobs j ON j.id = mi.job_id JOIN properties p ON p.id = j.property_id
      WHERE mi.state = 'filed' AND LOWER(mi.from_addr) LIKE ${"%@" + dom + "%"} AND p.customer_id IS NOT NULL`);
    if (past.length === 1) return custs.find((c: any) => c.id === past[0].customer_id) || null;
  }
  if (claudeId) { const c = custs.find((x: any) => x.id === Number(claudeId)); if (c) return c; }
  const word = (n: string) => String(n || "").toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter(w => w.length > 3 && !["roofing", "construction", "builders", "company", "group", "brothers", "bros"].includes(w));
  const said = word(saidName);
  const byName = said.length ? custs.filter((c: any) => word(c.name).some(w => said.includes(w))) : [];
  return byName.length === 1 ? byName[0] : null;
}
// "Not ours" still takes his label off, so that one email is not asked about again.
// A successful import does NOT. His label stays. The Gmail message id is what stops a second import.
async function unlabel(msgId: string, labelId: string) {
  try { await gmailPost(`messages/${msgId}/modify`, { removeLabelIds: [labelId] }); return true; } catch (e) { return false; }
}
// One row per message per kind. A later run does not insert another, and dismissing it does not bring it back.
async function noteOnce(sql: any, messageId: string, kind: string, reason: string, jobId: number | null) {
  const [have] = norm(await sql`SELECT id FROM mail_import_log WHERE message_id = ${messageId} AND kind = ${kind}`);
  if (have) return;
  await sql`INSERT INTO mail_import_log (message_id, kind, reason, job_id) VALUES (${messageId}, ${kind}, ${reason}, ${jobId})`;
}
// Adds "CRM imported" with the gmail.modify scope already on the connection. A read-only token skips it.
// Never asks for a new permission, and never removes his !SMS label.
async function markImported(msgId: string) {
  try {
    const t = await gmailToken();
    if (!/gmail\.modify/.test(String(t.scope || ""))) return "CRM imported label skipped — this Gmail connection is read-only. No new permission was requested.";
    const have: any[] = (await gmail("labels")).labels || [];
    let l = have.find((x: any) => String(x.name).toLowerCase() === "crm imported");
    if (!l) l = await gmailPost("labels", { name: "CRM imported", labelListVisibility: "labelShow", messageListVisibility: "show" });
    if (!l?.id) return "CRM imported label was not created";
    await gmailPost(`messages/${msgId}/modify`, { addLabelIds: [l.id] });
    return "";
  } catch (e: any) { return "CRM imported label was not added — " + String(e?.message || e); }
}
// Newest mail in one label, up to four pages. Mail that already wears "CRM imported" is left out of the
// query so a pile of filed mail cannot hide a new one. If that label does not exist, the query is
// limited to 60 days and the caller drops message ids already on the book.
async function listLabeled(labelId: string, excludeCrm: boolean) {
  const out: any[] = [];
  let page = "";
  const q = excludeCrm ? "-label:crm-imported" : "newer_than:60d";
  for (let p = 0; p < 4; p++) {
    const list: any = await gmail(`messages?labelIds=${encodeURIComponent(labelId)}&maxResults=25&q=${encodeURIComponent(q)}${page ? `&pageToken=${encodeURIComponent(page)}` : ""}`);
    for (const m of list.messages || []) out.push(m);
    page = list.nextPageToken || "";
    if (!page) break;
  }
  return out;
}
// Mail that already has "CRM imported" is missing from the poll above. This is one page of the last
// 14 days that still wears both that label and one SMS label, so a second SMS label can be flagged.
async function listRelabeled(labelId: string) {
  const list: any = await gmail(`messages?labelIds=${encodeURIComponent(labelId)}&maxResults=25&q=${encodeURIComponent("label:crm-imported newer_than:14d")}`);
  return list.messages || [];
}
// A reply on a thread already filed in the last 60 days. One new message, no Claude, no second ticket.
// A label whose type disagrees with the ticket already on that thread is listed, not filed.
async function takeThreadFollow(sql: any, labelIds: Record<string, string>) {
  const rows = norm(await sql`SELECT mi.thread_id, mi.job_id, j.tag
    FROM mail_items mi JOIN jobs j ON j.id = mi.job_id
    WHERE mi.state = 'filed' AND mi.job_id IS NOT NULL AND mi.thread_id IS NOT NULL AND mi.thread_id <> ''
      AND mi.sent_at > NOW() - INTERVAL '60 days'
    ORDER BY mi.sent_at DESC NULLS LAST LIMIT 40`);
  const threads: any[] = [];
  const seenT = new Set<string>();
  for (const r of rows) { if (seenT.has(r.thread_id)) continue; seenT.add(r.thread_id); threads.push(r); }
  if (!threads.length) return null;
  const store = getStore({ name: "mail-labels", consistency: "strong" });
  let cursor = 0;
  try { cursor = Number((await store.get("thread-scan", { type: "json" }))?.i || 0); } catch { cursor = 0; }
  const picks = [threads[0]];
  if (threads.length > 1) picks.push(threads[Math.abs(cursor) % threads.length]);
  try { await store.setJSON("thread-scan", { i: cursor + 1 }); } catch { /* the next run starts again at the newest */ }
  const idToTag: Record<string, string> = {};
  for (const [name, lid] of Object.entries(labelIds)) if (lid) idToTag[lid] = MAIL_LABELS[name];
  let hit: any = null;
  for (const t of picks) {
    let th: any;
    try { th = await gmail(`threads/${encodeURIComponent(t.thread_id)}?format=minimal`); } catch { continue; }
    for (const m of th.messages || []) {
      const [have] = norm(await sql`SELECT id FROM mail_items WHERE message_id = ${m.id}`);
      if (have) continue;
      const tags = [...new Set((m.labelIds || []).map((lid: string) => idToTag[lid]).filter(Boolean))];
      hit = { threadId: t.thread_id, jobId: Number(t.job_id), jobTag: t.tag, messageId: m.id, conflict: tags.find((tag: string) => tag !== t.tag) || "" };
      break;
    }
    if (hit) break;
  }
  if (!hit) return null;
  const [job] = norm(await sql`${JOB_COLS(sql)} WHERE j.id = ${hit.jobId}`);
  if (!job) return null;
  const msg = await gmail(`messages/${hit.messageId}?format=full`);
  const subject = headerOf(msg, "Subject"), from = headerOf(msg, "From");
  const when = new Date(Number(msg.internalDate || Date.now())).toISOString();
  const atts = attachmentsOf(msg.payload);
  if (hit.conflict) {
    const name = Object.keys(MAIL_LABELS).find(n => MAIL_LABELS[n] === hit.conflict) || hit.conflict;
    const q = `Import problem — ${name} does not match the ${job.tag} ticket already on this thread (${M.ticketName(job)}). Not filed.`;
    const [row] = norm(await sql`INSERT INTO mail_items (message_id, from_addr, subject, sent_at, snippet, job_id, state, what, attachments, thread_id, label_kept)
      VALUES (${hit.messageId}, ${from}, ${subject}, ${when}, ${(msg.snippet || "").slice(0, 400)}, ${job.id}, 'needs_you', ${q}, ${atts.length}, ${hit.threadId}, TRUE)
      ON CONFLICT (message_id) DO NOTHING RETURNING *`);
    return { done: row || { state: "needs_you", what: q, message_id: hit.messageId, job_id: job.id }, left: 1, reader: "thread" };
  }
  await fileEmail(sql, job.id, hit.messageId, subject, when);
  for (const a of atts) await fileAttachment(sql, job.id, hit.messageId, a);
  await store.setJSON(`thread/${hit.threadId}`, { job_id: job.id });
  const what = `Same thread → filed on ${M.ticketName(job)} · email + ${atts.length} file${atts.length === 1 ? "" : "s"}`;
  const [row] = norm(await sql`INSERT INTO mail_items (message_id, from_addr, subject, sent_at, snippet, job_id, state, what, attachments, thread_id, label_kept)
    VALUES (${hit.messageId}, ${from}, ${subject}, ${when}, ${(msg.snippet || "").slice(0, 400)}, ${job.id}, 'filed', ${what}, ${atts.length}, ${hit.threadId}, TRUE)
    ON CONFLICT (message_id) DO NOTHING RETURNING *`);
  const why = await markImported(hit.messageId);
  if (why) await noteOnce(sql, hit.messageId, "crm-label", why, job.id);
  return { done: row || { state: "filed", what, message_id: hit.messageId, job_id: job.id }, left: 1, reader: "thread" };
}

// ================= SUPPLY INVOICES OUT OF HIS EMAIL =================
// Every supply-house bill since 1/1/2026: vendor, number, date, total, the lines it can read, the PDF attached.
// It never guesses whose job it is — what it can't place, he places.
const PDF_RE = /\.pdf$/i;
function pdfText(buf: Buffer) {
  // The words out of a PDF, in reading order. Enough to read a supply invoice; not a renderer.
  const raw = buf.toString("latin1");
  const out: string[] = [];
  for (const m of raw.matchAll(/stream\r?\n([\s\S]*?)endstream/g)) {
    let chunk = m[1];
    try { chunk = zlib.inflateSync(Buffer.from(chunk, "latin1")).toString("latin1"); } catch { /* not compressed, or not ours to read */ }
    for (const t of chunk.matchAll(/\((?:\\.|[^()\\])*\)/g)) out.push(t[0].slice(1, -1).replace(/\\([()\\])/g, "$1"));
  }
  const text = out.join(" ").replace(/\s+/g, " ");
  // ONE LETTER AT A TIME (10/26/26, TX First Rentals / Billtrust): some bills print every letter as its own piece, so
  // the words came out "I n v o i c e" and nothing on the bill could be read — the file name became the invoice #.
  // When most pieces are single letters, put the letters back together: a sideways move stays in the word, a new line breaks it.
  const pieces = out.filter((t) => t.trim());
  if (pieces.length < 40 || pieces.filter((t) => t.length === 1).length / pieces.length < 0.6) return text;
  let joined = "";
  for (const m of raw.matchAll(/stream\r?\n([\s\S]*?)endstream/g)) {
    let chunk = m[1];
    try { chunk = zlib.inflateSync(Buffer.from(chunk, "latin1")).toString("latin1"); } catch { /* not compressed */ }
    for (const bt of chunk.matchAll(/\bBT\b([\s\S]*?)\bET\b/g)) {
      for (const op of bt[1].matchAll(/\((?:\\.|[^()\\])*\)\s*Tj|\[(?:[^\]\\]|\\.)*\]\s*TJ|(-?[\d.]+)\s+(-?[\d.]+)\s+T[dD]|T\*|[\d.\s-]+Tm/g)) {
        const x = op[0];
        if (/Tj$/.test(x)) joined += x.slice(1, x.lastIndexOf(")")).replace(/\\([()\\])/g, "$1");
        else if (/TJ$/.test(x)) { for (const p of x.matchAll(/\((?:\\.|[^()\\])*\)|-?[\d.]+/g)) joined += p[0][0] === "(" ? p[0].slice(1, -1).replace(/\\([()\\])/g, "$1") : (Number(p[0]) < -200 ? " " : ""); }
        else if (/T[dD]$/.test(x)) { if (Math.abs(Number(op[2])) > 0.5) joined += " | "; }
        else joined += " | ";
      }
      joined += " | ";
    }
  }
  return joined.replace(/\s+/g, " ");
}
const num = (s: string) => Number(String(s).replace(/[$,]/g, ""));
function readInvoiceText(text: string) {
  // rental bills (TX First Rentals) carry no invoice # — the contract # with its billing number is the invoice # ("1693615-0002")
  const number = (text.match(/invoice\s*(?:no\.?|number|#)\s*:?\s*([A-Z0-9][A-Z0-9\-\/]{3,})/i) || [])[1]
    || (text.match(/contract\s*#\s*:?\s*(\d{4,}-\d{1,6})/i) || [])[1] || "";
  const dm = text.match(/inv(?:oice|\.)?\s*date\s*:?\s*(\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4})/i) || text.match(/(\d{1,2}\/\d{1,2}\/\d{2,4})/);
  let inv_date = "";
  if (dm) {
    const [mo, d, y] = dm[1].split(/[\/\-]/).map(Number);
    const yy = y < 100 ? 2000 + y : y;
    inv_date = `${yy}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  }
  const totals = [...text.matchAll(/(?:invoice\s+total|total\s+due|total\s+amt|amount\s+due|balance\s+due|total)\s*:?\s*\$?\s*([\d,]+\.\d{2})/gi)].map(x => num(x[1]));
  const amount = totals.length ? totals[totals.length - 1] : 0;
  const due = text.match(/due\s*date\s*:?\s*(\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4})/i);
  let due_date: string | null = null;
  if (due) { const [mo, d, y] = due[1].split(/[\/\-]/).map(Number); const yy = y < 100 ? 2000 + y : y; due_date = `${yy}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`; }
  // a "P.O. BOX" mailing address is never a PO (10/26/26: TX First Rentals' PO came out "BOX 207916 SAN ANTONI");
  // a rental bill's job is its "Job Location" — the address he types to put it on the job
  const po = ((text.match(/job\s*location\s*:?\s*\|?\s*([^|]{4,40}?)\s*\|/i) || [])[1]
    || (text.match(/\b(?:p\.?o\.?|purchase order|job)\s*(?:no\.?|number|#)?\s*:?\s*(?!box\b)([A-Z0-9][A-Z0-9\- ]{2,20})/i) || [])[1] || "").trim();
  // lines: qty · unit · what it is · price · total, in the order supply houses print them
  const lines: any[] = [];
  const LINE = /(\d+(?:\.\d+)?)\s+(EA|EACH|BD|BDL|BX|CS|GA|LF|PC|PCS|RL|SQ|SH|TU|BAG|BKT|PL)\s+([A-Za-z0-9][^$]{4,60}?)\s+\$?([\d,]+\.\d{2})\s+\$?([\d,]+\.\d{2})/gi;
  for (const m of text.matchAll(LINE)) {
    lines.push({ sku: "", description: m[3].trim(), qty: num(m[1]), unit: m[2].toUpperCase(), unit_price: num(m[4]), line_total: num(m[5]) });
    if (lines.length >= 60) break;
  }
  return { number, inv_date, due_date, amount, po, lines };
}

// QB TOTAL WINS (10/6/26, his rule): every invoice total on a ticket is what QuickBooks says — what the customer was sent.
// Change a price in QuickBooks and the ticket, Invoicing and AR all follow. Runs when a ticket, Invoicing or AR is opened.
async function syncQbTotals(sql: any, jobId: number | null) {
  try {
    const rows = norm(jobId
      ? await sql`SELECT id, qb_id, amount, kind, number, sent_at, paid_at FROM invoices WHERE job_id = ${jobId} AND qb_id IS NOT NULL AND qb_id <> ''`
      : await sql`SELECT id, qb_id, amount, kind, number, sent_at, paid_at FROM invoices WHERE paid_at IS NULL AND qb_id IS NOT NULL AND qb_id <> ''`);
    const ids = [...new Set(rows.map((r: any) => String(r.qb_id)))] as string[];
    const tot: Record<string, number> = {}, txn: Record<string, string> = {};
    for (let k = 0; k < ids.length; k += 100) {
      const got: any = await qbQuery(`SELECT Id, TotalAmt, TxnDate FROM Invoice WHERE Id IN (${ids.slice(k, k + 100).map((x) => "'" + x + "'").join(",")}) MAXRESULTS 1000`);
      for (const q of (got.Invoice || [])) { tot[String(q.Id)] = Math.round(Number(q.TotalAmt) * 100) / 100; txn[String(q.Id)] = String(q.TxnDate || ""); }
    }
    for (const r of rows) {
      const t = tot[String(r.qb_id)];
      if (t !== undefined && Math.abs(t - Number(r.amount)) > 0.004) await sql`UPDATE invoices SET amount = ${t} WHERE id = ${r.id}`;
    }
    await unsentOutOfAR(sql, rows, txn);
  } catch (e) { /* QuickBooks unreachable: leave the ticket as it is, try again next open */ }
}
// NOT SENT = NOT IN AR (10/9/26, his rule): AR "today" means sent. A real invoice dated today-or-earlier in QuickBooks
// that the app never marked sent goes BACKWARDS: if his Gmail shows it went out (invoice # in a sent subject) it is marked
// sent on that day; if not, it is moved back to tomorrow so it drops out of AR and sits on Invoicing as "not sent".
// Runs every time AR, Invoicing or a ticket opens.
// ONE place that finds his sent invoice email (10/20/26): the invoice # in the SUBJECT or in an ATTACHMENT name
// ("Invoice 4914.pdf") — a reply on an old thread ("Re: Allen primary Roof") still counts as sent.
function sentInvoiceQuery(num: string) { return `in:sent {subject:"${num}" filename:"${num}"}`; }
// The day an email went out, in Central time.
const sentDayOf = (msg: any) => new Date(Number(msg?.internalDate || Date.now()) - 5 * 3600 * 1000).toISOString().slice(0, 10);
// BUILT ONCE (10/22/26): his sent invoice email by invoice # — Mark sent and the page-open sync both use this. Throws if Gmail can't be read.
async function findSentByNumber(num: string, format: "full" | "minimal" = "full") {
  if (!num) return null;
  const hit = await gmail(`messages?q=${encodeURIComponent(sentInvoiceQuery(num))}&maxResults=1`);
  return hit?.messages?.length ? await gmail(`messages/${hit.messages[0].id}?format=${format}`) : null;
}
// BUILT ONCE (10/22/26): the sent email + every attachment go in the job file, once (a re-mark never files it twice). Returns files filed.
async function fileSentEmail(sql: any, jobId: number, msg: any, num: string, day: string) {
  const [had] = norm(await sql`SELECT job_id FROM mail_items WHERE message_id = ${msg.id}`);
  if (had && Number(had.job_id) === Number(jobId)) return 0;
  const subject = headerOf(msg, "Subject");
  const atts = attachmentsOf(msg.payload);
  await fileEmail(sql, jobId, msg.id, subject, day);
  for (const a of atts) await fileAttachment(sql, jobId, msg.id, a);
  await sql`INSERT INTO mail_items (message_id, from_addr, subject, sent_at, snippet, job_id, state, what, attachments)
    VALUES (${msg.id}, ${headerOf(msg, "From")}, ${subject}, ${day}, ${(msg.snippet || "").slice(0, 400)}, ${jobId}, 'filed', ${`Sent ${num} → email + ${atts.length} file${atts.length === 1 ? "" : "s"} filed`}, ${atts.length})
    ON CONFLICT (message_id) DO UPDATE SET job_id = EXCLUDED.job_id, state = EXCLUDED.state, what = EXCLUDED.what, attachments = EXCLUDED.attachments`;
  return atts.length;
}
// BUILT ONCE (10/22/26): one invoice's total as QuickBooks has it (by QuickBooks id, else by invoice #). null if not found.
async function qbTotalOf(qbId: string, num: string) {
  const got: any = qbId ? await qbQuery(`SELECT Id, TotalAmt FROM Invoice WHERE Id = '${qEsc(qbId)}'`)
    : (num ? await qbQuery(`SELECT Id, TotalAmt FROM Invoice WHERE DocNumber = '${qEsc(num)}'`) : {});
  const q = (got.Invoice || [])[0];
  return q ? Math.round(Number(q.TotalAmt) * 100) / 100 : null;
}

// FIND WHAT WAS SENT BY THE ADDRESS (10/21/26, 2264 Vantage): he emails "2264 Vantage - Invoice" with "Invoice 4920.pdf"
// attached. If the app's invoice has no number, no QuickBooks link, or $0, it can't search by number — so it searches his
// SENT mail by the ticket's address, reads the invoice # off the subject or attachment name, and pulls that invoice's
// total from QuickBooks. He never has to go look up what he billed and type it in.
const addrKeyOf = (job: any) => String(job?.address || "").trim().toLowerCase().split(/[\s,.#]+/).filter(Boolean).slice(0, 2).join(" ");
async function findSentByAddress(sql: any, job: any, after: string | null, tr: string[] = []) {
  const key = addrKeyOf(job);
  if (!key || !/^\d/.test(key)) return null;
  const since = after ? `after:${String(after).slice(0, 10).replace(/-/g, "/")} ` : "";
  const hit = await gmail(`messages?q=${encodeURIComponent(`in:sent ${since}subject:(${key}) {subject:invoice subject:draw filename:invoice}`)}&maxResults=5`);
  tr.push(`gmail hits: ${(hit?.messages || []).length}`);
  for (const h of (hit?.messages || [])) {
    const msg = await gmail(`messages/${h.id}?format=full`);
    const names = [headerOf(msg, "Subject"), ...attachmentsOf(msg.payload).map((a: any) => String(a.name || ""))];
    const nums = [...new Set(names.flatMap((s: string) => [...s.matchAll(/(?:invoice|draw)\s*#?\s*(\d{3,6})/gi)].map((x) => x[1])))];
    tr.push(`msg ${h.id}: names=${JSON.stringify(names)} nums=${JSON.stringify(nums)}`);
    for (const n of nums) {
      const q = ((await qbQuery(`SELECT Id, DocNumber, TotalAmt, CustomerRef FROM Invoice WHERE DocNumber = '${qEsc(n)}'`)).Invoice || [])[0];
      tr.push(`qb ${n}: ${q ? q.Id + ' ' + q.CustomerRef?.name + ' ' + q.TotalAmt : 'none'}`);
      if (!q) continue;
      const [used] = norm(await sql`SELECT 1 FROM invoices WHERE qb_id = ${String(q.Id)} AND (sent_at IS NOT NULL OR paid_at IS NOT NULL)`);
      if (used) tr.push('already used');
      if (used) continue;   // an invoice already filed as sent on some ticket is never taken twice
      const cust = String(q.CustomerRef?.name || "").toLowerCase().replace(/[,.#]/g, " ").replace(/\s+/g, " ");
      if (!cust.includes(key)) continue;   // a number that belongs to another job is never taken
      return { msg, number: String(q.DocNumber), qb_id: String(q.Id), amount: Math.round(Number(q.TotalAmt) * 100) / 100, day: sentDayOf(msg) };
    }
  }
  return null;
}
// Put the found invoice on the ticket: an unlinked row becomes it; a row tied to a different QuickBooks invoice is the
// duplicate (dropDuplicates files its PDF and takes it out). Then the email + attachments go in the job file → AR.
async function linkSentInvoice(sql: any, inv: any, f: any) {
  const [taken] = norm(await sql`SELECT id, job_id FROM invoices WHERE qb_id = ${f.qb_id} AND id <> ${inv.id || 0}`);
  let row: any;
  if (taken) {
    if (Number(taken.job_id) !== Number(inv.job_id)) return null;
    [row] = norm(await sql`UPDATE invoices SET number = ${f.number}, amount = ${f.amount}, sent_at = COALESCE(sent_at, ${f.day}::date), inv_date = ${f.day}::date WHERE id = ${taken.id} RETURNING *`);
  } else if (!inv.id) {
    // done ticket with NO invoice row in the app at all (2264 Vantage, 10/22/26): the invoice he sent becomes its bill
    [row] = norm(await sql`INSERT INTO invoices (job_id, kind, number, amount, qb_id, inv_date, sent_at)
      VALUES (${inv.job_id}, 'real', ${f.number}, ${f.amount}, ${f.qb_id}, ${f.day}::date, ${f.day}::date) RETURNING *`);
  } else if (!inv.qb_id || String(inv.qb_id) === f.qb_id) {
    [row] = norm(await sql`UPDATE invoices SET number = ${f.number}, qb_id = ${f.qb_id}, amount = ${f.amount}, sent_at = ${f.day}::date, inv_date = ${f.day}::date WHERE id = ${inv.id} RETURNING *`);
  } else {
    [row] = norm(await sql`INSERT INTO invoices (job_id, kind, name, number, amount, qb_id, memo, scope, work_date, inv_date, sent_at, covers_through)
      VALUES (${inv.job_id}, ${inv.kind}, ${inv.name || ""}, ${f.number}, ${f.amount}, ${f.qb_id}, ${inv.memo || ""}, ${inv.scope || ""}, ${inv.work_date || null}, ${f.day}::date, ${f.day}::date, ${inv.covers_through || null}) RETURNING *`);
    await sql`UPDATE invoices SET zeroed_by = ${row.id} WHERE zeroed_by = ${inv.id}`;
  }
  await fileSentEmail(sql, inv.job_id, f.msg, f.number, f.day);
  try { await dropDuplicates(sql, row); } catch { /* the duplicate stays until the next pass */ }
  try { await qbSetDate(f.qb_id, f.day); } catch { /* date syncs next pass */ }
  return row;
}
// Runs when Invoicing, AR or a ticket opens: every unsent bill on a finished ticket that the number search can't settle.
async function linkUnsentByAddress(sql: any, jobId: number | null) {
  try {
    const rows = norm(jobId
      ? await sql`SELECT i.*, p.address, j.done_at FROM invoices i JOIN jobs j ON j.id = i.job_id JOIN properties p ON p.id = j.property_id WHERE i.job_id = ${jobId}
          AND i.kind IN ('real','draw') AND i.sent_at IS NULL AND i.paid_at IS NULL AND (COALESCE(i.qb_id,'') = '' OR COALESCE(i.number,'') = '' OR i.amount <= 0)`
      : await sql`SELECT i.*, p.address, j.done_at FROM invoices i JOIN jobs j ON j.id = i.job_id JOIN properties p ON p.id = j.property_id WHERE j.done_at IS NOT NULL
          AND i.kind IN ('real','draw') AND i.sent_at IS NULL AND i.paid_at IS NULL AND (COALESCE(i.qb_id,'') = '' OR COALESCE(i.number,'') = '' OR i.amount <= 0)`);
    // done tickets with no bill at all — the app never wrote one (no labor, no price), but he billed it from QuickBooks himself
    const bare = norm(jobId
      ? await sql`SELECT NULL::int AS id, j.id AS job_id, p.address, j.done_at FROM jobs j JOIN properties p ON p.id = j.property_id WHERE j.id = ${jobId} AND j.done_at IS NOT NULL AND j.tag <> 'BID'
          AND NOT EXISTS (SELECT 1 FROM invoices i WHERE i.job_id = j.id AND i.kind IN ('real','draw'))`
      : await sql`SELECT NULL::int AS id, j.id AS job_id, p.address, j.done_at FROM jobs j JOIN properties p ON p.id = j.property_id WHERE j.done_at IS NOT NULL AND j.tag <> 'BID' AND j.done_at >= ${M.addDays(today(), -90)}::date
          AND NOT EXISTS (SELECT 1 FROM invoices i WHERE i.job_id = j.id AND i.kind IN ('real','draw'))`);
    rows.push(...bare);
    for (const r of rows) {
      try {
        const from = r.done_at || r.created_at;
        const f = await findSentByAddress(sql, r, from ? M.addDays(String(from).slice(0, 10), -3) : null);
        if (f) await linkSentInvoice(sql, r, f);
      } catch { /* Gmail or QuickBooks unreachable: change nothing, try next open */ }
    }
  } catch { /* leave it as it is */ }
}

// BUILT ONCE (10/22/26): the ONE rule for an unsent real invoice whose date has come due. Gmail shows it went out → marked sent
// that day. Otherwise → re-dated 2 days out (rule 5) in the app AND in QuickBooks, so it stays off AR and on Invoicing.
async function settleUnsent(sql: any, r: any) {
  let sentDay = "";
  try { const msg = await findSentByNumber(String(r.number || "").trim(), "minimal"); if (msg) sentDay = sentDayOf(msg); }
  catch { return; }   // can't see Gmail → change nothing
  // 11/5/26: found sent → mark it sent. Not found → leave it alone. Never re-date anything (app or QuickBooks).
  if (sentDay) await sql`UPDATE invoices SET sent_at = ${sentDay}, inv_date = ${sentDay}::date WHERE id = ${r.id}`;
}
async function unsentOutOfAR(sql: any, rows: any[], txn: Record<string, string>) {
  const tday = today();
  for (const r of rows) {
    if (r.kind !== "real" || r.sent_at || r.paid_at) continue;
    const d = txn[String(r.qb_id)];
    if (!d || d > tday) continue;
    await settleUnsent(sql, r);
  }
}

// The Gmail timer (labels.mts) calls workInner directly, so it never needs the lock.
export default async function handler(req: Request) {
  const locked = gate(req); if (locked) return locked;
  return workInner(req);
}

export async function workInner(req: Request) {
  const db = getDatabase();
  const sql = db.sql;
  const url = new URL(req.url);
  const [kind, idRaw, action] = url.pathname.replace(/^\/w\/?/, "").split("/").filter(Boolean);
  const id = idRaw && /^\d+$/.test(idRaw) ? Number(idRaw) : null;
  const m = req.method;
  const body = async () => { try { return await req.json(); } catch { return {}; } };
  // GET /w/sent-lookup/:jobId — read-only: what the address search finds in his sent mail for this ticket, or why it can't.
  if (m === "GET" && kind === "sent-lookup" && id) {
    try {
      const [jb] = norm(await sql`SELECT j.id, p.address, j.done_at FROM jobs j JOIN properties p ON p.id = j.property_id WHERE j.id = ${id}`);
      const from = jb?.done_at;
      const tr: string[] = [];
      const f = await findSentByAddress(sql, jb, from ? M.addDays(String(from).slice(0, 10), -3) : null, tr);
      return json({ trace: tr, job: jb, key: addrKeyOf(jb), found: f ? { number: f.number, qb_id: f.qb_id, amount: f.amount, day: f.day, subject: headerOf(f.msg, "Subject") } : null });
    } catch (e: any) { return json({ error: String(e?.stack || e) }); }
  }
  if (m === "GET" && (kind === "invoicing" || (kind === "job" && id))) { await linkUnsentByAddress(sql, kind === "job" ? id : null); await syncQbTotals(sql, kind === "job" ? id : null); }

  // TALK (10/4/26): reads what he said, returns what it WOULD do. Writes nothing.
  if (kind === "talk" && m === "POST") {
    const b = await body();
    const said = String(b.text || "").trim();
    if (!said) return refuse("Say something first.");
    const tickets = norm(await sql`${JOB_COLS(sql)} WHERE j.tag = ANY(${["R", "WT", "TC", "CO", "UC", "JC"]}::text[]) AND j.tabled_at IS NULL
      AND (j.done_at IS NULL OR j.done_at >= ${M.addDays(today(), -14)}) ORDER BY j.id DESC`);
    try {
      const r = await claudeTalk(said, String(b.draft || ""), tickets, b.job_id ? Number(b.job_id) : null);
      const t = tickets.find((x: any) => x.id === Number(r.job_id)) || null;
      return json({ job_id: t ? t.id : null, ticket: t ? `${t.tag} - ${t.title || ""} · ${t.address}${t.city ? ", " + t.city : ""} (${t.customer_name})` : "",
        already_done: !!(t && t.done_at), scope: String(r.scope || ""), check_scope: !!r.check_scope, mark_done: !!r.mark_done,
        question: t ? "" : String(r.question || "Which job? Say the address.") });
    } catch (e: any) { return refuse(String(e?.message || e)); }
  }
  const loadJob = async (jid: number) => (await sql`${JOB_COLS(sql)} WHERE j.id = ${jid}`)[0];
  const shareRowsFor = async (dates: string[]) => {
    if (!dates.length) return { stops: [], crewDays: [] };
    const stops = await sql`SELECT * FROM stops WHERE work_date = ANY(${dates}::date[]) ORDER BY seq NULLS LAST, id`;   // seq = his order inside a day (drag, 10/1/26)
    const crewDays = await sql`SELECT * FROM crew_days WHERE work_date = ANY(${dates}::date[])`;
    return norm({ stops, crewDays });
  };
  // Calendar day as YYYY-MM-DD. A DATE at UTC midnight must not slip to the day before in Central time.
  const ymd = (v: any) => {
    if (v == null || v === "") return "";
    if (v instanceof Date) {
      if (v.getUTCHours() === 0 && v.getUTCMinutes() === 0 && v.getUTCSeconds() === 0) return v.toISOString().slice(0, 10);
      return new Date(v.getTime() - v.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
    }
    return String(v).slice(0, 10);
  };
  // A day already Zelled must not have its split rewritten — that would change a paid amount, and a moved stop could be paid again.
  const paidSplitMessage = async (q: (text: string, vals?: any[]) => Promise<any[]>, date: any, crewId: number) => {
    const rows = await q(`SELECT sp.pay_to FROM stops s JOIN crew c ON c.id = s.crew_id
      JOIN sub_paid sp ON sp.paid AND sp.work_date = s.work_date AND sp.job_id = s.job_id AND sp.pay_to = COALESCE(c.pay_to, '')
      WHERE s.work_date = $1::date AND s.crew_id = $2 LIMIT 1`, [ymd(date), Number(crewId)]);
    return rows.length ? `That pay is already marked paid to ${rows[0].pay_to} — un-tap paid first. Nothing was changed.` : "";
  };
  // Write a man's day back to 100 after a job is added or taken off. Same connection as the caller's transaction.
  // Blank days are left blank (rebalancePcts returns null) so an untouched day is never rewritten.
  // An even split is stored as NULL. A paid day is refused instead of rewritten.
  const applyRebalance = async (q: (text: string, vals?: any[]) => Promise<any[]>, date: any, crewId: number) => {
    const rows = await q(`SELECT id, pct FROM stops WHERE work_date = $1::date AND crew_id = $2 ORDER BY seq NULLS LAST, id`, [ymd(date), Number(crewId)]);
    const fix = M.rebalancePcts(rows.map((r: any) => ({ key: r.id, pct: r.pct })));
    if (!fix) return;
    const paid = await paidSplitMessage(q, date, crewId);
    if (paid) { const err: any = new Error(paid); err.paidSplit = true; throw err; }
    for (const r of rows) await q(`UPDATE stops SET pct = $1 WHERE id = $2`, [fix[r.id] == null ? null : fix[r.id], r.id]);
  };
  // What each ticket has cost so far: labor shares + supply lines applied to it.
  const costFor = async (ids: number[]) => {
    const out: Record<number, number> = {};
    if (!ids.length) return out;
    const dates = norm(await sql`SELECT DISTINCT work_date FROM stops WHERE job_id = ANY(${ids}::int[])`).map((r: any) => r.work_date);
    const { stops, crewDays } = await shareRowsFor(dates);
    const crew = norm(await sql`SELECT * FROM crew`);
    for (const x of M.stopShares({ stops, crew, crewDays })) if (ids.includes(x.job_id)) out[x.job_id] = M.round2((out[x.job_id] || 0) + x.cost);
    for (const l of norm(await sql`SELECT job_id, SUM(line_total) AS t FROM supply_lines WHERE job_id = ANY(${ids}::int[]) GROUP BY job_id`)) out[l.job_id] = M.round2((out[l.job_id] || 0) + Number(l.t));
    return out;
  };

  const owedList = async () => {
      const greens = norm(await sql`SELECT work_date FROM green_days WHERE green`).map((g: any) => g.work_date);
      // 11/4/26: days greened after QuickBooks moved to Daily Payroll are never "owed" here — the sheet handles them.
      if (!APP_GREEN_SENDS_QB) greens.splice(0, greens.length, ...greens.filter((d: string) => String(d).slice(0, 10) < "2026-11-04"));
      const { stops, crewDays } = await shareRowsFor(greens);
      const crew = norm(await sql`SELECT * FROM crew`);
      const shares = M.stopShares({ stops, crew, crewDays });
      const jobIds = [...new Set(shares.map((s: any) => s.job_id))];
      const owedJobs = jobIds.length ? norm(await sql`${JOB_COLS(sql)} WHERE j.id = ANY(${jobIds}::int[])`) : [];
      const seats = jobIds.length ? norm(await sql`SELECT job_id, work_date, amount, days FROM invoices WHERE kind = 'placeholder' AND job_id = ANY(${jobIds}::int[])`) : [];
      const covers = jobIds.length ? norm(await sql`SELECT job_id, covers_through FROM invoices WHERE kind = 'real' AND covers_through IS NOT NULL AND job_id = ANY(${jobIds}::int[])`) : [];
      const mat = jobIds.length ? norm(await sql`SELECT l.job_id, l.line_total, s.inv_date FROM supply_lines l JOIN supply_invoices s ON s.id = l.invoice_id
        WHERE l.job_id = ANY(${jobIds}::int[]) AND s.inv_date = ANY(${greens}::date[]) AND NOT EXISTS (SELECT 1 FROM supply_qb q WHERE q.invoice_id = l.invoice_id AND q.job_id = l.job_id AND q.amount > 0)`) : [];
      const owed: any[] = [];
      for (const j of owedJobs) {
        if (!M.canPlaceholder(j.tag) || j.no_charge || j.tabled_at) continue;
        const days = [...new Set(shares.filter((s: any) => s.job_id === j.id).map((s: any) => s.work_date))].sort();
        for (const d of days) {
          if (seats.some((x: any) => x.job_id === j.id && dayMap(x)[d] != null)) continue; // that day is already on one of this ticket's placeholders (10/7/26)
          if (covers.some((x: any) => x.job_id === j.id && x.covers_through >= d)) continue;   // a real invoice already covers that day
          const lines = shares.filter((s: any) => s.job_id === j.id && s.work_date === d);
          const labor = lines.map((s: any) => ({ ...M.billLabor(s), man: s.shows_as }));
          const matCost = mat.filter((x: any) => x.job_id === j.id && x.inv_date === d).reduce((a: number, x: any) => a + Number(x.line_total), 0);
          const priced = labor.every((l: any) => l.amount != null);
          const suggested = priced ? M.round2(labor.reduce((a: number, l: any) => a + l.amount, 0) + M.billMaterial(matCost, j.tag)) : null;
          owed.push({ job: j, work_date: d, labor, material_cost: M.round2(matCost), suggested });
        }
      }
      return { owed, greens, shares, jobIds, owedJobs };
  };

  try {
    // ================= CREW =================
    if (kind === "crew") {
      if (m === "GET") return json(norm(await sql`SELECT * FROM crew ORDER BY sort_order NULLS LAST, id`));
      const b = await body();
      // NOTHING REFUSES TO SAVE. A man goes on the crew before his rate is settled; the rate reads $0
      // and the screen says so until he knows it.
      const kindV = b.boss_id ? "sub" : (b.kind === "sub" ? "sub" : "employee");
      const rate = Number(b.day_rate);
      const vals = [String(b.name || "").trim(), kindV, rate >= 0 ? rate : 0, (b.pay_to || "").trim(), b.boss_id ? Number(b.boss_id) : null, b.active !== false];
      if (m === "POST") {
        const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM crew WHERE boss_id IS NULL`;
        const color = vals[4] ? "" : M.CREW_COLORS[n % M.CREW_COLORS.length];
        return json(norm((await sql`INSERT INTO crew (name, kind, day_rate, pay_to, boss_id, active, sort_order, color)
          VALUES (${vals[0]}, ${vals[1]}, ${vals[2]}, ${vals[3]}, ${vals[4]}, ${vals[5]}, (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM crew), ${color}) RETURNING *`)[0]), 201);
      }
      if (m === "PUT" && id) {
        if (vals[4] === id) return refuse("A man can't work under himself.");
        return json(norm((await sql`UPDATE crew SET name=${vals[0]}, kind=${vals[1]}, day_rate=${vals[2]}, pay_to=${vals[3]},
          boss_id=${vals[4]}, active=${vals[5]} WHERE id=${id} RETURNING *`)[0]));
      }
    }

    // ================= CREW COLOR =================
    if (kind === "crew-color" && id && m === "PUT") {
      const b = await body();
      const color = String(b.color || "");
      if (color && !/^#[0-9a-fA-F]{6}$/.test(color)) return refuse("That isn't a color.");
      const [r] = await sql`UPDATE crew SET color = ${color} WHERE id = ${id} RETURNING *`;
      return json(norm(r));
    }

    // ================= SUBS (rebuilt from the old board's Subs page) =================
    if (kind === "subs") {
      if (m === "GET" && !id) {
        // every man who runs a sub crew has a sub page, named by his pay-to — same as the old board's Tenorio Roofing record
        const heads = norm(await sql`SELECT * FROM crew WHERE kind = 'sub' AND boss_id IS NULL AND id NOT IN (SELECT crew_id FROM subs WHERE crew_id IS NOT NULL)`);
        for (const h of heads) await sql`INSERT INTO subs (name, trade, crew_id) VALUES (${h.pay_to || h.name}, ${"crew labor — paid per job per day"}, ${h.id})`;
        const subs = norm(await sql`SELECT s.*,
            (SELECT COUNT(*)::int FROM supply_invoices i WHERE LOWER(i.house) = LOWER(s.name)) AS inv_count,
            (SELECT COALESCE(SUM(i.amount),0) FROM supply_invoices i WHERE LOWER(i.house) = LOWER(s.name)) AS inv_total,
            (SELECT COALESCE(SUM(pl.amount),0) FROM payment_lines pl JOIN payments p ON p.id = pl.payment_id JOIN supply_invoices i ON i.id = pl.invoice_id
               WHERE p.voided_at IS NULL AND LOWER(i.house) = LOWER(s.name)) AS paid_total
          FROM subs s
          -- a man put UNDER a sub after his own page was made (Chili under Jovani, 9/25) is paid on his boss's page — his own page stays off the list, or his days show twice
          WHERE NOT EXISTS (SELECT 1 FROM crew c WHERE c.id = s.crew_id AND c.boss_id IS NOT NULL)
          ORDER BY LOWER(s.name)`);
        return json(subs);
      }
      if (m === "GET" && id) {
        const [s] = norm(await sql`SELECT * FROM subs WHERE id = ${id}`);
        if (!s) return refuse("That sub doesn't exist.", 404);
        s.files = norm(await sql`SELECT id, name, size_bytes FROM files WHERE sub_id = ${id} AND complete ORDER BY created_at`);
        s.invoices = norm(await sql`SELECT i.*, (SELECT COALESCE(SUM(pl.amount),0) FROM payment_lines pl JOIN payments p ON p.id = pl.payment_id
            WHERE p.voided_at IS NULL AND pl.invoice_id = i.id) AS paid_sum
          FROM supply_invoices i WHERE LOWER(i.house) = LOWER(${s.name}) ORDER BY i.inv_date`);
        return json(s);
      }
      if (m === "POST" && !id) {
        const b = await body();
        const [r] = await sql`INSERT INTO subs (name, contact) VALUES (${String(b.name || "").trim()}, ${String(b.contact || "").trim()}) RETURNING *`;
        return json(norm(r), 201);
      }
      if (m === "PUT" && id && action === "field") {
        const b = await body();
        const allowed = ["contact", "phone", "email", "addr", "trade", "about", "name"];
        if (!allowed.includes(b.field)) return refuse("Unknown field.");
        const v = String(b.value ?? "");
        const q: Record<string, any> = {
          contact: () => sql`UPDATE subs SET contact = ${v} WHERE id = ${id} RETURNING *`,
          phone: () => sql`UPDATE subs SET phone = ${v} WHERE id = ${id} RETURNING *`,
          email: () => sql`UPDATE subs SET email = ${v} WHERE id = ${id} RETURNING *`,
          addr: () => sql`UPDATE subs SET addr = ${v} WHERE id = ${id} RETURNING *`,
          trade: () => sql`UPDATE subs SET trade = ${v} WHERE id = ${id} RETURNING *`,
          about: () => sql`UPDATE subs SET about = ${v} WHERE id = ${id} RETURNING *`,
          name: () => sql`UPDATE subs SET name = ${v.trim()} WHERE id = ${id} RETURNING *`,
        };
        const [r] = await q[b.field]();
        return json(norm(r));
      }
    }

    // ================= SUB PAY LEDGER (the old Tenorio Roofing page) =================
    if (kind === "pay-ledger" && m === "GET") {
      const boss = Number(url.searchParams.get("boss"));
      const crew = norm(await sql`SELECT * FROM crew WHERE id = ${boss} OR boss_id = ${boss} ORDER BY sort_order NULLS LAST, id`);
      const ids = crew.map((c: any) => c.id);
      const stops = ids.length ? norm(await sql`SELECT * FROM stops WHERE crew_id = ANY(${ids}::int[])`) : [];
      const crewDays = ids.length ? norm(await sql`SELECT * FROM crew_days WHERE crew_id = ANY(${ids}::int[])`) : [];
      const jobIds = [...new Set(stops.map((s: any) => s.job_id))];
      const jobs = jobIds.length ? norm(await sql`${JOB_COLS(sql)} WHERE j.id = ANY(${jobIds}::int[])`) : [];
      const head = crew.find((c: any) => c.id === boss);
      const payTo = head ? (head.pay_to || head.name) : "";
      const paid = norm(await sql`SELECT * FROM sub_paid WHERE pay_to = ${payTo} AND paid`);
      const actuals = norm(await sql`SELECT work_date, job_id, actual FROM sub_paid WHERE pay_to = ${payTo} AND actual IS NOT NULL`);
      return json({ crew, stops, crewDays, jobs, paid, actuals, pay_to: payTo, today: today() });
    }
    if (kind === "sub-actual" && m === "PUT") {
      // what he actually sent for one job one day — sub page only; blank puts the line back to the men's days
      const b = await body();
      if (!b.work_date || !b.job_id) return refuse("An actual-paid number is one job, one day — that one came in with no line behind it.", 400);
      const actual = b.actual === null || b.actual === "" ? null : Number(b.actual);
      if (actual !== null && !(actual >= 0)) return refuse("Actual paid has to be a number, 0 or more.");
      const [r] = await sql`INSERT INTO sub_paid (pay_to, work_date, job_id, paid, actual, changed_at) VALUES (${String(b.pay_to || "")}, ${b.work_date}, ${Number(b.job_id)}, false, ${actual}, NOW())
        ON CONFLICT (pay_to, work_date, job_id) DO UPDATE SET actual = EXCLUDED.actual, changed_at = NOW() RETURNING *`;
      return json(norm(r));
    }
    if (kind === "sub-paid" && m === "PUT") {
      const b = await body();
      // a paid mark IS one man, one day, one ticket — those three are the row itself, not fields on it
      if (!b.work_date || !b.job_id) return refuse("A paid mark is one man, one day, one ticket — that one came in with no cell behind it.", 400);
      const [r] = await sql`INSERT INTO sub_paid (pay_to, work_date, job_id, paid, changed_at) VALUES (${String(b.pay_to || "")}, ${b.work_date}, ${Number(b.job_id)}, ${!!b.paid}, NOW())
        ON CONFLICT (pay_to, work_date, job_id) DO UPDATE SET paid = EXCLUDED.paid, changed_at = NOW() RETURNING *`;
      return json(norm(r));
    }

    // ================= SHOP (9/28/26) =================
    // The Shop job file = customer "SMS Shop" → property "Shop". Its labor is read off the job cost sheet;
    // this only finds that job and keeps the WHY for each day. Shop is paid, never billed (it's a JC — green never bills a JC).
    if (kind === "shop") {
      const [shop] = norm(await sql`SELECT j.id FROM jobs j JOIN properties p ON p.id = j.property_id JOIN customers c ON c.id = p.customer_id
        WHERE c.name = 'SMS Shop' AND p.address = 'Shop' ORDER BY j.id LIMIT 1`);
      if (m === "GET" && !idRaw) {
        const whys = norm(await sql`SELECT work_date, shows_as, why FROM shop_why ORDER BY work_date, shows_as`);
        return json({ job_id: shop ? shop.id : null, whys });
      }
      if (m === "PUT" && idRaw === "why") {
        const b = await body();
        const date = String(b.work_date || ""), who = String(b.shows_as || "").trim(), why = String(b.why || "").trim();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !who) return refuse("Which day and who — both are needed to save the why.", 400);
        const [row] = norm(await sql`INSERT INTO shop_why (work_date, shows_as, why, changed_at) VALUES (${date}, ${who}, ${why}, NOW())
          ON CONFLICT (work_date, shows_as) DO UPDATE SET why = EXCLUDED.why, changed_at = NOW() RETURNING work_date, shows_as, why`);
        return json(row);
      }
    }

    // ================= PUT A SUB ON THIS WEEK'S BOARD (old app's "Put somebody on the board", 9/28/26) =================
    if (kind === "board-add" && m === "PUT") {
      const b = await body();
      const start = M.payWeekStart(String(b.week_start || today())), cid = Number(b.crew_id);
      if (!cid) return refuse("Which man — pick him first.", 400);
      const [row] = norm(await sql`INSERT INTO board_add (week_start, crew_id, on_board, changed_at) VALUES (${start}, ${cid}, ${b.on !== false}, NOW())
        ON CONFLICT (week_start, crew_id) DO UPDATE SET on_board = EXCLUDED.on_board, changed_at = NOW() RETURNING *`);
      return json(row);
    }

    // ================= CREW ORDER (he drags men up and down) =================
    if (kind === "crew-order" && m === "PUT") {
      const b = await body();
      const ids = (b.ids || []).map(Number).filter((n: number) => n > 0);
      if (!ids.length) return refuse("Nothing to put in order — the list came in empty.", 400);
      for (let i = 0; i < ids.length; i++) await sql`UPDATE crew SET sort_order = ${i + 1} WHERE id = ${ids[i]}`;
      return json({ ids });
    }

    // ================= SCHEDULE ORDER (▲ ▼ on the rows under the grid) =================
    if (kind === "sched-order" && m === "PUT") {
      const b = await body();
      const ids = (b.ids || []).map(Number).filter((n: number) => n > 0);
      if (!ids.length) return refuse("Nothing to put in order — the list came in empty.", 400);
      for (let i = 0; i < ids.length; i++) await sql`UPDATE jobs SET sched_rank = ${i + 1} WHERE id = ${ids[i]}`;
      return json({ ids });
    }

    // ================= WEEK (schedule + payroll read the same rows) =================
    if (kind === "week" && m === "GET") {
      const start = M.payWeekStart(url.searchParams.get("start") || today());
      const dates = M.weekDates(start);
      const crew = norm(await sql`SELECT * FROM crew ORDER BY sort_order NULLS LAST, id`);
      const { stops, crewDays } = await shareRowsFor(dates);
      const green = norm(await sql`SELECT * FROM green_days WHERE work_date = ANY(${dates}::date[])`);
      const jobs = norm(await sql`${JOB_COLS(sql)} WHERE j.tag <> 'BID' AND (j.done_at IS NULL OR j.id = ANY(${stops.map((s: any) => s.job_id)}::int[]))
        ORDER BY (j.tag = 'R') DESC, j.created_at`);
      const scopes = norm(await sql`SELECT job_id, name FROM job_scopes WHERE job_id = ANY(${jobs.map((j: any) => j.id)}::int[]) ORDER BY id`);
      const wInvs = jobs.length ? norm(await sql`SELECT * FROM invoices WHERE job_id = ANY(${jobs.map((j: any) => j.id)}::int[]) AND kind IN ('real','draw') AND paid_at IS NULL`) : [];
      const agedJobs = jobs.map((j: any) => ({ ...j, aging: M.drawAging(j, wInvs, today()) }));
      const boardRows = norm(await sql`SELECT crew_id, on_board FROM board_add WHERE week_start = ${start}`);
      const boardAdd = boardRows.filter((r: any) => r.on_board).map((r: any) => r.crew_id);
      const boardHidden = boardRows.filter((r: any) => !r.on_board).map((r: any) => r.crew_id);
      // a placeholder holds every green day added to it (10/7/26) — each of those days shows as seated
      const seated = norm(await sql`SELECT job_id, work_date, amount, days FROM invoices WHERE kind = 'placeholder' AND COALESCE(qb_id, '') <> '' AND (work_date = ANY(${dates}::date[]) OR job_id = ANY(${jobs.map((j: any) => j.id)}::int[]))`)
        .flatMap((p: any) => Object.keys(dayMap(p)).filter((d) => dates.includes(d)).map((d) => ({ job_id: p.job_id, work_date: d })));
      return json({ start, dates, today: today(), crew, stops, crewDays, green, jobs: agedJobs, scopes, board_add: boardAdd, board_hidden: boardHidden, seated });
    }

    // Compact payroll v2 is a separate read-only contract. The legacy feed remains intact
    // because its scope lines are also used by the old job-costing code.
    if (kind === "payroll-layout" && m === "GET") {
      const date = url.searchParams.get("date") || today();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return refuse("Which payroll date?", 400);
      const dates = M.weekDates(M.payWeekStart(date));
      const crew = norm(await sql`SELECT * FROM crew ORDER BY sort_order NULLS LAST, id`);
      const { stops, crewDays } = await shareRowsFor(dates);
      const ids = [...new Set(stops.map((s: any) => s.job_id))];
      const jobs = ids.length ? norm(await sql`${JOB_COLS(sql)} WHERE j.id = ANY(${ids}::int[])`) : [];
      // roster = the weekly tab's Totals names (fixed employee rows); employee_capacity = rows in the day box.
      const roster = (url.searchParams.get("roster") || "").split("|").map((n) => n.trim()).filter(Boolean);
      const slots = Number(url.searchParams.get("employee_capacity") || 0);
      if (roster.length > 60 || !Number.isInteger(slots) || slots < 0 || slots > 200) return refuse("Invalid payroll roster", 400);
      const model = buildPayrollDay({ crew, stops, crewDays, jobs }, date, { roster, slots });
      if (!url.searchParams.has("sheet_id")) return json(model);
      const options = { sheetId: Number(url.searchParams.get("sheet_id")), col: Number(url.searchParams.get("col")),
        employeeCapacity: Number(url.searchParams.get("employee_capacity") || 5),
        subRow: Number(url.searchParams.get("sub_row") || 35),
        subCapacity: Number(url.searchParams.get("sub_capacity") || 6),
        allocationRow: Number(url.searchParams.get("allocation_row") || 0) };
      if (!Number.isInteger(options.sheetId) || options.sheetId < 0 || ![1,5,9,13,17,21].includes(options.col) ||
        ![options.employeeCapacity,options.subCapacity,options.subRow].every(n => Number.isInteger(n) && n > 0 && n <= 2000))
        return refuse("Invalid payroll layout coordinates", 400);
      return json({ model, plan: payrollSheetPlan(model, options) });
    }

    // ================= DAILY PAYROLL FEED (11/4/26) =================
    // GET /w/payroll-feed?start=YYYY-MM-DD → one pay week, read-only. The Payroll Robot (Apps Script in his Drive)
    // pulls this and writes each day into the Daily Payroll sheet. The app is the ONE place crew days are typed;
    // a fix here is re-sent and the sheet's day is replaced, never added to twice. `stamp` changes when a day changes.
    if (kind === "payroll-feed" && m === "GET") {
      const start = M.payWeekStart(url.searchParams.get("start") || today());
      const dates = M.weekDates(start);
      const crew = norm(await sql`SELECT * FROM crew`);
      const { stops, crewDays } = await shareRowsFor(dates);
      const jobIds = [...new Set(stops.map((s: any) => s.job_id))];
      const jobs = jobIds.length ? norm(await sql`${JOB_COLS(sql)} WHERE j.id = ANY(${jobIds}::int[])`) : [];
      const jobsById: any = Object.fromEntries(jobs.map((j: any) => [j.id, j]));
      const shares = M.stopShares({ stops, crew, crewDays });
      const byId: any = Object.fromEntries(crew.map((c: any) => [c.id, c]));
      const greenDays = norm(await sql`SELECT work_date FROM green_days WHERE green AND work_date = ANY(${dates}::date[])`).map((g: any) => String(g.work_date).slice(0, 10));
      const out = M.payrollFeed({ dates, shares, crew: byId, jobsById, greenDays });
      return new Response(JSON.stringify({ start, dates, layout: PAYROLL_LAYOUT_VERSION, days: out }), {
        headers: { "content-type": "application/json", "cache-control": "no-store" } });
    }

    // ================= STOPS =================
    // ORDER INSIDE ONE DAY (10/1/26): he drags a card up or down in a man's day; the cell's stops come in top to bottom.
    if (kind === "stop-order" && m === "PUT") {
      const b = await body();
      const ids = (b.ids || []).map(Number).filter(Boolean);
      for (let i = 0; i < ids.length; i++) await sql`UPDATE stops SET seq = ${i} WHERE id = ${ids[i]}`;
      return json({ ids });
    }
    if (kind === "stops") {
      if (m === "POST") {
        const b = await body();
        const job = await loadJob(Number(b.job_id));
        if (!job) return refuse("That ticket doesn't exist.", 404);
        if (!M.isWork(job.tag)) return refuse("A bid is not work — it can't go on a day. It gets a ticket when it's awarded.");
        if (!b.work_date || !b.crew_id) return refuse("A stop is a man on a day — that one came in with no cell behind it.", 400);
        const have = norm(await sql`SELECT id, pct FROM stops WHERE work_date = ${b.work_date}::date AND crew_id = ${Number(b.crew_id)}`);
        const preview = M.rebalancePcts([...have.map((r: any) => ({ key: r.id, pct: r.pct })), { key: "new", pct: null }]);
        if (preview) {
          const [paid] = norm(await sql`SELECT sp.pay_to FROM stops s JOIN crew c ON c.id = s.crew_id
            JOIN sub_paid sp ON sp.paid AND sp.work_date = s.work_date AND sp.job_id = s.job_id AND sp.pay_to = COALESCE(c.pay_to, '')
            WHERE s.work_date = ${b.work_date}::date AND s.crew_id = ${Number(b.crew_id)} LIMIT 1`);
          if (paid) return refuse(`That pay is already marked paid to ${paid.pay_to} — un-tap paid first. Nothing was changed.`);
        }
        const [row] = await sql`INSERT INTO stops (work_date, crew_id, job_id) VALUES (${b.work_date}::date, ${Number(b.crew_id)}, ${job.id})
          ON CONFLICT (work_date, crew_id, job_id) DO UPDATE SET work_date = EXCLUDED.work_date RETURNING *`;
        const client = await db.pool.connect();
        try { await applyRebalance((text, vals) => client.query(text, vals).then((r: any) => r.rows), b.work_date, Number(b.crew_id)); }
        finally { client.release(); }
        return json(norm(row), 201);
      }
      // MOVE A PILL: drag a man's job card to another man or another day. The same stop row moves
      // (scope and what he did stay on it). The % is then rebalanced on the day it left and the day it landed,
      // because a percent is how HIS day splits across HIS jobs. The job is not deleted.
      if (m === "PUT" && id) {
        const b = await body();
        const workDate = ymd(b.work_date), crewId = Number(b.crew_id);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(workDate) || !(crewId > 0)) return refuse("A move needs a man and a day.");
        const client = await db.pool.connect();
        const q = (text: string, vals?: any[]) => client.query(text, vals).then((r: any) => r.rows);
        try {
          await client.query("BEGIN");
          const [cur] = await q(`SELECT * FROM stops WHERE id = $1`, [id]);
          if (!cur) { await client.query("ROLLBACK"); return refuse("That entry isn't on the board anymore.", 404); }
          const oldDate = ymd(cur.work_date), oldCrew = Number(cur.crew_id);
          const [paidStop] = await q(`SELECT sp.pay_to FROM crew c JOIN sub_paid sp ON sp.paid AND sp.work_date = $1::date AND sp.job_id = $2 AND sp.pay_to = COALESCE(c.pay_to, '') WHERE c.id = $3 LIMIT 1`, [oldDate, cur.job_id, oldCrew]);
          if (paidStop) { await client.query("ROLLBACK"); return refuse(`That pay is already marked paid to ${paidStop.pay_to} — un-tap paid first. Nothing was changed.`); }
          const [clash] = await q(`SELECT id FROM stops WHERE work_date = $1::date AND crew_id = $2 AND job_id = $3 AND id <> $4`, [workDate, crewId, cur.job_id, id]);
          if (clash) { await client.query("ROLLBACK"); return refuse("He already has that job on that day."); }
          const [row] = await q(`UPDATE stops SET work_date = $1::date, crew_id = $2 WHERE id = $3 RETURNING *`, [workDate, crewId, id]);
          if (!row) { await client.query("ROLLBACK"); return refuse("That entry isn't on the board anymore.", 404); }
          // His pay day follows the stop when this was his only job. It is never left behind (that would pay the old day and the new one).
          const left = await q(`SELECT id FROM stops WHERE work_date = $1::date AND crew_id = $2`, [oldDate, oldCrew]);
          if (!left.length && (oldDate !== workDate || oldCrew !== crewId)) {
            const [oldPay] = await q(`SELECT days, pay FROM crew_days WHERE work_date = $1::date AND crew_id = $2`, [oldDate, oldCrew]);
            const [newPay] = await q(`SELECT 1 AS n FROM crew_days WHERE work_date = $1::date AND crew_id = $2`, [workDate, crewId]);
            if (oldPay && !newPay) await q(`INSERT INTO crew_days (work_date, crew_id, days, pay) VALUES ($1::date, $2, $3, $4)`, [workDate, crewId, oldPay.days, oldPay.pay]);
            if (oldPay) await q(`DELETE FROM crew_days WHERE work_date = $1::date AND crew_id = $2`, [oldDate, oldCrew]);
          }
          if (oldDate !== workDate || oldCrew !== crewId) await applyRebalance(q, oldDate, oldCrew);
          await applyRebalance(q, workDate, crewId);
          await client.query("COMMIT");
          return json({ ...norm(row), work_date: workDate, crew_id: crewId });
        } catch (e: any) {
          try { await client.query("ROLLBACK"); } catch { /* already closed */ }
          const msg = String(e?.message || e);
          if (e?.paidSplit) return refuse(msg);
          if (/duplicate key|unique/i.test(msg)) return refuse("He already has that job on that day.");
          return json({ error: msg }, 500);
        } finally { client.release(); }
      }
      // BUILT ONCE (10/22/26): taking a man off a job goes through /d/stop only — it checks paid days and fixes his split.
      if (m === "DELETE" && id) return refuse("Take him off from the Schedule — that path checks paid days first.", 410);
    }

    // ================= LOG A MAN'S DAY (the + popup) =================
    // One save: which job (or a new change order on that property), full/half day, what he did, and how his day splits.
    if (kind === "log" && m === "POST") {
      const b = await body();
      const crewId = Number(b.crew_id), date = b.work_date;
      if (!crewId || !date) return refuse("A day is a man on a date — that one came in with no cell behind it.", 400);
      const base = await loadJob(Number(b.job_id));
      if (!base) return refuse("That ticket doesn't exist.", 404);
      const coTitle = String(b.co_title || "").trim();
      if (!b.co && !M.isWork(base.tag)) return refuse("A bid is not work — it can't go on a day. It gets a ticket when it's awarded.");
      const days = Number(b.days);
      if (!(days > 0 && days <= 3)) return refuse("Pick full day or half day.");
      const client = await db.pool.connect();
      try {
        await client.query("BEGIN");
        let jobId = base.id;
        if (b.co) {
          // the CO sits UNDER the job it was made on; made on a CO → under that CO's parent
          const parentId = base.tag === "CO" && base.parent_job_id ? base.parent_job_id : base.id;
          const r = await client.query(`INSERT INTO jobs (property_id, tag, title, notes, parent_job_id) VALUES ($1, 'CO', $2, $3, $4) RETURNING id`,
            [base.property_id, coTitle, `Change order made from the schedule — ${base.tag} ${base.title}`, parentId]);
          jobId = r.rows[0].id;
        }
        // scopes: pills tapped on this job; new ones join this job's list
        const scopes = [...new Set((b.scopes || []).map((x: any) => String(x).trim()).filter(Boolean))] as string[];
        for (const name of scopes) await client.query(`INSERT INTO job_scopes (job_id, name) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [jobId, name]);
        const dayScope = scopes.join(" · ");
        const ss = b.scope_split && typeof b.scope_split === "object" ? b.scope_split : {};
        const scopeSplit = scopes.length ? Object.fromEntries(scopes.map(n => [n, ss[n] === "" || ss[n] == null ? null : Number(ss[n])])) : null;
        if (scopeSplit) { const bad = M.whyCantSplit(Object.values(scopeSplit)); if (bad.length) { await client.query("ROLLBACK"); return refuse(bad.map(x => "scopes: " + x)); } }
        // every man lit up gets his own stop and his own day (old board logAlso)
        const men = [...new Set([crewId, ...(b.also_crew || []).map(Number).filter((n: number) => n > 0)])];
        for (const man of men) {
          await client.query(`INSERT INTO stops (work_date, crew_id, job_id, day_scope, scope_split) VALUES ($1, $2, $3, $4, $5)
            ON CONFLICT (work_date, crew_id, job_id) DO UPDATE SET day_scope = EXCLUDED.day_scope, scope_split = EXCLUDED.scope_split`, [date, man, jobId, dayScope, scopeSplit ? JSON.stringify(scopeSplit) : null]);
          await client.query(`INSERT INTO crew_days (work_date, crew_id, days) VALUES ($1, $2, $3)
            ON CONFLICT (work_date, crew_id) DO UPDATE SET days = EXCLUDED.days`, [date, man, days]);
        }
        const mine = (await client.query(`SELECT id, job_id FROM stops WHERE work_date = $1 AND crew_id = $2`, [date, crewId])).rows;
        const split = b.split || {};
        const pctFor = (jid: number) => { const v = jid === jobId ? split.this : split[jid]; return v === "" || v == null ? null : Number(v); };
        // "would get 0%" is not a wall — the rebalance below makes room. A day over 100, or every box filled and not 100, still refuses.
        const miss = M.whyCantSplit(mine.map((r: any) => pctFor(r.job_id))).filter((x: string) => !/would get 0%/.test(x));
        if (miss.length) { await client.query("ROLLBACK"); return refuse(miss); }
        for (const r of mine) await client.query(`UPDATE stops SET pct = $1 WHERE id = $2`, [pctFor(r.job_id), r.id]);
        const q = (text: string, vals?: any[]) => client.query(text, vals).then((r: any) => r.rows);
        await applyRebalance(q, date, crewId);
        // Anybody else on it that day used to be saved with no percent, so his day fell back to an even split
        // even when this man typed one. Same jobs → same typed split. Different jobs → rebalance HIS day.
        const mineNow = await q(`SELECT id, job_id, pct FROM stops WHERE work_date = $1::date AND crew_id = $2`, [date, crewId]);
        for (const man of men.filter(x => x !== crewId)) {
          const rows = await q(`SELECT id, job_id, pct FROM stops WHERE work_date = $1::date AND crew_id = $2`, [date, man]);
          const same = rows.length === mineNow.length && rows.every((r: any) => mineNow.some((m: any) => m.job_id === r.job_id));
          if (same) {
            const changing = rows.some((r: any) => {
              const src = mineNow.find((m: any) => m.job_id === r.job_id);
              const next = src ? src.pct : null;
              return (r.pct == null ? null : Number(r.pct)) !== (next == null ? null : Number(next));
            });
            if (changing) {
              const paidAlso = await paidSplitMessage(q, date, man);
              if (paidAlso) { const err: any = new Error(paidAlso); err.paidSplit = true; throw err; }
            }
            for (const r of rows) {
              const src = mineNow.find((m: any) => m.job_id === r.job_id);
              await client.query(`UPDATE stops SET pct = $1 WHERE id = $2`, [src ? src.pct : null, r.id]);
            }
          } else await applyRebalance(q, date, man);
        }
        await client.query("COMMIT");
        return json({ job_id: jobId, co: !!b.co }, 201);
      } catch (e: any) { await client.query("ROLLBACK"); if (e?.paidSplit) return refuse(String(e.message || e)); throw e; } finally { client.release(); }
    }

    if (kind === "crew-days" && m === "PUT") {
      const b = await body();
      const days = Number(b.days);
      if (!(days >= 0 && days <= 3)) return refuse("Days has to be between 0 and 3.");
      if ("pay" in b) {   // that day's actual pay (a quote came in); null = back to days × day rate
        const pay = b.pay === null || b.pay === "" ? null : Number(b.pay);
        if (pay !== null && !(pay >= 0)) return refuse("Pay has to be a number, 0 or more.");
        const [row] = await sql`INSERT INTO crew_days (work_date, crew_id, days, pay) VALUES (${b.work_date}, ${Number(b.crew_id)}, ${days}, ${pay})
          ON CONFLICT (work_date, crew_id) DO UPDATE SET pay = EXCLUDED.pay RETURNING *`;
        return json(norm(row));
      }
      const [row] = await sql`INSERT INTO crew_days (work_date, crew_id, days) VALUES (${b.work_date}, ${Number(b.crew_id)}, ${days})
        ON CONFLICT (work_date, crew_id) DO UPDATE SET days = EXCLUDED.days RETURNING *`;
      return json(norm(row));
    }

    if (kind === "green" && m === "PUT") {
      const b = await body();
      const [row] = await sql`INSERT INTO green_days (work_date, green, changed_at) VALUES (${b.work_date}, ${!!b.green}, NOW())
        ON CONFLICT (work_date) DO UPDATE SET green = EXCLUDED.green, changed_at = NOW() RETURNING *`;
      const payroll_robot = await pingPayrollRobot(String(b.work_date), !!b.green);
      // Step 2: day goes green → a priced placeholder in QuickBooks for every R / CO / UC ticket that day. Taken back → those placeholders are deleted.
      const qbDone: string[] = [], qbErrors: string[] = [];
      // 11/4/26 (his order): greening a day in the app NO LONGER touches QuickBooks. The crew day goes to Daily Payroll;
      // QuickBooks happens from there, once the day is greened in the sheet. Doing it here too would log it twice.
      if (!APP_GREEN_SENDS_QB) return json({ ...norm(row), qb_done: qbDone, qb_errors: qbErrors, payroll_robot });
      if (b.green) {
        // a placeholder he deleted in QuickBooks by hand is gone — clear the app's copy so the day can go in again
        for (const p of norm(await sql`SELECT * FROM invoices WHERE kind = 'placeholder' AND work_date = ${b.work_date} AND amount > 0 AND qb_id <> ''`)) {
          try { await qb("GET", `invoice/${p.qb_id}`); } catch (e: any) { if (qbGone(e)) await sql`DELETE FROM invoices WHERE id = ${p.id}`; }
        }
        const { owed } = await owedList();
        for (const o of owed.filter((x: any) => x.work_date === b.work_date)) {
          const label = `${M.ticketName(o.job)}`;
          if (o.suggested == null) { qbErrors.push(`${label}: not priced (5+ stops) — use Send to QuickBooks on Invoicing`); continue; }
          try { const r = await pushPlaceholderToQB(sql, o, o.suggested); qbDone.push(r.added ? `added to #${r.number} ${label} ${M.money(r.amount)} — now ${M.money(r.total)}` : `#${r.number} ${label} ${M.money(r.amount)}`); }
          catch (e: any) { const msg = String(e?.message || e); qbErrors.push(msg.startsWith(label) ? msg : `${label}: ${msg}`); }
        }
      } else {
        // Taken back → that day comes off its ticket's placeholder (10/7/26: one placeholder holds many days). A placeholder
        // holding only that day is deleted, as before. One holding other days too keeps them: that day's line comes off in
        // QuickBooks and its dollars come off the total, read back.
        const day = String(b.work_date).slice(0, 10);
        const gone = norm(await sql`SELECT * FROM invoices WHERE kind = 'placeholder' AND amount > 0 AND zeroed_by IS NULL AND (work_date = ${b.work_date} OR jsonb_exists(days, ${day}))`);
        for (const p of gone) {
          const dm = dayMap(p);
          if (Object.keys(dm).every((k) => k === day)) {
              try { const how = p.qb_id ? await qbDeleteInvoice(p.qb_id) : ""; await sql`DELETE FROM invoices WHERE id = ${p.id}`; qbDone.push(`deleted #${p.number}${how ? " (" + how + " in QuickBooks)" : ""}`); }
              catch (e: any) { qbErrors.push(`#${p.number}: ${String(e?.message || e)}`); }
            continue;
          }
          const job = norm(await loadJob(Number(p.job_id)));
          const label = job ? tixLabel(job) : `ticket #${p.job_id}`;
          try {
            delete dm[day];
            let total = M.round2(Object.values(dm).reduce((a: number, n: any) => a + Number(n), 0));
            if (p.qb_id) {
              const cur = await qbGetPlaceholder(p, label);
              const ls = qbSalesLines(cur);
              const hit = ls.findIndex((l: any) => String(l.Description || "").startsWith(`Date: ${mdyy(day)}`));
              if (hit < 0) throw new Error(`${label}: placeholder #${p.number} has no "Date: ${mdyy(day)}" line in QuickBooks, so that day was not taken off it. Nothing was changed.`);
              total = M.round2((Number(cur.TotalAmt) || 0) - Number(ls[hit].Amount || 0));
              await qbPutLines(p.qb_id, cur, ls.filter((_: any, i: number) => i !== hit), total, label, p.number);
            }
            await sql`UPDATE invoices SET amount = ${total}, days = ${JSON.stringify(dm)}::jsonb, work_date = ${Object.keys(dm).sort()[0]} WHERE id = ${p.id}`;
            qbDone.push(`${mdyy(day)} taken off #${p.number} ${label} — now ${M.money(total)}`);
          } catch (e: any) { qbErrors.push(String(e?.message || e)); }
        }
      }
      return json({ ...norm(row), qb_done: qbDone, qb_errors: qbErrors });
    }

    // ================= ONE TICKET: its ledger and its life =================
    // ================= JOB COST SHEET (Greenhill layout) =================
    // One read with everything added up on the server; the pages only draw it.
    if (kind === "jobcost" && id) {
      const job = norm(await loadJob(id));
      if (!job) return refuse("That ticket doesn't exist.", 404);
      if (m === "GET") {
        const propJobs = norm(await sql`${JOB_COLS(sql)} WHERE p.id = ${job.property_id} ORDER BY j.id`);
        const coJobs = job.tag === "CO" ? [] : propJobs.filter((x: any) => x.tag === "CO");
        const ids = [id, ...coJobs.map((x: any) => x.id)];
        const dates = norm(await sql`SELECT DISTINCT work_date FROM stops WHERE job_id = ANY(${ids}::int[])`).map((r: any) => r.work_date);
        const { stops, crewDays } = await shareRowsFor(dates);
        const crew = norm(await sql`SELECT * FROM crew`);
        const splitOf = Object.fromEntries(stops.map((x: any) => [x.id, x.scope_split]));
        // a sub's "Actual paid" (typed on his Subs page) replaces his crew's days on the job page — job cost only, never the bill
        const subActuals = norm(await sql`SELECT pay_to, work_date, job_id, actual FROM sub_paid WHERE actual IS NOT NULL AND job_id = ANY(${ids}::int[])`);
        const allShares = M.applySubActuals(M.stopShares({ stops, crew, crewDays }).filter((x: any) => ids.includes(x.job_id)), subActuals)
          .sort((a: any, b: any) => a.work_date.localeCompare(b.work_date) || a.shows_as.localeCompare(b.shows_as) || a.man.localeCompare(b.man));
        const labor = allShares.filter((x: any) => x.job_id === id)
          .map((x: any) => ({ ...x, scopes: M.splitByScope(x.cost, splitOf[x.stop_id]) }));
        const material = norm(await sql`SELECT l.*, s.house, s.number AS invoice_number, s.inv_date, s.po, s.id AS supply_id, mc.category
          FROM supply_lines l JOIN supply_invoices s ON s.id = l.invoice_id
          LEFT JOIN material_category mc ON mc.job_id = l.job_id AND mc.invoice_id = s.id
          WHERE l.job_id = ANY(${ids}::int[]) ORDER BY s.inv_date, s.id, l.id`);
        const invoices = norm(await sql`SELECT * FROM invoices WHERE job_id = ANY(${ids}::int[]) ORDER BY COALESCE(inv_date, created_at::date), id`);
        const scopes = norm(await sql`SELECT id, name, budget FROM job_scopes WHERE job_id = ${id} ORDER BY id`);
        const categories = norm(await sql`SELECT id, name, budget FROM cost_categories WHERE job_id = ${id} ORDER BY id`);
        const propInvs = norm(await sql`SELECT i.* FROM invoices i JOIN jobs j ON j.id = i.job_id WHERE j.property_id = ${job.property_id}`);
        const contract = M.contractFor(job, propJobs, propInvs);
        const mine = (list: any[], jid: number) => list.filter((x: any) => x.job_id === jid);
        const cos = coJobs.map((c: any) => {
          const lab = M.round2(mine(allShares, c.id).reduce((a: number, x: any) => a + x.cost, 0));
          const mat = M.round2(mine(material, c.id).reduce((a: number, x: any) => a + Number(x.line_total), 0));
          const billed = M.round2(mine(invoices, c.id).filter(M.isBill).reduce((a: number, x: any) => a + Number(x.amount), 0));
          return { id: c.id, tag: c.tag, title: c.title, address: c.address, city: c.city, co_amount: c.co_amount, labor: lab, material: mat, cost: M.round2(lab + mat), billed };
        });
        // his ask 9/29: a CO's labor shows on the main job's Labor-by-scope under the CO's own scope names (e.g. "CO - Additional 1/12")
        const coScopes = allShares.filter((x: any) => x.job_id !== id).flatMap((x: any) => M.splitByScope(x.cost, splitOf[x.stop_id]))
          .map((x: any) => ({ name: x.name || "CO - no scope", amount: x.amount }));
        return json({ job, contract, today: today(), scopes, categories, cos, coScopes,
          labor, material: mine(material, id), invoices: mine(invoices, id), places: M.whereIs(job, mine(invoices, id)) });
      }
      const b = await body();
      const money = (v: any) => v === "" || v == null ? null : Number(v);
      if (m === "PUT" && (action === "scope" || action === "category")) {
        const name = String(b.name || "").trim();   // an unnamed scope saves and waits for its name
        const budget = money(b.budget);
        if (budget != null && !(budget >= 0)) return refuse("Budget has to be a dollar amount.");
        const row = action === "scope"
          ? (await sql`INSERT INTO job_scopes (job_id, name, budget) VALUES (${id}, ${name}, ${budget}) ON CONFLICT (job_id, name) DO UPDATE SET budget = EXCLUDED.budget RETURNING *`)[0]
          : (await sql`INSERT INTO cost_categories (job_id, name, budget) VALUES (${id}, ${name}, ${budget}) ON CONFLICT (job_id, name) DO UPDATE SET budget = EXCLUDED.budget RETURNING *`)[0];
        return json(norm(row));
      }
      if (m === "PUT" && action === "material-category") {
        const cat = String(b.category || "").trim();   // blank category saves — it files itself later
        if (!b.invoice_id) return refuse("Which invoice? That one isn't on the book.", 404);
        const [row] = await sql`INSERT INTO material_category (job_id, invoice_id, category) VALUES (${id}, ${Number(b.invoice_id)}, ${cat})
          ON CONFLICT (job_id, invoice_id) DO UPDATE SET category = EXCLUDED.category RETURNING *`;
        if (cat) await sql`INSERT INTO cost_categories (job_id, name) VALUES (${id}, ${cat}) ON CONFLICT DO NOTHING`;
        return json(norm(row));
      }
      if (m === "PUT" && action === "contract") {
        if (job.tag !== "JC") return refuse("Only a JC has a contract price. A job with a contract price is a JC — change the tag first.");
        const amt = money(b.amount);
        if (amt != null && !(amt >= 0)) return refuse("The contract has to be a dollar amount.");
        const [row] = await sql`UPDATE jobs SET job_contract = ${amt} WHERE id = ${id} RETURNING id, job_contract`;
        let invoice: any = null;
        try { invoice = await writeContractInvoice(sql, { ...job, job_contract: amt }); }
        catch (e: any) { invoice = { note: `Contract saved, but the QuickBooks contract invoice was not written: ${String(e?.message || e)}` }; }
        return json({ ...norm(row), invoice });
      }
      if (m === "PUT" && action === "co-amount") {
        const amt = money(b.amount);
        if (amt != null && !(amt >= 0)) return refuse("The change order amount has to be a dollar amount.");
        const [row] = await sql`UPDATE jobs SET co_amount = ${amt} WHERE id = ${Number(b.co_id)} AND tag = 'CO' RETURNING id, co_amount`;
        return row ? json(norm(row)) : refuse("That change order doesn't exist.", 404);
      }
      return refuse("Unknown job cost action.", 404);
    }

    if (kind === "job" && id) {
      const job = norm(await loadJob(id));
      if (!job) return refuse("That ticket doesn't exist.", 404);

      // WHY IS THE LABOR ON A PLACEHOLDER AND NOT IN QUICKBOOKS (10/14/26, his ask): the red pill on the ticket.
      // GET  /w/job/:id/labor-why → each owed day + the plain reasons + what the app needs from him (nothing written).
      // POST /w/job/:id/labor-fix {work_date, amount?, qb_customer_id?, new_tenant_under?} → his answer is saved,
      //      then that day goes to QuickBooks the normal way (same path as Send to QuickBooks on Invoicing).
      if (action === "labor-why" && m === "GET") {
        await dropGonePlaceholders(sql, id);
        const { owed } = await owedList();
        const mine = owed.filter((o: any) => Number(o.job.id) === id);
        if (!mine.length) return json({ days: [] });
        const decision = await mapDecisionFor(sql, mine[0].job);
        const [ph] = await openPlaceholders(sql, id);
        let pick: any = null;
        if (!decision.ok) {
          const companies = norm(await sql`SELECT v FROM whoswho_meta WHERE k = 'companies'`)[0]?.v || {};
          let tree = (companies[job.customer_id]?.tree || []).map((c: any) => ({ id: String(c.id), path: c.path }));
          if (!tree.length) tree = (await qbAllCustomers()).map((c: any) => ({ id: String(c.Id), path: String(c.FullyQualifiedName || c.DisplayName).split(":").map((x: string) => x.trim()).join(" › ") }))
            .sort((a: any, b: any) => a.path.localeCompare(b.path));
          const rows = norm(await sql`SELECT * FROM whoswho`);
          const bk = W.canonicalBuilding(job.address, job.city);
          const bld = rows.find((r: any) => W.canonicalBuilding(r.building, r.city) === bk && W.sameCity(r.city, job.city) && r.building_qb_id) || null;
          pick = { tree, new_under: bld && String(job.tenant || "").trim() ? { id: bld.building_qb_id, label: bld.building_qb_path } : null };
        }
        return json({ days: mine.map((o: any) => ({ work_date: o.work_date, suggested: o.suggested, labor: o.labor, reasons: M.laborWhy({ owed: o, decision, openPlaceholder: ph }) })), pick });
      }
      if (action === "labor-fix" && m === "POST") {
        const b = await body();
        if (b.qb_customer_id || b.new_tenant_under) await whoswhoAnswer(sql, job, String(b.qb_customer_id || ""), String(b.new_tenant_under || ""), "him (ticket pill)");
        const { owed } = await owedList();
        const o = owed.find((x: any) => Number(x.job.id) === id && x.work_date === b.work_date);
        if (!o) return refuse("That day isn't owed a placeholder any more — it's already in QuickBooks or covered by a real invoice.");
        const amount = b.amount === "" || b.amount == null ? o.suggested : Number(b.amount);
        if (amount == null) return refuse("This day still has no price — type the price and it goes.");
        return json(await pushPlaceholderToQB(sql, o, M.round2(Number(amount))), 201);
      }

      if (m === "GET") {
        const invoices = norm(await sql`SELECT * FROM invoices WHERE job_id = ${id} ORDER BY COALESCE(inv_date, created_at::date), id`);
        const bidSystems = job.tag === "BID" ? norm(await sql`SELECT * FROM bid_systems WHERE job_id = ${id} ORDER BY id`) : [];
        const bidOptions = job.tag === "BID" ? norm(await sql`SELECT * FROM bid_options WHERE job_id = ${id} ORDER BY id`) : [];
        const myDates = norm(await sql`SELECT DISTINCT work_date FROM stops WHERE job_id = ${id}`).map((r: any) => r.work_date);
        const { stops, crewDays } = await shareRowsFor(myDates);
        const crew = norm(await sql`SELECT * FROM crew`);
        const shares = M.stopShares({ stops, crew, crewDays }).filter((s: any) => s.job_id === id)
          .sort((a: any, b: any) => a.work_date.localeCompare(b.work_date));
        const material = norm(await sql`SELECT l.*, s.house, s.number AS invoice_number, s.inv_date, s.amount AS invoice_amount, s.id AS supply_id
          FROM supply_lines l JOIN supply_invoices s ON s.id = l.invoice_id WHERE l.job_id = ${id} ORDER BY s.inv_date, s.id, l.id`);
        const propJobs = norm(await sql`SELECT id, tag FROM jobs WHERE property_id = ${job.property_id}`);
        const propInvs = norm(await sql`SELECT i.* FROM invoices i JOIN jobs j ON j.id = i.job_id WHERE j.property_id = ${job.property_id}`);
        const contract = M.contractFor(job, propJobs, propInvs);
        const greenDates = myDates.length ? norm(await sql`SELECT work_date FROM green_days WHERE green AND work_date = ANY(${myDates}::date[])`).map((r: any) => r.work_date) : [];
        return json({ job, invoices, shares, material, contract, bidSystems, bidOptions, places: M.whereIs(job, invoices),
          lastWorkDate: M.workDate(id, stops), green_dates: greenDates, today: today() });
      }

      const b = await body();
      if (m === "PUT" && action === "plan") {
        const [r] = await sql`UPDATE jobs SET scheduled_date = ${b.scheduled_date || null} WHERE id = ${id} RETURNING *`;
        return json(norm(r));
      }
      // PRIORITY PILL (10/5/26, his ask): tap Priority on a ticket under the Schedule grid and it sits on top of its list. Tap again and it goes back in line. Nothing else changes.
      if (m === "PUT" && action === "priority") {
        const [r] = await sql`UPDATE jobs SET priority = ${!!b.priority} WHERE id = ${id} RETURNING *`;
        return json(norm(r));
      }
      if (m === "PUT" && action === "stage") {
        if (!["ready", "hold", "trades", "contract"].includes(b.stage)) return refuse("Unknown stage.");
        const [r] = await sql`UPDATE jobs SET stage = ${b.stage} WHERE id = ${id} RETURNING *`;
        return json(norm(r));
      }
      if (m === "PUT" && action === "bill-price") {
        // His price for the real invoice. Blank = use the placeholder's price.
        const v = b.price === "" || b.price == null ? null : M.round2(Number(b.price));
        if (v != null && !(v > 0)) return refuse("The invoice price has to be a dollar amount above $0 — or blank to use the placeholder.");
        const [r] = await sql`UPDATE jobs SET bill_price = ${v} WHERE id = ${id} RETURNING *`;
        return json(norm(r));
      }
      if (m === "PUT" && action === "scope-note") {
        // His switch (10/4/26): scope in the Note to customer instead of line 1. Moves it on any unsent invoice already in QuickBooks.
        const [r] = await sql`UPDATE jobs SET scope_note = ${!!b.value} WHERE id = ${id} RETURNING *`;
        const after = { ...job, scope_note: !!b.value };
        let qb_error = '';
        if (String(r.scope || '').trim()) for (const inv of norm(await sql`SELECT * FROM invoices WHERE job_id = ${id} AND kind = 'real' AND sent_at IS NULL AND COALESCE(qb_id, '') <> ''`)) {
          try { await qbSetScope(inv.qb_id, String(r.scope), noteFits(after, String(r.scope), inv.covers_through), inv.covers_through); } catch (e: any) { qb_error = String(e?.message || e); }
        }
        return json({ ...norm(r), qb_error });
      }
      if (m === "PUT" && action === "scope") {
        // Writing words in the scope field never ticks the scope box.
        const [r] = await sql`UPDATE jobs SET scope = ${String(b.scope || "")} WHERE id = ${id} RETURNING *`;
        // SCOPE TO QUICKBOOKS (10/4/26, his rule): whenever the scope is typed in, it goes on the unsent real invoice word for word, here and in QuickBooks.
        const scopeWords = String(b.scope || '');
        const openInvs = norm(await sql`SELECT * FROM invoices WHERE job_id = ${id} AND kind = 'real' AND sent_at IS NULL`);
        let qb_error = '';
        for (const inv of openInvs) {
          await sql`UPDATE invoices SET scope = ${scopeWords} WHERE id = ${inv.id}`;
          if (inv.qb_id) { try { await qbSetScope(inv.qb_id, scopeWords, noteFits(job, scopeWords, inv.covers_through), inv.covers_through); } catch (e: any) { qb_error = String(e?.message || e); } }
        }
        return json({ ...norm(r), qb_error });
      }
      if (m === "PUT" && action === "check") {
        // His tick. The only place either box is ever set.
        // ANY TICK ON A DONE TICKET FIRES QUICKBOOKS (10/4/26, his rule): a done ticket must ALWAYS have its invoice in QuickBooks.
        // Any box he ticks on a done ticket with no real invoice writes it now (same bill path: QuickBooks first, then the placeholder goes to $0).
        // Ticking the scope box also puts the scope words on the unsent QuickBooks invoice, word for word.
        const afterCheck = async (row: any) => {
          if (row && row.done_at && !['JC'].includes(row.tag)) {
            const has = norm(await sql`SELECT id FROM invoices WHERE job_id = ${id} AND kind = 'real'`);
            if (!has.length) { try { await workInner(new Request(new URL('/w/bill/' + id, url), { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })); } catch (e: any) { /* stays visible on Invoicing */ } }
          }
          if (row && b.which === 'scope' && row.scope_ok && String(row.scope || '').trim()) {
            const open = norm(await sql`SELECT * FROM invoices WHERE job_id = ${id} AND kind = 'real' AND sent_at IS NULL`);
            for (const inv of open) {
              await sql`UPDATE invoices SET scope = ${String(row.scope)} WHERE id = ${inv.id}`;
              if (inv.qb_id) { try { await qbSetScope(inv.qb_id, String(row.scope), noteFits(job, String(row.scope), inv.covers_through), inv.covers_through); } catch (e: any) { /* the scope still saved in the app */ } }
            }
          }
          return row;
        };
        if (b.which === "scope") {
          const scope_ok = !!b.value;
          const [r] = await sql`UPDATE jobs SET scope_ok = ${scope_ok}, scope_ok_at = ${scope_ok ? new Date().toISOString() : null} WHERE id = ${id} RETURNING *`;
          return json(await afterCheck(norm(r)));
        }
        if (b.which === "pics") {
          const [r] = await sql`UPDATE jobs SET pics_ok = ${!!b.value}, pics_ok_at = ${b.value ? new Date().toISOString() : null} WHERE id = ${id} RETURNING *`;
          return json(await afterCheck(norm(r)));
        }
        return refuse("Unknown check.");
      }
      if (m === "POST" && action === "done") {
        if (!M.isWork(job.tag)) return refuse("A bid is not work — it can't be done.");
        const [r] = await sql`UPDATE jobs SET done_at = ${today()} WHERE id = ${id} RETURNING *`;
        // WORK COMPLETE (10/4/26, his order): copy the placeholder into a real QuickBooks invoice at the SAME price, save it, THEN zero the placeholder.
        // Same path as the bill button (write it, QuickBooks, then zero the placeholder only after it lands). A JC is billed by its contract invoice, so it is skipped.
        // 12/8/26: Complete = copy the placeholder into a new QuickBooks invoice, then zero the placeholder (completeCopy).
        let billed: any = null;
        if (!['JC'].includes(job.tag)) {
          try { billed = await completeCopy(sql, job); } catch (e: any) { billed = { error: String(e?.message || e) }; }
        }
        return json({ ...norm(r), billed });
      }
      if (m === "POST" && action === "reopen") {
        // Reopen = back to the schedule, off Invoicing. Any real invoice not sent yet is undone here AND in QuickBooks.
        // The placeholder money is put back in QuickBooks BEFORE the real invoice is removed. If that restore fails,
        // nothing is deleted and the ticket stays done. A sent or paid invoice is never touched.
        const invs = norm(await sql`SELECT * FROM invoices WHERE job_id = ${id}`);
        const sent = invs.filter((i: any) => M.isBill(i) && (i.sent_at || i.paid_at));
        const undo = invs.filter((i: any) => i.kind === "real" && !i.sent_at && !i.paid_at);
        const qbDone: string[] = [], qbErrors: string[] = [];
        const plan: { inv: any; phs: { p: any; amt: number }[] }[] = [];
        for (const inv of undo) {
          const phs = invs.filter((x: any) => x.kind === "placeholder" && x.zeroed_by === inv.id);
          const ready: { p: any; amt: number }[] = [];
          for (const p of phs) {
            if (p.zeroed_from == null || p.zeroed_from === "") {
              qbErrors.push(`placeholder #${p.number || p.id} has no saved price — ticket NOT reopened. Nothing was changed.`);
              continue;
            }
            const amt = Number(p.zeroed_from);
            if (!(amt > 0) && amt !== 0) qbErrors.push(`placeholder #${p.number || p.id} has no saved price — ticket NOT reopened. Nothing was changed.`);
            else ready.push({ p, amt });
          }
          plan.push({ inv, phs: ready });
        }
        if (qbErrors.length) return json({ error: "QuickBooks: " + qbErrors.join(" · "), qb_errors: qbErrors }, 502);
        for (const item of plan) {
          if (!item.inv.qb_id) continue;
          try {
            const why = await qbAlreadySentOrPaid(item.inv.qb_id);
            if (why) qbErrors.push(why);
          } catch (e: any) {
            qbErrors.push(`could not check QuickBooks invoice ${item.inv.number || item.inv.qb_id} (${String(e?.message || e)}) — ticket NOT reopened. Nothing was changed.`);
          }
        }
        if (qbErrors.length) return json({ error: "QuickBooks: " + qbErrors.join(" · "), qb_errors: qbErrors }, 502);
        const restored: { p: any; amt: number }[] = [];
        const putBack = async () => {
          const undoErr: string[] = [];
          for (const r of restored) {
            try { if (r.p.qb_id) await qbZeroPlaceholder(r.p.qb_id, r.p.name || "Job Cost"); }
            catch (e: any) { undoErr.push(`placeholder #${r.p.number}: ${String(e?.message || e)}`); }
          }
          return undoErr;
        };
        try {
          for (const item of plan) for (const ph of item.phs) {
            if (ph.p.qb_id) await qbRestorePlaceholder(ph.p.qb_id, ph.amt);
            restored.push(ph);
          }
        } catch (e: any) {
          const undoErr = await putBack();
          const msg = `placeholder money was not restored (${String(e?.message || e)}) — the invoice was NOT removed and the ticket was NOT reopened` + (undoErr.length ? ` · could not put QuickBooks back: ${undoErr.join("; ")}` : "");
          return json({ error: "QuickBooks: " + msg, qb_errors: [msg] }, 502);
        }
        try {
          for (const item of plan) if (item.inv.qb_id) await qbDeleteInvoice(item.inv.qb_id);
        } catch (e: any) {
          const undoErr = await putBack();
          const msg = `the invoice was NOT removed (${String(e?.message || e)}) — ticket NOT reopened` + (undoErr.length ? ` · placeholders may still show the restored price in QuickBooks: ${undoErr.join("; ")}` : " · placeholders were put back to $0 in QuickBooks");
          return json({ error: "QuickBooks: " + msg, qb_errors: [msg] }, 502);
        }
        for (const item of plan) {
          const inv = item.inv;
          await sql`INSERT INTO invoice_archive (invoice_id, job_id, kind, name, number, amount, qb_id, memo, scope, work_date, inv_date, covers_through, why)
            VALUES (${inv.id}, ${inv.job_id}, ${inv.kind}, ${inv.name || ""}, ${inv.number || ""}, ${Number(inv.amount) || 0}, ${inv.qb_id || ""}, ${inv.memo || ""}, ${inv.scope || ""}, ${inv.work_date || null}, ${inv.inv_date || null}, ${inv.covers_through || null}, ${"reopen"})`;
          for (const ph of item.phs) {
            await sql`UPDATE invoices SET amount = ${ph.amt}, name = '', zeroed_from = NULL, zeroed_by = NULL WHERE id = ${ph.p.id}`;
          }
          await sql`DELETE FROM invoices WHERE id = ${inv.id}`;
          qbDone.push(`invoice ${inv.number ? "#" + inv.number + " " : ""}${M.money(inv.amount)} undone`);
        }
        const [r] = await sql`UPDATE jobs SET done_at = NULL, tabled_at = NULL, tabled_why = '' WHERE id = ${id} RETURNING *`;
        return json({ ...norm(r), qb_done: qbDone, qb_errors: qbErrors, sent_left: sent.map((i: any) => `#${i.number} ${M.money(i.amount)}`) });
      }
      if (m === "POST" && action === "table") {
        // it tables with no reason written — the screen says the reason is still missing
        const why = String(b.why || "").trim();
        const [r] = await sql`UPDATE jobs SET tabled_at = ${today()}, tabled_why = ${why} WHERE id = ${id} RETURNING *`;
        return json({ ...norm(r), missing: why ? [] : ["the reason — so it still makes sense in three months"] });
      }
      if (m === "POST" && action === "untable") {
        const [r] = await sql`UPDATE jobs SET tabled_at = NULL, tabled_why = '' WHERE id = ${id} RETURNING *`;
        return json(norm(r));
      }
      if (m === "POST" && action === "no-charge") {
        const [r] = await sql`UPDATE jobs SET no_charge = ${!!b.value} WHERE id = ${id} RETURNING *`;
        return json(norm(r));
      }
    }

    // ================= CUSTOMER INVOICES =================
    if (kind === "invoices") {
      // Same Netlify cookie as every other /w route. A plain GET, so curl -b <that cookie> gets the PDF too.
      if (m === "GET" && id && action === "qb-pdf") return invoiceQbPdf(sql, id);
      if (m === "POST" && !id) {
        const b = await body();
        const job = norm(await loadJob(Number(b.job_id)));
        if (!job) return refuse("That ticket doesn't exist.", 404);
        if (!M.isWork(job.tag)) return refuse("An estimate is not work — no invoice goes on a bid.");
        if (!["placeholder", "real", "draw"].includes(b.kind)) return refuse("Unknown invoice kind.");
        if (b.kind === "placeholder" && !M.canPlaceholder(job.tag)) return refuse("A JC never gets a placeholder — its labor and material stay in the app. Its QuickBooks bill is the contract invoice.");
        // NO DOLLAR AMOUNT IS NOT A REASON TO REFUSE. It saves at $0 and says the price is missing.
        const miss = b.kind === "placeholder" ? M.missingOnPlaceholder(b) : (Number(b.amount) > 0 ? [] : ["the dollar amount"]);
        const [r] = await sql`INSERT INTO invoices (job_id, kind, name, number, amount, inv_date, work_date)
          VALUES (${job.id}, ${b.kind}, ${String(b.name || "").trim()}, ${String(b.number || "").trim()}, ${Number(b.amount) || 0}, ${b.inv_date || null}, ${b.work_date || null})
          RETURNING *`;
        return json({ ...norm(r), missing: miss }, 201);
      }
      const [inv] = id ? norm(await sql`SELECT * FROM invoices WHERE id = ${id}`) : [];
      if (!inv) return refuse("That invoice doesn't exist.", 404);
      const b = await body();
      if (m === "PUT" && !action) {
        if (inv.paid_at && Number(b.amount) !== Number(inv.amount)) return refuse("It's marked paid — un-mark paid before changing the amount.");
        const miss = inv.kind !== "placeholder" && !(Number(b.amount) > 0) ? ["the dollar amount"] : [];
        const [r] = await sql`UPDATE invoices SET number = ${String(b.number || "").trim()}, amount = ${Number(b.amount) || 0},
          inv_date = ${b.inv_date || null}, name = ${String(b.name ?? inv.name)} WHERE id = ${id} RETURNING *`;
        return json({ ...norm(r), missing: miss });
      }
      if (m === "POST" && action === "zero") {
        if (inv.kind !== "placeholder") return refuse("Only a placeholder gets zeroed.");
        const siblings = norm(await sql`SELECT name FROM invoices WHERE job_id = ${inv.job_id} AND kind = 'placeholder'`);
        const name = M.nextJobCostName(siblings);
        const [r] = await sql`UPDATE invoices SET amount = 0, name = ${name} WHERE id = ${id} RETURNING *`;
        return json(norm(r));
      }
      if (m === "POST" && action === "sent") {
        if (!M.isBill(inv)) return refuse("A placeholder is a seat, not a bill — it never gets sent.");
        if (!b.value && inv.paid_at) return refuse("It's marked paid — un-mark paid first.");
        // MARK SENT = FILE WHAT WAS SENT (his rule 10/4/26, built 10/6/26): find his sent email by the invoice # in the subject,
        // file the email and every attachment in this job's file cabinet, and date it the day the email really went out.
        // Not found → it is NOT marked sent and he is told right away; "I know, it's ok" (b.anyway) still moves it to AR.
        const num = String(inv.number || "").trim();
        let sentMsg: any = null, sentDay = today();
        if (b.value) {
          try { sentMsg = await findSentByNumber(num); }
          catch (e: any) { if (!b.anyway) return refuse("No sent email found — couldn't look in Gmail: " + String(e?.message || e)); }
          // No number, or the number isn't in his sent mail (10/21/26): look by the address, take the invoice # and total he actually sent.
          if (!sentMsg) {
            try {
              const [jb] = norm(await sql`SELECT p.address, j.done_at FROM jobs j JOIN properties p ON p.id = j.property_id WHERE j.id = ${inv.job_id}`);
              const from = jb?.done_at || inv.created_at;
              const f = await findSentByAddress(sql, jb, from ? M.addDays(String(from).slice(0, 10), -3) : null);
              if (f) { const row = await linkSentInvoice(sql, inv, f); if (row) return json({ ...row, filed_email: true, found_by_address: f.number }); }
            } catch { /* fall through to the normal not-found message */ }
          }
          if (!sentMsg && !b.anyway) return refuse(`No sent email with "${num || "this invoice's number"}" in the subject or an attachment name — not marked sent.`);
          // THE CHECKER GATE (10/8/26): fix what it can, and anything it can't fix stops Mark sent until he says "I know, it's ok".
          if (inv.qb_id) {
            const chk = await checkAndRecord(sql, inv, norm(await loadJob(inv.job_id)));
            if (chk.problems.length && !b.anyway) return refuse(`Not marked sent — invoice ${num} still has: ${chk.problems.join(" · ")}`);
          }
          if (sentMsg) sentDay = sentDayOf(sentMsg);
          // MARK SENT = APP TOTAL MATCHES THE FINAL SENT INVOICE (his rule 10/6/26): read this invoice's total from QuickBooks
          // and the app's saved total becomes that number before it moves to AR.
          try {
            const t = await qbTotalOf(String(inv.qb_id || ""), num);
            if (t !== null && Math.abs(t - Number(inv.amount)) > 0.004) await sql`UPDATE invoices SET amount = ${t} WHERE id = ${id}`;
          } catch (e) { /* QuickBooks unreachable: the total syncs again the next time the ticket, Invoicing or AR opens */ }
        }
        // Step 5 rule: the real invoice stays future-dated until Mark it sent — then the date and the AR clock become real.
        const [r] = b.value
          ? await sql`UPDATE invoices SET sent_at = ${sentDay}, inv_date = CASE WHEN inv_date IS NULL OR inv_date > ${sentDay}::date THEN ${sentDay}::date ELSE inv_date END WHERE id = ${id} RETURNING *`
          : await sql`UPDATE invoices SET sent_at = NULL WHERE id = ${id} RETURNING *`;
        // the sent email + every attachment go in the job file, once (a re-mark never files it twice)
        const filed = b.value && sentMsg ? await fileSentEmail(sql, inv.job_id, sentMsg, num, sentDay) : 0;
        let dropped: string[] = [];
        if (b.value) { try { dropped = await dropDuplicates(sql, norm(r)); } catch (e: any) { /* the duplicate stays until the next Mark sent */ } }
        if (b.value && inv.qb_id) { try { await qbSetDate(inv.qb_id, norm(r).inv_date); } catch (e: any) { return json({ ...norm(r), dropped, qb_error: "Marked sent, but QuickBooks date didn't change: " + String(e?.message || e) }); } }
        return json({ ...norm(r), filed_email: !!sentMsg, filed_files: filed, dropped });
      }
      if (m === "POST" && action === "qb") {
        const job = norm(await loadJob(inv.job_id));
        const out = await pushInvoiceToQB(sql, id, job);
        return json(out);
      }
      if (m === "POST" && action === "paid") {
        // money came in — it is marked paid even if the number or the amount is still to be filled in
        const miss = b.value ? M.missingToMarkPaid(inv) : [];
        const [r] = await sql`UPDATE invoices SET paid_at = ${b.value ? today() : null} WHERE id = ${id} RETURNING *`;
        return json({ ...norm(r), missing: miss });
      }
    }

    // PUT A QUICKBOOKS CUSTOMER UNDER ITS COMPANY (10/8/26): POST /w/qb-customer-parent {qb_customer_id, parent_name}
    // — the one thing Claude's QuickBooks tools can't do. Name and invoices stay; it just moves under the parent.
    if (kind === "qb-customer-parent" && m === "POST") {
      const b = await body();
      const cid = String(b.qb_customer_id || "").trim(), pname = String(b.parent_name || "").trim();
      if (!cid || !pname) return refuse("Which customer and which parent?");
      const par = ((await qbQuery(`SELECT Id, DisplayName FROM Customer WHERE DisplayName = '${qEsc(pname)}' AND Active = true`)).Customer || [])[0];
      if (!par) return refuse(`No QuickBooks customer named "${pname}".`);
      const cur = (await qb("GET", `customer/${cid}`)).Customer;
      if (cur.ParentRef?.value === par.Id) return json({ id: cur.Id, name: cur.DisplayName, fully_qualified: cur.FullyQualifiedName, parent: par.DisplayName, already: true });
      // BillWithParent is left exactly as it is — changing it is what QuickBooks refuses when the parent has billed for it.
      const out = (await qb("POST", "customer", { Id: cur.Id, SyncToken: cur.SyncToken, sparse: true, DisplayName: cur.DisplayName, ParentRef: { value: par.Id }, Job: true })).Customer;
      return json({ id: out.Id, name: out.DisplayName, fully_qualified: out.FullyQualifiedName, parent: par.DisplayName });
    }
    // CUSTOMER LAYERS (10/8/26): GET /w/qb-customer/:id → its full company › building › tenant name.
    // POST /w/qb-customer-create {name, parent_name} → a new building (or tenant) customer under its parent; an existing one is reused.
    // EVERY QUICKBOOKS CUSTOMER (10/9/26, read-only): GET /w/qb-customers → id, name, full name, parent, level, balance — for putting past customers in their layers.
    // ================= WHO'S WHO — THE LOCKED CUSTOMER MAP (10/11/26) =================
    // GET  /w/whoswho              → every row + per-company QuickBooks tree and flags (builds itself the first time)
    // POST /w/whoswho/prefill      → re-check from the app; confirmed rows are never touched
    // PUT  /w/whoswho/:id          → HIS confirm / fix (the only way a confirmed row ever changes)
    // GET  /w/whoswho/ask          → tickets the app stopped on (the popup)
    // POST /w/whoswho/answer       → his popup answer: {job_id, qb_customer_id} or {job_id, new_tenant_under}
    // POST /w/whoswho/test         → read-only proof: one open ticket per company resolves to its spot; every outstanding invoice read back from QuickBooks vs the map
    if (kind === "whoswho") {
      const built = async () => (norm(await sql`SELECT v, at FROM whoswho_meta WHERE k = 'built'`)[0]?.v) || null;
      if (m === "GET" && !idRaw) {
        let pre: any = null;
        if (!(await built())) { try { pre = await whoswhoPrefill(sql); } catch (e: any) { return refuse(`Couldn't build the map from QuickBooks: ${String(e?.message || e)}`, 502); } }
        const rows = norm(await sql`SELECT w.*, c.name AS customer_name FROM whoswho w LEFT JOIN customers c ON c.id = w.customer_id ORDER BY c.name, w.building, w.tenant`);
        const meta = norm(await sql`SELECT k, v, at FROM whoswho_meta`);
        const log = norm(await sql`SELECT * FROM whoswho_log ORDER BY id DESC LIMIT 60`);
        return json({ rows, companies: meta.find((x: any) => x.k === "companies")?.v || {}, built: meta.find((x: any) => x.k === "built") || null, log, pre });
      }
      if (idRaw === "prefill" && m === "POST") return json(await whoswhoPrefill(sql));
      // RE-APPLY A PAYMENT THE SPOT FIX UNHOOKED (10/12/26, his approval "approved"): moving #4363 to the new Burrito Bar tenant
      // left its $3,000 payment on the old customer, unapplied. His tap moves that payment to the invoice's customer and applies it.
      // Only touches a payment that is fully unapplied and on the invoice's old customer; anything else is reported, not changed.
      if (idRaw === "fix-payment" && m === "POST") {
        const lines: string[] = [];
        const log = async (t: string) => { lines.push(t); await sql`INSERT INTO whoswho_log (row_id, what) VALUES (NULL, ${"QB FIX: " + t})`; };
        const FIX = { invoice: "4363", oldCustomer: "1480 N. Custer Rd Ste 140 - Burrito Bar" };
        const inv = ((await qbQuery(`SELECT * FROM Invoice WHERE DocNumber = '${qEsc(FIX.invoice)}'`)).Invoice || [])[0];
        if (!inv) { await log(`#${FIX.invoice} not found`); return json({ lines }); }
        const old = ((await qbQuery(`SELECT * FROM Customer WHERE DisplayName = '${qEsc(FIX.oldCustomer)}'`)).Customer || [])[0];
        if (!old) { await log(`old customer "${FIX.oldCustomer}" not found`); return json({ lines }); }
        const pays = (await qbQuery(`SELECT * FROM Payment WHERE CustomerRef = '${qEsc(old.Id)}'`)).Payment || [];
        const free = pays.filter((p: any) => Number(p.UnappliedAmt || 0) > 0 && !(p.Line || []).some((l: any) => (l.LinkedTxn || []).length));
        if (!free.length) { await log(`no unapplied payment on "${old.DisplayName}" — found ${pays.length} payment(s), all applied; nothing changed`); return json({ lines }); }
        let bal = Number(inv.Balance || 0);
        for (const p of free) {
          if (!(bal > 0)) break;
          const amt = Math.min(Number(p.TotalAmt || 0), bal);
          if (amt < Number(p.TotalAmt || 0)) { await log(`payment ${p.PaymentRefNum || p.Id} ($${p.TotalAmt}) is bigger than #${FIX.invoice}'s balance $${bal} — left alone`); continue; }
          try {
            await qb("POST", "payment", { Id: p.Id, SyncToken: p.SyncToken, sparse: true, CustomerRef: { value: inv.CustomerRef.value },
              Line: [{ Amount: amt, LinkedTxn: [{ TxnId: inv.Id, TxnType: "Invoice" }] }] });
            bal = Math.round((bal - amt) * 100) / 100;
            await log(`payment ${p.PaymentRefNum || p.Id} ($${amt}, ${p.TxnDate}) moved to "${inv.CustomerRef.name}" and applied to #${FIX.invoice}`);
          } catch (e: any) { await log(`payment ${p.PaymentRefNum || p.Id} could not be moved — ${String(e?.message || e)}`); }
        }
        const back = (await qb("GET", `invoice/${inv.Id}`)).Invoice;
        await log(`read back: #${FIX.invoice} open balance $${back.Balance} (was $${inv.Balance})`);
        return json({ lines });
      }
      if (idRaw === "fix-qb" && m === "POST") {
        const lines: string[] = [];
        const log = async (t: string) => { lines.push(t); await sql`INSERT INTO whoswho_log (row_id, what) VALUES (NULL, ${"QB FIX: " + t})`; };
        for (const f of QB_SPOT_FIXES) { try { await runFix(f, log); } catch (e: any) { await log(`${f.name} stopped — ${String(e?.message || e)}`); } }
        return json({ lines });
      }
      if (id && m === "PUT") {
        const b = await body();
        const [cur] = norm(await sql`SELECT * FROM whoswho WHERE id = ${id}`);
        if (!cur) return refuse("That Who's Who row doesn't exist.", 404);
        const next: any = { bill_name: cur.bill_name, bill_addr: cur.bill_addr, called_in: cur.called_in, qb_customer_id: cur.qb_customer_id, qb_path: cur.qb_path };
        for (const f of ["bill_name", "bill_addr", "called_in"]) if (f in b) next[f] = String(b[f] ?? "").trim();
        const changed: string[] = [];
        if (b.new_tenant_under) {
          const job = norm(await sql`${JOB_COLS(sql)} WHERE j.property_id = ${cur.property_id} ORDER BY j.id DESC`).find((j: any) => W.tenantKey(j.tenant) === cur.tenant_key);
          if (!job) return refuse("No ticket at this spot to name the tenant from.");
          const row = await whoswhoAnswer(sql, job, "", String(b.new_tenant_under), "him (Who's Who screen)");
          next.qb_customer_id = row.qb_customer_id; next.qb_path = row.qb_path; changed.push(`new tenant customer ${row.qb_path}`);
        } else if (b.qb_customer_id) {   // 10/17/26: always re-read the spot from QuickBooks, so a customer moved in QB shows its new path
          const same = String(b.qb_customer_id) === String(cur.qb_customer_id);
          const c = (await qb("GET", `customer/${String(b.qb_customer_id)}`)).Customer;
          if (!c) return refuse("That QuickBooks customer wasn't found.");
          next.qb_customer_id = String(c.Id); next.qb_path = String(c.FullyQualifiedName || c.DisplayName).split(":").map((x: string) => x.trim()).join(" › ");
          if (!same || next.qb_path !== cur.qb_path) changed.push(`QuickBooks spot → ${next.qb_path}`);
        }
        for (const f of ["bill_name", "bill_addr", "called_in"]) if (next[f] !== cur[f]) changed.push(`${f.replace("_", " ")} → ${next[f] || "(blank)"}`);
        // 10/17/26: the row follows its property's customer (1710 N Greenville moved to Jennifer Hill and the row still said Cook Children's Hospital).
        await sql`UPDATE whoswho SET customer_id = COALESCE((SELECT customer_id FROM properties WHERE id = ${cur.property_id}), customer_id), bill_name = ${next.bill_name}, bill_addr = ${next.bill_addr}, called_in = ${next.called_in}, qb_customer_id = ${next.qb_customer_id}, qb_path = ${next.qb_path},
          status = 'confirmed', conflicts = '[]'::jsonb, confirmed_by = 'him', confirmed_at = NOW(), updated_at = NOW() WHERE id = ${id}`;
        await sql`INSERT INTO whoswho_log (row_id, what) VALUES (${id}, ${changed.length ? "fixed: " + changed.join(" · ") : "confirmed as shown"})`;
        const [back] = norm(await sql`SELECT * FROM whoswho WHERE id = ${id}`);       // read back in a separate request
        const here = norm(await sql`${JOB_COLS(sql)} WHERE j.property_id = ${cur.property_id}`).filter((j: any) => W.tenantKey(j.tenant) === cur.tenant_key);
        const resent = await resendStopped(sql, here.map((j: any) => Number(j.id)));
        return json({ ...back, resent });
      }
      if (idRaw === "ask" && m === "GET") {
        const b0 = await built();
        if (!b0) return json({ asks: [] });
        const rows = norm(await sql`SELECT * FROM whoswho`);
        const asked = norm(await sql`SELECT job_id, why FROM whoswho_ask`);
        // New tickets since the map was built (old customers join the map only when a new ticket comes in), plus every ticket a QuickBooks write stopped on.
        const fresh = norm(await sql`${JOB_COLS(sql)} WHERE j.tag <> 'BID' AND j.done_at IS NULL AND j.created_at > ${b0.at}::timestamptz`);
        const stopped = asked.length ? norm(await sql`${JOB_COLS(sql)} WHERE j.id = ANY(${asked.map((a: any) => Number(a.job_id))}::int[])`) : [];
        const companies = norm(await sql`SELECT v FROM whoswho_meta WHERE k = 'companies'`)[0]?.v || {};
        const seen = new Set<number>(), asks: any[] = [];
        for (const j of stopped) {   // 10/17/26: a new ticket with no greened day is never asked about
          if (seen.has(Number(j.id))) continue; seen.add(Number(j.id));
          const d = W.mapDecision(rows, mapTicket(j));
          if (d.ok) { await sql`DELETE FROM whoswho_ask WHERE job_id = ${j.id}`; continue; }
          const bk = W.canonicalBuilding(j.address, j.city);
          const same = rows.filter((r: any) => W.canonicalBuilding(r.building, r.city) === bk && W.sameCity(r.city, j.city));
          const bld = same.find((r: any) => r.building_qb_id) || null;
          // 10/27/26: "it was right but it never gave me a chance to say yes" — when the map has no row yet, offer the QuickBooks
          // customer(s) at this same building as one-tap answers, the tenant's own spot first.
          const tree0 = companies[j.customer_id]?.tree || [];
          const tk = W.tenantKey(j.tenant);
          const atBuilding = tree0.filter((c: any) => { const leaf = String(c.path).split(" › ").pop() || ""; const lk = W.canonicalBuilding(leaf, j.city); return lk === bk || lk.startsWith(bk + " "); })
            .map((c: any) => ({ qb_customer_id: c.id, label: c.path, tenant: j.tenant, hit: tk && W.tenantKey(c.path).includes(tk) ? 1 : 0 }))
            .sort((x: any, y: any) => y.hit - x.hit);
          const choices = same.filter((r: any) => r.qb_customer_id).map((r: any) => ({ qb_customer_id: r.qb_customer_id, label: r.qb_path, tenant: r.tenant }));
          for (const c of atBuilding) if (!choices.some((x: any) => String(x.qb_customer_id) === String(c.qb_customer_id))) choices.push({ qb_customer_id: c.qb_customer_id, label: c.label, tenant: c.tenant });
          if (atBuilding[0]?.hit) { const i = choices.findIndex((x: any) => String(x.qb_customer_id) === String(atBuilding[0].qb_customer_id)); if (i > 0) choices.unshift(...choices.splice(i, 1)); }
          asks.push({ job_id: j.id, ticket: M.ticketName(j), customer: j.customer_name, address: j.address, city: j.city, tenant: j.tenant,
            why: asked.find((a: any) => Number(a.job_id) === Number(j.id))?.why || d.why,
            row_id: d.row?.id || null,
            choices,
            new_under: bld && String(j.tenant || "").trim() ? { id: bld.building_qb_id, label: bld.building_qb_path } : null,
            tree: (companies[j.customer_id]?.tree || []) });
        }
        return json({ asks });
      }
      if (idRaw === "answer" && m === "POST") {
        const b = await body();
        const job = norm(await loadJob(Number(b.job_id)));
        if (!job) return refuse("That ticket doesn't exist.", 404);
        if (!b.qb_customer_id && !b.new_tenant_under) return refuse("Pick a customer or a building.");
        const row = await whoswhoAnswer(sql, job, String(b.qb_customer_id || ""), String(b.new_tenant_under || ""), "him (popup)");
        const back = W.mapDecision(norm(await sql`SELECT * FROM whoswho`), mapTicket(job));   // read back: the ticket now matches his row
        // 10/14/26: once he answers, any green day this ticket was stopped on goes to QuickBooks now — not left sitting as owed.
        const sent: string[] = [], notSent: string[] = [];
        if (APP_GREEN_SENDS_QB && back.ok && back.row.id === row.id) {   // 11/4/26: off — QuickBooks goes from Daily Payroll
          const { owed } = await owedList();
          for (const o of owed.filter((x: any) => Number(x.job.id) === Number(job.id))) {
            if (o.suggested == null) { notSent.push(`${mdyy(o.work_date)}: not priced — open the ticket's red pill`); continue; }
            try { const r = await pushPlaceholderToQB(sql, o, o.suggested); sent.push(`${mdyy(o.work_date)} → #${r.number}`); }
            catch (e: any) { notSent.push(`${mdyy(o.work_date)}: ${String(e?.message || e)}`); }
          }
        }
        if (back.ok && back.row.id === row.id) { const r = await resendStopped(sql, [Number(job.id)]); sent.push(...r.sent); notSent.push(...r.notSent); }
        return json({ row, matches: back.ok && back.row.id === row.id, sent, notSent });
      }
      if (idRaw === "test" && m === "POST") {
        const rows = norm(await sql`SELECT * FROM whoswho`);
        const open = norm(await OUTSTANDING_JOBS(sql));
        const invs = open.length ? norm(await sql`SELECT i.* FROM invoices i WHERE i.job_id = ANY(${open.map((j: any) => Number(j.id))}::int[]) AND COALESCE(i.qb_id, '') <> '' AND i.amount > 0 AND i.paid_at IS NULL AND i.zeroed_by IS NULL`) : [];
        const qbI = new Map((await qbInvoicesById(invs.map((i: any) => i.qb_id))).map((x: any) => [String(x.Id), x]));
        const out: any = {};
        for (const j of open) {
          const co = out[j.customer_id] ||= { customer: j.customer_name, ticket: null, invoices: [] };
          const d = W.mapDecision(rows, mapTicket(j));
          if (!co.ticket || (!co.ticket.ok && d.ok)) co.ticket = { ticket: M.ticketName(j), id: j.id, ok: d.ok, lands: d.ok ? d.row.qb_path : "", why: d.ok ? "" : d.why };
          for (const i of invs.filter((x: any) => Number(x.job_id) === Number(j.id))) {
            const q: any = qbI.get(String(i.qb_id));
            const want = d.ok ? d.row : null;
            const billLine = String(q?.BillAddr?.Line1 || "").trim();
            co.invoices.push({ number: i.number, kind: i.kind, ticket: M.ticketName(j), in_qb: q ? String(q.CustomerRef?.name || "") : "not found in QuickBooks",
              map: want ? want.qb_path : "(no confirmed row)", spot_ok: !!(q && want && String(q.CustomerRef?.value) === String(want.qb_customer_id)),
              bill_ok: i.kind !== "real" || !!(want && billLine.toLowerCase() === String(want.bill_name || "").trim().toLowerCase()), bill_in_qb: billLine });
          }
        }
        return json(out);
      }
    }
    if (kind === "qb-customers" && m === "GET") {
      const out: any[] = [];
      for (let start = 1; start < 5000; start += 1000) {
        const page = (await qbQuery(`SELECT * FROM Customer WHERE Active = true STARTPOSITION ${start} MAXRESULTS 1000`)).Customer || [];
        out.push(...page.map((c: any) => ({ id: c.Id, name: c.DisplayName, full: c.FullyQualifiedName, parent_id: c.ParentRef?.value || null, level: c.Level || 0, balance: c.Balance, bill_with_parent: !!c.BillWithParent })));
        if (page.length < 1000) break;
      }
      return json(out);
    }
    if (kind === "qb-customer" && id && m === "GET") {
      const c = (await qb("GET", `customer/${id}`)).Customer;
      return json({ id: c.Id, name: c.DisplayName, fully_qualified: c.FullyQualifiedName, parent_id: c.ParentRef?.value || null, level: c.Level || 0, active: c.Active });
    }
    // POST /w/qb-customer/:id/inactive → make a leftover empty customer inactive (QuickBooks' version of delete; it refuses if anything is open).
    if (kind === "qb-customer" && id && action === "inactive" && m === "POST") {
      const c = (await qb("GET", `customer/${id}`)).Customer;
      if (Number(c.Balance || 0) !== 0) return refuse(`${c.DisplayName} still has $${c.Balance} open — not touched.`);
      const out = (await qb("POST", "customer", { Id: c.Id, SyncToken: c.SyncToken, sparse: true, Active: false })).Customer;
      return json({ id: out.Id, name: out.DisplayName, active: out.Active });
    }
    // POST /w/qb-customer/:id/active → bring back a customer that was made inactive ("deleted") in QuickBooks, under its original name.
    if (kind === "qb-customer" && id && action === "active" && m === "POST") {
      const c = (await qb("GET", `customer/${id}`)).Customer;
      const name = String(c.DisplayName || "").replace(/\s*\(deleted(?:-\d+)?\)\s*$/i, "").trim();
      const out = (await qb("POST", "customer", { Id: c.Id, SyncToken: c.SyncToken, sparse: true, Active: true, DisplayName: name })).Customer;
      return json({ id: out.Id, name: out.DisplayName, fully_qualified: out.FullyQualifiedName, active: out.Active });
    }
    if (kind === "qb-customer-create" && m === "POST") {
      const b = await body();
      const name = String(b.name || "").trim(), pname = String(b.parent_name || "").trim();
      if (!name || !pname) return refuse("Which name and which parent?");
      const par = ((await qbQuery(`SELECT Id FROM Customer WHERE DisplayName = '${qEsc(pname)}' AND Active = true`)).Customer || [])[0];
      if (!par) return refuse(`No QuickBooks customer named "${pname}".`);
      const had = ((await qbQuery(`SELECT Id, DisplayName, FullyQualifiedName FROM Customer WHERE DisplayName = '${qEsc(name)}' AND Active = true`)).Customer || [])[0];
      if (had) return json({ id: had.Id, name: had.DisplayName, fully_qualified: had.FullyQualifiedName, existed: true });
      // Same tenant at the same building under ANY spelling (10/15/26) → never a second customer; the old one is handed back.
      const pn = W.parseQbName(name);
      const same = pn.tenant ? W.findTenantCustomers(await qbAllCustomers(), pn.building, "", pn.tenant) : [];
      if (same.length) return json({ id: same[0].Id, name: same[0].DisplayName, fully_qualified: same[0].FullyQualifiedName, existed: true, also: same.slice(1).map((c: any) => c.DisplayName) });
      const out = (await qb("POST", "customer", { DisplayName: name, ParentRef: { value: par.Id }, Job: true, BillWithParent: false })).Customer;
      return json({ id: out.Id, name: out.DisplayName, fully_qualified: out.FullyQualifiedName, created: true });
    }
    // ================= INVOICE CHECKER (10/8/26) =================
    // POST /w/invoice-check/:id → check one invoice (app id) now. (The hourly sweep was deleted 10/22/26 at his order — never used.)
    if (kind === "invoice-check" && id && m === "POST") {
      const [inv] = norm(await sql`SELECT * FROM invoices WHERE id = ${id}`);
      if (!inv) return refuse("That invoice doesn't exist.", 404);
      const r = await checkAndRecord(sql, inv, norm(await loadJob(inv.job_id)));
      return json({ number: inv.number, ...r });
    }
    // ================= INVOICING PAGE =================
    // INVOICE PDF (10/4/26): the QuickBooks PDF of one invoice (by its QuickBooks id), so it can go into an email draft he sends himself.
    if (kind === "qb-pdf" && id && m === "GET") {
      const t = await qbToken();
      const what = url.searchParams.get("type") === "estimate" ? "estimate" : "invoice";   // ?type=estimate → the estimate's PDF (10/8/26)
      const res = await fetch(`${QB_API}/${t.realm_id}/${what}/${id}/pdf?minorversion=75`, { headers: { authorization: `Bearer ${t.access_token}`, accept: "application/pdf" } });
      if (!res.ok) return refuse("QuickBooks would not give the PDF (" + res.status + ").");
      return new Response(await res.arrayBuffer(), { headers: { "content-type": "application/pdf" } });
    }
    // TO-DO LIST (10/5/26, his ask): the to-do list next to Talk in the top bar. Saved on the server so every computer sees the same list.
    if (kind === "todo") {
      const store = getStore({ name: "settings", consistency: "strong" });
      if (m === "GET") return json((await store.get("todo", { type: "json" })) || []);
      if (m === "PUT") {
        const b = await body();
        const items = (Array.isArray(b && b.items) ? b.items : []).filter((x: any) => x && String(x.text || "").trim()).map((x: any) => ({ id: String(x.id || ""), text: String(x.text).trim(), done: !!x.done,
          // JOB WITH TASKS (10/5/26): a to-do can hold its own tasks, each with a check box
          subs: (Array.isArray(x.subs) ? x.subs : []).filter((s: any) => s && String(s.text || "").trim()).map((s: any) => ({ id: String(s.id || ""), text: String(s.text).trim(), done: !!s.done })) }));
        await store.setJSON("todo", items);
        return json(items);
      }
    }
    // INVOICING TICKET ORDER (10/4/26, his rule): the order he drags tickets into is saved on the server, so every computer (his laptop, Ashley) sees the same order.
    if (kind === "inv-order") {
      const store = getStore({ name: "settings", consistency: "strong" });
      const cur: any = (await store.get("inv-order", { type: "json" })) || {};
      if (m === "GET") return json(cur);
      if (m === "PUT") {
        const b = await body();
        if (b && b.section) cur[String(b.section)] = (Array.isArray(b.order) ? b.order : []).map((x: any) => String(x));
        await store.setJSON("inv-order", cur);
        return json(cur);
      }
    }
    if (kind === "invoicing" && m === "GET") {
      // Rule 5: an unsent real invoice stays future-dated (2 days out) so it never hits AR early.
      // Same one rule as the QuickBooks-date check (settleUnsent): sent in Gmail → marked sent; not sent → 2 days out, app and QuickBooks.
      for (const r of norm(await sql`SELECT * FROM invoices WHERE kind = 'real' AND sent_at IS NULL AND paid_at IS NULL AND covers_through IS NOT NULL AND inv_date <= ${today()}::date`)) {
        try { await settleUnsent(sql, r); } catch { /* QuickBooks date syncs on the next open */ }
      }
      const done = norm(await sql`${JOB_COLS(sql)} WHERE j.tag <> 'BID' AND j.done_at IS NOT NULL ORDER BY j.done_at`);
      const ids = done.map((j: any) => j.id);
      const invs = ids.length ? norm(await sql`SELECT * FROM invoices WHERE job_id = ANY(${ids}::int[])`) : [];
      const tickets = done.map((j: any) => ({ ...j, invoices: invs.filter((i: any) => i.job_id === j.id) }))
        .filter((j: any) => M.inInvoicing(j, j.invoices) || (j.tabled_at && !j.no_charge));
      // Placeholders owed: every stop on a GREEN day on an R / CO / UC ticket with no priced seat for that day. JC never.
      const { owed, greens, shares, jobIds, owedJobs } = await owedList();
      // Ready to bill — fills itself (green day not billed yet; scope and pictures never hold it, 10/2/26), dollars from the rules
      const allMat = jobIds.length ? norm(await sql`SELECT l.job_id, l.line_total, s.inv_date FROM supply_lines l JOIN supply_invoices s ON s.id = l.invoice_id WHERE l.job_id = ANY(${jobIds}::int[]) AND NOT EXISTS (SELECT 1 FROM supply_qb q WHERE q.invoice_id = l.invoice_id AND q.job_id = l.job_id AND q.amount > 0)`) : [];
      const readyInvs = jobIds.length ? norm(await sql`SELECT * FROM invoices WHERE job_id = ANY(${jobIds}::int[])`) : [];
      const ready = owedJobs.map((j: any) => { const mine = readyInvs.filter((i: any) => i.job_id === j.id); const r = M.readyToBill(j, shares, allMat, mine); return r ? { ...r, job: j, invoice: M.writeRealInvoice(j, r, mine, today(), j.bill_price) } : null; }).filter(Boolean);
      // Billed a trip at a time — still working: open tickets with a bill that isn't paid (old board drawTickets)
      const openJobs = norm(await sql`${JOB_COLS(sql)} WHERE j.tag <> 'BID' AND (j.done_at IS NULL OR j.tag IN ('JC','UC')) AND j.tabled_at IS NULL AND EXISTS
        (SELECT 1 FROM invoices i WHERE i.job_id = j.id AND i.kind IN ('real','draw') AND i.paid_at IS NULL)`);
      const oIds = openJobs.map((j: any) => j.id);
      const oInvs = oIds.length ? norm(await sql`SELECT * FROM invoices WHERE job_id = ANY(${oIds}::int[])`) : [];
      const props = [...new Set(openJobs.map((j: any) => j.property_id))];
      const pJobs = props.length ? norm(await sql`SELECT id, tag, property_id FROM jobs WHERE property_id = ANY(${props}::int[])`) : [];
      const pInvs = props.length ? norm(await sql`SELECT i.*, j.property_id FROM invoices i JOIN jobs j ON j.id = i.job_id WHERE j.property_id = ANY(${props}::int[])`) : [];
      const draws = openJobs.map((j: any) => ({ ...j, invoices: oInvs.filter((i: any) => i.job_id === j.id), aging: M.drawAging(j, oInvs, today()),
        contract: M.contractFor(j, pJobs.filter((x: any) => x.property_id === j.property_id), pInvs.filter((x: any) => x.property_id === j.property_id)) }));
      const lastDay = norm(await sql`SELECT job_id, MAX(work_date) AS d FROM stops GROUP BY job_id`);
      const cost = await costFor([...tickets.map((t: any) => t.id), ...oIds]);
      const withCost = (t: any) => ({ ...t, cost: cost[t.id] || 0, last_work_date: (lastDay.find((x: any) => x.job_id === t.id) || {}).d || null });
      const tabledOpen = norm(await sql`${JOB_COLS(sql)} WHERE j.tag <> 'BID' AND j.done_at IS NULL AND j.tabled_at IS NOT NULL ORDER BY j.tabled_at`);
      const tIds = tabledOpen.map((j: any) => j.id);
      const tInvs = tIds.length ? norm(await sql`SELECT * FROM invoices WHERE job_id = ANY(${tIds}::int[])`) : [];
      const allTickets = [...tickets, ...tabledOpen.map((j: any) => ({ ...j, invoices: tInvs.filter((i: any) => i.job_id === j.id) }))];
      return json({ tickets: allTickets.map(withCost), draws: draws.map(withCost), owed, ready, today: today() });
    }

    // ================= FOLD DOUBLED PLACEHOLDERS (10/7/26) =================
    // Every non-JC ticket carrying more than one open placeholder gets them folded into its oldest one — the same fold
    // a green day runs on its own ticket. Reports ticket by ticket what it did and what it could not do, and why.
    if (kind === "placeholder-fold" && m === "POST") {
      const rows = norm(await sql`SELECT job_id FROM invoices WHERE kind = 'placeholder' AND amount > 0 AND zeroed_by IS NULL GROUP BY job_id HAVING COUNT(*) > 1`);
      const done: string[] = [], errors: string[] = [];
      for (const r of rows) {
        const job = norm(await loadJob(Number(r.job_id)));
        if (!job) { errors.push(`ticket #${r.job_id}: has open placeholders but the ticket was not found — left alone`); continue; }
        if (!M.canPlaceholder(job.tag)) { errors.push(`${tixLabel(job)}: a JC carrying open placeholders — left alone, check it by hand`); continue; }
        try { const f = await foldOpenPlaceholders(sql, job); done.push(`${tixLabel(job)}: ${f.folded} folded into #${f.into}, now ${M.money(f.total)}`); errors.push(...f.errors); }
        catch (e: any) { errors.push(String(e?.message || e)); }
      }
      return json({ done, errors });
    }

    // ================= PLACEHOLDER → QUICKBOOKS (button on Placeholders owed) =================
    if (kind === "placeholder-qb" && m === "POST") {
      const b = await body();
      const { owed } = await owedList();
      const o = owed.find((x: any) => x.job.id === Number(b.job_id) && x.work_date === b.work_date);
      if (!o) return refuse("That day isn't owed a placeholder — it's not green, already seated, or covered by a real invoice.");
      const amount = b.amount === "" || b.amount == null ? o.suggested : Number(b.amount);
      return json(await pushPlaceholderToQB(sql, o, M.round2(Number(amount))), 201);
    }

    // ================= WRITE THE INVOICE FROM "READY TO BILL" (his button, never automatic) =================
    if (kind === "bill" && id && m === "POST") {
      const b = await body();
      const job = norm(await loadJob(id));
      if (!job) return refuse("That ticket doesn't exist.", 404);
      const greens = norm(await sql`SELECT work_date FROM green_days WHERE green`).map((g: any) => g.work_date);
      const { stops, crewDays } = await shareRowsFor(greens);
      const crew = norm(await sql`SELECT * FROM crew`);
      const shares = M.stopShares({ stops, crew, crewDays });
      const mat = norm(await sql`SELECT l.job_id, l.line_total, s.inv_date FROM supply_lines l JOIN supply_invoices s ON s.id = l.invoice_id WHERE l.job_id = ${id} AND NOT EXISTS (SELECT 1 FROM supply_qb q WHERE q.invoice_id = l.invoice_id AND q.job_id = l.job_id AND q.amount > 0)`);
      const invs = norm(await sql`SELECT * FROM invoices WHERE job_id = ${id}`);
      const r = M.readyToBill(job, shares, mat, invs);
      if (!r) return refuse("That ticket isn't ready to bill — it needs a green day not billed yet.");
      const w = M.writeRealInvoice(job, r, invs, today(), b.amount === "" || b.amount == null ? job.bill_price : b.amount);
      // IT WRITES EITHER WAY. No price yet and no scope typed yet are notes on the invoice, not a wall.
      const billMiss = [...(w.amount > 0 ? [] : ["the dollar amount"]), ...(w.scope.trim() ? [] : ["the scope of work — it goes on the invoice word for word"])];
      const client = await db.pool.connect();
      let ins_id = 0;
      try {
        await client.query("BEGIN");
        const ins = await client.query(`INSERT INTO invoices (job_id, kind, name, number, amount, inv_date, covers_through, memo, scope) VALUES ($1, 'real', $2, '', $3, $4, $5, $6, $7) RETURNING id`,
          [id, w.name, Number(w.amount) || 0, w.inv_date, w.covers_through, w.memo, w.scope]);
        // NO zeroing here (his law 9/28): the placeholders it replaces go to $0 only after this invoice is in QuickBooks — see zeroReplacedPlaceholders
        ins_id = ins.rows[0].id;
        await client.query(`UPDATE jobs SET bill_price = NULL WHERE id = $1`, [id]);   // his price was for this invoice only
        await client.query("COMMIT");
      } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
      const newId = ins_id;
      // straight into QuickBooks; only if it lands there do the placeholders get zeroed. If QuickBooks refuses, the invoice stays
      // in the app with the reason and a Send to QuickBooks button — and the placeholders stay whole.
      let qbOut: any = null, qbErr = "";
      try { qbOut = await pushInvoiceToQB(sql, newId, job); } catch (e: any) { qbErr = String(e?.message || e); }
      if (qbOut?.zero_error) qbErr = [qbErr, qbOut.zero_error].filter(Boolean).join(" · ");
      return json({ invoice_id: newId, amount: w.amount, through: w.covers_through, inv_date: w.inv_date, memo: w.memo, zeroed: qbOut ? w.zero.length : 0, qb: qbOut, qb_error: qbErr, missing: billMiss }, 201);
    }

    // ================= SUPPLY INVOICES FROM HIS EMAIL =================
    if (kind === "supply-mail") {
      const q0 = 'after:2026/01/01 has:attachment filename:pdf (invoice OR "credit memo" OR statement)';
      // who is sending him invoices — he says which of these are supply houses
      if (m === "GET" && idRaw === "senders") {
        const list = await gmail("messages?maxResults=120&q=" + encodeURIComponent(q0));
        const counts: Record<string, number> = {};
        for (const m0 of (list.messages || []).slice(0, 60)) {
          const msg = await gmail(`messages/${m0.id}?format=metadata&metadataHeaders=From`);
          const from = headerOf(msg, "From");
          const addr = (from.match(/<([^>]+)>/) || [, from])[1].toLowerCase();
          counts[addr] = (counts[addr] || 0) + 1;
        }
        return json({ senders: Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([addr, n]) => ({ addr, n })) });
      }
      // pull them in: one supply invoice per PDF, the paper attached, the lines it can read
      if (m === "POST" && idRaw === "import") {
        const b = await body();
        const senders: string[] = (b.senders || []).map((s: string) => String(s).toLowerCase());
        if (!senders.length) return refuse("No senders were ticked, so there is nothing to read.", 400);
        const houseOf: Record<string, string> = b.houses || {};
        const q = q0 + " (" + senders.map(s => `from:${s}`).join(" OR ") + ")";
        const list = await gmail("messages?maxResults=" + (Number(b.max) || 20) + "&q=" + encodeURIComponent(q));
        const made: any[] = [], skipped: any[] = [];
        for (const m0 of (list.messages || [])) {
          const [seen] = norm(await sql`SELECT id FROM mail_items WHERE message_id = ${m0.id}`);
          if (seen) continue;
          const msg = await gmail(`messages/${m0.id}?format=full`);
          const from = headerOf(msg, "From");
          const addr = (from.match(/<([^>]+)>/) || [, from])[1].toLowerCase();
          const house = houseOf[addr] || from.replace(/<.*/, "").replace(/"/g, "").trim() || addr;
          const when = new Date(Number(msg.internalDate || Date.now())).toISOString().slice(0, 10);
          const atts = attachmentsOf(msg.payload).filter((a: any) => PDF_RE.test(a.name));
          if (!atts.length) {
            skipped.push({ subject: headerOf(msg, "Subject"), why: "no PDF on it" });
            // write it down so it is never looked at twice — otherwise it sits at the front of every batch
            await sql`INSERT INTO mail_items (message_id, from_addr, subject, sent_at, snippet, state, what, attachments)
              VALUES (${m0.id}, ${from}, ${headerOf(msg, "Subject")}, ${new Date(Number(msg.internalDate || Date.now())).toISOString()}, ${(msg.snippet || "").slice(0, 400)}, 'filed', 'Looked at — no PDF on it', 0) ON CONFLICT (message_id) DO NOTHING`;
            continue;
          }
          for (const a of atts) {
            const data = await gmail(`messages/${m0.id}/attachments/${a.id}`);
            const bytes = Buffer.from(String(data.data || "").replace(/-/g, "+").replace(/_/g, "/"), "base64");
            const read = readInvoiceText(pdfText(bytes));
            const number = read.number || a.name.replace(/\.pdf$/i, "");
            const [dupe] = norm(await sql`SELECT id FROM supply_invoices WHERE LOWER(house) = ${house.toLowerCase()} AND number = ${number}`);
            if (dupe) { skipped.push({ house, number, why: "already in" }); continue; }
            const [inv] = norm(await sql`INSERT INTO supply_invoices (house, number, inv_date, due_date, po, amount, notes, needs_reading)
              VALUES (${house}, ${number}, ${read.inv_date || when}, ${read.due_date}, ${read.po}, ${read.amount}, ${"From " + from}, ${read.lines.length === 0 || read.amount === 0}) RETURNING *`);
            for (const l of read.lines) await sql`INSERT INTO supply_lines (invoice_id, sku, description, qty, unit, unit_price, line_total)
              VALUES (${inv.id}, '', ${l.description}, ${l.qty}, ${l.unit}, ${l.unit_price}, ${l.line_total})`;
            // the paper rides with it
            const chunks = chunkCount(bytes.length);
            const key = `supply-${inv.id}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
            const store = getStore({ name: "job-files", consistency: "strong" });
            for (let n = 0; n < chunks; n++) await store.set(`${key}/${n}`, bytes.subarray(n * CHUNK_BYTES, (n + 1) * CHUNK_BYTES));
            await sql`INSERT INTO files (supply_invoice_id, drawer, name, content_type, size_bytes, chunks, blob_key, complete)
              VALUES (${inv.id}, 'Paper', ${a.name}, 'application/pdf', ${bytes.length}, ${chunks}, ${key}, TRUE)`;
            made.push({ id: inv.id, house, number, amount: read.amount, lines: read.lines.length, date: inv.inv_date });
          }
          await sql`INSERT INTO mail_items (message_id, from_addr, subject, sent_at, snippet, state, what, attachments)
            VALUES (${m0.id}, ${from}, ${headerOf(msg, "Subject")}, ${new Date(Number(msg.internalDate || Date.now())).toISOString()}, ${(msg.snippet || "").slice(0, 400)}, 'filed',
              ${"Supply invoice → " + house}, ${atts.length}) ON CONFLICT (message_id) DO NOTHING`;
        }
        return json({ made, skipped, looked_at: (list.messages || []).length });
      }
    }

    // ================= MAIL =================
    if (kind === "mail") {
      // FILE A WHOLE EMAIL THREAD INTO A TICKET (10/8/26, his ask: "everything from the email that was sent goes in the customer file").
      // Every email in the thread (.eml) and every attachment lands in that ticket's file cabinet. Already-filed ones are skipped.
      if (m === "POST" && idRaw === "file-thread") {
        const b = await body();
        const job = norm(await loadJob(Number(b.job_id)));
        if (!job) return refuse("Which ticket? That one isn't on the book.", 404);
        const t = await gmail(`threads/${encodeURIComponent(String(b.thread_id || ""))}?format=full`);
        let emails = 0, files = 0;
        for (const msg of (t.messages || [])) {
          const when = new Date(Number(msg.internalDate || Date.now())).toISOString();
          await fileEmail(sql, job.id, msg.id, headerOf(msg, "Subject"), when); emails++;
          for (const a of attachmentsOf(msg.payload)) { await fileAttachment(sql, job.id, msg.id, a); files++; }
        }
        return json({ job_id: job.id, emails, files });
      }
      if (m === "GET" && !id) {
        const needs = norm(await sql`SELECT mi.*, j.tag, j.title, p.address, p.city, c.name AS customer_name
          FROM mail_items mi LEFT JOIN jobs j ON j.id = mi.job_id LEFT JOIN properties p ON p.id = j.property_id LEFT JOIN customers c ON c.id = p.customer_id
          WHERE mi.state = 'needs_you' ORDER BY mi.sent_at DESC NULLS LAST`);
        const filed = norm(await sql`SELECT mi.*, j.tag, j.title, p.address, p.city, c.name AS customer_name
          FROM mail_items mi LEFT JOIN jobs j ON j.id = mi.job_id LEFT JOIN properties p ON p.id = j.property_id LEFT JOIN customers c ON c.id = p.customer_id
          WHERE mi.state = 'filed' ORDER BY mi.sent_at DESC NULLS LAST LIMIT 20`);
        const import_problems = norm(await sql`SELECT l.*, j.tag, j.title, p.address, p.city
          FROM mail_import_log l LEFT JOIN jobs j ON j.id = l.job_id LEFT JOIN properties p ON p.id = j.property_id
          WHERE l.dismissed_at IS NULL ORDER BY l.id DESC LIMIT 80`);
        return json({ needs_you: needs, filed, import_problems });
      }
      if (m === "POST" && idRaw === "problem" && action && /^\d+$/.test(action)) {
        await sql`UPDATE mail_import_log SET dismissed_at = NOW() WHERE id = ${Number(action)}`;
        return json({ dismissed: Number(action) });
      }
      // THE WHOLE-INBOX SWEEP IS OFF (9/21/26). "Nothing else in my inbox is ever read."
      // The only mail the app reads on its own is what sits in the five SMS labels (below).
      if (m === "POST" && idRaw === "scan") {
        return json({ off: true, why: "The whole-inbox read is off. Only the SMS/BID, SMS/R, SMS/CO, SMS/JC and SMS/UC labels are read.", looked_at: 0, filed: 0, needs_you: 0 });
      }

      // THE FIVE LABELS. One email per call, so nothing times out; the 15-minute check calls it until
      // the labels are empty. If every label is empty it returns straight away — Claude is never called.
      if (m === "POST" && idRaw === "labels") {
        // !SMS/SUPPLY (9/22/26): "Add a label for supply houses." An email under this label is a supply-house
        // bill. It goes on the Supply Houses book — never a job file, never a ticket. The PDF rides with it,
        // lines land on no job until he places them, and the label comes off. One email per call, like the rest.
        let excludeCrm = false;
        let supplyLabelId = "";
        {
          const labelList: any[] = (await gmail("labels")).labels || [];
          const sup = labelList.find((l: any) => String(l.name).toLowerCase() === "!sms/supply");
          supplyLabelId = sup?.id || "";
          excludeCrm = !!labelList.find((l: any) => String(l.name).toLowerCase() === "crm imported");
          const slMsgs: any[] = supplyLabelId ? await listLabeled(supplyLabelId, excludeCrm) : [];
          const supplyIds = slMsgs.map((m0: any) => m0.id);
          const supplyKnown = supplyIds.length ? norm(await sql`SELECT message_id, state, job_id, import_label FROM mail_items WHERE message_id = ANY(${supplyIds}::text[])`) : [];
          const supplyMap = new Map(supplyKnown.map((r: any) => [r.message_id, r]));
          for (const s0 of slMsgs) {
            const seenS: any = supplyMap.get(s0.id);
            if (seenS?.state === "importing") {
              const [won] = norm(await sql`UPDATE mail_items SET created_at = NOW() WHERE message_id = ${s0.id} AND state = 'importing' AND created_at < NOW() - INTERVAL '2 minutes' RETURNING id`);
              if (!won) return json({ counts: { "!SMS/SUPPLY": slMsgs.length }, done: null, left: 1, reader: "supply" });
            } else if (seenS) {
              const again = repushReason(seenS.import_label, "!SMS/SUPPLY", "", "");
              if (again) await noteOnce(sql, s0.id, "repush:SUPPLY", again, seenS.job_id || null);
              continue;
            }
            if (!seenS) {
              const [claimed] = norm(await sql`INSERT INTO mail_items (message_id, from_addr, subject, sent_at, snippet, state, what, thread_id, label_kept)
                VALUES (${s0.id}, '', '', NOW(), '', 'importing', 'Importing !SMS/SUPPLY', ${s0.threadId || ""}, FALSE)
                ON CONFLICT (message_id) DO NOTHING RETURNING id`);
              if (!claimed) {
                const [have] = norm(await sql`SELECT state, job_id, import_label FROM mail_items WHERE message_id = ${s0.id}`);
                if (have && have.state !== "importing") {
                  const again = repushReason(have.import_label, "!SMS/SUPPLY", "", "");
                  if (again) await noteOnce(sql, s0.id, "repush:SUPPLY", again, have.job_id || null);
                  continue;
                }
                const [won] = norm(await sql`UPDATE mail_items SET created_at = NOW() WHERE message_id = ${s0.id} AND state = 'importing' AND created_at < NOW() - INTERVAL '2 minutes' RETURNING id`);
                if (!won) return json({ counts: { "!SMS/SUPPLY": slMsgs.length }, done: null, left: 1, reader: "supply" });
              }
            }
            const msg = await gmail(`messages/${s0.id}?format=full`);
            const from = headerOf(msg, "From"), subject = headerOf(msg, "Subject");
            const sentAt = new Date(Number(msg.internalDate || Date.now())).toISOString();
            const fromName = from.replace(/<.*/, "").replace(/"/g, "").trim();
            const addr = ((from.match(/<([^>]+)>/) || [, from])[1] || "").toLowerCase();
            // the house already on the book whose name shows in who sent it — otherwise the sender's own name
            const w1 = (t: string) => String(t || "").toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter((w: string) => w.length > 2)[0] || "";
            const hay = `${fromName} ${addr} ${subject}`.toLowerCase().replace(/[^a-z0-9 ]/g, " ");
            const hit = norm(await sql`SELECT name FROM supply_houses`).find((h: any) => w1(h.name) && hay.includes(w1(h.name)));
            const house = hit?.name || fromName || addr;
            const pdfs = attachmentsOf(msg.payload).filter((a: any) => PDF_RE.test(a.name));
            const made: any[] = [];
            for (const a of (pdfs.length ? pdfs : [null])) {
              let bytes: Buffer | null = null, read: any;
              if (a) {
                const data = await gmail(`messages/${s0.id}/attachments/${a.id}`);
                bytes = Buffer.from(String(data.data || "").replace(/-/g, "+").replace(/_/g, "/"), "base64");
                read = readInvoiceText(pdfText(bytes));
              } else read = readInvoiceText(bodyText(msg.payload));   // no PDF: read the email itself
              const number = read.number || (a ? a.name.replace(/\.pdf$/i, "") : "");
              if (number) { const [dupe] = norm(await sql`SELECT id FROM supply_invoices WHERE LOWER(house) = ${house.toLowerCase()} AND number = ${number}`); if (dupe) continue; }
              const [inv] = norm(await sql`INSERT INTO supply_invoices (house, number, inv_date, due_date, po, amount, notes, needs_reading)
                VALUES (${house}, ${number}, ${read.inv_date || sentAt.slice(0, 10)}, ${read.due_date}, ${read.po}, ${read.amount}, ${`Came in on the !SMS/SUPPLY label · ${from} · ${subject}`}, ${read.lines.length === 0 || read.amount === 0}) RETURNING *`);
              for (const l of read.lines) await sql`INSERT INTO supply_lines (invoice_id, sku, description, qty, unit, unit_price, line_total)
                VALUES (${inv.id}, '', ${l.description}, ${l.qty}, ${l.unit}, ${l.unit_price}, ${l.line_total})`;
              if (a && bytes) {
                const chunks = chunkCount(bytes.length);
                const key = `supply-${inv.id}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
                const store = getStore({ name: "job-files", consistency: "strong" });
                for (let n = 0; n < chunks; n++) await store.set(`${key}/${n}`, bytes.subarray(n * CHUNK_BYTES, (n + 1) * CHUNK_BYTES));
                await sql`INSERT INTO files (supply_invoice_id, drawer, name, content_type, size_bytes, chunks, blob_key, complete, gmail_message_id)
                  VALUES (${inv.id}, 'Paper', ${a.name}, 'application/pdf', ${bytes.length}, ${chunks}, ${key}, TRUE, ${s0.id})`;
              }
              made.push({ id: inv.id, house, number, amount: read.amount });
            }
            await sql`UPDATE mail_items SET from_addr = ${from}, subject = ${subject}, sent_at = ${sentAt}, snippet = ${(msg.snippet || "").slice(0, 400)},
              state = 'filed', what = ${"Supply invoice (!SMS/SUPPLY label) → " + house}, attachments = ${pdfs.length}, thread_id = ${s0.threadId || ""}, label_kept = TRUE,
              import_label = COALESCE(NULLIF(import_label, ''), '!SMS/SUPPLY')
              WHERE message_id = ${s0.id}`;
            const why = await markImported(s0.id);
            if (why) await noteOnce(sql, s0.id, "crm-label", why, null);
            return json({ counts: { "!SMS/SUPPLY": slMsgs.length }, done: { supply: made, house, subject, label_off: false, state: "filed" }, left: 1, reader: "supply" });
          }
        }
        const ids = await sureLabels();
        // an email the old whole-inbox sweep once looked at (and was cleared off the list) is NOT "seen" —
        // only what this label reader itself filed, asked about, or was told "not ours" counts
        const waiting = norm(await sql`SELECT mi.message_id, mi.state, mi.job_id, mi.import_label, j.tag AS job_tag
          FROM mail_items mi LEFT JOIN jobs j ON j.id = mi.job_id
          WHERE mi.state IN ('filed','needs_you','waiting')
          OR (mi.state = 'skipped' AND mi.what LIKE 'Not ours (label)%') OR (mi.state = 'skipped' AND mi.what LIKE 'Bounce%') OR (mi.state = 'skipped' AND mi.what LIKE 'Dismissed%')`);
        const seen = new Map(waiting.map((r: any) => [r.message_id, r.state]));
        const filedJob = new Map(waiting.map((r: any) => [r.message_id, r.job_id]));
        const importLabel = new Map(waiting.map((r: any) => [r.message_id, r.import_label || ""]));
        const jobTagOf = new Map(waiting.map((r: any) => [r.message_id, r.job_tag || ""]));
        const inLabels: any[] = [];
        for (const [name, lid] of Object.entries(ids)) {
          const list = await listLabeled(lid, excludeCrm);
          for (const m0 of list) inLabels.push({ id: m0.id, threadId: m0.threadId, name, lid, tag: MAIL_LABELS[name] });
        }
        const pageIds = [...new Set(inLabels.map(x => x.id))];
        if (pageIds.length) {
          const onBook = norm(await sql`SELECT mi.message_id, mi.state, mi.job_id, mi.import_label, j.tag AS job_tag FROM mail_items mi LEFT JOIN jobs j ON j.id = mi.job_id WHERE mi.message_id = ANY(${pageIds}::text[])`);
          for (const r of onBook) if (!seen.has(r.message_id) && r.state !== "importing") seen.set(r.message_id, r.state);
          for (const r of onBook) {
            if (r.job_id && !filedJob.get(r.message_id)) filedJob.set(r.message_id, r.job_id);
            if (!importLabel.has(r.message_id)) importLabel.set(r.message_id, r.import_label || "");
            if (!jobTagOf.has(r.message_id)) jobTagOf.set(r.message_id, r.job_tag || "");
          }
        }
        const counts = Object.fromEntries(Object.keys(ids).map(n => [n, inLabels.filter(x => x.name === n).length]));
        // ONE THREAD = ONE QUESTION, also for questions asked before this rule: the oldest one stays, the rest ride with it
        {
          const tstore = getStore({ name: "mail-labels", consistency: "strong" });
          const asks = norm(await sql`SELECT id, message_id FROM mail_items WHERE state = 'needs_you' ORDER BY id`);
          const byThread: Record<string, string[]> = {};
          for (const a of asks) { const pd: any = await tstore.get(`pending/${a.message_id}`, { type: "json" }); if (pd?.thread) (byThread[pd.thread] ||= []).push(a.message_id); }
          for (const [th, mids] of Object.entries(byThread)) {
            const tp: any = (await tstore.get(`pending-thread/${th}`, { type: "json" })) || { msg: mids[0], more: [] };
            const keep = tp.msg && mids.includes(tp.msg) ? tp.msg : mids[0];
            const extra = mids.filter(mm => mm !== keep);
            await tstore.setJSON(`pending-thread/${th}`, { msg: keep, more: [...new Set([...(tp.more || []), ...extra])] });
            for (const mm of extra) {
              await tstore.delete(`pending/${mm}`);
              await sql`UPDATE mail_items SET state = 'waiting', what = 'Same thread as the one waiting on you — it files with that one' WHERE message_id = ${mm}`;
            }
          }
        }
        // Same SMS label as the one we filed under is a quiet skip, including when "CRM imported" did not stick.
        // A different label is an import problem, once per label.
        for (const x of inLabels) {
          if (seen.get(x.id) !== "filed") continue;
          const again = repushReason(importLabel.get(x.id) || "", x.name, jobTagOf.get(x.id) || "", x.tag);
          if (again) await noteOnce(sql, x.id, `repush:${x.tag}`, again, filedJob.get(x.id) || null);
        }
        // waiting on him — asked once, not asked again, not read again
        const todo = inLabels.filter(x => !seen.has(x.id));
        if (!todo.length && excludeCrm) {
          const extra: { id: string; name: string; tag: string }[] = [];
          const pull = async (labelId: string, name: string, tag: string) => {
            if (!labelId) return;
            for (const m0 of await listRelabeled(labelId)) extra.push({ id: m0.id, name, tag });
          };
          await pull(supplyLabelId, "!SMS/SUPPLY", "");
          for (const [name, lid] of Object.entries(ids)) await pull(lid, name, MAIL_LABELS[name]);
          const need = [...new Set(extra.map(e => e.id))].filter(id => !importLabel.has(id));
          if (need.length) {
            const rows = norm(await sql`SELECT mi.message_id, mi.state, mi.job_id, mi.import_label, j.tag AS job_tag FROM mail_items mi LEFT JOIN jobs j ON j.id = mi.job_id WHERE mi.message_id = ANY(${need}::text[])`);
            for (const r of rows) {
              importLabel.set(r.message_id, r.import_label || "");
              jobTagOf.set(r.message_id, r.job_tag || "");
              if (r.job_id) filedJob.set(r.message_id, r.job_id);
              if (r.state === "filed") seen.set(r.message_id, "filed");
            }
          }
          for (const e of extra) {
            if (seen.get(e.id) !== "filed") continue;
            const again = repushReason(importLabel.get(e.id) || "", e.name, jobTagOf.get(e.id) || "", e.tag);
            if (again) await noteOnce(sql, e.id, `repush:${e.tag || "SUPPLY"}`, again, filedJob.get(e.id) || null);
          }
        }
        const followed = todo.length ? null : await takeThreadFollow(sql, ids);
        if (!todo.length) return json(followed ? { counts, ...followed } : { counts, done: null, left: 0, waiting_on_you: inLabels.filter(x => seen.get(x.id) === "needs_you").length });

        const x = todo[0];
        // Claim the message before a ticket exists. A cut-off run finds this row and reuses its job.
        let heldJob: any = null;
        const [claimed] = norm(await sql`INSERT INTO mail_items (message_id, from_addr, subject, sent_at, snippet, state, what, thread_id, label_kept)
          VALUES (${x.id}, '', '', NOW(), '', 'importing', ${"Importing " + x.name}, ${x.threadId || ""}, FALSE)
          ON CONFLICT (message_id) DO NOTHING RETURNING id`);
        if (!claimed) {
          const [have] = norm(await sql`SELECT mi.id, mi.job_id, mi.state, mi.created_at, mi.import_label, j.tag AS job_tag FROM mail_items mi LEFT JOIN jobs j ON j.id = mi.job_id WHERE mi.message_id = ${x.id}`);
          if (have?.state === "importing" && have.job_id) heldJob = norm(await loadJob(Number(have.job_id)));
          else if (have?.state === "importing") {
            const [won] = norm(await sql`UPDATE mail_items SET created_at = NOW() WHERE message_id = ${x.id} AND state = 'importing' AND job_id IS NULL AND created_at < NOW() - INTERVAL '2 minutes' RETURNING id`);
            if (!won) return json({ counts, done: null, left: todo.length, reader: "none" });
          } else if (have) {
            const again = repushReason(have.import_label, x.name, have.job_tag, x.tag);
            if (again) await noteOnce(sql, x.id, `repush:${x.tag}`, again, have.job_id || null);
            return json({ counts, done: { message_id: x.id, state: have.state, job_id: have.job_id, what: "Already on the book. Not imported again." }, left: Math.max(0, todo.length - 1), reader: "none" });
          }
        }
        const msg = await gmail(`messages/${x.id}?format=full`);
        const subject = headerOf(msg, "Subject"), from = headerOf(msg, "From");
        const when = new Date(Number(msg.internalDate || Date.now())).toISOString();
        const atts = attachmentsOf(msg.payload);
        const text = bodyText(msg.payload);
        const threads = getStore({ name: "mail-labels", consistency: "strong" });

        // a reply in a thread that already made a ticket goes in THAT job file — never a second ticket
        const prior: any = await threads.get(`thread/${x.threadId}`, { type: "json" });
        const priorJob = prior?.job_id ? norm(await loadJob(Number(prior.job_id))) : null;
        // A BOUNCE ("Delivery Status Notification") is the mail system talking, not a customer — it is not
        // filed and never becomes a question. The label comes off it.
        if (/mailer-daemon|postmaster/i.test(from)) {
          await sql`INSERT INTO mail_items (message_id, from_addr, subject, sent_at, snippet, job_id, state, what, attachments, thread_id, label_kept)
            VALUES (${x.id}, ${from}, ${subject}, ${when}, '', NULL, 'skipped', 'Bounce — not a job email, not filed', 0, ${x.threadId || ""}, TRUE)
            ON CONFLICT (message_id) DO UPDATE SET state = 'skipped', what = 'Bounce — not a job email, not filed'`;
          return json({ counts, done: { subject, state: "skipped", what: "Bounce — not filed" }, left: todo.length - 1, reader: "none" });
        }
        // ONE THREAD = ONE QUESTION. A thread already waiting on him doesn't ask again — this email rides
        // along with that one, and files with it the moment he answers. Nothing is read, Claude is not called.
        const tp: any = priorJob ? null : await threads.get(`pending-thread/${x.threadId}`, { type: "json" });
        if (tp) {
          tp.more = [...new Set([...(tp.more || []), x.id])];
          await threads.setJSON(`pending-thread/${x.threadId}`, tp);
          const [row] = norm(await sql`INSERT INTO mail_items (message_id, from_addr, subject, sent_at, snippet, job_id, state, what, attachments)
            VALUES (${x.id}, ${from}, ${subject}, ${when}, ${(msg.snippet || "").slice(0, 400)}, NULL, 'waiting', 'Same thread as the one waiting on you — it files with that one', ${atts.length}) ON CONFLICT (message_id) DO UPDATE SET job_id = EXCLUDED.job_id, state = EXCLUDED.state, what = EXCLUDED.what, attachments = EXCLUDED.attachments, subject = EXCLUDED.subject, from_addr = EXCLUDED.from_addr RETURNING *`);
          return json({ counts, done: row, left: todo.length - 1, reader: "none" });
        }
        let job: any = heldJob || priorJob, what = "", reader = "none";
        let addrFlag = "";
        let read: any = null;
        if (!job) {
          const props = norm(await sql`SELECT p.*, c.name AS customer_name FROM properties p LEFT JOIN customers c ON c.id = p.customer_id`);
          const words = `${subject}\n${text}`;
          const custsAll = norm(await sql`SELECT id, name, email FROM customers`);
          try { read = await claudeRead({ from, subject, text, files: atts.map((a: any) => a.name) }, props, custsAll); reader = read ? "claude" : "no-claude"; }
          catch (e: any) { reader = "claude-failed: " + String(e?.message || e).slice(0, 80); }
          // trust Claude's pick only if that property's street number is really in the email
          let prop = read?.property_id ? props.find((p: any) => p.id === Number(read.property_id)) : null;
          if (prop && !new RegExp(`\\b${addressKey(prop.address).split(" ")[0]}\\b`).test(words.toLowerCase())) prop = null;
          if (!prop && !read) prop = addrHit(props, words);          // no Claude: the plain address match
          // NOT ON FILE YET, BUT WE KNOW WHO IT'S FROM: make the property under that customer and carry on.
          // A new bid is almost always a new address — that is not a reason to ask him anything.
          const cust = prop ? null : await customerFor(sql, from, read?.customer_id, String(read?.customer_in_email || ""));
          if (!prop && cust) {
            const site = jobSiteAddress({ said: read?.address_in_email, subject, text, jobName: read?.job_name });
            addrFlag = site.sure ? "" : `⚠ CHECK THE ADDRESS — not sure where this job is (${site.why}). Filed under "${site.address}".`;
            const addr = site.address;
            const city = String(read?.city || "").trim();
            const same = findProperty(props, addr, city, cust.id);  // 12/1/26: street match, city/suite typed in the address no longer splits it
            prop = same || norm(await sql`INSERT INTO properties (customer_id, address, address_key, city, tenant, gc, notes)
              VALUES (${cust.id}, ${addr}, ${addressKey(addr)}, ${city}, ${String(read?.tenant || "").trim()}, '', ${`Made from the ${x.name} email from ${from} on ${when.slice(0, 10)}.`}) RETURNING *`)[0];
          }
          // TENANT FROM THE EMAIL (10/1/26): a property on file with no tenant yet gets the one the email names.
          // 10/4/26: the email's tenant goes on the TICKET, not the property — one property can hold several tenants (6101 Windhaven).
          if (prop) {
            const title = String(read?.title || subject || "From email").trim().slice(0, 80);
            const notes = [addrFlag, `Came in on the ${x.name} label · ${from} · ${when.slice(0, 10)}`, `Subject: ${subject}`, read?.summary ? `\n${read.summary}` : ""].join("\n").trim();
            const due = x.tag === "BID" && /^\d{4}-\d{2}-\d{2}$/.test(String(read?.bid_due || "")) ? read.bid_due : null;
            [job] = norm(await sql`INSERT INTO jobs (property_id, tag, title, notes, stage, bid_due, tenant_name)
              VALUES (${prop.id}, ${x.tag}, ${title}, ${notes}, 'ready', ${due}, ${String(read?.tenant || "").trim()}) RETURNING *`);
            const [stamped] = norm(await sql`UPDATE mail_items SET job_id = ${job.id} WHERE message_id = ${x.id} AND job_id IS NULL RETURNING job_id`);
            if (!stamped) {
              const [other] = norm(await sql`SELECT job_id FROM mail_items WHERE message_id = ${x.id}`);
              if (other?.job_id) job = norm(await loadJob(Number(other.job_id))) || job;
            }
            job = norm(await loadJob(job.id));
          } else {
            // CAN'T PLACE IT — ask him about this one email. The label stays on until he answers.
            const said = String(read?.address_in_email || "").trim();
            const pending = { tag: x.tag, label: x.name, label_id: x.lid, thread: x.threadId, title: String(read?.title || subject || "").slice(0, 80),
              summary: String(read?.summary || ""), bid_due: read?.bid_due || null, address: said, customer: String(read?.customer_in_email || ""), tenant: String(read?.tenant || "").trim() };
            await threads.setJSON(`pending/${x.id}`, pending);
            await threads.setJSON(`pending-thread/${x.threadId}`, { msg: x.id, more: [] });
            const who = (from.replace(/<.*>/, "").replace(/"/g, "").trim() || from);
            const about = String(read?.job_name || "").trim() || said || subject;
            Object.assign(pending, { job_name: String(read?.job_name || ""), city: String(read?.city || ""), street: said });
            await threads.setJSON(`pending/${x.id}`, pending);
            const q = `${x.name} — Who is this for? ${who} sent it, about ${about}. No customer on file matches.`;
            const [row] = norm(await sql`INSERT INTO mail_items (message_id, from_addr, subject, sent_at, snippet, job_id, state, what, attachments)
              VALUES (${x.id}, ${from}, ${subject}, ${when}, ${(msg.snippet || "").slice(0, 400)}, NULL, 'needs_you', ${q}, ${atts.length}) ON CONFLICT (message_id) DO UPDATE SET job_id = EXCLUDED.job_id, state = EXCLUDED.state, what = EXCLUDED.what, attachments = EXCLUDED.attachments, subject = EXCLUDED.subject, from_addr = EXCLUDED.from_addr RETURNING *`);
            return json({ counts, done: row, left: todo.length - 1, reader });
          }
        }
        if (job?.id) await sql`UPDATE mail_items SET job_id = ${job.id} WHERE message_id = ${x.id} AND job_id IS NULL`;
        // A label that disagrees with the ticket already on this thread is not filed onto it, and the ticket is not changed.
        if (priorJob && String(job.tag || "") !== String(x.tag)) {
          const q = `Import problem — ${x.name} is ${x.tag} and this thread is already ${job.tag} on ${M.ticketName(job)}. Not filed.`;
          const [crow] = norm(await sql`INSERT INTO mail_items (message_id, from_addr, subject, sent_at, snippet, job_id, state, what, attachments, thread_id, label_kept)
            VALUES (${x.id}, ${from}, ${subject}, ${when}, ${(msg.snippet || "").slice(0, 400)}, ${job.id}, 'needs_you', ${q}, ${atts.length}, ${x.threadId || ""}, TRUE)
            ON CONFLICT (message_id) DO UPDATE SET state = 'needs_you', what = EXCLUDED.what, job_id = EXCLUDED.job_id, label_kept = TRUE, thread_id = COALESCE(mail_items.thread_id, EXCLUDED.thread_id), subject = EXCLUDED.subject, from_addr = EXCLUDED.from_addr RETURNING *`);
          return json({ counts, done: crow || { state: "needs_you", what: q, message_id: x.id, job_id: job.id }, left: todo.length - 1, reader: "none" });
        }
        // FILE IT: the email itself and every attachment. His label stays. The message id stops a second copy.
        await fileEmail(sql, job.id, x.id, subject, when);
        for (const a of atts) await fileAttachment(sql, job.id, x.id, a);
        await threads.setJSON(`thread/${x.threadId}`, { job_id: job.id });
        what = `${x.name} → ${priorJob ? "filed on" : "new"} ${M.ticketName(job)} · email + ${atts.length} file${atts.length === 1 ? "" : "s"}`;
        const [row] = norm(await sql`INSERT INTO mail_items (message_id, from_addr, subject, sent_at, snippet, job_id, state, what, attachments, thread_id, label_kept, import_label)
          VALUES (${x.id}, ${from}, ${subject}, ${when}, ${(msg.snippet || "").slice(0, 400)}, ${job.id}, 'filed', ${what}, ${atts.length}, ${x.threadId || ""}, TRUE, ${x.name}) ON CONFLICT (message_id) DO UPDATE SET thread_id = COALESCE(mail_items.thread_id, EXCLUDED.thread_id), label_kept = TRUE, job_id = EXCLUDED.job_id, state = EXCLUDED.state, what = EXCLUDED.what, attachments = EXCLUDED.attachments, subject = EXCLUDED.subject, from_addr = EXCLUDED.from_addr, import_label = COALESCE(NULLIF(mail_items.import_label, ''), EXCLUDED.import_label) RETURNING *`);
        const why = await markImported(x.id);
        if (why) await noteOnce(sql, x.id, "crm-label", why, job.id);
        return json({ counts, done: { ...row, label_off: false }, left: todo.length - 1, reader });
      }

      // HE ANSWERED WHICH PROPERTY — the ticket is made with the label's tag, everything filed, label off
      if (m === "POST" && id && action === "place") {
        const b = await body();
        const [item] = norm(await sql`SELECT * FROM mail_items WHERE id = ${id}`);
        if (!item) return refuse("That email isn't on the list.", 404);
        const threads = getStore({ name: "mail-labels", consistency: "strong" });
        const pend: any = await threads.get(`pending/${item.message_id}`, { type: "json" });
        if (!pend) return refuse("That email didn't come in on a label.", 404);
        let [prop] = b.property_id ? norm(await sql`SELECT * FROM properties WHERE id = ${Number(b.property_id)}`) : [];
        if (!prop && b.customer_id) {
          // he named the customer — the property is made from the address / job name the email gave
          const addr = String(pend.street || pend.job_name || pend.title || "From email").trim();
          const same = findProperty(norm(await sql`SELECT * FROM properties WHERE customer_id = ${Number(b.customer_id)}`), addr, String(pend.city || ""));
          prop = same || norm(await sql`INSERT INTO properties (customer_id, address, address_key, city, tenant, gc, notes)
            VALUES (${Number(b.customer_id)}, ${addr}, ${addressKey(addr)}, ${String(pend.city || "")}, ${String(pend.tenant || "")}, '', ${`Made from the ${pend.label} email.`}) RETURNING *`)[0];
        }
        if (!prop) return refuse("Which customer? That one isn't on the book.", 404);
        const msg = await gmail(`messages/${item.message_id}?format=full`);
        const subject = headerOf(msg, "Subject"), when = new Date(Number(msg.internalDate || Date.now())).toISOString();
        const atts = attachmentsOf(msg.payload);
        const notes = [`Came in on the ${pend.label} label · ${item.from_addr} · ${when.slice(0, 10)}`, `Subject: ${subject}`, pend.summary ? `\n${pend.summary}` : ""].join("\n").trim();
        const due = pend.tag === "BID" && /^\d{4}-\d{2}-\d{2}$/.test(String(pend.bid_due || "")) ? pend.bid_due : null;
        const [j0] = norm(await sql`INSERT INTO jobs (property_id, tag, title, notes, stage, bid_due)
          VALUES (${prop.id}, ${pend.tag}, ${pend.title || subject || "From email"}, ${notes}, 'ready', ${due}) RETURNING *`);
        const job = norm(await loadJob(j0.id));
        await fileEmail(sql, job.id, item.message_id, subject, when);
        for (const a of atts) await fileAttachment(sql, job.id, item.message_id, a);
        await threads.setJSON(`thread/${pend.thread}`, { job_id: job.id });
        await threads.delete(`pending/${item.message_id}`);
        const importedWhy = await markImported(item.message_id);
        if (importedWhy) await noteOnce(sql, item.message_id, "crm-label", importedWhy, job.id);
        // every other email in that thread files in the same job file. His labels stay.
        const tp: any = await threads.get(`pending-thread/${pend.thread}`, { type: "json" });
        let alsoFiled = 0;
        for (const mid of (tp?.more || [])) {
          const m2 = await gmail(`messages/${mid}?format=full`);
          const w2 = new Date(Number(m2.internalDate || Date.now())).toISOString();
          await fileEmail(sql, job.id, mid, headerOf(m2, "Subject"), w2);
          const a2 = attachmentsOf(m2.payload);
          for (const a of a2) await fileAttachment(sql, job.id, mid, a);
          await sql`UPDATE mail_items SET job_id = ${job.id}, state = 'filed', label_kept = TRUE, thread_id = COALESCE(thread_id, ${pend.thread || ""}), import_label = COALESCE(NULLIF(import_label, ''), ${pend.label || ""}), what = ${`Same thread → ${M.ticketName(job)} · email + ${a2.length} file${a2.length === 1 ? "" : "s"}`} WHERE message_id = ${mid}`;
          const moreWhy = await markImported(mid);
          if (moreWhy) await noteOnce(sql, mid, "crm-label", moreWhy, job.id);
          alsoFiled++;
        }
        await threads.delete(`pending-thread/${pend.thread}`);
        const [r] = norm(await sql`UPDATE mail_items SET job_id = ${job.id}, state = 'filed', label_kept = TRUE, thread_id = COALESCE(thread_id, ${pend.thread || ""}),
          import_label = COALESCE(NULLIF(import_label, ''), ${pend.label || ""}),
          what = ${`${pend.label} → new ${M.ticketName(job)} · email + ${atts.length} file${atts.length === 1 ? "" : "s"}`} WHERE id = ${id} RETURNING *`);
        return json({ ...r, job_id: job.id, label_off: false, same_thread_filed: alsoFiled });
      }
      // ================= HE SENT AN INVOICE — THE APP FINISHES THE JOB =================
      // Adam sends the invoice out of Gmail. The app finds that sent email by the address on it,
      // files everything attached into the right drawer of that job file, reads the invoice number
      // and amount off the PDF onto the ticket, and marks it sent on the day he actually sent it —
      // which is what puts it in AR. It never marks anything sent that it cannot place on one ticket.
      if (m === "POST" && idRaw === "sent") {
        const props = norm(await sql`SELECT p.*, c.name AS customer_name FROM properties p JOIN customers c ON c.id = p.customer_id`);
        const jobs = norm(await sql`${JOB_COLS(sql)} WHERE j.tag <> 'BID'`);
        // only mail that IS an invoice going out — a tax return and a phone bill are not his invoices
        const list = await gmail("messages?maxResults=25&q=" + encodeURIComponent('in:sent has:attachment filename:pdf newer_than:45d (invoice OR "draw" OR billing)'));
        const out: any[] = [], skipped: any[] = [];
        for (const m0 of (list.messages || [])) {
          const [seen] = norm(await sql`SELECT id FROM mail_items WHERE message_id = ${m0.id}`);
          if (seen) continue;
          const msg = await gmail(`messages/${m0.id}?format=full`);
          const subject = headerOf(msg, "Subject"), to = headerOf(msg, "To");
          const whenIso = new Date(Number(msg.internalDate || Date.now())).toISOString();
          const sentDay = whenIso.slice(0, 10);
          const text = `${subject} ${msg.snippet || ""}`.toLowerCase();
          const atts = attachmentsOf(msg.payload);
          // it is only an invoice going out if the words say so AND there is paper on it
          if (!/\binvoice\b|\bdraw\b|\bbilling\b/i.test(text) || !atts.some((a: any) => PDF_RE.test(a.name))) {
            skipped.push(subject); continue;
          }
          // WHICH ROOF: the address in his own words
          const hit = props.find((p: any) => {
            const key = addressKey(p.address);
            const numPart = key.split(" ")[0];
            return key.length > 4 && text.includes(numPart) && key.split(" ").slice(1, 3).every((w: string) => text.includes(w));
          });
          let state = "needs_you", what = "", jobId: number | null = null;
          if (!hit) {
            what = `Sent invoice — no address on this roof matches. Which job?`;
          } else {
            // WHICH TICKET on that roof: the building or the tenant he named in the subject
            let mine = jobs.filter((j: any) => j.property_id === hit.id);
            // A BUILDING NAMED IN THE SUBJECT IS A HARD TEST, NOT A TIE-BREAKER. One roof, six buildings,
            // thirty tenants: "Building 3" must never land on the Building 4 ticket just because that is
            // the only ticket on the address. If the paper names a building, the ticket has to be it.
            const said = subject.toLowerCase().match(/\b(building|bldg|suite|ste|unit)\s*#?\s*([0-9]+[a-z]?|[a-z])\b/);
            const labelOf = (j: any) => `${j.title || ""} ${j.parent_title || ""} ${j.tenant || ""}`.toLowerCase();
            if (said) {
              const want = new RegExp(`\\b(building|bldg|suite|ste|unit)\\s*#?\\s*${said[2]}\\b`);
              mine = mine.filter((j: any) => want.test(labelOf(j)));
              if (!mine.length) {
                what = `Sent invoice says ${said[1]} ${said[2]} on ${hit.address} — no ticket here is that ${said[1]}. Which job?`;
                const [row0] = norm(await sql`INSERT INTO mail_items (message_id, from_addr, subject, sent_at, snippet, job_id, state, what, attachments)
                  VALUES (${m0.id}, ${"To " + to}, ${subject}, ${whenIso}, ${(msg.snippet || "").slice(0, 400)}, NULL, 'needs_you', ${what}, ${atts.length}) RETURNING *`);
                out.push(row0); continue;
              }
            } else if (mine.length > 1) {
              const scored = mine.map((j: any) => {
                const label = labelOf(j);
                let score = 0;
                for (const w of label.split(/[^a-z0-9]+/).filter((x: string) => x.length > 3)) if (text.includes(w)) score += 1;
                if (!j.done_at) score += 0.5;
                return { j, score };
              }).sort((a: any, b: any) => b.score - a.score);
              mine = (scored[0].score >= 1 && scored[0].score > scored[1].score) ? [scored[0].j] : mine;
            }
            if (mine.length !== 1) {
              what = `Sent invoice on ${hit.address} — ${mine.length} tickets there, which one?`;
            } else {
              const job = mine[0];
              jobId = job.id;
              // 1. the paper goes in the drawers
              let filed = 0;
              for (const a of atts) { await fileAttachment(sql, job.id, m0.id, a); filed++; }
              // 2. the invoice number and the amount, read off the PDF — never guessed
              let read: any = { number: "", amount: 0 };
              const pdfs = atts.filter((a: any) => PDF_RE.test(a.name));
              const first = pdfs.find((a: any) => /invoice|inv/i.test(a.name)) || pdfs[0];
              if (first) {
                const data = await gmail(`messages/${m0.id}/attachments/${first.id}`);
                const bytes = Buffer.from(String(data.data || "").replace(/-/g, "+").replace(/_/g, "/"), "base64");
                read = readInvoiceText(pdfText(bytes));
              }
              // 3. onto the ticket, and sent on the day he sent it — that is what puts it in AR
              const invs = norm(await sql`SELECT * FROM invoices WHERE job_id = ${job.id} ORDER BY id`);
              const bill = invs.find((i: any) => M.isBill(i) && !i.sent_at && !i.paid_at);
              const bits: string[] = [];
              if (bill) {
                const [r] = norm(await sql`UPDATE invoices SET
                  number = ${read.number || bill.number}, amount = ${read.amount > 0 ? read.amount : Number(bill.amount)},
                  sent_at = ${sentDay}::date, inv_date = COALESCE(inv_date, ${sentDay}::date) WHERE id = ${bill.id} RETURNING *`);
                bits.push(`Invoice ${r.number || "(no number on the PDF)"} $${Number(r.amount).toLocaleString()} — sent ${sentDay}, it is in AR`);
                state = "filed";
              } else if (read.number && read.amount > 0) {
                const [r] = norm(await sql`INSERT INTO invoices (job_id, kind, name, number, amount, inv_date, sent_at, memo, scope)
                  VALUES (${job.id}, 'real', 'Invoice', ${read.number}, ${read.amount}, ${sentDay}::date, ${sentDay}::date, ${"Read off the invoice emailed " + sentDay}, '') RETURNING *`);
                bits.push(`Invoice ${r.number} $${Number(r.amount).toLocaleString()} read off the PDF and written on the ticket — sent ${sentDay}, it is in AR`);
                state = "filed";
                const ph = invs.find((i: any) => i.kind === "placeholder" && Number(i.amount) > 0);
                if (ph) bits.push(`placeholder ${ph.number || ""} is still holding a price — zero it when you are ready`);
              } else {
                bits.push(`no invoice number or amount could be read off the paper — nothing was marked sent`);
              }
              if (filed) bits.unshift(`${filed} file${filed === 1 ? "" : "s"} filed on ${M.ticketName(job)}`);
              what = bits.join(" · ");
            }
          }
          const [row] = norm(await sql`INSERT INTO mail_items (message_id, from_addr, subject, sent_at, snippet, job_id, state, what, attachments)
            VALUES (${m0.id}, ${"To " + to}, ${subject}, ${whenIso}, ${(msg.snippet || "").slice(0, 400)}, ${jobId}, ${state}, ${what}, ${atts.length}) RETURNING *`);
          out.push(row);
        }
        return json({ looked_at: (list.messages || []).length, new: out.length, not_invoices: skipped.length,
          finished: out.filter((r: any) => r.state === "filed").length,
          needs_you: out.filter((r: any) => r.state === "needs_you").length, rows: out });
      }
      // A label-mismatch row: file it onto the job already named on the problem, or take it off the list.
      if (m === "POST" && id && action === "file-anyway") {
        const [item] = norm(await sql`SELECT * FROM mail_items WHERE id = ${id}`);
        if (!item) return refuse("That email isn't on the list.", 404);
        if (!item.job_id) return refuse("There is no job on that problem to file it onto.", 400);
        const job = norm(await loadJob(Number(item.job_id)));
        if (!job) return refuse("That job isn't on the book anymore.", 404);
        const msg = await gmail(`messages/${item.message_id}?format=full`);
        const subject = headerOf(msg, "Subject"), when = new Date(Number(msg.internalDate || Date.now())).toISOString();
        const atts = attachmentsOf(msg.payload);
        await fileEmail(sql, job.id, item.message_id, subject, when);
        for (const a of atts) await fileAttachment(sql, job.id, item.message_id, a);
        const why = await markImported(item.message_id);
        if (why) await noteOnce(sql, item.message_id, "crm-label", why, job.id);
        const what = `Filed on ${M.ticketName(job)} anyway · email + ${atts.length} file${atts.length === 1 ? "" : "s"}`;
        const [r] = norm(await sql`UPDATE mail_items SET state = 'filed', label_kept = TRUE, job_id = ${job.id}, what = ${what} WHERE id = ${id} RETURNING *`);
        return json(r);
      }
      if (m === "POST" && id && action === "dismiss") {
        const [r] = norm(await sql`UPDATE mail_items SET state = 'skipped', label_kept = TRUE, what = 'Dismissed — left off the list' WHERE id = ${id} AND state = 'needs_you' RETURNING *`);
        if (!r) return refuse("That one isn't waiting.", 404);
        return json(r);
      }
      // He says which job it belongs to; then it files what was attached.
      if (m === "POST" && id && action === "assign") {
        const b = await body();
        const [item] = norm(await sql`SELECT * FROM mail_items WHERE id = ${id}`);
        if (!item) return refuse("That email isn't on the list.", 404);
        const job = norm(await loadJob(Number(b.job_id)));
        if (!job) return refuse("Which ticket? That one isn't on the book.", 404);
        let filed = 0;
        if (item.attachments > 0) {
          const msg = await gmail(`messages/${item.message_id}?format=full`);
          for (const a of attachmentsOf(msg.payload)) { await fileAttachment(sql, job.id, item.message_id, a); filed++; }
        }
        const [r] = norm(await sql`UPDATE mail_items SET job_id = ${job.id}, state = 'filed',
          what = ${filed ? `${filed} file${filed === 1 ? "" : "s"} → ${M.ticketName(job)}` : `Filed on ${M.ticketName(job)}`} WHERE id = ${id} RETURNING *`);
        return json({ ...r, filed });
      }
      if (m === "POST" && id && action === "skip") {
        const [r0] = norm(await sql`SELECT message_id FROM mail_items WHERE id = ${id}`);
        const isLabel = r0 ? !!(await getStore({ name: "mail-labels", consistency: "strong" }).get(`pending/${r0.message_id}`)) : false;
        const [r] = await sql`UPDATE mail_items SET state = 'skipped', what = ${isLabel ? 'Not ours (label)' : 'Not ours'} WHERE id = ${id} RETURNING *`;
        // a labeled email he says isn't ours: the label comes off so it is never listed again
        const threads = getStore({ name: "mail-labels", consistency: "strong" });
        const pend: any = r ? await threads.get(`pending/${r.message_id}`, { type: "json" }) : null;
        if (pend) {
          await unlabel(r.message_id, pend.label_id); await threads.delete(`pending/${r.message_id}`);
          const tp: any = await threads.get(`pending-thread/${pend.thread}`, { type: "json" });
          for (const mid of (tp?.more || [])) { await unlabel(mid, pend.label_id); await sql`UPDATE mail_items SET state = 'skipped', what = 'Not ours (label)' WHERE message_id = ${mid}`; }
          await threads.delete(`pending-thread/${pend.thread}`);
        }
        return json(norm(r));
      }
    }

    // ================= STEP 1: WHO AND WHERE =================
    // Customer → property → tenant, each one picked from what he already has or typed new.
    // Nothing here touches QuickBooks or the schedule. Only Awarded does that.
    if (kind === "bid-start" && m === "POST") {
      const b = await body();
      const custName = String(b.customer_name || "").trim();
      const address = String(b.address || "").trim();
      // A BID STARTS WITH WHATEVER HE HAS. No name yet, no address yet — it still starts.
      const startMiss = [...(custName ? [] : ["the customer"]), ...(address ? [] : ["the address"])];
      let custId = Number(b.customer_id) || 0;
      if (!custId) {
        const [existing] = norm(await sql`SELECT id FROM customers WHERE LOWER(name) = ${custName.toLowerCase()}`);
        custId = existing ? existing.id : (await sql`INSERT INTO customers (name) VALUES (${custName}) RETURNING *`)[0].id;
      }
      let propId = Number(b.property_id) || 0;
      if (!propId) {
        const key = addressKey(address);
        const existing = findProperty(norm(await sql`SELECT id, address, city, customer_id FROM properties`), address, String(b.city || ""));
        propId = existing ? existing.id : (await sql`INSERT INTO properties (customer_id, address, address_key, city)
          VALUES (${custId}, ${address}, ${key}, ${String(b.city || "")}) RETURNING *`)[0].id;
      }
      const tenant = String(b.tenant_name || "").trim();
      const [job] = norm(await sql`INSERT INTO jobs (property_id, tag, title, notes, stage, tenant_name, bid_due)
        VALUES (${propId}, 'BID', ${tenant || address}, '', 'ready', ${tenant}, ${b.bid_due || null}) RETURNING *`);
      return json({ job_id: job.id, customer_id: custId, property_id: propId, missing: startMiss }, 201);
    }

    // ================= STEP 2: THE PILLS, ONE LAYER AT A TIME =================
    if (kind === "bid-option" && id && m === "POST") {
      const b = await body();
      const cat = String(b.cat || "").trim(), grp = String(b.grp || "").trim(), name = String(b.name || "").trim();
      if (!cat || !grp || !name) return refuse("No pill came through on that tap.", 400);
      if (b.remove) await sql`DELETE FROM bid_options WHERE job_id = ${id} AND cat = ${cat} AND grp = ${grp} AND name = ${name}`;
      else if (b.one) {
        await sql`DELETE FROM bid_options WHERE job_id = ${id} AND cat = ${cat} AND grp = ${grp}`;
        await sql`INSERT INTO bid_options (job_id, cat, grp, name) VALUES (${id}, ${cat}, ${grp}, ${name})`;
      } else await sql`INSERT INTO bid_options (job_id, cat, grp, name) VALUES (${id}, ${cat}, ${grp}, ${name}) ON CONFLICT DO NOTHING`;
      return json(norm(await sql`SELECT * FROM bid_options WHERE job_id = ${id} ORDER BY id`));
    }

    // ================= TELL IT WHAT THE JOB IS =================
    // One box. He types or dictates the job; the app finds the property, picks the templates and sets the due date.
    if (kind === "bid-talk" && m === "POST") {
      const b = await body();
      const said = String(b.text || "").trim();
      if (!said) return refuse("Nothing was typed in the box.", 400);
      const read = TALK.readBid(said, today());
      if (!read.address) return refuse("No address in that — start with it, like \"2409 Eastlake, TPO tear off, due Friday\".", 400);
      const key = addressKey(read.address);
      const props = norm(await sql`SELECT p.*, c.name AS customer_name FROM properties p JOIN customers c ON c.id = p.customer_id`);
      let prop = findProperty(props, read.address, String(b.city || ""))
        || props.find((p: any) => { const k = addressKey(p.address); return k && (k.startsWith(key) || key.startsWith(k)); });
      if (!prop) {
        // never guess whose it is
        if (!b.customer_id && !String(b.new_customer || "").trim()) {
          return json({ need: "customer", address: read.address, read, customers: norm(await sql`SELECT id, name FROM customers ORDER BY LOWER(name)`) });
        }
        let custId = Number(b.customer_id) || 0;
        if (!custId) {
          const [c] = await sql`INSERT INTO customers (name) VALUES (${String(b.new_customer).trim()}) RETURNING *`;
          custId = c.id;
        }
        const [p] = await sql`INSERT INTO properties (customer_id, address, address_key, city) VALUES (${custId}, ${read.address}, ${key}, ${String(b.city || "")}) RETURNING *`;
        prop = norm(p);
      }
      const title = read.systems.length
        ? read.systems.map((s: any) => TALK.saySystem(s) + (s.size ? ` (${s.size})` : "")).join(" + ")
        : said.slice(0, 60);
      const [job] = norm(await sql`INSERT INTO jobs (property_id, tag, title, notes, stage, bid_due, bid_said, bid_cat, bid_system)
        VALUES (${prop.id}, 'BID', ${title}, '', 'ready', ${read.due || null}, ${said}, ${read.systems[0]?.cat || ""}, ${read.systems[0]?.system || ""}) RETURNING *`);
      for (const s of read.systems) await sql`INSERT INTO bid_systems (job_id, cat, system, size) VALUES (${job.id}, ${s.cat}, ${s.system}, ${s.size}) ON CONFLICT DO NOTHING`;
      return json({ job_id: job.id, property: prop.address, customer: prop.customer_name, read }, 201);
    }

    // ================= BIDS (half 1) =================
    // A bid lives here until Awarded. Only what he owes somebody is chased; a sent bid is filed and never followed up.
    if (kind === "bids") {
      if (m === "GET" && !id) {
        const rows = norm(await sql`${JOB_COLS(sql)} WHERE j.tag = 'BID' AND j.awarded_at IS NULL ORDER BY j.bid_due NULLS LAST, LOWER(p.address)`);
        const awarded = norm(await sql`${JOB_COLS(sql)} WHERE j.tag = 'BID' AND j.awarded_at IS NOT NULL ORDER BY j.awarded_at DESC`);
        return json({ owe: rows.filter((b: any) => !b.bid_sent_at), sent: rows.filter((b: any) => b.bid_sent_at), awarded, today: today() });
      }
      if (m === "POST" && !id) {
        const b = await body();
        // A BID SAVES WITH NO PROPERTY AND NO NAME ON IT YET — both come back as notes.
        const propertyId = Number(b.property_id) || null;
        const title = String(b.title || "").trim();
        const miss = [...(propertyId ? [] : ["the property it's for"]), ...(title ? [] : ["what the bid is"])];
        const [r] = await sql`INSERT INTO jobs (property_id, tag, title, notes, bid_due, bid_amount, stage)
          VALUES (${propertyId}, 'BID', ${title}, ${String(b.notes || "")}, ${b.bid_due || null}, ${b.bid_amount === "" || b.bid_amount == null ? null : Number(b.bid_amount)}, 'ready') RETURNING *`;
        return json({ ...norm(r), missing: miss }, 201);
      }
      const bid = id ? norm(await loadJob(id)) : null;
      if (!bid || bid.tag !== "BID") return refuse("That bid doesn't exist.", 404);
      if (m === "PUT" && !action) {
        const b = await body();
        const [r] = await sql`UPDATE jobs SET title = ${String(b.title ?? bid.title)}, bid_due = ${b.bid_due === undefined ? bid.bid_due : (b.bid_due || null)},
          bid_amount = ${b.bid_amount === undefined ? bid.bid_amount : (b.bid_amount === "" || b.bid_amount == null ? null : Number(b.bid_amount))},
          bid_cat = ${b.bid_cat === undefined ? bid.bid_cat : String(b.bid_cat || "")},
          bid_system = ${b.bid_system === undefined ? bid.bid_system : String(b.bid_system || "")} WHERE id = ${id} RETURNING *`;
        return json(norm(r));
      }
      if (m === "POST" && action === "system") {
        const b = await body();
        const cat = String(b.cat || "").trim(), system = String(b.system || "").trim();
        if (!cat) return refuse("No system came through on that tap.", 400);
        if (b.remove) await sql`DELETE FROM bid_systems WHERE job_id = ${id} AND cat = ${cat} AND system = ${system}`;
        else await sql`INSERT INTO bid_systems (job_id, cat, system, size) VALUES (${id}, ${cat}, ${system}, ${String(b.size || "")}) ON CONFLICT DO NOTHING`;
        return json(norm(await sql`SELECT * FROM bid_systems WHERE job_id = ${id} ORDER BY id`));
      }
      if (m === "POST" && action === "sent") {
        const b = await body();
        const [r] = await sql`UPDATE jobs SET bid_sent_at = ${b.value === false ? null : (b.on || today())} WHERE id = ${id} RETURNING *`;
        return json(norm(r));
      }
      // BID COMPLETE (10/19/26, his standard procedure): "when I say a bid is complete, move it where it belongs AND find
      // the sent email — the email, the proposal and the numbers go in the job file. No sent email = tell me." Finds his sent
      // email by the street number + street name, files it whole with every attachment, marks the bid sent on the day the
      // email went out, and fills the price off the email when the bid has none. Nothing found = nothing marked; he gets told.
      if (m === "POST" && action === "complete") {
        const b = await body();
        const key = addressKey(bid.address), words = key.split(" "), num = words[0] || "", street = words[1] || "";
        let msg: any = null;
        if (num && street) {
          for (const extra of ["has:attachment ", ""]) {
            const hit = await gmail(`messages?q=${encodeURIComponent(`in:sent ${extra}"${num}" "${street}" newer_than:365d`)}&maxResults=10`);
            for (const h of hit?.messages || []) {
              const full = await gmail(`messages/${h.id}?format=full`);
              const subj = String((full.payload?.headers || []).find((x: any) => String(x.name).toLowerCase() === "subject")?.value || "");
              const text = (subj + " " + bodyText(full.payload) + " " + attachmentsOf(full.payload).map((a: any) => a.name).join(" ")).toLowerCase();
              if (new RegExp(`\\b${num}\\b`).test(text) && text.includes(street)) { msg = { ...full, subj }; break; }
            }
            if (msg) break;
          }
        }
        if (!msg) {
          if (!b.anyway) return json({ found: false, looked: `${num} ${street}`.trim() });
          const [r] = await sql`UPDATE jobs SET bid_sent_at = ${today()} WHERE id = ${id} RETURNING *`;
          return json({ found: false, marked: true, job: norm(r) });
        }
        const sentDay = new Date(Number(msg.internalDate) - 5 * 3600 * 1000).toISOString().slice(0, 10);
        await fileEmail(sql, id, msg.id, msg.subj, sentDay);
        const atts = attachmentsOf(msg.payload);
        for (const a of atts) await fileAttachment(sql, id, msg.id, a);
        const amounts = [...bodyText(msg.payload).matchAll(/\$\s?([\d,]+(?:\.\d{2})?)/g)].map(x => Number(x[1].replace(/,/g, ""))).filter(n => n >= 100);
        const price = bid.bid_amount == null && amounts.length ? amounts[0] : null;
        const [r] = await sql`UPDATE jobs SET bid_sent_at = ${sentDay}, bid_amount = COALESCE(bid_amount, ${price}) WHERE id = ${id} RETURNING *`;
        return json({ found: true, subject: msg.subj, sent: sentDay, files: atts.length + 1, price_filled: price, amounts, job: norm(r) });
      }
      if (m === "POST" && action === "awarded") {
        // Awarded makes the real ticket and opens its ledger. A JC gets its contract on the ticket and its QuickBooks
        // contract invoice (the contract rule, lib/money.js). A UC or R has no contract price.
        const b = await body();
        const tag = String(b.tag || "JC").toUpperCase();
        if (!M.isWork(tag)) return refuse("Pick what the ticket is: JC, UC, R or CO.");
        if (tag === "UC" && b.contract != null && b.contract !== "") return refuse("A job with a contract price is a JC, not a UC.");
        if (bid.awarded_at) return refuse("That bid is already awarded.");
        const contract = b.contract === "" || b.contract == null ? (bid.bid_amount == null ? null : Number(bid.bid_amount)) : Number(b.contract);
        const client = await db.pool.connect();
        try {
          await client.query("BEGIN");
          const ins = await client.query(`INSERT INTO jobs (property_id, tag, title, notes, stage, job_contract) VALUES ($1, $2, $3, $4, 'ready', $5) RETURNING id`,
            [bid.property_id, tag, bid.title, `Awarded from the bid ${M.money(contract || 0)} on ${today()}`, tag === "JC" ? contract : null]);
          const jobId = ins.rows[0].id;
          await client.query(`UPDATE jobs SET awarded_at = $1, awarded_job_id = $2, bid_amount = COALESCE(bid_amount, $3) WHERE id = $4`, [today(), jobId, contract, id]);
          await client.query("COMMIT");
          let invoice: any = null;
          if (tag === "JC") {
            try { invoice = await writeContractInvoice(sql, norm(await loadJob(jobId))); }
            catch (e: any) { invoice = { note: `Ticket made, but the QuickBooks contract invoice was not written: ${String(e?.message || e)}` }; }
          }
          return json({ job_id: jobId, tag, contract, invoice }, 201);
        } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
      }
      return refuse("Unknown bid request.", 404);
    }

    // ================= TICKET PICKER =================
    if (kind === "tickets" && m === "GET") {
      return json(norm(await sql`${JOB_COLS(sql)} WHERE j.tag <> 'BID' ORDER BY (j.done_at IS NOT NULL), (j.tag = 'R') DESC, LOWER(p.address)`));
    }

    // ================= SUPPLY INVOICES =================
    if (kind === "supply") {
      // the order he dragged them into; a credit dropped under a bill ties to that bill
      if (m === "PUT" && idRaw === "order") {
        const b = await body();
        const rows = (b.rows || []) as any[];
        if (!rows.length) return refuse("Nothing to put in order — the list came in empty.", 400);
        for (let n = 0; n < rows.length; n++) {
          await sql`UPDATE supply_invoices SET ord = ${n}, credit_of = ${rows[n].credit_of ? Number(rows[n].credit_of) : null} WHERE id = ${Number(rows[n].id)}`;
        }
        return json(norm(await sql`SELECT id, ord, credit_of FROM supply_invoices WHERE id = ANY(${rows.map((r: any) => Number(r.id))}::int[]) ORDER BY ord`));
      }
      // ONE CLICK PAID — same as the pay ledger on Subs. Click marks it paid with today's date, click again takes it back.
      if (m === "PUT" && id && action === "paid") {
        const b = await body();
        // paid with no date on it: settled before this book, and a date nobody knows is never invented
        const [r] = b.no_date
          ? await sql`UPDATE supply_invoices SET settled = ${!!b.paid}, paid_at = NULL WHERE id = ${id} RETURNING *`
          : await sql`UPDATE supply_invoices SET paid_at = ${b.paid ? (b.on || today()) : null}, settled = FALSE WHERE id = ${id} RETURNING *`;
        if (!r) return refuse("That invoice doesn't exist.", 404);
        return json(norm(r));
      }
      // TERMS — he switches them himself on the bill, and the due date moves with them.
      // Nothing else on the invoice is touched, so this never asks him to put the lines on a job first.
      if (m === "PUT" && id && action === "terms") {
        const b = await body();
        const [inv] = norm(await sql`SELECT inv_date FROM supply_invoices WHERE id = ${id}`);
        if (!inv) return refuse("That invoice doesn't exist.", 404);
        const due = M.dueFromTerms(inv.inv_date, String(b.terms || ""));
        if (due === undefined) return refuse("Terms it knows: " + M.TERMS.map((t: any) => t.l).join(", "), 400);
        // no invoice date yet: there is nothing to count the terms from, so the due date is left blank
        // and that is said out loud. The bill itself is untouched and still saves like everything else.
        const [r] = await sql`UPDATE supply_invoices SET due_date = ${due} WHERE id = ${id} RETURNING *`;
        return json({ ...norm(r), missing: due === null ? ["the invoice date — terms count from the day it was written"] : [] });
      }
      // the three checks, the dispute flag, how it books, and the terms — changed from the invoice page
      if (m === "PUT" && id && action === "flags") {
        const b = await body();
        const [r] = await sql`UPDATE supply_invoices SET
          qty_ok = ${String(b.qty_ok ?? "")}, prod_ok = ${String(b.prod_ok ?? "")}, price_ok = ${String(b.price_ok ?? "")},
          checked_at = ${b.checked_at || null}, dispute = ${String(b.dispute ?? "")},
          books_as = ${String(b.books_as || "Material")},
          needs_reading = ${!!b.needs_reading}, credit_of = ${b.credit_of ? Number(b.credit_of) : null}
          WHERE id = ${id} RETURNING *`;
        return json(norm(r));
      }
      // THE HOUSES THEMSELVES. A house is a record, not a word typed on an invoice —
      // it is on the page with its own ledger from the day it is added, empty or not.
      if (m === "POST" && idRaw === "house") {
        const b = await body();
        const name = String(b.name || "").trim();
        if (!name) return refuse("Type the name and it goes on the book.", 400);
        const [dupe] = norm(await sql`SELECT * FROM supply_houses WHERE LOWER(name) = ${name.toLowerCase()}`);
        if (dupe) return refuse(`${dupe.name} is already on the book.`);
        const [h] = norm(await sql`INSERT INTO supply_houses (name) VALUES (${name}) RETURNING *`);
        return json(h, 201);
      }
      // A STACK OF INVOICES AT ONCE — read off the paper, written exactly as read.
      // Lines land on NO job on purpose: every dollar shows in "Not on a job yet" until he puts it somewhere.
      if (m === "POST" && idRaw === "import") {
        const b = await body();
        const house = String(b.house || "").trim();
        if (!house) return refuse("These came in with no supply house on them.", 400);
        const made: any[] = [], skipped: any[] = [];
        for (const r of (b.invoices || [])) {
          const number = String(r.number || "").trim();
          if (!number) { skipped.push({ why: "no invoice number on it" }); continue; }
          const [dupe] = norm(await sql`SELECT id FROM supply_invoices WHERE LOWER(house) = ${house.toLowerCase()} AND number = ${number}`);
          if (dupe) { skipped.push({ number, why: "already on the book" }); continue; }
          const [inv] = norm(await sql`INSERT INTO supply_invoices (house, number, inv_date, due_date, po, amount, notes, needs_reading)
            VALUES (${house}, ${number}, ${r.inv_date}, ${r.due_date || null}, ${String(r.po || "")}, ${Number(r.amount) || 0}, ${String(r.notes || "")}, FALSE) RETURNING *`);
          for (const l of (r.lines || [])) {
            await sql`INSERT INTO supply_lines (invoice_id, sku, description, qty, unit, unit_price, line_total)
              VALUES (${inv.id}, ${String(l.sku || "")}, ${String(l.description || "")}, ${Number(l.qty) || 0}, ${String(l.unit || "")}, ${Number(l.unit_price) || 0}, ${Number(l.line_total) || 0})`;
          }
          made.push({ id: inv.id, number, amount: Number(inv.amount), lines: (r.lines || []).length });
        }
        return json({ made, skipped }, 201);
      }
      // ONE VENDOR, ONE LEDGER. Renaming a house carries every invoice already written
      // against the old name with it, in one transaction — a vendor never ends up on two pages.
      if (m === "PUT" && idRaw === "house") {
        const b = await body();
        const from = String(b.from || "").trim(), to = String(b.to || "").trim();
        if (!from || !to) return refuse("A rename needs the old name and the new one.", 400);
        const [h] = norm(await sql`SELECT * FROM supply_houses WHERE LOWER(name) = ${from.toLowerCase()}`);
        if (!h) return refuse(`${from} isn't on the book.`, 404);
        const [clash] = norm(await sql`SELECT * FROM supply_houses WHERE LOWER(name) = ${to.toLowerCase()} AND id <> ${h.id}`);
        if (clash) return refuse(`${clash.name} is already on the book — two houses cannot share a name.`);
        const client = await db.pool.connect();
        let moved = 0;
        try {
          await client.query("BEGIN");
          await client.query(`UPDATE supply_houses SET name = $1 WHERE id = $2`, [to, h.id]);
          const r = await client.query(`UPDATE supply_invoices SET house = $1 WHERE house = $2`, [to, h.name]);
          moved = r.rowCount || 0;
          await client.query("COMMIT");
        } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
        return json({ was: h.name, name: to, invoices_moved: moved });
      }
      if (m === "GET" && !id) {
        const invs = norm(await sql`SELECT s.*,
            (SELECT COUNT(*)::int FROM supply_lines l WHERE l.invoice_id = s.id) AS line_count,
            (SELECT COALESCE(SUM(l.line_total),0) FROM supply_lines l WHERE l.invoice_id = s.id) AS lines_sum,
            (SELECT COALESCE(SUM(pl.amount),0) FROM payment_lines pl JOIN payments p ON p.id = pl.payment_id WHERE pl.invoice_id = s.id AND p.voided_at IS NULL) AS paid_sum,
            (SELECT COUNT(*)::int FROM files f WHERE f.supply_invoice_id = s.id AND f.complete) AS file_count,
            (SELECT COALESCE(SUM(l.line_total),0) FROM supply_lines l WHERE l.invoice_id = s.id AND l.job_id IS NULL AND NOT l.shop) AS unplaced
          FROM supply_invoices s ORDER BY s.house, s.ord NULLS LAST, COALESCE(s.due_date, s.inv_date), s.id`);
        const payments = norm(await sql`SELECT * FROM payments ORDER BY pay_date DESC, id DESC`);
        const plines = norm(await sql`SELECT pl.*, s.number, s.amount AS invoice_amount FROM payment_lines pl JOIN supply_invoices s ON s.id = pl.invoice_id`);
        const houses = norm(await sql`SELECT * FROM supply_houses ORDER BY ord NULLS LAST, name`);
        return json({ houses, invoices: invs, payments: payments.map((p: any) => ({ ...p, lines: plines.filter((l: any) => l.payment_id === p.id) })) });
      }
      if (m === "GET" && id) {
        const [inv] = norm(await sql`SELECT * FROM supply_invoices WHERE id = ${id}`);
        if (!inv) return refuse("That invoice doesn't exist.", 404);
        inv.lines = norm(await sql`SELECT l.*, j.tag, j.title, p.address FROM supply_lines l LEFT JOIN jobs j ON j.id = l.job_id
          LEFT JOIN properties p ON p.id = j.property_id WHERE l.invoice_id = ${id} ORDER BY l.id`);
        inv.files = norm(await sql`SELECT id, name, size_bytes FROM files WHERE supply_invoice_id = ${id} AND complete`);
        return json(inv);
      }
      if ((m === "POST" && !id) || (m === "PUT" && id)) {
        const b = await body();
        const lines = (b.lines || []).map((l: any) => ({ ...l, job_id: l.shop ? null : (l.job_id ? Number(l.job_id) : null), shop: !!l.shop }));
        // "SAVE IS NEVER BLOCKED" (9/20/26). Whatever is on the screen goes in the book — no house,
        // no number, no date, lines that don't tie, lines not on a job yet. What is missing comes
        // back as `missing` and the page writes it down until he knows the answer.
        const miss = M.missingOnSupplyInvoice(b, lines);
        const client = await db.pool.connect();
        try {
          await client.query("BEGIN");
          let invId = id;
          if (id) {
            await client.query(`UPDATE supply_invoices SET house=$1, number=$2, inv_date=$3, due_date=$4, po=$5, amount=$6, notes=$7, books_as=$9, ship_date=$10 WHERE id=$8`,
              [String(b.house || "").trim(), String(b.number || "").trim(), b.inv_date || null, b.due_date || null, b.po || "", Number(b.amount) || 0, b.notes || "", id, b.books_as || "Material", b.ship_date || null]);
            await client.query(`DELETE FROM supply_lines WHERE invoice_id = $1`, [id]);
          } else {
            const r = await client.query(`INSERT INTO supply_invoices (house, number, inv_date, due_date, po, amount, notes) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
              [String(b.house || "").trim(), String(b.number || "").trim(), b.inv_date || null, b.due_date || null, b.po || "", Number(b.amount) || 0, b.notes || ""]);
            invId = r.rows[0].id;
          }
          for (const l of lines) {
            await client.query(`INSERT INTO supply_lines (invoice_id, sku, description, qty, unit, unit_price, line_total, job_id, shop) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
              [invId, l.sku || "", String(l.description || "").trim(), Number(l.qty) || 0, l.unit || "", l.unit_price === "" || l.unit_price == null ? null : Number(l.unit_price), Number(l.line_total) || 0, l.job_id, l.shop]);
          }
          await client.query("COMMIT");
          // the bill is saved first — QuickBooks never blocks the save; what it did or couldn't do comes back as words
          let qbOut: any = { done: [], errors: [] };
          try { qbOut = await supplyToQB(sql, Number(invId), loadJob); } catch (e: any) { qbOut.errors.push(String(e?.message || e)); }
          return json({ id: invId, missing: miss, qb: qbOut }, id ? 200 : 201);
        } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
      }
    }

    // ================= SUPPLY PAYMENTS =================
    if (kind === "payments") {
      if (m === "POST" && !id) {
        const b = await body();
        const lines = (b.lines || []).filter((l: any) => l.invoice_id && Number(l.amount) !== 0);
        // the house and the date can still be blank — what it cannot be is a payment against nothing
        if (!lines.length) return refuse("Tick at least one invoice — a payment has to come off something.", 400);
        const client = await db.pool.connect();
        try {
          await client.query("BEGIN");
          const r = await client.query(`INSERT INTO payments (house, pay_date, method, ref, note) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
            [String(b.house || "").trim(), b.pay_date || null, b.method || "", b.ref || "", b.note || ""]);
          for (const l of lines) await client.query(`INSERT INTO payment_lines (payment_id, invoice_id, amount, surcharge_pct) VALUES ($1,$2,$3,$4)`,
            [r.rows[0].id, Number(l.invoice_id), Number(l.amount), Number(l.surcharge_pct || 0)]);
          await client.query("COMMIT");
          return json({ id: r.rows[0].id, totals: M.paymentTotals(lines) }, 201);
        } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
      }
      if (m === "POST" && id && action === "void") {
        const [r] = await sql`UPDATE payments SET voided_at = NOW() WHERE id = ${id} RETURNING *`;
        return json(norm(r));
      }
    }

    return json({ error: "Unknown request" }, 404);
  } catch (e: any) {
    return json({ error: String(e?.message || e) }, 500);
  }
};

export const config: Config = { path: "/w/*" };
