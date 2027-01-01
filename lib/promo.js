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

  // Volume pricing (16.10): the base price from the minimum, then a lower price each from each break.
  const parse = (s, d) => { try { return JSON.parse(s) || d; } catch { return d; } };
  function tiers(p) {
    const extra = parse(p.price_breaks, []).filter(b => Array.isArray(b) && b[0] > (p.min_qty || 1) && b[1] > 0);
    return [[p.min_qty || 1, p.price], ...extra].sort((a, b) => a[0] - b[0]);
  }
  ctx.promoTiers = tiers;
  const eachAt = (p, qty) => tiers(p).filter(t => qty >= t[0]).pop()[1];
  const DEFAULT_AREA = { x: 0.3, y: 0.3, w: 0.4, h: 0.4 };
  const areaOf = p => { const a = parse(p.area, null); return a && [a.x, a.y, a.w, a.h].every(n => Number.isFinite(n)) ? a : DEFAULT_AREA; };
  ctx.promoArea = areaOf;
  // ---------- panels and banners (16.16) ----------
  const cfgOf = p => parse(p.config, {}) || {};
  const GROMMETS = [['all', 'Grommets every 2 ft, all sides'], ['top', 'Grommets every 2 ft, top only'], ['topbottom', 'Grommets every 2 ft, top and bottom'],
    ['leftright', 'Grommets every 2 ft, left and right'], ['corners', 'Grommets in the four corners only'], ['none', 'No grommets']];
  const POCKETS = [['none', 'No pole pockets'], ['topbottom', '3″ pole pockets, top and bottom'], ['top', '3″ pole pocket, top only']];
  ctx.bannerOptions = { GROMMETS, POCKETS };
  const ftIn = inch => { const f = Math.floor(inch / 12 + 1e-9), i = Math.round((inch - f * 12) * 100) / 100; return f && i ? `${f}′ ${i}″` : f ? `${f} ft` : `${i}″`; };
  // Grommets on an edge that has a pole pocket go on the banner side of the pocket's stitch line.
  const grommetsAbovePocket = (gr, pk) => gr !== 'none' && pk !== 'none';
  // Each (one banner): square feet × the material's rate.
  function bannerEach(p, line) {
    const c = cfgOf(p), shortMax = (Number(c.maxFt) || 50) * 12, longMax = Math.max(shortMax, (Number(c.maxLongFt) || 150) * 12);
    const w = Math.round(Number(line.wIn) * 100) / 100, h = Math.round(Number(line.hIn) * 100) / 100;
    if (!(w >= 12 && h >= 12)) return { error: 'Each side of the banner needs to be at least 1 ft (12″).' };
    // Up to 50 ft on the short side and 150 ft on the long side (the most the material comes in).
    if (Math.min(w, h) > shortMax || Math.max(w, h) > longMax) return { error: `Banners can be up to ${shortMax / 12} ft × ${longMax / 12} ft (${shortMax / 12} ft on the short side). For bigger, ask for a free quote.` };
    const up = line.material === 'upgrade' && c.upgrade && c.upgrade.perSqFt > 0;
    const rate = up ? Number(c.upgrade.perSqFt) : p.price, sqft = Math.round(w * h / 144 * 100) / 100;
    const g = GROMMETS.find(x => x[0] === line.grommets) || GROMMETS[0], pk = POCKETS.find(x => x[0] === line.pocket) || POCKETS[0];
    const mat = up ? c.upgrade.name : '13 oz vinyl';
    return { each: r2(w * h / 144 * rate), sqft, rate, w, h, material: up ? 'upgrade' : 'standard', grommets: g[0], pocket: pk[0],
      title: `${p.name}, ${ftIn(w)} wide × ${ftIn(h)} tall, ${mat}, ${g[1].replace(/^Grommets/, 'grommets')}, ${pk[1].replace(/^No/, 'no')}${grommetsAbovePocket(g[0], pk[0]) ? ' (grommets on the banner side of the pole pocket line)' : ''}` };
  }
  // Engraved items can also offer full-color DTF at the same price (16.18). Laser engraving is the default.
  const dtfOffered = p => p.kind === 'standard' && p.preview === 'engrave' && Boolean(cfgOf(p).dtf);
  const decorationOf = (p, line) => (dtfOffered(p) ? (line.decoration === 'dtf' ? 'dtf' : 'engrave') : null);
  ctx.promoLabel = p => (p.kind === 'banner' ? `${money(p.price)} per sq ft` : `${money(p.price)} ${p.unit ? 'per ' + p.unit : 'each'}`);
  const money = n => ctx.money(n);

  // The price of one promo line, or { error }. Shaped like the other website lines.
  function price(line) {
    const p = byId(line.promoId);
    if (!p || !p.active) return { error: 'That item isn\'t available anymore.' };
    if (p.kind === 'banner') {
      const qty = Math.floor(Number(line.qty));
      if (String(qty) !== String(Number(line.qty)) || qty < 1 || qty > 1000) return { error: 'Enter how many banners (a whole number).' };
      const b = bannerEach(p, line);
      if (b.error) return b;
      return { kind: 'promo', p, qty, total: r2(qty * b.each), each: b.each, title: b.title, banner: b, designs: [], placements: [], item: null };
    }
    if (!(p.price > 0)) return { error: `${p.name} needs a quote.` };
    const qty = Math.floor(Number(line.qty));
    if (String(qty) !== String(Number(line.qty)) || qty > 100000) return { error: 'Enter a whole number.' };
    if (!(qty >= (p.min_qty || 1))) return { error: `The minimum for ${p.name} is ${p.min_qty}.` };
    const each = eachAt(p, qty), total = r2(qty * each);
    const dec = decorationOf(p, line);
    const base = p.unit ? `${p.name} (${p.unit})` : p.name;
    return { kind: 'promo', p, qty, total, each, decoration: dec, title: dec ? `${base}, ${dec === 'dtf' ? 'full-color DTF' : 'laser engraved'}` : base, designs: [], placements: [], item: null };
  }
  // Ordering up to the next break costs less in total? Then say so.
  function cheaperWithMore(p, qty, total) {
    for (const [q, e] of tiers(p)) if (q > qty && r2(q * e) < total - 0.005) return { add: q - qty, qty: q, total: r2(q * e), save: r2(total - q * e) };
    return null;
  }
  app.post('/site/promo/price', require('express').json({ limit: '4kb' }), (req, res) => {
    const r = price(req.body || {});
    if (r.error) return res.json({ error: r.error });
    res.json({ total: r.total, each: r.each, sqft: r.banner ? r.banner.sqft : undefined, more: r.banner ? null : cheaperWithMore(r.p, r.qty, r.total) });
  });
  ctx.promoPrice = price;

  // Starting photos (16.16.4): Rex's pictures for the car magnets (a magnet on a white car door) and the vinyl banner
  // (a rolled corner with grommets). Each is added once, only if the item has no photo of its own (the drawing from
  // 16.16.3 counts as none).
  (function defaultPhotos() {
    if (ctx.getSetting('promoDefaultPhotos2', null)) return;
    const OLD_DRAWING = 'promo-ca7a91e7c0ffee01.jpg';
    try {
      for (const [slug, file, name] of [['car-magnets-12x24', 'car-magnets.jpg', 'promo-ca7a91e7c0ffee02.jpg'], ['vinyl-banner', 'vinyl-banner.jpg', 'promo-ba22e7c0ffee0003.jpg']]) {
        const p = db.prepare('SELECT * FROM site_promo WHERE slug = ?').get(slug);
        if (!p || (p.image && p.image !== OLD_DRAWING)) continue;
        fs.copyFileSync(path.join(__dirname, '..', 'public', 'promo-defaults', file), path.join(UPLOAD_DIR, name));
        db.prepare('UPDATE site_promo SET image = ? WHERE id = ?').run(name, p.id);
      }
      fs.rm(path.join(UPLOAD_DIR, OLD_DRAWING), { force: true }, () => {});
      ctx.setSetting('promoDefaultPhotos2', { at: new Date().toISOString() });
    } catch (e) { console.error('Promo starting photos:', e.message); }
  })();

  // Rex (Dec 31, 2026): the engraved magnetic phone charger can also be done in full-color DTF, same price.
  if (!ctx.getSetting('promoChargerDtf', null)) {
    const c = db.prepare("SELECT * FROM site_promo WHERE slug LIKE 'engraved-magnetic%'").get();
    if (c) db.prepare('UPDATE site_promo SET config = ? WHERE id = ?').run(JSON.stringify({ ...cfgOf(c), dtf: true }), c.id);
    ctx.setSetting('promoChargerDtf', { at: new Date().toISOString() });
  }

  // ---------- website ----------
  app.get('/site/promo', siteLocals, (req, res) => res.render('site_promo', { title: 'Promo products', items: live().map(p => ({ ...p, low: Math.min(...tiers(p).map(t => t[1])), label: ctx.promoLabel(p) })) }));
  app.get('/site/promo/:slug', siteLocals, (req, res, next) => {
    const p = db.prepare('SELECT * FROM site_promo WHERE slug = ? AND active = 1').get(String(req.params.slug));
    if (!p) return next();
    res.render('site_promo_item', { title: p.name, p, tiers: p.kind === 'banner' ? [[1, p.price]] : tiers(p), area: p.kind === 'standard' ? areaOf(p) : { x: 0, y: 0, w: 1, h: 1 },
      cfg: cfgOf(p), dtf: dtfOffered(p), GROMMETS, POCKETS, label: ctx.promoLabel(p), others: live().filter(x => x.id !== p.id).map(o => ({ ...o, label: ctx.promoLabel(o) })) });
  });
  app.get('/site/promo-img/:file', (req, res) => {
    const f = path.basename(String(req.params.file));
    if (!/^promo-[a-f0-9]{16}\.(png|jpe?g|webp)$/.test(f) || !db.prepare('SELECT 1 FROM site_promo WHERE image = ? OR mockup_image = ?').get(f, f)) return res.status(404).end();
    res.set('Cache-Control', 'public, max-age=604800').sendFile(path.join(UPLOAD_DIR, f));
  });
  app.post('/site/promo/add', require('express').json({ limit: '4mb' }), (req, res) => {
    const b = req.body || {}, r = price(b);
    if (r.error) return res.json({ error: r.error });
    const art = String(b.art || '');
    const hasArt = art && db.prepare("SELECT 1 FROM site_art WHERE token = ? AND kind = 'art'").get(art);
    if (r.p.needs_art && !hasArt) return res.json({ error: 'Upload your artwork first.' });
    const mockup = hasArt && ctx.saveSiteMockup ? ctx.saveSiteMockup(b.mockup, req) : null;
    const bn = r.banner ? { wIn: r.banner.w, hIn: r.banner.h, material: r.banner.material, grommets: r.banner.grommets, pocket: r.banner.pocket } : {};
    res.json(ctx.siteCartAdd(req, res, { kind: 'promo', promoId: r.p.id, qty: r.qty, ...bn, ...(r.decoration ? { decoration: r.decoration } : {}), art: hasArt ? art : null, artName: hasArt ? String(b.artName || '').slice(0, 150) : null,
      mockup, notes: String(b.notes || '').trim().slice(0, 500) }));
  });

  // ---------- staff: Website → Promo products ----------
  const upload = multer({
    storage: multer.diskStorage({ destination: UPLOAD_DIR, filename: (req, f, cb) => cb(null, `promo-${crypto.randomBytes(8).toString('hex')}${path.extname(f.originalname).toLowerCase().replace('.jpeg', '.jpg')}`) }),
    limits: { fileSize: 20 * 1024 * 1024, files: 2 },
    // Take any file, then check what it really is (saveImage), so a refused photo always says why.
    fileFilter: (req, f, cb) => { (req.photoNames = req.photoNames || {})[f.fieldname] = f.originalname; cb(null, /\.(png|jpe?g|webp)$/i.test(f.originalname)); }
  }).fields([{ name: 'image', maxCount: 1 }, { name: 'mockup_image', maxCount: 1 }]);
  // Two photos (16.17): "image" shows the item on the promo page, its card and the cart; "mockup_image" is a blank
  // photo customers put their logo on (when empty, the display photo is used for that too).
  const fileOf = (req, field) => (req.files && req.files[field] && req.files[field][0]) || null;
  const dropFiles = req => ['image', 'mockup_image'].forEach(k => { const f = fileOf(req, k); if (f) fs.rm(f.path, { force: true }, () => {}); });
  const photoProblem = (req, field = 'image') => {
    const n = String((req.photoNames || {})[field] || '');
    if (!n || fileOf(req, field)) return null;
    if (/\.(heic|heif)$/i.test(n)) return `${n} is an iPhone photo (HEIC), which websites can't show. Open it and save or share it as a JPG, then upload that.`;
    return `${n} isn't a PNG, JPG or WebP picture, so it wasn't saved. Save it as one of those and upload it again.`;
  };
  // After an upload error (e.g. too big), read the rest of the request before answering: answering early drops the
  // connection, and Safari then shows "can't open the page" instead of the message.
  const afterUpload = (req, err, then) => { if (!err || req.readableEnded) return then(); req.on('end', then); req.on('error', then); req.resume(); };
  const uploadError = err => (err && err.code === 'LIMIT_FILE_SIZE' ? 'That photo is over 20 MB. Save a smaller copy (about 2,000 pixels across is plenty) and upload that.' : 'That photo didn\'t upload. Try again, or save it as a JPG first.');
  const SIG = { png: '89504e47', jpg: 'ffd8ff', webp: '52494646' };
  function fromForm(b) {
    const name = String(b.name || '').trim().slice(0, 120);
    const priceN = Number(String(b.price || '').replace(/[$,\s]/g, ''));
    if (!name || !(priceN >= 0)) return null;
    const min = Math.floor(Number(b.min_qty)), box = Math.floor(Number(b.box_qty));
    // "25 = 35, 100 = 32.50" (one per line or comma): from 25 pieces $35 each, from 100 $32.50 each.
    const breaks = String(b.price_breaks || '').split(/[\n,;]+/).map(x => x.match(/^\s*(\d+)\s*\+?\s*(?:=|:|pcs?|pieces?)?\s*\$?\s*(\d+(?:\.\d+)?)\s*$/i)).filter(Boolean)
      .map(m => [Math.floor(Number(m[1])), r2(Number(m[2]))]).filter(([q, e]) => q >= 2 && q <= 100000 && e > 0).sort((a, c) => a[0] - c[0]).slice(0, 8);
    const num = v => { const n = Number(v); return Number.isFinite(n) ? Math.min(1, Math.max(0, n / 100)) : null; };
    const ar = ['area_x', 'area_y', 'area_w', 'area_h'].map(k => num(b[k]));
    const area = ar.every(n => n !== null) && ar[2] >= 0.02 && ar[3] >= 0.02 ? JSON.stringify({ x: ar[0], y: ar[1], w: Math.min(ar[2], 1 - ar[0]), h: Math.min(ar[3], 1 - ar[1]) }) : null;
    const unit = String(b.unit || '').trim().slice(0, 40) || null;
    const cfg = {};
    if (b.kind === 'banner') { const u = Number(String(b.upgrade_rate || '').replace(/[$,\s]/g, '')); cfg.upgrade = { name: String(b.upgrade_name || '').trim().slice(0, 60) || '18 oz heavy-duty vinyl', perSqFt: u > 0 ? r2(u) : 0 }; const mx = Number(b.max_ft); cfg.maxFt = mx >= 1 && mx <= 500 ? mx : 50; const ml = Number(b.max_long_ft); cfg.maxLongFt = ml >= cfg.maxFt && ml <= 1000 ? ml : Math.max(cfg.maxFt, 150); }
    if ((b.kind || 'standard') === 'standard') cfg.dtf = b.preview === 'engrave' && Boolean(b.dtf);
    if (b.kind === 'panel') { const w = Number(b.panel_w), h = Number(b.panel_h); if (w > 0 && h > 0 && w <= 600 && h <= 600) { cfg.w = w; cfg.h = h; } else { cfg.w = 24; cfg.h = 12; } }
    return { unit, config: Object.keys(cfg).length ? JSON.stringify(cfg) : null, price_breaks: breaks.length ? JSON.stringify(breaks) : null, area, preview: b.preview === 'engrave' ? 'engrave' : 'color',
      name, description: String(b.description || '').trim().slice(0, 1500) || null, price: r2(priceN), min_qty: min >= 1 && min <= 100000 ? min : 1,
      box_qty: box >= 1 && box <= 10000 ? box : null, needs_art: b.needs_art ? 1 : 0, art_note: String(b.art_note || '').trim().slice(0, 300) || null,
      active: b.active ? 1 : 0, position: Number.isFinite(Number(b.position)) ? Math.round(Number(b.position)) : 0, source_id: String(b.source_id || '').trim().slice(0, 60) || null };
  }
  function saveImage(req, id, field = 'image') {
    const file = fileOf(req, field);
    if (!file) return null;
    const ext = path.extname(file.filename).slice(1);
    const head = fs.readFileSync(file.path).subarray(0, 4).toString('hex');
    if (!head.startsWith(SIG[ext] || 'zz')) { fs.rm(file.path, { force: true }, () => {}); return 'That photo doesn\'t look like a real PNG, JPG or WebP file.'; }
    const old = byId(id);
    db.prepare(`UPDATE site_promo SET ${field === 'mockup_image' ? 'mockup_image' : 'image'} = ? WHERE id = ?`).run(file.filename, id);
    if (old && old[field] && old[field] !== file.filename) fs.rm(path.join(UPLOAD_DIR, path.basename(old[field])), { force: true }, () => {});
    return null;
  }
  const savePhotos = (req, id) => {
    const a = saveImage(req, id, 'image') || photoProblem(req, 'image'), b = saveImage(req, id, 'mockup_image') || photoProblem(req, 'mockup_image');
    return a || (b ? `design photo: ${b}` : null);
  };
  const uniqueSlug = (name, id) => { let s = slugify(name), n = 2; while (db.prepare('SELECT 1 FROM site_promo WHERE slug = ? AND id != ?').get(s, id || 0)) s = `${slugify(name)}-${n++}`; return s; };
  app.post('/website/promo', requireLogin, requirePerm('manage_website'), (req, res) => upload(req, res, err => afterUpload(req, err, () => {
    const x = !err && fromForm(req.body);
    if (!x) { dropFiles(req); flash(req, 'err', err ? uploadError(err) : 'Enter a name and a price.'); return res.redirect('/website#promo'); }
    const id = Number(db.prepare(`INSERT INTO site_promo (slug, name, description, price, min_qty, box_qty, needs_art, art_note, active, position, source, source_id, price_breaks, area, preview, unit, config)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual', ?, ?, ?, ?, ?, ?)`).run(uniqueSlug(x.name), x.name, x.description, x.price, x.min_qty, x.box_qty, x.needs_art, x.art_note, x.active, x.position, x.source_id, x.price_breaks, x.area, x.preview, x.unit, x.config).lastInsertRowid);
    const bad = savePhotos(req, id);
    logEvent(null, req.user.name, 'Promo product added', `${x.name}: ${ctx.money(x.price)} each`, clientIp(req));
    flash(req, bad ? 'err' : 'ok', bad ? `Added ${x.name}, but not the photo: ${bad}` : `Added ${x.name}.`);
    res.redirect(`/website#promo-${id}`);
  })));
  app.post('/website/promo/:id(\\d+)', requireLogin, requirePerm('manage_website'), (req, res) => upload(req, res, err => afterUpload(req, err, () => {
    const p = byId(req.params.id);
    if (!p) return res.redirect('/website#promo');
    if (req.body.delete) {
      db.prepare('DELETE FROM site_promo WHERE id = ?').run(p.id);
      for (const f of [p.image, p.mockup_image]) if (f) fs.rm(path.join(UPLOAD_DIR, path.basename(f)), { force: true }, () => {});
      logEvent(null, req.user.name, 'Promo product removed', p.name, clientIp(req));
      flash(req, 'ok', `Removed ${p.name}. Carts that had it will ask the customer to remove it.`);
      return res.redirect('/website#promo');
    }
    const x = !err && fromForm({ ...req.body, kind: p.kind });
    if (!x) { dropFiles(req); flash(req, 'err', err ? uploadError(err) : 'Enter a name and a price.'); return res.redirect(`/website#promo-${p.id}`); }
    db.prepare('UPDATE site_promo SET slug = ?, name = ?, description = ?, price = ?, min_qty = ?, box_qty = ?, needs_art = ?, art_note = ?, active = ?, position = ?, source_id = ?, price_breaks = ?, area = ?, preview = ?, unit = ?, config = COALESCE(?, config) WHERE id = ?')
      .run(x.name === p.name ? p.slug : uniqueSlug(x.name, p.id), x.name, x.description, x.price, x.min_qty, x.box_qty, x.needs_art, x.art_note, x.active, x.position, x.source_id, x.price_breaks, x.area, x.preview, x.unit, x.config, p.id);
    const bad = savePhotos(req, p.id);
    if (req.body.remove_image && p.image && !fileOf(req, 'image')) { db.prepare('UPDATE site_promo SET image = NULL WHERE id = ?').run(p.id); fs.rm(path.join(UPLOAD_DIR, path.basename(p.image)), { force: true }, () => {}); }
    if (req.body.remove_mockup_image && p.mockup_image && !fileOf(req, 'mockup_image')) { db.prepare('UPDATE site_promo SET mockup_image = NULL WHERE id = ?').run(p.id); fs.rm(path.join(UPLOAD_DIR, path.basename(p.mockup_image)), { force: true }, () => {}); }
    flash(req, bad ? 'err' : 'ok', bad ? `Saved ${x.name}, but not the photo: ${bad}` : `Saved ${x.name}.`);
    res.redirect(`/website#promo-${p.id}`);
  })));
};
