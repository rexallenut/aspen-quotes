// Stickers on the website (16.6): six kinds (custom cut, rectangle/square, circle, clear, bumper, transfer), set sizes
// (2×2 … 5×5) or a custom size, and quantities 25 … 1000 (or another amount). Every price comes from one table the
// owner keeps on Website → Stickers: dollars per square foot, for each kind and each quantity break.
//   price = width × height ÷ 144 (square feet per sticker) × quantity × rate for that kind at that quantity break
// (an amount between breaks uses the break below it), and never less than the minimum order.
// Sticker lines go in the same cart and checkout as apparel, and become a charge line on the order's quote.
module.exports = function (app, ctx) {
  const { db, getSetting, setSetting, requireLogin, requirePerm, flash, logEvent, clientIp } = ctx;
  const r2 = n => Math.round(n * 100) / 100;
  const TYPES = [
    { key: 'custom-cut', name: 'Custom cut stickers', blurb: 'Cut right around the shape of your design.' },
    { key: 'rectangle', name: 'Rectangle / square stickers', blurb: 'Clean edges with rounded corners.' },
    { key: 'circle', name: 'Circle stickers', blurb: 'Perfectly round. Great for logos and seals.' },
    { key: 'clear', name: 'Clear stickers', blurb: 'Printed on clear vinyl, so the surface shows through.' },
    { key: 'bumper', name: 'Bumper stickers', blurb: 'Tough outdoor vinyl for cars, coolers and gear.' },
    { key: 'transfer', name: 'Transfer stickers', blurb: 'Cut vinyl lettering and logos applied with transfer tape. No background.' }
  ];
  const DEFAULTS = { sizes: ['2x2', '3x3', '4x4', '5x5'], qtys: [25, 50, 100, 250, 500, 1000], rates: {}, names: {}, blurbs: {}, off: [], minOrder: 0, minIn: 1, maxIn: 24 };
  const settings = () => ({ ...DEFAULTS, ...(getSetting('stickers', {}) || {}) });
  const sizeOf = s => { const m = /^(\d+(?:\.\d+)?)\s*[x×]\s*(\d+(?:\.\d+)?)$/i.exec(String(s || '').trim()); return m ? { w: Number(m[1]), h: Number(m[2]) } : null; };
  const inch = n => `${Number(n)}″`;
  function types() {
    const s = settings();
    return TYPES.map(t => {
      const rates = s.rates[t.key] || {};
      const priced = s.qtys.some(q => Number(rates[q]) > 0);
      return { ...t, name: s.names[t.key] || t.name, blurb: s.blurbs[t.key] || t.blurb, rates, priced, off: (s.off || []).includes(t.key) };
    });
  }
  ctx.stickerTypes = types;

  // Dollars per square foot for this kind at this quantity (the break at or below it).
  function rateFor(t, qty, s) {
    let rate = 0;
    for (const q of [...s.qtys].sort((a, b) => a - b)) if (qty >= q && Number(t.rates[q]) > 0) rate = Number(t.rates[q]);
    return rate;
  }
  // The price of one sticker line, or { error }. Shaped like a website apparel line so the cart can show both.
  function price(line) {
    const s = settings(), t = types().find(x => x.key === line.type);
    if (!t || t.off) return { error: 'That kind of sticker isn\'t available anymore.' };
    if (!t.priced) return { error: `${t.name} need a quote. Remove it and ask us for one.` };
    const w = Number(line.w), h = Number(line.h), qty = Math.floor(Number(line.qty));
    const lo = Number(s.minIn) || 1, hi = Number(s.maxIn) || 24;
    if (!(w > 0 && h > 0) || Math.round(w * 4) !== w * 4 || Math.round(h * 4) !== h * 4) return { error: 'Enter the size in inches, to the nearest quarter inch.' };
    if (w < lo || h < lo || w > hi || h > hi) return { error: `Sticker sizes run from ${inch(lo)} to ${inch(hi)} on each side. For bigger, ask us for a quote.` };
    const minQ = Math.min(...s.qtys);
    if (!(qty >= minQ) || qty > 100000 || String(qty) !== String(Math.floor(Number(line.qty)))) return { error: `The smallest order is ${minQ} stickers.` };
    const rate = rateFor(t, qty, s);
    if (!rate) return { error: `${t.name} at ${qty} need a quote.` };
    const sqft = w * h / 144;
    const total = r2(Math.max(Number(s.minOrder) || 0, sqft * qty * rate));
    return { kind: 'sticker', type: t, w, h, qty, total, each: r2(total / qty), rate, sqft, minimum: total > r2(sqft * qty * rate),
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
    const sizes = s.sizes.map(sizeOf).filter(Boolean);
    const first = sizes[0] || { w: 3, h: 3 };
    res.render('site_sticker', { title: t.name, t, s, sizes, others: types().filter(x => !x.off && x.key !== t.key),
      init: { key: t.key, qtys: s.qtys, rates: t.rates, minOrder: Number(s.minOrder) || 0, minIn: Number(s.minIn) || 1, maxIn: Number(s.maxIn) || 24, priced: t.priced },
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
    const sizes = String(b.sizes || '').split(/[,;\n]+/).map(x => x.trim().replace(/\s+/g, '').replace('×', 'x').replace(/["″]/g, '')).filter(x => sizeOf(x)).slice(0, 10);
    const rates = {}, names = {}, blurbs = {}, off = [];
    for (const t of TYPES) {
      rates[t.key] = {};
      for (const q of (qtys.length ? qtys : cur.qtys)) { const v = num(b[`rate_${t.key}_${q}`]); if (v > 0) rates[t.key][q] = v; }
      const nm = String(b[`name_${t.key}`] || '').trim().slice(0, 60); if (nm && nm !== t.name) names[t.key] = nm;
      const bl = String(b[`blurb_${t.key}`] || '').trim().slice(0, 200); if (bl && bl !== t.blurb) blurbs[t.key] = bl;
      if (!b[`on_${t.key}`]) off.push(t.key);
    }
    const minIn = Math.max(0.25, Math.min(48, num(b.minIn) || 1)), maxIn = Math.max(minIn, Math.min(96, num(b.maxIn) || 24));
    setSetting('stickers', { sizes: sizes.length ? sizes : cur.sizes, qtys: qtys.length ? qtys : cur.qtys, rates, names, blurbs, off, minOrder: num(b.minOrder), minIn, maxIn });
    logEvent(null, req.user.name, 'Sticker prices', 'Saved the sticker price table', clientIp(req));
    flash(req, 'ok', 'Sticker prices saved.');
    res.redirect('/website#stickers');
  });
  // Paste from a spreadsheet: a header row of quantities, then one row per kind of sticker (name or key first).
  app.post('/website/stickers/paste', requireLogin, requirePerm('manage_website'), (req, res) => {
    const cur = settings();
    const rows = String(req.body.paste || '').split(/\r?\n/).map(l => l.split(/\t|,(?=(?:[^"]*"[^"]*")*[^"]*$)/).map(c => c.trim().replace(/^"|"$/g, ''))).filter(r => r.some(Boolean));
    if (rows.length < 2) { flash(req, 'err', 'Paste a header row of quantities and at least one row of prices.'); return res.redirect('/website#stickers'); }
    const head = rows[0].slice(1).map(x => Math.floor(Number(String(x).replace(/[^\d.]/g, ''))));
    if (!head.length || head.some(n => !(n >= 1))) { flash(req, 'err', 'The first row should be the quantities, e.g. "Sticker, 25, 50, 100, 250, 500, 1000".'); return res.redirect('/website#stickers'); }
    const norm = x => String(x).toLowerCase().replace(/[^a-z]/g, '');
    const rates = { ...cur.rates }, unknown = [];
    let n = 0;
    for (const r of rows.slice(1)) {
      const t = types().find(x => [x.key, x.name, TYPES.find(y => y.key === x.key).name].some(k => norm(k) === norm(r[0]) || norm(k).startsWith(norm(r[0])) && norm(r[0]).length >= 4));
      if (!t) { unknown.push(r[0]); continue; }
      rates[t.key] = {};
      head.forEach((q, i) => { const v = num(r[i + 1]); if (v > 0) rates[t.key][q] = v; });
      n++;
    }
    setSetting('stickers', { ...cur, qtys: [...new Set(head)].sort((a, b) => a - b), rates });
    logEvent(null, req.user.name, 'Sticker prices', `Pasted prices for ${n} kind${n === 1 ? '' : 's'} of sticker`, clientIp(req));
    flash(req, unknown.length ? 'err' : 'ok', `Prices pasted for ${n} kind${n === 1 ? '' : 's'} of sticker.${unknown.length ? ` Didn't recognise: ${unknown.join(', ')}.` : ''}`);
    res.redirect('/website#stickers');
  });
  // A spreadsheet to fill in (opens in Excel or Google Sheets).
  app.get('/website/stickers.csv', requireLogin, requirePerm('manage_website'), (req, res) => {
    const s = settings();
    const out = [['Sticker (dollars per square foot)', ...s.qtys].join(','), ...types().map(t => [`"${t.name}"`, ...s.qtys.map(q => t.rates[q] || '')].join(','))].join('\r\n');
    res.set('Content-Disposition', 'attachment; filename="sticker-prices.csv"').type('text/csv').send(out + '\r\n');
  });
};
