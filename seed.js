// Adds a few sample customers and quotes so you can click around.
// Run with: npm run demo-data   (optional; never needed for real use)
const crypto = require('crypto');
const { db, getSetting, setSetting, logEvent } = require('./db');
const Pricing = require('./pricing');
const SHEETS = require('./price_sheets');

for (const t of Pricing.PRICE_TYPES) {
  if (!getSetting(`pricing_${t.id}`)) setSetting(`pricing_${t.id}`, SHEETS[t.id]);
}
const owner = db.prepare("SELECT id FROM users WHERE role = 'owner' ORDER BY id LIMIT 1").get();

const samples = [
  { c: ['Jordan Miller', 'Wasatch Youth Soccer', 'jordan@example.com', '801-555-0142', 'retail', 0], tax: 7.45,
    designs: [{ name: 'Club crest', location: 'Front', methodId: 'screen', levelIndex: 1, screens: 2 },
              { name: 'Player number', location: 'Full back', methodId: 'screen', levelIndex: 0, screens: 1 }],
    items: [{ description: 'Port & Company Core Cotton Tee', style: 'PC54', color: 'Navy', supplier: 'SanMar', blankCost: 3.12, sizes: { YM: 30, YL: 40, S: 20, M: 40, L: 40, XL: 20, '2XL': 10 }, d: [0, 1] },
            { description: 'Port & Company Core Fleece Hoodie', style: 'PC78H', color: 'Navy', supplier: 'SanMar', blankCost: 14.20, sizes: { S: 6, M: 12, L: 12, XL: 6 }, d: [0] }] },
  { c: ['Alex Chen', 'Summit Promo Co.', 'alex@example.com', '801-555-0177', 'wholesale', 0], tax: 0,
    designs: [{ name: 'Left chest logo', location: 'Left chest', methodId: 'embroidery', levelIndex: 4, waiveSetup: 1 }],
    items: [{ description: 'Customer-supplied polos', style: 'K500', color: 'Black', supplier: 'Customer supplied', blankCost: 0, sizes: { S: 10, M: 20, L: 20, XL: 10 }, d: [0] }] },
  { c: ['Taylor Brooks', 'BYU Athletics', 'taylor@example.com', '801-555-0109', 'byu', 1], tax: 0,
    designs: [{ name: 'Y logo', location: 'Front', methodId: 'screen', levelIndex: 0, screens: 1 }],
    items: [{ description: 'Gildan Softstyle Tee', style: '64000', color: 'Royal', supplier: 'S&S Activewear', blankCost: 2.85, sizes: { S: 15, M: 25, L: 25, XL: 15 }, d: [0] }] }
];

for (const s of samples) {
  const [name, company, email, phone, type, exempt] = s.c;
  if (db.prepare('SELECT id FROM customers WHERE email = ?').get(email)) continue;
  const cid = Number(db.prepare('INSERT INTO customers (name, company, email, phone, price_type, tax_exempt) VALUES (?, ?, ?, ?, ?, ?)')
    .run(name, company, email, phone, type, exempt).lastInsertRowid);
  const number = (db.prepare('SELECT MAX(number) AS n FROM quotes').get().n || 1000) + 1;
  const config = getSetting(`pricing_${type}`);
  const qid = Number(db.prepare('INSERT INTO quotes (number, customer_id, title, public_token, tax_rate, price_type, pricing, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(number, cid, `${company} order`, crypto.randomBytes(18).toString('base64url'), s.tax, type, JSON.stringify(config), owner ? owner.id : null).lastInsertRowid);
  const dids = s.designs.map((d, i) => Number(db.prepare(`INSERT INTO designs (quote_id, position, name, location, method_id, level_index, screens, waive_setup)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(qid, i + 1, d.name, d.location, d.methodId, d.levelIndex, d.screens || 0, d.waiveSetup || 0).lastInsertRowid));
  s.items.forEach((it, i) => db.prepare(`INSERT INTO quote_items (quote_id, position, description, style, color, supplier, blank_cost, sizes, design_ids)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(qid, i + 1, it.description, it.style, it.color, it.supplier, it.blankCost, JSON.stringify(it.sizes), JSON.stringify(it.d.map(k => dids[k]))));
  // store the total
  const items = db.prepare('SELECT * FROM quote_items WHERE quote_id = ?').all(qid).map(i => ({ id: i.id, blankCost: i.blank_cost, sizes: JSON.parse(i.sizes), designIds: JSON.parse(i.design_ids) }));
  const designs = db.prepare('SELECT * FROM designs WHERE quote_id = ?').all(qid).map(d => ({ id: d.id, methodId: d.method_id, levelIndex: d.level_index, screens: d.screens, adderIds: [], waiveSetup: !!d.waive_setup }));
  const r = Pricing.priceQuote(config, { items, designs, taxRate: exempt ? 0 : s.tax });
  db.prepare('UPDATE quotes SET total = ? WHERE id = ?').run(r.totals.total, qid);
  logEvent(qid, 'Sample data', 'Created quote');
  console.log(`Added ${company} (${type}) quote #${number}: $${r.totals.total.toFixed(2)}`);
}
console.log('Done.');
