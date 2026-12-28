// "Create similar quote": copies any quote, job or invoice into a new draft quote for the same customer
// (or another one): garments and products with sizes, designs, other charges, notes, discount and deposit,
// plus the mockups and customer artwork files. Prices come from the CURRENT price list, so last year's
// order is re-priced at this year's rates. Nothing about payments, approvals or production is copied.
module.exports = function (app, ctx) {
  const { db, requireLogin, requirePerm, flash, logEvent, clientIp, crypto, fs, path, UPLOAD_DIR, shopInfo, validType, pricingConfig, saveTotal, typeName } = ctx;

  function copyFile(fileName) {
    if (!fileName) return null;
    const src = path.join(UPLOAD_DIR, path.basename(fileName));
    if (!fs.existsSync(src)) return null;
    const dest = `copy-${crypto.randomBytes(12).toString('hex')}${path.extname(src).toLowerCase()}`;
    fs.copyFileSync(src, path.join(UPLOAD_DIR, dest));
    return dest;
  }
  const cols = table => db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
  // Copies rows, leaving out the listed columns (ids, links, and anything about past answers or progress).
  function copyRows(table, fromId, toId, skip, change = () => ({})) {
    const keep = cols(table).filter(c => !['id', 'quote_id', ...skip].includes(c));
    const ins = db.prepare(`INSERT INTO ${table} (quote_id, ${keep.join(', ')}) VALUES (?, ${keep.map(() => '?').join(', ')})`);
    const map = new Map();
    for (const row of db.prepare(`SELECT * FROM ${table} WHERE quote_id = ? ORDER BY id`).all(fromId)) {
      const v = { ...row, ...change(row) };
      if (v === null || v.__skip) continue;
      map.set(row.id, Number(ins.run(toId, ...keep.map(c => v[c] === undefined ? null : v[c])).lastInsertRowid));
    }
    return map;
  }

  const source = id => db.prepare('SELECT q.*, c.name AS customer_name, c.company AS customer_company FROM quotes q JOIN customers c ON c.id = q.customer_id WHERE q.id = ?').get(Number(id));
  const stageWord = s => ({ quote: 'quote', job: 'job', invoice: 'invoice' })[s] || 'quote';

  app.get('/quotes/:id(\\d+)/copy', requireLogin, requirePerm('edit_quotes'), (req, res) => {
    const q = source(req.params.id);
    if (!q) return res.redirect('/quotes');
    const counts = {
      items: db.prepare('SELECT COUNT(*) n FROM quote_items WHERE quote_id = ?').get(q.id).n,
      designs: db.prepare('SELECT COUNT(*) n FROM designs WHERE quote_id = ?').get(q.id).n,
      charges: db.prepare('SELECT COUNT(*) n FROM charges WHERE quote_id = ?').get(q.id).n,
      mockups: db.prepare('SELECT COUNT(*) n FROM mockups WHERE quote_id = ?').get(q.id).n,
      files: db.prepare('SELECT COUNT(*) n FROM request_files WHERE quote_id = ?').get(q.id).n
    };
    const year = new Date().getFullYear();
    const title = q.title ? q.title.replace(/\b(19|20)\d{2}\b/, String(year)) : '';
    res.render('quote_copy', { title: `Create similar quote from #${q.number}`, q, counts, stage: stageWord(q.stage), newTitle: title,
      customers: db.prepare('SELECT id, name, company FROM customers WHERE archived_at IS NULL ORDER BY COALESCE(company, name) LIMIT 2000').all() });
  });

  app.post('/quotes/:id(\\d+)/copy', requireLogin, requirePerm('edit_quotes'), (req, res) => {
    const q = source(req.params.id);
    if (!q) return res.redirect('/quotes');
    const c = db.prepare('SELECT * FROM customers WHERE id = ?').get(Number(req.body.customer_id) || q.customer_id);
    if (!c) { flash(req, 'err', 'Pick a customer.'); return res.redirect(`/quotes/${q.id}/copy`); }
    const withMockups = Boolean(req.body.mockups), waive = Boolean(req.body.waive_setup), keepSizes = req.body.sizes !== 'clear';
    const type = validType(c.price_type);
    let newId, number;
    db.exec('BEGIN');
    try {
      number = (db.prepare('SELECT MAX(number) AS n FROM quotes').get().n || 1000) + 1;
      const title = String(req.body.title || '').trim().slice(0, 200) || q.title || null;
      newId = Number(db.prepare(`INSERT INTO quotes (number, customer_id, title, public_token, tax_rate, price_type, pricing, notes, discount, discount_percent, discount_label,
          deposit_percent, deposit_amount, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(number, c.id, title, crypto.randomBytes(18).toString('base64url'), c.tax_exempt ? 0 : (shopInfo().defaultTaxRate || 0), type,
          JSON.stringify(pricingConfig(type)), q.notes, q.discount_percent != null ? 0 : (q.discount || 0), q.discount_percent, q.discount_label,
          q.deposit_percent, q.deposit_amount, req.user.id).lastInsertRowid);
      // Designs first, so garments can point at the new copies. A design can be marked as a repeat (no setup).
      const dmap = copyRows('designs', q.id, newId, [], () => (waive ? { waive_setup: 1 } : {}));
      copyRows('quote_items', q.id, newId, [], it => {
        const ids = (() => { try { return JSON.parse(it.design_ids || '[]'); } catch { return []; } })().map(id => dmap.get(id)).filter(Boolean);
        let sizes = it.sizes;
        if (!keepSizes && it.kind !== 'product') { try { sizes = JSON.stringify(Object.fromEntries(Object.keys(JSON.parse(it.sizes || '{}')).map(k => [k, 0]))); } catch { sizes = '{}'; } }
        return { design_ids: JSON.stringify(ids), sizes, qty: !keepSizes && it.kind === 'product' ? 0 : it.qty,
          option_selected: it.option_group ? it.option_selected : 1, est_delivery: null };
      });
      copyRows('charges', q.id, newId, []);
      if (withMockups) {
        copyRows('mockups', q.id, newId, ['status', 'response_name', 'response_comment', 'responded_at', 'response_ip', 'changes_seen_id', 'created_at'],
          m => { const f = copyFile(m.file_name); return f ? { file_name: f } : { __skip: true }; });
        copyRows('request_files', q.id, newId, ['created_at'], f => { const n = copyFile(f.file_name); return n ? { file_name: n } : { __skip: true }; });
      }
      db.exec('COMMIT');
    } catch (e) { try { db.exec('ROLLBACK'); } catch {} console.error('[copy quote]', e); flash(req, 'err', 'The copy didn\'t work. Nothing was changed.'); return res.redirect(`/quotes/${q.id}`); }
    saveTotal(newId);
    logEvent(newId, req.user.name, 'Created quote', `Similar to #${q.number} (${stageWord(q.stage)}), ${typeName(type)} pricing at today's prices${waive ? ', setup waived' : ''}`, clientIp(req));
    logEvent(q.id, req.user.name, 'Made a similar quote', `#${number}`, clientIp(req));
    flash(req, 'ok', `Quote #${number} is a copy of #${q.number}, priced at today's rates. Check blank costs, sizes and dates, then send it.`);
    res.redirect(`/quotes/${newId}`);
  });
};
