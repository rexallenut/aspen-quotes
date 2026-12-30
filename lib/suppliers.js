// SanMar and S&S Activewear: look up styles as you type, your cost by size, stock, and ordering blanks.
//
// Sign-in details come from the host's environment variables (Render → Environment), never from files:
//   SanMar: SANMAR_CUSTOMER_NUMBER, SANMAR_USERNAME, SANMAR_PASSWORD  (SANMAR_ENV=edev for SanMar's test system)
//   S&S:    SS_ACCOUNT_NUMBER, SS_API_KEY
// SanMar is tried first; if a style isn't found there, S&S is tried.
// Ordering: S&S orders are placed through S&S's API (test mode until the owner switches it to live).
// SanMar orders: the app prepares the order list and marks the job ordered; sending it straight to SanMar
// needs SanMar's separate purchase-order approval and is added once their order guide is in hand.
const { XMLParser } = require('fast-xml-parser');

const SIZE_ORDER = ['NB', '3M', '6M', '12M', '18M', '24M', '2T', '3T', '4T', '5T', '5/6T', '6T', 'YXS', 'YS', 'YM', 'YL', 'YXL', 'XS', 'S', 'M', 'L', 'XL', '2XL', 'XXL', '3XL', 'XXXL', '4XL', '5XL', '6XL', 'OSFA', 'S/M', 'M/L', 'L/XL'];
const sizeRank = s => { const i = SIZE_ORDER.indexOf(String(s).toUpperCase()); return i < 0 ? 500 : i; };
// The app's size names (from the price lists) vs. supplier size names.
const SIZE_ALIASES = { XXL: '2XL', XXXL: '3XL', XXXXL: '4XL', XXXXXL: '5XL', 'ONE SIZE': 'OSFA', OS: 'OSFA', OSFM: 'OSFA', 'X-SMALL': 'XS', SMALL: 'S', MEDIUM: 'M', LARGE: 'L', 'X-LARGE': 'XL' };
const appSize = s => { const u = String(s || '').trim().toUpperCase(); return SIZE_ALIASES[u] || u; };
const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
const xmlEsc = s => String(s ?? '').replace(/[<>&'"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));
const asList = v => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]);
const num = v => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

class SupplierError extends Error { constructor(msg, code) { super(msg); this.code = code; } }

