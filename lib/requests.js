// Public "Request a quote" form.
//   /request        - full page, share the link anywhere (Facebook, forums, texts, email)
//   /request/embed  - same form without page chrome, for embedding on your website
// Each submission matches or creates a customer and starts a quote marked "New request".
module.exports = function (app, ctx) {
  const { db, logEvent, getSetting, setSetting, requireLogin, flash, notify, shopInfo, clientIp, localDate,
    UPLOAD_DIR, multer, crypto, path, fs, pricingConfig, validType, Perm } = ctx;

  const PRODUCTS = ['T-shirts', 'Long sleeves', 'Hoodies / sweatshirts', 'Polos', 'Hats', 'Jackets', 'Bags / totes', 'Patches', 'Promo products', 'Stickers', 'Signs / banners', 'Other'];
  const DECORATIONS = ['Screen print', 'Embroidery', 'DTF / heat transfer', 'Laser engraving', 'Not sure, recommend something'];
  const LOCATIONS = ['Front', 'Back', 'Left chest', 'Right chest', 'Left sleeve', 'Right sleeve', 'Back of neck', 'Hat front', 'Other'];
  const ITEMS = 3;
  const formSettings = () => ({
    enabled: true,
    title: 'Request a quote',
    intro: "Tell us what you're looking for and we'll send you a quote, usually within one business day.",
    thanks: "Thanks! We got your request and will get back to you within one business day.",
    ...getSetting('requestForm', {})
  });
  ctx.requestFormSettings = formSettings;

  // ---------- spam protection ----------
  // 1) hidden "website" field that people never fill in; 2) the form must be open at least 3 seconds;
  // 3) at most 5 requests per hour from one internet address.
  const secret = () => ctx.secretKey();
  const stamp = () => { const t = Date.now().toString(); return t + '.' + crypto.createHmac('sha256', secret()).update(t).digest('hex').slice(0, 16); };
  function stampOk(s) {
    const [t, sig] = String(s || '').split('.');
    if (!t || !sig) return false;
    const good = crypto.createHmac('sha256', secret()).update(t).digest('hex').slice(0, 16);
    if (good.length !== sig.length || !crypto.timingSafeEqual(Buffer.from(good), Buffer.from(sig))) return false;
    const age = Date.now() - Number(t);
    return age > 3000 && age < 6 * 60 * 60 * 1000;
  }
  const recent = new Map();
  // Only requests that actually go through count toward the limit.
  function rateOk(ip) {
    const now = Date.now(), list = (recent.get(ip) || []).filter(x => now - x < 3600000);
    recent.set(ip, list);
    return list.length < 5;
  }
  // Whole-shop limits: 40 online requests a day, and none while the disk has under 1 GB free.
  const daily = [];
  function uploadsAllowed() {
    const now = Date.now(); while (daily.length && now - daily[0] > 86400000) daily.shift();
    if (daily.length >= 40) return false;
    try { const s = fs.statfsSync(UPLOAD_DIR); if (s.bavail * s.bsize < 1024 ** 3) return false; } catch {}
    return true;
  }
  const rateRecord2 = ip => { const list = recent.get(ip) || []; list.push(Date.now()); recent.set(ip, list); };

  // ---------- artwork uploads ----------
  const ART = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif', 'image/heic': '.heic',
    'application/pdf': '.pdf', 'image/svg+xml': '.svg', 'application/postscript': '.eps', 'application/illustrator': '.ai',
    'image/vnd.adobe.photoshop': '.psd', 'application/zip': '.zip', 'application/x-zip-compressed': '.zip' };
  const EXT_OK = /\.(png|jpe?g|webp|gif|heic|pdf|svg|eps|ai|psd|zip)$/i;
  const upload = multer({
    storage: multer.diskStorage({
      destination: UPLOAD_DIR,
      filename: (req, file, cb) => {
        const ext = (path.extname(file.originalname).toLowerCase().match(/^\.[a-z0-9]{2,4}$/) || [''])[0] || ART[file.mimetype] || '.bin';
        cb(null, 'request-' + crypto.randomBytes(12).toString('hex') + ext);
      }
    }),
    limits: { fileSize: 10 * 1024 * 1024, files: 3, fields: 120, fieldSize: 20000 },
    fileFilter: (req, file, cb) => cb(null, Boolean(ART[file.mimetype]) || EXT_OK.test(file.originalname))
  });

  const clean = (v, max = 200) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
  const cleanText = (v, max = 3000) => String(v ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim().slice(0, max);
  const digits = s => String(s || '').replace(/\D/g, '').slice(-10);

  function render(res, embed, extra) {
    const s = formSettings();
    const req = res.req;
    const schema = ctx.aiSchemaJson ? JSON.stringify(ctx.aiSchemaJson(req)).replace(/</g, '\\u003c') : null;
    res.render('request_form', { title: s.title, s, embed, schema, base: `${req.protocol}://${req.get('host')}`, PRODUCTS, DECORATIONS, LOCATIONS, ITEMS, stamp: stamp(), form: {}, error: null, done: false, minDate: localDate(), needAvail: ctx.dateAvailability([]), ...extra });
  }

  // Save a request (from the website form or an AI assistant). files: [{ filename, originalname, mimetype, size }] already in UPLOAD_DIR.
  // Returns { qid, number, statusCode }.
  function saveRequest(req, info, files, via) {
    const { name, email, phone } = info;
    const found = ctx.findOrAddPerson({ name, email, phone, company: info.company, notes: `Added from ${via}.` });
    let c = found.customer;
    const isNew = found.isNew;
    if (!isNew) {
      // An archived customer asking for a new quote is active again.
      if (c.archived_at && ctx.restoreCustomer) { ctx.restoreCustomer(req, c.id, 'sent a quote request'); c = db.prepare('SELECT * FROM customers WHERE id = ?').get(c.id); }
      if (info.company) db.prepare("UPDATE customers SET company = COALESCE(NULLIF(company, ''), ?) WHERE id = ?").run(info.company, c.id);
    }
    const type = validType(c.price_type);
    const number = (db.prepare('SELECT MAX(number) AS n FROM quotes').get().n || 1000) + 1;
    const title = [info.quantity, info.products.join(', ') || 'Quote request'].filter(Boolean).join(' · ').slice(0, 120);
    const statusCode = crypto.randomBytes(9).toString('base64url');
    const notes = [info.details, info.artwork_url ? `Artwork link: ${info.artwork_url}` : ''].filter(Boolean).join('\n\n') || null;
    const q = db.prepare(`INSERT INTO quotes (number, customer_id, title, status, public_token, tax_rate, price_type, pricing, due_date, request_info, notes, status_code)
      VALUES (?, ?, ?, 'request', ?, ?, ?, ?, ?, ?, ?, ?)`).run(number, c.id, title, crypto.randomBytes(18).toString('base64url'),
      c.tax_exempt ? 0 : (shopInfo().defaultTaxRate || 0), type, JSON.stringify(pricingConfig(type)), info.needed_by, JSON.stringify(info), notes, statusCode);
    const qid = Number(q.lastInsertRowid);
    if (found.contact) db.prepare('UPDATE quotes SET contact_id = ? WHERE id = ?').run(found.contact.id, qid);
    const same = ctx.sameCompanyNote(found.sameCompany, name);
    if (same) ctx.logEvent(qid, 'System', 'Check the customer', same, null);
    for (const f of files) {
      db.prepare('INSERT INTO request_files (quote_id, file_name, original_name, mime, size) VALUES (?, ?, ?, ?, ?)')
        .run(qid, f.filename, clean(ctx.fixFileName(f.originalname), 200), f.mimetype, f.size);
    }
    logEvent(qid, `Customer: ${name}`, via === 'an AI assistant' ? 'Sent a quote request through an AI assistant' : 'Submitted a quote request online',
      `${isNew ? 'New customer' : 'Existing customer matched'}${files.length ? `, ${files.length} artwork file${files.length > 1 ? 's' : ''}` : ''}`, clientIp(req));
    // Notify everyone whose position can work on quotes.
    const m = Perm.matrix();
    const ids = db.prepare('SELECT id, position FROM users WHERE active = 1').all().filter(u => (m[u.position] || []).includes('edit_quotes')).map(u => u.id);
    daily.push(Date.now());
    notify(ids, `New quote request #${number} from ${name}${info.company ? ' (' + info.company + ')' : ''}${via === 'an AI assistant' ? ' via AI assistant' : ''}: ${title}`, `/quotes/${qid}`);
    return { qid, number, statusCode };
  }
  ctx.saveRequest = saveRequest;
  ctx.requestCapacityOk = uploadsAllowed;
  ctx.requestLists = { PRODUCTS, DECORATIONS, LOCATIONS, ART, EXT_OK };
  ctx.requestFormSettingsFn = formSettings;

  // Pages that may be shown inside your website (everything else refuses to be framed).
  // A website product page links here with ?style=…&color=… to fill in the first item.
  const prefill = q => {
    const f = {};
    const style = String(q.style || '').trim().slice(0, 80), color = String(q.color || '').trim().slice(0, 60);
    if (style) f.item1_style = style;
    if (color) f.item1_color = color;
    return f;
  };
  app.get('/request', (req, res) => render(res, false, { form: prefill(req.query) }));
  app.get('/request/embed', (req, res) => render(res, true));

  app.post(['/request', '/request/embed'], (req, res) => {
    const embed = req.path.endsWith('/embed');
    const s = formSettings();
    if (!s.enabled) return render(res, embed, { error: 'Online requests are turned off right now. Please call or email us.' });
    // Check the hourly limit and free disk space before accepting any files.
    if (!rateOk(clientIp(req))) return render(res, embed, { error: 'Too many requests from this connection. Please try again later or call us.' });
    if (!uploadsAllowed()) return render(res, embed, { error: 'We can\'t take online requests right now. Please call or email us.' });
    upload.array('artwork', 3)(req, res, err => {
      const files = req.files || [];
      const discard = () => files.forEach(f => fs.rm(f.path, { force: true }, () => {}));
      const b = req.body || {};
      const form = { ...b, products: [].concat(b.products || []), decorations: [].concat(b.decorations || []), locations: [].concat(b.locations || []) };
      // Up to 3 items: what, color, style, and sizes (or a description of sizes).
      const items = [];
      for (let i = 1; i <= ITEMS; i++) {
        const product = PRODUCTS.includes(b[`item${i}_product`]) ? b[`item${i}_product`] : '';
        const it = { product, color: clean(b[`item${i}_color`], 60), style: clean(b[`item${i}_style`], 60) };
        if (it.product || it.color || it.style) items.push(it);
      }
      if (err) { discard(); return render(res, embed, { form, error: err.code === 'LIMIT_FILE_SIZE' ? 'Each file must be under 10 MB.' : 'Up to 3 artwork files, please.' }); }
      // Bots: pretend success, save nothing.
      if (b.website || !stampOk(b.ts)) { discard(); return render(res, embed, { done: true, name: '' }); }
      if (!rateOk(clientIp(req))) { discard(); return render(res, embed, { form, error: 'Too many requests from this connection. Please try again later or call us.' }); }

      const name = clean(b.name, 120), email = clean(b.email, 160).toLowerCase(), phone = clean(b.phone, 40);
      const missing = !name ? 'your name' : (!email && !phone ? 'an email or phone number' : (!cleanText(b.details) && !items.length && !form.products.length ? 'what you\'re looking for' : null));
      if (missing) { discard(); return render(res, embed, { form, error: `Please add ${missing}.` }); }
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { discard(); return render(res, embed, { form, error: 'That email address doesn\'t look right.' }); }
      // Quantity: a number of pieces (words like "about 50" are fine, "-5" isn't).
      const qtyText = String(b.quantity || '').trim();
      if (qtyText && (!/\d/.test(qtyText) || /-\s*\d/.test(qtyText) || /^\D*0+\D*$/.test(qtyText))) { discard(); return render(res, embed, { form, error: 'Enter how many pieces you need, like 48.' }); }
      // Texts and calls need a phone number.
      if (/text|call|phone/i.test(String(b.contact || '')) && !phone) { discard(); return render(res, embed, { form, error: 'Add your phone number so we can text or call you, or choose email.' }); }

      const info = {
        name, company: clean(b.company, 160), email, phone, contact: clean(b.contact, 20),
        items,
        products: [...new Set([...items.map(it => it.product).filter(Boolean), ...form.products.map(p => clean(p, 60)).filter(p => PRODUCTS.includes(p))])],
        locations: form.locations.map(l => clean(l, 40)).filter(l => LOCATIONS.includes(l)),
        design_colors: clean(b.design_colors, 120),
        decorations: form.decorations.map(d => clean(d, 60)).filter(d => DECORATIONS.includes(d)),
        quantity: clean(b.quantity, 40), needed_by: /^\d{4}-\d{2}-\d{2}$/.test(b.needed_by || '') ? b.needed_by : null,
        details: cleanText(b.details), source: clean(b.source, 120), page: embed ? 'website embed' : 'request link',
        submitted_at: new Date().toISOString(), ip: clientIp(req)
      };

      if (info.needed_by) {
        const prob = ctx.needByProblem(info.needed_by, []);
        if (prob) { discard(); return render(res, embed, { form, error: `${prob} If you need it sooner, say so in the details and we'll see what we can do.` }); }
      }
      saveRequest(req, info, files, 'the online quote request form');
      rateRecord2(clientIp(req));
      render(res, embed, { done: true, name: name.split(' ')[0] });
    });
  });

  // ---------- staff: artwork downloads ----------
  // All of a quote's artwork in one zip file.
  app.get('/files/requests/quote/:qid(\\d+).zip', requireLogin, (req, res) => {
    const q = db.prepare('SELECT id, number FROM quotes WHERE id = ?').get(Number(req.params.qid));
    if (!q) return res.sendStatus(404);
    const files = db.prepare('SELECT * FROM request_files WHERE quote_id = ? ORDER BY id').all(q.id);
    const used = new Set(), entries = [];
    for (const f of files) {
      let buf; try { buf = fs.readFileSync(path.join(UPLOAD_DIR, path.basename(f.file_name))); } catch { continue; }
      let name = String(f.original_name || 'artwork').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 150) || 'artwork';
      for (let n = 2; used.has(name.toLowerCase()); n++) name = name.replace(/( \(\d+\))?(\.[^.]*)?$/, (m, a, ext) => ` (${n})${ext || ''}`);
      used.add(name.toLowerCase());
      entries.push({ name, data: buf });
    }
    if (!entries.length) return res.status(404).send('No artwork files.');
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="artwork-${q.number}.zip"`);
    res.send(ctx.makeZip(entries));
  });
  // A picture of a vector logo (made in the customer's browser), for looking at only.
  app.get('/files/requests/:id(\\d+)/preview', requireLogin, (req, res) => {
    const f = db.prepare('SELECT preview_file FROM request_files WHERE id = ?').get(Number(req.params.id));
    if (!f || !f.preview_file) return res.sendStatus(404);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.type('png').sendFile(path.join(UPLOAD_DIR, path.basename(f.preview_file)));
  });
  app.get('/files/requests/:id', requireLogin, (req, res) => {
    const f = db.prepare('SELECT * FROM request_files WHERE id = ?').get(Number(req.params.id));
    if (!f) return res.sendStatus(404);
    const safeName = String(f.original_name || 'artwork').replace(/[^\w.\- ]/g, '_');
    const viewable = ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'application/pdf'].includes(f.mime) && req.query.view;
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Type', viewable ? f.mime : 'application/octet-stream');
    res.setHeader('Content-Disposition', `${viewable ? 'inline' : 'attachment'}; filename="${safeName}"`);
    res.sendFile(path.join(UPLOAD_DIR, f.file_name));
  });
  ctx.requestFilesFor = id => db.prepare('SELECT * FROM request_files WHERE quote_id = ? ORDER BY id').all(id);

  // ---------- staff: share & embed page ----------
  app.get('/share-form', requireLogin, (req, res) => {
    const base = ctx.publicBase ? ctx.publicBase(req) : `${req.protocol}://${req.get('host')}`;
    const count = db.prepare("SELECT COUNT(*) AS n FROM quotes WHERE request_info IS NOT NULL AND created_at >= datetime('now', '-30 days')").get().n;
    res.render('share_form', { title: 'Quote request form', s: formSettings(), base, count, isLocal: /localhost|127\.0\.0\.1/.test(base) });
  });
  app.post('/share-form', requireLogin, (req, res) => {
    setSetting('requestForm', {
      enabled: Boolean(req.body.enabled),
      title: clean(req.body.title, 80) || 'Request a quote',
      intro: cleanText(req.body.intro, 600),
      thanks: cleanText(req.body.thanks, 400) || 'Thanks! We got your request.'
    });
    flash(req, 'ok', 'Request form saved.');
    res.redirect('/share-form');
  });
};
