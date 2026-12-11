// Owner reports: sales, sales tax, time, expenses, job profit. Each can be printed or downloaded as CSV.
module.exports = function (app, ctx) {
  const { db, requireLogin, requireOwner, localDate, addDays, typeName, Pricing } = ctx;
  const r2 = Pricing.r2;
  const isYmd = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
  const TABS = { sales: 'Sales', tax: 'Sales tax', time: 'Time & labor', expenses: 'Expenses', jobs: 'Job profit' };

  function csv(res, name, headers, rows) {
    const cell = v => {
      let s = v === null || v === undefined ? '' : String(v);
      if (/^[=+\-@]/.test(s) && !/^-?\d/.test(s)) s = "'" + s;      // keep spreadsheets from running formulas
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${name}.csv"`);
    res.send([headers, ...rows].map(r => r.map(cell).join(',')).join('\r\n'));
  }
  const groupSum = (rows, keyFn, fields) => {
    const m = new Map();
    for (const r of rows) {
      const k = keyFn(r);
      const g = m.get(k) || Object.fromEntries([['key', k], ['count', 0], ...fields.map(f => [f, 0])]);
      g.count++; for (const f of fields) g[f] = r2(g[f] + (Number(r[f]) || 0));
      m.set(k, g);
    }
    return [...m.values()];
  };

  function invoices(from, to, deptId) {
    return db.prepare(`SELECT q.*, c.name AS customer_name, c.company AS customer_company, c.tax_exempt,
        date(q.invoiced_at, 'localtime') AS inv_date,
        (SELECT COALESCE(SUM(amount), 0) FROM payments p WHERE p.quote_id = q.id) AS paid
      FROM quotes q JOIN customers c ON c.id = q.customer_id
      WHERE q.stage = 'invoice' AND date(q.invoiced_at, 'localtime') BETWEEN ? AND ? ${deptId ? 'AND EXISTS (SELECT 1 FROM quote_departments qd WHERE qd.quote_id = q.id AND qd.department_id = ?)' : ''}
      ORDER BY q.invoiced_at`).all(from, to, ...(deptId ? [deptId] : [])).map(q => {
      const net = r2((q.inv_subtotal || 0) - (q.inv_discount || 0));
      return { ...q, net, tax: q.inv_tax || 0, total: q.inv_total || 0, balance: r2((q.inv_total || 0) + (q.fin_total || 0) - q.paid), month: q.inv_date.slice(0, 7) };
    });
  }

  app.get('/reports', requireLogin, ctx.requirePerm('view_reports', 'view_reports_dept'), (req, res) => {
    // Dept Managers (or anyone with only "own department" reports) are locked to their department.
    const deptOnly = !req.can('view_reports');
    let myDept = null;
    if (deptOnly) {
      myDept = db.prepare('SELECT d.* FROM users u JOIN departments d ON d.id = u.department_id WHERE u.id = ?').get(req.user.id);
      if (!myDept) return res.status(403).render('error', { title: 'No department set', message: 'You can see reports for your own department, but you don\'t have a department yet. Ask an owner or manager to set it under Team.' });
    }
    const allowedTabs = deptOnly ? ['sales', 'time', 'expenses', 'jobs'] : Object.keys(TABS);
    const tab = allowedTabs.includes(req.query.tab) ? req.query.tab : 'sales';
    const today = localDate();
    const preset = req.query.range;
    let from = isYmd(req.query.from) ? req.query.from : today.slice(0, 8) + '01';
    let to = isYmd(req.query.to) ? req.query.to : today;
    if (preset === 'lastmonth') { const d = new Date(today.slice(0, 8) + '01T12:00:00'); d.setMonth(d.getMonth() - 1); from = localDate(d).slice(0, 8) + '01'; to = addDays(today.slice(0, 8) + '01', -1); }
    if (preset === 'ytd') { from = today.slice(0, 4) + '-01-01'; to = today; }
    if (preset === 'lastyear') { const y = Number(today.slice(0, 4)) - 1; from = `${y}-01-01`; to = `${y}-12-31`; }
    if (preset === 'week') { from = addDays(today, -6); to = today; }
    const f = { from, to, user: Number(req.query.user) || 0, dept: deptOnly ? myDept.id : Number(req.query.dept) || 0 };
    const asCsv = req.query.format === 'csv';
    const tag = `${tab}_${from}_to_${to}`;
    const data = { tab, TABS, f };

    if (tab === 'sales' || tab === 'tax') {
      const inv = invoices(from, to, deptOnly ? f.dept : 0);
      data.invoices = inv;
      data.totals = { count: inv.length, net: r2(inv.reduce((s, q) => s + q.net, 0)), tax: r2(inv.reduce((s, q) => s + q.tax, 0)),
        total: r2(inv.reduce((s, q) => s + q.total, 0)), balance: r2(inv.reduce((s, q) => s + q.balance, 0)) };
      data.received = r2(deptOnly
        ? db.prepare('SELECT COALESCE(SUM(p.amount), 0) AS s FROM payments p JOIN quotes q ON q.id = p.quote_id WHERE p.paid_on BETWEEN ? AND ? AND EXISTS (SELECT 1 FROM quote_departments qd WHERE qd.quote_id = q.id AND qd.department_id = ?)').get(from, to, f.dept).s
        : db.prepare('SELECT COALESCE(SUM(amount), 0) AS s FROM payments WHERE paid_on BETWEEN ? AND ?').get(from, to).s);
      if (tab === 'sales') {
        data.byType = groupSum(inv, q => typeName(q.price_type), ['net', 'tax', 'total']);
        data.byMonth = groupSum(inv, q => q.month, ['net', 'tax', 'total']);
        if (asCsv) return csv(res, `sales_${from}_to_${to}`, ['Invoice', 'Date', 'Customer', 'Company', 'Type', 'Net sales', 'Tax', 'Total', 'Paid', 'Balance'],
          inv.map(q => [q.number, q.inv_date, q.customer_name, q.customer_company, typeName(q.price_type), q.net, q.tax, q.total, r2(q.paid), q.balance]));
      } else {
        const rows = inv.map(q => ({ ...q, exempt: q.tax ? 0 : q.net, taxable: q.tax ? q.net : 0, rateKey: q.tax ? `${q.inv_tax_rate}%` : 'Exempt / 0%' }));
        data.byMonth = groupSum(rows, q => q.month, ['net', 'exempt', 'taxable', 'tax']);
        data.byRate = groupSum(rows, q => q.rateKey, ['net', 'taxable', 'tax']);
        data.taxRows = rows;
        data.tt = { exempt: r2(rows.reduce((s, q) => s + q.exempt, 0)), taxable: r2(rows.reduce((s, q) => s + q.taxable, 0)) };
        if (asCsv) return csv(res, `sales_tax_${from}_to_${to}`, ['Invoice', 'Date', 'Customer', 'Net sales', 'Exempt sales', 'Taxable sales', 'Tax rate', 'Tax collected'],
          rows.map(q => [q.number, q.inv_date, q.customer_company || q.customer_name, q.net, q.exempt, q.taxable, q.inv_tax_rate || 0, q.tax]));
      }
    }

    if (tab === 'time') {
      const entries = ctx.timeEntries({ from, to, userId: f.user, deptId: f.dept });
      data.entries = entries; data.sum = ctx.summarizeTime(entries);
      data.users = deptOnly
        ? db.prepare('SELECT id, name FROM users WHERE department_id = ? ORDER BY active DESC, name').all(f.dept)
        : db.prepare('SELECT id, name FROM users ORDER BY active DESC, name').all();
      data.departments = db.prepare('SELECT * FROM departments ORDER BY name').all();
      if (asCsv) return csv(res, `time_${from}_to_${to}`, ['Employee', 'Department', 'Date', 'In', 'Out', 'Hours', 'Rate', 'Labor cost', 'Note'],
        entries.map(e => [e.user_name, e.department_name, e.day, e.inTime, e.open ? '(still clocked in)' : e.outTime, e.hours, e.hourly_rate, e.cost, e.note]));
    }

    if (tab === 'expenses') {
      const rows = ctx.expenseRows({ from, to, deptId: f.dept });
      data.rows = rows;
      data.total = r2(rows.reduce((s, e) => s + e.amount, 0));
      data.byCategory = groupSum(rows, e => e.category || 'Other', ['amount']).sort((a, b) => b.amount - a.amount);
      data.byDept = groupSum(rows, e => e.department_name || 'No department', ['amount']).sort((a, b) => b.amount - a.amount);
      data.onJobs = r2(rows.filter(e => e.quote_id).reduce((s, e) => s + e.amount, 0));
      data.departments = db.prepare('SELECT * FROM departments ORDER BY name').all();
      if (asCsv) return csv(res, `expenses_${from}_to_${to}`, ['Date', 'Vendor', 'Category', 'Description', 'Department', 'Job', 'Amount', 'Entered by'],
        rows.map(e => [e.spent_on, e.vendor, e.category, e.description, e.department_name, e.job_number ? '#' + e.job_number : '', e.amount, e.entered_by]));
    }

    if (tab === 'jobs') {
      const inv = invoices(from, to, deptOnly ? f.dept : 0).map(q => {
        const exp = r2(db.prepare('SELECT COALESCE(SUM(amount), 0) AS s FROM expenses WHERE quote_id = ?').get(q.id).s);
        const profit = r2(q.net - exp);
        return { ...q, exp, profit, margin: q.net ? Math.round((profit / q.net) * 1000) / 10 : null };
      });
      data.jobs = inv;
      data.jt = { net: r2(inv.reduce((s, q) => s + q.net, 0)), exp: r2(inv.reduce((s, q) => s + q.exp, 0)) };
      data.jt.profit = r2(data.jt.net - data.jt.exp);
      if (asCsv) return csv(res, `job_profit_${from}_to_${to}`, ['Invoice', 'Date', 'Customer', 'Net sales', 'Job expenses', 'Profit', 'Margin %'],
        inv.map(q => [q.number, q.inv_date, q.customer_company || q.customer_name, q.net, q.exp, q.profit, q.margin]));
    }

    const qs = new URLSearchParams({ tab, from, to, ...(f.user ? { user: f.user } : {}), ...(f.dept ? { dept: f.dept } : {}) }).toString();
    res.render('reports', { title: `Report: ${TABS[tab]}`, ...data, qs, tag, deptOnly, myDept, allowedTabs });
  });
};
