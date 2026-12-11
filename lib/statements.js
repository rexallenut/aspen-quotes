// Customer statements, late interest, and the accounts receivable (A/R) aging report.
//
// - Every month (starting on the 1st) the people allowed to send statements get a notification and a dashboard card.
//   They review the list, preview any statement, uncheck anyone, then send. Nothing goes out without that click.
// - Sending adds late interest to invoice balances more than N days (default 30) past due: the yearly rate ÷ 12,
//   on the unpaid invoice amount only (never interest on interest), once per invoice per month.
// - Each customer can have their own rate (or 0). Owners/Managers can waive any interest charge.
// - Aging is by days past the invoice due date: Current, 1-30, 31-60, 61-90, Over 90.
const crypto = require('crypto');

const BUCKETS = [
  { key: 'current', name: 'Current' },
  { key: 'd30', name: '1–30 days' },
  { key: 'd60', name: '31–60 days' },
  { key: 'd90', name: '61–90 days' },
  { key: 'over90', name: 'Over 90 days' }
];
const bucketOf = days => (days <= 0 ? 'current' : days <= 30 ? 'd30' : days <= 60 ? 'd60' : days <= 90 ? 'd90' : 'over90');
const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
const daysBetween = (a, b) => Math.round((Date.parse(b + 'T12:00:00Z') - Date.parse(a + 'T12:00:00Z')) / 86400000);

