// Stickers on the website (16.6): six kinds (custom cut, rectangle/square, circle, clear, bumper, transfer), set sizes
// or a custom size, and quantities 25 … 1000 (or another amount). Prices follow Rex's sticker pricing sheet (Dec 2026):
// for each kind and quantity break there's a fixed charge per order and three rates in dollars per square foot:
//   total = fixed + quantity ÷ 144 × (rate1 × first 4 sq in + rate2 × the part from 4 to 25 sq in + rate3 × the part above 25)
// (sq in = width × height, circles too). An amount between breaks uses the break below, but never costs more than a
// higher break would. An optional % adjustment and minimum order apply on top. The owner edits it all on Website → Stickers.
// Sticker lines go in the same cart and checkout as apparel, and become a charge line on the order's quote.
module.exports = function (app, ctx) {
  const { db, getSetting, setSetting, requireLogin, requirePerm, flash, logEvent, clientIp } = ctx;
  const r2 = n => Math.round(n * 100 + (n >= 0 ? 1e-6 : -1e-6)) / 100;   // halves round up, like the spreadsheet
  const TYPES = [
    { key: 'custom-cut', name: 'Custom cut stickers', blurb: 'Cut right around the shape of your design.' },
    { key: 'rectangle', name: 'Rectangle / square stickers', blurb: 'Clean edges with rounded corners.' },
    { key: 'circle', name: 'Circle stickers', blurb: 'Perfectly round. Great for logos and seals.' },
    { key: 'clear', name: 'Clear stickers', blurb: 'Printed on clear vinyl, so the surface shows through.' },
    { key: 'bumper', name: 'Bumper stickers', blurb: 'Tough outdoor vinyl for cars, coolers and gear.' },
    { key: 'transfer', name: 'Transfer stickers', blurb: 'Cut vinyl lettering and logos applied with transfer tape. No background.' }
  ];
  // From the pricing sheet's Rates tab: [fixed charge, $/sq ft first 4 sq in, 4–25 sq in, above 25 sq in].
  const RECT = { 25: [28.66, 7.66, 5.54, 4.09], 50: [48.49, 7.42, 4.84, 3.66], 100: [52.33, 6.38, 4.18, 3.27], 250: [62.37, 5.03, 3.59, 2.77], 500: [74.54, 4.5, 3.24, 2.41], 1000: [94.43, 3.99, 2.85, 2.2] };
  const SHEET = {
    'custom-cut': { 25: [28.27, 9.99, 6.94, 5.31], 50: [47.77, 9.29, 6.04, 4.78], 100: [52.64, 7.72, 5.36, 4.21], 250: [61.53, 6.61, 4.66, 3.5], 500: [75.3, 5.67, 4.13, 3.09], 1000: [96.21, 5.01, 3.66, 2.72] },
    rectangle: RECT, circle: RECT,
    clear: { 25: [28.55, 11.25, 7.7, 6.21], 50: [48.5, 10.07, 6.88, 5.49], 100: [53.02, 8.62, 6.16, 4.81], 250: [62.22, 7.36, 5.26, 4.06], 500: [75.57, 6.46, 4.66, 3.58], 1000: [97.75, 5.65, 4.13, 3.15] },
    bumper: { 25: [35.76, 4.49, 4.49, 4.49], 50: [60.85, 4, 4, 4], 100: [74.25, 3.54, 3.54, 3.54], 250: [108.19, 3, 3, 3], 500: [156.18, 2.65, 2.65, 2.65], 1000: [219.59, 2.45, 2.45, 2.45] },
    transfer: { 25: [39.83, 12.52, 10.04, 7.62], 50: [48.69, 12.4, 8.55, 7.88], 100: [55.36, 11.01, 7.82, 8.33], 250: [74.88, 8.13, 7.96, 8.53], 500: [98.49, 7.64, 8.35, 8.39], 1000: [133.66, 7.97, 8.38, 8.38] }
  };
  // Size limits from the sheet (long side / short side, inches) and set sizes (bumpers have their own).
  const LIMITS = { 'custom-cut': [0.75, 36, 24], rectangle: [0.75, 36, 24], circle: [0.75, 24, 24], clear: [0.75, 36, 24], bumper: [0.75, 36, 24], transfer: [1, 15, 15] };
  const BUMPER_SIZES = ['7.5x3.75', '11.5x3', '15x3.75'];
  const DEFAULTS = { sizes: ['2x2', '3x3', '4x4', '5x5'], qtys: [25, 50, 100, 250, 500, 1000], rates: SHEET, typeSizes: { bumper: BUMPER_SIZES },
    limits: LIMITS, bands: [4, 25], names: {}, blurbs: {}, off: [], minOrder: 0, adjustPct: 0 };
  function settings() {
    const s = { ...DEFAULTS, ...(getSetting('stickers', {}) || {}) };
    s.limits = { ...LIMITS, ...(s.limits || {}) };
    // Prices saved by 16.6.0 were one number per break (flat $/sq ft); those are replaced by the sheet's rates.
    const saved = s.rates || {}, rates = {};
    // Anything saved before this price model (16.6.0: one number per break, or nothing yet) uses the sheet's rates.
    const legacy = s.model !== 2;
    for (const t of TYPES) {
      const own = saved[t.key];
      rates[t.key] = !legacy && own && typeof own === 'object' ? own : SHEET[t.key];
    }
    s.rates = rates;
    if (!Array.isArray(s.bands) || s.bands.length !== 2) s.bands = [4, 25];
    return s;
  }
  const sizeOf = s => { const m = /^(\d+(?:\.\d+)?)\s*[x×]\s*(\d+(?:\.\d+)?)$/i.exec(String(s || '').trim()); return m ? { w: Number(m[1]), h: Number(m[2]) } : null; };
  const inch = n => `${Number(n)}″`;
  const tierOk = t => Array.isArray(t) && t.length === 4 && t.every(n => Number.isFinite(Number(n)) && Number(n) >= 0) && (Number(t[0]) > 0 || t.slice(1).some(n => Number(n) > 0));
  function types() {
    const s = settings();
    return TYPES.map(t => {
      const rates = (s.rates || {})[t.key] || {};
      const priced = s.qtys.some(q => tierOk(rates[q]));
      const [minIn, maxLong, maxShort] = s.limits[t.key] || [1, 24, 24];
      return { ...t, name: s.names[t.key] || t.name, blurb: s.blurbs[t.key] || t.blurb, rates, priced, off: (s.off || []).includes(t.key),
        sizes: ((s.typeSizes || {})[t.key] || s.sizes), minIn, maxLong, maxShort };
    });
  }
  ctx.stickerTypes = types;

  // The order total at one quantity break's rates (before the % adjustment and minimum).
  function atTier(tier, qty, area, bands) {
    const [fixed, a, b, c] = tier.map(Number), [b1, b2] = bands;
    return fixed + qty / 144 * (a * Math.min(area, b1) + b * Math.max(0, Math.min(area, b2) - b1) + c * Math.max(0, area - b2));
  }
  function rawTotal(t, qty, area, s) {
    const qs = [...s.qtys].sort((x, y) => x - y);
    const at = qs.filter(q => q <= qty && tierOk(t.rates[q])).pop();
    if (at == null) return null;
    let best = atTier(t.rates[at], qty, area, s.bands);
    for (const q of qs) if (q > qty && tierOk(t.rates[q])) best = Math.min(best, atTier(t.rates[q], q, area, s.bands));   // never more than a bigger order
    return best;
  }
  const finish = (raw, s) => r2(Math.max(Number(s.minOrder) || 0, r2(raw * (1 + (Number(s.adjustPct) || 0) / 100))));
  // The price of one sticker line, or { error }. Shaped like a website apparel line so the cart can show both.
  function price(line) {
    const s = settings(), t = types().find(x => x.key === line.type);
    if (!t || t.off) return { error: 'That kind of sticker isn\'t available anymore.' };
    if (!t.priced) return { error: `${t.name} need a quote. Remove it and ask us for one.` };
    const w = Number(line.w), h = Number(line.h), qty = Math.floor(Number(line.qty));
    if (!(w > 0 && h > 0) || Math.round(w * 4) !== w * 4 || Math.round(h * 4) !== h * 4) return { error: 'Enter the size in inches, to the nearest quarter inch.' };
    const long = Math.max(w, h), short = Math.min(w, h);
    if (short < t.minIn || long > t.maxLong || short > t.maxShort) return { error: `${t.name} run from ${inch(t.minIn)} up to ${t.maxLong === t.maxShort ? `${inch(t.maxLong)} on each side` : `${inch(t.maxLong)} × ${inch(t.maxShort)}`}. For other sizes, ask us for a quote.` };
    const minQ = Math.min(...s.qtys);
    if (!(qty >= minQ) || qty > 100000 || String(qty) !== String(Math.floor(Number(line.qty)))) return { error: `The smallest order is ${minQ} stickers.` };
    const raw = rawTotal(t, qty, w * h, s);
    if (raw == null) return { error: `${t.name} at ${qty} need a quote.` };
    const total = finish(raw, s);
    return { kind: 'sticker', type: t, w, h, qty, total, each: r2(total / qty), minimum: total > r2(raw * (1 + (Number(s.adjustPct) || 0) / 100)) + 0.001,
      title: t.name, size: `${inch(w)} × ${inch(h)}`, designs: [], placements: [], item: null };
  }
  ctx.stickerPrice = price;

  // The price list for one size, for the product page (every quantity break, plus whether the minimum applies).
  function table(t, w, h) {
    const s = settings();
    return s.qtys.map(q => { const p = price({ type: t.key, w, h, qty: q }); return p.error ? { qty: q, error: true } : { qty: q, total: p.total, each: p.each, minimum: p.minimum }; });
  }

  // ---------- website pages ----------
  const siteLocals = (req, res, next) => ctx.siteLocals(req, res, next);   // lib/site.js loads after this (its last route is the 404 page)
  app.get('/site/stickers', siteLocals, (req, res) => {
    res.render('site_stickers', { title: 'Stickers', types: types().filter(t => !t.off), s: settings() });
  });
  app.get('/site/stickers/:key', siteLocals, (req, res, next) => {
    const t = types().find(x => x.key === req.params.key && !x.off);
    if (!t) return next();
    const s = settings();
    const sizes = t.sizes.map(sizeOf).filter(Boolean);
    const first = sizes[0] || { w: 3, h: 3 };
    res.render('site_sticker', { title: t.name, t, s, sizes, others: types().filter(x => !x.off && x.key !== t.key),
      init: { key: t.key, qtys: s.qtys, rates: t.rates, bands: s.bands, minOrder: Number(s.minOrder) || 0, adjustPct: Number(s.adjustPct) || 0, minIn: t.minIn, maxLong: t.maxLong, maxShort: t.maxShort, priced: t.priced },
      first, list: t.priced ? table(t, first.w, first.h) : [] });
  });
  // Price check for a custom size or amount (the page also works it out itself; this is the same math).
  app.post('/site/stickers/price', require('express').json({ limit: '4kb' }), (req, res) => {
    const b = req.body || {}, p = price(b);
    if (p.error) return res.json({ error: p.error });
    res.json({ total: p.total, each: p.each, minimum: p.minimum });
  });
  app.post('/site/stickers/add', require('express').json({ limit: '8kb' }), (req, res) => {
    const b = req.body || {}, p = price(b);
    if (p.error) return res.json({ error: p.error });
    const art = String(b.art || '');
    if (!db.prepare("SELECT 1 FROM site_art WHERE token = ? AND kind = 'art'").get(art)) return res.json({ error: 'Upload your artwork first.' });
    const r = ctx.siteCartAdd(req, res, { kind: 'sticker', type: p.type.key, w: p.w, h: p.h, qty: p.qty, art, artName: String(b.artName || '').slice(0, 150),
      notes: String(b.notes || '').trim().slice(0, 500) });
    res.json(r);
  });

  // A small look at the customer's own upload, for their cart (whoever has the random id: the customer).
  app.get('/site/art/:t/thumb', (req, res) => {
    const a = db.prepare("SELECT * FROM site_art WHERE token = ? AND kind = 'art'").get(String(req.params.t));
    if (!a) return res.status(404).end();
    const path = require('path'), file = a.preview_file || (/^image\/(png|jpeg|gif|webp)$/.test(a.mime) ? a.file_name : null);
    if (!file) return res.status(404).end();
    res.set('Cache-Control', 'private, max-age=86400').set('X-Content-Type-Options', 'nosniff');
    res.type(a.preview_file ? 'png' : a.mime).sendFile(path.join(ctx.UPLOAD_DIR, path.basename(file)));
  });

  // ---------- owner: the price table (Website → Stickers) ----------
  const num = v => { const n = Number(String(v ?? '').replace(/[$,\s]/g, '')); return Number.isFinite(n) && n >= 0 ? Math.round(n * 10000) / 10000 : 0; };
  ctx.stickerSettings = settings;
  app.post('/website/stickers', requireLogin, requirePerm('manage_website'), (req, res) => {
    const cur = settings(), b = req.body;
    const qtys = [...new Set(String(b.qtys || '').split(/[,\s]+/).map(x => Math.floor(Number(x))).filter(n => n >= 1 && n <= 100000))].sort((a, c) => a - c).slice(0, 10);
    const sizeList = v => String(v || '').split(/[,;\n]+/).map(x => x.trim().replace(/\s+/g, '').replace('×', 'x').replace(/["″]/g, '')).filter(x => sizeOf(x)).slice(0, 10);
    const sizes = sizeList(b.sizes);
    const rates = {}, names = {}, blurbs = {}, off = [], limits = {}, typeSizes = {};
    for (const t of TYPES) {
      rates[t.key] = {};
      for (const q of (qtys.length ? qtys : cur.qtys)) {
        const tier = [0, 1, 2, 3].map(i => num(b[`rate_${t.key}_${q}_${i}`]));
        if (tierOk(tier)) rates[t.key][q] = tier;
      }
      const nm = String(b[`name_${t.key}`] || '').trim().slice(0, 60); if (nm && nm !== t.name) names[t.key] = nm;
      const bl = String(b[`blurb_${t.key}`] || '').trim().slice(0, 200); if (bl && bl !== t.blurb) blurbs[t.key] = bl;
      if (!b[`on_${t.key}`]) off.push(t.key);
      const lim = [0, 1, 2].map(i => num(b[`lim_${t.key}_${i}`]));
      limits[t.key] = lim[0] > 0 && lim[1] >= lim[0] && lim[2] >= lim[0] ? [Math.min(lim[0], 48), Math.min(lim[1], 120), Math.min(lim[2], lim[1], 120)] : cur.limits[t.key];
      const own = sizeList(b[`sizes_${t.key}`]); if (own.length) typeSizes[t.key] = own;
    }
    const adj = Number(b.adjustPct);
    setSetting('stickers', { ...cur, model: 2, sizes: sizes.length ? sizes : cur.sizes, qtys: qtys.length ? qtys : cur.qtys, rates, names, blurbs, off, limits, typeSizes,
      minOrder: num(b.minOrder), adjustPct: Number.isFinite(adj) ? Math.max(-50, Math.min(200, Math.round(adj * 10) / 10)) : 0 });
    logEvent(null, req.user.name, 'Sticker prices', 'Saved the sticker price table', clientIp(req));
    flash(req, 'ok', 'Sticker prices saved.');
    res.redirect('/website#stickers');
  });
  // Paste rows copied from the pricing sheet's Rates tab: pricing group, from quantity, (to quantity,) fixed charge,
  // then the three rates. "Rectangle/Square/Circle" fills both rectangle and circle. Header and note rows are skipped.
  app.post('/website/stickers/paste', requireLogin, requirePerm('manage_website'), (req, res) => {
    const cur = settings();
    const rows = String(req.body.paste || '').split(/\r?\n/).map(l => l.split(/\t|,(?=(?:[^"]*"[^"]*")*[^"]*$)/).map(c => c.trim().replace(/^"|"$/g, ''))).filter(r => r.some(Boolean));
    const norm = x => String(x).toLowerCase().replace(/[^a-z]/g, '');
    const isNum = x => /^\$?\s*[\d,]*\.?\d+\s*\+?$/.test(String(x).trim());
    const val = x => Number(String(x).replace(/[$,+\s]/g, ''));
    const rates = JSON.parse(JSON.stringify(cur.rates || {})), unknown = new Set(), seenQ = new Set();
    let n = 0;
    for (const r of rows) {
      const nums = r.slice(1).filter(c => c !== '').filter(isNum).map(val);
      if (!r[0] || nums.length < 5 || !isNum(r[1])) continue;                       // headers, notes
      const g = norm(r[0]);
      const words = { 'custom-cut': ['custom', 'diecut'], rectangle: ['rectangle', 'square'], circle: ['circle'], clear: ['clear'], bumper: ['bumper'], transfer: ['transfer'] };
      const keys = types().filter(t => words[t.key].some(w => g.includes(w)) || norm(t.name) === g).map(t => t.key);
      if (!keys.length) { unknown.add(r[0]); continue; }
      const from = Math.floor(nums[0]), tier = nums.length >= 6 ? nums.slice(2, 6) : nums.slice(1, 5);
      if (!(from >= 1) || !tierOk(tier)) continue;
      for (const k of keys) { rates[k] = rates[k] || {}; rates[k][from] = tier.map(x => Math.round(x * 10000) / 10000); }
      seenQ.add(from); n++;
    }
    if (!n) { flash(req, 'err', 'No price rows found. Copy the rows from the Rates tab: pricing group, from quantity, to quantity, fixed charge and the three rates.'); return res.redirect('/website#stickers'); }
    const qtys = [...new Set([...cur.qtys, ...seenQ])].sort((a, b) => a - b).slice(0, 10);
    setSetting('stickers', { ...cur, model: 2, qtys, rates });
    logEvent(null, req.user.name, 'Sticker prices', `Pasted ${n} price row${n === 1 ? '' : 's'}`, clientIp(req));
    flash(req, unknown.size ? 'err' : 'ok', `Pasted ${n} price row${n === 1 ? '' : 's'}.${unknown.size ? ` Didn't recognise: ${[...unknown].join(', ')}.` : ''}`);
    res.redirect('/website#stickers');
  });
  // The current prices as a spreadsheet, laid out like the pricing sheet's Rates tab.
  app.get('/website/stickers.csv', requireLogin, requirePerm('manage_website'), (req, res) => {
    const s = settings(), qs = [...s.qtys].sort((a, b) => a - b);
    const out = [['Sticker', 'From quantity', 'To quantity', 'Fixed charge per order (USD)', `First ${s.bands[0]} sq in (USD/sq ft)`, `Above ${s.bands[0]} to ${s.bands[1]} sq in (USD/sq ft)`, `Above ${s.bands[1]} sq in (USD/sq ft)`].join(',')];
    for (const t of types()) qs.forEach((q, i) => { const r = t.rates[q]; if (r) out.push([`"${t.name}"`, q, qs[i + 1] ? qs[i + 1] - 1 : `${q}+`, ...r].join(',')); });
    res.set('Content-Disposition', 'attachment; filename="sticker-prices.csv"').type('text/csv').send(out.join('\r\n') + '\r\n');
  });
};
