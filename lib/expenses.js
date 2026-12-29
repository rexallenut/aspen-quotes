// Expenses: anyone can enter one; owners see and edit all of them.
// A job and a department are optional on each expense.
module.exports = function (app, ctx) {
  const { db, requireLogin, flash, localDate, addDays, UPLOAD_DIR, multer, crypto, path, fs, Pricing } = ctx;

  const CATEGORIES = ['Blank garments', 'Ink & screen supplies', 'Thread & backing', 'Transfers / DTF film', 'Patches', 'Shipping & freight',
    'Outsourced work', 'Equipment & repairs', 'Software & subscriptions', 'Rent & utilities', 'Marketing', 'Office supplies', 'Vehicle & fuel', 'Other'];
  ctx.EXPENSE_CATEGORIES = CATEGORIES;
  const isYmd = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
  const RECEIPT_TYPES = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/heic': '.heic', 'application/pdf': '.pdf' };
  const upload = multer({
    storage: multer.diskStorage({
      destination: UPLOAD_DIR,
      filename: (req, file, cb) => cb(null, 'receipt-' + crypto.randomBytes(12).toString('hex') + RECEIPT_TYPES[file.mimetype])
    }),
    limits: { fileSize: 15 * 1024 * 1024, files: 1 },
    fileFilter: (req, file, cb) => cb(null, Boolean(RECEIPT_TYPES[file.mimetype]))
  });
  const departments = () => db.prepare('SELECT * FROM departments WHERE active = 1 ORDER BY name').all();
  // Jobs that an expense can be charged to: open jobs plus anything invoiced in the last 120 days.
  // Only what this person may see: jobs if they see jobs, recent invoices only if they see invoices.
  const jobChoices = req => db.prepare(`SELECT q.id, q.number, q.stage, c.name AS customer_name, c.company AS customer_company FROM quotes q
    JOIN customers c ON c.id = q.customer_id
    WHERE (? AND q.stage = 'job') OR (? AND q.stage = 'invoice' AND q.invoiced_at >= datetime('now', '-120 days'))
    ORDER BY q.number DESC`).all(req.can('view_jobs') ? 1 : 0, req.can('view_invoices') ? 1 : 0);

  function expenseRows({ from, to, deptId, quoteId, category, userId }) {
    let where = 'e.spent_on BETWEEN ? AND ?'; const args = [from, to];
    if (deptId) { where += ' AND e.department_id = ?'; args.push(deptId); }
    if (quoteId) { where += ' AND e.quote_id = ?'; args.push(quoteId); }
    if (category) { where += ' AND e.category = ?'; args.push(category); }
    if (userId) { where += ' AND e.created_by = ?'; args.push(userId); }
    return db.prepare(`SELECT e.*, d.name AS department_name, q.number AS job_number, u.name AS entered_by,
        c.company AS job_company, c.name AS job_customer
      FROM expenses e LEFT JOIN departments d ON d.id = e.department_id LEFT JOIN quotes q ON q.id = e.quote_id
      LEFT JOIN customers c ON c.id = q.customer_id LEFT JOIN users u ON u.id = e.created_by
      WHERE ${where} ORDER BY e.spent_on DESC, e.id DESC`).all(...args);
  }
  ctx.expenseRows = expenseRows;

  app.get('/expenses', requireLogin, (req, res) => {
    const owner = req.can('manage_expenses');
    const today = localDate();
    const f = {
      from: isYmd(req.query.from) ? req.query.from : today.slice(0, 8) + '01',
      to: isYmd(req.query.to) ? req.query.to : today,
      dept: Number(req.query.dept) || 0, job: Number(req.query.job) || 0,
      category: CATEGORIES.includes(req.query.category) ? req.query.category : ''
    };
    const rows = expenseRows({ from: f.from, to: f.to, deptId: f.dept, quoteId: f.job, category: f.category, userId: owner ? 0 : req.user.id });
    const total = Pricing.r2(rows.reduce((s, e) => s + e.amount, 0));
    const edit = req.query.edit && owner ? db.prepare('SELECT * FROM expenses WHERE id = ?').get(Number(req.query.edit)) : null;
    const u = db.prepare('SELECT department_id FROM users WHERE id = ?').get(req.user.id);
    res.render('expenses', { title: 'Expenses', owner, f, rows, total, edit, CATEGORIES, departments: departments(), jobs: jobChoices(req),
      presetJob: Number(req.query.for_job) || 0, myDept: u.department_id });
  });

  function fromBody(b) {
    const amount = Pricing.r2(Number(b.amount));
    if (!(amount > 0)) return { error: 'Enter an amount.' };
    return {
      spent_on: isYmd(b.spent_on) ? b.spent_on : localDate(),
      vendor: String(b.vendor || '').trim().slice(0, 120) || null,
      category: String(b.category || '').trim().slice(0, 60) || 'Other',
      description: String(b.description || '').trim().slice(0, 500) || null,
      amount, department_id: Number(b.department_id) || null, quote_id: Number(b.quote_id) || null
    };
  }
  function withUpload(handler) {
    return (req, res) => upload.single('receipt')(req, res, err => {
      if (err) { flash(req, 'err', err.code === 'LIMIT_FILE_SIZE' ? 'Receipt must be under 15 MB.' : 'Receipt upload failed.'); return res.redirect('/expenses'); }
      handler(req, res);
    });
  }
  const goBack = (req, res, fallback) => { const to = String(req.body.back || ''); res.redirect(to.startsWith('/') && !to.startsWith('//') ? to : fallback); };

  app.post('/expenses', requireLogin, withUpload((req, res) => {
    const e = fromBody(req.body);
    if (e.error) { flash(req, 'err', e.error); return goBack(req, res, '/expenses'); }
    db.prepare(`INSERT INTO expenses (spent_on, vendor, category, description, amount, department_id, quote_id, receipt_file, receipt_mime, created_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(e.spent_on, e.vendor, e.category, e.description, e.amount, e.department_id, e.quote_id,
      req.file ? req.file.filename : null, req.file ? req.file.mimetype : null, req.user.id);
    if (e.quote_id) ctx.logEvent(e.quote_id, req.user.name, 'Added expense', `${e.category}: ${ctx.money(e.amount)}${e.vendor ? ' (' + e.vendor + ')' : ''}`);
    flash(req, 'ok', `Expense of ${ctx.money(e.amount)} saved.`);
    goBack(req, res, '/expenses');
  }));
  app.post('/expenses/:id', requireLogin, withUpload((req, res) => {
    if (!req.can('manage_expenses')) return res.redirect('/expenses');
    const old = db.prepare('SELECT * FROM expenses WHERE id = ?').get(Number(req.params.id));
    if (!old) return res.redirect('/expenses');
    const e = fromBody(req.body);
    if (e.error) { flash(req, 'err', e.error); return res.redirect(`/expenses?edit=${old.id}`); }
    let file = old.receipt_file, mime = old.receipt_mime;
    if (req.file) {
      if (old.receipt_file) fs.rm(path.join(UPLOAD_DIR, old.receipt_file), { force: true }, () => {});
      file = req.file.filename; mime = req.file.mimetype;
    }
    db.prepare(`UPDATE expenses SET spent_on=?, vendor=?, category=?, description=?, amount=?, department_id=?, quote_id=?, receipt_file=?, receipt_mime=? WHERE id=?`)
      .run(e.spent_on, e.vendor, e.category, e.description, e.amount, e.department_id, e.quote_id, file, mime, old.id);
    flash(req, 'ok', 'Expense saved.');
    goBack(req, res, '/expenses');
  }));
  app.post('/expenses/:id/delete', requireLogin, (req, res) => {
    const old = db.prepare('SELECT * FROM expenses WHERE id = ?').get(Number(req.params.id));
    if (!old || (!req.can('manage_expenses') && old.created_by !== req.user.id)) return res.redirect('/expenses');
    if (old.receipt_file) fs.rm(path.join(UPLOAD_DIR, old.receipt_file), { force: true }, () => {});
    db.prepare('DELETE FROM expenses WHERE id = ?').run(old.id);
    flash(req, 'ok', 'Expense deleted.');
    res.redirect(req.get('Referer') || '/expenses');
  });
  app.get('/files/receipts/:id', requireLogin, (req, res) => {
    const e = db.prepare('SELECT * FROM expenses WHERE id = ?').get(Number(req.params.id));
    if (!e || !e.receipt_file || (!req.can('manage_expenses', 'view_reports') && e.created_by !== req.user.id)) return res.sendStatus(404);
    res.setHeader('Content-Type', e.receipt_mime);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.sendFile(path.join(UPLOAD_DIR, e.receipt_file));
  });
};
