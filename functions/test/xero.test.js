'use strict';
const test = require('node:test');
const assert = require('node:assert');
const X = require('../lib/xero');

const cfg = { businessVatNumber: '4123', invoiceDueDays: 7, quoteValidityDays: 14, vatRate: 15 };
const ctx = { contactId: 'C1', accountCode: '200', taxVat: 'OUTPUT', taxNoVat: 'NONE', currency: 'ZAR', tracking: { name: 'Sales Rep', options: ['Shanya & Victor', 'Jessica'] } };

test('invoice payload: one invoice, all lines, discount, tracking, approved', () => {
  const o = { invoiceNumber: 'DSX-INV0148', invoiceGeneratedAt: '2026-11-05T10:00:00Z', invoiceVatEnabled: true, poNumber: '', title: 'Boskoppie', designerName: 'Shanya Smith', technicianName: 'Victor M',
    invoiceLineItems: [{ description: 'Chromadek', qty: 1, unitPrice: 386, discount: 5 }, { description: 'Chromadek', qty: 2, unitPrice: 321, discount: 5, note: 'double' }] };
  const p = X.invoicePayload(o, cfg, ctx);
  assert.strictEqual(p.Type, 'ACCREC'); assert.strictEqual(p.Status, 'AUTHORISED'); assert.strictEqual(p.LineItems.length, 2);
  assert.strictEqual(p.Date, '2026-11-05'); assert.strictEqual(p.DueDate, '2026-11-12'); assert.strictEqual(p.LineAmountTypes, 'Exclusive');
  assert.strictEqual(p.LineItems[0].DiscountRate, 5); assert.strictEqual(p.LineItems[0].TaxType, 'OUTPUT');
  assert.deepStrictEqual(p.LineItems[0].Tracking, [{ Name: 'Sales Rep', Option: 'Shanya & Victor' }]);
  assert.strictEqual(p.LineItems[1].Description, 'Chromadek\ndouble');
  assert.strictEqual(p.Contact.ContactID, 'C1'); assert.strictEqual(p.Reference, 'Boskoppie');
});
test('no VAT number → NoTax; unknown tracking option left out', () => {
  const p = X.invoicePayload({ invoiceNumber: 'I1', invoiceGeneratedAt: '2026-11-01', invoiceVatEnabled: true, designerName: 'Alfred', invoiceLineItems: [{ description: 'x', qty: 1, unitPrice: 10 }] }, {}, ctx);
  assert.strictEqual(p.LineAmountTypes, 'NoTax'); assert.strictEqual(p.LineItems[0].TaxType, 'NONE'); assert.strictEqual(p.LineItems[0].Tracking, undefined);
});
test('quote status and credit note', () => {
  assert.strictEqual(X.quoteStatus({ quoteOnly: true }), 'SENT');
  assert.strictEqual(X.quoteStatus({ quoteOnly: false }), 'ACCEPTED');
  assert.strictEqual(X.quoteStatus({ status: 'lost' }), 'DECLINED');
  const c = X.creditNotePayload({ number: 'DSX-CN0001', invoiceNumber: 'DSX-INV0001', reason: 'Damaged', date: '2026-11-20', vatEnabled: true, items: [{ description: 'Refund', qty: 1, unitPrice: 100 }] }, cfg, ctx);
  assert.strictEqual(c.Type, 'ACCRECCREDIT'); assert.strictEqual(c.CreditNoteNumber, 'DSX-CN0001'); assert.strictEqual(c.Status, 'AUTHORISED');
  assert.strictEqual(X.creditNotePayload({ number: 'x', voided: true, items: [] }, cfg, ctx).Status, 'VOIDED');
});
test('contact payload and back', () => {
  const c = { name: 'Kroon Motors', type: 'business', email: 'a@k.co.za', phone: '0731112222', vatNumber: '4999', postalAddress: { line1: '1 Main', city: 'Kroonstad', postalCode: '9499' }, deliverySame: true,
    contacts: [{ firstName: 'Jan', lastName: 'K', email: 'jan@k.co.za' }] };
  const p = X.contactPayload(c);
  assert.strictEqual(p.Name, 'Kroon Motors'); assert.strictEqual(p.Phones[0].PhoneType, 'MOBILE'); assert.strictEqual(p.Addresses.length, 2); assert.strictEqual(p.TaxNumber, '4999');
  assert.strictEqual(p.ContactPersons[0].IncludeInEmails, true);
  const back = X.customerFromContact(Object.assign({ ContactID: 'C', Phones: p.Phones }, p));
  assert.strictEqual(back.email, 'a@k.co.za'); assert.strictEqual(back.postalAddress.city, 'Kroonstad'); assert.strictEqual(back.phone, '0731112222');
});
test('receipt plan', () => {
  const linked = '2026-11-21T08:00:00Z';
  assert.strictEqual(X.receiptPlan({ date: '2026-11-10', method: 'cash' }, { xeroInvoiceId: 'I' }, linked).status, 'skipped');
  assert.strictEqual(X.receiptPlan({ date: '2026-11-10', method: 'cash' }, { xeroInvoiceId: 'I', xeroInv: { created: true } }, linked).action, 'push');
  assert.strictEqual(X.receiptPlan({ date: '2026-11-10', method: 'cash', xeroSendLate: true }, { xeroInvoiceId: 'I' }, linked).action, 'push');
  assert.strictEqual(X.receiptPlan({ date: '2026-11-22', method: 'eft' }, { }, linked).action, 'overpay'); // deposit, no invoice yet
  assert.strictEqual(X.receiptPlan({ date: '2026-11-22', method: 'eft', xeroOverpaymentId: 'OV' }, { }, linked).status, 'overpayment');
  assert.strictEqual(X.receiptPlan({ date: '2026-11-22', method: 'eft', xeroOverpaymentId: 'OV' }, { xeroInvoiceId: 'I' }, linked).action, 'allocate');
  assert.strictEqual(X.receiptPlan({ date: '2026-11-22', method: 'eft', xeroOverpaymentId: 'OV', xeroAlloc: { invoiceId: 'I' } }, { xeroInvoiceId: 'I' }, linked).status, 'synced');
  assert.strictEqual(X.receiptPlan({ date: '2026-11-22', kind: 'onaccount', method: 'eft' }, null, linked).action, 'overpay');
  assert.strictEqual(X.receiptPlan({ date: '2026-11-10', kind: 'onaccount', method: 'eft' }, null, linked).status, 'onaccount');
  assert.strictEqual(X.receiptPlan({ date: '2026-11-10', kind: 'onaccount', method: 'eft', xeroSendLate: true }, null, linked).action, 'overpay');
  const src = { kind: 'onaccount', date: '2026-11-22', xeroOverpaymentId: 'OV' };
  assert.deepStrictEqual(X.receiptPlan({ date: '2026-11-23', method: 'alloc', amount: 10 }, { xeroInvoiceId: 'I' }, linked, src), { action: 'allocate', from: 'OV' });
  assert.strictEqual(X.receiptPlan({ date: '2026-11-23', method: 'alloc' }, { xeroInvoiceId: 'I' }, linked, { kind: 'onaccount', date: '2026-11-22', xero: { status: 'pending' } }).action, 'wait');
  assert.strictEqual(X.receiptPlan({ date: '2026-11-23', method: 'alloc' }, { xeroInvoiceId: 'I' }, linked, { kind: 'onaccount', date: '2026-11-22', xero: { status: 'onaccount' } }).action, 'push');
  assert.strictEqual(X.receiptPlan({ voided: true, xeroOverpaymentId: 'OV' }, {}, linked).action, 'deleteOver');
  assert.strictEqual(X.receiptPlan({ date: '2026-11-22', method: 'eft' }, { xeroInvoiceId: 'I' }, linked).action, 'push');
  assert.strictEqual(X.receiptPlan({ voided: true, xeroPaymentId: 'P' }, {}, linked).action, 'delete');
  assert.strictEqual(X.paymentAccountFor({ method: 'alloc' }, { xeroPayEft: 'B' }, { method: 'eft' }).id, 'B');
  assert.strictEqual(X.paymentAccountFor({ method: 'card' }, { xeroPayCard: 'S' }).id, 'S');
});
test('only real changes trigger a push; Xero dates', () => {
  assert.strictEqual(X.relevantChange({ a: 1, xeroInv: { s: 1 } }, { a: 1, xeroInv: { s: 2 }, xeroInvoiceId: 'x' }), false);
  assert.strictEqual(X.relevantChange({ a: 1 }, { a: 2 }), true);
  assert.strictEqual(X.xeroDate('/Date(1763164800000+0000)/'), '2025-11-15');
  assert.strictEqual(X.xeroErrorText({ Elements: [{ ValidationErrors: [{ Message: 'Invoice # must be unique.' }] }] }, 400), 'Invoice # must be unique.');
});

