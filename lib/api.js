// API for other software (version 1). JSON over HTTPS.
//
// - The owner makes keys on Admin -> API keys. A key is shown once; only a scrambled (SHA-256) copy is stored.
// - Each key works at the level of a position (Sales by default) and uses that position's permissions from
//   Admin -> Positions & permissions, so a Sales key can do what a salesperson can and nothing more.
// - Keys can be limited to certain internet addresses, are rate limited, and can be turned off instantly.
// - Everything a key changes is recorded in the quote's activity history as "<key name> (API)".
// - Quotes made here go through the same checks and the same pricing as quotes made on screen.
const crypto = require('crypto');
const net = require('net');
const express = require('express');

module.exports = function (app, ctx) {
  const { db, Perm, Pricing, requireLogin, requirePerm, flash, logEvent, loadQuote, saveTotal, isLocked, quoteConfig,
    designFromBody, itemFromBody, productFromBody, customerFromBody, designIdsFor, pricingConfig, validType, typeName,
    shopInfo, clientIp, parse, notify, ownerIds, UPLOAD_DIR, path, fs } = ctx;

  const KEY_RE = /^abw_[A-Za-z0-9_-]{40,60}$/;
  const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
  const API_POSITIONS = ['sales', 'design', 'production', 'dept_manager', 'manager'];
  const normIp = ip => String(ip || '').replace(/^::ffff:/, '');

  // ---------- errors ----------
  class ApiError extends Error { constructor(status, message, extra) { super(message); this.status = status; this.extra = extra; } }
  const bad = (msg, extra) => new ApiError(400, msg, extra);

  // ---------- key check, per request ----------
  const hits = new Map();          // key id -> { start, n } (rate limit: 120 a minute)
  function ipAllowed(key, ip) {
    if (!key.allowed_ips) return true;
    const list = new net.BlockList();
    for (const raw of key.allowed_ips.split(/[\s,]+/).filter(Boolean)) {
      const [addr, bits] = raw.split('/'); const type = net.isIPv6(addr) ? 'ipv6' : 'ipv4';
      try { bits ? list.addSubnet(addr, Number(bits), type) : list.addAddress(addr, type); } catch {}
    }
    try { return list.check(ip, net.isIPv6(ip) ? 'ipv6' : 'ipv4'); } catch { return false; }
  }
  function authenticate(req) {
    const h = String(req.get('authorization') || '');
    const raw = h.startsWith('Bearer ') ? h.slice(7).trim() : String(req.get('x-api-key') || '').trim();
    if (!raw) throw new ApiError(401, 'Missing API key. Send it as: Authorization: Bearer <key>');
    if (!KEY_RE.test(raw)) throw new ApiError(401, 'That API key isn\'t valid.');
    const key = db.prepare('SELECT * FROM api_keys WHERE key_hash = ?').get(sha(raw));
    if (!key || key.revoked_at) throw new ApiError(401, 'That API key isn\'t valid or has been turned off.');
    const ip = normIp(req.ip);
    if (!ipAllowed(key, ip)) throw new ApiError(403, `This key can't be used from ${ip}.`);
    const now = Date.now();
    let w = hits.get(key.id);
    if (!w || now - w.start >= 60000) { w = { start: now, n: 0 }; hits.set(key.id, w); }
    if (++w.n > 120) throw new ApiError(429, 'Too many requests. Limit is 120 a minute per key.');
    db.prepare("UPDATE api_keys SET last_used_at = datetime('now'), last_used_ip = ?, use_count = use_count + 1 WHERE id = ?").run(ip, key.id);
    const perms = new Set(Perm.matrix()[key.position] || []);
    req.apiKey = key;
    req.user = { id: null, name: `${key.name} (API)`, position: key.position, api: true };
    req.can = (...any) => any.some(p => perms.has(p));
  }
  const need = (req, ...perms) => { if (!req.can(...perms)) throw new ApiError(403, `This key's access level (${Perm.positionName(req.apiKey.position)}) can't do that.`); };

  // ---------- shaping data for output ----------
  const base = req => (ctx.publicBase ? ctx.publicBase(req) : `${req.protocol}://${req.get('host')}`);
  // Positions that can't see quotes (e.g. Production) get only what the work order shows.
  function customerOut(c, req) {
    if (c && req && !req.can('view_quotes')) return { id: c.id, name: c.name, company: c.company, phone: c.phone };
    return c && { id: c.id, name: c.name, company: c.company, email: c.email, phone: c.phone, address: c.address,
      price_type: c.price_type, tax_exempt: !!c.tax_exempt, notes: c.notes, created_at: c.created_at };
  }
  function quoteOut(req, data) {
    const { q, customer, items, designs, charges, priced, totals, config } = data;
    const prices = req.can('see_prices');
    const money = v => (prices ? v : undefined);
    const methodById = id => config.methods.find(m => m.id === id) || {};
    return {
      id: q.id, number: q.number, stage: q.stage, status: q.status, title: q.title,
      customer: customerOut(customer, req), price_type: q.price_type, price_type_name: typeName(q.price_type),
      in_hands_date: q.due_date, notes: q.notes, locked: isLocked(q),
      // The customer's page shows every price, so only for keys that can see prices and quotes.
      customer_link: req.can('see_prices') && req.can('view_quotes') ? `${base(req)}/q/${q.public_token}` : undefined, app_link: `${base(req)}/quotes/${q.id}`,
      designs: designs.map(d => {
        const pd = priced.designs[d.id] || {}, m = methodById(d.methodId);
        return { id: d.id, name: d.name, location: d.location, method: d.methodId, method_name: m.name,
          level: d.levelIndex, level_label: (m.levels || [])[d.levelIndex], screens: d.screens || undefined, adders: d.adderIds,
          setup_waived: !!d.waiveSetup, extra_each: money(d.extraEach), notes: d.notes, pieces: pd.qty,
          price_each: money(pd.each), setup_fee: money(pd.setup), setup_waived_reason: pd.setupWaived || undefined, warnings: pd.warnings };
      }),
      garments: items.filter(i => i.kind !== 'product').map(i => {
        const p = priced.items[i.id] || {};
        return { id: i.id, description: i.description, style: i.style, color: i.color, supplier: i.supplier,
          blank_cost: money(i.blankCost), sizes: i.sizes, design_ids: i.designIds, pieces: p.totalQty,
          price_by_size: prices ? (p.sizeLines || []).map(l => ({ size: l.size, qty: l.qty, each: l.unit, total: l.total })) : undefined,
          total: money(p.total), warnings: p.warnings };
      }),
      promo_products: items.filter(i => i.kind === 'product').map(i => {
        const p = priced.items[i.id] || {};
        return { id: i.id, description: i.description, supplier: i.supplier, item_number: i.item_number, color: i.color,
          imprint: i.imprint, qty: p.totalQty, price_each: money(i.unitPrice), setup_fee: money(i.setupFee),
          cost_each: money(i.unitCost), estimated_delivery: i.est_delivery, total: money(p.total) };
      }),
      charges: charges.map(c => ({ id: c.id, description: c.description, qty: c.qty, price_each: money(c.unitPrice), total: money(Pricing.r2(c.qty * c.unitPrice)) })),
      totals: prices ? { subtotal: totals.subtotal, setup: totals.setupTotal, discount: totals.discount, discount_percent: totals.discountPercent || null, discount_label: totals.discountLabel || null, tax_rate: totals.taxRate, tax: totals.tax, total: totals.total } : undefined,
      customer_opened: { count: q.view_count || 0, first_at: q.first_viewed_at || null, last_at: q.last_viewed_at || null },
      request: requestOut(req, q),
      created_at: q.created_at, updated_at: q.updated_at
    };
  }

  // What the customer filled in on the online request form, plus their artwork files.
  function requestOut(req, q) {
    if (!q.request_info) return undefined;
    let r; try { r = JSON.parse(q.request_info); } catch { return undefined; }
    const files = (ctx.requestFilesFor ? ctx.requestFilesFor(q.id) : []).map(f => ({
      id: f.id, name: f.original_name, mime: f.mime, size: f.size,
      is_image: /^image\/(png|jpeg|webp|gif)$/.test(f.mime || ''),
      download_url: `${base(req)}/api/v1/quotes/${q.id}/files/${f.id}`,
      base64_url: `${base(req)}/api/v1/quotes/${q.id}/files/${f.id}?format=base64`
    }));
    const items = (r.items || []).map(it => ({ product: it.product || null, color: it.color || null, style: it.style || null }));
    return {
      submitted_at: r.submitted_at, source_page: r.page,
      contact: { name: r.name, company: r.company || null, email: r.email || null, phone: r.phone || null, prefers: r.contact || 'Email' },
      items, quantity: r.quantity || null, products: r.products || [],
      print_locations: r.locations || [], decorations: r.decorations || [], design_colors: r.design_colors || null,
      needed_by: r.needed_by || null, notes: r.details || null, heard_about_us: r.source || null, files
    };
  }

  // Discount: either a dollar amount (discount) or a percent of the subtotal (discount_percent), plus an optional reason.
  const discLabel = v => { if (v === undefined || v === null) return null; text(v, 'discount_label', 80); return String(v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 80) || null; };
  const discPct = v => (v === undefined || v === null ? null : (Pricing.r2(num(v, 'discount_percent', { max: 100, required: true })) || null));

  // ---------- input limits ----------
  const LIMITS = { designs: 50, garments: 200, promo_products: 200, charges: 200, linesPerQuote: 400 };
  function list(b, name) {
    const v = b[name];
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v)) throw bad(`${name} must be a list.`);
    if (v.length > LIMITS[name]) throw bad(`Too many ${name.replace('_', ' ')} (limit ${LIMITS[name]}).`);
    v.forEach(x => { if (!x || typeof x !== 'object' || Array.isArray(x)) throw bad(`Each entry in ${name} must be an object.`); });
    return v;
  }
  function num(v, name, { min = 0, max = 1e6, int = false, required = false } = {}) {
    if (v === undefined || v === null || v === '') { if (required) throw bad(`${name} is required.`); return undefined; }
    const n = Number(v);
    if (typeof v === 'boolean' || !Number.isFinite(n) || n < min || n > max || (int && !Number.isInteger(n))) throw bad(`${name} must be ${int ? 'a whole number' : 'a number'} from ${min} to ${max}.`);
    return n;
  }
  function text(v, name, max = 500) {
    if (v === undefined || v === null) return undefined;
    if (typeof v !== 'string' && typeof v !== 'number') throw bad(`${name} must be text.`);
    return String(v).slice(0, max);
  }
  function lineCount(qid) {
    return db.prepare('SELECT (SELECT COUNT(*) FROM quote_items WHERE quote_id = ?) + (SELECT COUNT(*) FROM designs WHERE quote_id = ?) + (SELECT COUNT(*) FROM charges WHERE quote_id = ?) AS n').get(qid, qid, qid).n;
  }
  function roomFor(qid) { if (lineCount(qid) >= LIMITS.linesPerQuote) throw bad(`This quote already has ${LIMITS.linesPerQuote} lines.`); }

  // ---------- turning JSON into the same form fields the screens send ----------
  function methodFor(config, id) {
    const m = config.methods.find(x => x.id === id);
    if (!m) throw bad(`Unknown decoration method "${id}". Options: ${config.methods.map(x => x.id).join(', ')}`);
    return m;
  }
  function designBody(config, d) {
    if (!d || typeof d !== 'object' || Array.isArray(d)) throw bad('Each design must be an object.');
    const m = methodFor(config, d.method);
    const level = d.level === undefined ? 0 : Number(d.level);
    num(d.screens, 'screens', { max: 50, int: true }); num(d.extra_each, 'extra_each', { max: 1e4 });
    if (d.adders !== undefined && !Array.isArray(d.adders)) throw bad('adders must be a list.');
    for (const k of ['name', 'location', 'notes']) text(d[k], k);
    if (!Number.isInteger(level) || level < 0 || level >= m.levels.length) throw bad(`Design "${d.name || d.method}": level must be 0–${m.levels.length - 1} (${m.levelLabel}: ${m.levels.join(', ')}).`);
    const body = { method_id: m.id, level_index: level, name: d.name, location: d.location, notes: d.notes,
      waive_setup: d.setup_waived ? 1 : '', extra_each: d.extra_each };
    if (d.screens !== undefined) body.screens = d.screens;
    for (const a of d.adders || []) {
      if (!(m.adders || []).some(x => x.id === a)) throw bad(`Design "${d.name || m.name}": unknown upcharge "${a}". Options: ${(m.adders || []).map(x => x.id).join(', ') || 'none'}`);
      body[`adder_${a}`] = 1;
    }
    return designFromBody(body, config);
  }
  function garmentBody(config, g, designIds) {
    if (!g || typeof g !== 'object') throw bad('Each garment must be an object.');
    for (const k of ['description', 'style', 'color', 'supplier']) text(g[k], k, 200);
    num(g.blank_cost, 'blank_cost', { max: 1e4 });
    if (g.sizes !== undefined && (typeof g.sizes !== 'object' || g.sizes === null || Array.isArray(g.sizes))) throw bad('sizes must look like {"M": 10, "L": 5}.');
    const body = { description: g.description, style: g.style, color: g.color, supplier: g.supplier, blank_cost: g.blank_cost };
    for (const [size, qty] of Object.entries(g.sizes || {})) {
      if (!config.sizes.includes(size)) throw bad(`Unknown size "${size}". Sizes: ${config.sizes.join(', ')}`);
      const n = Number(qty);
      if (!Number.isInteger(n) || n < 0 || n > 100000) throw bad(`Size ${size}: quantity must be a whole number.`);
      body[`size_${size}`] = n;
    }
    for (const id of designIds) body[`design_${id}`] = 1;
    return itemFromBody(body, config, designIds);
  }
  function productBody(p) {
    if (!p || typeof p !== 'object') throw bad('Each promo product must be an object.');
    num(p.qty, 'qty', { max: 1e6, int: true, required: true }); num(p.price_each, 'price_each', { max: 1e5, required: true });
    num(p.cost_each, 'cost_each', { max: 1e5 }); num(p.setup_fee, 'setup_fee', { max: 1e5 });
    for (const k of ['description', 'supplier', 'item_number', 'color', 'imprint']) text(p[k], k);
    ymdOrNull(p.estimated_delivery, 'estimated_delivery');
    return productFromBody({ supplier: p.supplier, item_number: p.item_number, description: p.description, color: p.color, imprint: p.imprint,
      qty: p.qty, unit_price: p.price_each, unit_cost: p.cost_each, setup_fee: p.setup_fee, est_delivery: p.estimated_delivery });
  }
  function chargeBody(c) {
    if (!c || typeof c !== 'object' || Array.isArray(c)) throw bad('Each charge must be an object.');
    const desc = String(text(c.description, 'description', 200) || '').trim();
    const qty = num(c.qty, 'qty', { min: -1e4, max: 1e4, required: true }), price = num(c.price_each, 'price_each', { min: -1e5, max: 1e5, required: true });
    if (!desc) throw bad('Each charge needs description, qty and price_each.');
    return { desc, qty, price: Pricing.r2(price) };
  }
  const ymdOrNull = (v, name) => {
    if (v === undefined || v === null || v === '') return null;
    const s = String(v), d = new Date(s + 'T12:00:00Z');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) throw bad(`${name} must be a real date like 2026-12-31.`);
    return s;
  };

  // ---------- inserts (used by create and add) ----------
  const nextPos = (table, qid) => (db.prepare(`SELECT MAX(position) AS p FROM ${table} WHERE quote_id = ?`).get(qid).p || 0) + 1;
  function insertDesign(qid, d) {
    return Number(db.prepare(`INSERT INTO designs (quote_id, position, name, location, method_id, level_index, screens, adder_ids, waive_setup, extra_each, notes)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(qid, nextPos('designs', qid), d.name, d.location, d.method_id, d.level_index, d.screens, d.adder_ids, d.waive_setup, d.extra_each, d.notes).lastInsertRowid);
  }
  function insertGarment(qid, it) {
    return Number(db.prepare(`INSERT INTO quote_items (quote_id, position, description, style, color, supplier, blank_cost, sizes, design_ids)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(qid, nextPos('quote_items', qid), it.description, it.style, it.color, it.supplier, it.blank_cost, it.sizes, it.design_ids).lastInsertRowid);
  }
  function insertProduct(qid, p) {
    return Number(db.prepare(`INSERT INTO quote_items (quote_id, position, kind, description, supplier, item_number, color, imprint, qty, unit_price, unit_cost, setup_fee, est_delivery, blank_cost, sizes, design_ids)
      VALUES (?, ?, 'product', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, '{}', '[]')`).run(qid, nextPos('quote_items', qid), p.description, p.supplier, p.item_number, p.color, p.imprint, p.qty, p.unit_price, p.unit_cost, p.setup_fee, p.est_delivery).lastInsertRowid);
  }
  const insertCharge = (qid, c) => Number(db.prepare('INSERT INTO charges (quote_id, description, qty, unit_price) VALUES (?, ?, ?, ?)').run(qid, c.desc, c.qty, c.price).lastInsertRowid);

  // Designs in a new quote can be referred to by "ref" (any text) or by their position (0, 1, ...).
  function resolveDesignRefs(refs, refMap, existingIds) {
    if (refs === undefined || refs === null) return [];
    if (!Array.isArray(refs)) throw bad('A garment\'s designs must be a list.');
    return [...new Set(refs.map(r => {
      if (typeof r === 'number' && existingIds.includes(r)) return r;
      if (refMap.has(String(r))) return refMap.get(String(r));
      throw bad(`Garment refers to design "${r}", which isn't on this quote. Use a design's "ref", its position in the designs list, or its id.`);
    }))];
  }

  function findQuote(req, id) {
    const data = loadQuote(Number(id));
    if (!data) throw new ApiError(404, 'No quote with that id.');
    if (data.q.stage === 'quote') need(req, 'view_quotes'); else need(req, 'view_jobs', 'view_quotes');
    if (data.q.status === 'request') need(req, 'view_quotes');
    return data;
  }
  function editable(req, id) {
    need(req, 'edit_quotes');
    const data = findQuote(req, id);
    if (isLocked(data.q) && !req.can('edit_locked')) throw new ApiError(409, data.q.stage === 'invoice' ? 'This is invoiced. Only an Owner or Manager can change it.' : 'This quote is approved. It must be reopened in the app before it can change.');
    return data;
  }
  const actor = req => req.user.name, ip = req => clientIp(req);

  // ---------- the API ----------
  const api = express.Router({ caseSensitive: true, strict: false });
  api.use(express.json({ limit: '200kb' }));
  api.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    try { authenticate(req); next(); } catch (e) { next(e); }
  });
  const h = fn => (req, res, next) => { try { const out = fn(req, res); if (out !== undefined) res.json(out); } catch (e) { next(e); } };

  api.get('/me', h(req => ({ key: req.apiKey.name, access_level: Perm.positionName(req.apiKey.position), permissions: [...(Perm.matrix()[req.apiKey.position] || [])], shop: shopInfo().name })));

  // What can go on a quote: methods, levels, upcharges, sizes.
  api.get('/pricing/options', h(req => {
    need(req, 'view_quotes', 'edit_quotes');
    const type = validType(req.query.price_type);
    const c = pricingConfig(type);
    return { price_type: type, price_types: Pricing.PRICE_TYPES.map(t => ({ id: t.id, name: t.name })), sizes: c.sizes,
      methods: c.methods.map(m => ({ id: m.id, name: m.name, level_label: m.levelLabel, levels: m.levels.map((l, i) => ({ level: i, label: l })),
        setup: m.setup.mode, adders: (m.adders || []).map(a => ({ id: a.id, name: a.name })) })) };
  }));

  // Customers
  api.get('/customers', h(req => {
    need(req, 'view_quotes');
    const s = String(req.query.search || '').trim(), limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
    const like = `%${s}%`;
    const rows = s ? db.prepare('SELECT * FROM customers WHERE archived_at IS NULL AND (name LIKE ? OR company LIKE ? OR email LIKE ? OR phone LIKE ?) ORDER BY name LIMIT ?').all(like, like, like, like, limit)
      : db.prepare('SELECT * FROM customers WHERE archived_at IS NULL ORDER BY id DESC LIMIT ?').all(limit);
    return { customers: rows.map(c => customerOut(c, req)) };
  }));
  api.get('/customers/:id(\\d+)', h(req => {
    need(req, 'view_quotes');
    const c = db.prepare('SELECT * FROM customers WHERE id = ?').get(Number(req.params.id));
    if (!c) throw new ApiError(404, 'No customer with that id.');
    return { customer: customerOut(c, req) };
  }));
  function customerVals(b, old = {}) {
    if (!b || typeof b !== 'object' || Array.isArray(b)) throw bad('Send the customer as an object.');
    for (const k of ['name', 'company', 'email', 'phone', 'address', 'notes', 'price_type']) text(b[k], k, k === 'notes' || k === 'address' ? 2000 : 200);
    const merged = { ...old, ...b };
    if (b.tax_exempt !== undefined) merged.tax_exempt = b.tax_exempt ? 1 : '';
    else merged.tax_exempt = old.tax_exempt ? 1 : '';
    if (!String(merged.name || '').trim()) throw bad('Customer name is required.');
    if (merged.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(merged.email))) throw bad('That email address doesn\'t look right.');
    if (merged.price_type && !Pricing.PRICE_TYPES.some(t => t.id === merged.price_type)) throw bad(`price_type must be one of: ${Pricing.PRICE_TYPES.map(t => t.id).join(', ')}`);
    return customerFromBody(merged);
  }
  function createCustomer(req, b) {
    if (b.email) {
      const dup = db.prepare('SELECT * FROM customers WHERE lower(email) = lower(?)').get(String(b.email).trim());
      if (dup) throw new ApiError(409, 'A customer with that email already exists.', { customer_id: dup.id });
    }
    const vals = customerVals(b);
    return Number(db.prepare('INSERT INTO customers (name, company, email, phone, address, tax_exempt, price_type, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(...vals).lastInsertRowid);
  }
  api.post('/customers', h((req, res) => {
    need(req, 'edit_quotes');
    const id = createCustomer(req, req.body || {});
    res.status(201);
    return { customer: customerOut(db.prepare('SELECT * FROM customers WHERE id = ?').get(id), req) };
  }));
  api.patch('/customers/:id(\\d+)', h(req => {
    need(req, 'edit_quotes');
    const old = db.prepare('SELECT * FROM customers WHERE id = ?').get(Number(req.params.id));
    if (!old) throw new ApiError(404, 'No customer with that id.');
    const vals = customerVals(req.body || {}, old);
    db.prepare('UPDATE customers SET name=?, company=?, email=?, phone=?, address=?, tax_exempt=?, price_type=?, notes=? WHERE id=?').run(...vals, old.id);
    return { customer: customerOut(db.prepare('SELECT * FROM customers WHERE id = ?').get(old.id), req) };
  }));

  // Quotes
  api.get('/quotes', h(req => {
    const stage = ['quote', 'job', 'invoice'].includes(req.query.stage) ? req.query.stage : 'quote';
    if (stage === 'quote') need(req, 'view_quotes'); else if (stage === 'job') need(req, 'view_jobs', 'view_quotes'); else need(req, 'view_invoices');
    const where = ['q.stage = ?', req.query.archived === 'true' ? 'q.archived_at IS NOT NULL' : 'q.archived_at IS NULL'], args = [stage];
    if (req.query.status) { where.push('q.status = ?'); args.push(String(req.query.status)); }
    if (req.query.customer_id) { where.push('q.customer_id = ?'); args.push(Number(req.query.customer_id)); }
    if (req.query.updated_since) { where.push("q.updated_at >= datetime(?)"); args.push(String(req.query.updated_since)); }
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
    const rows = db.prepare(`SELECT q.id, q.number, q.stage, q.status, q.title, q.customer_id, c.name AS customer_name, c.company AS customer_company,
        q.total, q.inv_total, q.due_date, q.created_at, q.updated_at, q.request_info IS NOT NULL AS has_request FROM quotes q JOIN customers c ON c.id = q.customer_id
      WHERE ${where.join(' AND ')} ORDER BY q.updated_at DESC LIMIT ?`).all(...args, limit);
    const prices = req.can('see_prices');
    return { quotes: rows.map(r => ({ id: r.id, number: r.number, stage: r.stage, status: r.status, title: r.title,
      customer: { id: r.customer_id, name: r.customer_name, company: r.customer_company }, in_hands_date: r.due_date, from_request: !!r.has_request,
      total: prices ? (r.stage === 'invoice' ? r.inv_total : r.total) : undefined, created_at: r.created_at, updated_at: r.updated_at })) };
  }));
  api.get('/quotes/:id(\\d+)', h(req => ({ quote: quoteOut(req, findQuote(req, req.params.id)) })));

  // Artwork a customer uploaded with a request. ?format=base64 returns JSON for tools that can't handle files.
  api.get('/quotes/:id(\\d+)/files/:fileId(\\d+)', (req, res, next) => {
    try {
      const data = findQuote(req, req.params.id);
      const f = db.prepare('SELECT * FROM request_files WHERE id = ? AND quote_id = ?').get(Number(req.params.fileId), data.q.id);
      if (!f) throw new ApiError(404, 'No file with that id on this quote.');
      const full = path.join(UPLOAD_DIR, path.basename(f.file_name));
      if (!fs.existsSync(full)) throw new ApiError(404, 'That file is missing from storage.');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'no-store');
      if (req.query.format === 'base64') {
        return res.json({ id: f.id, name: f.original_name, mime: f.mime, size: f.size, data_base64: fs.readFileSync(full).toString('base64') });
      }
      const safeName = String(f.original_name || 'artwork').replace(/[^\w.\- ]/g, '_');
      res.setHeader('Content-Type', f.mime && /^[\w.+-]+\/[\w.+-]+$/.test(f.mime) ? f.mime : 'application/octet-stream');
      res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
      res.sendFile(full);
    } catch (e) { next(e); }
  });

  // Price a quote without saving it.
  api.post('/quotes/preview', h(req => {
    need(req, 'see_prices');
    const b = req.body || {};
    const type = validType(b.price_type || 'retail'), config = pricingConfig(type);
    const designs = list(b, 'designs').map((d, i) => ({ ref: d.ref !== undefined ? String(d.ref) : String(i), d: designBody(config, d) }));
    const refMap = new Map(designs.map((x, i) => [x.ref, i + 1]));
    designs.forEach((x, i) => refMap.set(String(i), i + 1));
    const items = list(b, 'garments').map((g, i) => { const ids = resolveDesignRefs(g.designs, refMap, []); const it = garmentBody(config, g, ids);
      return { id: i + 1, sizes: parse(it.sizes, {}), designIds: parse(it.design_ids, []), blankCost: it.blank_cost }; });
    list(b, 'promo_products').forEach((p, i) => { const x = productBody(p); items.push({ id: 1000 + i, kind: 'product', qty: x.qty, unitPrice: x.unit_price, unitCost: x.unit_cost, setupFee: x.setup_fee }); });
    const charges = list(b, 'charges').map(c => { const x = chargeBody(c); return { qty: x.qty, unitPrice: x.price }; });
    const priced = Pricing.priceQuote(config, { items, designs: designs.map((x, i) => ({ id: i + 1, methodId: x.d.method_id, levelIndex: x.d.level_index,
      screens: x.d.screens, adderIds: parse(x.d.adder_ids, []), waiveSetup: !!x.d.waive_setup, extraEach: x.d.extra_each })), charges,
      discount: num(b.discount, 'discount', { max: 1e6 }) || 0, discountPercent: discPct(b.discount_percent), discountLabel: discLabel(b.discount_label), taxRate: num(b.tax_rate, 'tax_rate', { max: 25 }) || 0 });
    const t = priced.totals;
    return { price_type: type, totals: { subtotal: t.subtotal, setup: t.setupTotal, discount: t.discount, discount_percent: t.discountPercent || null, discount_label: t.discountLabel || null, tax_rate: t.taxRate, tax: t.tax, total: t.total },
      designs: designs.map((x, i) => { const p = priced.designs[i + 1]; return { ref: x.ref, pieces: p.qty, price_each: p.each, setup_fee: p.setup, setup_waived_reason: p.setupWaived || undefined, warnings: p.warnings }; }),
      garments: items.filter(i => i.kind !== 'product').map(i => { const p = priced.items[i.id]; return { pieces: p.totalQty, total: p.total, price_by_size: p.sizeLines.map(l => ({ size: l.size, qty: l.qty, each: l.unit })) }; }),
      promo_products: items.filter(i => i.kind === 'product').map(i => ({ total: priced.items[i.id].total })) };
  }));

  // Create a whole quote in one call.
  api.post('/quotes', h((req, res) => {
    need(req, 'edit_quotes');
    const b = req.body || {};
    let customerId = Number(b.customer_id) || null;
    db.exec('BEGIN');
    let qid;
    try {
      if (!customerId) {
        if (!b.customer || typeof b.customer !== 'object' || Array.isArray(b.customer)) throw bad('Send customer_id, or a customer object to create a new customer.');
        // Using an existing customer by email is opt-in, so a website visitor can't borrow someone else's pricing.
        const existing = b.match_existing_customer === true && b.customer.email && db.prepare('SELECT id FROM customers WHERE lower(email) = lower(?)').get(String(b.customer.email).trim());
        customerId = existing ? existing.id : createCustomer(req, b.customer);
      }
      const c = db.prepare('SELECT * FROM customers WHERE id = ?').get(customerId);
      if (!c) throw new ApiError(404, 'No customer with that id.');
      const type = b.price_type ? validType(b.price_type) : validType(c.price_type);
      if (b.price_type && b.price_type !== type) throw bad(`price_type must be one of: ${Pricing.PRICE_TYPES.map(t => t.id).join(', ')}`);
      const config = pricingConfig(type);
      const next = (db.prepare('SELECT MAX(number) AS n FROM quotes').get().n || 1000) + 1;
      const token = crypto.randomBytes(18).toString('base64url');
      const rate = c.tax_exempt ? 0 : (shopInfo().defaultTaxRate || 0);
      qid = Number(db.prepare(`INSERT INTO quotes (number, customer_id, title, public_token, tax_rate, price_type, pricing, created_by, due_date, notes, discount, discount_percent, discount_label)
        VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`).run(next, c.id, String(b.title || '').trim().slice(0, 200) || null, token, rate, type, JSON.stringify(config),
        ymdOrNull(b.in_hands_date, 'in_hands_date'), String(b.notes || '').trim().slice(0, 4000) || null, Pricing.r2(Math.max(0, Number(b.discount) || 0)), discPct(b.discount_percent), discLabel(b.discount_label)).lastInsertRowid);
      const refMap = new Map();
      const L = { designs: list(b, 'designs'), garments: list(b, 'garments'), promo_products: list(b, 'promo_products'), charges: list(b, 'charges') };
      num(b.discount, 'discount', { max: 1e6 });
      if ((Number(b.discount) || Number(b.discount_percent)) && !discLabel(b.discount_label)) throw bad('A discount needs a discount_label saying why (the customer sees it).');
      L.designs.forEach((d, i) => { const id = insertDesign(qid, designBody(config, d)); refMap.set(String(i), id); if (d.ref !== undefined) refMap.set(String(d.ref), id); });
      const allDesignIds = [...new Set(refMap.values())];
      for (const g of L.garments) insertGarment(qid, garmentBody(config, g, resolveDesignRefs(g.designs, refMap, allDesignIds)));
      for (const p of L.promo_products) insertProduct(qid, productBody(p));
      for (const ch of L.charges) insertCharge(qid, chargeBody(ch));
      saveTotal(qid, null);                      // inside the transaction: if pricing fails, nothing is saved
      if (!Number.isFinite(db.prepare('SELECT total FROM quotes WHERE id = ?').get(qid).total)) throw bad('Those numbers are too large to price.');
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    logEvent(qid, actor(req), 'Created quote', `${typeName(db.prepare('SELECT price_type FROM quotes WHERE id = ?').get(qid).price_type)} pricing, by API`, ip(req));
    const data = loadQuote(qid);
    notifyNewQuote(req, data);
    res.status(201);
    return { quote: quoteOut(req, data) };
  }));

  // At most one notification per key every 10 minutes, so a busy integration can't flood anyone.
  const lastNote = new Map();
  function notifyNewQuote(req, data) {
    const k = req.apiKey, now = Date.now(), prev = lastNote.get(k.id);
    if (prev && now - prev.at < 10 * 60000) { prev.skipped++; return; }
    const extra = prev && prev.skipped ? ` (and ${prev.skipped} more since the last notice)` : '';
    lastNote.set(k.id, { at: now, skipped: 0 });
    notify(ownerIds(), `New quote #${data.q.number} for ${data.customer.company || data.customer.name} from ${k.name} (API)${extra}`, `/quotes/${data.q.id}`);
  }

  api.patch('/quotes/:id(\\d+)', h(req => {
    const { q } = editable(req, req.params.id);
    const b = req.body || {};
    const sets = [], args = [];
    if (b.title !== undefined) { sets.push('title = ?'); args.push(String(b.title || '').trim().slice(0, 200) || null); }
    if (b.notes !== undefined) { sets.push('notes = ?'); args.push(String(b.notes || '').trim().slice(0, 4000) || null); }
    if (b.in_hands_date !== undefined) { sets.push('due_date = ?'); args.push(ymdOrNull(b.in_hands_date, 'in_hands_date')); }
    if (b.title !== undefined) text(b.title, 'title', 200);
    if (b.notes !== undefined) text(b.notes, 'notes', 4000);
    if (b.discount !== undefined && b.discount_percent !== undefined && b.discount_percent !== null && b.discount) throw bad('Send either discount (dollars) or discount_percent, not both.');
    // Setting one kind of discount clears the other.
    if (b.discount !== undefined) { sets.push('discount = ?', 'discount_percent = NULL'); args.push(Pricing.r2(num(b.discount, 'discount', { max: 1e6, required: true }))); }
    if (b.discount_percent !== undefined) { const p = discPct(b.discount_percent); sets.push('discount_percent = ?'); args.push(p); if (p && b.discount === undefined) { sets.push('discount = 0'); } }
    if (b.discount_label !== undefined) { sets.push('discount_label = ?'); args.push(discLabel(b.discount_label)); }
    if (!sets.length) throw bad('Nothing to change. You can send title, notes, in_hands_date, discount, discount_percent or discount_label.');
    if (b.discount !== undefined || b.discount_percent !== undefined || b.discount_label !== undefined) {
      const amt = b.discount !== undefined ? Number(b.discount) : (b.discount_percent ? 0 : q.discount);
      const pct = b.discount_percent !== undefined ? Number(b.discount_percent) : (b.discount ? 0 : q.discount_percent);
      const note = b.discount_label !== undefined ? discLabel(b.discount_label) : q.discount_label;
      if ((amt || pct) && !note) throw bad('A discount needs a discount_label saying why (the customer sees it).');
    }
    db.prepare(`UPDATE quotes SET ${sets.join(', ')}, updated_at = datetime('now') WHERE id = ?`).run(...args, q.id);
    logEvent(q.id, actor(req), 'Edited details', 'by API', ip(req));
    saveTotal(q.id, req);
    return { quote: quoteOut(req, loadQuote(q.id)) };
  }));

  // Add to an existing quote.
  api.post('/quotes/:id(\\d+)/designs', h((req, res) => {
    const { q } = editable(req, req.params.id);
    roomFor(q.id);
    if (designIdsFor(q.id).length >= LIMITS.designs) throw bad(`A quote can have up to ${LIMITS.designs} designs.`);
    const d = designBody(quoteConfig(q), req.body || {});
    insertDesign(q.id, d);
    logEvent(q.id, actor(req), 'Added design', d.name, ip(req)); saveTotal(q.id, req);
    res.status(201); return { quote: quoteOut(req, loadQuote(q.id)) };
  }));
  api.post('/quotes/:id(\\d+)/garments', h((req, res) => {
    const { q } = editable(req, req.params.id);
    roomFor(q.id);
    const existing = designIdsFor(q.id), refs = req.body && req.body.designs;
    if (refs !== undefined && !Array.isArray(refs)) throw bad('designs must be a list of design ids.');
    const ids = [...new Set((refs || []).map(x => { if (!existing.includes(Number(x))) throw bad(`Design id ${x} isn't on this quote.`); return Number(x); }))];
    const it = garmentBody(quoteConfig(q), req.body || {}, ids);
    insertGarment(q.id, it);
    logEvent(q.id, actor(req), 'Added garment', it.description, ip(req)); saveTotal(q.id, req);
    res.status(201); return { quote: quoteOut(req, loadQuote(q.id)) };
  }));
  api.post('/quotes/:id(\\d+)/promo-products', h((req, res) => {
    const { q } = editable(req, req.params.id);
    roomFor(q.id);
    const p = productBody(req.body || {});
    insertProduct(q.id, p);
    logEvent(q.id, actor(req), 'Added promo product', `${p.description}: ${p.qty} × ${ctx.money(p.unit_price)}`, ip(req)); saveTotal(q.id, req);
    res.status(201); return { quote: quoteOut(req, loadQuote(q.id)) };
  }));
  api.post('/quotes/:id(\\d+)/charges', h((req, res) => {
    const { q } = editable(req, req.params.id);
    roomFor(q.id);
    const c = chargeBody(req.body || {});
    insertCharge(q.id, c);
    logEvent(q.id, actor(req), 'Added charge', `${c.desc}: ${c.qty} × ${ctx.money(c.price)}`, ip(req)); saveTotal(q.id, req);
    res.status(201); return { quote: quoteOut(req, loadQuote(q.id)) };
  }));
  // Remove a line.
  const removers = {
    designs: (qid, id) => {
      const d = db.prepare('SELECT name FROM designs WHERE id = ? AND quote_id = ?').get(id, qid);
      if (!d) return null;
      db.prepare('DELETE FROM designs WHERE id = ?').run(id);
      for (const it of db.prepare('SELECT id, design_ids FROM quote_items WHERE quote_id = ?').all(qid)) db.prepare('UPDATE quote_items SET design_ids = ? WHERE id = ?').run(JSON.stringify(parse(it.design_ids, []).filter(x => x !== id)), it.id);
      return ['Removed design', d.name];
    },
    garments: (qid, id) => { const r = db.prepare("SELECT description FROM quote_items WHERE id = ? AND quote_id = ? AND COALESCE(kind, 'apparel') != 'product'").get(id, qid); if (!r) return null; db.prepare('DELETE FROM quote_items WHERE id = ?').run(id); return ['Removed garment', r.description]; },
    'promo-products': (qid, id) => { const r = db.prepare("SELECT description FROM quote_items WHERE id = ? AND quote_id = ? AND kind = 'product'").get(id, qid); if (!r) return null; db.prepare('DELETE FROM quote_items WHERE id = ?').run(id); return ['Removed promo product', r.description]; },
    charges: (qid, id) => { const r = db.prepare('SELECT description FROM charges WHERE id = ? AND quote_id = ?').get(id, qid); if (!r) return null; db.prepare('DELETE FROM charges WHERE id = ?').run(id); return ['Removed charge', r.description]; }
  };
  api.delete('/quotes/:id(\\d+)/:kind(designs|garments|promo-products|charges)/:lineId(\\d+)', h(req => {
    const { q } = editable(req, req.params.id);
    const r = removers[req.params.kind](q.id, Number(req.params.lineId));
    if (!r) throw new ApiError(404, 'That line isn\'t on this quote.');
    logEvent(q.id, actor(req), r[0], r[1], ip(req)); saveTotal(q.id, req);
    return { quote: quoteOut(req, loadQuote(q.id)) };
  }));

  api.use((req, res) => res.status(404).json({ error: 'No such API endpoint. See Admin → API keys → How to use the API.' }));
  // eslint-disable-next-line no-unused-vars
  api.use((err, req, res, next) => {
    if (err instanceof ApiError) return res.status(err.status).json({ error: err.message, ...(err.extra || {}) });
    if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: 'The request body isn\'t valid JSON.' });
    if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'The request is too large (200 KB limit).' });
    console.error('API error:', err);
    res.status(500).json({ error: 'Something went wrong on our side.' });
  });
  app.use('/api/v1', api);

  // ---------- Admin -> API keys (owner only) ----------
  const keyList = () => db.prepare(`SELECT k.*, u.name AS created_name FROM api_keys k LEFT JOIN users u ON u.id = k.created_by ORDER BY k.revoked_at IS NOT NULL, k.id DESC`).all();
  const page = (req, res, extra = {}) => res.set('Cache-Control', 'no-store').render('settings_api', { title: 'API keys', keys: keyList(), API_POSITIONS, newKey: null, error: null, base: base(req), ...extra });
  app.get('/settings/api', requireLogin, requirePerm('__owner'), (req, res) => page(req, res));
  app.get('/settings/api/docs', requireLogin, requirePerm('__owner'), (req, res) => {
    const c = pricingConfig('retail');
    res.render('api_docs', { title: 'API guide', base: base(req), methods: c.methods, sizes: c.sizes, types: Pricing.PRICE_TYPES });
  });
  app.post('/settings/api', requireLogin, requirePerm('__owner'), (req, res) => {
    const name = String(req.body.name || '').trim().slice(0, 60);
    const position = API_POSITIONS.includes(req.body.position) ? req.body.position : 'sales';
    const ips = String(req.body.allowed_ips || '').split(/[\s,]+/).filter(Boolean);
    for (const x of ips) {
      const [a, bits] = x.split('/'); const v = net.isIP(a);
      if (!v || (bits !== undefined && !(Number(bits) >= (v === 6 ? 32 : 8) && Number(bits) <= (v === 6 ? 128 : 32)))) return page(req, res, { error: `"${x}" isn't an internet address.` });
    }
    if (!name) return page(req, res, { error: 'Give the key a name, like the software it\'s for.' });
    const raw = 'abw_' + crypto.randomBytes(36).toString('base64url');
    db.prepare('INSERT INTO api_keys (name, key_prefix, key_hash, position, allowed_ips, created_by) VALUES (?, ?, ?, ?, ?, ?)')
      .run(name, raw.slice(0, 10), sha(raw), position, ips.join(', ') || null, req.user.id);
    logEvent(null, req.user.name, 'API key created', `${name} (${Perm.positionName(position)} access)`, clientIp(req));
    page(req, res, { newKey: { raw, name } });
  });
  app.post('/settings/api/:id(\\d+)/revoke', requireLogin, requirePerm('__owner'), (req, res) => {
    const k = db.prepare('SELECT * FROM api_keys WHERE id = ?').get(Number(req.params.id));
    if (k && !k.revoked_at) {
      db.prepare("UPDATE api_keys SET revoked_at = datetime('now'), revoked_by = ? WHERE id = ?").run(req.user.id, k.id);
      logEvent(null, req.user.name, 'API key turned off', k.name, clientIp(req));
      flash(req, 'ok', `"${k.name}" is turned off. Software using it can't connect anymore.`);
    }
    res.redirect('/settings/api');
  });
};
