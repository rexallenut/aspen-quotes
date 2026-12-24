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
  await owner.post(`/quotes/${S.qid}/convert`, {});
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
