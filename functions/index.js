'use strict';
/*
 * DsignX Ops — Cloud Functions (Node.js 22).
 *
 *   redeemInvite  A new team member enters their invite code; if it matches a team
 *                 record, they get access (links/{uid}).
 *   connector     Calls Bird (WhatsApp) and Cloudinary (file links) for the app, using
 *                 API keys that stay on the server. Owner and designers only.
 *
 * Secrets (set once with the Firebase CLI, see SETUP_GUIDE.md):
 *   BIRD_API_KEY     Bird workspace API key with WhatsApp read + write.
 *   CLOUDINARY_URL   cloudinary://API_KEY:API_SECRET@CLOUD_NAME
 * Parameters:
 *   WA_FROM          The WhatsApp business number messages are sent from (E.164).
 *   EMAIL_FROM       The address customer statements are emailed from (domain verified in Bird).
 */
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { setGlobalOptions } = require('firebase-functions/v2');
const { defineSecret, defineString } = require('firebase-functions/params');
const logger = require('firebase-functions/logger');
const admin = require('firebase-admin');
const core = require('./lib/core');

admin.initializeApp();
const db = admin.firestore();

// Keep in sync with functionsRegion in js/firebase-config.js.
setGlobalOptions({ region: 'europe-west1', maxInstances: 5 });

const BIRD_API_KEY = defineSecret('BIRD_API_KEY');
const CLOUDINARY_URL = defineSecret('CLOUDINARY_URL');
const WA_FROM = defineString('WA_FROM', { default: '+27604934689' });
// Customer statements are emailed from this address. Its domain must be verified in Bird (Email → Domains).
const EMAIL_FROM = defineString('EMAIL_FROM', { default: 'accounts@dsignx.co.za' });

const MAX_TRIES = 5;           // wrong invite codes allowed …
const TRY_WINDOW_MS = 10 * 60 * 1000; // … per 10 minutes, per account

/* ---------------- who is calling ---------------- */

async function roleOf(uid) {
  const link = await db.doc(`links/${uid}`).get();
  if (!link.exists) return null;
  const l = link.data();
  if (l.role === 'owner') return 'owner';
  if (!l.memberId) return null;
  const m = await db.doc(`team/${l.memberId}`).get();
  if (!m.exists || m.get('active') === false) return null;
  return m.get('role') || null;
}

/* ---------------- redeemInvite ---------------- */

exports.redeemInvite = onCall(async (req) => {
  if (!req.auth) throw new HttpsError('unauthenticated', 'Sign in first.');
  const uid = req.auth.uid;
  const code = core.normalizeCode(req.data && req.data.code);
  if (code.length !== 9) throw new HttpsError('invalid-argument', 'Invite codes have 8 letters and numbers, like ABCD-2345.');

  // Simple per-account rate limit.
  const triesRef = db.doc(`redeemAttempts/${uid}`);
  const now = Date.now();
  const tries = await db.runTransaction(async (tx) => {
    const s = await tx.get(triesRef);
    let t = s.exists ? s.data() : { count: 0, since: now };
    if (now - (t.since || 0) > TRY_WINDOW_MS) t = { count: 0, since: now };
    t.count += 1;
    tx.set(triesRef, t);
    return t;
  });
  if (tries.count > MAX_TRIES) throw new HttpsError('resource-exhausted', 'Too many tries. Wait 10 minutes and try again.');

  const team = await db.collection('team').get();
  const today = core.todayInJoburg(now);
  for (const doc of team.docs) {
    const m = doc.data();
    if (!m.inviteHash || m.active === false) continue;
    if (!core.codeMatches(code, m)) continue;
    if (m.inviteExpires && m.inviteExpires < today) {
      throw new HttpsError('failed-precondition', 'That code has expired. Ask the owner to send you a new one.');
    }
    // One use only: link this account and clear the code in a single transaction.
    const linkRef = db.doc(`links/${uid}`);
    await db.runTransaction(async (tx) => {
      const [teamSnap, linkSnap] = await Promise.all([tx.get(doc.ref), tx.get(linkRef)]);
      if (linkSnap.exists) throw new HttpsError('already-exists', 'This account already has access. Sign out and sign in again.');
      if (!teamSnap.exists || teamSnap.get('inviteHash') !== m.inviteHash) {
        throw new HttpsError('not-found', 'That code has already been used. Ask the owner for a new one.');
      }
      tx.set(linkRef, { memberId: doc.id, email: req.auth.token.email || null, linkedAt: new Date(now).toISOString() });
      tx.update(doc.ref, { inviteHash: null, inviteSalt: null, inviteUsedAt: new Date(now).toISOString() });
    });
    await triesRef.delete();
    logger.info('Invite redeemed', { memberId: doc.id, uid });
    return { ok: true, memberId: doc.id, role: m.role };
  }
  throw new HttpsError('not-found', 'That code isn’t valid. Check it, or ask the owner for a new one.');
});

