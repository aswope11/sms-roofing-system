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

// The copy is right only if it landed on the same customer, same total, same number and date, same line count.
export function copyMatches(ph, back, { docNumber, txnDate }) {
  if (!back) return 'QuickBooks returned nothing';
  if (String(back.CustomerRef?.value) !== String(ph.CustomerRef?.value)) return 'customer does not match';
  if (r2(back.TotalAmt) !== r2(ph.TotalAmt)) return `total ${back.TotalAmt} does not match ${ph.TotalAmt}`;
  if (String(back.DocNumber) !== String(docNumber)) return `number ${back.DocNumber} is not ${docNumber}`;
  if (String(back.TxnDate) !== String(txnDate)) return `date ${back.TxnDate} is not ${txnDate}`;
  const n = l => (l || []).filter(KEEP_LINE).length;
  if (n(back.Line) !== n(ph.Line)) return 'line count does not match';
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
