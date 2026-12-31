// Promo products on the website (16.8): a short list the shop adds by hand on Website → Promo products (name,
// description, price each, minimum, photo, whether artwork is needed). Customers pick a quantity, upload their logo
// and add it to the same cart as apparel and stickers. On the order's quote each one is a promo product line, so the
// job goes to the Promo department (and to the promo person). source / source_id are there for a supplier catalog
// (e.g. SAGE) later; everything is 'manual' for now.
module.exports = function (app, ctx) {
  const { db, requireLogin, requirePerm, flash, logEvent, clientIp, multer, UPLOAD_DIR, fs, path, crypto } = ctx;
  const r2 = n => Math.round(n * 100 + (n >= 0 ? 1e-6 : -1e-6)) / 100;
  const siteLocals = (req, res, next) => ctx.siteLocals(req, res, next);
  const slugify = s => String(s || '').toLowerCase().replace(/″|"/g, 'in').replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 70) || 'item';
  const all = () => db.prepare('SELECT * FROM site_promo ORDER BY position, id').all();
  const live = () => db.prepare('SELECT * FROM site_promo WHERE active = 1 ORDER BY position, id').all();
  const byId = id => db.prepare('SELECT * FROM site_promo WHERE id = ?').get(Number(id));
  ctx.promoItems = all;

  // The price of one promo line, or { error }. Shaped like the other website lines.
  function price(line) {
    const p = byId(line.promoId);
    if (!p || !p.active) return { error: 'That item isn\'t available anymore.' };
    if (!(p.price > 0)) return { error: `${p.name} needs a quote.` };
    const qty = Math.floor(Number(line.qty));
    if (String(qty) !== String(Number(line.qty)) || qty > 100000) return { error: 'Enter a whole number.' };
    if (!(qty >= (p.min_qty || 1))) return { error: `The minimum for ${p.name} is ${p.min_qty}.` };
    const total = r2(qty * p.price);
    return { kind: 'promo', p, qty, total, each: p.price, title: p.name, designs: [], placements: [], item: null };
  }
  ctx.promoPrice = price;

  // ---------- website ----------
  app.get('/site/promo', siteLocals, (req, res) => res.render('site_promo', { title: 'Promo products', items: live() }));
  app.get('/site/promo/:slug', siteLocals, (req, res, next) => {
    const p = db.prepare('SELECT * FROM site_promo WHERE slug = ? AND active = 1').get(String(req.params.slug));
    if (!p) return next();
    res.render('site_promo_item', { title: p.name, p, others: live().filter(x => x.id !== p.id) });
  });
  app.get('/site/promo-img/:file', (req, res) => {
    const f = path.basename(String(req.params.file));
    if (!/^promo-[a-f0-9]{16}\.(png|jpe?g|webp)$/.test(f) || !db.prepare('SELECT 1 FROM site_promo WHERE image = ?').get(f)) return res.status(404).end();
    res.set('Cache-Control', 'public, max-age=604800').sendFile(path.join(UPLOAD_DIR, f));
  });
  app.post('/site/promo/add', require('express').json({ limit: '8kb' }), (req, res) => {
    const b = req.body || {}, r = price(b);
    if (r.error) return res.json({ error: r.error });
    const art = String(b.art || '');
    const hasArt = art && db.prepare("SELECT 1 FROM site_art WHERE token = ? AND kind = 'art'").get(art);
    if (r.p.needs_art && !hasArt) return res.json({ error: 'Upload your artwork first.' });
    res.json(ctx.siteCartAdd(req, res, { kind: 'promo', promoId: r.p.id, qty: r.qty, art: hasArt ? art : null, artName: hasArt ? String(b.artName || '').slice(0, 150) : null,
      notes: String(b.notes || '').trim().slice(0, 500) }));
  });

  // ---------- staff: Website → Promo products ----------
  const upload = multer({
    storage: multer.diskStorage({ destination: UPLOAD_DIR, filename: (req, f, cb) => cb(null, `promo-${crypto.randomBytes(8).toString('hex')}${path.extname(f.originalname).toLowerCase().replace('.jpeg', '.jpg')}`) }),
    limits: { fileSize: 8 * 1024 * 1024, files: 1 },
    fileFilter: (req, f, cb) => cb(null, /\.(png|jpe?g|webp)$/i.test(f.originalname) && /^image\/(png|jpeg|webp)$/.test(f.mimetype))
  }).single('image');
  const SIG = { png: '89504e47', jpg: 'ffd8ff', webp: '52494646' };
  function fromForm(b) {
    const name = String(b.name || '').trim().slice(0, 120);
    const priceN = Number(String(b.price || '').replace(/[$,\s]/g, ''));
    if (!name || !(priceN >= 0)) return null;
    const min = Math.floor(Number(b.min_qty)), box = Math.floor(Number(b.box_qty));
    return { name, description: String(b.description || '').trim().slice(0, 1500) || null, price: r2(priceN), min_qty: min >= 1 && min <= 100000 ? min : 1,
      box_qty: box >= 1 && box <= 10000 ? box : null, needs_art: b.needs_art ? 1 : 0, art_note: String(b.art_note || '').trim().slice(0, 300) || null,
      active: b.active ? 1 : 0, position: Number.isFinite(Number(b.position)) ? Math.round(Number(b.position)) : 0, source_id: String(b.source_id || '').trim().slice(0, 60) || null };
  }
  function saveImage(req, id) {
    if (!req.file) return null;
    const ext = path.extname(req.file.filename).slice(1);
    const head = fs.readFileSync(req.file.path).subarray(0, 4).toString('hex');
    if (!head.startsWith(SIG[ext] || 'zz')) { fs.rm(req.file.path, { force: true }, () => {}); return 'That photo doesn\'t look like a real PNG, JPG or WebP file.'; }
    const old = byId(id);
    db.prepare('UPDATE site_promo SET image = ? WHERE id = ?').run(req.file.filename, id);
    if (old && old.image && old.image !== req.file.filename) fs.rm(path.join(UPLOAD_DIR, path.basename(old.image)), { force: true }, () => {});
    return null;
  }
  const uniqueSlug = (name, id) => { let s = slugify(name), n = 2; while (db.prepare('SELECT 1 FROM site_promo WHERE slug = ? AND id != ?').get(s, id || 0)) s = `${slugify(name)}-${n++}`; return s; };
  app.post('/website/promo', requireLogin, requirePerm('manage_website'), (req, res) => upload(req, res, err => {
    const x = !err && fromForm(req.body);
    if (!x) { if (req.file) fs.rm(req.file.path, { force: true }, () => {}); flash(req, 'err', err ? 'That photo didn\'t upload (PNG, JPG or WebP, up to 8 MB).' : 'Enter a name and a price.'); return res.redirect('/website#promo'); }
    const id = Number(db.prepare(`INSERT INTO site_promo (slug, name, description, price, min_qty, box_qty, needs_art, art_note, active, position, source, source_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual', ?)`).run(uniqueSlug(x.name), x.name, x.description, x.price, x.min_qty, x.box_qty, x.needs_art, x.art_note, x.active, x.position, x.source_id).lastInsertRowid);
    const bad = saveImage(req, id);
    logEvent(null, req.user.name, 'Promo product added', `${x.name}: ${ctx.money(x.price)} each`, clientIp(req));
    flash(req, bad ? 'err' : 'ok', bad || `Added ${x.name}.`);
    res.redirect(`/website#promo-${id}`);
  }));
  app.post('/website/promo/:id(\\d+)', requireLogin, requirePerm('manage_website'), (req, res) => upload(req, res, err => {
    const p = byId(req.params.id);
    if (!p) return res.redirect('/website#promo');
    if (req.body.delete) {
      db.prepare('DELETE FROM site_promo WHERE id = ?').run(p.id);
      if (p.image) fs.rm(path.join(UPLOAD_DIR, path.basename(p.image)), { force: true }, () => {});
      logEvent(null, req.user.name, 'Promo product removed', p.name, clientIp(req));
      flash(req, 'ok', `Removed ${p.name}. Carts that had it will ask the customer to remove it.`);
      return res.redirect('/website#promo');
    }
    const x = !err && fromForm(req.body);
    if (!x) { if (req.file) fs.rm(req.file.path, { force: true }, () => {}); flash(req, 'err', err ? 'That photo didn\'t upload (PNG, JPG or WebP, up to 8 MB).' : 'Enter a name and a price.'); return res.redirect(`/website#promo-${p.id}`); }
    db.prepare('UPDATE site_promo SET slug = ?, name = ?, description = ?, price = ?, min_qty = ?, box_qty = ?, needs_art = ?, art_note = ?, active = ?, position = ?, source_id = ? WHERE id = ?')
      .run(x.name === p.name ? p.slug : uniqueSlug(x.name, p.id), x.name, x.description, x.price, x.min_qty, x.box_qty, x.needs_art, x.art_note, x.active, x.position, x.source_id, p.id);
    const bad = saveImage(req, p.id);
    if (req.body.remove_image && p.image && !req.file) { db.prepare('UPDATE site_promo SET image = NULL WHERE id = ?').run(p.id); fs.rm(path.join(UPLOAD_DIR, path.basename(p.image)), { force: true }, () => {}); }
    flash(req, bad ? 'err' : 'ok', bad || `Saved ${x.name}.`);
    res.redirect(`/website#promo-${p.id}`);
  }));
};