/* ---------------- connector (Bird + Cloudinary) ---------------- */

function toHttpsError(err, server) {
  const details = { server };
  if (err.kind === 'bad_input') return new HttpsError('invalid-argument', err.message, Object.assign(details, { code: 'tool_error' }));
  if (err.kind === 'unavailable') return new HttpsError('unavailable', err.message, Object.assign(details, { code: 'server_unavailable' }));
  if (err.kind === 'auth') return new HttpsError('failed-precondition', `${server} rejected the API key: ${err.message}`, Object.assign(details, { code: 'tool_error' }));
  return new HttpsError('aborted', err.message, Object.assign(details, { code: 'tool_error' }));
}

exports.connector = onCall(
  { secrets: [BIRD_API_KEY, CLOUDINARY_URL], memory: '512MiB', timeoutSeconds: 60 },
  async (req) => {
    if (!req.auth) throw new HttpsError('unauthenticated', 'Sign in first.');
    const role = await roleOf(req.auth.uid);
    const { server, tool, input } = req.data || {};
    // Technicians may only upload photos/PDFs (attachments on internal messages); everything else is staff-only.
    const techUpload = role === 'technician' && server === 'Cloudinary' && tool === 'upload-asset';
    if (role !== 'owner' && role !== 'designer' && !techUpload) {
      throw new HttpsError('permission-denied', 'Only the owner and designers can use WhatsApp and file sending.');
    }
    const birdKey = core.cleanBirdKey(BIRD_API_KEY.value());
    const cloud = core.parseCloudinaryUrl(CLOUDINARY_URL.value());
    if (!cloud && CLOUDINARY_URL.value()) logger.warn('CLOUDINARY_URL is set but not in the form cloudinary://KEY:SECRET@CLOUD_NAME');
    if (!birdKey && BIRD_API_KEY.value()) logger.warn('BIRD_API_KEY is set but does not look like a Bird key (bk_...)');

    if (server === '_status') {
      const out = { bird: !!birdKey, cloudinary: !!cloud };
      // Owner-only key diagnostics: never the key itself — only its public prefix (as Bird shows it), its length
      // and whether Bird accepts it for WhatsApp and for email.
      if (role === 'owner' && input && input.diagnose) {
        const raw = String(BIRD_API_KEY.value() || '');
        out.birdKey = { prefix: birdKey ? birdKey.slice(0, 11) : '', length: birdKey.length, storedLength: raw.length, trimmed: raw.length !== birdKey.length };
        if (birdKey) {
          const host = core.birdHost(birdKey);
          const probe = async (path) => {
            try {
              const r = await fetch(host + path, { headers: { Authorization: `Bearer ${birdKey}`, Accept: 'application/json' } });
              let code = '';
              if (!r.ok) { try { const j = await r.json(); code = (j && j.error && (j.error.code + ': ' + (j.error.message || ''))) || ''; } catch (e) { /* ignore */ } }
              return { status: r.status, ok: r.ok, error: code.slice(0, 200) };
            } catch (e) { return { status: 0, ok: false, error: 'Could not reach Bird' }; }
          };
          out.birdKey.whatsapp = await probe('/v1/whatsapp/messages?limit=1');
          out.birdKey.email = await probe('/v1/email/messages?limit=1');
        }
      }
      return out;
    }

    if (server === 'Bird') {
      if (!core.BIRD_TOOLS.includes(tool)) throw new HttpsError('invalid-argument', `Unknown tool ${tool}`, { code: 'tool_error', server });
      if (!birdKey) throw new HttpsError('failed-precondition', 'BIRD_API_KEY is not set on the server.', { code: 'server_not_connected', server });
      try {
        const r = core.birdRequest(tool, input, { apiKey: birdKey, from: WA_FROM.value(), emailFrom: EMAIL_FROM.value(), emailName: 'DsignX' });
        if (r.media) return await core.fetchMedia(fetch, r);
        return await core.send(fetch, r);
      } catch (e) {
        logger.warn('Bird call failed', { tool, message: e.message });
        throw toHttpsError(e, server);
      }
    }

    if (server === 'Cloudinary') {
      if (!core.CLOUDINARY_TOOLS.includes(tool)) throw new HttpsError('invalid-argument', `Unknown tool ${tool}`, { code: 'tool_error', server });
      if (!cloud) throw new HttpsError('failed-precondition', 'CLOUDINARY_URL is not set on the server.', { code: 'server_not_connected', server });
      if (tool === 'delete-asset' && role !== 'owner') throw new HttpsError('permission-denied', 'Only the owner can delete files.', { code: 'blocked_by_policy', server });
      try {
        const r = core.cloudinaryRequest(tool, input, cloud);
        return await core.send(fetch, r);
      } catch (e) {
        logger.warn('Cloudinary call failed', { tool, message: e.message });
        throw toHttpsError(e, server);
      }
    }

    throw new HttpsError('invalid-argument', `Unknown service ${server}`, { code: 'tool_error', server });
  }
);

