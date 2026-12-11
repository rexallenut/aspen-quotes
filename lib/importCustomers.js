// Import customers from a spreadsheet (.csv): Printavo's customer export, or any list with
// columns like Name, Company, Email, Phone, Address. Shows a preview first; nothing is saved
// until you confirm. Customers whose email or phone already exists are skipped.
module.exports = function (app, ctx) {
  const { db, requirePerm, flash, multer, crypto, Pricing } = ctx;
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1 } });
  const pending = new Map();           // token -> { rows, expires, userId, fileName }

  // RFC 4180 CSV parsing: quoted fields, commas and line breaks inside quotes, doubled quotes.
  function parseCsv(text) {
    text = text.replace(/^﻿/, '');
    const rows = []; let row = [], field = '', q = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) {
        if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else q = false; }
        else field += c;
      } else if (c === '"') q = true;
      else if (c === ',') { row.push(field); field = ''; }
      else if (c === '\n' || c === '\r') {
        if (c === '\r' && text[i + 1] === '\n') i++;
        row.push(field); field = ''; if (row.some(v => v.trim() !== '')) rows.push(row); row = [];
      } else field += c;
    }
    row.push(field); if (row.some(v => v.trim() !== '')) rows.push(row);
    return rows;
  }

  // Which of our fields each spreadsheet column fills. Printavo's headers are listed first.
  const ALIASES = {
    first: ['first name', 'firstname', 'first', 'contact first name'],
    last: ['last name', 'lastname', 'last', 'contact last name'],
    name: ['name', 'full name', 'contact', 'contact name', 'customer name', 'customer'],
    company: ['company', 'company name', 'organization', 'organisation', 'business', 'business name', 'team'],
    email: ['email', 'e-mail', 'email address', 'contact email'],
    phone: ['phone', 'phone number', 'mobile', 'cell', 'mobile phone', 'telephone', 'contact phone'],
    address: ['full billing address', 'address', 'billing address', 'full address', 'mailing address'],
    a1: ['billing address - address 1', 'address 1', 'address line 1', 'street'],
    a2: ['billing address - address 2', 'address 2', 'address line 2'],
    city: ['billing address - city', 'city'],
    state: ['billing address - state', 'state', 'province'],
    zip: ['billing address - zip', 'zip', 'zip code', 'postal code', 'postcode'],
    exempt: ['tax exempt?', 'tax exempt', 'exempt'],
    resale: ['tax resale no.', 'resale number', 'tax id', 'resale no', 'resale #'],
    extId: ['customer id', 'id'],
    notes: ['notes', 'note', 'comments']
  };
  function mapHeaders(headers) {
    const norm = headers.map(h => String(h || '').trim().toLowerCase());
    const map = {};
    for (const [field, names] of Object.entries(ALIASES)) {
      const idx = names.map(n => norm.indexOf(n)).find(i => i >= 0);
      if (idx !== undefined && idx >= 0) map[field] = idx;
    }
    return map;
  }
  const yes = v => /^(y|yes|true|1|x|exempt)$/i.test(String(v || '').trim());
  const digits = s => String(s || '').replace(/\D/g, '').slice(-10);
  const clean = (v, n = 200) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
  // Spreadsheets run anything starting with = + - @ as a formula; strip those so a later export stays safe.
  const safe = v => clean(v).replace(/^[=+\-@\t]+/, '');

  function toCustomer(r, m) {
    const g = f => (m[f] !== undefined ? r[m[f]] : '');
    const first = safe(g('first')), last = safe(g('last'));
    const company = safe(g('company'), 160);
    let name = safe([first, last].filter(Boolean).join(' ') || g('name'), 120);
    if (!name) name = company;
    const email = clean(g('email'), 160).toLowerCase();
    const phone = clean(g('phone'), 40);
    const lines = v => String(v ?? '').split(/\r?\n/).map(x => safe(x)).filter(Boolean);
    let address = lines(g('address')).join('\n').slice(0, 400);
    if (!address) {
      const cityLine = [clean(g('city')), [clean(g('state')), clean(g('zip'))].filter(Boolean).join(' ')].filter(Boolean).join(', ');
      address = [safe(g('a1')), safe(g('a2')), cityLine].filter(Boolean).join('\n');
    }
    const notes = [
      g('resale') && `Tax resale #: ${clean(g('resale'), 60)}`,
      g('notes') && safe(g('notes'), 500),
      g('extId') && `Imported (old customer ID ${clean(g('extId'), 40)})`
    ].filter(Boolean).join('\n');
    return { name, company: company || null, email: email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null, phone: phone || null,
      address: address || null, tax_exempt: yes(g('exempt')) ? 1 : 0, notes: notes || null };
  }

  function classify(customers) {
    const existing = db.prepare('SELECT email, phone FROM customers').all();
    const emails = new Set(existing.map(c => (c.email || '').toLowerCase()).filter(Boolean));
    const phones = new Set(existing.map(c => digits(c.phone)).filter(p => p.length >= 7));
    const seenE = new Set(), seenP = new Set();
    return customers.map(c => {
      let status = 'new', why = '';
      if (!c.name) { status = 'skip'; why = 'No name or company'; }
      else if (c.email && (emails.has(c.email) || seenE.has(c.email))) { status = 'skip'; why = emails.has(c.email) ? 'Email already in the app' : 'Repeated in this file'; }
      else if (digits(c.phone).length >= 7 && (phones.has(digits(c.phone)) || seenP.has(digits(c.phone)))) { status = 'skip'; why = phones.has(digits(c.phone)) ? 'Phone already in the app' : 'Repeated in this file'; }
      if (status === 'new') { if (c.email) seenE.add(c.email); if (digits(c.phone).length >= 7) seenP.add(digits(c.phone)); }
      return { ...c, status, why };
    });
  }

  app.get('/customers/import', requirePerm('manage_settings'), (req, res) => res.render('customer_import', { title: 'Import customers', preview: null }));

  app.post('/customers/import/preview', requirePerm('manage_settings'), (req, res) => {
    upload.single('file')(req, res, err => {
      if (err || !req.file) { flash(req, 'err', err && err.code === 'LIMIT_FILE_SIZE' ? 'That file is over 10 MB.' : 'Choose a .csv file.'); return res.redirect('/customers/import'); }
      const rows = parseCsv(req.file.buffer.toString('utf8'));
      if (rows.length < 2) { flash(req, 'err', 'That file has no customers in it.'); return res.redirect('/customers/import'); }
      const headers = rows[0], m = mapHeaders(headers);
      if (m.first === undefined && m.name === undefined && m.company === undefined) {
        flash(req, 'err', `Couldn't find a Name or Company column. The columns found were: ${headers.slice(0, 12).join(', ')}`);
        return res.redirect('/customers/import');
      }
      if (rows.length > 20001) { flash(req, 'err', 'That file has more than 20,000 rows. Split it into smaller files.'); return res.redirect('/customers/import'); }
      const list = classify(rows.slice(1).map(r => toCustomer(r, m)));
      const token = crypto.randomBytes(16).toString('hex');
      for (const [k, v] of pending) if (v.expires < Date.now()) pending.delete(k);
      pending.set(token, { rows: list, expires: Date.now() + 30 * 60 * 1000, userId: req.user.id, fileName: String(req.file.originalname || '').slice(0, 100) });
      const matched = Object.keys(m).map(k => ({ field: k, header: headers[m[k]] }));
      res.render('customer_import', { title: 'Import customers', preview: { token, list, matched, fileName: req.file.originalname,
        newCount: list.filter(c => c.status === 'new').length, skipCount: list.filter(c => c.status === 'skip').length } });
    });
  });

  app.post('/customers/import/confirm', requirePerm('manage_settings'), (req, res) => {
    const job = pending.get(String(req.body.token || ''));
    if (!job || job.userId !== req.user.id || job.expires < Date.now()) { flash(req, 'err', 'That preview expired. Upload the file again.'); return res.redirect('/customers/import'); }
    pending.delete(String(req.body.token));
    const type = Pricing.PRICE_TYPES.some(t => t.id === req.body.price_type) ? req.body.price_type : 'retail';
    const again = classify(job.rows.filter(c => c.status === 'new'));       // re-check in case something changed
    const ins = db.prepare('INSERT INTO customers (name, company, email, phone, address, tax_exempt, price_type, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    let added = 0;
    db.exec('BEGIN');
    try {
      for (const c of again) if (c.status === 'new') { ins.run(c.name, c.company, c.email, c.phone, c.address, c.tax_exempt, type, c.notes); added++; }
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); console.error(e); flash(req, 'err', 'The import failed and nothing was saved: ' + e.message); return res.redirect('/customers/import'); }
    flash(req, 'ok', `Imported ${added} customer${added === 1 ? '' : 's'} as ${Pricing.PRICE_TYPES.find(t => t.id === type).name}. ${job.rows.length - added} skipped.`);
    res.redirect('/customers');
  });

  ctx._csv = { parseCsv, mapHeaders, toCustomer };
};
