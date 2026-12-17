// Public AI access: lets AI assistants (ChatGPT, Claude, Gemini, Copilot…) price and request quotes.
//   POST /mcp          - MCP server (Model Context Protocol, "Streamable HTTP", stateless JSON replies)
//   GET  /llms.txt     - short summary of the shop written for AI to read
//   GET  /prices       - retail price list (web page with schema markup)
//   GET  /prices.md    - the same price list as plain text
//   GET  /robots.txt   - search engines may read the public pages only
//   /settings/ai       - owner page: turn things on and off, copy snippets for the main website
//
// Safety: the AI tools can ONLY price (read-only), create a "New request" quote, and read the status of a
// request they hold the private status code for. They never edit, send, approve or delete anything, never see
// other customers, and never use anyone's sign-in. Everything is off until the owner turns it on.
module.exports = function (app, ctx) {
  const { db, getSetting, setSetting, requirePerm, flash, shopInfo, clientIp, localDate, pricingConfig, Pricing, crypto } = ctx;
  const express = require('express');
  const { PRODUCTS, DECORATIONS, LOCATIONS } = ctx.requestLists;
  const VERSION = require('../package.json').version;

  const DEFAULTS = { enabled: false, publishPrices: false, garmentPrices: true, about: '', website: '', area: '', hours: '', turnaround: '', minimums: '' };
  const settings = () => ({ ...DEFAULTS, ...getSetting('aiAccess', {}) });
  const clean = (v, max = 200) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
  const cleanText = (v, max = 3000) => String(v ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim().slice(0, max);
  const base = req => ctx.publicBase(req);
  const money = n => '$' + (Number(n) || 0).toFixed(2);

  // ---------- rate limits (per internet address, plus whole-shop caps) ----------
  const buckets = new Map();
  function hit(key, limit, ms) {
    if (buckets.size > 50000) sweep(3600000); // keep memory bounded if many different addresses call at once
    const now = Date.now(), b = buckets.get(key);
    if (!b || now - b.start >= ms) { buckets.set(key, { start: now, n: 1 }); return true; }
    if (b.n >= limit) return false;
    b.n++; return true;
  }
  const sweep = maxAge => { const now = Date.now(); for (const [k, b] of buckets) if (now - b.start > maxAge) buckets.delete(k); };
  setInterval(() => sweep(86400000), 3600000).unref();

  const LIMITS = {
    all: [60, 60000],             // any call, per address per minute
    estimate: [20, 60000],        // price estimates per address per minute
    garment: [30, 3600000],       // supplier lookups per address per hour
    garmentDay: [300, 86400000],  // supplier lookups for the whole shop per day
    submit: [3, 3600000],         // new requests per address per hour
    status: [20, 60000],          // status checks per address per minute
    statusMiss: [10, 3600000]     // wrong status codes per address per hour
  };
  const allow = (name, ip) => hit(`${name}:${name.endsWith('Day') ? '*' : ip}`, ...LIMITS[name]);

  // ---------- helpers shared by the tools ----------
  class ToolError extends Error {}
  const fail = msg => { throw new ToolError(msg); };
  const retail = () => pricingConfig('retail');

  // Match what a person or AI says ("2 colors", 6500 stitches, "8x8") to a column in the price list.
  function levelFor(m, option) {
    const label = m.levelLabel.toLowerCase();
    const n = Number(String(option ?? '').replace(/[, ]/g, '').replace(/colors?|stitch(es)?/i, ''));
    if (option === undefined || option === null || option === '') {
      if (m.levels.length === 1) return 0;
      fail(`For ${m.name}, say which ${m.levelLabel.toLowerCase()}: ${m.levels.join(', ')}.`);
    }
    if (label.includes('color') && Number.isFinite(n)) {
      if (!Number.isInteger(n) || n < 1) fail(`${m.name}: number of colors must be 1 or more.`);
      if (n > m.levels.length) fail(`${m.name} is priced up to ${m.levels.length} colors. For more, send a quote request.`);
      return n - 1;
    }
    if (label.includes('stitch') && Number.isFinite(n)) {
      if (n <= 0) fail('Stitch count must be more than 0.');
      const idx = m.levels.findIndex(l => { const [lo, hi] = l.replace(/,/g, '').split('-').map(Number); return n >= lo && n <= hi; });
      if (idx === -1) fail(`${m.name} is priced up to ${m.levels[m.levels.length - 1]} stitches. For bigger designs, send a quote request.`);
      return idx;
    }
    const want = String(option).toLowerCase().replace(/\s+/g, '').replace(/["”]/g, '');
    const idx = m.levels.findIndex(l => l.toLowerCase().replace(/\s+/g, '').replace(/["”]/g, '') === want);
    if (idx === -1) fail(`${m.name}: "${clean(option, 40)}" isn't an option. Choose one of: ${m.levels.join(', ')}.`);
    return idx;
  }
  function methodFor(config, id) {
    const s = String(id || '').toLowerCase().trim();
    const m = config.methods.find(x => x.id === s) || config.methods.find(x => x.name.toLowerCase() === s);
    if (!m) fail(`Unknown decoration "${clean(id, 40)}". Use one of: ${config.methods.map(x => x.id).join(', ')}.`);
    return m;
  }
  const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);

  async function garmentCost(ip, g) {
    const s = settings();
    const ready = ctx.suppliersReady ? ctx.suppliersReady() : {};
    if (!g || !g.style) return { note: 'No garment style given, so the price is for decoration only. Garments are added on the final quote.' };
    if (!s.garmentPrices || !(ready.sanmar || ready.ss)) return { note: 'Garment prices are added on the final quote; this estimate covers decoration only.' };
    if (!allow('garment', ip) || !allow('garmentDay', ip)) return { note: 'Garment price lookups are busy right now; this estimate covers decoration only.' };
    try {
      const r = await withTimeout(ctx.supplierSearch(`${clean(g.style, 40)} ${clean(g.color, 40)}`.trim()), 8000);
      const hit = (r.results || [])[0] || (r.allColors || [])[0];
      if (!hit || !hit.baseCost) return { note: `Couldn't find style "${clean(g.style, 40)}". This estimate covers decoration only.` };
      return { cost: hit.baseCost, style: hit.brand && !String(hit.style).toLowerCase().startsWith(String(hit.brand).toLowerCase()) ? `${hit.brand} ${hit.style}` : hit.style, title: hit.title, color: hit.color,
        note: r.message ? `Color "${clean(g.color, 40)}" wasn't found, so this uses ${hit.color}. Colors usually cost the same.` : null };
    } catch { return { note: 'Garment prices are unavailable right now; this estimate covers decoration only.' }; }
  }

  // ---------- the tools ----------
  function toolList() {
    const c = retail();
    const methodsHelp = c.methods.map(m => `${m.id} (${m.name}; option = ${m.levelLabel.toLowerCase()}: ${m.levels.length > 6 ? m.levels.slice(0, 3).join(', ') + ' … ' + m.levels[m.levels.length - 1] : m.levels.join(', ')})`).join('; ');
    return [
      {
        name: 'get_price_estimate',
        title: 'Get a price estimate',
        description: `Estimate retail prices for custom decorated apparel from ${shopInfo().name}. Prices are ESTIMATES, not a quote: always tell the user the final price comes on the quote the shop sends. `
          + `Each design is one decoration in one location (a front print and a back print are two designs). Decoration methods: ${methodsHelp}. `
          + 'For screen printing the option is the number of ink colors; for embroidery it is the stitch count (a typical left-chest logo is 5,000–8,000 stitches). '
          + 'Optionally give a garment style number (e.g. "Gildan 5000", "PC54", "NL6210") and color to include the garment price.',
        inputSchema: {
          type: 'object',
          properties: {
            quantity: { type: 'integer', minimum: 1, maximum: 10000, description: 'Total pieces.' },
            designs: {
              type: 'array', minItems: 1, maxItems: 6, description: 'One entry per decoration location.',
              items: { type: 'object', properties: {
                method: { type: 'string', enum: c.methods.map(m => m.id), description: 'Decoration method id.' },
                option: { type: ['string', 'number'], description: 'Colors, stitch count, or size, depending on the method.' },
                location: { type: 'string', description: 'Where it goes, e.g. Front, Back, Left chest.' }
              }, required: ['method'] }
            },
            garment: { type: 'object', description: 'Optional garment to include its price.', properties: {
              style: { type: 'string', description: 'Style number, e.g. "Gildan 5000" or "PC54".' },
              color: { type: 'string' } } }
          },
          required: ['quantity', 'designs']
        },
        annotations: { title: 'Get a price estimate', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
      },
      {
        name: 'submit_quote_request',
        title: 'Send a quote request',
        description: `Send a quote request to ${shopInfo().name}. A person at the shop reviews it and sends a real quote, usually within one business day. `
          + 'Before calling this, show the user exactly what will be sent and get their OK, then set customer_confirmed to true. '
          + 'Needs a name and an email or phone number. Returns a request number and a private status code: give both to the user so they can check on it later.',
        inputSchema: {
          type: 'object',
          properties: {
            name: { type: 'string', maxLength: 120 },
            email: { type: 'string', maxLength: 160 },
            phone: { type: 'string', maxLength: 40 },
            company: { type: 'string', maxLength: 160, description: 'Company, team or group, if any.' },
            preferred_contact: { type: 'string', enum: ['Email', 'Text', 'Call'] },
            items: { type: 'array', maxItems: 3, items: { type: 'object', properties: {
              product: { type: 'string', enum: PRODUCTS }, color: { type: 'string', maxLength: 60 },
              style: { type: 'string', maxLength: 60, description: 'Style number if known, e.g. "Gildan 5000".' } } } },
            quantity: { type: ['string', 'integer'], description: 'Total quantity, e.g. 48 or "about 50".' },
            print_locations: { type: 'array', items: { type: 'string', enum: LOCATIONS } },
            decorations: { type: 'array', items: { type: 'string', enum: DECORATIONS } },
            design_colors: { type: 'string', maxLength: 120, description: 'Ink or thread colors, e.g. "2 colors: white and gold".' },
            needed_by: { type: 'string', description: 'Date needed, YYYY-MM-DD.' },
            notes: { type: 'string', maxLength: 3000, description: 'Sizes, names and numbers, budget, anything else.' },
            artwork_url: { type: 'string', maxLength: 500, description: 'Link to the logo or artwork (https), if the user has one online.' },
            customer_confirmed: { type: 'boolean', description: 'true only after the user has seen and approved what is being sent.' }
          },
          required: ['name', 'customer_confirmed']
        },
        annotations: { title: 'Send a quote request', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
      },
      {
        name: 'check_quote_status',
        title: 'Check a quote request',
        description: `Check the status of a quote request sent to ${shopInfo().name}. Needs the request number and the private status code returned when it was sent.`,
        inputSchema: {
          type: 'object',
          properties: { request_number: { type: 'integer' }, status_code: { type: 'string', maxLength: 40 } },
          required: ['request_number', 'status_code']
        },
        annotations: { title: 'Check a quote request', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
      },
      {
        name: 'get_shop_info',
        title: 'About the shop',
        description: `Contact details, services, turnaround and how to order from ${shopInfo().name}.`,
        inputSchema: { type: 'object', properties: {} },
        annotations: { title: 'About the shop', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
      }
    ];
  }

  async function getPriceEstimate(req, a) {
    const ip = clientIp(req);
    if (!allow('estimate', ip)) fail('Too many estimates from this connection. Please wait a minute.');
    const qty = Number(a.quantity);
    if (!Number.isInteger(qty) || qty < 1 || qty > 10000) fail('quantity must be a whole number from 1 to 10,000.');
    const list = Array.isArray(a.designs) ? a.designs : [];
    if (!list.length || list.length > 6) fail('Give 1 to 6 designs (one per decoration location).');
    const c = retail();
    const designs = list.map((d, i) => {
      if (!d || typeof d !== 'object') fail('Each design must be an object with a method.');
      const m = methodFor(c, d.method);
      const li = levelFor(m, d.option);
      const screens = m.setup.mode === 'perScreen' ? (m.levelLabel.toLowerCase().includes('color') ? ctx.defaultScreens(m, li) : 1) : 0;
      return { id: i + 1, methodId: m.id, levelIndex: li, screens, adderIds: [], location: clean(d.location, 40) || null };
    });
    const g = await garmentCost(ip, a.garment && typeof a.garment === 'object' ? a.garment : null);
    const size = c.sizes.includes('M') ? 'M' : c.sizes[0];
    const priced = Pricing.priceQuote(c, { items: [{ id: 1, blankCost: g.cost || 0, sizes: { [size]: qty }, designIds: designs.map(d => d.id) }],
      designs, charges: [], discount: 0, taxRate: 0 });
    const item = priced.items[1];
    const out = {
      estimate_only: true,
      quantity: qty,
      price_each: item.total / qty ? Pricing.r2(item.total / qty) : 0,
      garment: g.cost ? { style: g.style, description: g.title || null, color: g.color, price_each: item.garmentEach } : null,
      designs: designs.map(d => { const p = priced.designs[d.id]; return {
        location: d.location, method: p.method, option: `${p.level} ${p.levelLabel.toLowerCase()}`.trim(), price_each: p.each,
        setup_fee: p.setup, setup_note: p.setupWaived ? `Setup fee waived: ${p.setupWaived.toLowerCase()}` : (p.setupFull ? `${p.setupLabel}: ${money(p.setupFull)}` : null) }; }),
      setup_fees: priced.totals.setupTotal,
      estimated_total: priced.totals.total,
      notes: [
        'This is an estimate based on the retail price list. The final price comes on the quote the shop sends, after a person reviews the artwork.',
        g.note, 'Sizes 2XL and up usually cost a little more. Sales tax and shipping are not included.',
        ...designs.flatMap(d => priced.designs[d.id].warnings.filter(w => !/Not on any item/.test(w)))
      ].filter(Boolean),
      next_step: 'To get a real quote, use submit_quote_request (after the user confirms the details).'
    };
    return { text: `Estimate: about ${money(out.price_each)} each, ${money(out.estimated_total)} total for ${qty} pieces${priced.totals.setupTotal ? ` (includes ${money(priced.totals.setupTotal)} setup)` : ''}. Estimate only; the shop confirms the final price.`, data: out };
  }

  const pending = new Map(); // email|phone + text -> { at, number, code } to answer retries without making duplicates
  function submitRequest(req, a) {
    const ip = clientIp(req);
    const form = ctx.requestFormSettingsFn();
    if (!form.enabled) fail('This shop isn\'t taking online requests right now. Please call or email them.');
    if (a.customer_confirmed !== true) fail('Show the user what will be sent and get their OK first, then call again with customer_confirmed: true.');
    const name = clean(a.name, 120), email = clean(a.email, 160).toLowerCase(), phone = clean(a.phone, 40);
    if (!name) fail('name is required.');
    if (!email && !phone) fail('An email or phone number is required so the shop can send the quote.');
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail('That email address doesn\'t look right.');
    if (phone && String(phone).replace(/\D/g, '').length < 7) fail('That phone number looks too short.');
    const items = (Array.isArray(a.items) ? a.items : []).slice(0, 3).filter(x => x && typeof x === 'object').map(x => ({
      product: PRODUCTS.includes(x.product) ? x.product : '', color: clean(x.color, 60), style: clean(x.style, 60) }))
      .filter(x => x.product || x.color || x.style);
    const pick = (v, okList, max) => (Array.isArray(v) ? v : []).map(x => clean(x, max)).filter(x => okList.includes(x));
    const notes = cleanText(a.notes);
    if (!items.length && !notes) fail('Say what they need: add items (product, color, style) or notes.');
    let needed = null;
    if (a.needed_by) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(a.needed_by)) || isNaN(new Date(a.needed_by + 'T12:00:00Z'))) fail('needed_by must be a date like 2027-03-15.');
      if (a.needed_by < localDate()) fail('needed_by is in the past.');
      needed = a.needed_by;
    }
    let art = null;
    if (a.artwork_url) {
      let u; try { u = new URL(String(a.artwork_url).trim()); } catch { fail('artwork_url must be a full https:// link.'); }
      if (u.protocol !== 'https:' || u.username || u.password) fail('artwork_url must be a plain https:// link.');
      art = u.toString().slice(0, 500);
    }
    // Same person, same request again within 15 minutes (an AI retrying): hand back the first one.
    const key = crypto.createHash('sha256').update([email || phone, name, notes, JSON.stringify(items)].join('|')).digest('hex');
    const prev = pending.get(key);
    if (prev && Date.now() - prev.at < 15 * 60000) return replyFor(req, prev.number, prev.code, true);
    if (!allow('submit', ip)) fail('Too many requests from this connection. Please try again later or contact the shop directly.');
    if (!ctx.requestCapacityOk()) fail('The shop can\'t take more online requests today. Please call or email them.');
    const info = {
      name, company: clean(a.company, 160), email, phone, contact: ['Email', 'Text', 'Call'].includes(a.preferred_contact) ? a.preferred_contact : '',
      items, products: [...new Set(items.map(it => it.product).filter(Boolean))],
      locations: pick(a.print_locations, LOCATIONS, 40), design_colors: clean(a.design_colors, 120),
      decorations: pick(a.decorations, DECORATIONS, 60),
      quantity: clean(a.quantity, 40), needed_by: needed, details: notes, artwork_url: art,
      source: '', page: 'AI assistant', submitted_at: new Date().toISOString(), ip
    };
    const r = ctx.saveRequest(req, info, [], 'an AI assistant');
    pending.set(key, { at: Date.now(), number: r.number, code: r.statusCode });
    for (const [k, v] of pending) if (Date.now() - v.at > 15 * 60000) pending.delete(k);
    return replyFor(req, r.number, r.statusCode, false);
  }
  function replyFor(req, number, code, repeat) {
    const s = shopInfo();
    return {
      text: `${repeat ? 'This request was already sent' : 'Request sent'}: #${number}. Status code: ${code}. ${s.name} will review it and send a quote${s.email ? ` (questions: ${s.email})` : ''}. Prices are not final until the shop sends the quote.`,
      data: { request_number: number, status_code: code, already_sent: repeat || undefined,
        message: 'A person at the shop will review this and send a quote, usually within one business day. Keep the request number and status code to check on it.',
        artwork: 'If the user has a logo file, they can reply to the shop\'s email with it, or upload it at ' + `${base(req)}/request` }
    };
  }

  function checkStatus(req, a) {
    const ip = clientIp(req);
    if (!allow('status', ip)) fail('Too many checks from this connection. Please wait a minute.');
    const n = Number(a.request_number), code = String(a.status_code || '').trim();
    const q = Number.isInteger(n) && code ? db.prepare('SELECT * FROM quotes WHERE number = ? AND status_code IS NOT NULL').get(n) : null;
    const ok = q && q.status_code.length === code.length && crypto.timingSafeEqual(Buffer.from(q.status_code), Buffer.from(code));
    if (!ok) {
      if (!allow('statusMiss', ip)) fail('Too many wrong codes from this connection. Please try again later.');
      fail('No request matches that number and status code.');
    }
    // The quote link itself is only ever sent to the customer's own email or phone, never returned here:
    // anyone can type someone else's email into a request, so holding a status code mustn't open their quote.
    let status, detail;
    const c = db.prepare('SELECT email, phone FROM customers WHERE id = ?').get(q.customer_id) || {};
    const sentTo = c.email ? 'the email' : c.phone ? 'the phone number' : 'the contact details';
    if (q.archived_at) { status = 'closed'; detail = 'This request is closed. Contact the shop if you still need it.'; }
    else if (q.stage === 'invoice') { status = q.paid_at ? 'paid' : 'invoiced'; detail = q.paid_at ? 'Order complete and paid. Thank you!' : 'The order is done and invoiced.'; }
    else if (q.stage === 'job') { status = q.job_status === 'complete' ? 'ready' : 'in_production';
      detail = q.job_status === 'complete' ? 'The order is finished. The shop will reach out about pickup or delivery.' : 'Approved and in production.'; }
    else if (q.status === 'request') { status = 'received'; detail = 'Received. The shop hasn\'t started the quote yet.'; }
    else if (q.status === 'draft') { status = 'quoting'; detail = 'The shop is working on the quote.'; }
    else if (q.status === 'changes_requested') { status = 'changes_requested'; detail = 'Changes were requested; the shop is updating the quote.'; }
    else if (q.status === 'approved') { status = 'approved'; detail = 'The quote was approved.'; }
    else { status = 'quote_ready'; detail = `The quote is ready and was sent to ${sentTo} on the request. Open the link in that message to see prices and approve it.`; }
    return { text: `Request #${q.number}: ${detail}`,
      data: { request_number: q.number, status, detail, in_hands_date: q.due_date || null } };
  }

  function shopFacts(req) {
    const s = shopInfo(), a = settings(), b = base(req);
    return {
      name: s.name, about: a.about || null, website: a.website || null, phone: s.phone || null, email: s.email || null, address: s.address || null,
      service_area: a.area || null, hours: a.hours || null, turnaround: a.turnaround || null, minimums: a.minimums || null,
      services: retail().methods.filter(m => m.id !== 'specialty-ink').map(m => m.name),
      request_form: `${b}/request`, price_list: a.publishPrices ? `${b}/prices` : null,
      how_to_order: 'Get an estimate with get_price_estimate, then send a request with submit_quote_request. The shop replies with a real quote to approve.'
    };
  }

  const TOOLS = {
    get_price_estimate: getPriceEstimate,
    submit_quote_request: (req, a) => submitRequest(req, a),
    check_quote_status: (req, a) => checkStatus(req, a),
    get_shop_info: req => { const d = shopFacts(req); return { text: `${d.name}${d.phone ? ', ' + d.phone : ''}${d.email ? ', ' + d.email : ''}.`, data: d }; }
  };

  // ---------- MCP over HTTP (JSON-RPC 2.0) ----------
  const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
  const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
  const parseJson = express.json({ limit: '64kb', type: () => true });

  async function handleOne(req, msg) {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return rpcError(msg && msg.id, -32600, 'Invalid request');
    const isNote = msg.id === undefined || msg.id === null;
    const p = msg.params && typeof msg.params === 'object' ? msg.params : {};
    if (isNote) return null; // notifications (initialized, cancelled…) need no answer
    switch (msg.method) {
      case 'initialize': {
        const want = String(p.protocolVersion || '');
        const s = shopInfo();
        return { jsonrpc: '2.0', id: msg.id, result: {
          protocolVersion: VERSIONS.includes(want) ? want : VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'aspen-brand-works-quotes', title: `${s.name} quotes`, version: VERSION },
          instructions: `Tools for ${s.name}, a custom apparel decorator (screen printing, embroidery and more). Use get_price_estimate for ballpark prices and always call them estimates. `
            + 'Use submit_quote_request only after the user confirms the details. The shop reviews every request and sends the real quote.'
        } };
      }
      case 'ping': return { jsonrpc: '2.0', id: msg.id, result: {} };
      case 'tools/list': return { jsonrpc: '2.0', id: msg.id, result: { tools: toolList() } };
      case 'tools/call': {
        const fn = typeof p.name === 'string' && Object.hasOwn(TOOLS, p.name) ? TOOLS[p.name] : null;
        if (!fn) return rpcError(msg.id, -32602, `Unknown tool: ${clean(p.name, 60)}`);
        const args = p.arguments && typeof p.arguments === 'object' && !Array.isArray(p.arguments) ? p.arguments : {};
        try {
          const r = await fn(req, args);
          return { jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: r.text + '\n\n' + JSON.stringify(r.data, null, 2) }], structuredContent: r.data } };
        } catch (e) {
          if (!(e instanceof ToolError)) console.error('[ai tool error]', p.name, e);
          const m = e instanceof ToolError ? e.message : 'Something went wrong. Please try again or contact the shop directly.';
          return { jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: m }], isError: true } };
        }
      }
      case 'resources/list': return { jsonrpc: '2.0', id: msg.id, result: { resources: [] } };
      case 'prompts/list': return { jsonrpc: '2.0', id: msg.id, result: { prompts: [] } };
      default: return rpcError(msg.id, -32601, 'Method not found');
    }
  }

  ctx.lateHandlers.mcp = (req, res) => {
    // Browser-based AI tools need these; no cookies are ever used here, so this is safe.
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept, Mcp-Protocol-Version, Mcp-Session-Id, Authorization');
    res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
    res.setHeader('Cache-Control', 'no-store');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    if (!settings().enabled) return res.status(404).json(rpcError(null, -32000, 'AI access is turned off for this shop.'));
    if (req.method !== 'POST') { res.setHeader('Allow', 'POST, OPTIONS'); return res.status(405).json(rpcError(null, -32000, 'Use POST.')); }
    const pv = req.get('mcp-protocol-version');
    if (pv && !VERSIONS.includes(pv)) return res.status(400).json(rpcError(null, -32000, `Unsupported MCP-Protocol-Version: ${clean(pv, 20)}`));
    if (!allow('all', clientIp(req))) { res.setHeader('Retry-After', '60'); return res.status(429).json(rpcError(null, -32000, 'Too many calls. Please wait a minute.')); }
    parseJson(req, res, async err => {
      if (err) return res.status(err.type === 'entity.too.large' ? 413 : 400).json(rpcError(null, -32700, 'Parse error'));
      const body = req.body;
      if (Array.isArray(body)) return res.status(400).json(rpcError(null, -32600, 'Batches are not supported; send one message at a time.'));
      try {
        const out = await handleOne(req, body);
        if (!out) return res.status(202).end();
        res.json(out);
      } catch (e) {
        console.error('[mcp error]', e);
        res.status(500).json(rpcError(body && body.id, -32603, 'Internal error'));
      }
    });
  };

  // ---------- public pages for AI and search engines ----------
  function priceListMarkdown(req) {
    const c = retail(), s = shopInfo(), a = settings();
    const L = [`# ${s.name} retail price list`, '',
      `Prices per piece for decoration, in US dollars, for retail customers. Updated from the shop's live price list. These are estimates; the final price comes on your quote.`,
      `Request a quote: ${base(req)}/request`, ''];
    if (a.minimums) L.push(`Minimums: ${a.minimums}`, '');
    L.push('## Garments', '', 'Garment (blank) prices depend on the brand and style and are added to the decoration price. Ask for a quote with the style you want, or use the AI tool get_price_estimate.', '');
    const up = Object.entries(c.sizeUpcharges || {}).filter(([, v]) => Number(v) > 0);
    if (up.length) L.push('Larger sizes cost more per piece: ' + up.map(([k, v]) => `${k} +${money(v)}`).join(', ') + '.', '');
    for (const m of c.methods) {
      L.push(`## ${m.name}`, '');
      const cols = m.levels.length > 8 ? m.levels.slice(0, 8) : m.levels;
      L.push(`| Quantity | ${cols.map(l => `${l}${m.levelLabel === 'Colors' ? (l === '1' ? ' color' : ' colors') : ''}`).join(' | ')} |`);
      L.push(`|---|${cols.map(() => '---').join('|')}|`);
      m.qtyBreaks.forEach((q, ri) => L.push(`| ${q}+ | ${cols.map((_, ci) => money(m.prices[ri][ci])).join(' | ')} |`));
      if (m.levels.length > cols.length) L.push('', `Larger ${m.levelLabel.toLowerCase()} (${m.levels.slice(8).join(', ')}) are on the full price list; ask for a quote.`);
      L.push('');
      if (m.setup.mode === 'perScreen') L.push(`${m.setup.label}: ${money(m.setup.fee)} per screen (one screen per color${ctx.screenExtra() && /color/i.test(m.levelLabel) ? `, plus ${ctx.screenExtra()} for an underbase on most prints` : ''}, per design)${m.setup.waiveOverQty ? `, waived over ${m.setup.waiveOverQty} pieces of the same design` : ''}.`);
      if (m.setup.mode === 'perLevel') { const f = [...new Set(m.setup.fees)]; L.push(`${m.setup.label}: ${f.length === 1 ? money(f[0]) : money(Math.min(...f)) + '–' + money(Math.max(...f))} per design, one time.`); }
      const adders = (m.adders || []).filter(x => x.each !== undefined || x.percent !== undefined);
      if (adders.length) L.push('Extras: ' + adders.map(x => `${x.name} ${x.percent !== undefined ? '+' + x.percent + '%' : '+' + money(x.each) + ' each'}`).join('; ') + '.');
      L.push('');
    }
    L.push('Sales tax and shipping are not included.');
    return L.join('\n');
  }

  function llmsTxt(req) {
    const s = shopInfo(), a = settings(), b = base(req);
    const services = retail().methods.filter(m => m.id !== 'specialty-ink').map(m => m.name);
    const L = [`# ${s.name}`, '', `> ${a.about || `${s.name} is a custom apparel decorating shop: ${services.slice(0, 4).join(', ').toLowerCase()} and more, for teams, businesses, schools and events.`}`, ''];
    const facts = [a.area && `Service area: ${a.area}`, a.turnaround && `Typical turnaround: ${a.turnaround}`, a.minimums && `Minimums: ${a.minimums}`, a.hours && `Hours: ${a.hours}`,
      s.address && `Address: ${s.address}`, s.phone && `Phone: ${s.phone}`, s.email && `Email: ${s.email}`].filter(Boolean);
    if (facts.length) L.push(...facts.map(f => `- ${f}`), '');
    L.push(`Services: ${services.join(', ')}.`, '', '## Getting a quote', '',
      `- [Request a quote](${b}/request): online form; a person replies with a quote, usually within one business day.`);
    if (a.publishPrices) L.push(`- [Retail price list](${b}/prices.md): per-piece decoration prices by quantity, plus setup fees, in plain text.`);
    if (a.enabled) {
      L.push('', '## For AI assistants', '',
        `- MCP server: ${b}/mcp (Streamable HTTP, no sign-in needed). Tools: get_price_estimate, submit_quote_request, check_quote_status, get_shop_info.`,
        '- Prices from the tools are estimates. Confirm details with the user before sending a request. The shop reviews every request and sends the final quote.');
    }
    if (a.website) L.push('', '## Optional', '', `- [Website](${a.website})`);
    return L.join('\n') + '\n';
  }

  function schemaJson(req) {
    const s = shopInfo(), a = settings(), b = base(req);
    const o = {
      '@context': 'https://schema.org', '@type': 'LocalBusiness', name: s.name,
      description: a.about || undefined, url: a.website || b, telephone: s.phone || undefined, email: s.email || undefined,
      address: s.address ? { '@type': 'PostalAddress', streetAddress: s.address } : undefined,
      areaServed: a.area || undefined, openingHours: a.hours || undefined,
      hasOfferCatalog: { '@type': 'OfferCatalog', name: 'Custom apparel decoration',
        itemListElement: retail().methods.filter(m => m.id !== 'specialty-ink').map(m => ({ '@type': 'Offer', itemOffered: { '@type': 'Service', name: m.name },
          ...(a.publishPrices ? { priceSpecification: { '@type': 'UnitPriceSpecification', priceCurrency: 'USD', minPrice: Math.min(...m.prices.flat()), unitText: 'per piece' } } : {}) })) },
      potentialAction: { '@type': 'CommunicateAction', name: 'Request a quote', target: `${b}/request` }
    };
    return JSON.parse(JSON.stringify(o));
  }
  ctx.aiSchemaJson = schemaJson; // the request form page includes it too
  const jsonLd = obj => JSON.stringify(obj).replace(/</g, '\\u003c');

  app.get('/llms.txt', (req, res) => res.type('text/plain; charset=utf-8').set('Cache-Control', 'public, max-age=3600').send(llmsTxt(req)));
  app.get('/prices.md', (req, res) => {
    if (!settings().publishPrices) return res.status(404).type('text').send('The price list isn\'t published. Request a quote instead.');
    res.type('text/markdown; charset=utf-8').set('Cache-Control', 'public, max-age=3600').send(priceListMarkdown(req));
  });
  app.get('/prices', (req, res) => {
    if (!settings().publishPrices) return res.status(404).render('error', { title: 'Not found', message: 'The price list isn\'t published. Please request a quote.' });
    res.render('pricing_public', { title: `${shopInfo().name} price list`, md: priceListMarkdown(req), schema: jsonLd(schemaJson(req)), base: base(req) });
  });
  app.get('/robots.txt', (req, res) => res.type('text/plain').send(
    `User-agent: *\nAllow: /request\nAllow: /prices\nAllow: /llms.txt\nDisallow: /\n`));

  // ---------- owner settings ----------
  app.get('/settings/ai', requirePerm('__owner'), (req, res) => {
    const b = base(req);
    const recent = db.prepare("SELECT number, title, created_at FROM quotes WHERE request_info LIKE '%\"page\":\"AI assistant\"%' ORDER BY id DESC LIMIT 10").all();
    res.render('settings_ai', { title: 'AI assistants', s: settings(), b, llms: llmsTxt(req), schema: JSON.stringify(schemaJson(req), null, 2), recent,
      suppliers: ctx.suppliersReady ? ctx.suppliersReady() : {}, formOn: ctx.requestFormSettingsFn().enabled });
  });
  app.post('/settings/ai', requirePerm('__owner'), (req, res) => {
    const b = req.body || {};
    let site = clean(b.website, 200);
    if (site && !/^https?:\/\//i.test(site)) site = 'https://' + site;
    try { if (site) new URL(site); } catch { site = ''; }
    setSetting('aiAccess', {
      enabled: Boolean(b.enabled), publishPrices: Boolean(b.publishPrices), garmentPrices: Boolean(b.garmentPrices),
      about: clean(b.about, 400), website: site, area: clean(b.area, 160), hours: clean(b.hours, 160),
      turnaround: clean(b.turnaround, 160), minimums: clean(b.minimums, 160)
    });
    ctx.logEvent && ctx.logEvent(null, req.user.name, 'Changed AI assistant settings', Boolean(b.enabled) ? 'AI access on' : 'AI access off', clientIp(req));
    flash(req, 'ok', 'AI assistant settings saved.');
    res.redirect('/settings/ai');
  });
};
