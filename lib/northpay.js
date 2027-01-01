// North Embedded Checkout inside the app (16.5): our own pay page with North's card fields, the server-side
// check of every payment, the webhook, and the receipt email. lib/payments.js sends payments here when the owner
// picks North under Admin → Payments & deposits.
const crypto = require('crypto');
const N = require('./pay_north');
const Pay = require('./payments');

module.exports = function (app, ctx) {
  const { db, money, shopInfo, logEvent, notify, ownerIds } = ctx;
  const row = id => db.prepare('SELECT * FROM north_sessions WHERE id = ?').get(String(id || ''));
  const fresh = r => Date.now() - Date.parse(r.token_at + 'Z') < 25 * 60 * 1000;     // North tokens last 30 minutes
  const sendable = r => r.success_url.replace('{CHECKOUT_SESSION_ID}', encodeURIComponent(r.id));

  async function createCheckout({ orderId, orderNumber, lines, email, successUrl, cancelUrl, description }) {
    const amountCents = lines.reduce((a, l) => a + l.amountCents * l.qty, 0);
    if (!(amountCents > 0)) throw new Pay.PaymentError('Nothing to pay.', 'bad_amount');
    const id = 'ns_' + crypto.randomBytes(11).toString('hex')   // 25 characters: fits North's order_nbr;
    const token = await N.createSession({ amountCents, lines, ref: id });
    db.prepare(`INSERT INTO north_sessions (id, token, token_at, ref, order_number, amount_cents, lines, email, description, success_url, cancel_url, status, test_mode)
      VALUES (?, ?, datetime('now'), ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`).run(id, token, String(orderId), String(orderNumber || ''), amountCents,
      JSON.stringify(lines.map(l => ({ name: String(l.name).slice(0, 200), amountCents: l.amountCents, qty: l.qty }))), email || null,
      description ? String(description).slice(0, 300) : null, successUrl, cancelUrl || '/', Pay.testMode() ? 1 : 0);
    return { id, url: `/pay/n/${id}` };
  }

  // Ask North what happened, and record an approval (only a full approval for exactly the amount we asked for).
  async function refresh(r) {
    if (!r || r.status === 'paid' || !r.token) return r;
    const { status, body } = await N.sessionStatus(r.token);
    const s = status.toLowerCase();
    if (s === 'approved') {
      const rc = N.receipt(body);
      if (rc.resp !== '00' || rc.amountCents !== r.amount_cents) {
        db.prepare("UPDATE north_sessions SET status = 'problem', note = ? WHERE id = ? AND status != 'paid'")
          .run(`North approved ${rc.resp === '00' ? money(rc.amountCents / 100) : `with code ${rc.resp}`}, expected ${money(r.amount_cents / 100)}`, r.id);
        console.error(`[north] ${r.id}: approved ${rc.amountCents} (${rc.resp}), expected ${r.amount_cents}`);
        notify(ownerIds(), `A North card payment needs a look: it was approved for a different amount than asked (${r.description || r.ref}).`, '/settings/payments');
        return row(r.id);
      }
      const done = db.prepare(`UPDATE north_sessions SET status = 'paid', paid_at = datetime('now'), paid_cents = ?, auth_guid = ?, auth_code = ?, card_type = ?, card_l = ?, last4 = ?, note = NULL
        WHERE id = ? AND status != 'paid'`).run(rc.amountCents, rc.guid, rc.code, rc.cardType, rc.cardL, rc.last4, r.id).changes;
      const now = row(r.id);
      if (done) emailReceipt(now);
      return now;
    }
    if (s === 'declined') {
      const b = {}; for (const [k, v] of Object.entries(body || {})) b[k.toLowerCase()] = v;
      db.prepare("UPDATE north_sessions SET status = 'declined', note = ? WHERE id = ? AND status != 'paid'").run(String(b.auth_resp_text || 'Declined').slice(0, 120), r.id);
      return row(r.id);
    }
    if (s && !['open', 'verified'].includes(s)) console.error(`[north] ${r.id}: unexpected status ${status}`);
    return r;
  }

  async function getCheckout(id) {
    let r = row(id);
    if (!r) throw new Pay.PaymentError('Not a payment session.', 'bad_id');
    if (r.status !== 'paid') r = await refresh(r);
    return { id: r.id, paid: r.status === 'paid', status: r.status, orderId: Number(r.ref) || r.ref,
      amountCents: r.status === 'paid' ? r.paid_cents : r.amount_cents, paymentRef: r.auth_guid || null, email: r.email };
  }
  function cardFunding(guid) {
    const r = db.prepare('SELECT card_type, card_l FROM north_sessions WHERE auth_guid = ?').get(String(guid || ''));
    return r ? N.funding({ cardType: r.card_type, cardL: r.card_l }) : null;
  }
  Pay.useNorth({ createCheckout, getCheckout, cardFunding });

  // North's own receipt emails don't work with the Fields checkout, so the app sends the receipt.
  function emailReceipt(r) {
    if (!r.email || !(ctx.emailConfigured && ctx.emailConfigured()) || !ctx.sendPlainEmail) return;
    const shop = shopInfo(), lines = JSON.parse(r.lines || '[]');
    const text = [`Thank you for your payment to ${shop.name}.`, '',
      ...lines.map(l => `${l.qty > 1 ? `${l.qty} × ` : ''}${l.name}: ${money(l.amountCents * l.qty / 100)}`), '',
      `Total paid: ${money(r.paid_cents / 100)}`, `Card: ${r.last4 ? `ending in ${r.last4}` : 'card'}`,
      r.auth_code ? `Approval code: ${r.auth_code}` : '', r.auth_guid ? `Transaction ID: ${r.auth_guid}` : '', `Date: ${ctx.localDate()}`,
      r.test_mode ? '\n(TEST payment: no money was charged.)' : '', '', shop.phone ? `Questions? Call us at ${shop.phone}.` : '', shop.name].filter(x => x !== '').join('\n');
    ctx.sendPlainEmail(r.email, `Receipt from ${shop.name}${r.order_number ? ` (#${r.order_number})` : ''}`, text)
      .catch(e => console.error('[north receipt]', ctx.friendlyEmailError ? ctx.friendlyEmailError(e) : e.message));
  }

  async function newToken(r) {
    const token = await N.createSession({ amountCents: r.amount_cents, lines: JSON.parse(r.lines || '[]'), ref: r.id });
    db.prepare("UPDATE north_sessions SET token = ?, token_at = datetime('now'), status = 'open' WHERE id = ? AND status != 'paid'").run(token, r.id);
    return token;
  }

  // ---------- the pay page ----------
  app.get('/pay/n/:id', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    let r = row(req.params.id);
    if (!r || Date.now() - Date.parse(r.created_at + 'Z') > 3 * 24 * 3600 * 1000) return res.status(404).render('pay_north', { title: 'Payment', r: null, error: 'This payment link has expired. Please go back and start the payment again.' });
    try {
      if (r.status !== 'paid') r = await refresh(r);            // paid in another tab?
      if (r.status === 'paid') return res.redirect(sendable(r));
      if (r.status === 'problem') return res.render('pay_north', { title: 'Payment', r, error: 'We need to check this payment by hand. Please call us before trying again.' });
      if (!fresh(r) || r.status === 'declined') await newToken(r);
    } catch (e) {
      return res.status(502).render('pay_north', { title: 'Payment', r, error: e instanceof Pay.PaymentError ? e.message : 'The payment service had a problem. Please try again in a minute.' });
    }
    r = row(r.id);
    res.render('pay_north', { title: 'Payment', r, error: null, lines: JSON.parse(r.lines || '[]'), shop: shopInfo(), ui: N.sessionType(r.token) });
  });

  // After the customer presses Pay: our server asks North for the result (a few tries while North finishes).
  const wait = ms => new Promise(f => setTimeout(f, ms));
  app.post('/pay/n/:id/complete', require('express').json({ limit: '2kb' }), async (req, res) => {
    res.set('Cache-Control', 'no-store');
    let r = row(req.params.id);
    if (!r) return res.status(404).json({ error: 'Payment not found.' });
    const quick = Boolean(req.body && req.body.quick);
    const tries = quick ? 3 : Number(process.env.NORTH_POLL_TRIES) || 25;
    try {
      for (let i = 0; i < tries; i++) {
        r = await refresh(row(r.id));
        if (r.status === 'paid') return res.json({ ok: true, redirect: sendable(r) });
        if (r.status === 'problem') return res.json({ error: 'We need to check this payment by hand. Please call us before trying again.' });
        if (r.status === 'declined') {
          const token = await newToken(r);
          return res.json({ error: `The card was declined${r.note && r.note !== 'Declined' ? ` (${r.note})` : ''}. Please check the details or try another card.`, token });
        }
        await wait(Number(process.env.NORTH_POLL_MS) || 800);
      }
      if (quick) return res.json({ pending: true, retry: true, error: 'Please check the card details and try again.' });
      res.json({ pending: true, error: 'The payment is still processing. Please wait a moment and refresh this page; don\'t pay again.' });
    } catch (e) {
      res.status(502).json({ error: e instanceof Pay.PaymentError ? e.message : 'The payment service had a problem. Please refresh this page before trying again.' });
    }
  });

  // ---------- webhook: North → <base URL>/transaction ----------
  // Base URL to give North (in the Checkout Designer, and for their allow list): https://<app address>/pay/north
  // Registered early in server.js (lateHandlers.northWebhook) so it sees the exact bytes North signed.
  ctx.lateHandlers.northWebhook = (req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', c => { raw += c; if (raw.length > 512 * 1024) req.destroy(); });
    req.on('end', async () => {
      let evt;
      try { evt = N.verifyWebhook(raw, req.get('x-yourapp-signature-256'), req.get('x-yourapp-timestamp')); }
      catch { return res.status(401).end(); }
      res.json({ received: true });                              // answer fast, then do the work
      try {
        const find = o => { for (const k of ['order_nbr', 'reference_nbr', 'orderNbr', 'referenceNbr']) { const v = o && o[k]; if (/^ns_[0-9a-f]{22}$/.test(String(v || ''))) return String(v); } return null; };
        const t = evt.transaction || {}, full = t.fullResponse || {};
        const id = find(evt.additionalFormFields) || find(evt.sessionData) || find(evt.sessionData && evt.sessionData.additionalFields) || find(full);
        let r = id ? row(id) : (full.auth_guid ? db.prepare('SELECT * FROM north_sessions WHERE auth_guid = ?').get(String(full.auth_guid)) : null);
        if (!r) return console.error('[north webhook] no matching payment', full.auth_guid || '');
        if (r.status !== 'paid') r = await refresh(r);           // the status call is the authority, not the webhook body
        if (r.status === 'paid') await ctx.dispatchPaid({ id: r.id, payment_status: 'paid', amount_total: r.paid_cents, payment_intent: r.auth_guid }, req);
      } catch (e) { console.error('[north webhook]', e.message); }
    });
  };

  ctx.northRecent = () => db.prepare("SELECT * FROM north_sessions WHERE status IN ('paid', 'problem') ORDER BY created_at DESC LIMIT 10").all();
};
