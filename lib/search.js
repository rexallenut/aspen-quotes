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
               OR c.email LIKE ? ESCAPE '\\' ${phoneLike ? `OR ${digitsSql('c.phone')} LIKE ?` : ''}
               OR q.notes LIKE ? ESCAPE '\\' OR q.special LIKE ? ESCAPE '\\'
               OR EXISTS (SELECT 1 FROM quote_items i WHERE i.quote_id = q.id AND (i.style LIKE ? ESCAPE '\\' OR i.color LIKE ? ESCAPE '\\' OR i.description LIKE ? ESCAPE '\\'
                  OR i.item_number LIKE ? ESCAPE '\\' OR i.supplier LIKE ? ESCAPE '\\' OR i.supplied_brand LIKE ? ESCAPE '\\' OR i.imprint LIKE ? ESCAPE '\\'))
               OR EXISTS (SELECT 1 FROM designs d WHERE d.quote_id = q.id AND (d.name LIKE ? ESCAPE '\\' OR d.location LIKE ? ESCAPE '\\' OR d.notes LIKE ? ESCAPE '\\' OR d.inks LIKE ? ESCAPE '\\'))
               OR EXISTS (SELECT 1 FROM job_notes n WHERE n.quote_id = q.id AND n.text LIKE ? ESCAPE '\\'))
        ORDER BY (q.number = ?) DESC, q.archived_at IS NOT NULL, q.stage = 'invoice', q.updated_at DESC LIMIT 60`)
        .all(...stages, num ?? -1, num !== null ? `${num}%` : '\u0000', like, like, like, like, ...(phoneLike ? [phoneLike] : []),
          ...Array(14).fill(like), num ?? -1);
    }
    let customers = [];
    if (req.can('view_quotes')) {
      customers = db.prepare(`
        SELECT c.id, c.name, c.company, c.email, c.phone, c.price_type, c.archived_at,
               (SELECT COUNT(*) FROM quotes WHERE customer_id = c.id) AS order_count
        FROM customers c
        WHERE ${withArchived ? '1' : 'c.archived_at IS NULL'}
          AND (c.name LIKE ? ESCAPE '\\' OR c.company LIKE ? ESCAPE '\\' OR c.email LIKE ? ESCAPE '\\' OR c.phone LIKE ? ESCAPE '\\'
               ${phoneLike ? `OR ${digitsSql('c.phone')} LIKE ?` : ''}
               OR EXISTS (SELECT 1 FROM customer_contacts k WHERE k.customer_id = c.id AND (k.name LIKE ? ESCAPE '\\' OR k.email LIKE ? ESCAPE '\\'
                 ${phoneLike ? `OR ${digitsSql('k.phone')} LIKE ?` : ''})))
        ORDER BY c.archived_at IS NOT NULL, COALESCE(NULLIF(TRIM(c.company), ''), c.name) COLLATE NOCASE LIMIT 30`)
        .all(like, like, like, like, ...(phoneLike ? [phoneLike] : []), like, like, ...(phoneLike ? [phoneLike] : []));
    }
    const statusText = o => o.stage === 'quote' ? (STATUS_LABELS[o.status] || o.status)
      : o.stage === 'job' ? (JOB_STATUSES[o.job_status] || o.job_status) : (o.paid_at ? 'Paid' : 'Unpaid');
    orders.forEach(o => { o.stageName = STAGE_NAME[o.stage]; o.statusText = statusText(o); });
    res.render('search', { ...empty, customers, orders });
  });

  // Suggestions while typing (any search box with data-suggest): companies, the people at them, and order numbers.
  app.get('/search/suggest', requireLogin, (req, res) => {
    const term = String(req.query.q || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 60);
    const want = String(req.query.only || '');                // "customers": the new-quote picker
    res.set('Cache-Control', 'no-store');
    if (term.length < 2) return res.json({ items: [] });
    const like = `%${term.replace(/[\\%_]/g, m => '\\' + m)}%`, starts = `${term.replace(/[\\%_]/g, m => '\\' + m)}%`;
    const digits = term.replace(/\D/g, ''), phoneLike = digits.length >= 4 && digits.length === term.replace(/[\s()+.-]/g, '').length ? `%${digits}%` : null;
    const items = [];
    if (req.can('view_quotes')) {
      // People first (that's who calls), each with their company.
      const people = db.prepare(`SELECT k.id, k.name, k.title, k.email, k.phone, c.id AS cid, c.name AS cname, c.company
        FROM customer_contacts k JOIN customers c ON c.id = k.customer_id
        WHERE c.archived_at IS NULL AND (k.name LIKE ? ESCAPE '\\' OR k.email LIKE ? ESCAPE '\\' ${phoneLike ? `OR ${digitsSql('k.phone')} LIKE ?` : ''})
        ORDER BY (k.name LIKE ? ESCAPE '\\') DESC, k.name COLLATE NOCASE LIMIT 8`).all(like, like, ...(phoneLike ? [phoneLike] : []), starts);
      for (const k of people) items.push({ type: 'person', label: k.name, company: k.company || '', detail: [k.title, k.email || k.phone].filter(Boolean).join(' · '),
        url: `/customers/${k.cid}`, value: `${k.cid}:${k.id}` });
      const comps = db.prepare(`SELECT c.id, c.name, c.company, c.email, c.phone,
          (SELECT COUNT(*) FROM customer_contacts k WHERE k.customer_id = c.id) AS people
        FROM customers c WHERE c.archived_at IS NULL AND (c.company LIKE ? ESCAPE '\\' OR c.email LIKE ? ESCAPE '\\')
        ORDER BY (c.company LIKE ? ESCAPE '\\') DESC, c.company COLLATE NOCASE LIMIT 6`).all(like, like, starts);
      for (const c of comps) if (c.company && !items.some(i => i.type === 'company' && i.url === `/customers/${c.id}`)) {
        items.push({ type: 'company', label: c.company, detail: `${c.people} ${c.people === 1 ? 'person' : 'people'}`, url: `/customers/${c.id}`, value: String(c.id) });
      }
    }
    if (want !== 'customers') {
      const stages = Object.keys(STAGE_PERM).filter(s => req.can(STAGE_PERM[s]));
      if (stages.length) {
        const num = /^#?\d{1,9}$/.test(term) ? term.replace('#', '') : null;
        const orders = db.prepare(`SELECT q.id, q.number, q.title, q.stage, c.name, c.company FROM quotes q JOIN customers c ON c.id = q.customer_id
          WHERE q.stage IN (${stages.map(() => '?').join(',')}) AND q.archived_at IS NULL
            AND (${num ? "CAST(q.number AS TEXT) LIKE ? OR " : ''}q.title LIKE ? ESCAPE '\\'
              OR EXISTS (SELECT 1 FROM quote_items i WHERE i.quote_id = q.id AND (i.style LIKE ? ESCAPE '\\' OR i.color LIKE ? ESCAPE '\\'))
              OR EXISTS (SELECT 1 FROM designs d WHERE d.quote_id = q.id AND (d.name LIKE ? ESCAPE '\\' OR d.inks LIKE ? ESCAPE '\\')))
          ORDER BY q.updated_at DESC LIMIT 5`).all(...stages, ...(num ? [`${num}%`] : []), like, like, like, like, like);
        for (const o of orders) items.push({ type: 'order', label: `${STAGE_NAME[o.stage]} #${o.number}`, company: o.company || o.name, detail: o.title || '', url: `/quotes/${o.id}` });
      }
    }
    res.json({ items: items.slice(0, 14) });
  });
};