test('VAT per line adds up to the app total (no cent differences)', () => {
  const r2 = (n) => Math.round(n * 100) / 100;
  const sum = (a) => r2(a.reduce((x, y) => x + y, 0));
  // INV0302: app R260.00, Xero line rounding would give R260.01
  const a = [{ qty: 2, unitPrice: 86.96 }, { qty: 1, unitPrice: 52.17 }];
  assert.strictEqual(X.docTotal(a, true, 15), 260.00);
  assert.strictEqual(sum(X.vatSplit(a, 15)), 33.91);
  // INV0296: app R1 520.02
  const b = [{ qty: 2, unitPrice: 165.22 }, { qty: 5, unitPrice: 165.22 }, { qty: 1, unitPrice: 165.22 }, { qty: 25, unitPrice: 0 }];
  assert.strictEqual(X.docTotal(b, true, 15), 1520.02);
  const tb = X.vatSplit(b, 15); assert.strictEqual(sum(tb), 198.26); assert.strictEqual(tb[3], 0);
  // payload carries TaxAmount; the fingerprint ignores it
  const cfg = { businessVatNumber: '4', invoiceDueDays: 7 };
  const p = X.invoicePayload({ invoiceNumber: 'I1', invoiceGeneratedAt: '2026-11-25', invoiceVatEnabled: true, invoiceLineItems: a }, cfg, { contactId: 'C', vatRate: 15, taxVat: 'OUTPUT', taxNoVat: 'NONE' });
  assert.deepStrictEqual(p.LineItems.map((l) => l.TaxAmount), X.vatSplit(a, 15));
  const noTax = JSON.parse(JSON.stringify(p)); noTax.LineItems.forEach((l) => { delete l.TaxAmount; });
  assert.strictEqual(X.docHash(p), X.hashOf(noTax));
  // no VAT → no TaxAmount
  const p2 = X.invoicePayload({ invoiceNumber: 'I2', invoiceGeneratedAt: '2026-11-25', invoiceVatEnabled: false, invoiceLineItems: a }, cfg, { contactId: 'C', vatRate: 15 });
  assert.ok(p2.LineItems.every((l) => l.TaxAmount === undefined));
});

