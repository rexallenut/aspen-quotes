// The public website (aspenbrandworks.com): home, category and product pages built from the shop's chosen
// styles, a "search all apparel" page over the supplier catalogs, and info pages for signs, promo products and
// team stores. Product colors, sizes and photos come from S&S / SanMar and are cached here; prices come from the
// shop's own retail price list. Staff manage it under Website (/website).
//
// The site answers at /site on the app's own address (for previewing) and at the site's own domain
// (SITE_HOSTS, default aspenbrandworks.com and www), where server.js maps every path to /site/….
module.exports = function (app, ctx) {
  const { db, requireLogin, requirePerm, flash, getSetting, setSetting, logEvent, money, clientIp, Pricing, fs, path, UPLOAD_DIR, crypto, shopInfo } = ctx;
  const STARTER = require('./site-starter');

  const CATS = { tshirts: 'T-shirts', longsleeve: 'Long sleeve', youth: 'Youth', polos: 'Polos', hoodies: 'Hoodies', crewnecks: 'Crewnecks',
    quarterzips: 'Quarter-zips', jackets: 'Jackets', hats: 'Hats & beanies', bags: 'Bags' };
  const GROUPS = [
    { key: 't-shirts', name: 'T-shirts', cats: ['tshirts', 'longsleeve'], blurb: 'Everyday tees, premium blends and performance shirts.' },
    { key: 'sweatshirts', name: 'Sweatshirts', cats: ['hoodies', 'crewnecks', 'quarterzips'], blurb: 'Hoodies, crewnecks and quarter-zips.' },
    { key: 'polos', name: 'Polos', cats: ['polos'], blurb: 'Embroidered polos for staff, golf and events.' },
    { key: 'hats', name: 'Hats', cats: ['hats'], blurb: 'Truckers, dad caps and beanies, embroidered or patched.' },
    { key: 'jackets-bags', name: 'Jackets & bags', cats: ['jackets', 'bags'], blurb: 'Soft shells, fleece, totes and backpacks.' },
    { key: 'youth', name: 'Youth', cats: ['youth'], blurb: 'Kids\' sizes for schools and teams.' }];
  const TEMPLATES = ['tee', 'long-sleeve', 'polo', 'hoodie', 'zip-hoodie', 'crewneck', 'quarter-zip', 'jacket', 'structured-hat', 'unstructured-hat', 'beanie', 'tote', 'backpack', 'cinch-pack'];
  const METHODS = { screen: 'Screen print', embroidery: 'Embroidery' };
  const DEFAULTS = {
    eyebrow: 'Screen printing & embroidery · Utah',
    headline: 'Your logo, on gear people actually wear.',
    sub: 'Pick a shirt, hat or hoodie and send us your logo. We print and stitch it in-house, and you approve a proof before anything is made.',
    announcement: ''
  };
  const settings = () => ({ ...DEFAULTS, ...getSetting('site', {}) });
  const slugify = s => String(s || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
  const json = (s, d) => { try { return JSON.parse(s); } catch { return d; } };

  // ---------- products ----------
  const rowOut = p => {
    const data = json(p.data, null) || { colors: [] };
    return { ...p, methods: json(p.methods, []), colors: data.colors || [], title: data.title || '', source: data.source || null };
  };
  const products = (where = '1=1', ...args) => db.prepare(`SELECT * FROM site_products WHERE ${where} ORDER BY position, id`).all(...args).map(rowOut);

  // Supplier photo addresses go through /img so customers' browsers only talk to this site.
  const IMG_HOSTS = ['cdn.ssactivewear.com', 'www.ssactivewear.com', 'ssactivewear.com', 'cdnm.sanmar.com', 'cdnp.sanmar.com', 'cdn.sanmar.com', 'www.sanmar.com'];
  const okImg = u => { try { const x = new URL(u); return x.protocol === 'https:' && IMG_HOSTS.includes(x.hostname); } catch { return false; } };

  // "From $X each": 48 pieces with the simplest decoration this style offers, from the retail price list (setup spread in).
  const fromMemo = new Map();
  function fromPrice(p) {
    const costs = p.colors.map(c => Number(c.baseCost) || 0).filter(n => n > 0);
    if (!costs.length) return null;
    const blank = Math.min(...costs), method = p.methods.includes('screen') ? 'screen' : 'embroidery';
    let config;
    try { config = ctx.pricingConfig('retail'); } catch { return null; }
    if (!config.methods.some(m => m.id === method)) return null;
    const key = `${p.id}|${blank}|${method}|${crypto.createHash('sha1').update(JSON.stringify(config)).digest('hex')}`;
    if (fromMemo.has(key)) return fromMemo.get(key);
    let out = null;
    try {
      const r = Pricing.priceQuote(config, { items: [{ id: 1, blankCost: blank, sizes: { L: 48 }, designIds: [1] }],
        designs: [{ id: 1, methodId: method, levelIndex: 0, screens: 1 }], charges: [], taxRate: 0 });
      const each = Pricing.r2(r.totals.subtotal / 48);
      if (each > 0) out = { each, qty: 48, method: method === 'screen' ? '1-color print' : 'embroidered logo' };
    } catch {}
    if (fromMemo.size > 500) fromMemo.clear();
    fromMemo.set(key, out);
    return out;
  }

  // ---------- loading colors and photos from the suppliers (one at a time, in the background) ----------
  const queue = [];
  let working = false;
  function enqueue(ids) {
    for (const id of ids) if (!queue.includes(id)) queue.push(id);
    db.prepare(`UPDATE site_products SET load_state = 'waiting' WHERE id IN (${ids.map(() => '?').join(',') || 'NULL'})`).run(...ids);
    if (!working) work();
  }
  async function work() {
    working = true;
    while (queue.length) {
      const id = queue.shift();
      const p = db.prepare('SELECT * FROM site_products WHERE id = ?').get(id);
      if (!p) continue;
      db.prepare("UPDATE site_products SET load_state = 'loading' WHERE id = ?").run(id);
      try {
        if (!ctx.supplierColors) throw new Error('Suppliers aren\'t set up.');
        const r = await ctx.supplierColors(p.style, p.brand, p.supplier);
        if (!r.colors.length) throw new Error(`No colors found for ${p.brand} ${p.style}.`);
        const colors = r.colors.slice(0, 150).map(c => ({ name: c.color, key: slugify(c.color) || String(c.colorKey || ''), hex: c.hex || '',
          swatch: okImg(c.swatch) ? c.swatch : '', front: okImg(c.image) ? c.image : '', back: okImg(c.back) ? c.back : '',
          baseCost: c.baseCost || 0, sizes: c.sizes.map(s => s.size) }));
        db.prepare("UPDATE site_products SET data = ?, load_state = 'ok', load_error = NULL, loaded_at = datetime('now') WHERE id = ?")
          .run(JSON.stringify({ source: r.source, title: r.title || '', colors }), id);
      } catch (e) {
        db.prepare("UPDATE site_products SET load_state = 'error', load_error = ? WHERE id = ?").run(String(e.message || e).slice(0, 300), id);
      }
      await new Promise(r => setTimeout(r, Number(process.env.SITE_LOAD_PAUSE_MS || 400)));
    }
    working = false;
  }
  ctx.siteReloadAll = () => enqueue(db.prepare('SELECT id FROM site_products').all().map(r => r.id));
  // Colors and stock change: refresh every product once a day.
  setInterval(() => {
    const stale = db.prepare("SELECT id FROM site_products WHERE active = 1 AND (loaded_at IS NULL OR loaded_at < datetime('now', '-1 day'))").all().map(r => r.id);
    if (stale.length && !working) enqueue(stale);
  }, 3600000).unref();

  // ---------- public pages ----------
  function siteLocals(req, res, next) {
    const base = req.siteHost ? '' : '/site';
    res.locals.site = settings();
    res.locals.siteBase = base;
    res.locals.shop = shopInfo();
    res.locals.groups = GROUPS;
    res.locals.img = u => (u && okImg(u) ? `${base}/img?u=${encodeURIComponent(u).replace(/['()*!~]/g, ch => '%' + ch.charCodeAt(0).toString(16).toUpperCase())}` : '');
    res.locals.money = money;
    // A color's dot: the supplier's color square, else its hex color, else a close-up of the shirt photo.
    res.locals.swatchStyle = c => {
      if (c.swatch) return `background-image:url('${res.locals.img(c.swatch)}')`;
      if (c.hex && /^#?[0-9a-f]{3,8}$/i.test(c.hex)) return `background:${c.hex.startsWith('#') ? c.hex : '#' + c.hex}`;
      if (c.front) return `background-image:url('${res.locals.img(c.front)}');background-size:420%;background-position:50% 42%`;
      return 'background:#ddd';
    };
    res.locals.cartCount = ctx.siteCartCount ? ctx.siteCartCount(req) : 0;
    res.locals.quoteLink = (style, color) => `/request?${new URLSearchParams(Object.entries({ style: style || '', color: color || '' }).filter(([, v]) => v)).toString()}`;
    res.set('X-Robots-Tag', req.siteHost ? 'all' : 'noindex');
    next();
  }
  const card = p => {
    const c = p.colors.find(x => x.front) || p.colors[0] || {};
    return { ...p, image: c.front || '', swatches: p.colors.slice(0, 5), more: Math.max(0, p.colors.length - 5), from: fromPrice(p) };
  };
  const visible = () => products('active = 1');

  app.get('/site', siteLocals, (req, res) => {
    const all = visible();
    const groupCards = GROUPS.map(g => {
      const inG = all.filter(p => g.cats.includes(p.category));
      const pic = inG.find(p => p.featured && p.colors.some(c => c.front)) || inG.find(p => p.colors.some(c => c.front));
      return { ...g, count: inG.length, image: pic ? card(pic).image : '' };
    }).filter(g => g.count);
    res.render('site_home', { title: null, groupCards, featured: all.filter(p => p.featured).slice(0, 8).map(card), total: all.length });
  });

  app.get('/site/c/:group', siteLocals, (req, res, next) => {
    const g = GROUPS.find(x => x.key === req.params.group);
    if (!g) return next();
    const cat = g.cats.includes(req.query.type) ? req.query.type : null;
    const list = visible().filter(p => (cat ? p.category === cat : g.cats.includes(p.category))).map(card);
    res.render('site_group', { title: g.name, g, cat, CATS, list });
  });

  app.get('/site/p/:slug', siteLocals, (req, res, next) => {
    const p0 = db.prepare('SELECT * FROM site_products WHERE slug = ? AND active = 1').get(String(req.params.slug));
    if (!p0) return next();
    const p = rowOut(p0);
    const g = GROUPS.find(x => x.cats.includes(p.category)) || GROUPS[0];
    const color = p.colors.find(c => c.key === req.query.color) || p.colors.find(c => c.front) || p.colors[0] || null;
    const sizes = [...new Set(p.colors.flatMap(c => c.sizes))];
    const related = visible().filter(x => x.id !== p.id && x.category === p.category).slice(0, 4).map(card);
    const locs = ctx.siteLocations ? ctx.siteLocations(p) : [];
    const shopSet = ctx.siteShopSettings ? ctx.siteShopSettings() : { minQty: 12 };
    const designer = { base: res.locals.siteBase, productId: p.id, locs, minQty: shopSet.minQty, methods: METHODS,
      colors: p.colors.map(c => ({ key: c.key, name: c.name, front: res.locals.img(c.front), back: res.locals.img(c.back), sizes: c.sizes })) };
    res.render('site_product', { title: `${p.brand} ${p.style} ${p.name}`, p, g, color, sizes, from: fromPrice(p), METHODS, related, designer,
      canDesign: locs.length > 0 && p.colors.some(c => c.front) });
  });

  // Search every style the suppliers carry (quote only). Limited per visitor so it can't be used to hammer the suppliers.
  const hits = new Map();
  const allow = ip => { const now = Date.now(), b = (hits.get(ip) || []).filter(t => now - t < 60000);
    if (hits.size > 5000) hits.clear(); if (b.length >= 20) { hits.set(ip, b); return false; } b.push(now); hits.set(ip, b); return true; };
  app.get('/site/search', siteLocals, async (req, res) => {
    const q = String(req.query.q || '').trim().slice(0, 60);
    const ours = q ? visible().filter(p => `${p.brand} ${p.style} ${p.name} ${CATS[p.category]}`.toLowerCase().includes(q.toLowerCase())).slice(0, 8).map(card) : [];
    let found = { styles: [], results: [], message: null };
    if (q && ctx.supplierSearch) {
      if (!allow(clientIp(req))) found.message = 'Too many searches. Wait a minute and try again.';
      else {
        try { const r = await ctx.supplierSearch(q, { ssStyleId: req.query.sid || undefined }); found = { styles: r.styles || [], results: r.results || [], message: r.message || null }; }
        catch (e) { found.message = 'The catalog search isn\'t answering right now. Try again, or request a quote and we\'ll find it.'; }
      }
    }
    const results = [];
    const seen = new Set();
    for (const c of found.results) { const k = `${c.style}|${c.color}`; if (seen.has(k)) continue; seen.add(k); results.push(c); if (results.length >= 24) break; }
    res.render('site_search', { title: q ? `Search: ${q}` : 'Search all apparel', q, ours, styles: found.styles.slice(0, 12), results, message: found.message });
  });

  const INFO = {
    signs: { title: 'Signs & banners', lead: 'Banners, yard signs, A-frames, decals and more, printed at set sizes.', body: 'Online ordering with file upload is coming soon. In the meantime, send us your sizes and artwork and we\'ll quote it, and check that your file is sharp enough to print.' },
    promo: { title: 'Promo products', lead: 'Pens, tumblers, koozies, notebooks and thousands more.', body: 'Tell us what you have in mind and how many you need. We\'ll find options at your budget and send a quote with a mockup.' },
    'team-stores': { title: 'Team & company stores', lead: 'Your own online store. Players and staff order their own sizes and pay online.', body: 'We set up the store with your designs, share one link, and print everything in one run when it closes. No money up front.' }
  };
  app.get('/site/:page(signs|promo|team-stores)', siteLocals, (req, res) => res.render('site_info', { title: INFO[req.params.page].title, info: INFO[req.params.page] }));

  // Supplier photos, cached on disk.
  const IMG_DIR = path.join(UPLOAD_DIR, 'site-img');
  app.get('/site/img', async (req, res) => {
    const u = String(req.query.u || '');
    if (!okImg(u) || u.length > 500) return res.status(404).end();
    const name = crypto.createHash('sha1').update(u).digest('hex');
    const file = path.join(IMG_DIR, name), meta = file + '.type';
    const send = () => { res.set('Cache-Control', 'public, max-age=604800').type(fs.readFileSync(meta, 'utf8')); fs.createReadStream(file).pipe(res); };
    if (fs.existsSync(file) && fs.existsSync(meta)) return send();
    try {
      // Follow a forward only to another supplier photo address (S&S sends www. to its cdn), at most 3 times.
      let r, at = u;
      for (let hop = 0; ; hop++) {
        r = await fetch(at, { redirect: 'manual', signal: AbortSignal.timeout(15000) });
        if (r.status < 300 || r.status >= 400) break;
        const next = new URL(r.headers.get('location') || '', at).href;
        if (hop >= 3 || !okImg(next)) return res.status(404).end();
        at = next;
      }
      const type = String(r.headers.get('content-type') || '').split(';')[0].trim();
      if (!r.ok || !/^image\/(jpeg|png|webp|gif)$/.test(type)) return res.status(404).end();
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length > 5 * 1024 * 1024) return res.status(404).end();
      fs.mkdirSync(IMG_DIR, { recursive: true });
      fs.writeFileSync(file, buf); fs.writeFileSync(meta, type);
      send();
    } catch { res.status(404).end(); }
  });

  ctx.siteLocals = siteLocals;
  ctx.siteFromPrice = fromPrice;
  require('./designer')(app, ctx);   // designer, cart and checkout (16.1)
  app.use('/site', siteLocals, (req, res) => res.status(404).render('site_info', { title: 'Page not found', info: { title: 'We couldn\'t find that page', lead: 'It may have moved.', body: 'Try the menu above, search all apparel, or request a quote and tell us what you\'re looking for.' } }));

  // ---------- staff: Website ----------
  const back = (res, hash = '') => res.redirect('/website' + hash);
  app.get('/website', requireLogin, requirePerm('manage_website'), (req, res) => {
    const list = products().map(p => ({ ...p, from: fromPrice(p) }));
    const busy = list.some(p => ['waiting', 'loading'].includes(p.load_state));
    res.render('website', { title: 'Website', list, s: settings(), CATS, TEMPLATES, METHODS, busy,
      shopSet: ctx.siteShopSettings ? ctx.siteShopSettings() : {}, orders: ctx.siteOrders ? ctx.siteOrders() : [], payReady: require('./payments').ready(), suppliers: ctx.suppliersReady ? ctx.suppliersReady() : {},
      siteUrl: (process.env.SITE_HOSTS || 'aspenbrandworks.com').split(',')[0].trim() });
  });
  app.post('/website/settings', requireLogin, requirePerm('manage_website'), (req, res) => {
    const s = {};
    for (const k of Object.keys(DEFAULTS)) s[k] = String(req.body[k] || '').trim().slice(0, k === 'sub' ? 400 : 160);
    for (const k of ['eyebrow', 'headline', 'sub']) if (!s[k]) s[k] = DEFAULTS[k];
    setSetting('site', s);
    logEvent(null, req.user.name, 'Changed website text', '', clientIp(req));
    flash(req, 'ok', 'Website text saved.');
    back(res);
  });
  function addProduct(x) {
    const exists = db.prepare('SELECT id FROM site_products WHERE lower(style) = lower(?) AND lower(brand) = lower(?)').get(x.style, x.brand);
    if (exists) return null;
    let slug = slugify(`${x.brand} ${x.style} ${x.name}`), n = 1;
    while (db.prepare('SELECT 1 FROM site_products WHERE slug = ?').get(slug)) slug = slugify(`${x.brand} ${x.style} ${x.name}`) + '-' + (++n);
    const pos = (db.prepare('SELECT MAX(position) m FROM site_products').get().m || 0) + 10;
    return Number(db.prepare(`INSERT INTO site_products (slug, style, brand, name, category, template, methods, supplier, description, featured, position)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(slug, x.style, x.brand, x.name, x.category, x.template, JSON.stringify(x.methods), x.supplier,
      x.description || null, x.featured ? 1 : 0, pos).lastInsertRowid);
  }
  function fromForm(b) {
    const methods = Object.keys(METHODS).filter(m => [].concat(b.methods || []).includes(m));
    const x = { style: String(b.style || '').trim().slice(0, 30), brand: String(b.brand || '').trim().slice(0, 60), name: String(b.name || '').trim().slice(0, 100),
      category: CATS[b.category] ? b.category : null, template: TEMPLATES.includes(b.template) ? b.template : 'tee', methods: methods.length ? methods : ['screen'],
      supplier: b.supplier === 'sanmar' ? 'sanmar' : 'ss', description: String(b.description || '').trim().slice(0, 1000), featured: Boolean(b.featured) };
    if (!/^[A-Za-z0-9][A-Za-z0-9 &+-]{0,29}$/.test(x.style) || !x.brand || !x.name || !x.category) return null;
    return x;
  }
  app.post('/website/starter', requireLogin, requirePerm('manage_website'), (req, res) => {
    const ids = STARTER.map(addProduct).filter(Boolean);
    logEvent(null, req.user.name, 'Loaded the website starter list', `${ids.length} styles`, clientIp(req));
    if (ids.length) enqueue(ids);
    flash(req, 'ok', ids.length ? `Added ${ids.length} styles. Their colors and photos are loading from the suppliers now.` : 'Those styles are all on the website already.');
    back(res);
  });
  app.post('/website/products', requireLogin, requirePerm('manage_website'), (req, res) => {
    const x = fromForm(req.body);
    if (!x) { flash(req, 'err', 'Fill in the style number, brand, name and category.'); return back(res, '#add'); }
    const id = addProduct(x);
    if (!id) { flash(req, 'err', `${x.brand} ${x.style} is already on the website.`); return back(res); }
    enqueue([id]);
    flash(req, 'ok', `Added ${x.brand} ${x.style}. Loading its colors now.`);
    back(res, `#p${id}`);
  });
  app.post('/website/products/:id(\\d+)', requireLogin, requirePerm('manage_website'), (req, res) => {
    const p = db.prepare('SELECT * FROM site_products WHERE id = ?').get(Number(req.params.id));
    if (!p) return back(res);
    const x = fromForm({ ...req.body, style: p.style, brand: req.body.brand || p.brand });
    if (!x) { flash(req, 'err', 'Fill in the name and category.'); return back(res, `#p${p.id}`); }
    const pos = Number.isFinite(Number(req.body.position)) ? Math.round(Number(req.body.position)) : p.position;
    db.prepare('UPDATE site_products SET brand = ?, name = ?, category = ?, template = ?, methods = ?, supplier = ?, description = ?, featured = ?, active = ?, position = ? WHERE id = ?')
      .run(x.brand, x.name, x.category, x.template, JSON.stringify(x.methods), x.supplier, x.description || null, x.featured ? 1 : 0, req.body.active ? 1 : 0, pos, p.id);
    if (x.supplier !== p.supplier || x.brand !== p.brand) enqueue([p.id]);
    flash(req, 'ok', `Saved ${x.brand} ${p.style}.`);
    back(res, `#p${p.id}`);
  });
  app.post('/website/products/:id(\\d+)/refresh', requireLogin, requirePerm('manage_website'), (req, res) => { enqueue([Number(req.params.id)]); back(res, `#p${req.params.id}`); });
  app.post('/website/refresh-all', requireLogin, requirePerm('manage_website'), (req, res) => { ctx.siteReloadAll(); flash(req, 'ok', 'Reloading every product\'s colors and photos.'); back(res); });
  app.post('/website/products/:id(\\d+)/delete', requireLogin, requirePerm('manage_website'), (req, res) => {
    const p = db.prepare('SELECT brand, style FROM site_products WHERE id = ?').get(Number(req.params.id));
    db.prepare('DELETE FROM site_products WHERE id = ?').run(Number(req.params.id));
    if (p) flash(req, 'ok', `Removed ${p.brand} ${p.style} from the website.`);
    back(res);
  });

  ctx.siteProducts = products;
};
