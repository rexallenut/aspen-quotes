// Quote -> Job -> Invoice workflow, scheduling, assignments, payments,
// follow-ups, dashboard, production calendar and in-app notifications.
module.exports = function (app, ctx) {
  const { db, logEvent, requireLogin, requireOwner, flash, money, localDate, addDays, loadQuote, clientIp,
    shopInfo, notify, ownerIds, followUpDays, FOLLOWUP_SQL, JOB_STATUSES, Pricing } = ctx;

  // ---------- helpers ----------
  const paymentsFor = id => db.prepare(`SELECT p.*, u.name AS by_name FROM payments p LEFT JOIN users u ON u.id = p.created_by
    WHERE p.quote_id = ? ORDER BY p.paid_on, p.id`).all(id);
  const paidSum = id => Pricing.r2(db.prepare('SELECT COALESCE(SUM(amount), 0) AS s FROM payments WHERE quote_id = ?').get(id).s);
  // What the customer owes in total: frozen invoice total once invoiced, otherwise the live quote total.
  // Invoices also include any late interest added on statements.
  const amountDue = q => (q.stage === 'invoice' && q.inv_total !== null && q.inv_total !== undefined ? q.inv_total + (q.fin_total || 0) : q.total);
  const activeUsers = () => db.prepare('SELECT id, name, department_id FROM users WHERE active = 1 ORDER BY name').all();
  const departments = () => db.prepare('SELECT * FROM departments WHERE active = 1 ORDER BY name').all();
  const prodDepts = () => db.prepare('SELECT * FROM departments WHERE active = 1 AND production = 1 ORDER BY name').all();

  // ---------- production calendars ----------
  // Which calendar each decoration method goes to by default (editable on Team & departments).
  const DEFAULT_METHOD_CALENDAR = {
    embroidery: 'Embroidery', patch: 'Embroidery',
    screen: 'Screen Print', silicone: 'Screen Print', 'specialty-ink': 'Screen Print',
    dtf: 'Heat Press', vinyl: 'Heat Press', 'sp-transfer': 'Heat Press',
    laser: 'Promo', 'promo-product': 'Promo'
  };
  function methodCalendarMap() {
    const saved = ctx.getSetting('methodCalendars', null);
    if (saved) {
      if (!('promo-product' in saved)) {
        const promo = db.prepare("SELECT id FROM departments WHERE name LIKE 'promo%' AND production = 1 AND active = 1 ORDER BY id").get();
        if (promo) saved['promo-product'] = promo.id;
      }
      return saved;
    }
    const out = {};
    for (const [m, name] of Object.entries(DEFAULT_METHOD_CALENDAR)) {
      const d = name === 'Promo'
        ? db.prepare("SELECT id FROM departments WHERE name LIKE 'promo%' AND production = 1 ORDER BY id").get()
        : db.prepare('SELECT id FROM departments WHERE name = ?').get(name);
      if (d) out[m] = d.id;
    }
    return out;
  }
  ctx.methodCalendarMap = methodCalendarMap;
  const calendarsOf = id => db.prepare(`SELECT d.* FROM quote_departments qd JOIN departments d ON d.id = qd.department_id
    WHERE qd.quote_id = ? ORDER BY d.name`).all(id);
  function setCalendars(id, deptIds) {
    const valid = new Set(prodDepts().map(d => d.id));
    const ids = [...new Set(deptIds.map(Number))].filter(d => valid.has(d));
    // Keep each department's status, date and person; add new ones starting from the job's date and person.
    const keep = ids.length ? ids.map(() => '?').join(',') : 'NULL';
    db.prepare(`DELETE FROM quote_departments WHERE quote_id = ? AND department_id NOT IN (${keep})`).run(id, ...ids);
    const q0 = db.prepare('SELECT production_date, assigned_to FROM quotes WHERE id = ?').get(id) || {};
    for (const d of ids) db.prepare(`INSERT OR IGNORE INTO quote_departments (quote_id, department_id, production_date, assigned_to, updated_at)
      VALUES (?, ?, ?, ?, datetime('now'))`).run(id, d, q0.production_date || null, q0.assigned_to || null);
    // Main department (used by older reports and the time clock) = first calendar.
    db.prepare('UPDATE quotes SET department_id = ? WHERE id = ?').run(ids[0] || null, id);
    if (ctx.promoSetup) ctx.promoSetup(id);
    return ids;
  }
  // Suggest calendars from the decoration methods on the job's designs.
  function autoCalendars(id) {
    const map = methodCalendarMap();
    const methods = db.prepare('SELECT DISTINCT method_id FROM designs WHERE quote_id = ?').all(id).map(r => r.method_id);
    const hasProducts = db.prepare("SELECT 1 FROM quote_items WHERE quote_id = ? AND kind = 'product' LIMIT 1").get(id);
    if (hasProducts && map['promo-product']) methods.push('promo-product');
    return [...new Set(methods.map(m => map[m]).filter(Boolean))];
  }
  // One-time: give existing jobs a calendar.
  for (const j of db.prepare(`SELECT q.id, q.department_id FROM quotes q WHERE q.stage IN ('job', 'invoice')
      AND NOT EXISTS (SELECT 1 FROM quote_departments qd WHERE qd.quote_id = q.id)`).all()) {
    const auto = autoCalendars(j.id);
    const ids = auto.length ? auto : (j.department_id ? [j.department_id] : []);
    if (ids.length) setCalendars(j.id, ids);
  }
  const IN_DEPT = 'EXISTS (SELECT 1 FROM quote_departments qd WHERE qd.quote_id = q.id AND qd.department_id = ?)';
  const NO_CAL = 'NOT EXISTS (SELECT 1 FROM quote_departments qd WHERE qd.quote_id = q.id)';
  ctx.IN_DEPT = IN_DEPT;
  ctx.setCalendars = setCalendars; ctx.autoCalendars = autoCalendars; ctx.refreshPaid = refreshPaid;
  // The calendar a person sees first: their own department's, if it has one.
  const myCalendar = userId => {
    const r = db.prepare('SELECT d.id FROM users u JOIN departments d ON d.id = u.department_id WHERE u.id = ? AND d.production = 1 AND d.active = 1').get(userId);
    return r ? r.id : 0;
  };
  const isYmd = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
  const ymdOrNull = v => (isYmd(v) ? v : null);

  ctx.refreshPaid = id => refreshPaid(id);
  function refreshPaid(id) {
    const q = db.prepare('SELECT * FROM quotes WHERE id = ?').get(id);
    if (!q) return;
    const paid = paidSum(id);
    const fully = q.stage === 'invoice' && paid >= Pricing.r2(amountDue(q)) - 0.005;
    if (fully && !q.paid_at) db.prepare('UPDATE quotes SET paid_at = datetime(\'now\') WHERE id = ?').run(id);
    if (!fully && q.paid_at) db.prepare('UPDATE quotes SET paid_at = NULL WHERE id = ?').run(id);
  }

  // Extra data for the quote/job/invoice page and the customer page.
  ctx.jobExtras = q => {
    const payments = paymentsFor(q.id);
    const paid = Pricing.r2(payments.reduce((s, p) => s + p.amount, 0));
    const due = Pricing.r2(amountDue(q));
    const expenses = db.prepare('SELECT * FROM expenses WHERE quote_id = ? ORDER BY spent_on').all(q.id);
    const finCharges = db.prepare(`SELECT f.*, u.name AS waived_name FROM finance_charges f LEFT JOIN users u ON u.id = f.waived_by
      WHERE f.quote_id = ? ORDER BY f.charged_on, f.id`).all(q.id);
    return {
      payments, paid, balance: Pricing.r2(due - paid), amountDue: due, expenses, finCharges,
      expenseTotal: Pricing.r2(expenses.reduce((s, e) => s + e.amount, 0)),
      users: activeUsers(), departments: departments(), prodDepts: prodDepts(),
      calendars: calendarsOf(q.id), suggestedCalendars: autoCalendars(q.id),
      assignee: q.assigned_to ? db.prepare('SELECT id, name FROM users WHERE id = ?').get(q.assigned_to) : null,
      department: q.department_id ? db.prepare('SELECT * FROM departments WHERE id = ?').get(q.department_id) : null
    };
  };

  const get = id => db.prepare('SELECT * FROM quotes WHERE id = ?').get(Number(id));
  // A job-wide status picked on the jobs list or job page: every department gets it.
  function applyToDepts(id, status, issue) {
    const st = status === 'complete' ? 'done' : status;
    if (!ctx.DEPT_STATUSES[st]) return;
    db.prepare(`UPDATE quote_departments SET status = ?, issue = CASE WHEN ? = 'issue' THEN COALESCE(?, issue, 'See notes') ELSE NULL END,
      done_at = CASE WHEN ? = 'done' THEN COALESCE(done_at, datetime('now')) ELSE NULL END, updated_at = datetime('now') WHERE quote_id = ?`)
      .run(st, st, issue ? String(issue).slice(0, 300) : null, st, id);
  }

  // ---------- follow-ups ----------
  app.post('/quotes/:id/followup', requireLogin, (req, res) => {
    const q = get(req.params.id); if (!q) return res.redirect('/quotes');
    const note = String(req.body.note || '').trim().slice(0, 500);
    db.prepare('UPDATE quotes SET last_followup_at = datetime(\'now\'), updated_at = datetime(\'now\') WHERE id = ?').run(q.id);
    logEvent(q.id, req.user.name, 'Followed up with customer', note || null, clientIp(req));
    flash(req, 'ok', `Follow-up logged for #${q.number}. It will come back to the follow-up list in ${followUpDays()} days if there's still no answer.`);
    res.redirect(req.body.back === 'list' ? '/quotes?status=followup' : `/quotes/${q.id}`);
  });

  // ---------- quote -> job ----------
  app.post('/quotes/:id/convert', requireLogin, ctx.requirePerm('edit_quotes'), (req, res) => {
    const q = get(req.params.id); if (!q) return res.redirect('/quotes');
    if (q.stage !== 'quote') return res.redirect(`/quotes/${q.id}`);
    // A charge account can't go over its credit limit.
    const over = ctx.creditBlock(q);
    if (over) {
      flash(req, 'err', `Can't start this job: it would put the account ${money(over.over)} over its ${money(over.limit)} credit limit (${money(over.used)} already owed or in progress). An Owner or Manager can raise the limit on the customer's page, or collect a payment first.`);
      return res.redirect(`/quotes/${q.id}#workflow`);
    }
    // Every job needs a due (in-hands) date, so it can show up as due or late.
    const dueDate = (/^\d{4}-\d{2}-\d{2}$/.test(String(req.body.due_date || '')) ? req.body.due_date : null) || q.due_date;
    if (!dueDate) {
      flash(req, 'err', 'Enter the due date (when the customer needs it) to start the job.');
      return res.redirect(`/quotes/${q.id}#workflow`);
    }
    const rush = ctx.checkStaffDate(req, q, dueDate);
    if (rush.error) { flash(req, 'err', rush.error); return res.redirect(`/quotes/${q.id}#workflow`); }
    ctx.logRush(req, q, rush);
    // The required deposit has to be paid first (or skipped by someone allowed to).
    const dep = ctx.depositFor(q);
    let skipped = false;
    if (dep.due > 0.004) {
      if (!(req.body.skip_deposit && req.can('skip_deposit'))) {
        flash(req, 'err', `The ${money(dep.required)} deposit isn't paid yet (${money(dep.due)} still due). Record it or take a card payment under Payments first${req.can('skip_deposit') ? ', or check "Start without the deposit"' : ''}.`);
        return res.redirect(`/quotes/${q.id}#workflow`);
      }
      skipped = true;
    }
    if (q.status !== 'approved') {
      const who = String(req.body.approved_name || '').trim().slice(0, 120);
      if (!who) { flash(req, 'err', 'Enter who approved it (for example "Jordan, by phone").'); return res.redirect(`/quotes/${q.id}#workflow`); }
      db.prepare('UPDATE quotes SET status = \'approved\', approved_at = datetime(\'now\'), approved_name = ? WHERE id = ?').run(who, q.id);
      logEvent(q.id, req.user.name, 'Marked approved on the customer\'s behalf', who, clientIp(req));
    }
    if (skipped) {
      db.prepare('UPDATE quotes SET deposit_skipped_by = ? WHERE id = ?').run(req.user.name, q.id);
      logEvent(q.id, req.user.name, 'Started without the deposit', `${money(dep.due)} of ${money(dep.required)} not yet paid`, clientIp(req));
    }
    // Optional items the customer didn't choose are dropped from the job; the choice is logged.
    const dropped = db.prepare('SELECT description FROM quote_items WHERE quote_id = ? AND option_group IS NOT NULL AND option_selected = 0').all(q.id).map(r => r.description);
    if (dropped.length) {
      db.prepare('DELETE FROM quote_items WHERE quote_id = ? AND option_group IS NOT NULL AND option_selected = 0').run(q.id);
      logEvent(q.id, req.user.name, 'Left out options not chosen', dropped.join(', '), clientIp(req));
    }
    db.prepare('UPDATE quote_items SET option_group = NULL, option_recommended = 0, option_selected = 1 WHERE quote_id = ?').run(q.id);
    db.prepare('UPDATE quotes SET stage = \'job\', job_at = datetime(\'now\'), job_status = \'new\', blank_status = \'new\', due_date = ?, updated_at = datetime(\'now\') WHERE id = ?').run(dueDate, q.id);
    const cals = setCalendars(q.id, autoCalendars(q.id));
    const names = cals.map(id => db.prepare('SELECT name FROM departments WHERE id = ?').get(id).name);
    logEvent(q.id, req.user.name, 'Converted to job', names.length ? `Calendar: ${names.join(', ')}` : 'No calendar matched the designs', clientIp(req));
    flash(req, names.length ? 'ok' : 'err', names.length
      ? `Quote #${q.number} is now Job #${q.number}, on the ${names.join(' and ')} calendar. Schedule it and assign someone below.`
      : `Quote #${q.number} is now Job #${q.number}. Choose which calendar it belongs on below.`);
    res.redirect(`/quotes/${q.id}#workflow`);
  });

  // ---------- scheduling, assignment, status ----------
  app.post('/jobs/:id/schedule', requireLogin, ctx.requirePerm('edit_jobs'), (req, res) => {
    const q = get(req.params.id); if (!q || q.stage === 'quote') return res.redirect('/jobs');
    const b = req.body;
    const assigned = Number(b.assigned_to) || null;
    const depts = ctx.deptRows(q.id);
    // With departments, the press date is set per department; without, here.
    const prodDate = depts.length ? q.production_date : ymdOrNull(b.production_date);
    if (!depts.length) {
      const blocked = ctx.holdCheck(req, q, prodDate, q.production_date);
      if (blocked) { flash(req, 'err', blocked); return res.redirect(`/quotes/${q.id}#workflow`); }
    }
    if (q.due_date && !ymdOrNull(b.due_date)) { flash(req, 'err', 'A job needs a due date.'); return res.redirect(`/quotes/${q.id}#workflow`); }
    const rush = ctx.checkStaffDate(req, q, b.due_date);
    if (rush.error) { flash(req, 'err', rush.error); return res.redirect(`/quotes/${q.id}#workflow`); }
    ctx.logRush(req, q, rush);
    let status = JOB_STATUSES[b.job_status] ? b.job_status : q.job_status;
    const blank = ctx.BLANK_STATUSES.includes(status) ? status : (q.blank_status || 'new');
    if (depts.length && !ctx.BLANK_STATUSES.includes(status) && status !== q.job_status) applyToDepts(q.id, status);
    if (depts.length) status = q.job_status;
    db.prepare(`UPDATE quotes SET order_date = ?, production_date = ?, due_date = ?, assigned_to = ?, job_status = ?, blank_status = ?,
      completed_at = CASE WHEN ? = 'complete' THEN COALESCE(completed_at, datetime('now')) ELSE NULL END, updated_at = datetime('now') WHERE id = ?`)
      .run(ymdOrNull(b.order_date), prodDate, ymdOrNull(b.due_date), assigned, status, blank, status, q.id);
    const changes = [];
    if (blank !== (q.blank_status || 'new')) changes.push(`blanks: ${JOB_STATUSES[blank]}`);
    if (b.calendars_sent) {
      const before = calendarsOf(q.id).map(d => d.id).sort().join(',');
      const picked = prodDepts().filter(d => b[`cal_${d.id}`]).map(d => d.id);
      const after = setCalendars(q.id, picked).sort().join(',');
      if (before !== after) changes.push(`calendars: ${calendarsOf(q.id).map(d => d.name).join(', ') || 'none'}`);
      if (!picked.length) flash(req, 'err', 'Saved, but this job isn\'t on any production calendar. Check at least one.');
    }
    if (assigned !== q.assigned_to) {
      const u = assigned ? db.prepare('SELECT name FROM users WHERE id = ?').get(assigned) : null;
      changes.push(u ? `assigned to ${u.name}` : 'unassigned');
      if (assigned) {
        const c = db.prepare('SELECT name, company FROM customers WHERE id = ?').get(q.customer_id);
        notify([assigned], `You were assigned Job #${q.number} (${c.company || c.name})${b.production_date ? `, production ${b.production_date}` : ''}`, `/quotes/${q.id}`, req.user.id);
      }
    }
    if (status !== q.job_status && !depts.length) {
      changes.push(`status: ${JOB_STATUSES[status]}`);
      if (status === 'complete') notify(ownerIds(), `Job #${q.number} is complete and ready to invoice`, `/quotes/${q.id}#workflow`, req.user.id);
    }
    if (!depts.length && (prodDate || null) !== (q.production_date || null)) changes.push(`production ${prodDate || 'unscheduled'}`);
    if ((ymdOrNull(b.order_date) || null) !== (q.order_date || null)) changes.push(`order blanks ${b.order_date || 'not set'}`);
    logEvent(q.id, req.user.name, 'Updated job', changes.join(', ') || 'schedule saved', clientIp(req));
    ctx.syncJob(q.id, req.user.id);
    ctx.autoOrderDate(q.id);
    if (!req.session.flash) flash(req, 'ok', 'Job updated.');
    res.redirect(req.body.back && /^\/(?![\/\\])/.test(String(req.body.back)) ? String(req.body.back) : `/quotes/${q.id}#workflow`);
  });

  // Quick status change from the jobs list
  app.post('/jobs/:id/status', requireLogin, (req, res) => {
    const q = get(req.params.id); if (!q || q.stage !== 'job') return res.redirect('/jobs');
    const status = JOB_STATUSES[req.body.job_status] && req.body.job_status !== 'dept_done' ? req.body.job_status : q.job_status;
    if (status !== q.job_status) {
      const hasDepts = ctx.deptRows(q.id).length;
      if (ctx.BLANK_STATUSES.includes(status)) db.prepare("UPDATE quotes SET blank_status = ?, updated_at = datetime('now') WHERE id = ?").run(status, q.id);
      if (hasDepts && !ctx.BLANK_STATUSES.includes(status)) applyToDepts(q.id, status, req.body.issue);
      if (!hasDepts) {
        db.prepare(`UPDATE quotes SET job_status = ?, completed_at = CASE WHEN ? = 'complete' THEN COALESCE(completed_at, datetime('now')) ELSE NULL END,
          updated_at = datetime('now') WHERE id = ?`).run(status, status, q.id);
        if (status === 'complete') notify(ownerIds(), `Job #${q.number} is complete and ready to invoice`, `/quotes/${q.id}#workflow`, req.user.id);
      }
      logEvent(q.id, req.user.name, 'Updated job', `status: ${JOB_STATUSES[status]}`, clientIp(req));
      ctx.syncJob(q.id, req.user.id);
    }
    res.redirect(req.get('Referer') || '/jobs');
  });

  // ---------- job -> invoice ----------
  app.post('/jobs/:id/invoice', requireLogin, ctx.requirePerm('edit_invoices'), (req, res) => {
    const q = get(req.params.id); if (!q || q.stage !== 'job') return res.redirect('/jobs');
    const data = loadQuote(q.id);
    const t = data.totals;
    const terms = Number(shopInfo().invoiceTermsDays) || 0;
    db.prepare(`UPDATE quotes SET stage = 'invoice', job_status = 'complete', completed_at = COALESCE(completed_at, datetime('now')),
      invoiced_at = datetime('now'), invoice_due = ?, inv_subtotal = ?, inv_discount = ?, inv_tax = ?, inv_tax_rate = ?, inv_total = ?,
      total = ?, updated_at = datetime('now') WHERE id = ?`)
      .run(addDays(localDate(), terms), t.subtotal, t.discount, t.tax, t.taxRate, t.total, t.total, q.id);
    refreshPaid(q.id);
    logEvent(q.id, req.user.name, 'Created invoice', `Total ${money(t.total)}`, clientIp(req));
    flash(req, 'ok', `Invoice #${q.number} created for ${money(t.total)}. Send the customer link so they can see it.`);
    res.redirect(`/quotes/${q.id}#workflow`);
  });
  app.post('/invoices/:id/void', requireLogin, ctx.requirePerm('void_invoices'), (req, res) => {
    const q = get(req.params.id); if (!q || q.stage !== 'invoice') return res.redirect('/invoices');
    db.prepare(`UPDATE quotes SET stage = 'job', invoiced_at = NULL, invoice_due = NULL, inv_subtotal = NULL, inv_discount = NULL,
      inv_tax = NULL, inv_tax_rate = NULL, inv_total = NULL, paid_at = NULL, updated_at = datetime('now') WHERE id = ?`).run(q.id);
    logEvent(q.id, req.user.name, 'Voided invoice', 'Moved back to a job. Payments were kept.', clientIp(req));
    flash(req, 'ok', `Invoice voided. #${q.number} is a job again.`);
    res.redirect(`/quotes/${q.id}#workflow`);
  });

  // ---------- payments (deposits or invoice payments) ----------
  app.post('/quotes/:id/payments', requireLogin, ctx.requirePerm('edit_invoices', 'take_payments'), (req, res) => {
    const q = get(req.params.id); if (!q) return res.redirect('/quotes');
    const amount = Pricing.r2(Number(req.body.amount));
    if (!(amount > 0)) { flash(req, 'err', 'Enter a payment amount.'); return res.redirect(`/quotes/${q.id}#payments`); }
    const method = String(req.body.method || '').trim().slice(0, 40) || null;
    const on = isYmd(req.body.paid_on) ? req.body.paid_on : localDate();
    db.prepare('INSERT INTO payments (quote_id, amount, method, paid_on, note, created_by) VALUES (?, ?, ?, ?, ?, ?)')
      .run(q.id, amount, method, on, String(req.body.note || '').trim().slice(0, 300) || null, req.user.id);
    refreshPaid(q.id);
    logEvent(q.id, req.user.name, 'Recorded payment', `${money(amount)}${method ? ' by ' + method : ''} on ${on}`, clientIp(req));
    const after = get(q.id);
    flash(req, 'ok', after.paid_at ? `Payment recorded. Invoice #${q.number} is paid in full.` : `Payment of ${money(amount)} recorded.`);
    res.redirect(`/quotes/${q.id}#payments`);
  });
  app.post('/quotes/:id/payments/:pid/delete', requireLogin, ctx.requirePerm('void_invoices'), (req, res) => {
    const q = get(req.params.id); if (!q) return res.redirect('/quotes');
    const p = db.prepare('SELECT * FROM payments WHERE id = ? AND quote_id = ?').get(Number(req.params.pid), q.id);
    if (p) {
      db.prepare('DELETE FROM payments WHERE id = ?').run(p.id);
      refreshPaid(q.id);
      logEvent(q.id, req.user.name, 'Deleted payment', `${money(p.amount)} from ${p.paid_on}`, clientIp(req));
    }
    res.redirect(`/quotes/${q.id}#payments`);
  });

  // ---------- lists ----------
  // Working lists (dashboard, calendar, jobs, invoices) never include archived items.
  const listSql = archived => `SELECT q.*, c.name AS customer_name, c.company AS customer_company, c.price_type AS customer_type,
      u.name AS assignee_name, d.name AS department_name,
      (SELECT COALESCE(SUM(amount), 0) FROM payments p WHERE p.quote_id = q.id) AS paid
    FROM (SELECT * FROM quotes WHERE archived_at IS ${archived ? 'NOT ' : ''}NULL) q JOIN customers c ON c.id = q.customer_id
    LEFT JOIN users u ON u.id = q.assigned_to LEFT JOIN departments d ON d.id = q.department_id`;
  const LIST_SQL = listSql(false), ARCHIVED_SQL = listSql(true);

  app.get('/jobs', requireLogin, (req, res) => {
    const f = { status: JOB_STATUSES[req.query.status] ? req.query.status : '',
      dept: req.query.dept === undefined ? myCalendar(req.user.id) : Number(req.query.dept) || 0,
      who: req.query.who === 'me' ? req.user.id : Number(req.query.who) || 0, sched: req.query.sched || '' };
    let where = `q.stage = 'job'`; const args = [];
    if (f.status) { where += ' AND q.job_status = ?'; args.push(f.status); }
    if (f.dept === -1) where += ` AND ${NO_CAL}`;
    else if (f.dept) { where += ` AND ${IN_DEPT}`; args.push(f.dept); }
    if (f.who) { where += ' AND q.assigned_to = ?'; args.push(f.who); }
    if (f.sched === 'no') where += ' AND q.production_date IS NULL';
    const archived = req.query.archived === '1' && req.can('archive');
    const jobs = archived ? db.prepare(`${ARCHIVED_SQL} WHERE q.stage = 'job' ORDER BY q.archived_at DESC LIMIT 300`).all()
      : db.prepare(`${LIST_SQL} WHERE ${where} ORDER BY q.production_date IS NULL, q.production_date, q.due_date IS NULL, q.due_date, q.number`).all(...args);
    // Tab counts follow the department and person filters (not the status tab itself).
    let cWhere = `q.stage = 'job' AND q.archived_at IS NULL`; const cArgs = [];
    if (f.dept === -1) cWhere += ` AND ${NO_CAL}`; else if (f.dept) { cWhere += ` AND ${IN_DEPT}`; cArgs.push(f.dept); }
    if (f.who) { cWhere += ' AND q.assigned_to = ?'; cArgs.push(f.who); }
    if (f.sched === 'no') cWhere += ' AND q.production_date IS NULL';
    const counts = Object.fromEntries(db.prepare(`SELECT q.job_status, COUNT(*) AS n FROM quotes q WHERE ${cWhere} GROUP BY q.job_status`).all(...cArgs).map(r => [r.job_status, r.n]));
    counts.all = Object.values(counts).reduce((a, n) => a + n, 0);
    counts.archived = db.prepare("SELECT COUNT(*) AS n FROM quotes WHERE stage = 'job' AND archived_at IS NOT NULL").get().n;
    const calMap = {};
    for (const r of db.prepare(`SELECT qd.quote_id, qd.status, qd.production_date, d.name FROM quote_departments qd JOIN departments d ON d.id = qd.department_id ORDER BY d.name`).all()) (calMap[r.quote_id] = calMap[r.quote_id] || []).push(r);
    for (const j of jobs) j.holds = ctx.holdsFor(j);
    res.render('jobs', { DEPT_STATUSES: ctx.DEPT_STATUSES, title: 'Jobs', jobs, f, counts, users: activeUsers(), departments: prodDepts(), calMap, archived });
  });

  app.get('/invoices', requireLogin, ctx.requirePerm('view_invoices'), (req, res) => {
    let show = ['unpaid', 'paid', 'all', 'archived'].includes(req.query.show) ? req.query.show : 'unpaid';
    if (show === 'archived' && !req.can('archive')) show = 'unpaid';
    const where = show === 'unpaid' ? 'AND q.paid_at IS NULL' : show === 'paid' ? 'AND q.paid_at IS NOT NULL' : '';
    const invoices = db.prepare(`${show === 'archived' ? ARCHIVED_SQL : LIST_SQL} WHERE q.stage = 'invoice' ${where} ORDER BY q.invoiced_at DESC LIMIT 500`).all();
    const archivedCount = db.prepare("SELECT COUNT(*) AS n FROM quotes WHERE stage = 'invoice' AND archived_at IS NOT NULL").get().n;
    const outstanding = Pricing.r2(db.prepare(`SELECT COALESCE(SUM(q.inv_total + q.fin_total - (SELECT COALESCE(SUM(amount),0) FROM payments p WHERE p.quote_id = q.id)), 0) AS s
      FROM quotes q WHERE q.stage = 'invoice' AND q.paid_at IS NULL`).get().s);
    res.render('invoices', { title: 'Invoices', invoices, show, outstanding, archivedCount });
  });

  // ---------- dashboard ----------
  app.get('/dashboard', requireLogin, (req, res) => {
    const today = localDate();
    const days = followUpDays();
    const d = {
      followups: db.prepare(`${LIST_SQL} WHERE ${FOLLOWUP_SQL} ORDER BY COALESCE(q.last_followup_at, q.sent_at)`).all(days),
      changes: db.prepare(`${LIST_SQL} WHERE q.stage = 'quote' AND (q.status = 'changes_requested'
        OR EXISTS (SELECT 1 FROM mockups m WHERE m.quote_id = q.id AND m.status = 'changes')) ORDER BY q.updated_at DESC`).all(),
      approved: db.prepare(`${LIST_SQL} WHERE q.stage = 'quote' AND q.status = 'approved' ORDER BY q.approved_at`).all(),
      unscheduled: db.prepare(`${LIST_SQL} WHERE q.stage = 'job' AND q.production_date IS NULL ORDER BY q.due_date IS NULL, q.due_date`).all(),
      requests: db.prepare(`${LIST_SQL} WHERE q.stage = 'quote' AND q.status = 'request' ORDER BY q.created_at`).all(),
      noCalendar: db.prepare(`${LIST_SQL} WHERE q.stage = 'job' AND ${NO_CAL} ORDER BY q.number`).all(),
      toOrder: db.prepare(`${LIST_SQL} WHERE q.stage = 'job' AND q.job_status = 'new' AND q.order_date IS NOT NULL AND q.order_date <= ? ORDER BY q.order_date`).all(addDays(today, 2)),
      today: db.prepare(`${LIST_SQL} WHERE q.stage = 'job' AND q.production_date = ? ORDER BY q.number`).all(today),
      dueSoon: db.prepare(`${LIST_SQL} WHERE q.stage = 'job' AND q.due_date IS NOT NULL AND q.due_date <= ? AND q.job_status != 'complete' ORDER BY q.due_date`).all(addDays(today, 7)),
      toInvoice: db.prepare(`${LIST_SQL} WHERE q.stage = 'job' AND q.job_status = 'complete' ORDER BY q.completed_at`).all(),
      unpaid: db.prepare(`${LIST_SQL} WHERE q.stage = 'invoice' AND q.paid_at IS NULL ORDER BY q.invoice_due`).all(),
      mine: db.prepare(`${LIST_SQL} WHERE q.stage = 'job' AND q.assigned_to = ? ORDER BY q.production_date IS NULL, q.production_date`).all(req.user.id),
      notes: db.prepare('SELECT * FROM notifications WHERE user_id = ? AND read_at IS NULL ORDER BY id DESC LIMIT 8').all(req.user.id)
    };
    const monthStart = today.slice(0, 8) + '01';
    d.monthSales = Pricing.r2(db.prepare(`SELECT COALESCE(SUM(inv_subtotal - COALESCE(inv_discount,0)), 0) AS s FROM quotes
      WHERE stage = 'invoice' AND date(invoiced_at, 'localtime') >= ?`).get(monthStart).s);
    d.outstanding = Pricing.r2(d.unpaid.reduce((s, q) => s + (q.inv_total + (q.fin_total || 0) - q.paid), 0));
    d.statements = ctx.statementsStatus ? ctx.statementsStatus(req) : null;
    res.render('dashboard', { title: 'Dashboard', d, days });
  });

  // ---------- production calendar ----------
  app.get('/calendar', requireLogin, (req, res) => {
    const today = localDate();
    // Month, week or day view; the last one used is remembered.
    const view = ['month', 'week', 'day'].includes(req.query.view) ? req.query.view : (req.session.calView || 'month');
    req.session.calView = view;
    // Only real dates (no "2026-13-45").
    const isYmdStr = v => { if (!/^\d{4}-\d{2}-\d{2}$/.test(v || '')) return false; const d = new Date(v + 'T12:00:00Z'); return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v; };
    let date = isYmdStr(req.query.date) ? req.query.date : (/^\d{4}-\d{2}$/.test(req.query.month || '') && isYmdStr(req.query.month + '-01') ? req.query.month + '-01' : today);
    const dow = ymd => new Date(ymd + 'T12:00:00').getDay();
    let startYmd, days, month = date.slice(0, 7);
    if (view === 'month') {
      const first = month + '-01';
      startYmd = addDays(first, -dow(first)); days = 42;
    } else if (view === 'week') {
      startYmd = addDays(date, -dow(date)); days = 7;
    } else { startYmd = date; days = 1; }
    const endYmd = addDays(startYmd, days - 1);
    // Calendars: All jobs, or one production department. People start on their own department's calendar.
    const f = { dept: req.query.cal === undefined ? myCalendar(req.user.id) : (req.query.cal === 'all' ? 0 : Number(req.query.cal) || 0), who: Number(req.query.who) || 0 };
    let extra = ''; const args = [];
    if (f.dept) { extra += ` AND ${IN_DEPT}`; args.push(f.dept); }
    if (f.who) { extra += ' AND q.assigned_to = ?'; args.push(f.who); }
    const jobs = db.prepare(`${LIST_SQL} WHERE q.stage IN ('job', 'invoice') ${extra}
      AND ((q.production_date BETWEEN ? AND ?) OR (q.order_date BETWEEN ? AND ?) OR (q.due_date BETWEEN ? AND ?)
        OR EXISTS (SELECT 1 FROM quote_departments x WHERE x.quote_id = q.id AND x.production_date BETWEEN ? AND ?))`)
      .all(...args, startYmd, endYmd, startYmd, endYmd, startYmd, endYmd, startYmd, endYmd);
    const deptDates = {};
    for (const r of db.prepare(`SELECT qd.quote_id, qd.department_id, qd.production_date, qd.status, d.name FROM quote_departments qd JOIN departments d ON d.id = qd.department_id`).all()) (deptDates[r.quote_id] = deptDates[r.quote_id] || []).push(r);
    const calMap = {};
    for (const r of db.prepare(`SELECT qd.quote_id, d.id, d.name FROM quote_departments qd JOIN departments d ON d.id = qd.department_id`).all()) (calMap[r.quote_id] = calMap[r.quote_id] || []).push(r);
    const events = {}, dayHours = {};
    const add = (day, ev) => { (events[day] = events[day] || []).push(ev); };
    for (const j of jobs) {
      const label = `#${j.number} ${j.customer_company || j.customer_name}`;
      j.holds = j.stage === 'job' ? ctx.holdsFor(j) : [];
      if (j.order_date) add(j.order_date, { kind: 'order', label, j });
      // Each department's own press date (combo jobs show once per department, on its day).
      const ds = (deptDates[j.id] || []).filter(r => !f.dept || r.department_id === f.dept);
      if (ds.length) {
        for (const r of ds) if (r.production_date && r.production_date >= startYmd && r.production_date <= endYmd) {
          const hrs = ctx.jobHours ? ctx.jobHours(j, r.department_id) : null;
          add(r.production_date, { kind: 'prod', label: (deptDates[j.id].length > 1 && !f.dept) ? `${label} · ${r.name}` : label, j, hrs, dept: r });
          if (hrs) dayHours[r.production_date] = (dayHours[r.production_date] || 0) + hrs.min;
        }
      } else if (j.production_date) {
        const hrs = ctx.jobHours ? ctx.jobHours(j, f.dept) : null;
        add(j.production_date, { kind: 'prod', label, j, hrs });
        if (hrs) dayHours[j.production_date] = (dayHours[j.production_date] || 0) + hrs.min;
      }
      if (j.due_date) add(j.due_date, { kind: 'due', label, j });
    }
    const order = ['order', 'prod', 'due'];
    for (const d of Object.keys(events)) events[d].sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || a.j.number - b.j.number);
    // Not scheduled: no press date (for the calendar shown, that department's date).
    const unschedWhere = f.dept ? `EXISTS (SELECT 1 FROM quote_departments u WHERE u.quote_id = q.id AND u.department_id = ${Number(f.dept)} AND u.production_date IS NULL AND u.status != 'done')`
      : `(q.production_date IS NULL OR EXISTS (SELECT 1 FROM quote_departments u WHERE u.quote_id = q.id AND u.production_date IS NULL AND u.status != 'done'))`;
    const unscheduled = db.prepare(`${LIST_SQL} WHERE q.stage = 'job' AND ${unschedWhere} ${extra} ORDER BY q.due_date IS NULL, q.due_date`).all(...args)
      .map(j => ({ ...j, hrs: ctx.jobHours ? ctx.jobHours(j, f.dept) : null, holds: ctx.holdsFor(j) }));
    // Previous / next for the arrows.
    const shiftMonth = (ym, n) => { const d = new Date(ym + '-01T12:00:00'); d.setMonth(d.getMonth() + n); return localDate(d).slice(0, 7); };
    const prev = view === 'month' ? shiftMonth(month, -1) + '-01' : addDays(date, view === 'week' ? -7 : -1);
    const next = view === 'month' ? shiftMonth(month, 1) + '-01' : addDays(date, view === 'week' ? 7 : 1);
    const fmt = (ymd, o) => new Date(ymd + 'T12:00:00').toLocaleDateString('en-US', o);
    const heading = view === 'month' ? fmt(month + '-01', { month: 'long', year: 'numeric' })
      : view === 'week' ? `${fmt(startYmd, { month: 'short', day: 'numeric', ...(startYmd.slice(0, 4) !== endYmd.slice(0, 4) ? { year: 'numeric' } : {}) })} – ${
          startYmd.slice(0, 7) === endYmd.slice(0, 7) ? Number(endYmd.slice(8)) + ', ' + endYmd.slice(0, 4) : fmt(endYmd, { month: 'short', day: 'numeric', year: 'numeric' })}`
      : fmt(date, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
    res.render('calendar', {
      title: 'Production calendar', DEPT_STATUSES: ctx.DEPT_STATUSES, view, date, month, heading, startYmd, days, events, dayHours, unscheduled, f,
      users: activeUsers(), departments: prodDepts(), addDays, calMap, today, prev, next, fmt,
      noCalendar: db.prepare(`SELECT COUNT(*) AS n FROM quotes q WHERE q.stage = 'job' AND q.archived_at IS NULL AND ${NO_CAL}`).get().n
    });
  });

  // ---------- notifications ----------
  app.get('/notifications', requireLogin, (req, res) => {
    const notes = db.prepare('SELECT * FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT 200').all(req.user.id);
    res.render('notifications', { title: 'Notifications', notes });
  });
  app.get('/notifications/:id/open', requireLogin, (req, res) => {
    const n = db.prepare('SELECT * FROM notifications WHERE id = ? AND user_id = ?').get(Number(req.params.id), req.user.id);
    if (!n) return res.redirect('/notifications');
    db.prepare('UPDATE notifications SET read_at = COALESCE(read_at, datetime(\'now\')) WHERE id = ?').run(n.id);
    res.redirect(n.link && n.link.startsWith('/') && !n.link.startsWith('//') ? n.link : '/notifications');
  });
  app.post('/notifications/read-all', requireLogin, (req, res) => {
    db.prepare('UPDATE notifications SET read_at = datetime(\'now\') WHERE user_id = ? AND read_at IS NULL').run(req.user.id);
    res.redirect(req.get('Referer') || '/notifications');
  });
};
