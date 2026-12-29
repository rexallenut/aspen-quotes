// 4x6 box labels for incoming blanks (Dymo 4XL/5XL and other 4x6 label printers).
module.exports = function (app, ctx) {
  const { db, requireLogin, loadQuote, logEvent, clientIp } = ctx;

  app.get('/quotes/:id/label', requireLogin, (req, res) => {
    const data = loadQuote(Number(req.params.id));
    if (!data) return res.status(404).render('error', { title: 'Not found', message: 'That job doesn\'t exist.' });
    if (data.q.stage === 'quote' && !req.can('view_quotes')) return res.status(403).render('error', { title: 'Not available for your position', message: 'This is still a quote.' });
    const copies = Math.min(50, Math.max(1, Math.floor(Number(req.query.copies) || 1)));
    const numbered = req.query.numbered === '1';
    const calendars = db.prepare(`SELECT d.name FROM quote_departments qd JOIN departments d ON d.id = qd.department_id
      WHERE qd.quote_id = ? ORDER BY d.name`).all(data.q.id).map(r => r.name);
    // Short summary of what's coming in: garments with quantities, and promo items.
    const lines = data.items.map(it => {
      const p = data.priced.items[it.id];
      const what = it.kind === 'product'
        ? [it.description, it.color].filter(Boolean).join(' · ')
        : [it.style, it.color].filter(Boolean).join(' ') || it.description;
      // Size breakdown, so boxes can be checked in ("S 6 · M 12 · L 12").
      const sizes = it.kind === 'product' ? '' : (p.sizeLines || []).filter(z => z.qty).map(z => `${z.size} ${z.qty}`).join(' · ');
      return { qty: p.totalQty, what, supplier: it.supplier, sizes };
    });
    const totalPieces = lines.reduce((s, l) => s + (Number(l.qty) || 0), 0);
    if (req.query.print === '1') logEvent(data.q.id, req.user.name, 'Printed box labels', `${copies} label${copies === 1 ? '' : 's'}`, clientIp(req));
    res.render('label', { title: `Box label #${data.q.number}`, ...data, calendars, lines, totalPieces, copies, numbered });
  });
};
