// Team webstores: turn a quote into an online store (shop.aspenbrandworks.com/<name>) where parents
// pick sizes and pay by card until the close date. When it closes, all orders become one job.
//
// Prices are always worked out here on the server from the store's own settings; whatever a browser
// sends is only "which item, which size, how many". Payment happens on Stripe's page (lib/payments.js).
module.exports = function (app, ctx) {
  const { db, requireLogin, requirePerm, flash, shopInfo, clientIp, localDate, Pricing, crypto, fs, path, UPLOAD_DIR,
    loadQuote, logEvent, notify, ownerIds, parse, money, multer } = ctx;
  const express = require('express');
  const QRCode = require('qrcode');
  const Pay = require('./payments');
  const r2 = Pricing.r2;
  const cents = n => Math.round(Number(n) * 100);

  // ---------- helpers ----------
  const RESERVED = new Set(['admin', 'api', 'app', 'shop', 'static', 'login', 'checkout', 'thanks', 'stripe', 'www', 'help', 'support', 'img']);
  const slugOk = s => /^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/.test(s) && !RESERVED.has(s) && !s.includes('--');
  const toSlug = s => String(s || '').toLowerCase().normalize('NFKD').replace(/[^\w\s-]/g, '').replace(/[\s_]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 40).replace(/-$/, '');
  const clean = (v, max = 200) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
  const getStore = id => db.prepare('SELECT * FROM stores WHERE id = ?').get(Number(id));
  const bySlug = slug => db.prepare('SELECT * FROM stores WHERE slug = ?').get(String(slug || '').toLowerCase());
  const itemsOf = (storeId, all = true) => db.prepare(`SELECT * FROM store_items WHERE store_id = ? ${all ? '' : 'AND active = 1'} ORDER BY position, id`).all(storeId)
    .map(i => ({ ...i, sizes: parse(i.sizes, []), upcharges: parse(i.upcharges, {}) }));
  const isOpen = s => s.status === 'open' && (!s.closes_on || localDate() <= s.closes_on);
  const storeUrl = (req, s) => {
    const shopHost = process.env.SHOP_HOST ? String(process.env.SHOP_HOST).replace(/^https?:\/\//, '').replace(/\/+$/, '') : null;
    return shopHost ? `https://${shopHost}/${s.slug}` : `${ctx.publicBase(req)}/shop/${s.slug}`;
  };
  // Price of one piece: base + size upcharge + fundraising (+ name fee when a name/number is added).
  function unitFor(store, item, size, personalized) {
    const base = r2(Number(item.price) + (item.kind === 'apparel' ? Number(item.upcharges[size] || 0) : 0));
    const fund = store.markup_kind === 'percent' ? r2(base * Number(store.markup || 0) / 100) : r2(Number(store.markup || 0));
    const name = personalized && item.personalize ? r2(Number(store.name_fee || 0)) : 0;
    return { unit: r2(base + fund + name), fund, base, nameFee: name };
  }
  const fromPrice = (store, item) => unitFor(store, item, item.sizes[0], false).unit;
  const rateFor = s => (s.tax_exempt ? 0 : Number(s.tax_rate || 0));

  // ---------- create a store from a quote ----------
  function defaultSizes(config, quoteSizes) {
    const all = config.sizes;
    const used = Object.keys(quoteSizes || {}).filter(k => quoteSizes[k] > 0).map(k => all.indexOf(k)).filter(i => i >= 0);
    let lo = all.indexOf('S'), hi = all.indexOf('XL');
    if (lo < 0) lo = 0; if (hi < 0) hi = all.length - 1;
    if (used.length) { lo = Math.min(lo, ...used); hi = Math.max(hi, ...used); }
    return all.slice(lo, hi + 1);
  }
  function copyImage(fileName) {
    if (!fileName) return null;
    const src = path.join(UPLOAD_DIR, path.basename(fileName));
    if (!fs.existsSync(src)) return null;
    const dest = `store-${crypto.randomBytes(12).toString('hex')}${path.extname(src).toLowerCase()}`;
    fs.copyFileSync(src, path.join(UPLOAD_DIR, dest));
    return dest;
  }
  app.post('/quotes/:id/webstore', requireLogin, requirePerm('manage_stores'), (req, res) => {
    const data = loadQuote(Number(req.params.id));
    if (!data) return res.redirect('/quotes');
    const { q, customer, items, designs, priced, config, mockups } = data;
    const sellable = items.filter(i => !(i.option_group && !i.option_selected)).filter(i => i.kind === 'product' || Object.values(i.sizes).some(n => n > 0) || (i.designIds || []).length);
    if (!sellable.length) { flash(req, 'err', 'Add at least one garment or product to the quote first; each one becomes an item in the store.'); return res.redirect(`/quotes/${q.id}`); }
    let slug = toSlug(customer.company || customer.name || q.title || `store-${q.number}`) || `store-${q.number}`;
    if (slug.length < 3) slug = `${slug}-store`;
    for (let n = 2; bySlug(slug) || !slugOk(slug); n++) slug = `${toSlug(slug).slice(0, 34)}-${n}`;
    // Pictures: an item gets the quote mockup whose name or label mentions it; otherwise mockups go to items in order.
    const pics = (mockups || []).filter(m => /^image\//.test(m.mime || ''));
    const words = s => String(s || '').toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 2);
    const picFor = (it, i) => {
      const keys = [...words(it.description), ...words(it.style)];
      const hit = keys.length && pics.find(m => { const w = new Set(words(`${m.label || ''} ${m.original_name || ''}`)); return keys.some(k => w.has(k)); });
      return hit || pics[i] || pics[0] || null;
    };
    const t = priced.totals;
    db.exec('BEGIN');
    try {
      const sid = Number(db.prepare(`INSERT INTO stores (quote_id, customer_id, slug, title, welcome, tax_exempt, tax_rate, contact_email, created_by, allow_pickup, pickup_note)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`).run(q.id, customer.id, slug, clean(q.title || customer.company || customer.name, 120) || 'Team store',
          'Order your gear by the close date. Everything is printed together after the store closes.',
          customer.tax_exempt ? 1 : 0, shopInfo().defaultTaxRate || 0, customer.email || null, req.user.id,
          'Orders are delivered to the team for pickup.').lastInsertRowid);
      sellable.forEach((it, pos) => {
        const p = priced.items[it.id] || {};
        let price, kind = it.kind === 'product' ? 'product' : 'apparel', sizes = [], up = {};
        if (kind === 'product') {
          price = r2((Number(it.unitPrice) || 0) + ((Number(it.setupFee) || 0) / Math.max(1, Number(it.qty) || 1)));
        } else {
          const baseEach = r2((p.garmentEach || 0) + (p.decoEach || 0));
          const share = t.itemsSubtotal > 0 && p.totalQty ? (t.setupTotal * (p.total / t.itemsSubtotal)) / p.totalQty : 0;
          price = Math.ceil((baseEach + share) * 2) / 2;   // round up to the next 50¢
          sizes = defaultSizes(config, it.sizes);
          for (const s of sizes) if (Number((config.sizeUpcharges || {})[s]) > 0) up[s] = Number(config.sizeUpcharges[s]);
        }
        const snap = { item: { description: it.description, style: it.style, color: it.color, supplier: it.supplier, blank_cost: it.blank_cost, kind: it.kind,
          item_number: it.item_number, imprint: it.imprint, unit_price: it.unit_price, unit_cost: it.unit_cost, setup_fee: it.setup_fee, catalog: it.catalog },
          designIds: it.designIds || [] };
        db.prepare(`INSERT INTO store_items (store_id, quote_item_id, position, name, description, style, color, kind, price, sizes, upcharges, image, snapshot)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(sid, it.id, pos, clean(it.description, 120) || 'Item', null, it.style || null, it.color || null, kind,
          Math.max(0, price || 0), JSON.stringify(sizes), JSON.stringify(up), (img => img ? copyImage(img.file_name) : null)(picFor(it, pos)), JSON.stringify(snap));
      });
      db.exec('COMMIT');
      logEvent(q.id, req.user.name, 'Created a webstore', slug, clientIp(req));
      flash(req, 'ok', 'Webstore created as a draft. Check the prices, sizes and pictures, then open it.');
      res.redirect(`/stores/${sid}`);
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  });

  // ---------- staff pages ----------
  const salesOf = sid => db.prepare(`SELECT COUNT(*) AS orders, COALESCE(SUM(total), 0) AS total, COALESCE(SUM(fundraising), 0) AS fundraising,
    COALESCE(SUM(tax), 0) AS tax, COALESCE(SUM(shipping), 0) AS shipping FROM store_orders WHERE store_id = ? AND status = 'paid'`).get(sid);
  const piecesOf = sid => db.prepare(`SELECT COALESCE(SUM(l.qty), 0) AS n FROM store_order_lines l JOIN store_orders o ON o.id = l.order_id WHERE o.store_id = ? AND o.status = 'paid'`).get(sid).n;

  app.get('/stores', requireLogin, requirePerm('manage_stores'), (req, res) => {
    const stores = db.prepare(`SELECT s.*, c.name AS customer_name, c.company AS customer_company FROM stores s JOIN customers c ON c.id = s.customer_id ORDER BY
      CASE s.status WHEN 'open' THEN 0 WHEN 'draft' THEN 1 ELSE 2 END, s.updated_at DESC LIMIT 300`).all()
      .map(s => ({ ...s, sales: salesOf(s.id), pieces: piecesOf(s.id), openNow: isOpen(s) }));
    res.render('stores', { title: 'Webstores', stores, payReady: Pay.ready(), payTest: Pay.testMode() });
  });

  function storePage(req, res, store, extra = {}) {
    const items = itemsOf(store.id);
    const orders = db.prepare(`SELECT * FROM store_orders WHERE store_id = ? AND status != 'pending' AND status != 'expired' ORDER BY id DESC LIMIT 1000`).all(store.id);
    const lines = db.prepare(`SELECT l.*, o.buyer_name, o.player, o.number AS order_number FROM store_order_lines l JOIN store_orders o ON o.id = l.order_id
      WHERE o.store_id = ? AND o.status = 'paid' ORDER BY l.store_item_id, l.id`).all(store.id);
    // Totals by item and size, for ordering blanks.
    const bySize = {};
    for (const l of lines) { const k = l.store_item_id; bySize[k] = bySize[k] || {}; const s = l.size || 'One size'; bySize[k][s] = (bySize[k][s] || 0) + l.qty; }
    const config = ctx.pricingConfig('retail');
    const quote = store.quote_id ? db.prepare('SELECT id, number, title FROM quotes WHERE id = ?').get(store.quote_id) : null;
    const job = store.job_id ? db.prepare('SELECT id, number FROM quotes WHERE id = ?').get(store.job_id) : null;
    const customer = db.prepare('SELECT id, name, company, email FROM customers WHERE id = ?').get(store.customer_id);
    const pending = db.prepare(`SELECT COUNT(*) AS n FROM store_orders WHERE store_id = ? AND status = 'pending'`).get(store.id).n;
    const quoteMockups = store.quote_id ? db.prepare("SELECT id, label, original_name FROM mockups WHERE quote_id = ? AND mime LIKE 'image/%' ORDER BY id").all(store.quote_id) : [];
    res.render('store', { title: store.title, store, items, quoteMockups, orders, lines, bySize, sizesAll: config.sizes, quote, job, customer, pending,
      sales: salesOf(store.id), pieces: piecesOf(store.id), url: storeUrl(req, store), openNow: isOpen(store),
      payReady: Pay.ready(), payTest: Pay.testMode(), hookReady: Pay.webhookReady(), unitFor, today: localDate(), appBase: ctx.publicBase(req), ...extra });
  }
  app.get('/stores/:id', requireLogin, requirePerm('manage_stores'), (req, res) => {
    const s = getStore(req.params.id); if (!s) return res.redirect('/stores');
    storePage(req, res, s);
  });
  app.get('/stores/:id/qr.png', requireLogin, requirePerm('manage_stores'), async (req, res) => {
    const s = getStore(req.params.id); if (!s) return res.sendStatus(404);
    res.type('png').set('Content-Disposition', `inline; filename="${s.slug}-qr.png"`).send(await QRCode.toBuffer(storeUrl(req, s), { margin: 2, width: 600 }));
  });

  app.post('/stores/:id/settings', requireLogin, requirePerm('manage_stores'), (req, res) => {
    const s = getStore(req.params.id); if (!s) return res.redirect('/stores');
    const b = req.body, back = `/stores/${s.id}#settings`;
    const slug = toSlug(b.slug);
    if (!slugOk(slug)) { flash(req, 'err', 'The store address must be 3–40 letters, numbers or dashes (e.g. mapletonsoccer).'); return res.redirect(back); }
    const other = bySlug(slug);
    if (other && other.id !== s.id) { flash(req, 'err', `The address "${slug}" is already used by another store.`); return res.redirect(back); }
    const date = v => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) && !isNaN(new Date(v + 'T12:00:00Z')) ? v : null);
    const num = (v, max) => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? Math.min(r2(n), max) : 0; };
    const pickup = b.allow_pickup ? 1 : 0, ship = b.allow_ship ? 1 : 0;
    if (!pickup && !ship) { flash(req, 'err', 'Allow pickup, shipping, or both.'); return res.redirect(back); }
    const email = clean(b.contact_email, 160);
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { flash(req, 'err', 'The coach\'s email doesn\'t look right.'); return res.redirect(back); }
    db.prepare(`UPDATE stores SET slug = ?, title = ?, welcome = ?, closes_on = ?, deliver_by = ?, allow_pickup = ?, pickup_note = ?, allow_ship = ?, ship_fee = ?,
      tax_exempt = ?, tax_rate = ?, markup_kind = ?, markup = ?, name_fee = ?, contact_email = ?, updated_at = datetime('now') WHERE id = ?`).run(
      slug, clean(b.title, 120) || s.title, String(b.welcome || '').replace(/\r/g, '').trim().slice(0, 1500) || null, date(b.closes_on), date(b.deliver_by),
      pickup, clean(b.pickup_note, 200) || null, ship, num(b.ship_fee, 500), b.tax_exempt ? 1 : 0, num(b.tax_rate, 20),
      b.markup_kind === 'percent' ? 'percent' : 'amount', num(b.markup, b.markup_kind === 'percent' ? 100 : 1000), num(b.name_fee, 100), email || null, s.id);
    flash(req, 'ok', 'Store settings saved.');
    res.redirect(back);
  });

  app.post('/stores/:id/items/:iid', requireLogin, requirePerm('manage_stores'), (req, res) => {
    const s = getStore(req.params.id); if (!s) return res.redirect('/stores');
    const it = db.prepare('SELECT * FROM store_items WHERE id = ? AND store_id = ?').get(Number(req.params.iid), s.id);
    if (!it) return res.redirect(`/stores/${s.id}`);
    const b = req.body, config = ctx.pricingConfig('retail');
    const price = Number(b.price);
    if (!Number.isFinite(price) || price < 0 || price > 10000) { flash(req, 'err', 'Enter a price from $0 to $10,000.'); return res.redirect(`/stores/${s.id}#items`); }
    let sizes = it.kind === 'apparel' ? config.sizes.filter(z => [].concat(b.sizes || []).includes(z)) : [];
    if (it.kind === 'apparel' && !sizes.length) { flash(req, 'err', `Pick at least one size for ${it.name}.`); return res.redirect(`/stores/${s.id}#items`); }
    const up = {};
    for (const z of sizes) { const n = Number(b[`up_${z}`]); if (Number.isFinite(n) && n > 0) up[z] = Math.min(r2(n), 100); }
    db.prepare('UPDATE store_items SET name = ?, description = ?, price = ?, sizes = ?, upcharges = ?, personalize = ?, active = ? WHERE id = ?').run(
      clean(b.name, 120) || it.name, String(b.description || '').trim().slice(0, 600) || null, r2(price), JSON.stringify(sizes), JSON.stringify(up),
      b.personalize ? 1 : 0, b.active ? 1 : 0, it.id);
    db.prepare("UPDATE stores SET updated_at = datetime('now') WHERE id = ?").run(s.id);
    flash(req, 'ok', `${clean(b.name, 120) || it.name} saved.`);
    res.redirect(`/stores/${s.id}#item-${it.id}`);
  });

  const imgUpload = multer({
    storage: multer.diskStorage({ destination: UPLOAD_DIR, filename: (r, f, cb) => cb(null, `store-${crypto.randomBytes(12).toString('hex')}${({ 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp' })[f.mimetype] || '.img'}`) }),
    limits: { fileSize: 8 * 1024 * 1024, files: 1 },
    fileFilter: (r, f, cb) => cb(null, ['image/png', 'image/jpeg', 'image/webp'].includes(f.mimetype))
  });
  app.post('/stores/:id/items/:iid/image', requireLogin, requirePerm('manage_stores'), (req, res) => {
    imgUpload.single('image')(req, res, err => {
      const s = getStore(req.params.id); if (!s) return res.redirect('/stores');
      const it = db.prepare('SELECT * FROM store_items WHERE id = ? AND store_id = ?').get(Number(req.params.iid), s.id);
      if (err || !req.file || !it) { if (req.file) fs.rmSync(req.file.path, { force: true }); flash(req, 'err', 'Upload a PNG, JPG or WebP picture up to 8 MB.'); return res.redirect(`/stores/${s.id}#items`); }
      if (it.image) fs.rmSync(path.join(UPLOAD_DIR, path.basename(it.image)), { force: true });
      db.prepare('UPDATE store_items SET image = ? WHERE id = ?').run(req.file.filename, it.id);
      flash(req, 'ok', `New picture for ${it.name}.`);
      res.redirect(`/stores/${s.id}#item-${it.id}`);
    });
  });

  // Use one of the quote's mockups as an item's picture (or remove the picture).
  app.post('/stores/:id/items/:iid/mockup', requireLogin, requirePerm('manage_stores'), (req, res) => {
    const s = getStore(req.params.id); if (!s) return res.redirect('/stores');
    const it = db.prepare('SELECT * FROM store_items WHERE id = ? AND store_id = ?').get(Number(req.params.iid), s.id);
    if (!it) return res.redirect(`/stores/${s.id}#items`);
    let file = null;
    if (req.body.mockup_id !== 'none') {
      const m = db.prepare('SELECT * FROM mockups WHERE id = ? AND quote_id = ?').get(Number(req.body.mockup_id), s.quote_id);
      if (!m || !/^image\//.test(m.mime || '') || !(file = copyImage(m.file_name))) { flash(req, 'err', 'That mockup isn\'t a picture that can be used.'); return res.redirect(`/stores/${s.id}#item-${it.id}`); }
    }
    if (it.image) fs.rmSync(path.join(UPLOAD_DIR, path.basename(it.image)), { force: true });
    db.prepare('UPDATE store_items SET image = ? WHERE id = ?').run(file, it.id);
    flash(req, 'ok', file ? `New picture for ${it.name}.` : `Picture removed from ${it.name}.`);
    res.redirect(`/stores/${s.id}#item-${it.id}`);
  });

  app.post('/stores/:id/status', requireLogin, requirePerm('manage_stores'), (req, res) => {
    const s = getStore(req.params.id); if (!s) return res.redirect('/stores');
    const to = String(req.body.status || '');
    if (to === 'open') {
      const problems = [];
      if (!itemsOf(s.id, false).length) problems.push('turn on at least one item');
      if (!Pay.ready()) problems.push('set up card payments (Admin → Payments & deposits)');
      if (s.closes_on && s.closes_on < localDate()) problems.push('pick a close date that isn\'t in the past');
      if (s.job_id) problems.push('this store already became a job; make a new store for a second round');
      if (problems.length) { flash(req, 'err', `Before opening: ${problems.join('; ')}.`); return res.redirect(`/stores/${s.id}`); }
    }
    if (!['open', 'closed', 'draft'].includes(to)) return res.redirect(`/stores/${s.id}`);
    db.prepare("UPDATE stores SET status = ?, updated_at = datetime('now') WHERE id = ?").run(to, s.id);
    if (s.quote_id) logEvent(s.quote_id, req.user.name, to === 'open' ? 'Opened webstore' : to === 'closed' ? 'Closed webstore' : 'Webstore back to draft', s.slug, clientIp(req));
    flash(req, 'ok', to === 'open' ? 'The store is open. Share the link or QR code with the coach.' : to === 'closed' ? 'The store is closed to new orders.' : 'The store is back to draft (only staff can see it).');
    res.redirect(`/stores/${s.id}`);
  });

  app.post('/stores/:id/orders/:oid/status', requireLogin, requirePerm('manage_stores'), (req, res) => {
    const s = getStore(req.params.id); if (!s) return res.redirect('/stores');
    const o = db.prepare('SELECT * FROM store_orders WHERE id = ? AND store_id = ?').get(Number(req.params.oid), s.id);
    const to = String(req.body.status || '');
    if (!o || !['cancelled', 'refunded', 'paid'].includes(to) || o.status === 'pending' || o.status === 'expired') return res.redirect(`/stores/${s.id}#orders`);
    if (s.job_id && to !== o.status) { flash(req, 'err', 'This store already became a job. Change the job\'s sizes by hand if an order is refunded now.'); }
    db.prepare('UPDATE store_orders SET status = ?, note = ? WHERE id = ?').run(to, clean(req.body.note, 300) || o.note, o.id);
    if (s.quote_id) logEvent(s.quote_id, req.user.name, `Webstore order ${o.number} marked ${to}`, clean(req.body.note, 300) || null, clientIp(req));
    flash(req, 'ok', `Order ${o.number} marked ${to}.${to === 'refunded' ? ' Remember to refund it with the card processor too, if you haven\'t.' : ''}`);
    res.redirect(`/stores/${s.id}#orders`);
  });

  // Handout list / spreadsheet of every paid piece.
  app.get('/stores/:id/orders.csv', requireLogin, requirePerm('manage_stores'), (req, res) => {
    const s = getStore(req.params.id); if (!s) return res.sendStatus(404);
    const rows = db.prepare(`SELECT o.number, o.created_at, o.buyer_name, o.player, o.email, o.phone, o.delivery, o.ship_street, o.ship_city, o.ship_state, o.ship_zip,
      l.item_name, l.size, l.qty, l.name_text, l.number_text, l.unit_price FROM store_order_lines l JOIN store_orders o ON o.id = l.order_id
      WHERE o.store_id = ? AND o.status = 'paid' ORDER BY o.player, o.buyer_name, o.id`).all(s.id);
    const cell = v => { let t = String(v ?? ''); if (/^[=+\-@\t\r]/.test(t)) t = "'" + t; return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
    const head = ['Order', 'Date', 'Buyer', 'Player', 'Email', 'Phone', 'Delivery', 'Street', 'City', 'State', 'ZIP', 'Item', 'Size', 'Qty', 'Name on item', 'Number', 'Price each'];
    const csv = [head, ...rows.map(r => [r.number, r.created_at, r.buyer_name, r.player, r.email, r.phone, r.delivery, r.ship_street, r.ship_city, r.ship_state, r.ship_zip,
      r.item_name, r.size, r.qty, r.name_text, r.number_text, r.unit_price.toFixed(2)])].map(r => r.map(cell).join(',')).join('\r\n');
    res.type('text/csv').set('Content-Disposition', `attachment; filename="${s.slug}-orders.csv"`).send('\uFEFF' + csv);
  });

  // ---------- close the store into one job ----------
  const colsOf = t => db.prepare(`PRAGMA table_info(${t})`).all().map(c => c.name);
  app.post('/stores/:id/job', requireLogin, requirePerm('manage_stores'), (req, res) => {
    const s = getStore(req.params.id); if (!s) return res.redirect('/stores');
    if (s.job_id) { flash(req, 'err', 'This store already has a job.'); return res.redirect(`/stores/${s.id}`); }
    if (isOpen(s)) { flash(req, 'err', 'Close the store first, so no more orders come in while the job is made.'); return res.redirect(`/stores/${s.id}`); }
    if (!req.can('edit_quotes')) { flash(req, 'err', 'Making the job needs permission to create quotes and jobs.'); return res.redirect(`/stores/${s.id}`); }
    const src = s.quote_id ? db.prepare('SELECT * FROM quotes WHERE id = ?').get(s.quote_id) : null;
    const lines = db.prepare(`SELECT l.* FROM store_order_lines l JOIN store_orders o ON o.id = l.order_id WHERE o.store_id = ? AND o.status = 'paid'`).all(s.id);
    if (!lines.length) { flash(req, 'err', 'There are no paid orders to make a job from.'); return res.redirect(`/stores/${s.id}`); }
    const items = itemsOf(s.id);
    const c = db.prepare('SELECT * FROM customers WHERE id = ?').get(s.customer_id);
    db.exec('BEGIN');
    try {
      const number = (db.prepare('SELECT MAX(number) AS n FROM quotes').get().n || 1000) + 1;
      const type = src ? src.price_type : ctx.validType(c.price_type);
      const pricing = src ? src.pricing : JSON.stringify(ctx.pricingConfig(type));
      const roster = db.prepare(`SELECT o.player, o.buyer_name, l.item_name, l.size, l.qty, l.name_text, l.number_text FROM store_order_lines l JOIN store_orders o ON o.id = l.order_id
        WHERE o.store_id = ? AND o.status = 'paid' ORDER BY COALESCE(o.player, o.buyer_name), l.item_name`).all(s.id);
      const named = roster.filter(r => r.name_text || r.number_text);
      const notes = `From webstore ${s.slug} (${lines.length} lines, paid online).` + (named.length ? '\n\nNames / numbers:\n' + named.map(r =>
        `${r.item_name} ${r.size || ''}: ${[r.name_text, r.number_text].filter(Boolean).join(' #')} (${r.player || r.buyer_name})`).join('\n') : '');
      const jid = Number(db.prepare(`INSERT INTO quotes (number, customer_id, title, public_token, tax_rate, price_type, pricing, created_by, stage, status, job_status,
        job_at, approved_at, approved_name, due_date, notes) VALUES (?, ?, ?, ?, 0, ?, ?, ?, 'job', 'approved', 'new', datetime('now'), datetime('now'), ?, ?, ?)`)
        .run(number, s.customer_id, `${s.title} webstore`.slice(0, 120), crypto.randomBytes(18).toString('base64url'), type, pricing, req.user.id,
          'Paid online through the webstore', s.deliver_by || null, notes.slice(0, 20000)).lastInsertRowid);
      // Designs: copied from the original quote, with new ids.
      const map = {};
      if (src) {
        const dcols = colsOf('designs').filter(k => !['id', 'quote_id'].includes(k));
        for (const d of db.prepare('SELECT * FROM designs WHERE quote_id = ? ORDER BY position, id').all(src.id)) {
          map[d.id] = Number(db.prepare(`INSERT INTO designs (quote_id, ${dcols.join(', ')}) VALUES (?, ${dcols.map(() => '?').join(', ')})`).run(jid, ...dcols.map(k => d[k])).lastInsertRowid);
        }
      }
      // Garments: one per store item, with the paid size totals.
      items.forEach((it, pos) => {
        const mine = lines.filter(l => l.store_item_id === it.id);
        if (!mine.length) return;
        const snap = parse(it.snapshot, {}), si = snap.item || {};
        const designIds = (snap.designIds || []).map(d => map[d]).filter(Boolean);
        if (it.kind === 'product') {
          db.prepare(`INSERT INTO quote_items (quote_id, position, kind, description, supplier, item_number, color, imprint, qty, unit_price, unit_cost, setup_fee, blank_cost, sizes, design_ids)
            VALUES (?, ?, 'product', ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, '{}', ?)`).run(jid, pos, it.name, si.supplier || null, si.item_number || null, it.color || null, si.imprint || null,
            mine.reduce((t, l) => t + l.qty, 0), Number(si.unit_price) || it.price, si.unit_cost ?? null, Number(si.setup_fee) || 0, JSON.stringify(designIds));
        } else {
          const sizes = {};
          for (const l of mine) sizes[l.size] = (sizes[l.size] || 0) + l.qty;
          db.prepare(`INSERT INTO quote_items (quote_id, position, description, style, color, supplier, blank_cost, sizes, design_ids, catalog) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(jid, pos, it.name, it.style || si.style || null, it.color || si.color || null, si.supplier || null, Number(si.blank_cost) || 0, JSON.stringify(sizes), JSON.stringify(designIds), si.catalog || null);
        }
      });
      // Mockups: copied so the job has the artwork proofs.
      if (src) for (const m of db.prepare('SELECT * FROM mockups WHERE quote_id = ? ORDER BY id').all(src.id)) {
        const f = copyImage(m.file_name);
        if (f) db.prepare('INSERT INTO mockups (quote_id, file_name, original_name, mime, label) VALUES (?, ?, ?, ?, ?)').run(jid, f, m.original_name, m.mime, m.label);
      }
      db.prepare("UPDATE stores SET job_id = ?, status = 'closed', updated_at = datetime('now') WHERE id = ?").run(jid, s.id);
      db.exec('COMMIT');
      ctx.saveTotal(jid);
      if (ctx.setCalendars && ctx.autoCalendars) ctx.setCalendars(jid, ctx.autoCalendars(jid));
      logEvent(jid, req.user.name, 'Created from webstore', `${s.slug}: ${lines.reduce((t, l) => t + l.qty, 0)} pieces`, clientIp(req));
      flash(req, 'ok', `Job #${number} created with all the webstore sizes. It's already paid through the store, so there's no invoice to send the customer.`);
      res.redirect(`/quotes/${jid}`);
    } catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
  });

  // ---------- the public store ----------
  const shopRate = new Map();
  const allow = (key, limit, ms) => {
    const now = Date.now(), b = shopRate.get(key);
    if (shopRate.size > 20000) for (const [k, v] of shopRate) if (now - v.start > ms) shopRate.delete(k);
    if (!b || now - b.start >= ms) { shopRate.set(key, { start: now, n: 1 }); return true; }
    if (b.n >= limit) return false; b.n++; return true;
  };
  const canPreview = req => !!(req.user && typeof req.can === 'function' && req.can('manage_stores'));
  function publicStore(req, res) {
    const s = bySlug(req.params.slug);
    if (!s || (s.status === 'draft' && !canPreview(req))) return null;
    return s;
  }
  app.get('/shop', (req, res) => res.render('store_public_home', { title: shopInfo().name }));
  app.get('/shop/:slug', (req, res) => {
    const s = publicStore(req, res);
    if (!s) return res.status(404).render('store_public_home', { title: shopInfo().name, notFound: true });
    const items = itemsOf(s.id, false).map(i => ({ ...i, from: fromPrice(s, i),
      prices: Object.fromEntries((i.kind === 'apparel' ? i.sizes : ['One size']).map(z => [z, unitFor(s, i, z, false).unit])) }));
    res.set('Cache-Control', 'no-store');
    res.render('store_public', { title: s.title, store: s, items, openNow: isOpen(s), preview: s.status === 'draft',
      payTest: Pay.testMode(), payReady: Pay.ready(), rate: rateFor(s), base: `/shop/${s.slug}` });
  });
  app.get('/shop/:slug/img/:iid', (req, res) => {
    const s = publicStore(req, res); if (!s) return res.sendStatus(404);
    const it = db.prepare('SELECT image FROM store_items WHERE id = ? AND store_id = ?').get(Number(req.params.iid), s.id);
    if (!it || !it.image) return res.sendStatus(404);
    const f = path.join(UPLOAD_DIR, path.basename(it.image));
    if (!fs.existsSync(f)) return res.sendStatus(404);
    // The page links each picture with ?v=<its file>, so a new picture gets a new address and shows right away.
    res.set('Cache-Control', req.query.v ? 'public, max-age=86400' : 'no-cache').set('X-Content-Type-Options', 'nosniff').sendFile(f);
  });

  // Checkout: the browser sends only items, sizes and quantities; every price comes from the store.
  const jsonBody = express.json({ limit: '40kb' });
  app.post('/shop/:slug/checkout', jsonBody, async (req, res) => {
    const fail = (status, msg) => res.status(status).json({ ok: false, error: msg });
    const ip = clientIp(req);
    // Generous per address: parents at a team meeting can all share one school Wi-Fi address.
    if (!allow(`co:${ip}`, 40, 10 * 60000)) return fail(429, 'Too many tries. Please wait a few minutes and try again.');
    const s = publicStore(req, res);
    if (!s) return fail(404, 'This store isn\'t available.');
    if (!isOpen(s)) return fail(409, s.status === 'draft' ? 'This store isn\'t open yet.' : 'This store is closed.');
    if (!Pay.ready()) return fail(503, 'Card payments aren\'t set up yet. Please contact the shop.');
    const b = req.body || {};
    const name = clean(b.name, 120), email = clean(b.email, 160).toLowerCase(), phone = clean(b.phone, 40), player = clean(b.player, 120);
    if (!name) return fail(400, 'Enter your name.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail(400, 'Enter a valid email for your receipt.');
    const delivery = b.delivery === 'ship' ? 'ship' : 'pickup';
    if (delivery === 'ship' && !s.allow_ship) return fail(400, 'This store doesn\'t ship.');
    if (delivery === 'pickup' && !s.allow_pickup) return fail(400, 'This store only ships.');
    const ship = { name: clean(b.ship_name, 120) || name, street: clean(b.ship_street, 160), city: clean(b.ship_city, 80), state: clean(b.ship_state, 2).toUpperCase(), zip: clean(b.ship_zip, 10) };
    if (delivery === 'ship' && (!ship.street || !ship.city || !/^[A-Z]{2}$/.test(ship.state) || !/^\d{5}(-\d{4})?$/.test(ship.zip))) return fail(400, 'Enter the full shipping address (street, city, 2-letter state, ZIP).');
    const raw = Array.isArray(b.lines) ? b.lines : [];
    if (!raw.length) return fail(400, 'Your cart is empty.');
    if (raw.length > 40) return fail(400, 'That\'s a lot of lines! Please split it into two orders.');
    const items = Object.fromEntries(itemsOf(s.id, false).map(i => [i.id, i]));
    const lines = [];
    for (const l of raw) {
      const it = items[Number(l && l.item)];
      if (!it) return fail(409, 'An item in your cart is no longer available. Please refresh the page.');
      const qty = Number(l.qty);
      if (!Number.isInteger(qty) || qty < 1 || qty > 100) return fail(400, 'Quantities must be whole numbers from 1 to 100.');
      const size = it.kind === 'apparel' ? String(l.size || '') : null;
      if (it.kind === 'apparel' && !it.sizes.includes(size)) return fail(409, `Size ${clean(size, 10)} isn't available for ${it.name}. Please refresh the page.`);
      const nameText = it.personalize ? clean(l.name_text, 20) : '', numberText = it.personalize ? clean(l.number_text, 4) : '';
      if (numberText && !/^\d{1,3}$/.test(numberText)) return fail(400, 'Numbers can be 1 to 3 digits.');
      const p = unitFor(s, it, size, !!(nameText || numberText));
      lines.push({ it, size, qty, nameText, numberText, ...p });
    }
    const subtotal = r2(lines.reduce((t, l) => t + l.unit * l.qty, 0));
    const fundraising = r2(lines.reduce((t, l) => t + l.fund * l.qty, 0));
    const shipping = delivery === 'ship' ? r2(Number(s.ship_fee) || 0) : 0;
    const tax = r2(subtotal * rateFor(s) / 100);
    const total = r2(subtotal + shipping + tax);
    if (total <= 0) return fail(400, 'This order has no charge. Please contact the shop.');
    if (total > 20000) return fail(400, 'That order is too large to pay online. Please contact the shop.');
    // Save the order first (pending), then send the buyer to Stripe's payment page.
    const prefix = s.slug.replace(/-/g, '').slice(0, 4).toUpperCase();
    let oid, number;
    for (let tries = 0; tries < 5 && !oid; tries++) {
      const n = db.prepare('SELECT COUNT(*) AS n FROM store_orders WHERE store_id = ?').get(s.id).n + 1001 + tries;
      number = `${prefix}-${n}`;
      try {
        db.exec('BEGIN');
        oid = Number(db.prepare(`INSERT INTO store_orders (store_id, number, buyer_name, email, phone, player, delivery, ship_name, ship_street, ship_city, ship_state, ship_zip,
          subtotal, fundraising, shipping, tax, total, test_mode, ip) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          s.id, number, name, email, phone || null, player || null, delivery, delivery === 'ship' ? ship.name : null, delivery === 'ship' ? ship.street : null,
          delivery === 'ship' ? ship.city : null, delivery === 'ship' ? ship.state : null, delivery === 'ship' ? ship.zip : null,
          subtotal, fundraising, shipping, tax, total, Pay.testMode() ? 1 : 0, ip).lastInsertRowid);
        for (const l of lines) db.prepare(`INSERT INTO store_order_lines (order_id, store_item_id, item_name, size, qty, name_text, number_text, unit_price, fundraising_each)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(oid, l.it.id, l.it.name, l.size, l.qty, l.nameText || null, l.numberText || null, l.unit, l.fund);
        db.exec('COMMIT');
      } catch (e) { try { db.exec('ROLLBACK'); } catch {} oid = null; if (!/UNIQUE/.test(e.message)) throw e; }
    }
    if (!oid) return fail(500, 'Couldn\'t start the order. Please try again.');
    const base = req.get('host') && /^shop\./i.test(req.hostname) ? `${req.protocol}://${req.get('host')}/${s.slug}` : `${ctx.publicBase(req)}/shop/${s.slug}`;
    const payLines = lines.map(l => ({ qty: l.qty, amountCents: cents(l.unit),
      name: `${l.it.name}${l.size ? ` (${l.size})` : ''}${l.nameText || l.numberText ? ` · ${[l.nameText, l.numberText && '#' + l.numberText].filter(Boolean).join(' ')}` : ''}` }));
    if (shipping) payLines.push({ qty: 1, amountCents: cents(shipping), name: 'Shipping' });
    if (tax) payLines.push({ qty: 1, amountCents: cents(tax), name: `Sales tax (${rateFor(s)}%)` });
    // Safety: what Stripe will charge must equal the order total to the cent.
    if (payLines.reduce((t, l) => t + l.amountCents * l.qty, 0) !== cents(total)) {
      db.prepare("UPDATE store_orders SET status = 'expired' WHERE id = ?").run(oid);
      return fail(500, 'The order total didn\'t add up. Please contact the shop.');
    }
    try {
      const session = await Pay.createCheckout({ orderId: oid, orderNumber: number, lines: payLines, email,
        successUrl: `${base}/thanks?order=${oid}&session_id={CHECKOUT_SESSION_ID}`, cancelUrl: `${base}?cancelled=1`,
        description: `${s.title} order ${number}` });
      db.prepare('UPDATE store_orders SET payment_session = ? WHERE id = ?').run(session.id, oid);
      res.json({ ok: true, url: session.url, order: number });
    } catch (e) {
      db.prepare("UPDATE store_orders SET status = 'expired', note = ? WHERE id = ?").run(String(e.message).slice(0, 200), oid);
      if (!(e instanceof Pay.PaymentError)) console.error('[store checkout]', e);
      fail(502, e instanceof Pay.PaymentError ? e.message : 'Couldn\'t start the payment. Please try again.');
    }
  });

  // Mark an order paid once Stripe confirms it. Safe to call more than once.
  async function markPaid(orderId, session, req) {
    const o = db.prepare('SELECT * FROM store_orders WHERE id = ?').get(Number(orderId));
    if (!o || !session || !session.paid || session.id !== o.payment_session) return null;
    if (session.amountCents !== cents(o.total)) { console.error(`[store] order ${o.number}: paid ${session.amountCents} cents, expected ${cents(o.total)}`); return null; }
    const changed = db.prepare(`UPDATE store_orders SET status = 'paid', paid_at = datetime('now'), payment_ref = ? WHERE id = ? AND status IN ('pending', 'expired')`)
      .run(session.paymentRef, o.id).changes;
    const s = getStore(o.store_id);
    if (changed) {
      const first = db.prepare(`SELECT COUNT(*) AS n FROM store_orders WHERE store_id = ? AND status = 'paid'`).get(s.id).n === 1;
      if (first) notify([...ownerIds(), s.created_by], `First order in the ${s.title} webstore!`, `/stores/${s.id}`);
    }
    const fresh = db.prepare('SELECT * FROM store_orders WHERE id = ?').get(o.id);
    if (fresh.status === 'paid' && !fresh.emailed_at && ctx.emailConfigured && ctx.emailConfigured()) {
      db.prepare("UPDATE store_orders SET emailed_at = datetime('now') WHERE id = ? AND emailed_at IS NULL").run(o.id);
      const lines = db.prepare('SELECT * FROM store_order_lines WHERE order_id = ?').all(o.id);
      const list = lines.map(l => `• ${l.qty} × ${l.item_name}${l.size ? ` (${l.size})` : ''}${l.name_text || l.number_text ? ` – ${[l.name_text, l.number_text && '#' + l.number_text].filter(Boolean).join(' ')}` : ''}: ${money(l.unit_price * l.qty)}`).join('\n');
      const how = fresh.delivery === 'ship' ? `We'll ship it to ${fresh.ship_street}, ${fresh.ship_city}, ${fresh.ship_state} ${fresh.ship_zip}.` : (s.pickup_note || 'Orders are delivered to the team for pickup.');
      ctx.sendBrandedEmail({ to: fresh.email, subject: `Your ${s.title} order ${fresh.number}`, heading: 'Thanks for your order!',
        message: `Hi ${fresh.buyer_name},\n\nWe got your order ${fresh.number}${fresh.test_mode ? ' (TEST, no real charge)' : ''}:\n\n${list}\n\nTotal paid: ${money(fresh.total)}\n\n` +
          `Everything is printed together after the store closes${s.closes_on ? ` on ${ctx.fmtDay(s.closes_on)}` : ''}. ${how}`,
        button: 'View the store', link: storeUrl(req, s), amountLabel: 'Paid', amount: money(fresh.total) })
        .catch(e => console.error('[store email]', ctx.friendlyEmailError ? ctx.friendlyEmailError(e) : e.message));
    }
    return fresh;
  }

  app.get('/shop/:slug/thanks', async (req, res) => {
    const s = publicStore(req, res); if (!s) return res.status(404).render('store_public_home', { title: shopInfo().name, notFound: true });
    const o = db.prepare('SELECT * FROM store_orders WHERE id = ? AND store_id = ?').get(Number(req.query.order), s.id);
    // The order is only shown to the browser that came back from paying for it (it carries the payment session id).
    if (!o || !req.query.session_id || req.query.session_id !== o.payment_session) return res.redirect(`/shop/${s.slug}`);
    let order = o, problem = null;
    if (o.status !== 'paid' && Pay.ready()) {
      try { order = (await markPaid(o.id, await Pay.getCheckout(o.payment_session), req)) || o; }
      catch (e) { problem = e instanceof Pay.PaymentError ? e.message : 'We couldn\'t confirm the payment just now.'; }
    }
    const lines = db.prepare('SELECT * FROM store_order_lines WHERE order_id = ?').all(o.id);
    res.set('Cache-Control', 'no-store');
    res.render('store_public_thanks', { title: `${s.title}: thank you`, store: s, order, lines, problem, base: `/shop/${s.slug}` });
  });

  // A payment session was paid (Stripe or North webhook): webstore order, website order, quote deposit or invoice.
  ctx.dispatchPaid = async (obj, req) => {
    const o = db.prepare('SELECT id FROM store_orders WHERE payment_session = ?').get(String(obj.id || ''));
    if (o) return markPaid(o.id, { id: obj.id, paid: obj.payment_status === 'paid', amountCents: obj.amount_total, paymentRef: obj.payment_intent || null }, req);
    for (const h of ctx.checkoutHandlers || []) if (await h(obj, req)) break;   // lib/quotepay.js, lib/designer.js
  };

  // Stripe tells the app about finished payments here (set STRIPE_WEBHOOK_SECRET). Registered early in
  // server.js (lateHandlers.stripeWebhook) so it gets the untouched body that the signature covers.
  ctx.lateHandlers.stripeWebhook = (req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', c => { raw += c; if (raw.length > 512 * 1024) req.destroy(); });
    req.on('end', async () => {
      let evt;
      try { evt = Pay.verifyWebhook(raw, req.get('stripe-signature')); }
      catch (e) { return res.status(400).send('bad signature'); }
      try {
        if (evt.type === 'checkout.session.completed' || evt.type === 'checkout.session.async_payment_succeeded') await ctx.dispatchPaid(evt.data && evt.data.object || {}, req);
        res.json({ received: true });
      } catch (e) { console.error('[stripe webhook]', e); res.status(500).send('error'); }
    });
  };

  // ---------- housekeeping: close stores on their date, drop abandoned checkouts ----------
  function tick() {
    try {
      const today = localDate();
      for (const s of db.prepare("SELECT * FROM stores WHERE status = 'open' AND closes_on IS NOT NULL AND closes_on < ?").all(today)) {
        db.prepare("UPDATE stores SET status = 'closed', updated_at = datetime('now') WHERE id = ? AND status = 'open'").run(s.id);
        const sales = salesOf(s.id);
        notify([...ownerIds(), s.created_by], `The ${s.title} webstore closed: ${sales.orders} orders, ${money(sales.total)}. Make the job from the store page.`, `/stores/${s.id}`);
        if (s.contact_email && ctx.emailConfigured && ctx.emailConfigured()) {
          ctx.sendPlainEmail(s.contact_email, `${s.title} store is closed`, `Hi,\n\nThe ${s.title} store closed with ${sales.orders} orders (${piecesOf(s.id)} pieces). ` +
            `${sales.fundraising ? `Your fundraising total is ${money(sales.fundraising)}. ` : ''}We'll start production and let you know when it's ready.\n\nThanks!\n${shopInfo().name}`)
            .catch(e => console.error('[store close email]', e.message));
        }
      }
      db.prepare("UPDATE store_orders SET status = 'expired' WHERE status = 'pending' AND created_at < datetime('now', '-1 day')").run();
    } catch (e) { console.error('[stores tick]', e.message); }
  }
  setTimeout(tick, 30 * 1000).unref();
  setInterval(tick, 30 * 60 * 1000).unref();
  ctx.storesTick = tick;
};
