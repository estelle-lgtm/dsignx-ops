'use strict';
/*
 * Payment reminders: works out which unpaid invoices are overdue and who should follow them up.
 * Pure functions (no Firebase) so they can be unit-tested; index.js reads and writes Firestore.
 */

function round2(n) { return Math.round((Number(n) || 0) * 100) / 100; }
function lineNet(li) {
  const d = Math.min(100, Math.max(0, Number(li && li.discount) || 0));
  return round2((Number(li.qty) || 0) * (Number(li.unitPrice) || 0) * (1 - d / 100));
}
function hasInvoiceDoc(o) { return !!(o.invoiceNumber && o.invoiceGeneratedAt && (o.invoiceLineItems || []).length); }
function invoiceTotal(o, cfg) {
  const sub = (o.invoiceLineItems || []).reduce((s, li) => s + lineNet(li), 0);
  const vatOn = !!o.invoiceVatEnabled && !!String(cfg.businessVatNumber || '').trim();
  return round2(sub + (vatOn ? sub * (Number(cfg.vatRate) || 0) / 100 : 0));
}
function addDays(iso, days) {
  const d = new Date(String(iso).slice(0, 10) + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + (Number(days) || 0));
  return d.toISOString().slice(0, 10);
}
function daysBetween(a, b) { return Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(String(a).slice(0, 10) + 'T00:00:00Z')) / 86400000); }
function dueDateOf(o, cfg) {
  const days = o.invoiceDueDays != null ? Number(o.invoiceDueDays) : (cfg.invoiceDueDays != null ? Number(cfg.invoiceDueDays) : 7);
  return addDays(o.invoiceGeneratedAt, days);
}
function money(v) { return 'R ' + round2(v).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }
function fullDate(iso) {
  const M = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const p = String(iso).slice(0, 10).split('-');
  return Number(p[2]) + ' ' + M[Number(p[1]) - 1] + ' ' + p[0];
}

/**
 * Which overdue invoices need a reminder today.
 * @returns [{order, toId, toName, total, paid, credited, balance, due, daysOverdue, prev}]
 */
function planReminders({ orders, receipts, credits, team, cfg, sent, today, everyDays }) {
  const every = Math.max(1, Number(everyDays) || 7);
  const paidBy = {}, creditBy = {};
  (receipts || []).forEach((r) => { if (!r.voided && r.orderId) paidBy[r.orderId] = (paidBy[r.orderId] || 0) + (Number(r.amount) || 0); });
  (credits || []).forEach((c) => { if (!c.voided && c.orderId) creditBy[c.orderId] = (creditBy[c.orderId] || 0) + (Number(c.total) || 0); });
  const active = {};
  (team || []).forEach((m) => { if (m.active !== false) active[m.id] = m; });
  const out = [];
  (orders || []).forEach((o) => {
    if (o.quoteOnly || !hasInvoiceDoc(o)) return;
    const total = invoiceTotal(o, cfg), paid = round2(paidBy[o.id] || 0), credited = round2(creditBy[o.id] || 0);
    const balance = round2(total - paid - credited);
    if (!(balance > 0.004)) return;
    const due = dueDateOf(o, cfg);
    const daysOverdue = daysBetween(due, today);
    if (daysOverdue < 1) return;
    const prev = (sent || {})[o.id] || null;
    if (prev && prev.lastSentAt && daysBetween(prev.lastSentAt, today) < every) return;
    const des = o.designerId && active[o.designerId];
    out.push({ order: o, toId: des ? des.id : 'owner', toName: des ? des.name : 'Owner', total, paid, credited, balance, due, daysOverdue, prev });
  });
  return out;
}

function reminderText(p) {
  const o = p.order;
  const inv = o.invoiceNumber, cust = o.customerName || 'the customer';
  const job = [o.jobNumber, o.title].filter(Boolean).join(' — ');
  return {
    subject: `Payment overdue: ${inv} — ${cust}`,
    body: `Invoice ${inv} for ${cust}${job ? ` (job ${job})` : ''} is ${p.daysOverdue} day${p.daysOverdue === 1 ? '' : 's'} overdue.\n` +
      `Outstanding: ${money(p.balance)} of ${money(p.total)}. Due date was ${fullDate(p.due)}.\n` +
      `Please follow up with the customer, note what they said here, and press Finish once it is sorted.`,
    again: `Still unpaid: ${money(p.balance)} outstanding, ${p.daysOverdue} days overdue. Please follow up again.`,
  };
}