/* ---------------- payment reminders ---------------- */
// Every weekday at 07:30 (South African time) each overdue, unpaid invoice gets a reminder in the
// internal Messages tab for the job's designer (or the owner when there is no designer). While the
// invoice stays unpaid, it is repeated every N days (Settings → Payment reminders; default 7).
// An open reminder gets a new line; once the designer has finished it, the next one starts afresh.
const { onSchedule } = require('firebase-functions/v2/scheduler');
const rem = require('./lib/reminders');

async function runPaymentReminders(trigger) {
  const cfgSnap = await db.doc('config/business').get();
  const cfg = cfgSnap.exists ? cfgSnap.data() : {};
  if (trigger === 'schedule' && cfg.paymentReminders === false) return { sent: 0, updated: 0, skipped: 'off' };
  const all = async (name) => (await db.collection(name).get()).docs.map((d) => Object.assign({ id: d.id }, d.data()));
  const [orders, receipts, credits, team, sentList] = await Promise.all([all('orders'), all('receipts'), all('creditNotes'), all('team'), all('reminders')]);
  const sent = {}; sentList.forEach((r) => { sent[r.id] = r; });
  const today = core.todayInJoburg();
  const plan = rem.planReminders({ orders, receipts, credits, team, cfg, sent, today, everyDays: cfg.reminderEveryDays || 7 });
  let created = 0, updated = 0;
  for (const p of plan) {
    const t = rem.reminderText(p), now = new Date().toISOString();
    let msgId = p.prev && p.prev.messageId, msg = null;
    if (msgId) { const s = await db.doc(`messages/${msgId}`).get(); msg = s.exists ? s.data() : null; }
    // An open reminder the owner re-assigned to a designer stays with that designer.
    const toId = (msg && msg.reassignedBy) ? msg.toId : p.toId;
    const attnKey = `attn.${toId}`;
    if (msg && msg.status !== 'finished' && (msg.toId === p.toId || msg.reassignedBy)) {
      await db.doc(`messages/${msgId}`).update({
        log: admin.firestore.FieldValue.arrayUnion({ at: now, byId: 'system', byName: 'DsignX Ops', type: 'system', text: t.again }),
        [attnKey]: true, updatedAt: now,
      });
      updated++;
    } else {
      const ref = await db.collection('messages').add({
        kind: 'reminder', subject: t.subject, body: t.body,
        fromId: 'system', fromName: 'DsignX Ops', toId: p.toId, toName: p.toName,
        createdAt: now, updatedAt: now, dueDate: '', orderId: p.order.id, jobNumber: p.order.jobNumber || '',
        status: 'pending', needsAnswer: false, log: [], attn: { [p.toId]: true }, attachments: [],
      });
      msgId = ref.id; created++;
    }
    await db.doc(`reminders/${p.order.id}`).set({ lastSentAt: today, messageId: msgId, count: ((p.prev && p.prev.count) || 0) + 1, invoiceNumber: p.order.invoiceNumber || '' }, { merge: true });
  }
  logger.info('payment reminders', { trigger, created, updated, today });
  return { sent: created, updated };
}

exports.paymentReminders = onSchedule({ schedule: '30 7 * * 1-5', timeZone: 'Africa/Johannesburg' }, async () => { await runPaymentReminders('schedule'); });

