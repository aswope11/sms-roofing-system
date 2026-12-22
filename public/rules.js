// Plain rules shared by the API and the tests. Every rule here has a test.

// Job tags he uses. BID = a bid. R = repair. CO = change order. JC = has a contract price. UC = no contract price (unit cost or small job). TB = tenant build out (bills exactly like a UC; the name is only so he knows what he's dispatching). W = warranty.
export const TAGS = ['BID', 'R', 'WT', 'TC', 'CO', 'UC', 'TB', 'JC', 'W'];

// File cabinet drawers inside one job file.
// 'Emails' (10/1/26): every email that made or joined a ticket is saved here — it has to show on the ticket.
export const DRAWERS = ['Intake', 'Emails', 'Takeoff', 'Bid', 'Documents', 'Plans', 'Contract', 'Photos'];

// Big files are cut into 4 MB pieces and glued back together on download.
export const CHUNK_BYTES = 4 * 1024 * 1024;

// A property is found by its address, so "2409 Eastlake Hill Dr." and "2409 eastlake hill drive" are the same roof.
const WORDS = { drive: 'dr', street: 'st', avenue: 'ave', road: 'rd', lane: 'ln', boulevard: 'blvd', court: 'ct', parkway: 'pkwy', highway: 'hwy', circle: 'cir', place: 'pl', trail: 'trl', north: 'n', south: 's', east: 'e', west: 'w' };
// ONE ROOF = ONE PROPERTY (12/1/26 audit): the key is the street alone. A city, state, zip or suite
// typed into the address box ("1480 N. Custer Rd, Ste 110, Allen, TX") no longer makes a second property.
const STATE_ZIP = /\b(tx|texas)\b\.?\s*(\d{5}(-\d{4})?)?\s*$/i;
export function addressKey(address) {
  let a = String(address || '').toLowerCase().trim();
  const parts = a.split(',').map(x => x.trim()).filter(Boolean);
  if (parts.length > 1 && /[a-z]/.test(parts[0])) a = parts[0];       // street first, the rest is suite / city / state
  if (/^\d/.test(a)) a = a.replace(/\b(ste|suite|unit|bldg|building|apt)\b\.?\s*[\w-]+/g, ' ').replace(/#\s*[\w-]+/g, ' ');
  return a
    .replace(STATE_ZIP, ' ')
    .replace(/\bfarm\s*(to|-)\s*market(\s*(road|rd))?\b/g, 'fm')
    .replace(/\b(interstate|ih|i)\s*-?\s*(\d+)\b/g, 'i$2')
    .replace(/[.,#]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .map(w => WORDS[w] || w)
    .join(' ');
}
// City for matching: no state, no zip, no case. Blank when he never typed one.
export function cityKey(city, address = '') {
  let c = String(city || '').trim();
  if (!c) {
    const parts = String(address || '').split(',').map(x => x.trim().replace(STATE_ZIP, '').trim())
      .filter(x => x && !/^(ste|suite|unit|bldg|building|apt|#)/i.test(x));
    if (parts.length > 1) c = parts[parts.length - 1];
  }
  return c.toLowerCase().replace(STATE_ZIP, '').replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim();
}
// The property already on file for this address, if any. Same street; same city, or a city left blank on one side.
export function findProperty(props, address, city = '', customerId = null) {
  const key = addressKey(address), ck = cityKey(city, address);
  if (!key) return null;
  return (props || []).find(p => (customerId == null || Number(p.customer_id) === Number(customerId))
    && addressKey(p.address) === key
    && (() => { const pc = cityKey(p.city, p.address); return !pc || !ck || pc === ck; })()) || null;
}
export function chunkCount(sizeBytes) {
  return Math.max(1, Math.ceil(sizeBytes / CHUNK_BYTES));
}

// WHAT IS STILL MISSING OFF A RECORD — A NOTE, NEVER A BLOCK (locked 9/20/26).
// "Save is never blocked. Anywhere in this app. Ever." He is a one-man shop and gets information as
// it comes in, not all at once. Whatever he has filled in, the app saves. What is missing stays
// missing, in writing, until he knows it. Nothing in this file is ever a reason to refuse a save.
export function missingOnCustomer(c) {
  const miss = [];
  if (!c || !String(c.name || '').trim()) miss.push('Customer name');
  return miss;
}
export function missingOnProperty(p) {
  const miss = [];
  if (!p || !p.customer_id) miss.push('Customer');
  if (!p || !String(p.address || '').trim()) miss.push('Address');
  return miss;
}
export function missingOnJob(j) {
  const miss = [];
  if (!j || !j.property_id) miss.push('Property');
  if (!j || !TAGS.includes(j.tag)) miss.push('Tag (BID, R, WT, TC, CO, UC, TB, JC or W)');
  if (!j || !String(j.title || '').trim()) miss.push('Job name');
  return miss;
}
export function missingOnFile(f) {
  const miss = [];
  if (!f || (!f.job_id && !f.supply_invoice_id && !f.sub_id && !f.customer_id)) miss.push('Job');
  if (!f || (!f.supply_invoice_id && !f.sub_id && !f.customer_id && !DRAWERS.includes(f.drawer))) miss.push('Drawer');
  if (!f || !String(f.name || '').trim()) miss.push('File name');
  if (!f || !(f.size_bytes >= 0)) miss.push('File size');
  return miss;
}
