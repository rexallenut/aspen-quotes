// Pricing engine. This one file runs on the server (to save quotes) and in the
// browser (for the live price preview), so both always agree.
//
// How a quote is priced:
//  * Each line item is a garment (style/color) with quantities by size.
//  * Each DESIGN is one piece of artwork at one location with one decoration method,
//    e.g. "Front logo - Screen print - 2 colors". A line item lists which designs go on it.
//  * A design's quantity = all pieces it goes on, across every garment on the quote.
//    That quantity picks the price break, and decides whether setup is waived
//    (e.g. retail screens are free when one design runs on more than 200 pieces).
//  * Setup (screens, digitizing) is charged once per design, not per garment.
(function (root) {
  const PRICE_TYPES = [
    { id: 'retail', name: 'Retail' },
    { id: 'wholesale', name: 'Wholesale' },
    { id: 'byu', name: 'BYU' }
  ];

  function r2(x) {
    return Math.round((Number(x) + Number.EPSILON) * 100) / 100;
  }
  function num(x, name) {
    const n = Number(x);
    if (x === '' || x === null || x === undefined || !Number.isFinite(n) || n < 0) throw new Error(`${name} must be a number of 0 or more`);
    return n;
  }
  const optNum = (x, name) => (x === '' || x === null || x === undefined ? null : num(x, name));

  // Checks and cleans a price list submitted from the Pricing page.
  function validateConfig(c) {
    if (!c || typeof c !== 'object') throw new Error('Pricing settings are missing');
    const out = {};
    if (!Array.isArray(c.markupTiers) || !c.markupTiers.length) throw new Error('Add at least one garment markup tier');
    out.markupTiers = c.markupTiers
      .map((t, i) => ({ minQty: num(t.minQty, `Markup tier ${i + 1} quantity`), multiplier: num(t.multiplier, `Markup tier ${i + 1} multiplier`) }))
      .sort((a, b) => a.minQty - b.minQty);

    if (!Array.isArray(c.sizes) || !c.sizes.length) throw new Error('Add at least one size');
    out.sizes = [...new Set(c.sizes.map(s => String(s).trim()).filter(Boolean))];
    out.sizeUpcharges = {};
    for (const s of out.sizes) {
      const v = c.sizeUpcharges && c.sizeUpcharges[s];
      if (v !== undefined && v !== '' && Number(v) !== 0) out.sizeUpcharges[s] = num(v, `Upcharge for ${s}`);
    }

    if (!Array.isArray(c.methods) || !c.methods.length) throw new Error('Add at least one decoration method');
    const ids = new Set();
    out.methods = c.methods.map((m, mi) => {
      const name = String(m.name || '').trim();
      if (!name) throw new Error(`Decoration method ${mi + 1} needs a name`);
      let id = String(m.id || name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || `method-${mi + 1}`;
      while (ids.has(id)) id += '-2';
      ids.add(id);
      const levels = (m.levels || []).map(l => String(l).trim()).filter(Boolean);
      if (!levels.length) throw new Error(`${name}: add at least one column (e.g. colors)`);
      const qtyBreaks = (m.qtyBreaks || []).map((q, i) => num(q, `${name} quantity break ${i + 1}`));
      if (!qtyBreaks.length) throw new Error(`${name}: add at least one quantity break`);
      for (let i = 1; i < qtyBreaks.length; i++) {
        if (qtyBreaks[i] <= qtyBreaks[i - 1]) throw new Error(`${name}: quantity breaks must go from smallest to largest`);
      }
      if (!Array.isArray(m.prices) || m.prices.length !== qtyBreaks.length) throw new Error(`${name}: price table has the wrong number of rows`);
      const prices = m.prices.map((row, ri) => {
        if (!Array.isArray(row) || row.length !== levels.length) throw new Error(`${name}: price table row ${ri + 1} has the wrong number of columns`);
        return row.map((p, ci) => r2(num(p, `${name} price (${qtyBreaks[ri]}+ pcs, ${levels[ci]})`)));
      });
      const s = m.setup || {};
      const mode = ['perScreen', 'perLevel', 'none'].includes(s.mode) ? s.mode : 'none';
      const setup = { mode, label: String(s.label || 'Setup').trim() || 'Setup', waiveOverQty: optNum(s.waiveOverQty, `${name} setup waiver quantity`) };
      if (mode === 'perScreen') setup.fee = r2(num(s.fee ?? 0, `${name} fee per screen`));
      if (mode === 'perLevel') setup.fees = levels.map((_, ci) => r2(num((s.fees || [])[ci] ?? 0, `${name} setup fee (${levels[ci]})`)));
      const adders = (m.adders || []).filter(a => String(a.name || '').trim()).map((a, ai) => {
        const an = String(a.name).trim();
        const add = { id: String(a.id || `adder-${ai + 1}`), name: an };
        const pct = optNum(a.percent, `${name} upcharge "${an}" percent`);
        if (pct !== null) add.percent = pct;
        const each = optNum(a.each, `${name} upcharge "${an}" amount`);
        if (each !== null) add.each = r2(each);
        const overQty = optNum(a.overQty, `${name} upcharge "${an}" quantity`);
        const eachOver = optNum(a.eachOver, `${name} upcharge "${an}" amount over quantity`);
        if (overQty !== null && eachOver !== null) { add.overQty = overQty; add.eachOver = r2(eachOver); }
        if (add.percent === undefined && add.each === undefined) throw new Error(`${name} upcharge "${an}": enter a $ amount or a %`);
        return add;
      });
      return { id, name, levelLabel: String(m.levelLabel || 'Option').trim() || 'Option', levels, qtyBreaks, prices, setup, adders };
    });
    return out;
  }

  const qtyOf = sizes => Object.values(sizes || {}).reduce((sum, v) => sum + Math.max(0, Math.floor(Number(v) || 0)), 0);

  // Prices one design given how many pieces it goes on.
  function priceDesign(config, d, qty) {
    const warnings = [];
    const m = config.methods.find(x => x.id === d.methodId);
    if (!m) return { qty, each: 0, setup: 0, setupFull: 0, setupWaived: null, addersUsed: [], warnings: [`Decoration method "${d.methodId}" isn't in this price list`], method: d.methodId };
    const li = Math.min(Math.max(0, Number(d.levelIndex) || 0), m.levels.length - 1);
    let bi = -1;
    m.qtyBreaks.forEach((q, i) => { if (qty >= q) bi = i; });
    if (bi === -1) {
      bi = 0;
      if (qty > 0) warnings.push(`${qty} pcs is below the smallest ${m.name.toLowerCase()} break (${m.qtyBreaks[0]}); priced at the ${m.qtyBreaks[0]}+ rate`);
    }
    const base = m.prices[bi][li];
    let pct = 0, addEach = 0;
    const addersUsed = [];
    for (const id of d.adderIds || []) {
      const a = (m.adders || []).find(x => x.id === id);
      if (!a) continue;
      let amt = 0;
      if (a.percent !== undefined) { pct += a.percent; amt = r2(base * a.percent / 100); }
      if (a.each !== undefined) {
        // A second amount only applies when both "at qty" and its amount are filled in.
        const hasTier = a.overQty !== undefined && a.overQty !== null && a.eachOver !== undefined && a.eachOver !== null;
        const e = hasTier && qty >= a.overQty ? a.eachOver : a.each;
        addEach += e; amt += e;
      }
      addersUsed.push({ name: a.name, amount: r2(amt) });
    }
    const extra = r2(Math.max(0, Number(d.extraEach) || 0));
    const each = r2(base * (1 + pct / 100) + addEach + extra);

    let setupFull = 0, units = 0;
    if (m.setup.mode === 'perScreen') {
      units = Math.max(0, Math.floor(Number(d.screens) || 0));
      setupFull = r2(units * (m.setup.fee || 0));
    } else if (m.setup.mode === 'perLevel') {
      setupFull = (m.setup.fees || [])[li] || 0;
    }
    let setupWaived = null;
    if (setupFull > 0) {
      if (d.waiveSetup) setupWaived = 'Repeat design or customer-provided file';
      else if (m.setup.waiveOverQty !== null && m.setup.waiveOverQty !== undefined && qty > m.setup.waiveOverQty) {
        setupWaived = `Over ${m.setup.waiveOverQty} pieces of this design`;
      }
    }
    if (!qty) warnings.push('Not on any item yet');
    return {
      qty, method: m.name, level: m.levels[li], levelLabel: m.levelLabel, qtyBreak: m.qtyBreaks[bi],
      base, addersUsed, extra, each,
      setupLabel: m.setup.label, setupMode: m.setup.mode, screens: units, screenFee: m.setup.fee || 0,
      setupFull, setupWaived, setup: setupWaived ? 0 : setupFull, warnings
    };
  }

  // Prices a whole quote.
  // input: { items: [{id, blankCost, sizes, designIds}],
  //          designs: [{id, name, location, methodId, levelIndex, screens, adderIds, waiveSetup, extraEach}],
  //          charges: [{qty, unitPrice}], discount, taxRate }
  function priceQuote(config, input) {
    const items = input.items || [], designs = input.designs || [];
    // Promo products (kind 'product') have no sizes or decoration: quantity x your price, plus an optional setup fee.
    const isProduct = i => i.kind === 'product';
    const itemQty = new Map(items.map(i => [String(i.id), isProduct(i) ? Math.max(0, Number(i.qty) || 0) : qtyOf(i.sizes)]));
    const designQty = new Map(designs.map(d => [String(d.id), 0]));
    for (const it of items) for (const did of (isProduct(it) ? [] : it.designIds || [])) {
      if (designQty.has(String(did))) designQty.set(String(did), designQty.get(String(did)) + itemQty.get(String(it.id)));
    }
    const designResults = {};
    for (const d of designs) designResults[d.id] = priceDesign(config, d, designQty.get(String(d.id)));

    const sizeOrder = s => { const i = config.sizes.indexOf(s); return i === -1 ? 999 : i; };
    const itemResults = {};
    let itemsSubtotal = 0;
    for (const it of items) {
      const warnings = [];
      const totalQty = itemQty.get(String(it.id));
      if (isProduct(it)) {
        const unitPrice = r2(Math.max(0, Number(it.unitPrice) || 0));
        const setupFee = r2(Math.max(0, Number(it.setupFee) || 0));
        const unitCost = it.unitCost === null || it.unitCost === undefined || it.unitCost === '' ? null : r2(Math.max(0, Number(it.unitCost) || 0));
        const total = r2(totalQty * unitPrice + setupFee);
        const costTotal = unitCost === null ? null : r2(totalQty * unitCost);
        if (!totalQty) warnings.push('No quantity entered');
        if (!unitPrice) warnings.push('No price entered');
        itemResults[it.id] = { kind: 'product', totalQty, unitPrice, setupFee, unitCost, costTotal, total,
          margin: costTotal === null || !total ? null : Math.round(((total - costTotal) / total) * 1000) / 10,
          designs: [], sizeLines: [], warnings };
        itemsSubtotal += total;
        continue;
      }
      let tier = config.markupTiers[0];
      for (const t of config.markupTiers) if (totalQty >= t.minQty) tier = t;
      const blankCost = Number(it.blankCost) || 0;
      const garmentEach = r2(blankCost * tier.multiplier);
      const used = (it.designIds || []).map(id => designs.find(d => String(d.id) === String(id))).filter(Boolean);
      const decoEach = r2(used.reduce((s, d) => s + designResults[d.id].each, 0));
      const sizeLines = Object.keys(it.sizes || {}).sort((a, b) => sizeOrder(a) - sizeOrder(b)).map(s => {
        const qty = Math.max(0, Math.floor(Number(it.sizes[s]) || 0));
        const upcharge = Number(config.sizeUpcharges[s]) || 0;
        const unit = r2(garmentEach + decoEach + upcharge);
        return { size: s, qty, upcharge, unit, total: r2(unit * qty) };
      }).filter(l => l.qty);
      const total = r2(sizeLines.reduce((s, l) => s + l.total, 0));
      if (!totalQty) warnings.push('No quantities entered');
      if (!used.length) warnings.push('No designs selected; this item is priced as garment only');
      itemResults[it.id] = { totalQty, blankCost, markupMultiplier: tier.multiplier, garmentEach, decoEach, designs: used.map(d => d.id), sizeLines, total, warnings };
      itemsSubtotal += total;
    }
    itemsSubtotal = r2(itemsSubtotal);
    const setupTotal = r2(Object.values(designResults).reduce((s, d) => s + d.setup, 0));
    const chargesTotal = r2((input.charges || []).reduce((s, c) => s + r2((Number(c.qty) || 0) * (Number(c.unitPrice) || 0)), 0));
    const subtotal = r2(itemsSubtotal + setupTotal + chargesTotal);
    const pct = Math.min(100, Math.max(0, Number(input.discountPercent) || 0));
    const discount = Math.min(pct ? r2(subtotal * pct / 100) : r2(Math.max(0, Number(input.discount) || 0)), subtotal);
    const taxable = r2(subtotal - discount);
    const taxRate = Number(input.taxRate) || 0;
    const tax = r2(taxable * taxRate / 100);
    return {
      items: itemResults, designs: designResults,
      totals: { itemsSubtotal, setupTotal, chargesTotal, subtotal, discount, discountPercent: pct || 0, discountLabel: String(input.discountLabel || ''), taxable, taxRate, tax, total: r2(taxable + tax) }
    };
  }

  const api = { PRICE_TYPES, validateConfig, priceQuote, priceDesign, r2 };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Pricing = api;
})(typeof window !== 'undefined' ? window : globalThis);