const EMAIL_OK = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;
function esc(v) { return String(v == null ? '' : v).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch])); }
function waPhone(p) {
  let d = String(p || '').replace(/\D/g, '');
  if (/^0\d{9}$/.test(d)) d = '27' + d.slice(1);
  if (/^270\d{9}$/.test(d)) d = '27' + d.slice(3);
  return d.length >= 10 ? d : '';
}

/**
 * Payment reminders to customers — WhatsApp, or email when there is no cellphone number.
 * Unpaid invoices at least startDays after the invoice date, not reminded in the last everyDays days.
 * Nothing is sent when the invoice's balance OR the customer's account balance is minAmount or less.
 * A customer with one invoice due gets the payment-reminder template; with several, one statement message.
 * @returns {send:[{key, customer, name, phone, kind, items:[{order, balance, total, due, daysOverdue}], accountBalance}], skipped:[{name, invoice, reason}]}
 */
function planWaReminders({ orders, receipts, credits, customers, cfg, sent, today, everyDays, minAmount, startDays }) {
  const every = Math.max(1, Number(everyDays) || 7), min = Math.max(0, Number(minAmount) || 0), start = Math.max(0, Number(startDays) || 0);
  const paidBy = {}, creditBy = {}, allocBy = {};
  (receipts || []).forEach((r) => {
    if (r.voided) return;
    if (r.orderId) paidBy[r.orderId] = (paidBy[r.orderId] || 0) + (Number(r.amount) || 0);
    if (r.method === 'alloc' && r.sourceReceiptId) allocBy[r.sourceReceiptId] = (allocBy[r.sourceReceiptId] || 0) + (Number(r.amount) || 0);
  });
  (credits || []).forEach((c) => { if (!c.voided && c.orderId) creditBy[c.orderId] = (creditBy[c.orderId] || 0) + (Number(c.total) || 0); });
  const custById = {}; (customers || []).forEach((c) => { custById[c.id] = c; });
  const keyOf = (x) => x.customerId || ('n:' + String(x.customerName || '').trim().toLowerCase());
  const acct = {}, groups = {}, skipped = [];
  (orders || []).forEach((o) => {
    if (o.quoteOnly || !hasInvoiceDoc(o)) return;
    if (o.fromXero && (o.xeroInvoiceStatus === 'VOIDED' || o.xeroInvoiceStatus === 'DELETED')) return;
    const total = invoiceTotal(o, cfg);
    const credited = round2((creditBy[o.id] || 0) + (o.fromXero ? Number(o.xeroCreditedBefore) || 0 : 0));
    const balance = round2(total - round2(paidBy[o.id] || 0) - credited);
    if (!(balance > 0.004)) return;
    const k = keyOf(o);
    acct[k] = round2((acct[k] || 0) + balance);
    const due = dueDateOf(o, cfg), daysOverdue = daysBetween(due, today);
    if (daysBetween(o.invoiceGeneratedAt, today) < Math.max(1, start)) return;
    const prev = (sent || {})[o.id];
    if (prev && prev.lastSentAt && daysBetween(prev.lastSentAt, today) < every) return;
    (groups[k] = groups[k] || []).push({ order: o, balance, total, due, daysOverdue });
  });
  // money paid on account and not yet allocated reduces what the customer owes
  (receipts || []).forEach((r) => {
    if (r.voided || r.kind !== 'onaccount') return;
    const left = round2((Number(r.amount) || 0) - (allocBy[r.id] || 0));
    if (left > 0.004) { const k = keyOf(r); acct[k] = round2((acct[k] || 0) - left); }
  });
  const send = [];
  Object.keys(groups).forEach((k) => {
    const first = groups[k][0].order, c = custById[first.customerId] || {};
    const name = c.name || first.customerName || '';
    const accountBalance = round2(acct[k] || 0);
    const skip = (items, reason) => items.forEach((it) => skipped.push({ name, invoice: it.order.invoiceNumber || '', amount: it.balance, reason }));
    if (c.noWaReminders) return skip(groups[k], 'Customer set to receive no WhatsApp reminders');
    if (accountBalance <= min + 0.004) return skip(groups[k], 'Account balance ' + money(Math.max(0, accountBalance)) + ' is ' + money(min) + ' or less');
    const items = [];
    groups[k].forEach((it) => { if (it.balance <= min + 0.004) skip([it], 'Invoice balance ' + money(it.balance) + ' is ' + money(min) + ' or less'); else items.push(it); });
    if (!items.length) return;
    const phone = waPhone(first.phone) || waPhone(c.phone);
    const email = EMAIL_OK.test(String(c.email || '').trim()) ? String(c.email).trim() : '';
    if (!phone && !email) return skip(items, 'No cellphone number or email address on file');
    items.sort((a, b) => String(a.due).localeCompare(String(b.due)));
    send.push({ key: k, customer: c.id ? c : null, name, firstName: c.firstName || name || 'there', phone, email, channel: phone ? 'whatsapp' : 'email',
      kind: items.length > 1 ? 'statement' : 'invoice', items, accountBalance });
  });
  return { send, skipped };
}

