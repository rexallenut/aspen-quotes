// Pricing rules from the shop's price sheets. Run with: npm test
const test = require('node:test');
const assert = require('node:assert');
const P = require('../pricing');
const Sheets = require('../price_sheets');
const cfg = type => P.validateConfig(JSON.parse(JSON.stringify(Sheets[type])));
const tee = (id, n, designIds) => ({ id, blankCost: 3, sizes: { M: n }, designIds });
const screen = (id, screens, extra = {}) => ({ id, methodId: 'screen', levelIndex: screens - 1, screens, ...extra });

test('all three price lists pass validation', () => {
  for (const t of ['retail', 'wholesale', 'byu']) assert.doesNotThrow(() => cfg(t));
});

test('screen fee charged per screen at 200 pieces, waived over 200 (Retail)', () => {
  const c = cfg('retail');
  const at200 = P.priceQuote(c, { items: [tee(1, 200, [1])], designs: [screen(1, 3)] });
  assert.strictEqual(at200.designs[1].setup, 3 * 25);
  const at201 = P.priceQuote(c, { items: [tee(1, 201, [1])], designs: [screen(1, 3)] });
  assert.strictEqual(at201.designs[1].setup, 0);
  assert.match(at201.designs[1].setupWaived, /Over 200/);
});

test('waiver counts one design across all garments, each design on its own', () => {
  const c = cfg('retail');
  // Design 1 on two garment lines (120 + 100 = 220) -> waived. Design 2 on one line (100) -> charged.
  const q = P.priceQuote(c, { items: [tee(1, 120, [1, 2]), tee(2, 100, [1])], designs: [screen(1, 2), screen(2, 1)] });
  assert.strictEqual(q.designs[1].qty, 220);
  assert.strictEqual(q.designs[1].setup, 0);
  assert.strictEqual(q.designs[2].qty, 120);
  assert.strictEqual(q.designs[2].setup, 25);
});

test('wholesale and BYU waive screens over 100', () => {
  for (const t of ['wholesale', 'byu']) {
    const c = cfg(t);
    assert.ok(P.priceQuote(c, { items: [tee(1, 100, [1])], designs: [screen(1, 2)] }).designs[1].setup > 0, t);
    assert.strictEqual(P.priceQuote(c, { items: [tee(1, 101, [1])], designs: [screen(1, 2)] }).designs[1].setup, 0, t);
  }
});

test('embroidery digitizing fee is waived for a repeat or customer-provided file', () => {
  const c = cfg('retail');
  const d = { id: 1, methodId: 'embroidery', levelIndex: 2 };
  assert.ok(P.priceQuote(c, { items: [tee(1, 24, [1])], designs: [d] }).designs[1].setup > 0);
  assert.strictEqual(P.priceQuote(c, { items: [tee(1, 24, [1])], designs: [{ ...d, waiveSetup: true }] }).designs[1].setup, 0);
});

test('non-standard location upcharge is never $0 on any price list', () => {
  for (const t of ['retail', 'wholesale', 'byu']) {
    const c = cfg(t);
    for (const n of [24, 100, 500]) {
      const r = P.priceQuote(c, { items: [tee(1, n, [1])], designs: [screen(1, 1, { adderIds: ['nonstd'] })] }).designs[1];
      assert.ok(r.addersUsed[0].amount > 0, `${t} at ${n}`);
    }
  }
});

test('promo products: qty x price + setup, and they do not count toward screen waivers', () => {
  const c = cfg('retail');
  const q = P.priceQuote(c, {
    items: [tee(1, 150, [1]), { id: 2, kind: 'product', qty: 500, unitPrice: 1.25, setupFee: 40, unitCost: 0.6 }],
    designs: [screen(1, 2)]
  });
  assert.strictEqual(q.items[2].total, 665);
  assert.strictEqual(q.items[2].margin, 54.9);
  assert.strictEqual(q.designs[1].qty, 150);
  assert.strictEqual(q.designs[1].setup, 50);
});

test('totals: discount then tax, rounded to cents', () => {
  const c = cfg('retail');
  const q = P.priceQuote(c, { items: [], designs: [], charges: [{ qty: 3, unitPrice: 10.005 }], discount: 5, taxRate: 7.25 });
  assert.strictEqual(q.totals.chargesTotal, 30.02);
  assert.strictEqual(q.totals.taxable, 25.02);
  assert.strictEqual(q.totals.tax, 1.81);
  assert.strictEqual(q.totals.total, 26.83);
  const over = P.priceQuote(c, { items: [], designs: [], charges: [{ qty: 1, unitPrice: 10 }], discount: 50 });
  assert.strictEqual(over.totals.total, 0);
});
