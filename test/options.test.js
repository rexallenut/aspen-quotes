// Optional items: choices the customer picks between (radio buttons) and add-ons (checkbox). Run with: npm test
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const PORT = 5900 + Math.floor(Math.random() * 90), B = `http://127.0.0.1:${PORT}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'quote-opt-test-'));
let proc;
const sql = (q, ...a) => { const d = new DatabaseSync(path.join(tmp, 'db', 'app.db')); try { return d.prepare(q).all(...a); } finally { d.close(); } };
function browser(ip) {
  const jar = new Map();
  async function go(method, url, body) {
    const h = { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '), 'x-forwarded-for': ip, origin: B };
    let payload; if (body) { h['content-type'] = 'application/x-www-form-urlencoded'; payload = new URLSearchParams(body).toString(); }
    const r = await fetch(B + url, { method, headers: h, body: payload, redirect: 'manual' });
    for (const c of r.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar.set(kv.slice(0, i), kv.slice(i + 1)); }
    return r;
  }
  return { get: u => go('GET', u), post: (u, b) => go('POST', u, b || {}) };
}
test.before(async () => {
  proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], {
    cwd: path.join(__dirname, '..'), stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: String(PORT), DATA_DIR: path.join(tmp, 'db'), UPLOAD_DIR: path.join(tmp, 'up'), BACKUPS: 'off', NODE_ENV: 'test', STRIPE_SECRET_KEY: '' } });
  let log = ''; proc.stderr.on('data', d => { log += d; });
  for (let i = 0; i < 50; i++) { try { if ((await fetch(B + '/healthz')).ok) return; } catch {} await new Promise(r => setTimeout(r, 100)); }
  throw new Error('App did not start:\n' + log);
});
test.after(() => { proc.kill('SIGTERM'); fs.rmSync(tmp, { recursive: true, force: true }); });

const owner = browser('198.51.100.1'), cust = browser('203.0.113.7');
const S = {};
const total = () => sql('SELECT total FROM quotes WHERE id = ?', S.qid)[0].total;
const money = n => '$' + n.toFixed(2);

test('three shirt choices and an add-on: only the recommended shirt counts', async () => {
  await owner.post('/setup', { shop_name: 'Aspen Brand Works', name: 'Rex', email: 'rex@example.com', password: 'correct-horse-1' });
  await owner.post('/settings/payments', { depositPercent: '0', quotes: '1', invoices: '1' });
  const retail = JSON.stringify(require('../price_sheets').retail);
  const cid = Number(sql("INSERT INTO customers (name, email) VALUES ('Dana', 'd@x.com') RETURNING id")[0].id);
  S.qid = Number(sql(`INSERT INTO quotes (number, customer_id, title, public_token, status, tax_rate, price_type, pricing, created_by) VALUES (6100, ?, 'Shirts', 'tokopt', 'sent', 0, 'retail', ?, 1) RETURNING id`, cid, retail)[0].id);
  const d = Number(sql("INSERT INTO designs (quote_id, position, name, location, method_id, level_index, screens) VALUES (?, 0, 'Logo', 'Front', 'screen', 1, 2) RETURNING id", S.qid)[0].id);
  const add = (pos, desc, cost) => Number(sql(`INSERT INTO quote_items (quote_id, position, description, style, color, blank_cost, sizes, design_ids) VALUES (?, ?, ?, 'S', 'Navy', ?, '{"M":24}', ?) RETURNING id`, S.qid, pos, desc, cost, JSON.stringify([d]))[0].id);
  S.a = add(0, 'Gildan 5000', 3); S.b = add(1, 'Bella 3001', 5); S.c = add(2, 'Next Level 6210', 6);
  S.hat = Number(sql("INSERT INTO quote_items (quote_id, position, description, kind, qty, unit_price, sizes, design_ids) VALUES (?, 3, 'Koozies', 'product', 50, 2, '{}', '[]') RETURNING id", S.qid)[0].id);
  await owner.post(`/quotes/${S.qid}/items/${S.hat}/option`, {});   // saves the total, nothing optional yet
  const all = total();
  for (const id of [S.a, S.c]) await owner.post(`/quotes/${S.qid}/items/${id}/option`, { optional: '1' });
  await owner.post(`/quotes/${S.qid}/items/${S.b}/option`, { recommended: '1' });       // Recommended alone does nothing
  assert.strictEqual(sql('SELECT option_group g FROM quote_items WHERE id = ?', S.b)[0].g, null);
  await owner.post(`/quotes/${S.qid}/items/${S.b}/option`, { optional: '1', recommended: '1' });
  const rows = sql('SELECT id, option_group g, option_selected s, option_recommended r FROM quote_items WHERE quote_id = ? ORDER BY position', S.qid);
  assert.deepStrictEqual(rows.map(x => [x.s, x.r]), [[0, 0], [1, 1], [0, 0], [1, 0]], 'koozies are a regular item');
  assert.ok(rows.slice(0, 3).every(x => x.g === 'Options'));
  S.withB = total();
  assert.ok(S.withB > 0 && S.withB < all, `${S.withB} < ${all}`);
  const html = await (await owner.get(`/quotes/${S.qid}`)).text();
  assert.match(html, /★ Recommended/);
  assert.match(html, /Not in the total · if chosen, the total would be/);
  assert.match(html, /name="optional" value="1" checked/);
});

test('the customer sees radio buttons and the total follows their choice', async () => {
  let html = await (await cust.get('/q/tokopt')).text();
  assert.match(html, /This quote has options/);
  assert.strictEqual((html.match(new RegExp(`type="radio" name="group_${S.a}"`, 'g')) || []).length, 3);
  assert.doesNotMatch(html, /name="addon_/);
  const ifC = Number(html.match(new RegExp(`value="${S.c}"[\\s\\S]*?choosing it makes the total <strong>\\$([\\d,.]+)`))[1].replace(/,/g, ''));
  assert.ok(html.includes(`I approve this quote for ${money(S.withB)}`), 'approve box shows the total with the recommended shirt');
  await cust.post('/q/tokopt/options', { [`group_${S.a}`]: String(S.c) });
  const t = total();
  assert.strictEqual(t, ifC, 'the total is what the page said it would be');
  html = await (await cust.get('/q/tokopt?done=options')).text();
  assert.match(html, /Your choices are saved/);
  assert.match(html, /★ Recommended/, 'still shows the shop\'s pick');
  // A forged choice from another group is ignored.
  await cust.post('/q/tokopt/options', { [`group_${S.a}`]: String(S.hat) });
  assert.strictEqual(total(), t);
  assert.ok(sql('SELECT COUNT(*) n FROM events WHERE quote_id = ? AND action = ?', S.qid, 'Chose options')[0].n >= 1);
});

test('after approval choices are locked; the job keeps only what was chosen', async () => {
  await cust.post('/q/tokopt/approve', { name: 'Dana', agree: '1' });
  const t = total();
  const r = await cust.post('/q/tokopt/options', { [`group_${S.a}`]: String(S.a) });
  assert.match(r.headers.get('location'), /options_locked/);
  assert.strictEqual(total(), t);
  assert.doesNotMatch(await (await cust.get('/q/tokopt')).text(), /type="radio"/);
  await owner.post(`/quotes/${S.qid}/convert`, { due_date: '2099-03-02' });
  assert.strictEqual(sql('SELECT stage FROM quotes WHERE id = ?', S.qid)[0].stage, 'job');
  const left = sql('SELECT id, option_group FROM quote_items WHERE quote_id = ? ORDER BY position', S.qid);
  assert.deepStrictEqual(left.map(x => x.id), [S.c, S.hat]);
  assert.ok(left.every(x => x.option_group === null));
  await owner.get(`/quotes/${S.qid}`);
  assert.strictEqual(total(), t, 'job total unchanged');
});

test('clearing the group makes an item regular again; deleting the chosen item picks another', async () => {
  const q2 = Number(sql("INSERT INTO quotes (number, customer_id, title, public_token, status, tax_rate, price_type, pricing, created_by) SELECT 6101, customer_id, 'x', 'tok2', 'draft', 0, 'retail', pricing, 1 FROM quotes WHERE id = ? RETURNING id", S.qid)[0].id);
  const ids = [1, 2].map(n => Number(sql(`INSERT INTO quote_items (quote_id, position, description, blank_cost, sizes, design_ids) VALUES (?, ?, 'T${n}', 4, '{"L":12}', '[]') RETURNING id`, q2, n)[0].id));
  // One optional item alone is an add-on (left out to start); a second makes them a choose-one set.
  await owner.post(`/quotes/${q2}/items/${ids[0]}/option`, { optional: '1' });
  assert.strictEqual(sql('SELECT option_selected s FROM quote_items WHERE id = ?', ids[0])[0].s, 0);
  await owner.post(`/quotes/${q2}/items/${ids[1]}/option`, { optional: '1' });
  assert.deepStrictEqual(sql('SELECT option_selected s FROM quote_items WHERE quote_id = ? ORDER BY position', q2).map(r => r.s), [1, 0]);
  await owner.post(`/quotes/${q2}/items/${ids[0]}/delete`);
  assert.strictEqual(sql('SELECT option_selected s FROM quote_items WHERE id = ?', ids[1])[0].s, 1);
  await owner.post(`/quotes/${q2}/items/${ids[1]}/option`, {});
  assert.deepStrictEqual({ ...sql('SELECT option_group g, option_selected s FROM quote_items WHERE id = ?', ids[1])[0] }, { g: null, s: 1 });
});

test('Create similar quote: last year\'s invoice becomes a new draft at today\'s prices', async () => {
  const up = path.join(tmp, 'up'); fs.mkdirSync(up, { recursive: true });
  fs.writeFileSync(path.join(up, 'old-mock.png'), 'png-bytes');
  const cid = Number(sql("INSERT INTO customers (name, company) VALUES ('Rex Allen', 'Allen Ranch') RETURNING id")[0].id);
  const old = JSON.parse(sql('SELECT pricing FROM quotes WHERE id = ?', S.qid)[0].pricing);
  const src = Number(sql(`INSERT INTO quotes (number, customer_id, title, public_token, status, stage, tax_rate, price_type, pricing, notes, discount, discount_label, deposit_percent, total, inv_total, invoiced_at, paid_at, approved_name, approved_at, created_by)
    VALUES (6500, ?, 'Ranch tees 2025', 'tokold', 'approved', 'invoice', 0, 'retail', ?, 'Ship to the barn', 25, 'Loyal customer', 30, 500, 500, datetime('now','-1 year'), datetime('now','-1 year'), 'Rex', datetime('now','-1 year'), 1) RETURNING id`, cid, JSON.stringify(old))[0].id);
  const d = Number(sql("INSERT INTO designs (quote_id, position, name, location, method_id, level_index, screens) VALUES (?, 0, 'Brand', 'Back', 'screen', 1, 3) RETURNING id", src)[0].id);
  sql(`INSERT INTO quote_items (quote_id, position, description, style, color, blank_cost, sizes, design_ids) VALUES (?, 0, 'Ranch tee', 'PC54', 'Brown', 3.5, '{"M":20,"L":30}', ?)`, src, JSON.stringify([d]));
  sql("INSERT INTO charges (quote_id, description, qty, unit_price) VALUES (?, 'Folding & bagging', 50, 0.5)", src);
  sql("INSERT INTO mockups (quote_id, file_name, original_name, mime, label, status, response_name) VALUES (?, 'old-mock.png', 'back.png', 'image/png', 'Back', 'approved', 'Rex')", src);
  sql("INSERT INTO payments (quote_id, amount, method, paid_on) VALUES (?, 500, 'Check', date('now','-1 year'))", src);

  const html = await (await owner.get(`/quotes/${src}/copy`)).text();
  assert.match(html, new RegExp(`value="Ranch tees ${new Date().getFullYear()}"`), 'year in the title is bumped');
  assert.match(html, /copies <strong>1<\/strong> item/);
  assert.match(await (await owner.get(`/customers/${cid}`)).text(), new RegExp(`href="/quotes/${src}/copy"[^>]*>⧉ Similar`));

  const r = await owner.post(`/quotes/${src}/copy`, { title: 'Ranch tees 2026', customer_id: String(cid), sizes: 'keep', mockups: '1', waive_setup: '1' });
  const nid = Number(r.headers.get('location').split('/').pop());
  const n = sql('SELECT * FROM quotes WHERE id = ?', nid)[0];
  assert.strictEqual(n.stage, 'quote'); assert.strictEqual(n.status, 'draft');
  assert.strictEqual(n.title, 'Ranch tees 2026'); assert.strictEqual(n.notes, 'Ship to the barn');
  assert.strictEqual(n.discount, 25); assert.strictEqual(n.deposit_percent, 30);
  assert.ok(n.number > 6500 && n.public_token !== 'tokold');
  assert.strictEqual(n.paid_at, null); assert.strictEqual(n.approved_name, null);
  assert.strictEqual(sql('SELECT COUNT(*) n FROM payments WHERE quote_id = ?', nid)[0].n, 0);
  assert.ok(n.total > 0);
  const nd = sql('SELECT * FROM designs WHERE quote_id = ?', nid);
  assert.strictEqual(nd.length, 1); assert.strictEqual(nd[0].waive_setup, 1); assert.strictEqual(nd[0].screens, 3);
  const ni = sql('SELECT * FROM quote_items WHERE quote_id = ?', nid)[0];
  assert.deepStrictEqual(JSON.parse(ni.design_ids), [nd[0].id], 'points at the new design, not last year\'s');
  assert.deepStrictEqual(JSON.parse(ni.sizes), { M: 20, L: 30 });
  assert.strictEqual(sql('SELECT COUNT(*) n FROM charges WHERE quote_id = ?', nid)[0].n, 1);
  const nm = sql('SELECT * FROM mockups WHERE quote_id = ?', nid)[0];
  assert.strictEqual(nm.status, 'pending'); assert.strictEqual(nm.response_name, null);
  assert.notStrictEqual(nm.file_name, 'old-mock.png');
  assert.strictEqual(fs.readFileSync(path.join(up, nm.file_name), 'utf8'), 'png-bytes');
  // The original is untouched.
  assert.strictEqual(sql('SELECT stage FROM quotes WHERE id = ?', src)[0].stage, 'invoice');
  assert.strictEqual(sql('SELECT COUNT(*) n FROM quote_items WHERE quote_id = ?', src)[0].n, 1);

  // "Clear quantities" keeps the sizes but zeroes them.
  const r2 = await owner.post(`/quotes/${src}/copy`, { customer_id: String(cid), sizes: 'clear' });
  const n2 = Number(r2.headers.get('location').split('/').pop());
  assert.deepStrictEqual(JSON.parse(sql('SELECT sizes FROM quote_items WHERE quote_id = ?', n2)[0].sizes), { M: 0, L: 0 });
  assert.strictEqual(sql('SELECT COUNT(*) n FROM mockups WHERE quote_id = ?', n2)[0].n, 0, 'mockups only when ticked');
});