module.exports = function (app, ctx) {
  const { db, getSetting, setSetting, requireLogin, requirePerm, flash, logEvent, money, fmtDay, localDate, clientIp,
    shopInfo, notify, Perm } = ctx;

  const SETTINGS_DEFAULTS = { defaultRate: 12, graceDays: 30 };
  const settings = () => ({ ...SETTINGS_DEFAULTS, ...(getSetting('statementSettings', null) || {}) });
  const rateFor = c => (c.interest_rate !== null && c.interest_rate !== undefined ? Number(c.interest_rate) : settings().defaultRate);
  const monthLabel = period => new Date(period + '-01T12:00:00').toLocaleDateString('en-US', { month: 'long', year: 'numeric' });

  // ---------- balances ----------
  function openInvoices(customerId) {
    return db.prepare(`SELECT q.id, q.number, q.title, q.customer_id, q.inv_total, q.fin_total, q.invoice_due, q.public_token,
        date(q.invoiced_at, 'localtime') AS inv_date,
        (SELECT COALESCE(SUM(amount), 0) FROM payments p WHERE p.quote_id = q.id) AS paid
      FROM quotes q WHERE q.stage = 'invoice' ${customerId ? 'AND q.customer_id = ?' : ''} ORDER BY q.invoiced_at, q.number`)
      .all(...(customerId ? [customerId] : []))
      .map(q => ({ ...q, balance: r2((q.inv_total || 0) + (q.fin_total || 0) - q.paid) }))
      .filter(q => q.balance > 0.005);
  }
  function lineFor(q, asOf) {
    const due = q.invoice_due || q.inv_date;
    const days = Math.max(0, daysBetween(due, asOf));
    return { id: q.id, number: q.number, title: q.title, inv_date: q.inv_date, due, total: r2(q.inv_total), interest: r2(q.fin_total || 0),
      paid: r2(q.paid), balance: q.balance, days, bucket: bucketOf(days), token: q.public_token };
  }
  const emptyAging = () => Object.fromEntries(BUCKETS.map(b => [b.key, 0]));
  function agingOf(lines) {
    const a = emptyAging();
    for (const l of lines) a[l.bucket] = r2(a[l.bucket] + l.balance);
    return a;
  }

  // Interest that sending this month's statement would add (nothing is saved here).
  function proposedCharges(customer, asOf, period) {
    const rate = rateFor(customer), grace = settings().graceDays;
    if (!(rate > 0)) return [];
    const out = [];
    for (const q of openInvoices(customer.id)) {
      const l = lineFor(q, asOf);
      if (l.days <= grace) continue;
      const principal = r2(Math.max(0, l.total - l.paid));       // payments count against the invoice first: no interest on interest
      if (principal <= 0) continue;
      if (db.prepare('SELECT 1 FROM finance_charges WHERE quote_id = ? AND period = ?').get(q.id, period)) continue;
      const amount = r2(principal * rate / 1200);
      if (amount >= 0.01) out.push({ quote_id: q.id, number: q.number, base: principal, amount, rate, days: l.days });
    }
    return out;
  }

  // Everything a statement shows. `extra` = proposed interest, for previews.
  function buildStatement(customer, asOf, extra = []) {
    const lines = openInvoices(customer.id).map(q => lineFor(q, asOf));
    for (const x of extra) {
      const l = lines.find(y => y.id === x.quote_id);
      if (l) { l.interest = r2(l.interest + x.amount); l.balance = r2(l.balance + x.amount); l.newInterest = x.amount; }
    }
    const s = settings();
    return {
      date: asOf, customer: { id: customer.id, name: customer.name, company: customer.company, address: customer.address, email: customer.email },
      lines, aging: agingOf(lines), total: r2(lines.reduce((t, l) => t + l.balance, 0)),
      newInterest: r2(extra.reduce((t, x) => t + x.amount, 0)), rate: rateFor(customer), graceDays: s.graceDays
    };
  }

  // Customers who owe something right now, with their aging.
  function customersOwing(asOf) {
    const by = new Map();
    for (const q of openInvoices(null)) {
      const l = lineFor(q, asOf);
      const g = by.get(q.customer_id) || { lines: [] };
      g.lines.push(l); by.set(q.customer_id, g);
    }
    const out = [];
    for (const [cid, g] of by) {
      const c = db.prepare('SELECT * FROM customers WHERE id = ?').get(cid);
      if (!c) continue;
      out.push({ c, lines: g.lines, aging: agingOf(g.lines), total: r2(g.lines.reduce((t, l) => t + l.balance, 0)) });
    }
    return out.sort((a, b) => (a.c.company || a.c.name).localeCompare(b.c.company || b.c.name));
  }

  // Save a statement (and, for the monthly run, add the interest) in one step.
  function saveStatement(customer, asOf, period, req) {
    let id;
    const added = [];
    db.exec('BEGIN');
    try {
      if (period) {
        for (const x of proposedCharges(customer, asOf, period)) {
          db.prepare(`INSERT INTO finance_charges (quote_id, customer_id, period, amount, rate, base, days_late, charged_on, created_by)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(x.quote_id, customer.id, period, x.amount, x.rate, x.base, x.days, asOf, req.user.id);
          refreshFin(x.quote_id);
          added.push(x);
        }
      }
      const data = buildStatement(customer, asOf);
      data.newInterest = r2(added.reduce((t, x) => t + x.amount, 0));
      for (const l of data.lines) { const x = added.find(a => a.quote_id === l.id); if (x) l.newInterest = x.amount; }
      const token = crypto.randomBytes(18).toString('base64url');
      id = Number(db.prepare(`INSERT INTO statements (customer_id, period, statement_date, token, data, total, created_by)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(customer.id, period || null, asOf, token, JSON.stringify(data), data.total, req.user.id).lastInsertRowid);
      if (added.length) db.prepare(`UPDATE finance_charges SET statement_id = ? WHERE period = ? AND customer_id = ? AND statement_id IS NULL`).run(id, period, customer.id);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    for (const x of added) {
      ctx.refreshPaid && ctx.refreshPaid(x.quote_id);
      logEvent(x.quote_id, req.user.name, 'Late interest added', `${money(x.amount)} (${x.rate}%/yr on ${money(x.base)}, ${x.days} days past due)`, clientIp(req));
    }
    return db.prepare('SELECT * FROM statements WHERE id = ?').get(id);
  }
  function refreshFin(quoteId) {
    const s = db.prepare('SELECT COALESCE(SUM(amount), 0) AS s FROM finance_charges WHERE quote_id = ? AND waived_at IS NULL').get(quoteId).s;
    db.prepare('UPDATE quotes SET fin_total = ? WHERE id = ?').run(r2(s), quoteId);
  }

  async function emailStatement(st, req) {
    const data = JSON.parse(st.data);
    const to = data.customer.email;
    const shop = shopInfo().name;
    const first = String(data.customer.name || '').trim().split(/\s+/)[0] || 'there';
    const link = `${ctx.publicBase(req)}/s/${st.token}`;
    const late = data.lines.some(l => l.days > 0);
    await ctx.sendBrandedEmail({
      to, subject: `Statement from ${shop}${st.period ? ' – ' + monthLabel(st.period) : ''}`,
      message: `Hi ${first},\n\nHere is your account statement from ${shop}. Your balance is ${money(data.total)}${late ? ', and some invoices are past due' : ''}. You can view and print the statement, with each open invoice, using the button below.\n\nIf you've already sent payment, thank you, and please disregard this statement. Questions? Just reply to this email.\n\nThanks,\n${shop}`,
      button: 'View your statement', link, heading: `Statement · ${fmtDay(st.statement_date)}`, amountLabel: 'Balance due', amount: data.total
    });
    db.prepare("UPDATE statements SET sent_to = ?, method = 'email' WHERE id = ?").run(to, st.id);
  }

  // ---------- who gets the monthly reminder ----------
  function statementUsers() {
    const m = Perm.matrix();
    const positions = Object.keys(m).filter(p => (m[p] || []).includes('statements'));
    if (!positions.length) return [];
    return db.prepare(`SELECT id FROM users WHERE active = 1 AND position IN (${positions.map(() => '?').join(',')})`).all(...positions).map(u => u.id);
  }
  function monthlyCheck() {
    try {
      const period = localDate().slice(0, 7);
      if (getSetting('statementsPrompted', null) === period) return;
      const runs = getSetting('statementRuns', null) || {};
      if (runs[period]) return;
      const owing = customersOwing(localDate());
      if (!owing.length) return;
      notify(statementUsers(), `${monthLabel(period)} statements are ready to review: ${owing.length} customer${owing.length === 1 ? '' : 's'} owe ${money(owing.reduce((t, o) => t + o.total, 0))}`, '/statements', null);
      setSetting('statementsPrompted', period);
    } catch (e) { console.error('Statement reminder check failed:', e.message); }
  }
  setTimeout(monthlyCheck, 5000).unref();
  setInterval(monthlyCheck, 30 * 60 * 1000).unref();

  // Dashboard card until this month's statements are sent or skipped.
  ctx.statementsStatus = req => {
    if (!req.can('statements')) return null;
    const period = localDate().slice(0, 7);
    const runs = getSetting('statementRuns', null) || {};
    if (runs[period]) return null;
    const owing = customersOwing(localDate());
    if (!owing.length) return null;
    return { period, label: monthLabel(period), count: owing.length, total: r2(owing.reduce((t, o) => t + o.total, 0)) };
  };

  const fmtShort = ymd => (ymd ? `${Number(ymd.slice(5, 7))}/${Number(ymd.slice(8, 10))}/${ymd.slice(2, 4)}` : '');
  app.locals.fmtShort = fmtShort;
  const shopView = () => ({ shop: shopInfo(), BUCKETS, money, fmtDay, fmtShort });

  // ---------- the monthly review page ----------
  app.get('/statements', requireLogin, requirePerm('statements'), (req, res) => {
    const asOf = localDate(), period = asOf.slice(0, 7);
    const owing = customersOwing(asOf).map(o => {
      const prop = proposedCharges(o.c, asOf, period);
      return { ...o, prop, newInterest: r2(prop.reduce((t, x) => t + x.amount, 0)), rate: rateFor(o.c),
        sentThisMonth: db.prepare('SELECT id, statement_date, method FROM statements WHERE customer_id = ? AND period = ? ORDER BY id DESC').get(o.c.id, period) };
    });
    const runs = getSetting('statementRuns', null) || {};
    const recent = db.prepare(`SELECT s.*, c.name AS customer_name, c.company AS customer_company, u.name AS by_name FROM statements s
      JOIN customers c ON c.id = s.customer_id LEFT JOIN users u ON u.id = s.created_by ORDER BY s.id DESC LIMIT 40`).all();
    const totals = emptyAging();
    for (const o of owing) for (const b of BUCKETS) totals[b.key] = r2(totals[b.key] + o.aging[b.key]);
    res.render('statements', { title: 'Statements', owing, period, label: monthLabel(period), run: runs[period] || null, recent, totals,
      grand: r2(owing.reduce((t, o) => t + o.total, 0)), set: settings(), emailReady: ctx.emailConfigured && ctx.emailConfigured(), BUCKETS, asOf });
  });

  app.post('/statements/settings', requireLogin, requirePerm('statements'), (req, res) => {
    const rate = Number(req.body.defaultRate), grace = Number(req.body.graceDays);
    if (!(rate >= 0 && rate <= 36) || !(Number.isInteger(grace) && grace >= 0 && grace <= 365)) { flash(req, 'err', 'Rate must be 0–36% and days 0–365.'); return res.redirect('/statements'); }
    setSetting('statementSettings', { defaultRate: r2(rate), graceDays: grace });
    flash(req, 'ok', `Saved. Interest is ${r2(rate)}% per year on balances more than ${grace} days past due (customers with their own rate keep it).`);
    res.redirect('/statements');
  });

  app.post('/statements/skip', requireLogin, requirePerm('statements'), (req, res) => {
    const period = localDate().slice(0, 7);
    const runs = getSetting('statementRuns', null) || {};
    runs[period] = { skipped: true, at: new Date().toISOString(), by: req.user.name };
    setSetting('statementRuns', runs);
    flash(req, 'ok', `${monthLabel(period)} statements skipped. You can still send them from this page any time.`);
    res.redirect('/statements');
  });

  app.post('/statements/send', requireLogin, requirePerm('statements'), async (req, res) => {
    const asOf = localDate(), period = asOf.slice(0, 7);
    const ids = Object.keys(req.body).filter(k => /^c_\d+$/.test(k)).map(k => Number(k.slice(2)));
    if (!ids.length) { flash(req, 'err', 'Check at least one customer.'); return res.redirect('/statements'); }
    const emailReady = ctx.emailConfigured && ctx.emailConfigured();
    const emailed = [], toPrint = [], failed = [];
    for (const id of ids) {
      const c = db.prepare('SELECT * FROM customers WHERE id = ?').get(id);
      if (!c || !openInvoices(c.id).length) continue;
      const st = saveStatement(c, asOf, period, req);
      if (c.email && emailReady && req.body.how !== 'print') {
        try { await emailStatement(st, req); emailed.push(c); }
        catch (e) { console.error('Statement email failed:', e.message); failed.push({ c, why: ctx.friendlyEmailError(e) }); toPrint.push(st.id); }
      } else {
        db.prepare("UPDATE statements SET method = 'print' WHERE id = ?").run(st.id);
        toPrint.push(st.id);
      }
    }
    const runs = getSetting('statementRuns', null) || {};
    const prev = runs[period] && !runs[period].skipped ? runs[period] : { count: 0 };
    runs[period] = { sentAt: new Date().toISOString(), by: req.user.name, count: (prev.count || 0) + emailed.length + toPrint.length };
    setSetting('statementRuns', runs);
    res.render('statements_done', { title: 'Statements sent', emailed, toPrint, failed, label: monthLabel(period) });
  });

  // Preview with this month's interest (nothing saved).
  app.get('/statements/preview/:cid(\\d+)', requireLogin, requirePerm('statements'), (req, res) => {
    const c = db.prepare('SELECT * FROM customers WHERE id = ?').get(Number(req.params.cid));
    if (!c) return res.redirect('/statements');
    const asOf = localDate();
    const st = buildStatement(c, asOf, proposedCharges(c, asOf, asOf.slice(0, 7)));
    res.render('statement_page', { ...shopView(), title: 'Statement preview', docs: [st], banner: 'Preview: nothing has been sent and no interest has been added yet.', back: '/statements', internal: true });
  });

  // Saved statements: one, or several for printing.
  app.get('/statements/print', requireLogin, requirePerm('statements'), (req, res) => {
    const ids = String(req.query.ids || '').split(',').map(Number).filter(n => Number.isInteger(n) && n > 0).slice(0, 300);
    const docs = ids.map(id => db.prepare('SELECT * FROM statements WHERE id = ?').get(id)).filter(Boolean).map(s => ({ ...JSON.parse(s.data), period: s.period }));
    res.render('statement_page', { ...shopView(), title: 'Print statements', docs, banner: `${docs.length} statement${docs.length === 1 ? '' : 's'}. Each prints on its own page.`, back: '/statements', internal: true, autoPrint: true });
  });
  app.get('/statements/:id(\\d+)', requireLogin, requirePerm('statements'), (req, res) => {
    const s = db.prepare('SELECT * FROM statements WHERE id = ?').get(Number(req.params.id));
    if (!s) return res.redirect('/statements');
    res.render('statement_page', { ...shopView(), title: 'Statement', docs: [{ ...JSON.parse(s.data), period: s.period }],
      banner: `Saved statement${s.sent_to ? ', emailed to ' + s.sent_to : s.method === 'print' ? ', for printing' : ''}.`, back: `/customers/${s.customer_id}`, internal: true });
  });

  // Customer's own link (no sign-in): the statement as it was sent.
  app.get('/s/:token', (req, res) => {
    if (!/^[A-Za-z0-9_-]{20,40}$/.test(req.params.token)) return res.status(404).render('error', { title: 'Not found', message: 'That link isn\'t valid.' });
    const s = db.prepare('SELECT * FROM statements WHERE token = ?').get(req.params.token);
    if (!s) return res.status(404).render('error', { title: 'Not found', message: 'That statement link isn\'t valid. Please contact us.' });
    res.render('statement_page', { ...shopView(), title: 'Statement', docs: [{ ...JSON.parse(s.data), period: s.period }], banner: null, internal: false,
      base: ctx.publicBase(req) });
  });

  // Any-time statement from the customer page (no interest added).
  app.get('/customers/:id(\\d+)/statement', requireLogin, requirePerm('statements'), (req, res) => {
    const c = db.prepare('SELECT * FROM customers WHERE id = ?').get(Number(req.params.id));
    if (!c) return res.redirect('/customers');
    const st = buildStatement(c, localDate());
    res.render('statement_page', { ...shopView(), title: 'Statement', docs: [st], banner: 'Current statement. Emailing or printing it doesn\'t add interest; that only happens with the monthly statements.',
      back: `/customers/${c.id}`, internal: true, emailFor: c });
  });
  app.post('/customers/:id(\\d+)/statement/email', requireLogin, requirePerm('statements'), async (req, res) => {
    const c = db.prepare('SELECT * FROM customers WHERE id = ?').get(Number(req.params.id));
    if (!c) return res.redirect('/customers');
    if (!c.email) { flash(req, 'err', 'This customer has no email address. Add one, or print the statement.'); return res.redirect(`/customers/${c.id}/statement`); }
    if (!(ctx.emailConfigured && ctx.emailConfigured())) { flash(req, 'err', 'Set up email first under Admin → Email.'); return res.redirect(`/customers/${c.id}/statement`); }
    const st = saveStatement(c, localDate(), null, req);
    try { await emailStatement(st, req); flash(req, 'ok', `Statement emailed to ${c.email}.`); }
    catch (e) { flash(req, 'err', ctx.friendlyEmailError(e)); }
    res.redirect(`/customers/${c.id}`);
  });

  app.post('/finance-charges/:id(\\d+)/waive', requireLogin, requirePerm('statements'), (req, res) => {
    const f = db.prepare('SELECT * FROM finance_charges WHERE id = ?').get(Number(req.params.id));
    if (!f) return res.redirect('/invoices');
    if (!f.waived_at) {
      db.prepare("UPDATE finance_charges SET waived_at = datetime('now'), waived_by = ? WHERE id = ?").run(req.user.id, f.id);
      refreshFin(f.quote_id);
      ctx.refreshPaid && ctx.refreshPaid(f.quote_id);
      logEvent(f.quote_id, req.user.name, 'Waived late interest', money(f.amount), clientIp(req));
      flash(req, 'ok', `Waived ${money(f.amount)} of interest.`);
    }
    res.redirect(`/quotes/${f.quote_id}#payments`);
  });

  // ---------- A/R aging report ----------
  app.get('/reports/ar', requireLogin, requirePerm('view_reports', 'statements'), (req, res) => {
    const asOf = localDate();
    const owing = customersOwing(asOf);
    const detail = req.query.detail === '1';
    const totals = emptyAging();
    for (const o of owing) for (const b of BUCKETS) totals[b.key] = r2(totals[b.key] + o.aging[b.key]);
    const grand = r2(owing.reduce((t, o) => t + o.total, 0));
    const interest = r2(db.prepare(`SELECT COALESCE(SUM(f.amount), 0) AS s FROM finance_charges f JOIN quotes q ON q.id = f.quote_id
      WHERE f.waived_at IS NULL AND q.stage = 'invoice'`).get().s);
    if (req.query.format === 'csv') {
      const cell = v => { let s = String(v ?? ''); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
      const rows = [['Customer', 'Company', 'Invoice', 'Invoice date', 'Due', 'Days past due', ...BUCKETS.map(b => b.name), 'Total']];
      for (const o of owing) {
        if (detail) for (const l of o.lines) rows.push([o.c.name, o.c.company || '', l.number, l.inv_date, l.due, l.days, ...BUCKETS.map(b => (l.bucket === b.key ? l.balance.toFixed(2) : '')), l.balance.toFixed(2)]);
        else rows.push([o.c.name, o.c.company || '', '', '', '', '', ...BUCKETS.map(b => o.aging[b.key].toFixed(2)), o.total.toFixed(2)]);
      }
      rows.push(['Total', '', '', '', '', '', ...BUCKETS.map(b => totals[b.key].toFixed(2)), grand.toFixed(2)]);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="accounts-receivable-${asOf}.csv"`);
      return res.send('﻿' + rows.map(r => r.map(cell).join(',')).join('\r\n'));
    }
    res.render('report_ar', { title: 'Accounts receivable', owing, totals, grand, detail, asOf, BUCKETS, interest });
  });

  ctx.statementsFor = customerId => db.prepare('SELECT id, statement_date, period, total, sent_to, method FROM statements WHERE customer_id = ? ORDER BY id DESC LIMIT 12').all(customerId);
  ctx.customerBalance = customerId => { const lines = openInvoices(customerId).map(q => lineFor(q, localDate())); return { aging: agingOf(lines), total: r2(lines.reduce((t, l) => t + l.balance, 0)) }; };
  ctx.interestRateFor = rateFor;
  ctx.AGING_BUCKETS = BUCKETS;
  ctx.statementSettings = settings;
};