// The owner can run it straight away from Settings (still only one reminder per invoice per interval).
exports.sendPaymentReminders = onCall(async (req) => {
  if (!req.auth) throw new HttpsError('unauthenticated', 'Sign in first.');
  if ((await roleOf(req.auth.uid)) !== 'owner') throw new HttpsError('permission-denied', 'Only the owner can send reminders.');
  return runPaymentReminders('manual');
});

/* ---------------- WhatsApp payment reminders to customers ---------------- */
// Settings → Payment reminders: when switched on, every weekday at 09:00 each customer with an unpaid
// invoice (from 1 day after the invoice date) gets an approved WhatsApp template (one invoice: payment
// reminder; several: statement) — or an email when there is no cellphone number — repeated every 7 days
// (settable) while unpaid. Nothing goes out when the invoice or the account balance is the minimum
// (R 20 by default) or less. The owner can preview the list and send it straight away.
// Payment-reminder emails go out from (and replies come back to) this address.
const REMINDER_EMAIL_FROM = 'info@dsignx.co.za';
async function runWaReminders(trigger, dryRun) {
  const cfg = (await db.doc('config/business').get()).data() || {};
  if (trigger === 'schedule' && !cfg.waReminders) return { off: true };
  const all = async (name) => (await db.collection(name).get()).docs.map((d) => Object.assign({ id: d.id }, d.data()));
  const [orders, receipts, credits, customers, sentList] = await Promise.all([all('orders'), all('receipts'), all('creditNotes'), all('customers'), all('waReminders')]);
  const sent = {}; sentList.forEach((r) => { sent[r.id] = r; });
  const today = core.todayInJoburg();
  const minAmount = cfg.waReminderMin != null ? Number(cfg.waReminderMin) : 20;
  const plan = rem.planWaReminders({ orders, receipts, credits, customers, cfg, sent, today,
    everyDays: cfg.waReminderEveryDays || 7, minAmount, startDays: cfg.waReminderStartDays || 1 });
  const out = { today, minAmount, send: [], skipped: plan.skipped, failed: [] };
  const birdKey = core.cleanBirdKey(BIRD_API_KEY.value());
  for (const g of plan.send) {
    const t = g.channel === 'email' ? Object.assign({ slug: 'email' }, rem.reminderEmail(g, today, cfg)) : rem.waReminderTemplate(g, today);
    const row = { name: g.name, phone: g.phone, email: g.email, channel: g.channel, template: g.kind === 'statement' ? 'dsignx_statement' : 'dsignx_payment_reminder', invoices: g.items.map((it) => it.order.invoiceNumber || ''), amount: g.kind === 'statement' ? g.accountBalance : g.items[0].balance, accountBalance: g.accountBalance };
    if (dryRun) { out.send.push(row); continue; }
    try {
      if (!birdKey) throw new Error('BIRD_API_KEY is not set on the server');
      let res;
      if (g.channel === 'email') {
        const r = core.birdRequest('email_send', { to: g.email, subject: t.subject, html: t.html, text: t.text, reply_to: REMINDER_EMAIL_FROM, idempotency_key: 'remail-' + today + '-' + g.items.map((it) => it.order.id).join('-').slice(0, 200) },
          { apiKey: birdKey, from: WA_FROM.value(), emailFrom: REMINDER_EMAIL_FROM, emailName: 'DsignX' });
        res = await core.send(fetch, r);
      } else {
      const input = { to: '+' + g.phone, idempotency_key: 'rem-' + today + '-' + g.items.map((it) => it.order.id).join('-').slice(0, 200),
        template: { slug: t.slug, language: 'en', components: [{ type: 'body', parameters: Object.keys(t.params).map((k) => ({ type: 'text', name: k, text: String(t.params[k]) })) }] } };
      const r = core.birdRequest('whatsapp_send', input, { apiKey: birdKey, from: WA_FROM.value() });
      res = await core.send(fetch, r);
      }
      for (const it of g.items) {
        const prev = sent[it.order.id] || {};
        await db.doc(`waReminders/${it.order.id}`).set({ lastSentAt: today, count: (prev.count || 0) + 1, invoiceNumber: it.order.invoiceNumber || '', phone: g.phone, email: g.email || '', channel: g.channel, template: t.slug, messageId: (res && res.id) || '' }, { merge: true });
      }
      out.send.push(row);
    } catch (e) {
      row.error = e.message; out.failed.push(row);
      logger.warn('WhatsApp reminder failed', { name: g.name, message: e.message });
    }
  }
  if (!dryRun) await db.collection('waReminderRuns').add({ at: new Date().toISOString(), trigger, sent: out.send.length, failed: out.failed.length, skipped: out.skipped.length,
    list: out.send.concat(out.failed).slice(0, 200) });
  logger.info('WhatsApp reminders', { trigger, dryRun: !!dryRun, sent: out.send.length, failed: out.failed.length, skipped: out.skipped.length });
  return out;
}
exports.waPaymentReminders = onSchedule({ schedule: '0 9 * * 1-5', timeZone: 'Africa/Johannesburg', secrets: [BIRD_API_KEY] }, async () => { await runWaReminders('schedule', false); });
exports.waReminders = onCall({ secrets: [BIRD_API_KEY], timeoutSeconds: 300 }, async (req) => {
  if (!req.auth) throw new HttpsError('unauthenticated', 'Sign in first.');
  if ((await roleOf(req.auth.uid)) !== 'owner') throw new HttpsError('permission-denied', 'Only the owner can send WhatsApp reminders.');
  const action = req.data && req.data.action;
  if (action === 'preview') return runWaReminders('manual', true);
  if (action === 'send') return runWaReminders('manual', false);
  throw new HttpsError('invalid-argument', 'Unknown action');
});

