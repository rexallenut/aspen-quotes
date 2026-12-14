// One search box for everything: customers (name, company, email, phone) and quotes/jobs/invoices
// (number, title, customer). Each person only sees what their position allows.
// Typing an exact number ("1042" or "#1042") goes straight to that quote, job or invoice.
module.exports = function (app, ctx) {
  const { db, requireLogin, STATUS_LABELS, JOB_STATUSES } = ctx;
  const STAGE_PERM = { quote: 'view_quotes', job: 'view_jobs', invoice: 'view_invoices' };
  const STAGE_NAME = { quote: 'Quote', job: 'Job', invoice: 'Invoice' };
  const digitsSql = col => `replace(replace(replace(replace(replace(replace(COALESCE(${col}, ''), '-', ''), ' ', ''), '(', ''), ')', ''), '.', ''), '+', '')`;

  app.get('/search', requireLogin, (req, res) => {
    const term = String(req.query.q || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 80);
    const stages = Object.keys(STAGE_PERM).filter(s => req.can(STAGE_PERM[s]));
    const withArchived = req.can('archive');
    const empty = { title: 'Search', term, customers: [], orders: [], stages, canCustomers: req.can('view_quotes') };
    if (!term) return res.render('search', empty);

    const like = `%${term.replace(/[\\%_]/g, m => '\\' + m)}%`;
    const num = /^#?\d{1,9}$/.test(term) ? Number(term.replace('#', '')) : null;
    const phoneDigits = term.replace(/\D/g, '');
    const phoneLike = phoneDigits.length >= 4 ? `%${phoneDigits}%` : null;

    // An exact order number the person may open: go straight there.
    if (num !== null && stages.length && req.query.all !== '1') {
      const hit = db.prepare(`SELECT id, stage, archived_at FROM quotes WHERE number = ? AND stage IN (${stages.map(() => '?').join(',')})`).get(num, ...stages);
      if (hit && (!hit.archived_at || withArchived)) return res.redirect(`/quotes/${hit.id}`);
    }

    let orders = [];
    if (stages.length) {
      orders = db.prepare(`
        SELECT q.id, q.number, q.title, q.stage, q.status, q.job_status, q.paid_at, q.due_date, q.updated_at, q.archived_at,
               c.name AS customer_name, c.company AS customer_company
        FROM quotes q JOIN customers c ON c.id = q.customer_id
        WHERE q.stage IN (${stages.map(() => '?').join(',')}) ${withArchived ? '' : 'AND q.archived_at IS NULL'}
          AND (q.number = ? OR CAST(q.number AS TEXT) LIKE ? ESCAPE '\\' OR q.title LIKE ? ESCAPE '\\' OR c.name LIKE ? ESCAPE '\\' OR c.company LIKE ? ESCAPE '\\'
               OR c.email LIKE ? ESCAPE '\\' ${phoneLike ? `OR ${digitsSql('c.phone')} LIKE ?` : ''})
        ORDER BY (q.number = ?) DESC, q.archived_at IS NOT NULL, q.updated_at DESC LIMIT 60`)
        .all(...stages, num ?? -1, num !== null ? `${num}%` : '\u0000', like, like, like, like, ...(phoneLike ? [phoneLike] : []), num ?? -1);
    }
    let customers = [];
    if (req.can('view_quotes')) {
      customers = db.prepare(`
        SELECT c.id, c.name, c.company, c.email, c.phone, c.price_type, c.archived_at,
               (SELECT COUNT(*) FROM quotes WHERE customer_id = c.id) AS order_count
        FROM customers c
        WHERE ${withArchived ? '1' : 'c.archived_at IS NULL'}
          AND (c.name LIKE ? ESCAPE '\\' OR c.company LIKE ? ESCAPE '\\' OR c.email LIKE ? ESCAPE '\\' OR c.phone LIKE ? ESCAPE '\\'
               ${phoneLike ? `OR ${digitsSql('c.phone')} LIKE ?` : ''})
        ORDER BY c.archived_at IS NOT NULL, c.name LIMIT 30`).all(like, like, like, like, ...(phoneLike ? [phoneLike] : []));
    }
    const statusText = o => o.stage === 'quote' ? (STATUS_LABELS[o.status] || o.status)
      : o.stage === 'job' ? (JOB_STATUSES[o.job_status] || o.job_status) : (o.paid_at ? 'Paid' : 'Unpaid');
    orders.forEach(o => { o.stageName = STAGE_NAME[o.stage]; o.statusText = statusText(o); });
    res.render('search', { ...empty, customers, orders });
  });
};
