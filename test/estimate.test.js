// Production time estimates. Run with: npm test
const test = require('node:test');
const assert = require('node:assert');
const { estimate, DEFAULT_RATES } = require('../lib/estimate');
const P = require('../pricing');
const Sheets = require('../price_sheets');
const cfg = P.validateConfig(JSON.parse(JSON.stringify(Sheets.retail)));
const run = (items, designs, rates) => estimate({ designs, priced: P.priceQuote(cfg, { items, designs }) }, rates);
const tee = (id, n, designIds) => ({ id, blankCost: 3, sizes: { M: n }, designIds });

test('embroidery: 20 min changeover + runs on an 8-head at 8 min per 7,000 stitches', () => {
  // 48 pcs, 6,001-7,000 stitches (level 4): 48/8 = 6 runs x 8 min + 20 = 68 min
  const e = run([tee(1, 48, [1])], [{ id: 1, name: 'Left chest', methodId: 'embroidery', levelIndex: 4 }]);
  assert.strictEqual(e.minutes, 68);
  assert.match(e.lines[0].text, /6 runs/);
  // 50 pcs needs 7 runs (rounds up); 14,000 stitches = 16 min per run -> 20 + 7*16 = 132
  const big = run([tee(1, 50, [1])], [{ id: 1, name: 'Back', methodId: 'embroidery', levelIndex: 11 }]);
  assert.strictEqual(big.minutes, 132);
});

test('screen print: 10 min per screen + 8 sec per piece, per location', () => {
  // 144 pcs, 3 colors front (30 min + 19.2 min) + 1 color sleeve on the same shirts (10 + 19.2)
  const e = run([tee(1, 144, [1, 2])], [
    { id: 1, name: 'Front', methodId: 'screen', levelIndex: 2, screens: 3 },
    { id: 2, name: 'Sleeve', methodId: 'screen', levelIndex: 0, screens: 1 }
  ]);
  assert.strictEqual(e.byMethod.screen, 49 + 29);
  assert.strictEqual(e.minutes, 78);
});

test('mixed job keeps minutes by method; methods without a rule give no estimate', () => {
  const e = run([tee(1, 24, [1, 2]), tee(2, 24, [3])], [
    { id: 1, name: 'Front', methodId: 'screen', levelIndex: 0, screens: 1 },
    { id: 2, name: 'Left chest', methodId: 'embroidery', levelIndex: 4 },
    { id: 3, name: 'Name', methodId: 'dtf', levelIndex: 0 }
  ]);
  assert.ok(e.byMethod.screen > 0 && e.byMethod.embroidery > 0);
  assert.strictEqual(e.byMethod.dtf, undefined);
  assert.match(e.lines.find(l => l.method === 'dtf').text, /no estimate/);
  const only = run([tee(1, 24, [1])], [{ id: 1, name: 'Name', methodId: 'dtf', levelIndex: 0 }]);
  assert.strictEqual(only.minutes, null);
});

test('rates can be changed (6-head machine)', () => {
  const e = run([tee(1, 48, [1])], [{ id: 1, name: 'LC', methodId: 'embroidery', levelIndex: 4 }], { ...DEFAULT_RATES, embHeads: 6 });
  assert.strictEqual(e.minutes, 20 + 8 * 8);
});
