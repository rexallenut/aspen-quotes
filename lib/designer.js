// Website, part 2: the online designer, cart and checkout.
// - Print areas: each garment shape (template) has a few logo locations, drawn as boxes on the product photo
//   (percent of the photo). Staff can adjust the boxes per product (Website → product → Print areas).
// - Designer: color, location(s), method, logo upload, sizes → live price from the Retail price list.
// - Cart (a cookie on the customer's browser) → checkout (Stripe) → paid order becomes an approved quote in the app,
//   with the customer's mockup and logo files, ready for the art team's proof.
module.exports = function (app, ctx) {
  const { db, requireLogin, requirePerm, flash, getSetting, logEvent, notify, money, clientIp, Pricing, fs, path, UPLOAD_DIR, crypto, shopInfo, multer } = ctx;
  const Pay = require('./payments');
  const r2 = Pricing.r2, cents = n => Math.round(Number(n) * 100);
  const token = (n = 18) => crypto.randomBytes(n).toString('base64url');
  const json = (s, d) => { try { return JSON.parse(s); } catch { return d; } };

  // ---------- print areas ----------
  // box: x, y, w, h in % of the photo. size: the biggest logo for the spot. scale: the starting logo size (% of the box).
  const L = (key, name, view, box, size, methods, scale) => {
    const m = /([\d.]+)\s*×\s*([\d.]+)/.exec(size);
    // Spots that share a group can't both be chosen (one front design: full front OR left chest).
    const group = ['full-front', 'left-chest'].includes(key) ? 'front' : null;
    return { key, name, view, box, size, methods, group, inches: { w: Number(m[1]), h: Number(m[2]) }, scale: scale || 100 };
  };
  // Embroidery stitches from the logo's real size: a 3.5" × 1.5" logo is about 7,000 stitches (about 1,333 per square inch).
  const STITCHES_PER_SQIN = 7000 / (3.5 * 1.5), TYPICAL_ASPECT = 3.5 / 1.5;
  function logoInches(loc, aspect, scale) {
    const a = Number(aspect) > 0.05 && Number(aspect) < 20 ? Number(aspect) : TYPICAL_ASPECT, k = Math.min(100, Math.max(30, scale)) / 100;
    let w = loc.inches.w, h = w / a;
    if (h > loc.inches.h) { h = loc.inches.h; w = h * a; }
    return { w: Math.round(w * k * 10) / 10, h: Math.round(h * k * 10) / 10, guessed: !(Number(aspect) > 0.05 && Number(aspect) < 20) };
  }
  // Where the customer put the logo in the print area, in words for the art team.
  function placeText(pl) {
    const loc = pl.locObj;
    const roomX = Math.max(0, loc.inches.w - pl.inch.w), roomY = Math.max(0, loc.inches.h - pl.inch.h);
    const r1 = n => Math.round(n * 10) / 10;
    const side = roomX < 0.25 || Math.abs(pl.fx - 0.5) < 0.04 ? 'centered side to side' : `${r1(roomX * pl.fx)} in from the left edge of the area`;
    const top = roomY < 0.25 ? 'filling the area top to bottom' : Math.abs(pl.fy - 0.5) < 0.04 ? 'centered top to bottom' : `${r1(roomY * pl.fy)} in below the top of the area`;
    return `Placed ${side}, ${top} (print area ${loc.inches.w} × ${loc.inches.h} in).`;
  }
  const stitchesFor = inch => Math.max(2000, Math.round(inch.w * inch.h * STITCHES_PER_SQIN / 100) * 100);
  const SHIRT = [
    L('full-front', 'Full front', 'front', { x: 31, y: 27, w: 38, h: 38 }, '12 × 12 in', ['screen']),
    L('left-chest', 'Left chest', 'front', { x: 55, y: 25, w: 13, h: 13 }, '4 × 4 in', ['screen', 'embroidery'], 88),
    L('full-back', 'Full back', 'back', { x: 31, y: 22, w: 38, h: 44 }, '12 × 14 in', ['screen'])];
  const CHEST_BACK = [
    L('left-chest', 'Left chest', 'front', { x: 55, y: 25, w: 13, h: 13 }, '4 × 4 in', ['embroidery', 'screen'], 88),
    L('full-back', 'Full back', 'back', { x: 32, y: 24, w: 36, h: 34 }, '11 × 10 in', ['embroidery', 'screen'])];
  const TEMPLATES = {
    tee: SHIRT, 'long-sleeve': SHIRT, crewneck: SHIRT,
    hoodie: [L('full-front', 'Full front', 'front', { x: 32, y: 30, w: 36, h: 28 }, '11 × 9 in', ['screen']), SHIRT[1], SHIRT[2]],
    'zip-hoodie': CHEST_BACK, 'quarter-zip': CHEST_BACK, jacket: CHEST_BACK,
    polo: [L('left-chest', 'Left chest', 'front', { x: 55, y: 27, w: 13, h: 13 }, '4 × 4 in', ['embroidery', 'screen'], 88),
      L('full-back', 'Full back', 'back', { x: 32, y: 22, w: 36, h: 34 }, '11 × 10 in', ['screen', 'embroidery'])],
    'structured-hat': [L('front', 'Front', 'front', { x: 35, y: 30, w: 30, h: 22 }, '4.5 × 2.25 in', ['embroidery'])],
    'unstructured-hat': [L('front', 'Front', 'front', { x: 36, y: 34, w: 28, h: 20 }, '4 × 2 in', ['embroidery'])],
    beanie: [L('front', 'Front cuff', 'front', { x: 35, y: 55, w: 30, h: 17 }, '4.5 × 2 in', ['embroidery'])],
    tote: [L('front', 'Front', 'front', { x: 30, y: 38, w: 40, h: 40 }, '10 × 10 in', ['screen'])],
    backpack: [L('front', 'Front pocket', 'front', { x: 36, y: 48, w: 28, h: 18 }, '4 × 3 in', ['embroidery'])],
    'cinch-pack': [L('front', 'Front', 'front', { x: 28, y: 30, w: 44, h: 44 }, '10 × 10 in', ['screen'])]
  };
  const METHOD_NAMES = { screen: 'Screen print', embroidery: 'Embroidery', dtf: 'DTF (full color)' };
  const MAX_PLACEMENTS = 3, MAX_INKS = 6;
  function locationsFor(p) {
    const custom = json(p.areas, {}) || {};
    return (TEMPLATES[p.template] || SHIRT).map(l => {
      const methods = l.methods.filter(m => p.methods.includes(m));
      // DTF (16.9): offered wherever screen print is, unless turned off on Website → Online ordering.
      if (methods.includes('screen') && siteSettings().dtfOnline !== false) methods.splice(methods.indexOf('screen') + 1, 0, 'dtf');
      const c = custom[l.key];
      const box = c && [c.x, c.y, c.w, c.h].every(n => Number.isFinite(n)) ? { x: c.x, y: c.y, w: c.w, h: c.h } : l.box;
      return { ...l, methods, box };
    }).filter(l => l.methods.length);
  }
  ctx.siteLocations = locationsFor;
  const turnaround = () => String((getSetting('aiAccess', {}) || {}).turnaround || '').replace(/\.\s*$/, '');
  // Shipping (16.7): shipFee is the price per box. Each product category holds so many pieces in a box (a product can
  // have its own number); sticker orders take a share of a box. Boxes = everything's share added up, rounded up.
  const BOX_DEFAULTS = { tshirts: 50, longsleeve: 40, youth: 60, polos: 35, hoodies: 7, crewnecks: 7, quarterzips: 7, jackets: 6, hats: 30, bags: 25 };
  // minQty = the screen print minimum; minSmall = the minimum when every logo is DTF or embroidery (16.9).
  const siteSettings = () => { const s = { minQty: 12, minSmall: 4, dtfOnline: true, shipFee: null, stickersPerBox: 10, ...getSetting('siteShop', {}) }; s.boxPer = { ...BOX_DEFAULTS, ...(s.boxPer || {}) }; return s; };
  ctx.boxDefaults = BOX_DEFAULTS;
  // How many boxes the cart needs: { boxes, fill } (fill = boxes before rounding up).
  function boxesFor(pc) {
    const s = siteSettings();
    let fill = 0;
    for (const x of pc.ok) {
      if (x.priced.kind === 'sticker') { fill += 1 / Math.max(1, Number(s.stickersPerBox) || 10); continue; }
      if (x.priced.kind === 'promo') { fill += x.priced.qty / Math.max(1, Number(x.priced.p.box_qty) || 10); continue; }
      const per = Math.max(1, Number(x.priced.p.box_qty) || Number(s.boxPer[x.priced.p.category]) || 30);
      fill += x.priced.qty / per;
    }
    return { fill, boxes: pc.ok.length ? Math.max(1, Math.ceil(fill - 1e-9)) : 0 };
  }

  // ---------- pricing a cart line (server side, always) ----------
  function product(id) {
    const p = db.prepare('SELECT * FROM site_products WHERE id = ? AND active = 1').get(Number(id));
    if (!p) return null;
    const data = json(p.data, {}) || {};
    return { ...p, methods: json(p.methods, []), colors: data.colors || [] };
  }
  function levelFor(config, methodId, placement, loc) {
    const m = config.methods.find(x => x.id === methodId);
    if (!m) return null;
    if (methodId === 'screen') return Math.min(Math.max(1, placement.inks) - 1, m.levels.length - 1);
    // DTF sizes like "8x8": the smallest one the logo fits in.
    if (methodId === 'dtf') {
      const side = Math.max(placement.inch ? placement.inch.w : 0, placement.inch ? placement.inch.h : 0);
      const i = m.levels.findIndex(lv => { const n = String(lv).split(/x/i).map(Number); return side <= Math.min(...n) + 0.01; });
      return i === -1 ? m.levels.length - 1 : i;
    }
    // Embroidery levels are stitch ranges like "6,001-7,000": pick the one holding this spot's estimate.
    const want = placement.stitches || 7000;
    const i = m.levels.findIndex(lv => { const n = String(lv).replace(/,/g, '').split('-').map(Number); return n.length === 2 && want >= n[0] && want <= n[1]; });
    return i === -1 ? m.levels.length - 1 : i;
  }
  // Checks a line against the product and prices it. Returns { error } or the priced line.
  function priceLine(line, { needArt = false } = {}) {
    const p = product(line.productId);
    if (!p) return { error: 'That product isn\'t available any more.' };
    const color = p.colors.find(c => c.key === line.colorKey);
    if (!color) return { error: 'Pick a color.' };
    const sizes = {};
    for (const [s, q] of Object.entries(line.sizes || {})) {
      const n = q === '' || q === null || q === undefined ? 0 : Number(q);
      if (!Number.isInteger(n) || n < 0) return { error: 'Use whole numbers for quantities.' };
      if (n > 10000) return { error: 'For more than 10,000 pieces, request a quote.' };
      if (n && !color.sizes.includes(s)) return { error: `${s} isn't available in ${color.name}.` };
      if (n) sizes[s] = n;
    }
    const qty = Object.values(sizes).reduce((a, b) => a + b, 0);
    const locs = locationsFor(p), placements = [];
    for (const pl of (line.placements || []).slice(0, MAX_PLACEMENTS)) {
      const loc = locs.find(l => l.key === pl.loc);
      if (!loc || placements.some(x => x.loc === loc.key || (loc.group && x.locObj.group === loc.group))) continue;
      const method = loc.methods.includes(pl.method) ? pl.method : loc.methods[0];
      const inks = method === 'screen' ? Math.min(MAX_INKS, Math.max(1, Math.floor(Number(pl.inks) || 1))) : null;
      const art = pl.art ? db.prepare("SELECT token, original_name FROM site_art WHERE token = ? AND kind = 'art'").get(String(pl.art)) : null;
      if (needArt && !art) return { error: `Upload your logo for the ${loc.name.toLowerCase()}.` };
      const scale = Math.min(100, Math.max(30, Math.round(Number(pl.scale) || loc.scale)));
      const aspect = Number(pl.aspect) > 0.05 && Number(pl.aspect) < 20 ? Math.round(Number(pl.aspect) * 1000) / 1000 : null;
      const inch = logoInches(loc, aspect, scale);
      const pos = v => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Math.min(1, Math.max(0, Math.round(Number(v) * 1000) / 1000)) : 0.5);
      const fx = pos(pl.fx), fy = pos(pl.fy);
      placements.push({ loc: loc.key, name: loc.name, method, inks, art: art ? art.token : null, artName: art ? art.original_name : null,
        nobg: !!pl.nobg, scale, aspect, inch, fx, fy, stitches: method === 'embroidery' ? stitchesFor(inch) : null, locObj: loc });
    }
    if (!placements.length) return { error: 'Choose where your logo goes.' };
    const config = ctx.pricingConfig('retail'), extra = ctx.screenExtra ? ctx.screenExtra() : 0;
    const designs = placements.map((pl, i) => ({ id: i + 1, name: `Logo: ${pl.name}`, location: pl.name, methodId: pl.method,
      levelIndex: levelFor(config, pl.method, pl, pl.locObj), screens: pl.method === 'screen' ? pl.inks + extra : 0,
      notes: `Customer's size: about ${pl.inch.w} × ${pl.inch.h} in${pl.stitches ? `, estimated ${pl.stitches.toLocaleString('en-US')} stitches` : ''}${pl.inch.guessed ? ' (logo shape not known; check the art)' : ''}. ${placeText(pl)}${pl.nobg ? ' The customer asked us to drop the solid background around the logo.' : ''}` }));
    if (designs.some(d => d.levelIndex === null)) return { error: 'That decoration isn\'t on the price list.' };
    const emb = config.methods.find(m => m.id === 'embroidery');
    const maxStitch = emb ? Math.max(...emb.levels.map(lv => Number(String(lv).replace(/,/g, '').split('-').pop()) || 0)) : 0;
    const tooBig = placements.find(pl => pl.stitches && maxStitch && pl.stitches > maxStitch);
    const item = { id: 1, blankCost: color.baseCost || 0, sizes, designIds: designs.map(d => d.id) };
    const priced = Pricing.priceQuote(config, { items: [item], designs, charges: [], taxRate: 0 });
    const total = r2(priced.totals.subtotal);
    // Minimum: screen print needs the screen print minimum (this product's own, or the shop's); DTF and embroidery go lower.
    const set = siteSettings(), screenMin = p.min_qty || set.minQty || 0;
    const min = placements.some(pl => pl.method === 'screen') ? screenMin : Math.min(screenMin, Number(set.minSmall) || screenMin);
    const dtfMax = (() => { const m = config.methods.find(x => x.id === 'dtf'); return m ? Math.max(...m.levels.map(lv => Math.min(...String(lv).split(/x/i).map(Number)) || 0)) : 0; })();
    const dtfBig = placements.find(pl => pl.method === 'dtf' && dtfMax && Math.max(pl.inch.w, pl.inch.h) > dtfMax + 0.01);
    return { p, color, sizes, qty, placements: placements.map(({ locObj, ...x }) => x), designs, item, config, total,
      each: qty ? r2(total / qty) : 0, setup: r2(priced.totals.setupTotal || 0),
      min, screenMin, screenTooFew: qty > 0 && qty < min && placements.some(pl => pl.method === 'screen') && qty >= Math.min(screenMin, Number(set.minSmall) || screenMin),
      problem: dtfBig ? `DTF prints go up to ${dtfMax}″. Make the ${dtfBig.name.toLowerCase()} logo smaller, or choose screen print.` : tooBig ? `Embroidery that big (about ${tooBig.stitches.toLocaleString('en-US')} stitches) needs a quote. Make the ${tooBig.name.toLowerCase()} logo smaller or request a quote.`
        : !qty ? 'Enter your sizes and quantities.'
        : qty < min ? (() => {
          const small = Math.min(screenMin, Number(set.minSmall) || screenMin), alt = placements.some(pl => pl.locObj.methods.includes('embroidery')) ? 'DTF or embroidery' : 'DTF';
          const canSmall = placements.every(pl => pl.method !== 'screen' || pl.locObj.methods.includes('dtf'));
          if (min > small && canSmall && qty >= small) return `Screen print starts at ${min} pieces. For ${qty}, choose ${alt}.`;
          if (min > small && canSmall) return `The minimum is ${small} pieces with ${alt}, or ${min} for screen print.`;
          return `The minimum is ${min} pieces.`;
        })() : null };
  }
  const describe = pl => `${pl.p.brand} ${pl.p.style} ${pl.p.name}`;

  // ---------- the cart (a random id in a cookie; contents here) ----------
  const COOKIE = 'abw_cart';
  const readCookie = (req, name) => { const m = String(req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${name}=([A-Za-z0-9_-]{20,60})`)); return m ? m[1] : null; };
  function cartOf(req) {
    const t = readCookie(req, COOKIE);
    const row = t && db.prepare('SELECT * FROM site_carts WHERE token = ?').get(t);
    return row ? { token: t, lines: json(row.data, []) || [] } : { token: null, lines: [] };
  }
  function saveCart(req, res, cart) {
    if (!cart.token) {
      cart.token = token(24);
      res.cookie(COOKIE, cart.token, { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', maxAge: 30 * 86400000, path: '/' });
    }
    db.prepare("INSERT INTO site_carts (token, data, updated_at) VALUES (?, ?, datetime('now')) ON CONFLICT(token) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at")
      .run(cart.token, JSON.stringify(cart.lines.slice(0, 30)));
  }
  ctx.siteCartCount = req => cartOf(req).lines.length;
  // Stickers (lib/stickers.js) add their own lines to the same cart.
  ctx.siteCartAdd = (req, res, line) => {
    if (!allow(req, 'cart', 60, 3600000)) return { error: 'Too many changes. Try again later.' };
    const cart = cartOf(req);
    if (cart.lines.length >= 20) return { error: 'Your cart is full. Check out or remove something first.' };
    cart.lines.push({ id: token(8), ...line, added: new Date().toISOString() });
    saveCart(req, res, cart);
    return { ok: true, count: cart.lines.length };
  };
  const priceAny = (l, o) => (l.kind === 'sticker' ? ctx.stickerPrice(l) : l.kind === 'promo' ? ctx.promoPrice(l) : priceLine(l, o));
  function priceCart(cart) {
    const lines = cart.lines.map(l => ({ line: l, priced: priceAny(l, { needArt: true }) }));
    const ok = lines.filter(x => !x.priced.error);
    const subtotal = r2(ok.reduce((a, x) => a + x.priced.total, 0));
    return { lines, ok, subtotal, problems: lines.filter(x => x.priced.error || x.priced.problem) };
  }
  // The order's totals, worked out the same way the app prices the quote it becomes (so the amounts match).
  function totalsFor(pc, delivery) {
    const s = siteSettings();
    const box = boxesFor(pc), perBox = Number(s.shipFee) > 0 ? r2(Number(s.shipFee)) : 0;
    const shipping = delivery === 'ship' && perBox ? r2(box.boxes * perBox) : 0;
    const rate = Number(shopInfo().defaultTaxRate) || 0;
    const items = [], designs = [];
    const charges = [];
    pc.ok.forEach((x, i) => {
      if (x.priced.kind === 'sticker') { items.push({ id: i + 1, kind: 'product', qty: 1, unitPrice: x.priced.total, setupFee: 0 }); return; }   // a promo product line on the quote
      if (x.priced.kind === 'promo') { items.push({ id: i + 1, kind: 'product', qty: x.priced.qty, unitPrice: x.priced.each, setupFee: 0 }); return; }
      const ids = x.priced.designs.map((d, j) => { const id = (i + 1) * 100 + j; designs.push({ ...d, id }); return id; });
      items.push({ ...x.priced.item, id: i + 1, designIds: ids });
    });
    if (shipping) charges.push({ qty: 1, unitPrice: shipping });
    const t = items.length || charges.length ? Pricing.priceQuote(ctx.pricingConfig('retail'), { items, designs, charges, taxRate: rate }).totals
      : { subtotal: 0, tax: 0, total: 0 };
    return { subtotal: r2(t.subtotal - shipping), shipping, tax: r2(t.tax), taxRate: rate, total: r2(t.total), boxes: box.boxes, boxRate: Number(s.shipFee) > 0 ? r2(Number(s.shipFee)) : 0 };
  }

  // Keep a little order in abuse: per-visitor limits on uploads, prices and checkouts.
  const buckets = new Map();
  function allow(req, what, max, ms) {
    const k = `${what}|${clientIp(req)}`, now = Date.now(), b = (buckets.get(k) || []).filter(t => now - t < ms);
    if (buckets.size > 20000) buckets.clear();
    if (b.length >= max) { buckets.set(k, b); return false; }
    b.push(now); buckets.set(k, b); return true;
  }

  const jsonBody = require('express').json({ limit: '8mb' });

  // ---------- logo upload ----------
  const ART_EXT = ['.png', '.jpg', '.jpeg', '.svg', '.pdf', '.ai', '.eps', '.psd', '.tif', '.tiff'];
  const artUpload = multer({
    storage: multer.diskStorage({ destination: UPLOAD_DIR, filename: (req, f, cb) => cb(null, `site-art-${token(12)}${path.extname(f.originalname).toLowerCase()}`) }),
    limits: { fileSize: 25 * 1024 * 1024, files: 1 },
    fileFilter: (req, f, cb) => cb(null, ART_EXT.includes(path.extname(f.originalname || '').toLowerCase()))
  }).single('file');
  // First bytes of each file type we accept.
  function looksLike(file, ext) {
    let b;
    try { const fd = fs.openSync(file, 'r'); b = Buffer.alloc(1024); const n = fs.readSync(fd, b, 0, 1024, 0); fs.closeSync(fd); b = b.subarray(0, n); } catch { return false; }
    if (b.length < 8) return false;
    const hex = b.subarray(0, 8).toString('hex'), head = b.toString('latin1');
    switch (ext) {
      case '.png': return hex === '89504e470d0a1a0a';
      case '.jpg': case '.jpeg': return hex.startsWith('ffd8ff');
      case '.pdf': return head.includes('%PDF-');
      case '.ai': return head.includes('%PDF-') || head.startsWith('%!PS');
      case '.eps': return head.startsWith('%!PS') || hex.startsWith('c5d0d3c6');
      case '.svg': return /<svg[\s>]/i.test(head) || /<svg[\s>]/i.test(fs.readFileSync(file, 'latin1').slice(0, 65536));
      case '.psd': return head.startsWith('8BPS');
      case '.tif': case '.tiff': return hex.startsWith('49492a00') || hex.startsWith('4d4d002a');
      default: return false;
    }
  }
  app.post('/site/art', (req, res) => {
    if (!allow(req, 'art', 40, 3600000)) return res.status(429).json({ error: 'Too many uploads. Try again later.' });
    artUpload(req, res, err => {
      if (err) return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'That file is over 25 MB. Email it to us instead.' : 'That upload didn\'t work.' });
      if (!req.file) return res.status(400).json({ error: 'Upload a PNG, JPG, SVG, PDF, AI, EPS, PSD or TIF file.' });
      // The file has to really be what its name says (an empty file or a renamed one isn't a logo).
      if (!looksLike(req.file.path, path.extname(req.file.originalname).toLowerCase())) {
        fs.rm(req.file.path, { force: true }, () => {});
        return res.status(400).json({ error: req.file.size ? `That file doesn't look like a real ${path.extname(req.file.originalname).slice(1).toUpperCase()} file. Try saving it again, or export a PNG or PDF.` : 'That file is empty.' });
      }
      const t = token(18);
      db.prepare("INSERT INTO site_art (token, kind, file_name, original_name, mime, size, ip) VALUES (?, 'art', ?, ?, ?, ?, ?)")
        .run(t, req.file.filename, String(ctx.fixFileName ? ctx.fixFileName(req.file.originalname) : req.file.originalname).slice(0, 150), req.file.mimetype, req.file.size, clientIp(req));
      res.json({ id: t, name: req.file.originalname });
    });
  });
  // A PNG preview of the logo, drawn by the customer's browser (PDF, AI and SVG files can't be shown as-is),
  // with what it found: ink colors, transparent or solid background.
  const PNG_SIG = '89504e470d0a1a0a';
  function pngFromDataUrl(dataUrl, max) {
    const m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
    if (!m) return null;
    const buf = Buffer.from(m[1], 'base64');
    return buf.length <= max && buf.subarray(0, 8).toString('hex') === PNG_SIG ? buf : null;
  }
  function cleanInfo(i) {
    i = i && typeof i === 'object' ? i : {};
    const colors = (Array.isArray(i.colors) ? i.colors : []).filter(c => /^#[0-9a-f]{6}$/i.test(c)).slice(0, 12);
    return { colors, transparent: !!i.transparent, solidBg: /^#[0-9a-f]{6}$/i.test(i.solidBg || '') ? i.solidBg : null, photo: !!i.photo,
      width: Math.min(20000, Math.max(0, Math.round(Number(i.width) || 0))), height: Math.min(20000, Math.max(0, Math.round(Number(i.height) || 0))) };
  }
  app.post('/site/art/:t/preview', jsonBody, (req, res) => {
    if (!allow(req, 'preview', 60, 3600000)) return res.status(429).json({ error: 'Too many uploads.' });
    const a = db.prepare("SELECT * FROM site_art WHERE token = ? AND kind = 'art' AND created_at > datetime('now', '-1 day')").get(String(req.params.t));
    if (!a) return res.status(404).json({ error: 'Not found' });
    const buf = req.body && req.body.image ? pngFromDataUrl(req.body.image, 6 * 1024 * 1024) : null;
    if (req.body && req.body.image && !buf) return res.status(400).json({ error: 'That picture didn\'t work.' });
    let name = a.preview_file;
    if (buf) {
      if (a.preview_file) { try { fs.unlinkSync(path.join(UPLOAD_DIR, path.basename(a.preview_file))); } catch {} }
      name = `site-art-preview-${token(12)}.png`;
      fs.writeFileSync(path.join(UPLOAD_DIR, name), buf);
    }
    db.prepare('UPDATE site_art SET preview_file = ?, info = ? WHERE id = ?').run(name || null, JSON.stringify(cleanInfo(req.body && req.body.info)), a.id);
    res.json({ ok: true });
  });

  // The customer's mockup (a picture their browser drew), saved with the cart line.
  function saveMockup(dataUrl, req) {
    const m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
    if (!m) return null;
    const buf = Buffer.from(m[1], 'base64');
    if (buf.length > 3 * 1024 * 1024 || buf.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') return null;
    const name = `site-mockup-${token(12)}.png`, t = token(18);
    fs.writeFileSync(path.join(UPLOAD_DIR, name), buf);
    db.prepare("INSERT INTO site_art (token, kind, file_name, original_name, mime, size, ip) VALUES (?, 'mockup', ?, 'mockup.png', 'image/png', ?, ?)").run(t, name, buf.length, clientIp(req));
    return t;
  }
  ctx.saveSiteMockup = saveMockup;
  app.get('/site/mockup/:t', (req, res) => {
    const a = db.prepare("SELECT * FROM site_art WHERE token = ? AND kind = 'mockup'").get(String(req.params.t));
    if (!a) return res.status(404).end();
    res.set('Cache-Control', 'private, max-age=86400').type('png').sendFile(path.join(UPLOAD_DIR, path.basename(a.file_name)));
  });

  // ---------- price and cart (JSON for the designer) ----------
  // Just under a price break, a few more pieces can cost less in total. Find the smallest number to add that
  // lowers the total (added to the size they ordered most of), up to the next break we can see.
  function cheaperWithMore(line, r) {
    if (!r.qty || r.problem) return null;
    const top = Object.entries(r.sizes).sort((a, b) => b[1] - a[1])[0];
    if (!top) return null;
    for (let add = 1; add <= Math.max(6, Math.ceil(r.qty * 0.35)) && add <= 60; add++) {
      const t = priceLine({ ...line, sizes: { ...r.sizes, [top[0]]: top[1] + add } });
      if (t.error) return null;
      if (t.total < r.total - 0.005) return { add, size: top[0], total: t.total, save: r2(r.total - t.total) };
    }
    return null;
  }
  // The same order with screen print swapped for DTF (or DTF for screen print), if that costs less (16.9).
  function cheaperMethod(line, r) {
    if (!r.qty || (r.problem && !r.screenTooFew)) return null;
    const p = product(line.productId), locs = p ? locationsFor(p) : [];
    for (const [from, to] of [['screen', 'dtf'], ['dtf', 'screen']]) {
      const swap = (line.placements || []).map(pl => {
        const loc = locs.find(l => l.key === pl.loc);
        return pl.method === from && loc && loc.methods.includes(to) ? { ...pl, method: to, inks: to === 'screen' ? Math.max(1, Number(pl.inks) || (r.placements.find(x => x.loc === pl.loc) || {}).inks || 1) : pl.inks } : pl;
      });
      if (!swap.some((pl, i) => pl.method !== (line.placements[i] || {}).method)) continue;
      const t = priceLine({ ...line, placements: swap });
      if (t.error || t.problem) continue;
      if (r.screenTooFew) return { method: to, name: METHOD_NAMES[to], total: t.total, save: 0, needed: true, locs: swap.filter((pl, i) => pl.method !== (line.placements[i] || {}).method).map(pl => pl.loc) };
      const save = r2(r.total - t.total);
      if (save >= 1 && save >= r.total * 0.03) return { method: to, name: METHOD_NAMES[to], total: t.total, save, locs: swap.filter((pl, i) => pl.method !== (line.placements[i] || {}).method).map(pl => pl.loc) };
    }
    return null;
  }
  ctx.sitePriceLine = priceLine;
  app.post('/site/price', jsonBody, (req, res) => {
    if (!allow(req, 'price', 240, 60000)) return res.status(429).json({ error: 'Slow down a little.' });
    const r = priceLine(req.body || {});
    if (r.error) return res.json({ error: r.error });
    res.json({ qty: r.qty, total: r.total, each: r.each, setup: r.setup, problem: r.problem, more: cheaperWithMore(req.body || {}, r), other: cheaperMethod(req.body || {}, r), min: r.min, screenMin: r.screenMin,
      breakdown: r.placements.map(p => ({ name: p.name, method: METHOD_NAMES[p.method], inks: p.inks, w: p.inch.w, h: p.inch.h, stitches: p.stitches })) });
  });
  app.post('/site/cart/add', jsonBody, (req, res) => {
    if (!allow(req, 'cart', 60, 3600000)) return res.status(429).json({ error: 'Too many changes. Try again later.' });
    const b = req.body || {};
    const r = priceLine(b, { needArt: true });
    if (r.error || r.problem) return res.json({ error: r.error || r.problem });
    const cart = cartOf(req);
    if (cart.lines.length >= 20) return res.json({ error: 'Your cart is full. Check out or remove something first.' });
    cart.lines.push({ id: token(8), productId: r.p.id, colorKey: r.color.key, sizes: r.sizes,
      placements: r.placements.map(p => ({ loc: p.loc, method: p.method, inks: p.inks, art: p.art, scale: p.scale, aspect: p.aspect, fx: p.fx, fy: p.fy, nobg: p.nobg })),
      mockup: saveMockup(b.mockup, req), notes: String(b.notes || '').trim().slice(0, 500), added: new Date().toISOString() });
    saveCart(req, res, cart);
    res.json({ ok: true, count: cart.lines.length });
  });
  app.post('/site/cart/remove', (req, res) => {
    const cart = cartOf(req);
    cart.lines = cart.lines.filter(l => l.id !== String(req.body.id || ''));
    if (cart.token) saveCart(req, res, cart);
    res.redirect(`${req.siteHost ? '' : '/site'}/cart`);
  });

    const siteLocals = ctx.siteLocals;
  app.get('/site/cart', siteLocals, (req, res) => {
    const cart = cartOf(req), pc = priceCart(cart);
    res.render('site_cart', { title: 'Your cart', pc, totals: totalsFor(pc, 'pickup'), METHOD_NAMES, describe, ship: siteSettings(), payReady: Pay.ready() });
  });

  // ---------- checkout ----------
  const clean = (v, n) => String(v || '').trim().replace(/\s+/g, ' ').slice(0, n);
  // Decoration methods in the cart (for need-by dates). Stickers are ordered in like promo products.
  const cartMethods = pc => [...new Set(pc.ok.flatMap(x => (['sticker', 'promo'].includes(x.priced.kind) ? ['promo-product'] : (x.priced.designs || []).map(d => d.methodId))).filter(Boolean))];
  app.get('/site/checkout', siteLocals, (req, res) => {
    const cart = cartOf(req), pc = priceCart(cart);
    if (!pc.lines.length) return res.redirect(`${res.locals.siteBase}/cart`);
    const saved = cart.token ? (json((db.prepare('SELECT form FROM site_carts WHERE token = ?').get(cart.token) || {}).form, {}) || {}) : {};
    res.render('site_checkout', { turnaround: turnaround(), title: 'Checkout', pc, totals: totalsFor(pc, saved.delivery || 'pickup'), ship: siteSettings(), form: saved, error: null, payReady: Pay.ready(), describe, needAvail: ctx.dateAvailability(cartMethods(pc)) });
  });
  app.post('/site/checkout', siteLocals, async (req, res) => {
    const base = res.locals.siteBase, cart = cartOf(req), pc = priceCart(cart);
    if (!pc.lines.length) return res.redirect(`${base}/cart`);
    const f = { name: clean(req.body.name, 100), email: clean(req.body.email, 160).toLowerCase(), phone: clean(req.body.phone, 40), company: clean(req.body.company, 120),
      delivery: req.body.delivery === 'ship' && Number(siteSettings().shipFee) > 0 ? 'ship' : 'pickup', address: String(req.body.address || '').trim().slice(0, 300),
      needBy: /^\d{4}-\d{2}-\d{2}$/.test(req.body.need_by || '') ? req.body.need_by : '', notes: String(req.body.notes || '').trim().slice(0, 1000) };
    const totals = totalsFor(pc, f.delivery);
    if (cart.token) db.prepare('UPDATE site_carts SET form = ? WHERE token = ?').run(JSON.stringify(f), cart.token);   // kept if they come back
    const again = error => res.status(400).render('site_checkout', { turnaround: turnaround(), title: 'Checkout', pc, totals, ship: siteSettings(), form: f, error, payReady: Pay.ready(), describe, needAvail: ctx.dateAvailability(cartMethods(pc)) });
    if (!f.name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(f.email)) return again('Enter your name and email.');
    if (f.needBy) { const prob = ctx.needByProblem(f.needBy, cartMethods(pc)); if (prob) return again(`${prob} Need it sooner? Ask for a free quote and we'll help.`); }
    if (f.delivery === 'ship' && f.address.length < 10) return again('Enter the shipping address.');
    if (pc.problems.length) return again('Something in your cart needs a fix first. Go back to your cart to see what.');
    if (!allow(req, 'checkout', 15, 3600000)) return again('Too many checkout attempts. Try again in a little while.');
    totals.total = (cents(totals.subtotal) + cents(totals.shipping) + cents(totals.tax)) / 100;   // exactly what Stripe will charge
    const snapshot = pc.lines.map(x => ({ ...x.line, total: x.priced.total }));
    const ot = token(18);
    const oid = Number(db.prepare('INSERT INTO site_orders (token, cart, customer, amount, totals, ip) VALUES (?, ?, ?, ?, ?, ?)')
      .run(ot, JSON.stringify(snapshot), JSON.stringify(f), totals.total, JSON.stringify(totals), clientIp(req)).lastInsertRowid);
    // Without online payment set up, the order comes in as a quote request instead.
    if (!Pay.ready()) {
      const qid = finalize(oid, null, req);
      cart.lines = []; saveCart(req, res, cart);
      return res.redirect(`${base}/order/${ot}${qid ? '' : '?err=1'}`);
    }
    const lines = pc.lines.map(x => ({ name: (x.priced.kind === 'sticker' ? `${x.priced.title}, ${x.priced.size} × ${x.priced.qty}` : x.priced.kind === 'promo' ? `${x.priced.title} × ${x.priced.qty}` : `${describe(x.priced)} (${x.priced.color.name}) × ${x.priced.qty}`).slice(0, 120), amountCents: cents(x.priced.total), qty: 1 }));
    const diff = cents(totals.subtotal) - lines.reduce((a, l) => a + l.amountCents, 0);
    if (diff && lines.length) lines[lines.length - 1].amountCents += diff;   // rounding, so the lines add up to the order
    if (totals.shipping) lines.push({ name: `Shipping (${totals.boxes} box${totals.boxes === 1 ? '' : 'es'})`, amountCents: cents(totals.shipping), qty: 1 });
    if (totals.tax) lines.push({ name: `Sales tax (${totals.taxRate}%)`, amountCents: cents(totals.tax), qty: 1 });
    try {
      const origin = `${ctx.publicBase(req)}`, sitePath = req.siteHost ? '' : '/site';
      const s = await Pay.createCheckout({ orderId: `web${oid}`, orderNumber: oid, lines, email: f.email,
        successUrl: `${origin}${sitePath}/order/${ot}?session_id={CHECKOUT_SESSION_ID}`, cancelUrl: `${origin}${sitePath}/checkout`, description: `${shopInfo().name} online order` });
      db.prepare('UPDATE site_orders SET session = ? WHERE id = ?').run(s.id, oid);
      res.redirect(303, s.url);
    } catch (e) {
      if (!(e instanceof Pay.PaymentError)) console.error('[site checkout]', e);
      again('We couldn\'t start the payment. Please try again in a moment.');
    }
  });

  // A paid (or quote-request) order becomes a quote in the app. Safe to call twice.
  function finalize(orderId, session, req) {
    const o = db.prepare('SELECT * FROM site_orders WHERE id = ?').get(orderId);
    if (!o) return null;
    if (o.quote_id) return o.quote_id;
    if (session) {
      if (!session.paid || session.id !== o.session) return null;
      if (session.amountCents !== cents(o.amount)) { console.error(`[site order] ${o.id}: Stripe ${session.amountCents} ≠ ${cents(o.amount)}`); return null; }
    }
    const f = json(o.customer, {}), lines = json(o.cart, []), totals = json(o.totals, {});
    const config = ctx.pricingConfig('retail');
    let qid, number, sameNote = null;
    db.exec('BEGIN');
    try {
      if (db.prepare('SELECT quote_id FROM site_orders WHERE id = ?').get(o.id).quote_id) { db.exec('ROLLBACK'); return o.quote_id; }
      const found = ctx.findOrAddPerson({ name: f.name, email: f.email, phone: f.phone, company: f.company,
        address: f.delivery === 'ship' ? f.address : null, notes: 'Signed up through the website' });
      const c = found.customer;
      number = (db.prepare('SELECT MAX(number) AS n FROM quotes').get().n || 1000) + 1;
      const paid = Boolean(session);
      const notes = [`Online order${paid ? ' (paid by card)' : ' (sent without online payment)'}.`, f.delivery === 'ship' ? `Ship to:\n${f.address}` : 'Pickup at the shop.',
        f.needBy ? `Needed by ${f.needBy}.` : '', f.notes ? `Customer notes: ${f.notes}` : ''].filter(Boolean).join('\n\n');
      const firstName = !lines.length ? '' : lines[0].kind === 'sticker' ? (ctx.stickerPrice(lines[0]).title || 'stickers') : lines[0].kind === 'promo' ? (ctx.promoPrice(lines[0]).title || 'promo products') : (product(lines[0].productId) || {}).name;
      qid = Number(db.prepare(`INSERT INTO quotes (number, customer_id, title, status, public_token, tax_rate, price_type, pricing, notes, due_date, created_by, approved_name, approved_at, deposit_percent, status_code)
        VALUES (?, ?, ?, ?, ?, ?, 'retail', ?, ?, ?, NULL, ?, ?, 0, ?)`).run(number, c.id, `Website order: ${firstName || 'apparel'}${lines.length > 1 ? ` + ${lines.length - 1} more` : ''}`.slice(0, 120),
        paid ? 'approved' : 'request', token(18), totals.taxRate || 0, JSON.stringify(config), notes, f.needBy || null,
        paid ? f.name : null, paid ? new Date().toISOString().replace('T', ' ').slice(0, 19) : null, token(9)).lastInsertRowid);
      if (found.contact) db.prepare('UPDATE quotes SET contact_id = ? WHERE id = ?').run(found.contact.id, qid);
      sameNote = ctx.sameCompanyNote(found.sameCompany, f.name);
      let pos = 0;
      for (const l of lines) {
        if (l.kind === 'promo') {
          const pr = ctx.promoPrice(l);
          if (pr.error) throw new Error(pr.error);
          db.prepare(`INSERT INTO quote_items (quote_id, position, kind, description, supplier, item_number, color, imprint, qty, unit_price, setup_fee, blank_cost, sizes, design_ids)
            VALUES (?, ?, 'product', ?, ?, ?, NULL, ?, ?, ?, 0, 0, '{}', '[]')`)
            .run(qid, pos, pr.title.slice(0, 200), pr.p.source === 'manual' ? null : pr.p.source, pr.p.source_id || null, (l.notes || '').slice(0, 300) || null, pr.qty, pr.each);
          const a = l.art && db.prepare("SELECT * FROM site_art WHERE token = ? AND kind = 'art'").get(l.art);
          if (a && !db.prepare('SELECT 1 FROM request_files WHERE quote_id = ? AND file_name = ?').get(qid, a.file_name)) {
            db.prepare('INSERT INTO request_files (quote_id, file_name, original_name, mime, size, preview_file, info) VALUES (?, ?, ?, ?, ?, ?, ?)')
              .run(qid, a.file_name, `${pr.title} - ${a.original_name}`.slice(0, 200), a.mime, a.size, a.preview_file || null, a.info || null);
          }
          const pm = l.mockup && db.prepare("SELECT * FROM site_art WHERE token = ? AND kind = 'mockup'").get(l.mockup);
          if (pm) db.prepare("INSERT INTO mockups (quote_id, file_name, original_name, mime, label, status, response_name, responded_at) VALUES (?, ?, ?, 'image/png', ?, 'approved', ?, datetime('now'))")
            .run(qid, pm.file_name, 'website-mockup.png', `Customer's online preview: ${pr.title}`, f.name);
          pos++;
          continue;
        }
        if (l.kind === 'sticker') {
          const st = ctx.stickerPrice(l);
          if (st.error) throw new Error(st.error);
          // A promo product line (so the job goes to the Promo department), the whole order as one price.
          db.prepare(`INSERT INTO quote_items (quote_id, position, kind, description, supplier, item_number, color, imprint, qty, unit_price, setup_fee, blank_cost, sizes, design_ids)
            VALUES (?, ?, 'product', ?, 'Stickers', ?, NULL, ?, 1, ?, 0, 0, '{}', '[]')`)
            .run(qid, pos, `${st.qty.toLocaleString()} × ${st.title}, ${st.size}`.slice(0, 200), st.type.key, (l.notes || '').slice(0, 300) || null, st.total);
          pos++;
          const a = l.art && db.prepare("SELECT * FROM site_art WHERE token = ? AND kind = 'art'").get(l.art);
          if (a && !db.prepare('SELECT 1 FROM request_files WHERE quote_id = ? AND file_name = ?').get(qid, a.file_name)) {
            db.prepare('INSERT INTO request_files (quote_id, file_name, original_name, mime, size, preview_file, info) VALUES (?, ?, ?, ?, ?, ?, ?)')
              .run(qid, a.file_name, `${st.title} ${st.size} - ${a.original_name}`.slice(0, 200), a.mime, a.size, a.preview_file || null, a.info || null);
          }
          continue;
        }
        const pl = priceLine(l, { needArt: false });
        if (pl.error) throw new Error(pl.error);
        const ids = pl.designs.map((d, i) => Number(db.prepare('INSERT INTO designs (quote_id, position, name, location, method_id, level_index, screens, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(qid, pos * 10 + i, d.name, d.location, d.methodId, d.levelIndex, d.screens || 0, d.notes).lastInsertRowid));
        db.prepare('INSERT INTO quote_items (quote_id, position, description, style, color, blank_cost, sizes, design_ids) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(qid, pos, `${pl.p.brand} ${pl.p.style} ${pl.p.name}`, `${pl.p.brand} ${pl.p.style}`, pl.color.name, pl.color.baseCost || 0, JSON.stringify(pl.sizes), JSON.stringify(ids));
        const mk = l.mockup && db.prepare("SELECT * FROM site_art WHERE token = ? AND kind = 'mockup'").get(l.mockup);
        if (mk) db.prepare("INSERT INTO mockups (quote_id, file_name, original_name, mime, label, status, response_name, responded_at) VALUES (?, ?, ?, 'image/png', ?, 'approved', ?, datetime('now'))")
          .run(qid, mk.file_name, 'website-mockup.png', `Customer's online design: ${pl.p.brand} ${pl.p.style}`, f.name);
        for (const p of pl.placements) {
          const a = p.art && db.prepare("SELECT * FROM site_art WHERE token = ? AND kind = 'art'").get(p.art);
          if (a && !db.prepare('SELECT 1 FROM request_files WHERE quote_id = ? AND file_name = ?').get(qid, a.file_name)) {
            db.prepare('INSERT INTO request_files (quote_id, file_name, original_name, mime, size, preview_file, info) VALUES (?, ?, ?, ?, ?, ?, ?)')
              .run(qid, a.file_name, `${p.name} - ${a.original_name}`.slice(0, 200), a.mime, a.size, a.preview_file || null, a.info || null);
          }
        }
        pos++;
      }
      if (totals.shipping) db.prepare('INSERT INTO charges (quote_id, description, qty, unit_price) VALUES (?, ?, 1, ?)')
        .run(qid, totals.boxes ? `Shipping (${totals.boxes} box${totals.boxes === 1 ? '' : 'es'} × ${money(totals.boxRate)})` : 'Shipping', totals.shipping);
      db.prepare("UPDATE site_orders SET quote_id = ?, status = ?, paid_at = CASE WHEN ? THEN datetime('now') ELSE paid_at END, payment_ref = ? WHERE id = ?")
        .run(qid, paid ? 'paid' : 'request', paid ? 1 : 0, session ? session.paymentRef || null : null, o.id);
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch {}
      console.error('[site order]', e);
      db.prepare("UPDATE site_orders SET status = 'error', note = ? WHERE id = ?").run(String(e.message).slice(0, 300), o.id);
      return null;
    }
    ctx.saveTotal(qid);
    const q = db.prepare('SELECT * FROM quotes WHERE id = ?').get(qid);
    if (session) {
      db.prepare("INSERT INTO payments (quote_id, amount, method, paid_on, note) VALUES (?, ?, ?, ?, ?)")
        .run(qid, o.amount, Pay.methodLabel(o.session, o.test_mode != null ? o.test_mode : Pay.testMode()), ctx.localDate(), `Paid online at checkout${session.paymentRef ? ' · ' + session.paymentRef : ''}`);
      if (ctx.refreshPaid) ctx.refreshPaid(qid);
      if (Math.abs((q.total || 0) - o.amount) > 0.02) logEvent(qid, 'Website', 'Check the total', `Customer paid ${money(o.amount)}; the quote adds up to ${money(q.total)}`);
    }
    if (sameNote) logEvent(qid, 'System', 'Check the customer', sameNote, null);
    logEvent(qid, `Customer: ${f.name}`, session ? 'Ordered and paid on the website' : 'Sent an order from the website (no online payment)', `${money(o.amount)}${session && Pay.testMode() ? ' (test mode)' : ''}`, req ? clientIp(req) : null);
    const m = ctx.Perm.matrix();
    const ids = db.prepare('SELECT id, position FROM users WHERE active = 1').all().filter(u => (m[u.position] || []).includes('edit_quotes')).map(u => u.id);
    notify(ids, `New website order #${number} from ${f.name}: ${money(o.amount)}${session ? ' paid' : ' (not paid online)'}. Check the art and send a proof.`, `/quotes/${qid}`);
    if (ctx.emailConfigured && ctx.emailConfigured() && ctx.sendBrandedEmail) {
      ctx.sendBrandedEmail({ to: f.email, subject: `Your order #${number} with ${shopInfo().name}`, heading: 'Thanks for your order!',
        message: `We've got your order${session ? ' and payment' : ''}. Our art team will check your logo and email you a proof before anything is printed or stitched. If anything needs to change, we'll contact you.`,
        amountLabel: session ? 'Paid' : 'Order total', amount: money(o.amount) }).catch(e => console.error('[site order email]', e.message));
    }
    return qid;
  }
  ctx.checkoutHandlers = ctx.checkoutHandlers || [];
  ctx.checkoutHandlers.push((obj, req) => {
    const o = db.prepare('SELECT id FROM site_orders WHERE session = ?').get(String(obj.id || ''));
    if (!o) return false;
    finalize(o.id, { id: obj.id, paid: obj.payment_status === 'paid', amountCents: obj.amount_total, paymentRef: obj.payment_intent || null }, req);
    return true;
  });

  app.get('/site/order/:t', siteLocals, async (req, res, next) => {
    const o = db.prepare('SELECT * FROM site_orders WHERE token = ?').get(String(req.params.t));
    if (!o) return next();
    if (!o.quote_id && o.session && req.query.session_id === o.session) {
      try { finalize(o.id, await Pay.getCheckout(o.session), req); } catch (e) { console.error('[site order confirm]', e.message); }
    }
    const now = db.prepare('SELECT * FROM site_orders WHERE id = ?').get(o.id);
    if (now.quote_id) { const cart = cartOf(req); if (cart.token && cart.lines.length) { cart.lines = []; saveCart(req, res, cart); } }
    const q = now.quote_id ? db.prepare('SELECT number FROM quotes WHERE id = ?').get(now.quote_id) : null;
    res.render('site_order', { title: 'Your order', o: now, q, f: json(now.customer, {}), totals: json(now.totals, {}), query: req.query });
  });

  // ---------- staff: print areas per product, and shop settings ----------
  app.get('/website/products/:id(\\d+)/areas', requireLogin, requirePerm('manage_website'), (req, res) => {
    const p0 = db.prepare('SELECT * FROM site_products WHERE id = ?').get(Number(req.params.id));
    if (!p0) return res.redirect('/website');
    const p = { ...p0, methods: json(p0.methods, []), colors: (json(p0.data, {}) || {}).colors || [] };
    const color = p.colors.find(c => c.front) || {};
    res.render('website_areas', { title: `Print areas: ${p.brand} ${p.style}`, p, locs: locationsFor(p), defaults: (TEMPLATES[p.template] || SHIRT),
      front: color.front ? `/site/img?u=${encodeURIComponent(color.front)}` : '', back: color.back ? `/site/img?u=${encodeURIComponent(color.back)}` : '' });
  });
  app.post('/website/products/:id(\\d+)/areas', requireLogin, requirePerm('manage_website'), (req, res) => {
    const p = db.prepare('SELECT * FROM site_products WHERE id = ?').get(Number(req.params.id));
    if (!p) return res.redirect('/website');
    const keys = (TEMPLATES[p.template] || SHIRT).map(l => l.key), out = {};
    const got = req.body.reset ? {} : (json(req.body.areas, {}) || {});
    for (const k of keys) {
      const b = got[k];
      if (!b) continue;
      const v = ['x', 'y', 'w', 'h'].map(n => Math.round(Number(b[n]) * 10) / 10);
      if (v.every(Number.isFinite) && v[2] >= 3 && v[3] >= 3 && v[0] >= 0 && v[1] >= 0 && v[0] + v[2] <= 100.5 && v[1] + v[3] <= 100.5) out[k] = { x: v[0], y: v[1], w: v[2], h: v[3] };
    }
    db.prepare('UPDATE site_products SET areas = ? WHERE id = ?').run(Object.keys(out).length ? JSON.stringify(out) : null, p.id);
    flash(req, 'ok', req.body.reset ? 'Print areas set back to the standard ones.' : 'Print areas saved.');
    res.redirect(`/website/products/${p.id}/areas`);
  });
  app.post('/website/shop', requireLogin, requirePerm('manage_website'), (req, res) => {
    const min = Math.max(1, Math.min(1000, Math.floor(Number(req.body.minQty) || 12)));
    const fee = String(req.body.shipFee || '').trim() === '' ? null : Math.max(0, r2(Number(req.body.shipFee) || 0));
    const boxPer = {};
    for (const k of Object.keys(BOX_DEFAULTS)) { const n = Math.floor(Number(req.body[`box_${k}`])); if (n >= 1 && n <= 1000) boxPer[k] = n; }
    const spb = Math.floor(Number(req.body.stickersPerBox));
    const small = Math.floor(Number(req.body.minSmall));
    ctx.setSetting('siteShop', { ...getSetting('siteShop', {}), minQty: min, minSmall: small >= 1 && small <= min ? small : Math.min(4, min), dtfOnline: req.body.dtfOnline !== undefined ? req.body.dtfOnline === '1' : siteSettings().dtfOnline,
      shipFee: fee, boxPer, stickersPerBox: spb >= 1 && spb <= 100 ? spb : 10 });
    flash(req, 'ok', 'Online ordering settings saved.');
    res.redirect('/website');
  });
  ctx.siteShopSettings = siteSettings;
  // Tidy up: old carts, and uploads that never became part of an order.
  function tidy() {
    try {
      db.prepare("DELETE FROM site_carts WHERE updated_at < datetime('now', '-60 days')").run();
      const old = db.prepare("SELECT * FROM site_art WHERE created_at < datetime('now', '-30 days')").all();
      for (const a of old) {
        const used = db.prepare('SELECT 1 FROM request_files WHERE file_name = ? UNION SELECT 1 FROM mockups WHERE file_name = ? LIMIT 1').get(a.file_name, a.file_name)
          || db.prepare("SELECT 1 FROM site_orders WHERE quote_id IS NULL AND status != 'error' AND cart LIKE ? AND created_at > datetime('now', '-90 days') LIMIT 1").get(`%${a.token}%`)
          || db.prepare('SELECT 1 FROM site_carts WHERE data LIKE ? LIMIT 1').get(`%${a.token}%`);
        if (used) continue;
        try { fs.unlinkSync(path.join(UPLOAD_DIR, path.basename(a.file_name))); } catch {}
        if (a.preview_file && !db.prepare('SELECT 1 FROM request_files WHERE preview_file = ?').get(a.preview_file)) { try { fs.unlinkSync(path.join(UPLOAD_DIR, path.basename(a.preview_file))); } catch {} }
        db.prepare('DELETE FROM site_art WHERE id = ?').run(a.id);
      }
    } catch (e) { console.error('[site tidy]', e.message); }
  }
  setInterval(tidy, 6 * 3600000).unref();
  ctx.siteOrders = () => db.prepare('SELECT o.*, q.number FROM site_orders o LEFT JOIN quotes q ON q.id = o.quote_id ORDER BY o.id DESC LIMIT 15').all();
  ctx.METHOD_NAMES = METHOD_NAMES;
};
