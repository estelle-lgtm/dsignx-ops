'use strict';
/*
 * Xero sync — pure mapping helpers (no network, no Firebase), so they can be unit-tested.
 * The app leads: customers, quotes, invoices, credit notes and receipts are pushed to Xero.
 * Xero feeds back: payments (e.g. bank reconciliation), contact changes and invoice status.
 */
const crypto = require('crypto');

function round2(n) { return Math.round((Number(n) || 0) * 100) / 100; }
function round4(n) { return Math.round((Number(n) || 0) * 10000) / 10000; }
function str(v) { return String(v == null ? '' : v).trim(); }
function day(v) { return String(v || '').slice(0, 10); }
function addDays(iso, days) {
  const d = new Date(day(iso) + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + (Number(days) || 0));
  return d.toISOString().slice(0, 10);
}
function discPct(li) { return Math.min(100, Math.max(0, Number(li && li.discount) || 0)); }
function lineNet(li) { return round2((Number(li.qty) || 0) * (Number(li.unitPrice) || 0) * (1 - discPct(li) / 100)); }

// Stable fingerprint of what we send, so an unchanged record is never pushed twice.
function hashOf(obj) { return crypto.createHash('sha1').update(JSON.stringify(obj)).digest('hex').slice(0, 20); }
// Fingerprint of a document leaving out the per-line TaxAmount, so documents sent before that was added
// are not all re-sent (Xero will not change invoices that already have payments).
function docHash(p) {
  const c = Object.assign({}, p, { LineItems: (p.LineItems || []).map((l) => { const o = Object.assign({}, l._fp || l); delete o.TaxAmount; return o; }) });
  return hashOf(c);
}