test('unit prices reach Xero so its line totals equal the app', () => {
  const r2 = (n) => Math.round(n * 100) / 100;
  // INV0331: 90 × R1.50 incl. VAT → app 117.39; Xero with 2 decimals made it 117.00
  const a = { qty: 90, unitPrice: 1.5 / 1.15 };
  assert.strictEqual(X.lineNet(a), 117.39);
  const u = X.unitFor(a); assert.strictEqual(r2(90 * u), 117.39);
  // 1000 stickers at R1.20 incl.: no 4-decimal price fits → the line total is sent instead
  const b = { qty: 1000, unitPrice: 1.2 / 1.15, description: 'Stickers' };
  assert.strictEqual(X.unitFor(b), null);
  const cfg = { businessVatNumber: '4', invoiceDueDays: 7 };
  const p = X.invoicePayload({ invoiceNumber: 'I9', invoiceGeneratedAt: '2026-12-08', invoiceVatEnabled: true, invoiceLineItems: [a, b, { qty: 4, unitPrice: 200 / 1.15, discount: 20 }] }, cfg, { contactId: 'C', vatRate: 15, taxVat: 'OUTPUT', taxNoVat: 'NONE' });
  assert.strictEqual(p.LineItems[1].LineAmount, X.lineNet(b)); assert.ok(!('UnitAmount' in p.LineItems[1]));
  assert.strictEqual(p.LineItems[2].DiscountRate, 20);
  // what Xero would total: each line, plus our TaxAmounts
  const net = p.LineItems.reduce((s, l) => s + ('LineAmount' in l ? l.LineAmount : r2(l.Quantity * l.UnitAmount * (1 - (l.DiscountRate || 0) / 100))), 0);
  const tax = p.LineItems.reduce((s, l) => s + l.TaxAmount, 0);
  assert.strictEqual(r2(r2(net) + r2(tax)), X.docTotal(p.LineItems.map((l, i) => [a, b, { qty: 4, unitPrice: 200 / 1.15, discount: 20 }][i]), true, 15));
});

test('the fingerprint is the same as before unit-price nudging, so old invoices are not re-sent', () => {
  const crypto = require('crypto');
  const cfg = { businessVatNumber: '4', invoiceDueDays: 7 };
  const li = [{ description: 'Stickers', qty: 1000, unitPrice: 1.2 / 1.15 }, { description: 'Mug', qty: 3, unitPrice: 52.17, discount: 10 }];
  const p = X.invoicePayload({ invoiceNumber: 'I1', invoiceGeneratedAt: '2026-12-08', invoiceVatEnabled: true, invoiceLineItems: li }, cfg, { contactId: 'C', vatRate: 15, taxVat: 'OUTPUT', taxNoVat: 'NONE' });
  // the fingerprint the previous version computed for the same invoice
  const old = JSON.parse(JSON.stringify(p));
  old.LineItems = li.map((x) => { const o = { Description: x.description, Quantity: x.qty, UnitAmount: Math.round(x.unitPrice * 10000) / 10000, AccountCode: '200', TaxType: 'OUTPUT' }; if (x.discount) o.DiscountRate = x.discount; return o; });
  const h = (o) => crypto.createHash('sha1').update(JSON.stringify(o)).digest('hex').slice(0, 20);
  assert.strictEqual(X.docHash(p), h(old));
  assert.ok(!JSON.stringify(p).includes('_fp'));
});