/* ---------------- customer profile tasks ---------------- */
// Every Monday at 07:40 (and on demand by the owner) each customer with a job whose profile is incomplete
// gets a "Customer profile" task in Messages for the person who created the customer (or the owner).
// Repeats every N days (Settings; default 7) while details are still missing.
const prof = require('./lib/profiles');

async function runProfileTasks(trigger) {
  const cfgSnap = await db.doc('config/business').get();
  const cfg = cfgSnap.exists ? cfgSnap.data() : {};
  if (trigger === 'schedule' && cfg.profileTasks === false) return { sent: 0, updated: 0, skipped: 'off' };
  const all = async (name) => (await db.collection(name).get()).docs.map((d) => Object.assign({ id: d.id }, d.data()));
  const [customers, orders, team, sentList] = await Promise.all([all('customers'), all('orders'), all('team'), all('profileTasks')]);
  const sent = {}; sentList.forEach((r) => { sent[r.id] = r; });
  const today = core.todayInJoburg();
  const plan = prof.planProfileTasks({ customers, orders, team, sent, today, everyDays: cfg.profileEveryDays || 7 });
  let created = 0, updated = 0;
  for (const p of plan) {
    const t = prof.profileText(p), now = new Date().toISOString();
    let msgId = p.prev && p.prev.messageId, msg = null;
    if (msgId) { const s = await db.doc(`messages/${msgId}`).get(); msg = s.exists ? s.data() : null; }
    if (msg && msg.status !== 'finished' && (msg.toId === p.toId || msg.reassignedBy)) {
      await db.doc(`messages/${msgId}`).update({
        log: admin.firestore.FieldValue.arrayUnion({ at: now, byId: 'system', byName: 'DsignX Ops', type: 'system', text: t.again }),
        [`attn.${msg.toId}`]: true, updatedAt: now,
      });
      updated++;
    } else {
      const ref = await db.collection('messages').add({
        kind: 'profile', subject: t.subject, body: t.body,
        fromId: 'system', fromName: 'DsignX Ops', toId: p.toId, toName: p.toName,
        createdAt: now, updatedAt: now, dueDate: '', orderId: (p.job && p.job.id) || '', jobNumber: (p.job && p.job.jobNumber) || '',
        customerId: p.customer.id, customerName: p.customer.name || '',
        status: 'pending', needsAnswer: false, log: [], attn: { [p.toId]: true }, attachments: [],
      });
      msgId = ref.id; created++;
    }
    await db.doc(`profileTasks/${p.customer.id}`).set({ lastSentAt: today, messageId: msgId, count: ((p.prev && p.prev.count) || 0) + 1, missing: p.missing }, { merge: true });
  }
  logger.info('profile tasks', { trigger, created, updated, today });
  return { sent: created, updated };
}

exports.profileTasks = onSchedule({ schedule: '40 7 * * 1', timeZone: 'Africa/Johannesburg' }, async () => { await runProfileTasks('schedule'); });

