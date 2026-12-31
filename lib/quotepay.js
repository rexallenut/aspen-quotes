// Deposits, card payments and charge accounts.
// - Required deposits: every quote has one (the shop default %, or a % or $ set on the quote by staff).
//   A quote can't become a job until it's paid, unless someone allowed to skip it says so (logged).
// - Card payments: the customer pays the deposit or an invoice balance from their link, or staff take a
//   card in the shop. Cards are entered on Stripe's page (lib/payments.js); each payment is recorded in
//   the quote's Payments, just like one entered by hand.
// - Charge accounts (customers who pay on invoice, like BYU): a credit limit set by Owners/Managers.
//   An approval that would put the account over its limit is refused.
module.exports = function (app, ctx) {
  const { db, requireLogin, requirePerm, flash, getSetting, setSetting, logEvent, notify, money, clientIp, localDate, Pricing } = ctx;
  const Pay = require('./payments');
  const r2 = Pricing.r2, cents = n => Math.round(Number(n) * 100);

  const DEFAULTS = { quotes: true, invoices: true, depositPercent: 50, cardFeePercent: 0, cardFeeTypes: ['wholesale'] };
  // Visa allows at most 3% on credit cards, and no fee at all on debit or prepaid cards.
  const FEE_CAP = 3;
  const settings = () => ({ ...DEFAULTS, ...getSetting('cardPayments', {}) });
  const has = v => v !== null && v !== undefined;
  const customerOf = q => db.prepare('SELECT * FROM customers WHERE id = ?').get(q.customer_id) || {};

  // ---------- deposits ----------
  // x = ctx.jobExtras(q) (amountDue and paid). Returns what deposit this quote needs and how much is still owed.
  function depositFor(q, x, cust = customerOf(q)) {
    const total = Number(x.amountDue || 0), paid = Number(x.paid || 0);
    let required, pct = null, source;
    if (has(q.deposit_amount)) { required = Math.min(Number(q.deposit_amount), total); source = 'quote'; }
    else {
      pct = has(q.deposit_percent) ? Number(q.deposit_percent) : cust.charge_account ? 0 : Number(settings().depositPercent || 0);
      source = has(q.deposit_percent) ? 'quote' : cust.charge_account ? 'account' : 'default';
      required = total * Math.min(Math.max(pct, 0), 100) / 100;
    }
    required = r2(Math.max(0, required));
    const due = r2(Math.max(0, required - paid));
    return { required, pct, paid, due, source, skippedBy: q.deposit_skipped_by || null,
      text: required > 0 ? `${money(required)}${pct !== null ? ` (${pct}%)` : ''}` : 'None' };
  }
  ctx.depositFor = (q, x) => depositFor(q, x || ctx.jobExtras(q));

  // ---------- charge accounts ----------
  // What a charge customer owes or has committed to: unpaid invoices, plus jobs and approved quotes not yet paid.
  function creditFor(customerId, excludeQuoteId = 0) {
    const c = db.prepare('SELECT id, charge_account, credit_limit FROM customers WHERE id = ?').get(customerId);
    if (!c || !c.charge_account) return null;
    const row = db.prepare(`SELECT COALESCE(SUM(owed), 0) AS used FROM (
        SELECT (CASE WHEN q.stage = 'invoice' AND q.inv_total IS NOT NULL THEN q.inv_total + COALESCE(q.fin_total, 0) ELSE q.total END)
          - (SELECT COALESCE(SUM(amount), 0) FROM payments p WHERE p.quote_id = q.id) AS owed
        FROM quotes q
        WHERE q.customer_id = ? AND q.id != ? AND q.paid_at IS NULL
          AND (q.stage = 'invoice' OR (q.archived_at IS NULL AND (q.stage = 'job' OR (q.stage = 'quote' AND q.status = 'approved'))))
      ) WHERE owed > 0`).get(customerId, excludeQuoteId);
    const used = r2(row.used), limit = has(c.credit_limit) ? Number(c.credit_limit) : null;
    return { limit, used, available: limit === null ? null : r2(limit - used) };
  }
  ctx.creditFor = creditFor;
  // If approving or starting this quote would put a charge account over its limit, the details; otherwise null.
  ctx.creditBlock = q => {
    const cr = creditFor(q.customer_id, q.id);
    if (!cr || cr.limit === null) return null;
    const add = Number(q.total || 0) - db.prepare('SELECT COALESCE(SUM(amount), 0) s FROM payments WHERE quote_id = ?').get(q.id).s;
    if (cr.used + add <= cr.limit + 0.005) return null;
    return { ...cr, add: r2(add), over: r2(cr.used + add - cr.limit) };
  };

  // ---------- card fee ----------
  function feeFor(q, amount) {
    const s = settings(), pct = Math.min(FEE_CAP, Math.max(0, Number(s.cardFeePercent) || 0));
    if (!pct) return { pct: 0, fee: 0 };
    const type = (customerOf(q).price_type) || q.price_type;
    if (!(s.cardFeeTypes || []).includes(type)) return { pct: 0, fee: 0 };
    return { pct, fee: r2(amount * pct / 100) };
  }
  ctx.cardFeeFor = (q, amount) => feeFor(q, amount);

  // ---------- what the customer can pay by card right now ----------
  function payable(q, x) {
    const s = settings();
    if (!Pay.ready() || q.archived_at) return null;
    if (q.stage === 'invoice') {
      if (!s.invoices || !(x.balance > 0.004)) return null;
      const f = feeFor(q, x.balance);
      return { kind: 'balance', amount: r2(x.balance), fee: f.fee, feePct: f.pct, label: `Pay ${money(x.balance)} by card${f.fee ? ` (+ ${money(f.fee)} card fee)` : ''}`, note: 'Invoice payment' };
    }
    if (!s.quotes || !(q.status === 'approved' || q.stage === 'job')) return null;
    const d = depositFor(q, x);
    if (!(d.due > 0.004)) return null;
    const f = feeFor(q, d.due);
    return { kind: 'deposit', amount: d.due, pct: d.pct, required: d.required, fee: f.fee, feePct: f.pct,
      label: `Pay the ${money(d.due)} deposit by card${f.fee ? ` (+ ${money(f.fee)} card fee)` : ''}`, note: d.pct !== null ? `Deposit (${d.pct}%)` : 'Deposit' };
  }
  ctx.cardPayable = (q, x) => { try { return payable(q, x); } catch (e) { console.error('[card pay]', e.message); return null; } };
  ctx.cardPayInfo = () => ({ ready: Pay.ready(), test: Pay.testMode(), ...settings() });

  // ---------- staff: set the deposit on a quote ----------
  app.post('/quotes/:id/deposit', requireLogin, requirePerm('edit_quotes', 'edit_invoices', 'take_payments'), (req, res) => {
    const q = db.prepare('SELECT * FROM quotes WHERE id = ?').get(Number(req.params.id));
    if (!q) return res.redirect('/quotes');
    const back = `/quotes/${q.id}#deposit`;
    if (q.stage === 'invoice') return res.redirect(back);
    const raw = String(req.body.deposit ?? '').replace(/[$,%\s]/g, ''), n = Number(raw);
    const kind = req.body.deposit_type === 'amount' ? 'amount' : 'percent';
    let pct = null, amt = null;
    if (raw !== '') {
      if (!Number.isFinite(n) || n < 0 || (kind === 'percent' && n > 100)) { flash(req, 'err', 'Enter a deposit from 0 to 100%, a dollar amount, or leave it blank for the default.'); return res.redirect(back); }
      if (kind === 'percent') pct = r2(n); else amt = r2(n);
    }
    db.prepare('UPDATE quotes SET deposit_percent = ?, deposit_amount = ?, updated_at = datetime(\'now\') WHERE id = ?').run(pct, amt, q.id);
    const after = depositFor({ ...q, deposit_percent: pct, deposit_amount: amt }, ctx.jobExtras(q));
    logEvent(q.id, req.user.name, 'Set the deposit', raw === '' ? `Default: ${after.text}` : after.text, clientIp(req));
    flash(req, 'ok', `Deposit: ${after.text}.`);
    res.redirect(back);
  });

  // ---------- Stripe checkout (customer link or in the shop) ----------
  function startOp(q, kind, amount, req, by, fee = 0) {
    return Number(db.prepare('INSERT INTO online_payments (quote_id, kind, amount, fee, test_mode, ip, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(q.id, kind, amount, fee || 0, Pay.testMode() ? 1 : 0, clientIp(req), by || null).lastInsertRowid);
  }
  async function toStripe(res, q, opId, { amount, fee, feePct, title, email, successUrl, cancelUrl, note }) {
    const lines = [{ qty: 1, amountCents: cents(amount), name: title }];
    if (fee) lines.push({ qty: 1, amountCents: cents(fee), name: `Credit card fee (${feePct}%). Refunded if you pay with a debit or prepaid card.` });
    const s = await Pay.createCheckout({ orderId: `q${opId}`, orderNumber: q.number, email: email || undefined,
      lines, successUrl, cancelUrl,
      description: `${ctx.shopInfo().name} #${q.number}: ${note}` });
    db.prepare('UPDATE online_payments SET session = ? WHERE id = ?').run(s.id, opId);
    res.redirect(303, s.url);
  }
  const failOp = (opId, e) => {
    db.prepare("UPDATE online_payments SET status = 'failed', note = ? WHERE id = ?").run(String(e.message).slice(0, 200), opId);
    if (!(e instanceof Pay.PaymentError)) console.error('[card pay]', e);
  };

  const hits = new Map();
  const allow = key => { const now = Date.now(), b = hits.get(key);
    if (hits.size > 20000) for (const [k, v] of hits) if (now - v.start > 3600000) hits.delete(k);
    if (!b || now - b.start > 3600000) { hits.set(key, { start: now, n: 1 }); return true; } if (b.n >= 20) return false; b.n++; return true; };

  // Customer clicks "Pay … by card" on their link: the app works out the amount and sends them to Stripe.
  app.post('/q/:token/pay', async (req, res) => {
    const q = db.prepare('SELECT * FROM quotes WHERE public_token = ?').get(String(req.params.token));
    if (!q || q.status === 'draft' || q.status === 'request') return res.status(404).render('public_missing', { title: 'Quote not found' });
    const back = `/q/${req.params.token}`;
    if (req.user) return res.redirect(back);                       // staff previews can't pay here (use Take a card payment)
    if (!allow(`${clientIp(req)}|${q.id}`)) return res.redirect(`${back}?done=pay_busy#pay`);
    const x = ctx.jobExtras(q), p = payable(q, x);
    if (!p || req.body.kind !== p.kind || Math.abs(Number(req.body.amount) - p.amount) > 0.004) return res.redirect(`${back}?done=pay_changed#pay`);
    const opId = startOp(q, p.kind, p.amount, req, null, p.fee);
    const base = `${ctx.publicBase(req)}${back}`;
    try {
      await toStripe(res, q, opId, { amount: p.amount, fee: p.fee, feePct: p.feePct, email: customerOf(q).email, note: p.note,
        title: `${p.kind === 'deposit' ? p.note : 'Invoice payment'}: ${q.stage === 'invoice' ? 'Invoice' : q.stage === 'job' ? 'Job' : 'Quote'} #${q.number}`,
        successUrl: `${base}/paid?op=${opId}&session_id={CHECKOUT_SESSION_ID}`, cancelUrl: `${base}?done=pay_cancelled#pay` });
    } catch (e) { failOp(opId, e); res.redirect(`${back}?done=pay_error#pay`); }
  });

  // Right after a customer approves: send them straight to Stripe for the deposit. Returns true if it redirected.
  ctx.depositCheckout = async (req, res, q) => {
    const x = ctx.jobExtras(q), p = payable(q, x);
    if (!p || p.kind !== 'deposit') return false;
    const back = `/q/${q.public_token}`, base = `${ctx.publicBase(req)}${back}`;
    const opId = startOp(q, p.kind, p.amount, req, null, p.fee);
    try {
      await toStripe(res, q, opId, { amount: p.amount, fee: p.fee, feePct: p.feePct, email: customerOf(q).email, note: p.note,
        title: `${p.note}: Quote #${q.number}`,
        successUrl: `${base}/paid?op=${opId}&session_id={CHECKOUT_SESSION_ID}`, cancelUrl: `${base}?done=pay_cancelled#pay` });
      return true;
    } catch (e) { failOp(opId, e); return false; }
  };
  // Will approving this quote go straight to a card payment? (For the button's wording.)
  ctx.payOnApprove = (q, x) => { const s = settings(); if (!Pay.ready() || !s.quotes || q.stage !== 'quote') return null;
    const d = depositFor(q, x); return d.due > 0.004 ? d.due : null; };

  // Staff take a card in the shop: Stripe's page opens on the shop's screen and the customer types or taps their card.
  app.post('/quotes/:id/charge', requireLogin, requirePerm('take_payments', 'edit_invoices'), async (req, res) => {
    const q = db.prepare('SELECT * FROM quotes WHERE id = ?').get(Number(req.params.id));
    if (!q) return res.redirect('/quotes');
    const back = `/quotes/${q.id}#payments`;
    if (!Pay.ready()) { flash(req, 'err', 'Card payments aren\'t set up yet. The owner can set them up under Admin → Payments & deposits.'); return res.redirect(back); }
    const x = ctx.jobExtras(q), amount = r2(Number(String(req.body.amount || '').replace(/[$,\s]/g, '')));
    if (!(amount >= 0.5)) { flash(req, 'err', 'Enter an amount of at least $0.50.'); return res.redirect(back); }
    if (amount > r2(x.balance) + 0.004) { flash(req, 'err', `That's more than the ${money(x.balance)} still owed.`); return res.redirect(back); }
    const f = feeFor(q, amount);
    const opId = startOp(q, 'instore', amount, req, req.user.id, f.fee);
    const base = `${ctx.publicBase(req)}/quotes/${q.id}`;
    try {
      await toStripe(res, q, opId, { amount, fee: f.fee, feePct: f.pct, email: null, note: 'Paid in the shop',
        title: `${q.stage === 'invoice' ? 'Payment' : 'Deposit'}: ${q.stage === 'invoice' ? 'Invoice' : q.stage === 'job' ? 'Job' : 'Quote'} #${q.number}`,
        successUrl: `${base}/card-paid?op=${opId}&session_id={CHECKOUT_SESSION_ID}`, cancelUrl: `${base}?cardcancel=1#payments` });
    } catch (e) { failOp(opId, e); flash(req, 'err', `${Pay.name()} couldn't start the payment: ${e instanceof Pay.PaymentError ? e.message : 'please try again.'}`); res.redirect(back); }
  });

  // Record a payment once Stripe confirms it. Safe to call more than once (return page + Stripe's notification).
  function recordPaid(opId, session, req) {
    const op = db.prepare('SELECT * FROM online_payments WHERE id = ?').get(Number(opId));
    if (!op || !session || !session.paid || session.id !== op.session) return null;
    const expect = cents(op.amount) + cents(op.fee || 0);
    if (session.amountCents !== expect) { console.error(`[card pay] payment ${op.id}: Stripe says ${session.amountCents} cents, expected ${expect}`); return null; }
    const q0 = db.prepare('SELECT stage FROM quotes WHERE id = ?').get(op.quote_id) || {};
    const what = op.kind === 'balance' ? 'Invoice payment' : op.kind === 'deposit' ? 'Deposit' : q0.stage === 'invoice' ? 'Payment' : 'Deposit';
    const where = op.kind === 'instore' ? 'in the shop' : 'online';
    db.exec('BEGIN');
    let pid = null;
    try {
      const changed = db.prepare("UPDATE online_payments SET status = 'paid', paid_at = datetime('now'), payment_ref = ? WHERE id = ? AND status IN ('pending', 'failed')")
        .run(session.paymentRef || null, op.id).changes;
      if (changed) {
        pid = Number(db.prepare('INSERT INTO payments (quote_id, amount, fee, method, paid_on, note, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)').run(op.quote_id, op.amount, op.fee || 0,
          Pay.methodLabel(op.session, op.test_mode), localDate(), `${what} paid by card ${where}${op.fee ? ` (plus ${money(op.fee)} card fee)` : ''}${session.paymentRef ? ' · ' + session.paymentRef : ''}`, op.created_by || null).lastInsertRowid);
        db.prepare('UPDATE online_payments SET payment_id = ? WHERE id = ?').run(pid, op.id);
      }
      db.exec('COMMIT');
    } catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
    if (pid && op.fee > 0 && session.paymentRef) checkFeeCard(op, pid, session.paymentRef).catch(e => console.error('[card fee]', e.message));
    if (pid) {
      ctx.refreshPaid(op.quote_id);
      const q = db.prepare('SELECT * FROM quotes WHERE id = ?').get(op.quote_id);
      const who = op.created_by ? (db.prepare('SELECT name FROM users WHERE id = ?').get(op.created_by) || {}).name || 'Staff' : 'Customer (online)';
      logEvent(q.id, who, `${what} paid by card ${where}`, `${money(op.amount)}${op.test_mode ? ' (test mode)' : ''}`, req ? clientIp(req) : null);
      if (!op.created_by) {
        const d = q.stage === 'quote' && depositFor(q, ctx.jobExtras(q));
        notify(ctx.watchersOf(q), `${what} of ${money(op.amount)} paid by card on #${q.number}${op.test_mode ? ' (test)' : ''}.${d && d.due <= 0.004 ? ' Deposit is paid: ready to start the job.' : ''}`, `/quotes/${q.id}#payments`);
      }
    }
    return op;
  }
  // Card fees are only allowed on credit cards: if Stripe says debit or prepaid, give the fee back right away.
  async function checkFeeCard(op, pid, paymentRef) {
    const funding = await Pay.cardFunding(paymentRef);
    if (funding === 'credit') return;
    try { await Pay.refund(paymentRef, cents(op.fee), `fee-refund-${op.id}`); }
    catch (e) {
      // Couldn't refund automatically (North's refund call isn't set up yet): ask the owner to do it in the processor.
      db.prepare("UPDATE online_payments SET note = ? WHERE id = ?").run(`Refund the ${money(op.fee)} card fee by hand: ${funding || 'not a credit'} card`, op.id);
      logEvent(op.quote_id, 'System', 'Card fee needs a refund', `${money(op.fee)}: paid with a ${funding || 'non-credit'} card, which can't carry a fee. Refund it in ${Pay.name()}'s dashboard (transaction ${paymentRef}).`, null);
      notify(ctx.ownerIds(), `Refund a ${money(op.fee)} card fee in ${Pay.name()}: a ${funding || 'non-credit'} card paid #${(db.prepare('SELECT number FROM quotes WHERE id = ?').get(op.quote_id) || {}).number} (transaction ${paymentRef}).`, `/quotes/${op.quote_id}#payments`);
      return;
    }
    db.prepare("UPDATE payments SET fee = 0, note = note || ? WHERE id = ?").run(` · ${money(op.fee)} card fee refunded (${funding || 'not a credit'} card)`, pid);
    db.prepare("UPDATE online_payments SET note = ? WHERE id = ?").run(`Card fee refunded: ${funding || 'unknown'} card`, op.id);
    logEvent(op.quote_id, 'System', 'Card fee refunded', `${money(op.fee)}: paid with a ${funding || 'non-credit'} card, which can't carry a fee`, null);
  }
  ctx.checkoutHandlers = ctx.checkoutHandlers || [];
  ctx.checkoutHandlers.push((obj, req) => {
    const op = db.prepare('SELECT id FROM online_payments WHERE session = ?').get(String(obj.id || ''));
    if (op) { recordPaid(op.id, { id: obj.id, paid: obj.payment_status === 'paid', amountCents: obj.amount_total, paymentRef: obj.payment_intent || null }, req); return true; }
    return false;
  });
  async function confirm(op, sessionId, req) {
    if (!op || !sessionId || sessionId !== op.session) return null;
    if (op.status !== 'paid') { try { recordPaid(op.id, await Pay.getCheckout(op.session), req); } catch (e) { console.error('[card pay confirm]', e.message); } }
    return db.prepare('SELECT status FROM online_payments WHERE id = ?').get(op.id).status;
  }

  app.get('/q/:token/paid', async (req, res) => {
    const q = db.prepare('SELECT * FROM quotes WHERE public_token = ?').get(String(req.params.token));
    if (!q) return res.status(404).render('public_missing', { title: 'Quote not found' });
    const op = db.prepare("SELECT * FROM online_payments WHERE id = ? AND quote_id = ? AND kind != 'instore'").get(Number(req.query.op), q.id);
    const st = await confirm(op, String(req.query.session_id || ''), req);
    if (!st) return res.redirect(`/q/${req.params.token}`);
    res.redirect(`/q/${req.params.token}?done=${st === 'paid' ? 'pay_ok' : 'pay_pending'}#pay`);
  });
  app.get('/quotes/:id/card-paid', requireLogin, requirePerm('take_payments', 'edit_invoices'), async (req, res) => {
    const op = db.prepare("SELECT * FROM online_payments WHERE id = ? AND quote_id = ? AND kind = 'instore'").get(Number(req.query.op), Number(req.params.id));
    const st = await confirm(op, String(req.query.session_id || ''), req);
    if (st === 'paid') flash(req, 'ok', `Card payment of ${money(op.amount)} went through and is recorded.`);
    else if (st) flash(req, 'err', `The card processor hasn't confirmed that payment yet. Refresh in a minute; it records itself once it's confirmed.`);
    res.redirect(`/quotes/${Number(req.params.id)}#payments`);
  });

  // ---------- charge account settings on a customer (Owners and Managers) ----------
  app.post('/customers/:id/credit', requireLogin, requirePerm('set_credit'), (req, res) => {
    const c = db.prepare('SELECT id, name FROM customers WHERE id = ?').get(Number(req.params.id));
    if (!c) return res.redirect('/customers');
    const on = Boolean(req.body.charge_account);
    const raw = String(req.body.credit_limit || '').replace(/[$,\s]/g, ''), lim = Number(raw);
    if (on && !(raw !== '' && Number.isFinite(lim) && lim > 0)) { flash(req, 'err', 'Enter the credit limit for this charge account (for example 10000).'); return res.redirect(`/customers/${c.id}#credit`); }
    db.prepare('UPDATE customers SET charge_account = ?, credit_limit = ? WHERE id = ?').run(on ? 1 : 0, on ? r2(lim) : null, c.id);
    console.log(`[credit] ${req.user.name} set ${c.name}: ${on ? 'charge account, limit ' + money(lim) : 'not a charge account'}`);
    flash(req, 'ok', on ? `${c.name} is a charge account with a ${money(lim)} limit.` : `${c.name} is no longer a charge account.`);
    res.redirect(`/customers/${c.id}#credit`);
  });

  // ---------- settings (Admin → Payments & deposits) ----------
  app.get('/settings/payments', requireLogin, ctx.requireOwner, (req, res) => {
    const recent = db.prepare(`SELECT op.*, q.number FROM online_payments op JOIN quotes q ON q.id = op.quote_id WHERE op.status = 'paid' ORDER BY op.id DESC LIMIT 15`).all();
    const accounts = db.prepare('SELECT id, name, company, credit_limit FROM customers WHERE charge_account = 1 ORDER BY COALESCE(company, name)').all()
      .map(c => ({ ...c, ...creditFor(c.id) }));
    res.render('settings_payments', { title: 'Payments & deposits', s: settings(), ready: Pay.stripeReady(), test: Pay.stripeTest(), hook: Pay.stripeHook(), base: ctx.publicBase(req), recent, accounts,
      provider: Pay.provider(), northReady: Pay.northReady(), northMissing: Pay.northMissing(), northLive: (getSetting('payments', {}) || {}).northLive === true,
      northRefunds: Boolean(String(process.env.NORTH_REFUND_PATH || '').trim()), northRecent: ctx.northRecent ? ctx.northRecent() : [] });
  });
  app.post('/settings/payments', requireLogin, ctx.requireOwner, (req, res) => {
    const pct = Number(req.body.depositPercent);
    const fee = Number(req.body.cardFeePercent);
    const types = [].concat(req.body.cardFeeTypes || []).filter(t => Pricing.PRICE_TYPES.some(p => p.id === t));
    setSetting('cardPayments', { quotes: Boolean(req.body.quotes), invoices: Boolean(req.body.invoices),
      depositPercent: Number.isFinite(pct) && pct >= 0 ? Math.min(100, r2(pct)) : 50,
      cardFeePercent: Number.isFinite(fee) && fee > 0 ? Math.min(FEE_CAP, r2(fee)) : 0, cardFeeTypes: types });
    if (Number(req.body.cardFeePercent) > FEE_CAP) flash(req, 'err', `Card fees are capped at ${FEE_CAP}% (Visa's limit), so it was set to ${FEE_CAP}%.`);
    flash(req, 'ok', 'Payment settings saved.');
    res.redirect('/settings/payments');
  });

  // Which processor takes card payments: Stripe or North. Payments already started finish where they started.
  app.post('/settings/payments/processor', requireLogin, ctx.requireOwner, (req, res) => {
    const cur = getSetting('payments', {}) || {};
    const provider = req.body.provider === 'north' ? 'north' : 'stripe';
    if (provider === 'north' && !Pay.northReady()) { flash(req, 'err', `North isn't connected yet. Add ${Pay.northMissing().join(', ')} in Render first.`); return res.redirect('/settings/payments'); }
    const northLive = req.body.northLive === '1';
    setSetting('payments', { ...cur, provider, northLive });
    logEvent(null, req.user.name, 'Card processor', `${provider === 'north' ? `North${northLive ? ' (live)' : ' (Draft Mode / sandbox)'}` : 'Stripe'}`, clientIp(req));
    if (provider === 'stripe' && !Pay.stripeReady()) flash(req, 'err', 'Switched to Stripe, but Stripe isn\'t set up (no STRIPE_SECRET_KEY), so card payments are off until it is.');
    else flash(req, 'ok', provider === 'north' ? `Card payments now go through North${northLive ? '.' : ' in test mode (Draft Mode).'}` : 'Card payments now go through Stripe.');
    res.redirect('/settings/payments');
  });

  setInterval(() => { try { db.prepare("UPDATE online_payments SET status = 'expired' WHERE status = 'pending' AND created_at < datetime('now', '-1 day')").run(); } catch {} }, 3600000).unref();
};