// Xero dates come back as "/Date(1699999999000+0000)/" or ISO strings.
function xeroDate(v) {
  const m = /\/Date\((-?\d+)/.exec(String(v || ''));
  if (m) return new Date(Number(m[1])).toISOString().slice(0, 10);
  return day(v);
}

function hasInvoiceDoc(o) { return !!(o && o.invoiceNumber && o.invoiceGeneratedAt && (o.invoiceLineItems || []).length); }
function hasQuoteDoc(o) { return !!(o && o.quoteNumber && o.quoteGeneratedAt && (o.lineItems || []).length); }
function vatVendor(cfg) { return !!str(cfg && cfg.businessVatNumber); }
function firstName(n) { return str(n).split(/\s+/)[0] || ''; }
function repsOf(o) {
  return [o.designerName, o.technicianName, o.technician2Name].filter(Boolean).map(firstName)
    .filter((n, i, a) => n && a.indexOf(n) === i).join(' & ');
}

/* ---------------- contacts ---------------- */
function addr(type, a) {
  a = a || {};
  const out = { AddressType: type, AddressLine1: str(a.line1), AddressLine2: str(a.line2), City: str(a.city), Region: str(a.region), PostalCode: str(a.postalCode), Country: str(a.country) };
  return (out.AddressLine1 || out.AddressLine2 || out.City || out.PostalCode) ? out : null;
}
function contactPayload(c) {
  const p = { Name: str(c.name) };
  if (str(c.firstName)) p.FirstName = str(c.firstName);
  if (str(c.lastName)) p.LastName = str(c.lastName);
  if (str(c.email)) p.EmailAddress = str(c.email);
  if (str(c.phone)) p.Phones = [{ PhoneType: 'MOBILE', PhoneNumber: str(c.phone) }];
  const po = addr('POBOX', c.postalAddress);
  const st = c.deliverySame === false ? addr('STREET', c.deliveryAddress) : (po ? Object.assign({}, po, { AddressType: 'STREET' }) : null);
  const addrs = [po, st].filter(Boolean);
  if (addrs.length) p.Addresses = addrs;
  if (c.type === 'business') {
    if (str(c.vatNumber)) p.TaxNumber = str(c.vatNumber);
    if (str(c.regNumber)) p.CompanyNumber = str(c.regNumber);
    if (str(c.website)) p.Website = str(c.website);
    const ppl = (c.contacts || []).filter((x) => str(x.firstName) || str(x.lastName) || str(x.email)).slice(0, 5)
      .map((x) => ({ FirstName: str(x.firstName), LastName: str(x.lastName), EmailAddress: str(x.email), IncludeInEmails: !!str(x.email) }));
    if (ppl.length) p.ContactPersons = ppl;
  }
  return p;
}
// Xero contact → the customer fields the app keeps (used when a contact changes in Xero).
function customerFromContact(x) {
  const phone = ((x.Phones || []).find((p) => p.PhoneType === 'MOBILE' && str(p.PhoneNumber))
    || (x.Phones || []).find((p) => str(p.PhoneNumber)) || {});
  const num = [phone.PhoneCountryCode, phone.PhoneAreaCode, phone.PhoneNumber].map(str).filter(Boolean).join(' ');
  const a = (t) => {
    const r = (x.Addresses || []).find((y) => y.AddressType === t) || {};
    return { line1: str(r.AddressLine1), line2: str(r.AddressLine2), city: str(r.City), region: str(r.Region), postalCode: str(r.PostalCode), country: str(r.Country) };
  };
  const out = { name: str(x.Name), email: str(x.EmailAddress), phone: num, firstName: str(x.FirstName), lastName: str(x.LastName), postalAddress: a('POBOX') };
  const st = a('STREET');
  if (st.line1 || st.city || st.postalCode) { out.deliveryAddress = st; out.deliverySame = JSON.stringify(st) === JSON.stringify(out.postalAddress); }
  if (str(x.TaxNumber)) out.vatNumber = str(x.TaxNumber);
  if (str(x.CompanyNumber)) out.regNumber = str(x.CompanyNumber);
  if (str(x.Website)) out.website = str(x.Website);
  return out;
}

/* ---------------- documents ---------------- */
// ctx: {contactId, accountCode, taxVat, taxNoVat, tracking:{name, options:[...]}, currency}
// The app works out VAT on the document total (subtotal x rate); Xero would round VAT on every line,
// which can make its total a cent or two different. So each line gets an explicit TaxAmount, spread so
// that together they equal the app's VAT exactly.
function vatSplit(items, rate) {
  const nets = (items || []).map(lineNet);
  const target = round2(nets.reduce((a, b) => a + b, 0) * rate / 100);
  const tax = nets.map((n) => round2(n * rate / 100));
  let diff = Math.round((target - tax.reduce((a, b) => a + b, 0)) * 100);
  if (diff && nets.length) {
    const order = nets.map((n, i) => i).filter((i) => nets[i] > 0).sort((a, b) => nets[b] - nets[a]);
    let k = 0;
    while (diff && order.length && k < 1000) { const i = order[k % order.length]; const step = diff > 0 ? 1 : -1; tax[i] = round2(tax[i] + step / 100); diff -= step; k++; }
  }
  return tax;
}
function docTotal(items, vatOn, rate) {
  const sub = round2((items || []).map(lineNet).reduce((a, b) => a + b, 0));
  return round2(sub + (vatOn ? round2(sub * rate / 100) : 0));
}
// Xero keeps 4 decimals on unit prices (sent with ?unitdp=4). If the app's price has more decimals,
// nudge the last decimal so Xero's line total (qty × unit price, less discount) is exactly the app's.
function unitFor(li) {
  const q = round4(li.qty), d = discPct(li), target = lineNet(li), u = round4(li.unitPrice);
  const xl = (unit) => round2(q * unit * (1 - d / 100));
  if (!q || xl(u) === target) return u;
  for (let k = 1; k <= 50; k++) {
    for (const s of [k, -k]) { const c = round4(u + s / 10000); if (xl(c) === target) return c; }
  }
  return null; // no 4-decimal price gives the app's line total: send the line total instead
}
function lines(items, vatOn, ctx, reps) {
  const trackingOk = ctx.tracking && ctx.tracking.name && reps && (ctx.tracking.options || []).some((o) => o.toLowerCase() === reps.toLowerCase());
  const tax = vatOn ? vatSplit(items, Number(ctx.vatRate) || 15) : null;
  return (items || []).map((li, idx) => {
    const desc = [str(li.description), str(li.note)].filter(Boolean).join('\n') || '-';
    const tracking = trackingOk ? [{ Name: ctx.tracking.name, Option: (ctx.tracking.options || []).find((o) => o.toLowerCase() === reps.toLowerCase()) }] : null;
    // fingerprint of the line in the app's own figures (unchanged by how amounts are sent to Xero)
    const fp = { Description: desc, Quantity: round4(li.qty), UnitAmount: round4(li.unitPrice), AccountCode: ctx.accountCode || '200', TaxType: vatOn ? ctx.taxVat : ctx.taxNoVat };
    if (discPct(li)) fp.DiscountRate = round2(discPct(li));
    if (tracking) fp.Tracking = tracking;
    const l = { Description: desc, Quantity: round4(li.qty), UnitAmount: unitFor(li), AccountCode: fp.AccountCode, TaxType: fp.TaxType };
    if (l.UnitAmount === null) {
      delete l.UnitAmount;
      l.LineAmount = lineNet(li); // Xero works out the unit price from it
      if (discPct(li)) l.Description += '\n(less ' + round2(discPct(li)) + '% discount)';
    } else if (discPct(li)) l.DiscountRate = round2(discPct(li));
    if (tax) l.TaxAmount = tax[idx];
    if (tracking) l.Tracking = tracking;
    Object.defineProperty(l, '_fp', { value: fp, enumerable: false });
    return l;
  });
}
function invoicePayload(o, cfg, ctx) {
  const vatOn = !!o.invoiceVatEnabled && vatVendor(cfg);
  const date = day(o.invoiceGeneratedAt);
  const dueDays = o.invoiceDueDays != null ? Number(o.invoiceDueDays) : (cfg.invoiceDueDays != null ? Number(cfg.invoiceDueDays) : 7);
  return {
    Type: 'ACCREC',
    InvoiceNumber: o.invoiceNumber,
    Reference: (str(o.poNumber) ? 'PO ' + str(o.poNumber) : '') || str(o.title),
    Contact: { ContactID: ctx.contactId },
    Date: date,
    DueDate: addDays(date, dueDays),
    LineAmountTypes: vatOn ? 'Exclusive' : 'NoTax',
    Status: 'AUTHORISED',
    CurrencyCode: ctx.currency || 'ZAR',
    LineItems: lines(o.invoiceLineItems, vatOn, ctx, repsOf(o)),
  };
}
function quoteStatus(o) {
  if (o.status === 'lost') return 'DECLINED';
  if (o.quoteOnly) return 'SENT';
  return 'ACCEPTED';
}
function quotePayload(o, cfg, ctx) {
  const vatOn = !!o.quoteVatEnabled && vatVendor(cfg);
  const date = day(o.quoteGeneratedAt);
  return {
    QuoteNumber: o.quoteNumber,
    Reference: (str(o.poNumber) ? 'PO ' + str(o.poNumber) : '') || str(o.title),
    Title: str(o.title).slice(0, 100),
    Contact: { ContactID: ctx.contactId },
    Date: date,
    ExpiryDate: addDays(date, Number(o.quoteValidDays) || Number(cfg.quoteValidityDays) || 14),
    LineAmountTypes: vatOn ? 'Exclusive' : 'NoTax',
    Status: quoteStatus(o),
    CurrencyCode: ctx.currency || 'ZAR',
    LineItems: lines(o.lineItems, vatOn, ctx, repsOf(o)),
  };
}
function creditNotePayload(c, cfg, ctx) {
  const vatOn = !!c.vatEnabled;
  return {
    Type: 'ACCRECCREDIT',
    CreditNoteNumber: c.number,
    Reference: str(c.invoiceNumber) + (str(c.reason) ? ' — ' + str(c.reason) : ''),
    Contact: { ContactID: ctx.contactId },
    Date: day(c.date),
    LineAmountTypes: vatOn ? 'Exclusive' : 'NoTax',
    Status: c.voided ? 'VOIDED' : 'AUTHORISED',
    CurrencyCode: ctx.currency || 'ZAR',
    LineItems: lines(c.items, vatOn, ctx, ''),
  };
}
// Which configured Xero account a receipt's money went into.
function paymentAccountFor(r, cfg, source) {
  const m = r.method === 'alloc' ? ((source && source.method) || 'eft') : r.method;
  if (m === 'cash') return { id: cfg.xeroPayCash || '', label: 'cash' };
  if (m === 'card') return { id: cfg.xeroPayCard || '', label: 'card (speedpoint)' };
  return { id: cfg.xeroPayEft || '', label: 'EFT / bank' };
}
function paymentPayload(r, ctx) {
  return {
    Invoice: { InvoiceID: ctx.invoiceId },
    Account: { AccountID: ctx.accountId },
    Date: day(ctx.date || r.date),
    Amount: round2(r.amount),
    Reference: [r.number, r.method === 'alloc' ? 'from ' + (r.sourceNumber || '') : '', str(r.bankReference)].filter(Boolean).join(' ').slice(0, 255),
  };
}

// How a receipt should be treated (before anything is sent).
// Money that cannot go against an invoice in Xero yet (a deposit on a job not invoiced, or a payment kept
// "on account") goes to Xero as an overpayment on the customer; it is applied to the invoice later.
function receiptPlan(r, order, linkedAt, sourceReceipt) {
  if (r.fromXero) return { action: 'skip', status: 'synced', note: 'Came from Xero' };
  if (r.voided) {
    if (r.xeroPaymentId) return { action: 'delete' };
    if (r.xeroOverpaymentId || r.xeroAllocId) return { action: 'deleteOver' };
    return { action: 'skip', status: 'void', note: 'Voided' };
  }
  if (r.xeroPaymentId) return { action: 'skip', status: 'synced', note: 'In Xero' };
  const when = r.method === 'alloc' && sourceReceipt ? sourceReceipt.date : r.date;
  const createdByApp = order && order.xeroInv && order.xeroInv.created;
  if (linkedAt && day(when) < day(linkedAt) && !createdByApp && !r.xeroSendLate && !r.xeroOverpaymentId) {
    if (r.kind === 'onaccount') return { action: 'skip', status: 'onaccount', note: 'Overpayment from before the Xero link — send it from Settings → Xero' };
    return { action: 'skip', status: 'skipped', note: 'Before the Xero link — assumed already in Xero' };
  }
  if (r.kind === 'onaccount') return r.xeroOverpaymentId ? { action: 'skip', status: 'overpayment', note: 'Overpayment in Xero' } : { action: 'overpay' };
  if (r.method === 'alloc') {
    if (r.xeroAllocId) return { action: 'skip', status: 'synced', note: 'Applied in Xero' };
    if (!order || !order.xeroInvoiceId) return { action: 'wait', status: 'waiting', note: 'Waiting for the invoice to reach Xero' };
    if (sourceReceipt && sourceReceipt.xeroOverpaymentId) return { action: 'allocate', from: sourceReceipt.xeroOverpaymentId };
    const st = sourceReceipt && sourceReceipt.xero && sourceReceipt.xero.status;
    if (sourceReceipt && sourceReceipt.kind === 'onaccount' && !sourceReceipt.voided && (!st || st === 'pending' || st === 'retry'))
      return { action: 'wait', status: 'waiting', note: 'Waiting for the overpayment to reach Xero' };
    return { action: 'push' };
  }
  if (!order || !order.xeroInvoiceId) return r.xeroOverpaymentId ? { action: 'skip', status: 'overpayment', note: 'Deposit in Xero as an overpayment — applied when the invoice is issued' } : { action: 'overpay' };
  if (r.xeroOverpaymentId) return (r.xeroAlloc && r.xeroAlloc.invoiceId === order.xeroInvoiceId) ? { action: 'skip', status: 'synced', note: 'Applied in Xero' } : { action: 'allocate', from: r.xeroOverpaymentId };
  return { action: 'push' };
}
// Xero "receive overpayment" bank transaction.
function overpaymentPayload(r, ctx) {
  const label = ctx.label ? ctx.label + (r.invoiceNumber ? ' ' + r.invoiceNumber : (r.jobNumber ? ' ' + r.jobNumber : '')) : r.kind === 'onaccount' ? 'Payment on account' : 'Deposit' + (r.jobNumber ? ' ' + r.jobNumber : '');
  return {
    Type: 'RECEIVE-OVERPAYMENT',
    Contact: { ContactID: ctx.contactId },
    BankAccount: { AccountID: ctx.accountId },
    Date: day(r.date),
    Reference: [r.number, str(r.bankReference)].filter(Boolean).join(' ').slice(0, 255),
    LineAmountTypes: 'NoTax',
    CurrencyCode: ctx.currency || 'ZAR',
    LineItems: [{ Description: (label + ' — ' + (r.number || '')).slice(0, 4000), LineAmount: round2(ctx.amount) }],
  };
}

// Did anything other than our own xero* bookkeeping fields change?
function relevantChange(before, after) {
  const strip = (d) => { if (!d) return null; const o = {}; Object.keys(d).forEach((k) => { if (!/^xero/.test(k)) o[k] = d[k]; }); return JSON.stringify(o, Object.keys(o).sort()); };
  return strip(before) !== strip(after);
}

// An invoice raised in Xero (before the app, or directly in Xero) that is still owing: the job record
// the app keeps for it, so it shows on the customer's account and can be paid in the app.
// The lines are kept when they add up to Xero's total to the cent; otherwise one line carries the amount.
function invoiceFromXero(i, cfg) {
  const rate = Number(cfg && cfg.vatRate) || 15, vendor = vatVendor(cfg);
  const total = round2(i.Total), sub = round2(i.SubTotal), tax = round2(i.TotalTax);
  const vatOn = vendor && tax > 0;
  const num = str(i.InvoiceNumber) || 'Xero invoice';
  const lines = (i.LineItems || []).filter((l) => Number(l.LineAmount) || Number(l.UnitAmount));
  const tries = [];
  if (i.LineAmountTypes !== 'Inclusive' && lines.length) {
    tries.push({ vat: vatOn, items: lines.map((l) => ({ description: str(l.Description) || num, qty: Number(l.Quantity) || 1, unitPrice: round4(l.UnitAmount), discount: Number(l.DiscountRate) || 0, note: '' })) });
  }
  tries.push({ vat: vatOn, items: [{ description: (lines.length === 1 && str(lines[0].Description)) || ('Invoice ' + num + ' (from Xero)'), qty: 1, unitPrice: vatOn ? sub : total, discount: 0, note: '' }] });
  tries.push({ vat: false, items: [{ description: 'Invoice ' + num + ' (from Xero)', qty: 1, unitPrice: total, discount: 0, note: tax > 0 ? 'Includes VAT of R ' + tax.toFixed(2) + ' as invoiced in Xero' : '' }] });
  const pick = tries.find((t) => docTotal(t.items, t.vat, rate) === total) || tries[tries.length - 1];
  const date = xeroDate(i.DateString || i.Date), due = xeroDate(i.DueDateString || i.DueDate) || date;
  const days = Math.max(0, Math.round((Date.parse(due) - Date.parse(date)) / 86400000)) || 0;
  const first = str((pick.items[0] || {}).description).split('\n')[0];
  return {
    title: (first && !/^Invoice .* \(from Xero\)$/.test(first) ? first : 'Invoice from Xero').slice(0, 120),
    description: 'Invoice ' + num + ' raised in Xero' + (str(i.Reference) ? ' — ref ' + str(i.Reference) : ''),
    category: 'other', qty: 1, status: 'collected', source: 'Xero',
    invoiced: true, invoiceNumber: num, invoiceGeneratedAt: date, invoicedAt: date, invoiceLineItems: pick.items, invoiceVatEnabled: pick.vat,
    invoiceDueDays: days, invoiceTerms: '', quoteAmount: round2(pick.items.map(lineNet).reduce((a, b) => a + b, 0)),
    orderDate: date, dueDate: due, collectedAt: date, createdAt: date, poNumber: str(i.Reference).slice(0, 60),
    notes: '', attachmentIds: [], designerId: null, designerName: '', technicianId: null, technicianName: '',
    jobNumber: num, fromXero: true, xeroInvoiceId: i.InvoiceID, xeroInvoiceStatus: i.Status, xeroAmountDue: round2(i.AmountDue),
    xeroCreditedBefore: round2(i.AmountCredited) || 0,
  };
}

// Turns a Xero error body into one readable line.
function xeroErrorText(json, status) {
  if (!json) return 'HTTP ' + status;
  const errs = [];
  (json.Elements || []).forEach((el) => (el.ValidationErrors || []).forEach((v) => errs.push(v.Message)));
  if (errs.length) return errs.filter((v, i, a) => a.indexOf(v) === i).join('; ');
  return json.Detail || json.Message || json.Title || json.error || ('HTTP ' + status);
}

module.exports = {
  round2, hashOf, docHash, vatSplit, docTotal, unitFor, xeroDate, addDays, hasInvoiceDoc, hasQuoteDoc, lineNet,
  contactPayload, customerFromContact, invoicePayload, quotePayload, quoteStatus, creditNotePayload,
  paymentAccountFor, paymentPayload, receiptPlan, overpaymentPayload, relevantChange, xeroErrorText, repsOf, invoiceFromXero,
};