exports.sendProfileTasks = onCall(async (req) => {
  if (!req.auth) throw new HttpsError('unauthenticated', 'Sign in first.');
  if ((await roleOf(req.auth.uid)) !== 'owner') throw new HttpsError('permission-denied', 'Only the owner can send these tasks.');
  return runProfileTasks('manual');
});

/* ---------------- Xero live sync ---------------- */
// The app leads: customers, quotes, invoices, credit notes and receipts are pushed to Xero as they change.
// Every 15 minutes the app also reads back from Xero: payments (e.g. bank reconciliation), contact changes,
// new customers added in Xero, and invoices voided or paid in Xero.
// Setup: create a Web app at developer.xero.com, then
//   firebase functions:secrets:set XERO_CLIENT_SECRET
//   and give XERO_CLIENT_ID when deploy asks (it is not secret).
// Redirect URI to register at Xero: https://europe-west1-<project-id>.cloudfunctions.net/xeroCallback
const { onRequest } = require('firebase-functions/v2/https');
const { onDocumentWritten } = require('firebase-functions/v2/firestore');
const XS = require('./lib/xero');
const { makeSync } = require('./lib/xero-sync');
const crypto = require('crypto');

const XERO_CLIENT_ID = defineString('XERO_CLIENT_ID', { default: '' });
const XERO_CLIENT_SECRET = defineSecret('XERO_CLIENT_SECRET');
const XERO_SCOPES = defineString('XERO_SCOPES', { default: 'openid profile email offline_access accounting.contacts accounting.invoices accounting.payments accounting.banktransactions accounting.settings.read' });
const XERO_REDIRECT = defineString('XERO_REDIRECT_URI', { default: '' });
// Firestore triggers must run in the database's region. Change in functions/.env if deploy says so.
const TRIGGER_REGION = process.env.XERO_TRIGGER_REGION || 'europe-west1';
const xeroOpts = { secrets: [XERO_CLIENT_SECRET], memory: '512MiB', timeoutSeconds: 300 };

const xsync = makeSync({
  db, admin, logger,
  clientId: () => XERO_CLIENT_ID.value(),
  clientSecret: () => XERO_CLIENT_SECRET.value(),
  // Overpayments are Xero bank transactions: make sure that permission is always asked for,
  // even when an older XERO_SCOPES value is saved in functions/.env.
  scopes: () => { const v = XERO_SCOPES.value(); return /accounting\.(banktransactions|transactions)\b/.test(v) ? v : (v + ' accounting.banktransactions').trim(); },
});
function xeroRedirectUri() {
  return XERO_REDIRECT.value() || `https://europe-west1-${process.env.GCLOUD_PROJECT || process.env.GCP_PROJECT}.cloudfunctions.net/xeroCallback`;
}
async function ownerOnly(req) {
  if (!req.auth) throw new HttpsError('unauthenticated', 'Sign in first.');
  if ((await roleOf(req.auth.uid)) !== 'owner') throw new HttpsError('permission-denied', 'Only the owner can manage the Xero connection.');
}
function xeroHttpsError(e) {
  if (e instanceof HttpsError) return e;
  if (e.kind === 'notconnected') return new HttpsError('failed-precondition', e.message);
  if (e.kind === 'rate') return new HttpsError('resource-exhausted', e.message);
  return new HttpsError('aborted', e.message || 'Xero error');
}

exports.xeroConnectUrl = onCall(xeroOpts, async (req) => {
  await ownerOnly(req);
  if (!XERO_CLIENT_ID.value()) throw new HttpsError('failed-precondition', 'XERO_CLIENT_ID is not set on the server yet (see the setup steps).');
  const state = crypto.randomBytes(18).toString('hex');
  const ret = String((req.data && req.data.returnUrl) || '');
  if (!/^https:\/\/[^\s]+$/.test(ret)) throw new HttpsError('invalid-argument', 'Missing return address');
  await db.doc('xero/oauth').set({ state, returnUrl: ret, at: Date.now(), uid: req.auth.uid });
  return { url: xsync.authUrl(state, xeroRedirectUri()) };
});

