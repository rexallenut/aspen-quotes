// Team webstores: create from a quote, sell, pay (through a stand-in Stripe), close into one job. Run with: npm test
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const PORT = 5500 + Math.floor(Math.random() * 90), B = `http://127.0.0.1:${PORT}`;
const SPORT = 5600 + Math.floor(Math.random() * 90), SB = `http://127.0.0.1:${SPORT}`;
const HOOK = 'whsec_test_secret_123';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'quote-store-test-'));
let proc, stripe;
const sql = (q, ...a) => { const d = new DatabaseSync(path.join(tmp, 'db', 'app.db')); try { return d.prepare(q).all(...a); } finally { d.close(); } };

function browser() {
  const jar = new Map();
  async function go(method, url, body, headers = {}) {
    const h = { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '), ...headers };
    let payload; if (body) { h['content-type'] = 'application/x-www-form-urlencoded'; const u = new URLSearchParams(); for (const [k, v] of Object.entries(body)) [].concat(v).forEach(x => u.append(k, x)); payload = u.toString(); }
    const r = await fetch(B + url, { method, headers: h, body: payload, redirect: 'manual' });
    for (const c of r.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar.set(kv.slice(0, i), kv.slice(i + 1)); }
    return r;
  }
  async function upload(url, fd) {
    const r = await fetch(B + url, { method: 'POST', headers: { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '), origin: B }, body: fd, redirect: 'manual' });
    return r;
  }
  return { get: (u, h) => go('GET', u, null, h), post: (u, b, h) => go('POST', u, b || {}, h), upload };
}
const checkout = (slug, body, headers = {}) => fetch(`${B}/shop/${slug}/checkout`, { method: 'POST', headers: { 'content-type': 'application/json', origin: B, 'x-forwarded-for': headers.ip || '198.51.100.10', ...headers }, body: JSON.stringify(body) })
  .then(async r => ({ status: r.status, body: await r.json().catch(() => ({})) }));
const pay = id => fetch(`${SB}/__pay/${id}`, { method: 'POST' });
const sign = (body, secret = HOOK, t = Math.floor(Date.now() / 1000)) => `t=${t},v1=${crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;

test.before(async () => {
  stripe = spawn(process.execPath, [path.join(__dirname, 'helpers', 'mockStripe.js'), String(SPORT)], { stdio: 'ignore' });
  proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], {
    cwd: path.join(__dirname, '..'), stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: String(PORT), DATA_DIR: path.join(tmp, 'db'), UPLOAD_DIR: path.join(tmp, 'up'), BACKUPS: 'off', NODE_ENV: 'test',
      STRIPE_SECRET_KEY: 'sk_test_mock123', STRIPE_WEBHOOK_SECRET: HOOK, STRIPE_BASE: SB } });
  let log = ''; proc.stderr.on('data', d => { log += d; });
  for (let i = 0; i < 50; i++) { try { if ((await fetch(B + '/healthz')).ok) break; } catch {} await new Promise(r => setTimeout(r, 100)); if (i === 49) throw new Error('App did not start:\n' + log); }
  for (let i = 0; i < 30; i++) { try { await fetch(SB + '/__sessions'); return; } catch {} await new Promise(r => setTimeout(r, 100)); }
});
test.after(() => { proc.kill('SIGTERM'); stripe.kill('SIGTERM'); fs.rmSync(tmp, { recursive: true, force: true }); });

const owner = browser();
const S = {};

test('create a store from a quote', async () => {
  await owner.post('/setup', { shop_name: 'Aspen Brand Works', name: 'Olivia Owner', email: 'owner@example.com', password: 'correct-horse-1' });
  await owner.post('/settings', { name: 'Aspen Brand Works', email: 'hello@aspenbrandworks.com', phone: '801-555-0100', address: '', defaultTaxRate: '7.25', terms: '' });
  const retail = JSON.stringify(require('../price_sheets').retail);
  const cid = Number(sql("INSERT INTO customers (name, company, email) VALUES ('Coach Kim', 'Mapleton Soccer', 'coach@mapleton.org') RETURNING id")[0].id);
  S.qid = Number(sql(`INSERT INTO quotes (number, customer_id, title, public_token, tax_rate, price_type, pricing, created_by) VALUES (2100, ?, 'Mapleton Soccer spirit wear', 'tokq', 7.25, 'retail', ?, 1) RETURNING id`, cid, retail)[0].id);
  const d1 = Number(sql("INSERT INTO designs (quote_id, position, name, location, method_id, level_index, screens) VALUES (?, 0, 'Front logo', 'Front', 'screen', 1, 3) RETURNING id", S.qid)[0].id);
  const d2 = Number(sql("INSERT INTO designs (quote_id, position, name, location, method_id, level_index) VALUES (?, 1, 'Hat logo', 'Front', 'embroidery', 2) RETURNING id", S.qid)[0].id);
  sql(`INSERT INTO quote_items (quote_id, position, description, style, color, blank_cost, sizes, design_ids) VALUES (?, 0, 'Team tee', 'Gildan 5000', 'Navy', 3.1, '{"S":10,"M":20,"L":20,"XL":10}', ?)`, S.qid, JSON.stringify([d1]));
  sql(`INSERT INTO quote_items (quote_id, position, description, style, color, blank_cost, sizes, design_ids) VALUES (?, 1, 'Team hat', 'Richardson 112', 'Black', 6.5, '{"OSFA":24}', ?)`, S.qid, JSON.stringify([d2]));
  const r = await owner.post(`/quotes/${S.qid}/webstore`);
  assert.strictEqual(r.status, 302);
  S.sid = Number(r.headers.get('location').split('/').pop());
  const st = sql('SELECT * FROM stores WHERE id = ?', S.sid)[0];
  assert.strictEqual(st.slug, 'mapleton-soccer');
  assert.strictEqual(st.status, 'draft');
  assert.strictEqual(st.tax_rate, 7.25);
  const items = sql('SELECT * FROM store_items WHERE store_id = ? ORDER BY position', S.sid);
  assert.strictEqual(items.length, 2);
  assert.ok(items[0].price > 5 && items[0].price * 2 === Math.round(items[0].price * 2), 'priced from the quote, rounded to 50¢: ' + items[0].price);
  assert.deepStrictEqual(JSON.parse(items[0].sizes).slice(0, 4), ['S', 'M', 'L', 'XL']);
  S.tee = items[0]; S.hat = items[1];
  // The quote page shows it.
  assert.match(await (await owner.get(`/quotes/${S.qid}`)).text(), /mapleton-soccer/);
});

test('draft stores are hidden from the public; staff can preview', async () => {
  assert.strictEqual((await fetch(`${B}/shop/mapleton-soccer`)).status, 404);
  assert.strictEqual((await owner.get('/shop/mapleton-soccer')).status, 200, 'staff preview');
  const r = await checkout('mapleton-soccer', { name: 'A', email: 'a@b.co', lines: [{ item: S.tee.id, size: 'M', qty: 1 }] });
  assert.strictEqual(r.status, 404);
});

test('settings: address, fundraising, names, shipping, and validation', async () => {
  const base = { title: 'Mapleton Soccer', slug: 'mapletonsoccer', closes_on: '2099-03-15', deliver_by: '2099-04-01', welcome: 'Go Wildcats!',
    allow_pickup: '1', pickup_note: 'At practice', allow_ship: '1', ship_fee: '8', markup_kind: 'amount', markup: '3', name_fee: '5', tax_rate: '7.25', contact_email: 'coach@mapleton.org' };
  for (const bad of [{ slug: 'ab' }, { slug: 'shop' }, { slug: '!!!' }, { allow_pickup: '', allow_ship: '' }, { contact_email: 'nope' }]) {
    const b = { ...base, ...bad }; for (const k of Object.keys(b)) if (b[k] === '') delete b[k];
    await owner.post(`/stores/${S.sid}/settings`, b);
    assert.strictEqual(sql('SELECT slug FROM stores WHERE id = ?', S.sid)[0].slug, 'mapleton-soccer', 'refused: ' + JSON.stringify(bad));
  }
  await owner.post(`/stores/${S.sid}/settings`, { ...base, slug: 'Mapleton Soccer!' });
  assert.strictEqual(sql('SELECT slug FROM stores WHERE id = ?', S.sid)[0].slug, 'mapleton-soccer', 'typed names are cleaned into an address');
  await owner.post(`/stores/${S.sid}/settings`, base);
  const st = sql('SELECT * FROM stores WHERE id = ?', S.sid)[0];
  assert.strictEqual(st.slug, 'mapletonsoccer'); assert.strictEqual(st.markup, 3); assert.strictEqual(st.ship_fee, 8);
  // Tee: allow names, 2XL with a $2 upcharge.
  await owner.post(`/stores/${S.sid}/items/${S.tee.id}`, { name: 'Team tee', price: '12', sizes: ['S', 'M', 'L', 'XL', '2XL'], up_2XL: '2', personalize: '1', active: '1' });
  const tee = sql('SELECT * FROM store_items WHERE id = ?', S.tee.id)[0];
  assert.strictEqual(tee.price, 12); assert.deepStrictEqual(JSON.parse(tee.upcharges), { '2XL': 2 }); assert.strictEqual(tee.personalize, 1);
  await owner.post(`/stores/${S.sid}/items/${S.hat.id}`, { name: 'Team hat', price: '-5', active: '1' });
  assert.notStrictEqual(sql('SELECT price FROM store_items WHERE id = ?', S.hat.id)[0].price, -5, 'negative price refused');
  await owner.post(`/stores/${S.sid}/items/${S.hat.id}`, { name: 'Team hat', price: '20', sizes: ['OSFA'], active: '1' });
});

test('opening the store', async () => {
  await owner.post(`/stores/${S.sid}/status`, { status: 'open' });
  assert.strictEqual(sql('SELECT status FROM stores WHERE id = ?', S.sid)[0].status, 'open');
  const html = await (await fetch(`${B}/shop/mapletonsoccer`)).text();
  assert.match(html, /Mapleton Soccer/); assert.match(html, /Go Wildcats!/); assert.match(html, /TEST MODE/);
  assert.match(html, /\$15\.00/, 'tee shows $12 + $3 fundraising');
  assert.match(html, /\(\+\$2\.00\)/, '2XL upcharge shown');
});

test('checkout: prices come from the store, never the browser', async () => {
  const good = { name: 'Pat Parent', email: 'pat@example.com', player: 'Sam #7', delivery: 'pickup',
    lines: [{ item: S.tee.id, size: 'M', qty: 2, price: 0.01, unit: 0.01 }, { item: S.tee.id, size: '2XL', qty: 1, name_text: 'SAM', number_text: '7' }, { item: S.hat.id, size: 'OSFA', qty: 1 }] };
  for (const [bad, want] of [
    [{ lines: [{ item: S.tee.id, size: '5XL', qty: 1 }] }, 409], [{ lines: [{ item: 999999, size: 'M', qty: 1 }] }, 409],
    [{ lines: [{ item: S.tee.id, size: 'M', qty: 0 }] }, 400], [{ lines: [{ item: S.tee.id, size: 'M', qty: 1.5 }] }, 400], [{ lines: [{ item: S.tee.id, size: 'M', qty: 500 }] }, 400],
    [{ lines: [] }, 400], [{ email: 'nope' }, 400], [{ name: '' }, 400], [{ delivery: 'ship' }, 400],
    [{ lines: [{ item: S.tee.id, size: 'M', qty: 1, number_text: 'abc' }] }, 400]]) {
    const r = await checkout('mapletonsoccer', { ...good, ...bad }, { ip: '198.51.100.' + (50 + Object.keys(bad).length) });
    assert.strictEqual(r.status, want, JSON.stringify(bad) + ' -> ' + JSON.stringify(r.body));
  }
  assert.strictEqual(sql("SELECT COUNT(*) AS n FROM store_orders WHERE status = 'pending'")[0].n, 0, 'bad checkouts save nothing');
  const r = await checkout('mapletonsoccer', good);
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  assert.match(r.body.url, /^https:\/\/checkout\.stripe\.test\/pay\/cs_test_/);
  const o = sql('SELECT * FROM store_orders ORDER BY id DESC LIMIT 1')[0];
  // 2 × M at $15 = $30, 1 × 2XL at $12 + $2 + $3 + $5 name fee = $22, hat $20 + $3 = $23 → $75; tax 7.25% = $5.44
  assert.strictEqual(o.subtotal, 75); assert.strictEqual(o.fundraising, 12); assert.strictEqual(o.tax, 5.44); assert.strictEqual(o.total, 80.44);
  assert.strictEqual(o.status, 'pending'); assert.match(o.number, /^MAPL-\d+$/);
  const sess = (await (await fetch(SB + '/__sessions')).json()).find(s => s.id === o.payment_session);
  assert.strictEqual(sess.amount_total, 8044, 'Stripe charges exactly the order total');
  assert.strictEqual(sess.customer_email, 'pat@example.com');
  assert.match(sess.form['line_items[1][price_data][product_data][name]'], /SAM #7/);
  S.o1 = o;
});

test('the thank-you page confirms payment with Stripe, once', async () => {
  const o = S.o1;
  // Someone without the payment session can't see the order.
  let r = await fetch(`${B}/shop/mapletonsoccer/thanks?order=${o.id}&session_id=cs_test_000999abcdef`, { redirect: 'manual' });
  assert.strictEqual(r.status, 302);
  r = await fetch(`${B}/shop/mapletonsoccer/thanks?order=${o.id}&session_id=${o.payment_session}`);
  assert.match(await r.text(), /Almost done/, 'not paid yet');
  assert.strictEqual(sql('SELECT status FROM store_orders WHERE id = ?', o.id)[0].status, 'pending');
  await pay(o.payment_session);
  r = await fetch(`${B}/shop/mapletonsoccer/thanks?order=${o.id}&session_id=${o.payment_session}`);
  const html = await r.text();
  assert.match(html, /Thank you!/); assert.match(html, /\$80\.44/); assert.match(html, /At practice/);
  assert.strictEqual(sql('SELECT status FROM store_orders WHERE id = ?', o.id)[0].status, 'paid');
  await fetch(`${B}/shop/mapletonsoccer/thanks?order=${o.id}&session_id=${o.payment_session}`);
  assert.strictEqual(sql("SELECT COUNT(*) AS n FROM notifications WHERE message LIKE 'First order%'")[0].n, 1, 'staff told once');
});

test('Stripe webhook: signed events mark orders paid; forged ones do nothing', async () => {
  const r = await checkout('mapletonsoccer', { name: 'Lee Parent', email: 'lee@example.com', delivery: 'ship', ship_street: '1 Main St', ship_city: 'Mapleton', ship_state: 'ut', ship_zip: '84664',
    lines: [{ item: S.hat.id, size: 'OSFA', qty: 2 }] }, { ip: '198.51.100.11' });
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  const o = sql('SELECT * FROM store_orders ORDER BY id DESC LIMIT 1')[0];
  assert.strictEqual(o.shipping, 8); assert.strictEqual(o.ship_state, 'UT');
  const event = obj => JSON.stringify({ id: 'evt_1', type: 'checkout.session.completed', data: { object: obj } });
  const post = (body, sig) => fetch(`${B}/stripe/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': sig }, body });
  const paidObj = { id: o.payment_session, payment_status: 'paid', amount_total: Math.round(o.total * 100), payment_intent: 'pi_x' };
  assert.strictEqual((await post(event(paidObj), sign(event(paidObj), 'whsec_wrong'))).status, 400, 'wrong secret');
  assert.strictEqual((await post(event(paidObj), sign(event(paidObj), HOOK, Math.floor(Date.now() / 1000) - 3600))).status, 400, 'old replay');
  assert.strictEqual((await post(event(paidObj), 'garbage')).status, 400);
  const short = { ...paidObj, amount_total: 100 };
  assert.strictEqual((await post(event(short), sign(event(short)))).status, 200);
  assert.strictEqual(sql('SELECT status FROM store_orders WHERE id = ?', o.id)[0].status, 'pending', 'amount mismatch is not paid');
  const body = event(paidObj);
  assert.strictEqual((await post(body, sign(body))).status, 200);
  assert.strictEqual(sql('SELECT status, payment_ref FROM store_orders WHERE id = ?', o.id)[0].status, 'paid');
  S.o2 = o;
});

// fetch() won't send a custom Host header, so these use plain http requests.
const viaHost = (p, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
  const req = require('node:http').request({ host: '127.0.0.1', port: PORT, path: p, method, headers: { host: 'shop.aspenbrandworks.test', ...headers } }, res => {
    let t = ''; res.on('data', c => { t += c; }); res.on('end', () => resolve({ status: res.statusCode, text: t }));
  });
  req.on('error', reject); if (body) req.write(body); req.end();
});
test('the shop address shows stores only', async () => {
  let r = await viaHost('/mapletonsoccer');
  assert.strictEqual(r.status, 200); assert.match(r.text, /Mapleton Soccer/);
  r = await viaHost('/'); assert.match(r.text, /Team stores/);
  for (const p of ['/dashboard', '/quotes', '/settings', '/stores', '/backups', '/api/v1/me', '/login']) {
    r = await viaHost(p);
    assert.strictEqual(r.status, 404, p + ' must not exist on the shop address');
  }
  r = await viaHost('/mapletonsoccer/checkout', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://evil.example' }, body: '{}' });
  assert.strictEqual(r.status, 403, 'other sites cannot post checkouts');
  r = await viaHost('/mapletonsoccer/checkout', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://shop.aspenbrandworks.test' }, body: '{}' });
  assert.strictEqual(r.status, 400, 'same-site checkout reaches the store (and is refused for an empty cart)');
});

test('permissions: production staff cannot see or change stores', async () => {
  await owner.post('/team', { name: 'Pete Press', email: 'pete@x.com', password: 'password-12345', position: 'production' });
  const pete = browser(); await pete.post('/login', { email: 'pete@x.com', password: 'password-12345' });
  assert.strictEqual((await pete.get('/stores')).status, 403);
  assert.strictEqual((await pete.get(`/stores/${S.sid}`)).status, 403);
  assert.strictEqual((await pete.post(`/stores/${S.sid}/status`, { status: 'closed' })).status, 403);
  assert.strictEqual((await pete.post(`/quotes/${S.qid}/webstore`)).status, 403);
  assert.strictEqual((await pete.get(`/stores/${S.sid}/orders.csv`)).status, 403);
});

test('staff page, CSV list, close into one job', async () => {
  let html = await (await owner.get(`/stores/${S.sid}`)).text();
  assert.match(html, /MAPL-/); assert.match(html, /M 2/); assert.match(html, /\$18\.00/, 'fundraising shown: $12 + $6');
  // Spreadsheet formula injection is defused.
  sql("UPDATE store_orders SET player = '=HYPERLINK(\"x\")' WHERE id = ?", S.o2.id);
  const csv = await (await owner.get(`/stores/${S.sid}/orders.csv`)).text();
  assert.match(csv, /'=HYPERLINK/); assert.match(csv, /SAM/);
  // Can't make the job while open.
  await owner.post(`/stores/${S.sid}/job`);
  assert.strictEqual(sql('SELECT job_id FROM stores WHERE id = ?', S.sid)[0].job_id, null);
  // Closed stores refuse checkouts.
  await owner.post(`/stores/${S.sid}/status`, { status: 'closed' });
  assert.strictEqual((await checkout('mapletonsoccer', { name: 'X', email: 'x@y.co', lines: [{ item: S.hat.id, size: 'OSFA', qty: 1 }] }, { ip: '198.51.100.12' })).status, 409);
  const r = await owner.post(`/stores/${S.sid}/job`);
  assert.strictEqual(r.status, 302);
  const jid = Number(r.headers.get('location').split('/').pop());
  const job = sql('SELECT * FROM quotes WHERE id = ?', jid)[0];
  assert.strictEqual(job.stage, 'job'); assert.strictEqual(job.status, 'approved'); assert.match(job.notes, /SAM #7/);
  const items = sql('SELECT * FROM quote_items WHERE quote_id = ? ORDER BY position', jid);
  assert.deepStrictEqual(JSON.parse(items[0].sizes), { M: 2, '2XL': 1 });
  assert.deepStrictEqual(JSON.parse(items[1].sizes), { OSFA: 3 });
  const designs = sql('SELECT * FROM designs WHERE quote_id = ?', jid);
  assert.strictEqual(designs.length, 2);
  assert.deepStrictEqual(JSON.parse(items[1].design_ids), [designs.find(d => d.name === 'Hat logo').id], 'hat keeps only the hat design');
  assert.ok(job.total > 0);
  assert.strictEqual(sql('SELECT job_id FROM stores WHERE id = ?', S.sid)[0].job_id, jid);
  await owner.post(`/stores/${S.sid}/job`);
  assert.strictEqual(sql("SELECT COUNT(*) AS n FROM quotes WHERE title LIKE '%webstore'")[0].n, 1, 'only one job');
  await owner.post(`/stores/${S.sid}/status`, { status: 'open' });
  assert.strictEqual(sql('SELECT status FROM stores WHERE id = ?', S.sid)[0].status, 'closed', 'can\'t reopen after the job is made');
  html = await (await owner.get('/stores')).text();
  assert.match(html, /job made/);
});

test('the Webstores menu drops down with every store', async () => {
  const html = await (await owner.get('/dashboard')).text();
  assert.match(html, /Webstores ▾/);
  assert.match(html, new RegExp(`href="/stores/${S.sid}"[\\s\\S]*?Closed · job made`));
  assert.match(html, /All webstores →/);
});

test("the customer's page lists their webstores", async () => {
  const cid = sql('SELECT customer_id FROM stores WHERE id = ?', S.sid)[0].customer_id;
  const html = await (await owner.get(`/customers/${cid}`)).text();
  assert.match(html, /Webstores \(1\)/);
  assert.match(html, new RegExp(`/stores/${S.sid}`));
  assert.match(html, /Closed · job made/); assert.match(html, /2 orders/);
  const other = Number(sql("INSERT INTO customers (name) VALUES ('No Stores Co') RETURNING id")[0].id);
  assert.match(await (await owner.get(`/customers/${other}`)).text(), /Webstores \(0\)[\s\S]*No webstores yet/);
});

test('a store past its close date stops taking orders', async () => {
  const r = await owner.post(`/quotes/${S.qid}/webstore`);
  const sid = Number(r.headers.get('location').split('/').pop());
  await owner.post(`/stores/${sid}/status`, { status: 'open' });
  const st = sql('SELECT * FROM stores WHERE id = ?', sid)[0];
  assert.strictEqual(st.status, 'open'); assert.strictEqual(st.slug, 'mapleton-soccer', 'the first store moved to mapletonsoccer, so this name was free');
  const item = sql('SELECT id FROM store_items WHERE store_id = ? AND name = ?', sid, 'Team hat')[0];
  sql("UPDATE stores SET closes_on = '2020-01-01' WHERE id = ?", sid);
  const c = await checkout('mapleton-soccer', { name: 'Late Parent', email: 'late@example.com', lines: [{ item: item.id, size: 'OSFA', qty: 1 }] }, { ip: '198.51.100.13' });
  assert.strictEqual(c.status, 409);
  assert.match(await (await fetch(`${B}/shop/mapleton-soccer`)).text(), /This store is closed/);
});

test('item pictures: each item gets its own mockup, replacing shows right away, and staff can pick a quote mockup', async () => {
  const up = path.join(tmp, 'up');
  fs.mkdirSync(up, { recursive: true });
  const png = n => { const f = `mock-${n}.png`; fs.writeFileSync(path.join(up, f), Buffer.from(`fake-png-${n}`)); return f; };
  const cid = Number(sql("INSERT INTO customers (name, company) VALUES ('Coach Lee', 'Spanish Fork Lacrosse') RETURNING id")[0].id);
  const retail = JSON.stringify(require('../price_sheets').retail);
  const qid = Number(sql(`INSERT INTO quotes (number, customer_id, title, public_token, tax_rate, price_type, pricing, created_by) VALUES (2200, ?, 'Lacrosse gear', 'tokl', 0, 'retail', ?, 1) RETURNING id`, cid, retail)[0].id);
  sql(`INSERT INTO quote_items (quote_id, position, description, style, color, blank_cost, sizes, design_ids) VALUES (?, 0, 'Team hoodie', 'PC78H', 'Black', 12, '{"M":10}', '[]')`, qid);
  sql(`INSERT INTO quote_items (quote_id, position, description, style, color, blank_cost, sizes, design_ids) VALUES (?, 1, 'Practice tee', 'PC54', 'White', 3, '{"M":10}', '[]')`, qid);
  // Uploaded "in the wrong order": the tee mockup first. Names decide, not the order.
  const mTee = Number(sql("INSERT INTO mockups (quote_id, file_name, original_name, mime, label) VALUES (?, ?, 'practice tee front.png', 'image/png', 'Tee') RETURNING id", qid, png('tee'))[0].id);
  const mHood = Number(sql("INSERT INTO mockups (quote_id, file_name, original_name, mime, label) VALUES (?, ?, 'hoodie.png', 'image/png', 'Hoodie') RETURNING id", qid, png('hood'))[0].id);
  const r = await owner.post(`/quotes/${qid}/webstore`);
  const sid = Number(r.headers.get('location').split('/').pop());
  const [hood, tee] = sql('SELECT * FROM store_items WHERE store_id = ? ORDER BY position', sid);
  const body = it => fs.readFileSync(path.join(up, sql('SELECT image FROM store_items WHERE id = ?', it.id)[0].image), 'utf8');
  assert.strictEqual(body(hood), 'fake-png-hood');
  assert.strictEqual(body(tee), 'fake-png-tee');
  // Swap with the picker: the page links the new file, so the browser can't show the old one.
  const slug = sql('SELECT slug FROM stores WHERE id = ?', sid)[0].slug;
  const before = (await (await owner.get(`/stores/${sid}`)).text()).match(new RegExp(`/shop/${slug}/img/${hood.id}\\?v=([^"]+)`))[1];
  await owner.post(`/stores/${sid}/items/${hood.id}/mockup`, { mockup_id: String(mTee) });
  assert.strictEqual(body(hood), 'fake-png-tee');
  const html = await (await owner.get(`/stores/${sid}`)).text();
  const after = html.match(new RegExp(`/shop/${slug}/img/${hood.id}\\?v=([^"]+)`))[1];
  assert.notStrictEqual(after, before);
  assert.match(html, /Or use a quote mockup/);
  // Another quote's mockup can't be used; removing works.
  const other = Number(sql("INSERT INTO mockups (quote_id, file_name, mime) VALUES (?, ?, 'image/png') RETURNING id", S.qid, png('other'))[0].id);
  await owner.post(`/stores/${sid}/items/${hood.id}/mockup`, { mockup_id: String(other) });
  assert.strictEqual(body(hood), 'fake-png-tee');
  await owner.post(`/stores/${sid}/items/${tee.id}/mockup`, { mockup_id: 'none' });
  assert.strictEqual(sql('SELECT image FROM store_items WHERE id = ?', tee.id)[0].image, null);
  void mHood;
});

test('uploading a new item picture replaces the old one and gets a new address', async () => {
  const it = sql('SELECT * FROM store_items WHERE store_id = ? ORDER BY id LIMIT 1', S.sid)[0];
  const fd = new FormData();
  fd.append('image', new Blob([Buffer.from('89504e470d0a1a0a-new-picture', 'utf8')], { type: 'image/png' }), 'new.png');
  const before = sql('SELECT image FROM store_items WHERE id = ?', it.id)[0].image;
  const res = await owner.upload(`/stores/${S.sid}/items/${it.id}/image`, fd);
  assert.strictEqual(res.status, 302);
  const now = sql('SELECT image FROM store_items WHERE id = ?', it.id)[0].image;
  assert.ok(now && now !== before);
  assert.strictEqual(fs.readFileSync(path.join(tmp, 'up', now), 'utf8'), '89504e470d0a1a0a-new-picture');
  assert.match(await (await owner.get(`/stores/${S.sid}`)).text(), new RegExp(`img/${it.id}\\?v=${now}`));
});