// The approved WhatsApp templates (Bird) and their values.
function waReminderTemplate(g, today) {
  if (g.kind === 'statement') {
    return { slug: 'dsignx_statement', params: { customer_name: g.firstName, statement_date: fullDate(today), amount: money(g.accountBalance) } };
  }
  const it = g.items[0];
  return { slug: 'dsignx_payment_reminder', params: { customer_name: g.firstName, invoice_number: it.order.invoiceNumber || '', amount: money(it.balance), due_date: fullDate(it.due) } };
}

// Email version for customers without a cellphone number.
function reminderEmail(g, today, cfg) {
  cfg = cfg || {};
  const one = g.kind !== 'statement', it = g.items[0];
  const subject = one ? `Payment reminder: invoice ${it.order.invoiceNumber} — ${money(it.balance)}` : `Your DsignX account — ${money(g.accountBalance)} outstanding`;
  const lines = g.items.map((x) => ({ inv: x.order.invoiceNumber || '', date: fullDate(x.order.invoiceGeneratedAt), due: fullDate(x.due), total: money(x.total), owing: money(x.balance), late: x.daysOverdue > 0 }));
  const bank = [['Bank', cfg.bankName], ['Account holder', cfg.bankAccountHolder], ['Account number', cfg.bankAccountNumber], ['Branch code', cfg.bankBranchCode]].filter((b) => String(b[1] || '').trim());
  const intro = one
    ? `This is a friendly reminder that invoice ${it.order.invoiceNumber} for ${money(it.balance)} ${it.daysOverdue > 0 ? 'was due on' : 'is due on'} ${fullDate(it.due)}.`
    : `This is a friendly reminder that the following invoices are still open on your DsignX account. The total outstanding is ${money(g.accountBalance)}.`;
  const text = `Hi ${g.firstName},\n\n${intro}\n\n` +
    lines.map((l) => `${l.inv}  (${l.date}, due ${l.due})  owing ${l.owing}`).join('\n') +
    `\n\nPlease use the invoice number as your payment reference.` + (bank.length ? '\n\n' + bank.map((b) => `${b[0]}: ${b[1]}`).join('\n') : '') +
    `\n\nIf you have already paid, thank you — please ignore this message.\n\nKind regards,\nDsignX`;
  const td = 'padding:6px 10px;border-bottom:1px solid #e3e3dc;';
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#2b2b2b;max-width:600px;">` +
    `<p>Hi ${esc(g.firstName)},</p><p>${esc(intro)}</p>` +
    `<table style="border-collapse:collapse;width:100%;font-size:13px;"><tr style="background:#4e0928;color:#fff;"><th style="${td}text-align:left;">Invoice</th><th style="${td}text-align:left;">Date</th><th style="${td}text-align:left;">Due</th><th style="${td}text-align:right;">Total</th><th style="${td}text-align:right;">Owing</th></tr>` +
    lines.map((l) => `<tr><td style="${td}">${esc(l.inv)}</td><td style="${td}">${esc(l.date)}</td><td style="${td}${l.late ? 'color:#a12222;' : ''}">${esc(l.due)}</td><td style="${td}text-align:right;">${esc(l.total)}</td><td style="${td}text-align:right;"><strong>${esc(l.owing)}</strong></td></tr>`).join('') +
    `</table><p>Please use the invoice number as your payment reference.</p>` +
    (bank.length ? `<p style="background:#f4f5f2;padding:10px 12px;">${bank.map((b) => `${esc(b[0])}: <strong>${esc(b[1])}</strong>`).join('<br>')}</p>` : '') +
    `<p>If you have already paid, thank you — please ignore this message.</p><p>Kind regards,<br>DsignX</p></div>`;
  return { subject, text, html };
}

module.exports = { planReminders, reminderText, invoiceTotal, dueDateOf, money, round2, planWaReminders, waReminderTemplate, reminderEmail, waPhone };
