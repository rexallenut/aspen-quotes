// Archive and restore customers, quotes, jobs and invoices (permission: 'archive', Owner and Manager by default).
// Archived items are hidden from the working lists, the dashboard, the calendar and follow-ups, but never deleted:
// they still count in reports, A/R and statements, open from a direct link, and can be restored any time.
// An invoice that still has money owed can't be archived, so no balance quietly drops out of sight.
module.exports = function (app, ctx) {
  const { db, requireLogin, requirePerm, flash, logEvent, clientIp, money, Pricing } = ctx;

  const balanceOf = q => Pricing.r2((q.inv_total || 0) + (q.fin_total || 0)
    - db.prepare('SELECT COALESCE(SUM(amount), 0) AS s FROM payments WHERE quote_id = ?').get(q.id).s);
  const KIND = { quote: 'Quote', job: 'Job', invoice: 'Invoice' };

  // Returns null when it worked, or the reason it can't be archived.
  function archiveQuote(req, id) {
    const q = db.prepare('SELECT * FROM quotes WHERE id = ?').get(id);
    if (!q) return 'not found';
    if (q.archived_at) return null;
    if (q.stage === 'invoice') {
      const bal = balanceOf(q);
      if (bal > 0.005) return `Invoice #${q.number} still has ${money(bal)} unpaid. Record the payment, or void the invoice, before archiving it.`;
    }
    db.prepare("UPDATE quotes SET archived_at = datetime('now'), archived_by = ? WHERE id = ?").run(req.user.id, id);
    logEvent(id, req.user.name, 'Archived', `${KIND[q.stage] || 'Quote'} #${q.number}`, clientIp(req));
    return null;
  }
  function restoreQuote(req, id) {
    const q = db.prepare('SELECT id, number, stage, archived_at FROM quotes WHERE id = ?').get(id);
    if (!q || !q.archived_at) return;
    db.prepare('UPDATE quotes SET archived_at = NULL, archived_by = NULL WHERE id = ?').run(id);
    logEvent(id, req.user.name, 'Restored from archive', `${KIND[q.stage] || 'Quote'} #${q.number}`, clientIp(req));
  }
  function archiveCustomer(req, id) {
    const c = db.prepare('SELECT * FROM customers WHERE id = ?').get(id);
    if (!c || c.archived_at) return;
    db.prepare("UPDATE customers SET archived_at = datetime('now'), archived_by = ? WHERE id = ?").run(req.user.id, id);
    logEvent(null, req.user.name, 'Archived customer', c.company || c.name, clientIp(req));
  }
  function restoreCustomer(req, id, why) {
    const c = db.prepare('SELECT * FROM customers WHERE id = ?').get(id);
    if (!c || !c.archived_at) return;
    db.prepare('UPDATE customers SET archived_at = NULL, archived_by = NULL WHERE id = ?').run(id);
    logEvent(null, req.user ? req.user.name : 'System', 'Restored customer', `${c.company || c.name}${why ? ' (' + why + ')' : ''}`, clientIp(req));
  }
  ctx.restoreCustomer = restoreCustomer;

  // Only go back to a page inside the app.
  const backTo = (req, fallback) => (/^\/(customers|quotes|jobs|invoices)(\?[\w=&%.-]*)?$/.test(String(req.body.back || '')) ? req.body.back : fallback);

  app.post('/quotes/:id(\\d+)/archive', requireLogin, requirePerm('archive'), (req, res) => {
    const err = archiveQuote(req, Number(req.params.id));
    if (err === 'not found') return res.redirect('/quotes');
    flash(req, err ? 'err' : 'ok', err || 'Archived. It won\'t show up in the lists anymore. Restore it any time.');
    res.redirect(err ? `/quotes/${req.params.id}` : backTo(req, `/quotes/${req.params.id}`));
  });
  app.post('/quotes/:id(\\d+)/restore', requireLogin, requirePerm('archive'), (req, res) => {
    restoreQuote(req, Number(req.params.id));
    flash(req, 'ok', 'Restored. It\'s back in the lists.');
    res.redirect(`/quotes/${req.params.id}`);
  });
  app.post('/customers/:id(\\d+)/archive', requireLogin, requirePerm('archive'), (req, res) => {
    archiveCustomer(req, Number(req.params.id));
    flash(req, 'ok', 'Customer archived. Their quotes, jobs and invoices aren\'t changed.');
    res.redirect(backTo(req, `/customers/${req.params.id}`));
  });
  app.post('/customers/:id(\\d+)/restore', requireLogin, requirePerm('archive'), (req, res) => {
    restoreCustomer(req, Number(req.params.id));
    flash(req, 'ok', 'Customer restored.');
    res.redirect(`/customers/${req.params.id}`);
  });

  // Several at once, from the checkboxes on a list.
  app.post('/archive/bulk', requireLogin, requirePerm('archive'), (req, res) => {
    const kind = req.body.kind === 'customers' ? 'customers' : 'quotes';
    const action = req.body.action === 'restore' ? 'restore' : 'archive';
    const ids = [].concat(req.body.ids || []).map(Number).filter(n => Number.isInteger(n) && n > 0).slice(0, 500);
    const back = backTo(req, `/${kind}`);
    if (!ids.length) { flash(req, 'err', 'Check the boxes next to what you want to ' + action + ' first.'); return res.redirect(back); }
    let done = 0; const problems = [];
    for (const id of ids) {
      if (kind === 'customers') { action === 'archive' ? archiveCustomer(req, id) : restoreCustomer(req, id); done++; continue; }
      if (action === 'restore') { restoreQuote(req, id); done++; continue; }
      const err = archiveQuote(req, id);
      if (err && err !== 'not found') problems.push(err); else if (!err) done++;
    }
    const word = action === 'archive' ? 'Archived' : 'Restored';
    if (problems.length) flash(req, 'err', `${done ? `${word} ${done}. ` : ''}${problems.length} not archived: ${problems.slice(0, 3).join(' ')}${problems.length > 3 ? ' …' : ''}`);
    else flash(req, 'ok', `${word} ${done}.`);
    res.redirect(back);
  });
};