exports.xeroCallback = onRequest(xeroOpts, async (req, res) => {
  const s = await db.doc('xero/oauth').get();
  const o = s.exists ? s.data() : null;
  const back = (o && o.returnUrl) || '';
  const go = (tag) => { if (back) res.redirect(back.split('#')[0] + '#xero=' + tag); else res.status(200).send('Xero: ' + tag + '. You can close this window.'); };
  try {
    if (!o || !req.query.state || req.query.state !== o.state || Date.now() - o.at > 15 * 60 * 1000) return go('expired');
    if (req.query.error) return go('cancelled');
    await xsync.finishConnect(String(req.query.code || ''), xeroRedirectUri());
    await db.doc('xero/oauth').delete();
    go('connected');
  } catch (e) {
    logger.error('xero connect failed', { message: e.message });
    go('failed');
  }
});

exports.xeroAdmin = onCall(xeroOpts, async (req) => {
  const action = req.data && req.data.action;
  if (!req.auth) throw new HttpsError('unauthenticated', 'Sign in first.');
  const role = await roleOf(req.auth.uid);
  if (action === 'status') {
    if (role !== 'owner' && role !== 'designer') throw new HttpsError('permission-denied', 'Not allowed.');
    return xsync.status();
  }
  await ownerOnly(req);
  try {
    if (action === 'accounts') return { accounts: await xsync.accounts() };
    if (action === 'link') { const r = await xsync.linkExisting(); const sw = await xsync.sweep(20); return Object.assign({}, r, { sweep: sw }); }
    if (action === 'syncNow') return xsync.syncAll();
    if (action === 'retry') {
      const kind = String(req.data.kind || ''), id = String(req.data.id || '');
      if (!['customers', 'orders', 'creditNotes', 'receipts'].includes(kind) || !/^[\w-]{1,80}$/.test(id)) throw new HttpsError('invalid-argument', 'Bad record');
      await xsync.pushOne(kind, id);
      const d = (await db.doc(kind + '/' + id).get()).data() || {};
      return { xero: d.xero || null, xeroInv: d.xeroInv || null, xeroQuote: d.xeroQuote || null };
    }
    if (action === 'fixRounding') return xsync.fixRounding();
    if (action === 'importOutstanding') return xsync.importOutstanding(Date.now() + 50000);
    if (action === 'importInvoices') return xsync.importInvoices(Array.isArray(req.data.numbers) ? req.data.numbers.filter((x) => /^[\w\-\/ .]{1,40}$/.test(String(x))) : []);
    if (action === 'skippedReceipts') return xsync.skippedReceipts();
    if (action === 'sendSkipped') {
      const ids = Array.isArray(req.data.ids) ? req.data.ids.filter((x) => /^[\w-]{1,80}$/.test(String(x))).map(String) : [];
      const q = await xsync.sendSkipped(ids); const sw = await xsync.sweep(10); return Object.assign(q, { sweep: sw });
    }
    if (action === 'disconnect') { await xsync.disconnect(); return { ok: true }; }
    throw new HttpsError('invalid-argument', 'Unknown action');
  } catch (e) { throw xeroHttpsError(e); }
});

// Push as soon as something changes in the app (our own xero* bookkeeping fields are ignored).
function xeroTrigger(coll) {
  return onDocumentWritten({ document: coll + '/{id}', region: TRIGGER_REGION, secrets: [XERO_CLIENT_SECRET], memory: '256MiB', timeoutSeconds: 120, retry: false }, async (event) => {
    const before = event.data && event.data.before && event.data.before.exists ? event.data.before.data() : null;
    const after = event.data && event.data.after && event.data.after.exists ? event.data.after.data() : null;
    if (!after) return;
    if (!XS.relevantChange(before, after)) return;
    try { await xsync.pushOne(coll, event.params.id); }
    catch (e) { logger.warn('xero push failed', { coll, id: event.params.id, message: e.message }); }
  });
}
exports.xeroCustomers = xeroTrigger('customers');
exports.xeroOrders = xeroTrigger('orders');
exports.xeroCreditNotes = xeroTrigger('creditNotes');
exports.xeroReceipts = xeroTrigger('receipts');

// Every 15 minutes: read back from Xero, then catch up anything still pending or to retry.
exports.xeroSync = onSchedule(Object.assign({ schedule: '*/15 * * * *', timeZone: 'Africa/Johannesburg' }, xeroOpts), async () => {
  try { const p = await xsync.pull(); const s = await xsync.sweep(25); logger.info('xero sync', { pull: p, sweep: s }); }
  catch (e) { logger.warn('xero sync failed', { message: e.message }); }
});