module.exports = function (app, ctx) {
  const { db, getSetting, setSetting, requireLogin, requirePerm, flash, logEvent, clientIp, money, loadQuote, localDate, fmtDay, shopInfo, parse } = ctx;
  const parser = new XMLParser({ removeNSPrefix: true, ignoreAttributes: true, parseTagValue: false, trimValues: true });

  // ---------- settings ----------
  const env = process.env;
  const creds = () => ({
    sanmar: { customer: env.SANMAR_CUSTOMER_NUMBER, user: env.SANMAR_USERNAME, pass: env.SANMAR_PASSWORD,
      base: env.SANMAR_BASE || (String(env.SANMAR_ENV).toLowerCase() === 'edev' ? 'https://edev-ws.sanmar.com:8080' : 'https://ws.sanmar.com:8080'),
      test: String(env.SANMAR_ENV).toLowerCase() === 'edev' },
    ss: { account: env.SS_ACCOUNT_NUMBER, key: env.SS_API_KEY, base: env.SS_BASE || 'https://api.ssactivewear.com' }
  });
  const ready = { sanmar: () => { const c = creds().sanmar; return Boolean(c.customer && c.user && c.pass); },
    ss: () => { const c = creds().ss; return Boolean(c.account && c.key); } };
  const SET_DEFAULTS = { ssTestMode: true, ssShipMethod: '1', shipTo: null, confirmEmail: '' };
  const settings = () => ({ ...SET_DEFAULTS, ...(getSetting('supplierSettings', null) || {}) });
  const NAMES = { sanmar: 'SanMar', ss: 'S&S Activewear' };

  // ---------- talking to the suppliers ----------
  async function http(url, opts = {}) {
    let res;
    // No redirects: sign-in details must only ever go to the supplier's own address.
    try { res = await fetch(url, { redirect: 'error', ...opts, signal: AbortSignal.timeout(opts.timeoutMs || 20000) }); }
    catch (e) { throw new SupplierError(e.name === 'TimeoutError' ? 'The supplier took too long to answer. Try again.' : 'Couldn\'t reach the supplier. Try again in a minute.', 'network'); }
    const text = await res.text();
    return { status: res.status, text };
  }

  // SanMar (SOAP web services). The namespace is read from SanMar's own service description when possible.
  const nsCache = new Map();
  async function sanmarNamespace(path, fallback) {
    const c = creds().sanmar, url = `${c.base}${path}?wsdl`;
    if (nsCache.has(url)) return nsCache.get(url);
    let ns = fallback;
    try { const r = await http(url); const m = r.status === 200 && r.text.match(/targetNamespace="([^"]+)"/); if (m) ns = m[1]; } catch {}
    nsCache.set(url, ns);
    return ns;
  }
  async function sanmarCall(path, op, inner, fallbackNs) {
    const ns = await sanmarNamespace(path, fallbackNs);
    const body = `<?xml version="1.0" encoding="UTF-8"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:s="${xmlEsc(ns)}"><soapenv:Header/><soapenv:Body><s:${op}>${inner}</s:${op}></soapenv:Body></soapenv:Envelope>`;
    const r = await http(creds().sanmar.base + path, { method: 'POST', headers: { 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: '""' }, body });
    let doc;
    try { doc = parser.parse(r.text); } catch { throw new SupplierError('SanMar sent back something unexpected.', 'bad_response'); }
    const bodyEl = (doc.Envelope && doc.Envelope.Body) || {};
    if (bodyEl.Fault) throw new SupplierError(`SanMar: ${bodyEl.Fault.faultstring || 'request refused'}`, 'fault');
    const resp = Object.values(bodyEl)[0] || {};
    const ret = resp.return || resp;
    const failed = String(ret.errorOccured ?? ret.errorOccurred ?? 'false') === 'true';
    if (failed) {
      const c = creds().sanmar;
      // SanMar's own words, with the sign-in details blanked out in case they're repeated back.
      let msg = String(ret.message || 'SanMar reported an error.').slice(0, 300);
      for (const secret of [c.pass, c.user, c.customer]) if (secret && String(secret).length >= 3) msg = msg.split(String(secret)).join('•••');
      if (/password|user|auth|credential/i.test(msg)) throw new SupplierError(`SanMar didn't accept the sign-in details. SanMar said: "${msg}"`, 'auth');
      throw new SupplierError(`SanMar: ${msg}`, /not found|no product|invalid style/i.test(msg) ? 'not_found' : 'error');
    }
    return ret;
  }
  const sanmarArg1 = () => { const c = creds().sanmar; return `<arg1><sanMarCustomerNumber>${xmlEsc(c.customer)}</sanMarCustomerNumber><sanMarUserName>${xmlEsc(c.user)}</sanMarUserName><sanMarUserPassword>${xmlEsc(c.pass)}</sanMarUserPassword></arg1>`; };
  const IMPL_NS = 'http://impl.webservice.integration.sanmar.com/';

  async function sanmarStyle(style) {
    const ret = await sanmarCall('/SanMarWebService/SanMarProductInfoServicePort', 'getProductInfoByStyleColorSize',
      `<arg0><color></color><size></size><style>${xmlEsc(style)}</style></arg0>${sanmarArg1()}`, IMPL_NS);
    const rows = asList(ret.listResponse).map(x => {
      const b = x.productBasicInfo || {}, p = x.productPriceInfo || {}, im = x.productImageInfo || {};
      return { style: String(b.style || style).toUpperCase(), brand: b.brandName || '', title: b.productTitle || '', color: b.color || b.catalogColor || '',
        colorKey: b.catalogColor || b.color || '', size: appSize(b.size), supplierSize: b.size, sizeIndex: b.sizeIndex, inventoryKey: b.inventoryKey,
        list: num(p.pieceSalePrice) || num(p.piecePrice), swatch: im.colorSquareImage || '', image: im.frontFlat   // colorSwatchImage is the whole style's color chart, not this color
           || im.colorProductImage || im.productImage || '',
        back: im.backFlat || im.backModel || '' };
    }).filter(r => r.size);
    if (!rows.length) return [];
    // Your own price (SanMar "myPrice") when the pricing service answers.
    try {
      const pr = await sanmarCall('/SanMarWebService/SanMarPricingServicePort', 'getPricing', `<arg0><style>${xmlEsc(style)}</style></arg0>${sanmarArg1()}`, IMPL_NS);
      const mine = new Map();
      for (const x of asList(pr.listResponse)) {
        const price = num(x.myPrice) || num(x.salePrice) || num(x.piecePrice);
        if (price) mine.set(`${String(x.color || '').toLowerCase()}|${appSize(x.size)}`, price);
        if (price && x.inventoryKey && x.sizeIndex !== undefined) mine.set(`k${x.inventoryKey}|${x.sizeIndex}`, price);
      }
      for (const r of rows) {
        const p = mine.get(`k${r.inventoryKey}|${r.sizeIndex}`) || mine.get(`${r.colorKey.toLowerCase()}|${r.size}`) || mine.get(`${r.color.toLowerCase()}|${r.size}`);
        if (p) { r.cost = p; r.yourPrice = true; }
      }
    } catch (e) { if (e.code === 'auth') throw e; }
    for (const r of rows) if (!r.cost) r.cost = r.list;
    return rows;
  }
  async function sanmarStock(style, colorKey) {
    const c = creds().sanmar;
    const ret = await sanmarCall('/SanMarWebService/SanMarWebServicePort', 'getInventoryQtyForStyleColorSize',
      `<arg0>${xmlEsc(c.customer)}</arg0><arg1>${xmlEsc(c.user)}</arg1><arg2>${xmlEsc(c.pass)}</arg2><arg3>${xmlEsc(style)}</arg3><arg4>${xmlEsc(colorKey)}</arg4><arg5></arg5>`,
      'http://webservice.integration.sanmar.com/');
    const out = {};
    const walk = o => {
      if (!o || typeof o !== 'object') return;
      if (Array.isArray(o)) return o.forEach(walk);
      if (o.size !== undefined && o.whse !== undefined) {
        const whse = asList(o.whse).map(w => ({ name: w.whseName || w.whseID, qty: num(w.qty) }));
        const s = appSize(o.size);
        out[s] = { qty: whse.reduce((t, w) => t + w.qty, 0), whse };
        return;
      }
      Object.values(o).forEach(walk);
    };
    walk(ret.response || ret);
    return out;
  }

  // S&S Activewear (REST + JSON). Sign in: account number + API key.
  async function ss(path, opts = {}) {
    const c = creds().ss;
    const r = await http(c.base + path, { ...opts, headers: { Authorization: 'Basic ' + Buffer.from(`${c.account}:${c.key}`).toString('base64'), Accept: 'application/json', ...(opts.headers || {}) } });
    if (r.status === 401 || r.status === 403) throw new SupplierError('S&S didn\'t accept the sign-in details. Check SS_ACCOUNT_NUMBER and SS_API_KEY in Render.', 'auth');
    if (r.status === 404) return null;
    let json; try { json = JSON.parse(r.text); } catch { throw new SupplierError(`S&S sent back something unexpected (status ${r.status}).`, 'bad_response'); }
    if (r.status >= 400) {
      const msg = [json.message, ...asList(json.errors).map(e => `${e.field ? e.field + ': ' : ''}${e.message}`)].filter(Boolean).join(' · ');
      throw new SupplierError(`S&S: ${msg || 'request refused'}`, r.status < 500 ? 'refused' : 'error');
    }
    return json;
  }
  // S&S serves its photos from cdn.ssactivewear.com (www. forwards there).
  const ssImg = p => (p ? `https://cdn.ssactivewear.com/${String(p).replace(/^\//, '')}` : '');
  async function ssStyleIds(term) {
    const found = [];
    const add = list => { for (const s of asList(list)) if (s && s.styleID && !found.some(f => f.styleID === s.styleID)) found.push(s); };
    add(await ss(`/v2/styles/${encodeURIComponent(term)}`));
    if (!found.length) add(await ss(`/v2/styles?search=${encodeURIComponent(term)}`));
    // "NL6210" is SanMar's code for Next Level 6210: try the number part too, and keep styles named exactly that.
    const digits = term.replace(/^[A-Za-z]+(?=\d)/, '');
    if (!found.length && digits !== term) {
      const list = asList(await ss(`/v2/styles?search=${encodeURIComponent(digits)}`));
      add(list.filter(s => String(s.styleName).toUpperCase() === digits.toUpperCase()));
    }
    return found.slice(0, 4);
  }
  // ---------- S&S style list, for partial style numbers ("50" -> 5000, 5000B, 5000L…) ----------
  // Downloaded once a day: only style numbers, brands and names (small). Matching then happens here, instantly.
  let ssList = null, ssListAt = 0, ssListLoading = null, ssListFailedAt = 0;
  const squash = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const initials = brand => String(brand || '').split(/[^A-Za-z0-9]+/).filter(Boolean).map(w => w[0].toUpperCase()).join('');
  async function ssStyleList() {
    if (!ready.ss()) return null;
    if (ssList && Date.now() - ssListAt < 24 * 3600000) return ssList;
    if (ssListLoading) return ssListLoading;
    if (!ssList && Date.now() - ssListFailedAt < 5 * 60000) return null;      // failed recently: don't retry on every keystroke
    ssListLoading = ss('/v2/styles/?fields=styleID,partNumber,brandName,styleName,title', { timeoutMs: 60000 })
      .then(list => {
        const rows = asList(list).filter(s => s && s.styleID && s.styleName).slice(0, 50000).map(s => ({
          id: Number(s.styleID), brand: String(s.brandName || '').slice(0, 60), style: String(s.styleName).slice(0, 40),
          title: String(s.title || '').replace(/<[^>]*>/g, '').slice(0, 120) }));
        rows.forEach(r => { r.key = squash(r.style); r.full = squash(r.brand + r.style); r.init = initials(r.brand); r.brandKey = squash(r.brand); });
        if (rows.length) { ssList = rows; ssListAt = Date.now(); }
        return ssList;
      })
      .catch(e => { ssListFailedAt = Date.now(); console.error('S&S style list download failed:', e.message); return ssList; })
      .finally(() => { ssListLoading = null; });
    return ssListLoading;
  }
  // Styles whose number starts with what was typed. Understands "50", "gildan 50", "nl62" (Next Level 62…), "bc30".
  function matchStyles(list, words) {
    const q = squash(words[0]);
    const two = words.length > 1 ? squash(words[0] + words[1]) : null;
    const lettersDigits = /^([A-Z]+)(\d[A-Z0-9]*)$/.exec(q);
    const scored = [];
    for (const r of list) {
      let score = 0, used = 1;
      if (r.key === q) score = 100;
      else if (two && r.full === two) { score = 95; used = 2; }
      else if (r.full === q) score = 95;
      else if (r.key.startsWith(q)) score = 80 - Math.min(20, r.key.length - q.length);
      else if (two && r.brandKey.startsWith(squash(words[0])) && r.key.startsWith(squash(words[1]))) { score = 75 - Math.min(20, r.key.length - squash(words[1]).length); used = 2; }
      else if (r.full.startsWith(q) && q.length >= 3 && /\d/.test(q)) score = 60;              // "gildan50" typed as one word
      else if (lettersDigits && r.init === lettersDigits[1] && r.key === lettersDigits[2]) score = 96;          // NL6210 = Next Level 6210
      else if (lettersDigits && r.init === lettersDigits[1] && r.key.startsWith(lettersDigits[2])) score = 70 - Math.min(20, r.key.length - lettersDigits[2].length);
      if (score) scored.push({ r, score, used });
    }
    scored.sort((a, b) => b.score - a.score || a.r.key.length - b.r.key.length || a.r.brand.localeCompare(b.r.brand) || a.r.key.localeCompare(b.r.key, undefined, { numeric: true }));
    return scored.slice(0, 12);
  }
  async function ssStyleById(id) {
    const rows = [];
    for (const p of asList(await ss(`/v2/products/?styleid=${encodeURIComponent(id)}`))) {
      rows.push({ style: `${p.brandName} ${p.styleName}`.trim(), brand: p.brandName, title: '', color: p.colorName, colorKey: p.colorCode || p.colorName,
        size: appSize(p.sizeName), supplierSize: p.sizeName, sizeOrder: p.sizeOrder, sku: p.sku,
        cost: num(p.customerPrice) || num(p.salePrice) || num(p.piecePrice), yourPrice: num(p.customerPrice) > 0, list: num(p.piecePrice),
        qty: num(p.qty), whse: asList(p.warehouses).map(w => ({ name: w.warehouseAbbr, qty: num(w.qty) })),
        swatch: ssImg(p.colorSwatchImage), image: ssImg(p.colorFrontImage), back: ssImg(p.colorBackImage), hex: p.color1 || '' });
    }
    return rows;
  }
  async function ssStyle(term) {
    const styles = await ssStyleIds(term);
    const rows = [];
    for (const st of styles) {
      for (const p of asList(await ss(`/v2/products/?styleid=${encodeURIComponent(st.styleID)}`))) {
        rows.push({ style: `${p.brandName} ${p.styleName}`.trim(), brand: p.brandName, title: st.title || '', color: p.colorName, colorKey: p.colorCode || p.colorName,
          size: appSize(p.sizeName), supplierSize: p.sizeName, sizeOrder: p.sizeOrder, sku: p.sku,
          cost: num(p.customerPrice) || num(p.salePrice) || num(p.piecePrice), yourPrice: num(p.customerPrice) > 0, list: num(p.piecePrice),
          qty: num(p.qty), whse: asList(p.warehouses).map(w => ({ name: w.warehouseAbbr, qty: num(w.qty) })),
          swatch: ssImg(p.colorSwatchImage), image: ssImg(p.colorFrontImage), back: ssImg(p.colorBackImage), hex: p.color1 || '' });
      }
    }
    return rows;
  }

  // ---------- looking things up (cached for 15 minutes; stock for 5) ----------
  const cache = new Map(), inflight = new Map();
  async function cached(key, ms, fn) {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < ms) return hit.value;
    if (inflight.has(key)) return inflight.get(key);          // the same lookup already on its way: share it
    const p = fn().then(value => {
      cache.delete(key); cache.set(key, { at: Date.now(), value });
      while (cache.size > 300) cache.delete(cache.keys().next().value);    // keep the newest 300
      return value;
    }).finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
  }
  // Style numbers and brand names: letters, digits, spaces, & + - only (nothing that could change the supplier's web address).
  const cleanTerm = t => { const s = String(t || '').trim().replace(/\s+/g, ' '); return /^[A-Za-z0-9][A-Za-z0-9 &+-]{0,39}$/.test(s) ? s : null; };
  // One entry per style + color, sizes sorted, with the cost per size.
  function groupColors(source, rows) {
    const by = new Map();
    for (const r of rows) {
      const k = `${r.style}|${r.color}`;
      const g = by.get(k) || { source, sourceName: NAMES[source], style: r.style, brand: r.brand, title: r.title, color: r.color, colorKey: r.colorKey,
        swatch: r.swatch, image: r.image, back: r.back || '', hex: r.hex || '', yourPrice: false, sizes: [] };
      if (!g.sizes.some(s => s.size === r.size)) {
        g.sizes.push({ size: r.size, supplierSize: r.supplierSize, cost: r2(r.cost), sku: r.sku, inventoryKey: r.inventoryKey, sizeIndex: r.sizeIndex,
          qty: r.qty, whse: r.whse, order: r.sizeOrder });
      }
      g.yourPrice = g.yourPrice || Boolean(r.yourPrice);
      by.set(k, g);
    }
    return [...by.values()].map(g => {
      g.sizes.sort((a, b) => sizeRank(a.size) - sizeRank(b.size) || String(a.order || '').localeCompare(String(b.order || '')));
      const costs = g.sizes.map(s => s.cost).filter(Boolean);
      // Blank cost for the quote: the usual adult sizes' price (bigger sizes are covered by the price list's size upcharges).
      const base = g.sizes.filter(s => ['S', 'M', 'L', 'XL'].includes(s.size)).map(s => s.cost).filter(Boolean);
      g.baseCost = r2(base.length ? Math.max(...base) : costs.length ? Math.min(...costs) : 0);
      g.minCost = costs.length ? r2(Math.min(...costs)) : 0; g.maxCost = costs.length ? r2(Math.max(...costs)) : 0;
      return g;
    });
  }
  async function lookup(styleTerm) {
    const term = cleanTerm(styleTerm);
    if (!term) return { source: null, colors: [], tried: [] };
    const tried = [];
    if (ready.sanmar()) {
      tried.push('sanmar');
      try {
        const rows = await cached(`sm:${term.toUpperCase()}`, 15 * 60000, () => sanmarStyle(term.toUpperCase()));
        if (rows.length) return { source: 'sanmar', colors: groupColors('sanmar', rows) };
      } catch (e) { if (e.code !== 'not_found') { if (!ready.ss()) throw e; } }
    }
    if (ready.ss()) {
      tried.push('ss');
      const rows = await cached(`ss:${term.toUpperCase()}`, 15 * 60000, () => ssStyle(term));
      if (rows.length) return { source: 'ss', colors: groupColors('ss', rows) };
    }
    return { source: null, colors: [], tried };
  }
  // "nl6210 blue" -> style NL6210, colors containing "blue". Also "gildan 5000 navy".
  async function search(q, opts = {}) {
    const words = String(q || '').trim().slice(0, 80).split(/\s+/).filter(Boolean).slice(0, 8);
    // A style picked from the suggestions: its colors straight from S&S (any words typed after it pick the color).
    if (opts.ssStyleId) {
      const id = Number(opts.ssStyleId);
      if (!Number.isInteger(id) || id <= 0 || !ready.ss()) return { results: [], message: 'That style isn\'t available.' };
      const list = await ssStyleList();
      const meta = list && list.find(r => r.id === id);
      const rows = await cached(`ssid:${id}`, 15 * 60000, () => ssStyleById(id));
      if (!rows.length) return { results: [], message: 'S&S has no colors for that style right now.' };
      rows.forEach(r => { r.title = meta ? meta.title : ''; });
      const colors = groupColors('ss', rows), cw = words.map(w => w.toLowerCase());
      const matches = colors.filter(c => cw.every(w => c.color.toLowerCase().includes(w)));
      return { source: 'ss', sourceName: NAMES.ss, total: colors.length, results: (cw.length && matches.length ? matches : colors).slice(0, 60),
        message: cw.length && !matches.length ? `No "${words.join(' ')}" color. Showing all ${colors.length} colors.` : null };
    }
    if (!words.length || words[0].length < 2) return { results: [], message: 'Type a style number, like PC54 or NL6210 blue.' };
    // Partial style number: suggest S&S styles right away (no waiting on the suppliers), unless it's an exact style.
    const list = await ssStyleList();
    if (list && !opts.noSuggest) {
      const hits = matchStyles(list, words);
      if (hits.length) {
        const full = hits.filter(h => h.score >= 95);
        const unique = full.length === 1 ? full[0] : null;       // two brands can share a number like 5000
        // SanMar comes first: a complete SanMar style shows its SanMar colors.
        if (ready.sanmar()) {
          try {
            const term = cleanTerm(unique && unique.used === 2 ? words[1] : words[0]);
            const rows = term ? await cached(`sm:${term.toUpperCase()}`, 15 * 60000, () => sanmarStyle(term.toUpperCase())) : [];
            if (rows.length) return search(q, { noSuggest: true });
          } catch {}
        }
        // Go straight to the colors when the style is complete and either a color was typed ("5000 black")
        // or nothing else starts with it. Otherwise list the styles, exact match first ("500" -> 500, 5000, 5000B…).
        if (unique && (words.length > unique.used || hits.length === 1)) {
          return search(words.slice(unique.used).join(' '), { ssStyleId: unique.r.id });
        }
        return { styles: hits.map(h => ({ source: 'ss', sourceName: NAMES.ss, ssStyleId: h.r.id, brand: h.r.brand, style: h.r.style, title: h.r.title,
          colorWords: words.slice(h.used).join(' ') })), results: [], message: null };
      }
    }
    // Style numbers have digits; a first word without any ("gildan 5000 navy") is a brand, so try brand + style first.
    const brandFirst = words.length > 1 && /^[a-z&+-]+$/i.test(words[0]);
    let found = { colors: [] }, colorWords = [];
    if (brandFirst) { found = await lookup(`${words[0]} ${words[1]}`); colorWords = words.slice(2); }
    if (!found.colors.length) { found = await lookup(words[0]); colorWords = words.slice(1); }
    if (!found.colors.length) {
      const where = found.tried && found.tried.length ? found.tried.map(s => NAMES[s]).join(' or ') : 'any supplier (none are connected yet)';
      return { results: [], message: `No style "${words[0].toUpperCase()}" at ${where}.` };
    }
    const cw = colorWords.map(w => w.toLowerCase());
    const matches = found.colors.filter(c => cw.every(w => c.color.toLowerCase().includes(w)));
    return { source: found.source, sourceName: NAMES[found.source], total: found.colors.length,
      results: (cw.length ? matches : found.colors).slice(0, 40),
      message: cw.length && !matches.length ? `No "${colorWords.join(' ')}" color for ${found.colors[0].style}. Showing all ${found.colors.length} colors.` : null,
      allColors: cw.length && !matches.length ? found.colors.slice(0, 40) : undefined };
  }
  async function stock(source, style, colorKey) {
    style = cleanTerm(style);
    if (!style) throw new SupplierError('That isn\'t a style number.', 'input');
    if (source === 'sanmar') return cached(`smstock:${style}|${colorKey}`, 5 * 60000, () => sanmarStock(style, colorKey));
    const term = style;
    const rows = await cached(`ssstock:${term.toUpperCase()}`, 5 * 60000, () => ssStyle(term));
    const out = {};
    for (const r of rows.filter(r => r.colorKey === colorKey || r.color === colorKey)) out[r.size] = { qty: r.qty, whse: r.whse };
    return out;
  }
  ctx.supplierSearch = search;

  const friendly = e => (e instanceof SupplierError ? e.message : 'Something went wrong talking to the supplier.');
  const lookupHits = new Map();
  app.get('/suppliers/search', requireLogin, requirePerm('edit_quotes'), async (req, res) => {
    const now = Date.now(), w = lookupHits.get(req.user.id) || { start: now, n: 0 };
    if (now - w.start > 60000) { w.start = now; w.n = 0; }
    lookupHits.set(req.user.id, w);
    if (++w.n > 90) return res.json({ ok: false, results: [], message: 'Too many lookups in a minute. Wait a moment.' });
    try { res.json({ ok: true, ...(await search(req.query.q, { ssStyleId: req.query.ss_style })) }); }
    catch (e) { if (!(e instanceof SupplierError)) console.error('Supplier search failed:', e); res.json({ ok: false, results: [], message: friendly(e) }); }
  });
  app.get('/suppliers/stock', requireLogin, requirePerm('edit_quotes', 'order_blanks'), async (req, res) => {
    const source = req.query.source === 'ss' ? 'ss' : 'sanmar';
    if (!ready[source]()) return res.json({ ok: false, message: `${NAMES[source]} isn't connected.` });
    try { res.json({ ok: true, sizes: await stock(source, String(req.query.style || '').slice(0, 60), String(req.query.color || '').slice(0, 60)) }); }
    catch (e) { res.json({ ok: false, message: friendly(e) }); }
  });

  // What a garment remembers about where it came from (so blanks can be ordered later).
  ctx.cleanCatalog = raw => {
    const c = typeof raw === 'string' ? (raw.length < 8000 ? parse(raw, null) : null) : raw;
    if (!c || typeof c !== 'object' || !['sanmar', 'ss'].includes(c.source)) return null;
    const str = (v, n = 80) => String(v ?? '').slice(0, n);
    const sizes = {};
    for (const [k, v] of Object.entries(c.sizes || {}).slice(0, 40)) {
      if (!v || typeof v !== 'object') continue;
      sizes[str(k, 12)] = { cost: r2(Math.min(10000, Math.max(0, num(v.cost)))), sku: v.sku ? str(v.sku, 40) : undefined,
        inventoryKey: v.inventoryKey ? str(v.inventoryKey, 20) : undefined, sizeIndex: v.sizeIndex !== undefined ? str(v.sizeIndex, 10) : undefined,
        supplierSize: v.supplierSize ? str(v.supplierSize, 20) : undefined };
    }
    return JSON.stringify({ source: c.source, style: str(c.style), color: str(c.color), colorKey: str(c.colorKey), sizes });
  };

  // ---------- ordering blanks ----------
  function orderLines(data) {
    const lines = [], unlinked = [];
    for (const it of data.items.filter(i => i.kind !== 'product')) {
      const cat = parse(it.catalog, null);
      const sizes = Object.entries(it.sizes || {}).filter(([, n]) => n > 0);
      if (!sizes.length) continue;
      if (!cat || !['sanmar', 'ss'].includes(cat.source)) { unlinked.push(it); continue; }
      for (const [size, qty] of sizes) {
        const s = (cat.sizes || {})[size] || {};
        lines.push({ itemId: it.id, key: `${it.id}_${size}`, source: cat.source, style: cat.style, color: cat.color, colorKey: cat.colorKey, size,
          supplierSize: s.supplierSize || size, qty, cost: num(s.cost) || it.blankCost, sku: s.sku, inventoryKey: s.inventoryKey, sizeIndex: s.sizeIndex,
          missing: cat.source === 'ss' ? !s.sku : !(s.inventoryKey || cat.style) });
      }
    }
    return { lines, unlinked };
  }
  const orderLog = qid => db.prepare(`SELECT o.*, u.name AS by_name FROM supplier_orders o LEFT JOIN users u ON u.id = o.created_by WHERE o.quote_id = ? ORDER BY o.id DESC`).all(qid);
  ctx.supplierOrdersFor = qid => db.prepare("SELECT supplier, order_numbers, test, method, created_at FROM supplier_orders WHERE quote_id = ? AND status = 'placed' ORDER BY id DESC").all(qid);

  function jobFor(req, res) {
    const data = loadQuote(Number(req.params.id));
    if (!data || data.q.stage === 'quote') { flash(req, 'err', 'Blanks are ordered from a job.'); res.redirect(data ? `/quotes/${data.q.id}` : '/jobs'); return null; }
    return data;
  }
  app.get('/jobs/:id(\\d+)/order-blanks', requireLogin, requirePerm('order_blanks'), async (req, res) => {
    const data = jobFor(req, res); if (!data) return;
    const { lines, unlinked } = orderLines(data);
    const groups = {};
    for (const l of lines) (groups[l.source] = groups[l.source] || []).push(l);
    const stockNotes = {};
    for (const [source, ls] of Object.entries(groups)) {
      if (!ready[source]()) { stockNotes[source] = `${NAMES[source]} isn't connected, so stock can't be checked.`; continue; }
      for (const combo of [...new Set(ls.map(l => `${l.style}|||${l.colorKey}`))]) {
        const [style, colorKey] = combo.split('|||');
        try {
          const st = await stock(source, style, colorKey);
          for (const l of ls.filter(x => x.style === style && x.colorKey === colorKey)) l.stock = st[l.size] || { qty: 0, whse: [] };
        } catch (e) { stockNotes[source] = friendly(e); }
      }
    }
    const safe = v => { const t = String(v ?? ''); return /^[=+\-@\t\r]/.test(t) ? "'" + t : t; };
    res.render('order_blanks', { title: `Order blanks · Job #${data.q.number}`, data, groups, unlinked, stockNotes, NAMES, set: settings(), token: formToken(req), safe,
      unknown: db.prepare("SELECT * FROM supplier_orders WHERE quote_id = ? AND status IN ('unknown', 'pending') ORDER BY id").all(data.q.id),
      ready: { sanmar: ready.sanmar(), ss: ready.ss() }, orders: orderLog(data.q.id), shipTo: shipTo() });
  });

  function shipTo() {
    const s = settings().shipTo, shop = shopInfo();
    if (s && s.address) return s;
    const lines = String(shop.address || '').split(/\n/).map(x => x.trim()).filter(Boolean);
    const m = (lines[lines.length - 1] || '').match(/^(.*?),?\s+([A-Z]{2})\s+(\d{5})/);
    return { customer: shop.name, attn: '', address: lines[0] || '', city: m ? m[1] : '', state: m ? m[2] : '', zip: m ? m[3] : '', residential: false };
  }
  function qtyFromBody(body, lines) {
    const out = lines.map(l => {
      const raw = body[`q_${l.key}`];
      if (raw !== undefined && (typeof raw !== 'string' || !/^\d{1,5}$/.test(raw.trim()))) throw new SupplierError(`Check the quantity for ${l.style} ${l.color} ${l.size}: whole numbers only.`, 'input');
      const qty = raw === undefined ? l.qty : Number(raw.trim());
      if (qty > 10000) throw new SupplierError(`${l.style} ${l.color} ${l.size}: 10,000 is the most per line.`, 'input');
      return { ...l, jobQty: l.qty, qty };
    });
    const big = out.filter(l => l.qty > Math.max(l.jobQty * 1.5, l.jobQty + 12));
    if (big.length && body.extra !== '1') throw new SupplierError(`You're ordering a lot more than the job needs (${big.map(l => `${l.size}: ${l.qty} vs ${l.jobQty}`).join(', ')}). Tick "Yes, order extra" if that's right.`, 'input');
    return out.filter(l => l.qty > 0);
  }
  // One-use form code, so a double-click can't send the same order twice.
  function formToken(req) { const t = require('crypto').randomBytes(12).toString('hex'); (req.session.orderTokens = (req.session.orderTokens || []).slice(-9)).push(t); return t; }
  function useToken(req) {
    const t = String(req.body.token || ''), list = req.session.orderTokens || [], i = list.indexOf(t);
    if (!t || i < 0) throw new SupplierError('This form was already sent, or it\'s out of date. The page has been refreshed; check the orders below before trying again.', 'dup');
    list.splice(i, 1);
  }
  function markOrdered(req, data, text) {
    const q = data.q;
    if (q.job_status === 'new') db.prepare("UPDATE quotes SET job_status = 'ordered' WHERE id = ?").run(q.id);
    if (!q.order_date) db.prepare('UPDATE quotes SET order_date = ? WHERE id = ?').run(localDate(), q.id);
    logEvent(q.id, req.user.name, 'Ordered blanks', text, clientIp(req));
  }

  // S&S: place the order through the API.
  // Money safety: the order is written down as "pending" BEFORE it's sent (only one pending per job), the form can
  // only be sent once, the person must have seen the same test/live mode, every item code is checked against S&S's
  // own list for that style, color and size, and an unclear answer from S&S blocks the job until someone checks.
  async function verifySkus(lines) {
    const byStyle = new Map();
    for (const l of lines) {
      if (!byStyle.has(l.style)) byStyle.set(l.style, await cached(`ss:${l.style.toUpperCase()}`, 15 * 60000, () => ssStyle(l.style)));
      const ok = byStyle.get(l.style).some(r => r.sku === l.sku && (r.colorKey === l.colorKey || r.color === l.color) && r.size === l.size);
      if (!ok) throw new SupplierError(`${l.style} ${l.color} ${l.size} doesn't match S&S's item list. Re-pick that garment on the job with "Find a style".`, 'input');
    }
  }
  app.post('/jobs/:id(\\d+)/order-blanks/ss', requireLogin, requirePerm('order_blanks'), async (req, res) => {
    const data = jobFor(req, res); if (!data) return;
    const back = `/jobs/${data.q.id}/order-blanks`;
    const set = settings(), to = shipTo();
    let rowId = null;
    try {
      useToken(req);
      if (!ready.ss()) throw new SupplierError('S&S isn\'t connected. Add SS_ACCOUNT_NUMBER and SS_API_KEY in Render.', 'config');
      const test = Boolean(set.ssTestMode);
      if (req.body.mode !== (test ? 'test' : 'live')) throw new SupplierError(`Ordering was just switched to ${test ? 'test mode' : 'LIVE'}. The page has been refreshed; check it and send again.`, 'input');
      const lines = qtyFromBody(req.body, orderLines(data).lines.filter(l => l.source === 'ss'));
      if (!lines.length) throw new SupplierError('Nothing to order from S&S.', 'input');
      const unlinked = lines.filter(l => !l.sku);
      if (unlinked.length) throw new SupplierError(`These sizes aren't linked to an S&S item: ${unlinked.map(l => `${l.style} ${l.color} ${l.size}`).join(', ')}. Set them to 0 or re-pick the garment.`, 'input');
      if (!test && !(set.shipTo && set.shipTo.address)) throw new SupplierError('Save a ship-to address under Admin → Suppliers before placing live orders.', 'config');
      if (!to.address || !to.city || !/^[A-Z]{2}$/.test(to.state) || !/^\d{5}$/.test(to.zip)) throw new SupplierError('Set the ship-to address under Admin → Suppliers first.', 'config');
      await verifySkus(lines);
      const payload = {
        shippingAddress: { customer: to.customer || shopInfo().name, attn: to.attn || req.user.name, address: to.address, city: to.city, state: to.state, zip: to.zip, residential: Boolean(to.residential) },
        shippingMethod: String(set.ssShipMethod || '1'), poNumber: `${data.q.number}`, emailConfirmation: set.confirmEmail || '',
        testOrder: test, autoselectWarehouse: true, rejectLineErrors: true,
        lines: lines.map(l => ({ identifier: l.sku, qty: l.qty }))
      };
      const linesJson = JSON.stringify(lines.map(l => ({ style: l.style, color: l.color, size: l.size, qty: l.qty, sku: l.sku })));
      // Write it down first. Refuse if an earlier order is still being sent or unconfirmed, or (live) already placed.
      db.exec('BEGIN IMMEDIATE');
      try {
        const open = db.prepare("SELECT id FROM supplier_orders WHERE quote_id = ? AND supplier = 'ss' AND status IN ('pending', 'unknown')").get(data.q.id);
        if (open) throw new SupplierError('An S&S order for this job is still being sent or wasn\'t confirmed. Sort that out below first.', 'dup');
        if (!test && req.body.again !== '1' && db.prepare("SELECT 1 FROM supplier_orders WHERE quote_id = ? AND supplier = 'ss' AND test = 0 AND status = 'placed'").get(data.q.id)) {
          throw new SupplierError('This job already has a live S&S order. If you really need another, tick "Place another order" and send again.', 'dup');
        }
        rowId = Number(db.prepare(`INSERT INTO supplier_orders (quote_id, supplier, method, test, po_number, lines, status, created_by)
          VALUES (?, 'ss', 'api', ?, ?, ?, 'pending', ?)`).run(data.q.id, test ? 1 : 0, payload.poNumber, linesJson, req.user.id).lastInsertRowid);
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
      let resp;
      try {
        resp = await ss('/v2/orders/', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), timeoutMs: 90000 });
      } catch (e) {
        if (e instanceof SupplierError && (e.code === 'refused' || e.code === 'auth')) {    // S&S clearly said no: nothing was ordered
          db.prepare("UPDATE supplier_orders SET status = 'failed', response = ? WHERE id = ?").run(e.message.slice(0, 2000), rowId);
          throw e;
        }
        db.prepare("UPDATE supplier_orders SET status = 'unknown', response = ? WHERE id = ?").run(String(e.message || e).slice(0, 2000), rowId);
        logEvent(data.q.id, req.user.name, 'S&S order not confirmed', `PO ${payload.poNumber}: ${e.message || e}`, clientIp(req));
        throw new SupplierError(`S&S didn't give a clear answer, so the order MAY have gone through. Don't order again yet: check your S&S account for PO ${payload.poNumber}, then tell the app below whether it was placed.`, 'unknown');
      }
      const orders = asList(resp);
      if (!orders.length) {
        db.prepare("UPDATE supplier_orders SET status = 'unknown', response = ? WHERE id = ?").run('Empty reply from S&S', rowId);
        throw new SupplierError(`S&S answered without an order number, so the order MAY have gone through. Check your S&S account for PO ${payload.poNumber}, then tell the app below.`, 'unknown');
      }
      const numbers = orders.map(o => o.orderNumber).filter(Boolean);
      const total = r2(orders.reduce((t, o) => t + num(o.total), 0));
      db.prepare("UPDATE supplier_orders SET status = 'placed', order_numbers = ?, total = ?, response = ? WHERE id = ?")
        .run(numbers.join(', '), total, JSON.stringify(resp).slice(0, 20000), rowId);
      const pcs = lines.reduce((t, l) => t + l.qty, 0);
      if (test) {
        logEvent(data.q.id, req.user.name, 'Test order to S&S', `${pcs} pcs. S&S accepted it and cancelled it (test mode).`, clientIp(req));
        flash(req, 'ok', `Test order worked: S&S accepted ${pcs} pieces${numbers.length ? ' (order ' + numbers.join(', ') + ')' : ''} and cancelled it, because test mode is on. Switch to live under Admin → Suppliers.`);
      } else {
        markOrdered(req, data, `S&S order ${numbers.join(', ')}: ${pcs} pcs${total ? ', ' + money(total) : ''}`);
        flash(req, 'ok', `Ordered from S&S: ${pcs} pieces. Order ${numbers.join(', ') || '(number pending)'}${total ? ', ' + money(total) : ''}.`);
      }
    } catch (e) {
      if (!(e instanceof SupplierError)) {
        console.error('S&S order failed:', e);
        if (rowId) db.prepare("UPDATE supplier_orders SET status = 'unknown', response = ? WHERE id = ? AND status = 'pending'").run('App error: ' + String(e.message).slice(0, 500), rowId);
      }
      flash(req, 'err', friendly(e));
    }
    res.redirect(back);
  });
  // After an unclear answer: someone checked their S&S account and says whether the order is there.
  app.post('/jobs/:id(\\d+)/order-blanks/resolve/:oid(\\d+)', requireLogin, requirePerm('order_blanks'), (req, res) => {
    const data = jobFor(req, res); if (!data) return;
    const o = db.prepare("SELECT * FROM supplier_orders WHERE id = ? AND quote_id = ? AND status = 'unknown'").get(Number(req.params.oid), data.q.id);
    if (o) {
      if (req.body.outcome === 'placed') {
        const ref = String(req.body.order_number || '').trim().slice(0, 40);
        db.prepare("UPDATE supplier_orders SET status = 'placed', order_numbers = ? WHERE id = ?").run(ref || null, o.id);
        if (!o.test) markOrdered(req, data, `S&S order ${ref || '(confirmed on S&S)'}: checked by ${req.user.name}`);
        flash(req, 'ok', 'Recorded as placed.');
      } else if (req.body.outcome === 'not_placed') {
        db.prepare("UPDATE supplier_orders SET status = 'failed' WHERE id = ?").run(o.id);
        logEvent(data.q.id, req.user.name, 'S&S order checked: not placed', `PO ${o.po_number}`, clientIp(req));
        flash(req, 'ok', 'Recorded as not placed. You can send the order again.');
      }
    }
    res.redirect(`/jobs/${data.q.id}/order-blanks`);
  });

  // SanMar: until SanMar's purchase-order connection is approved, the app prepares the list and records the order.
  app.get('/jobs/:id(\\d+)/order-blanks/sanmar.csv', requireLogin, requirePerm('order_blanks'), (req, res) => {
    const data = jobFor(req, res); if (!data) return;
    const lines = orderLines(data).lines.filter(l => l.source === 'sanmar');
    const cell = v => { let s = String(v ?? ''); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    const rows = [['Style', 'Color', 'Size', 'Quantity'], ...lines.map(l => [l.style, l.color, l.supplierSize, l.qty])];
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="sanmar-job-${data.q.number}.csv"`);
    res.send('﻿' + rows.map(r => r.map(cell).join(',')).join('\r\n'));
  });
  app.post('/jobs/:id(\\d+)/order-blanks/sanmar-done', requireLogin, requirePerm('order_blanks'), (req, res) => {
    const data = jobFor(req, res); if (!data) return;
    try {
      useToken(req);
      const lines = qtyFromBody(req.body, orderLines(data).lines.filter(l => l.source === 'sanmar'));
      if (!lines.length) throw new SupplierError('There are no SanMar blanks to mark as ordered.', 'input');
      const ref = String(req.body.order_number || '').trim().slice(0, 40);
      const pcs = lines.reduce((t, l) => t + l.qty, 0);
      db.prepare(`INSERT INTO supplier_orders (quote_id, supplier, method, test, po_number, order_numbers, total, lines, created_by)
        VALUES (?, 'sanmar', 'manual', 0, ?, ?, ?, ?, ?)`).run(data.q.id, `${data.q.number}`, ref || null, r2(lines.reduce((t, l) => t + l.qty * l.cost, 0)),
        JSON.stringify(lines.map(l => ({ style: l.style, color: l.color, size: l.size, qty: l.qty }))), req.user.id);
      markOrdered(req, data, `SanMar${ref ? ' order ' + ref : ''}: ${pcs} pcs (entered on SanMar.com)`);
      flash(req, 'ok', `Recorded the SanMar order${ref ? ' ' + ref : ''} (${pcs} pieces). The job is marked "Blanks ordered".`);
    } catch (e) { flash(req, 'err', friendly(e)); }
    res.redirect(`/jobs/${data.q.id}/order-blanks`);
  });

  // ---------- Admin -> Suppliers ----------
  const SS_METHODS = [['1', 'Ground (S&S picks the carrier)'], ['40', 'UPS Ground'], ['14', 'FedEx Ground'], ['16', 'UPS 3 Day Select'], ['3', 'UPS 2nd Day Air'],
    ['2', 'UPS Next Day Air'], ['21', 'UPS Next Day Air Saver'], ['6', 'Will Call / pick up'], ['54', 'Economy (S&S picks the cheapest freight)']];
  const page = (req, res, extra = {}) => res.render('settings_suppliers', { title: 'Suppliers', set: settings(), shipTo: shipTo(), SS_METHODS, NAMES,
    status: { sanmar: { ready: ready.sanmar(), test: creds().sanmar.test }, ss: { ready: ready.ss() } }, results: null, ...extra });
  app.get('/settings/suppliers', requireLogin, requirePerm('__owner'), (req, res) => page(req, res));
  app.post('/settings/suppliers', requireLogin, requirePerm('__owner'), (req, res) => {
    const b = req.body, s = settings();
    const to = { customer: String(b.ship_customer || '').trim().slice(0, 60), attn: String(b.ship_attn || '').trim().slice(0, 60),
      address: String(b.ship_address || '').trim().slice(0, 100), city: String(b.ship_city || '').trim().slice(0, 60),
      state: String(b.ship_state || '').trim().toUpperCase().slice(0, 2), zip: String(b.ship_zip || '').trim().slice(0, 5), residential: Boolean(b.ship_residential) };
    if (to.address && (!/^[A-Z]{2}$/.test(to.state) || !/^\d{5}$/.test(to.zip) || !to.city)) { flash(req, 'err', 'The ship-to address needs a city, a 2-letter state and a 5-digit ZIP.'); return res.redirect('/settings/suppliers'); }
    const email = String(b.confirmEmail || '').trim().slice(0, 120);
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { flash(req, 'err', 'That confirmation email doesn\'t look right.'); return res.redirect('/settings/suppliers'); }
    const live = b.ssMode === 'live';
    if (live && s.ssTestMode) logEvent(null, req.user.name, 'S&S ordering switched to LIVE', '', clientIp(req));
    setSetting('supplierSettings', { ...s, ssTestMode: !live, ssShipMethod: SS_METHODS.some(m => m[0] === b.ssShipMethod) ? b.ssShipMethod : '1',
      shipTo: to.address ? to : null, confirmEmail: email });
    flash(req, 'ok', live ? 'Saved. S&S orders are LIVE: they will really be placed and billed.' : 'Saved. S&S orders are in test mode.');
    res.redirect('/settings/suppliers');
  });
  app.post('/settings/suppliers/test', requireLogin, requirePerm('__owner'), async (req, res) => {
    const results = {};
    for (const [source, style] of [['sanmar', 'PC54'], ['ss', 'Gildan 5000']]) {
      if (!ready[source]()) { results[source] = { ok: false, msg: 'Not connected: sign-in details aren\'t set in Render.' }; continue; }
      try {
        const rows = source === 'sanmar' ? await sanmarStyle(style) : await ssStyle(style);
        const g = groupColors(source, rows);
        results[source] = rows.length ? { ok: true, msg: `Connected. Found ${style}: ${g.length} colors${g.some(x => x.yourPrice) ? ', with your prices' : ' (your own prices weren\'t returned; ask them to turn on customer pricing)'}.` }
          : { ok: false, msg: `Signed in, but ${style} wasn't found.` };
      } catch (e) { results[source] = { ok: false, msg: friendly(e) }; }
    }
    page(req, res, { results });
  });

  ctx.suppliersReady = () => ({ sanmar: ready.sanmar(), ss: ready.ss() });
  // For the website: one style's colors, sizes and photos. prefer: 'ss' or 'sanmar'. With S&S, the brand picks the right
  // style when two brands share a number (Gildan 5000 vs. others).
  ctx.supplierColors = async (style, brand, prefer) => {
    const term = cleanTerm(style);
    if (!term) throw new SupplierError('That style number has characters a supplier won\'t accept.', 'bad_style');
    if (prefer !== 'sanmar' && ready.ss()) {
      const list = await ssStyleList();
      if (list) {
        const k = squash(term), bk = squash(brand || '');
        const same = list.filter(r => r.key === k);
        const hit = same.find(r => bk && (r.brandKey === bk || r.brandKey.startsWith(bk.slice(0, 5)) || bk.startsWith(r.brandKey.slice(0, 5)))) || (same.length === 1 ? same[0] : null);
        if (hit) {
          const rows = await cached(`ssid:${hit.id}`, 15 * 60000, () => ssStyleById(hit.id));
          if (rows.length) return { source: 'ss', title: hit.title, colors: groupColors('ss', rows) };
        }
      }
    }
    const f = await lookup(term);
    // The supplier's brand has to match ours: "C112" at Port Authority isn't the Richardson 112.
    const bk = squash(brand || ''), got = squash((f.colors[0] && f.colors[0].brand) || '');
    if (bk && got && !(got === bk || got.startsWith(bk.slice(0, 5)) || bk.startsWith(got.slice(0, 5)))) {
      throw new SupplierError(`The supplier's ${style} is a ${f.colors[0].brand} product, not ${brand}. Check the style number.`, 'not_found');
    }
    return { source: f.source, title: (f.colors[0] && f.colors[0].title) || '', colors: f.colors };
  };
  // For the website's "search all apparel": the same search the quote page uses.
  ctx.supplierSearch = (q, opts) => search(q, opts);
};
module.exports.appSize = appSize;
