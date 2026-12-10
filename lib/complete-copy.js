// COMPLETE → COPY THE PLACEHOLDER (12/8/26, his order). The ONE QuickBooks write the app does besides scope words.
// Complete on a ticket: copy its open QuickBooks placeholder into a new invoice (same customer, bill-to, ship-to, note,
// memo, lines and totals), dated 2 days out. Only after the new one is in QuickBooks and reads back, the placeholder goes
// to $0. It stays in QuickBooks (never deleted). Nothing is sent.

const r2 = n => Math.round(Number(n || 0) * 100) / 100;
const KEEP_LINE = l => l && (l.DetailType === 'SalesItemLineDetail' || l.DetailType === 'DescriptionOnly');
const copyFields = ['CustomerRef', 'BillAddr', 'ShipAddr', 'BillEmail', 'BillEmailCc', 'BillEmailBcc', 'CustomerMemo', 'PrivateNote',
  'ClassRef', 'DepartmentRef', 'SalesTermRef',
  'AllowOnlinePayment', 'AllowOnlineCreditCardPayment', 'AllowOnlineACHPayment', 'AllowIPNPayment'];

// Of the ticket's placeholders (already read from QuickBooks), the one that still carries money and wasn't emailed.
// Exactly one → copy it. None or more than one → stop and say why; nothing is written.
export function pickOpenPlaceholder(invoices) {
  const open = (invoices || []).filter(i => i && r2(i.TotalAmt) > 0 && String(i.EmailStatus || '') !== 'EmailSent' && r2(i.Balance ?? i.TotalAmt) === r2(i.TotalAmt));
  if (open.length === 1) return { placeholder: open[0] };
  if (!open.length) return { error: 'no open placeholder with money on it in QuickBooks' };
  return { error: `more than one open placeholder (${open.map(i => '#' + i.DocNumber).join(', ')})` };
}

// The new invoice: everything the placeholder has, new number, dated 2 days out (due the same day).
export function buildCopyPayload(ph, { docNumber, txnDate, noPay = {} }) {
  const out = {};
  for (const k of copyFields) if (ph[k] !== undefined && ph[k] !== null) out[k] = JSON.parse(JSON.stringify(ph[k]));
  out.DocNumber = String(docNumber);
  out.TxnDate = txnDate;
  out.DueDate = txnDate;
  out.Line = (ph.Line || []).filter(KEEP_LINE).map(l => {
    const { Id, LineNum, LinkedTxn, ...rest } = l;
    return JSON.parse(JSON.stringify(rest));
  });
  Object.assign(out, noPay);
  return out;
}

// HIS PRICE (12/10/26, his words on 9090 1st Street: the placeholder carries the real cost, "the actual job is 400"):
// a price typed on the ticket = the new invoice is ONE Services Rendered line at that price (the cost lines stay on the
// zeroed placeholder, never on the customer's invoice). Customer, bill-to, ship-to, memo and payments-off are still copied.
export function applyPrice(payload, price) {
  const p = r2(price);
  if (!(p > 0)) return payload;
  const first = (payload.Line || []).find(l => l.DetailType === 'SalesItemLineDetail');
  const ItemRef = first?.SalesItemLineDetail?.ItemRef || { value: '1' };
  payload.Line = [{ DetailType: 'SalesItemLineDetail', Amount: p, Description: '', SalesItemLineDetail: { ItemRef, Qty: 1, UnitPrice: p } }];
  return payload;
}

// The copy is right only if it landed on the same customer, same total, same number and date, same line count.
// With his price: the total is his price and there is one line.
export function copyMatches(ph, back, { docNumber, txnDate, price }) {
  if (!back) return 'QuickBooks returned nothing';
  if (String(back.CustomerRef?.value) !== String(ph.CustomerRef?.value)) return 'customer does not match';
  const priced = r2(price) > 0;
  const want = priced ? r2(price) : r2(ph.TotalAmt);
  if (r2(back.TotalAmt) !== want) return `total ${back.TotalAmt} does not match ${want}`;
  if (String(back.DocNumber) !== String(docNumber)) return `number ${back.DocNumber} is not ${docNumber}`;
  if (String(back.TxnDate) !== String(txnDate)) return `date ${back.TxnDate} is not ${txnDate}`;
  const n = l => (l || []).filter(KEEP_LINE).length;
  if (n(back.Line) !== (priced ? 1 : n(ph.Line))) return 'line count does not match';
  return '';
}

// Zero the placeholder the way he does it by hand: every line stays (words and quantity), rate and amount go to 0.
export function buildZeroPayload(ph) {
  const Line = (ph.Line || []).filter(KEEP_LINE).map(l => l.DetailType === 'SalesItemLineDetail'
    ? { ...l, Amount: 0, SalesItemLineDetail: { ...l.SalesItemLineDetail, UnitPrice: 0 } }
    : { ...l });
  return { Id: ph.Id, SyncToken: ph.SyncToken, sparse: true, CustomerRef: ph.CustomerRef, Line };
}

// The guard's test for the two writes this path may make: a brand-new invoice, or zeroing an existing one.
export function completeWriteAllowed(method, path, payload) {
  if (String(method).toUpperCase() !== 'POST') return false;
  if (/^invoice\?requestid=[a-f0-9]{40}$/.test(path)) return !!payload && !payload.Id && Array.isArray(payload.Line) && payload.Line.length > 0;
  if (path === 'invoice') return !!payload && !!payload.Id && payload.sparse === true && Array.isArray(payload.Line)
    && payload.Line.every(l => Number(l.Amount || 0) === 0) && Object.keys(payload).every(k => ['Id', 'SyncToken', 'sparse', 'CustomerRef', 'Line'].includes(k));
  return false;
}

// UNIT COST LAYOUT (12/8/26, his words): on a UC ticket the new invoice reads like his other unit cost invoices (#4413, #4440):
// line 1 = the scope he gives (Original Scope of Work / Actual Scope of Work), amount untouched;
// bottom-left note = the day the work was done + the TPO Unit Cost list. The memo (UC-date) is copied as is.
export const TPO_UNIT_COST = [
  'Curb flashings: $60.00/ft',
  'Field Wrap Pipe Boot: $450.00/each',
  'Pre-molded Pipe Boot: $400.00/each',
  'Pitch Pans: $500.00/each',
  'Minimum Trip Charge: $500.00/each',
];
const pad2 = n => String(n).padStart(2, '0');
// The day the work was done: the app's placeholder row first, else the date in the memo (UC-12/7/26). '' if neither.
export function workDateOf(ph, rowDate) {
  const r = String(rowDate || '').slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(r)) return r;
  const m = String(ph?.PrivateNote || '').match(/(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (!m) return '';
  const y = m[3].length === 2 ? '20' + m[3] : m[3];
  return `${y}-${pad2(m[1])}-${pad2(m[2])}`;
}
export function unitCostNote(workIso) {
  const [y, mo, d] = String(workIso || '').split('-');
  const head = workIso ? `Work Performed as of ${mo}/${d}/${y.slice(2)}\n\n` : '';
  return `${head}TPO Unit Cost:\n\n${TPO_UNIT_COST.map(x => '● ' + x).join('\n')}`;
}
export function applyUnitCostLayout(payload, { scope = '', workIso = '' } = {}) {
  const s = String(scope || '').trim();
  if (s) {
    const i = (payload.Line || []).findIndex(l => l.DetailType === 'SalesItemLineDetail');
    if (i >= 0) payload.Line[i] = { ...payload.Line[i], Description: s };
  }
  payload.CustomerMemo = { value: unitCostNote(workIso) };
  return payload;
}
