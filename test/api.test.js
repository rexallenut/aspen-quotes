// API keys and the v1 API. Run with: npm test
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const PORT = 4300 + Math.floor(Math.random() * 90), B = `http://127.0.0.1:${PORT}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'quote-api-test-'));
let proc;
const sql = (q, ...a) => { const d = new DatabaseSync(path.join(tmp, 'db', 'app.db')); try { return d.prepare(q).all(...a); } finally { d.close(); } };

function browser() {
  const jar = new Map();
  async function go(method, url, body, headers = {}) {
    const h = { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '), ...headers };
    let payload; if (body) { h['content-type'] = 'application/x-www-form-urlencoded'; payload = new URLSearchParams(body).toString(); }
    const r = await fetch(B + url, { method, headers: h, body: payload, redirect: 'manual' });
    for (const c of r.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar.set(kv.slice(0, i), kv.slice(i + 1)); }
    return r;
  }
  return { get: u => go('GET', u), post: (u, b, h) => go('POST', u, b || {}, h) };
}
async function api(key, method, url, body, headers = {}) {
  const r = await fetch(`${B}/api/v1${url}`, { method, headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
  let json = null; try { json = await r.json(); } catch {}
  return { status: r.status, body: json };
}

test.before(async () => {
  proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], {
    cwd: path.join(__dirname, '..'), env: { ...process.env, PORT: String(PORT), DATA_DIR: path.join(tmp, 'db'), UPLOAD_DIR: path.join(tmp, 'up'), BACKUPS: 'off', NODE_ENV: 'test' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; proc.stderr.on('data', d => { log += d; });
  for (let i = 0; i < 50; i++) { try { if ((await fetch(B + '/healthz')).ok) return; } catch {} await new Promise(r => setTimeout(r, 100)); }
  throw new Error('App did not start:\n' + log);
});
test.after(() => { proc.kill('SIGTERM'); fs.rmSync(tmp, { recursive: true, force: true }); });

const owner = browser();
let SALES, PROD;
async function makeKey(name, position, allowed_ips = '') {
  const html = await (await owner.post('/settings/api', { name, position, allowed_ips })).text();
  const m = html.match(/value="(abw_[A-Za-z0-9_-]+)"/);
  assert.ok(m, 'new key is shown once');
  return m[1];
}

test('owner makes keys; stored scrambled; managers cannot', async () => {
  await owner.post('/setup', { shop_name: 'Aspen Brand Works', name: 'Olivia Owner', email: 'owner@example.com', password: 'correct-horse-1' });
  SALES = await makeKey('Website quote builder', 'sales');
  PROD = await makeKey('Shop floor screen', 'production');
  const rows = sql('SELECT key_hash, key_prefix FROM api_keys');
  assert.strictEqual(rows.length, 2);
  assert.ok(rows.every(r => !r.key_hash.includes(SALES) && r.key_hash.length === 64));
  const page = await (await owner.get('/settings/api')).text();
  assert.doesNotMatch(page, new RegExp(SALES), 'key is not shown again');
  assert.strictEqual((await owner.get('/settings/api/docs')).status, 200);
  await owner.post('/team', { name: 'Mia Manager', email: 'mia@x.com', password: 'password-12345', position: 'manager' });
  const mia = browser(); await mia.post('/login', { email: 'mia@x.com', password: 'password-12345' });
  assert.strictEqual((await mia.get('/settings/api')).status, 403);
  assert.strictEqual((await mia.post('/settings/api', { name: 'x', position: 'manager' })).status, 403);
});

test('no key, bad key', async () => {
  assert.strictEqual((await api(null, 'GET', '/me')).status, 401);
  assert.strictEqual((await api('abw_' + 'x'.repeat(48), 'GET', '/me')).status, 401);
  assert.strictEqual((await api('nonsense', 'GET', '/me')).status, 401);
  const me = await api(SALES, 'GET', '/me');
  assert.strictEqual(me.status, 200);
  assert.strictEqual(me.body.access_level, 'Sales');
});

const QUOTE = {
  customer: { name: 'Jordan Miller', company: 'Wasatch Youth Soccer', email: 'jordan@example.com', price_type: 'retail' },
  title: 'Spring shirts', in_hands_date: '2027-03-01',
  designs: [{ ref: 'front', name: 'Crest', method: 'screen', level: 1 }, { ref: 'lc', name: 'LC', method: 'embroidery', level: 4 }],
  garments: [
    { description: 'Tee', style: 'PC54', color: 'Navy', blank_cost: 3.12, sizes: { S: 60, M: 80, L: 70 }, designs: ['front'] },
    { description: 'Hoodie', style: 'PC78H', blank_cost: 14.5, sizes: { M: 10, L: 10 }, designs: ['lc', 'front'] }
  ],
  promo_products: [{ description: 'Bottle', qty: 250, price_each: 6.5, setup_fee: 50, estimated_delivery: '2027-02-20' }],
  charges: [{ description: 'Rush fee', qty: 1, price_each: 75 }]
};
let QID;

test('preview and create give the same price; screen fee waived over 200', async () => {
  const pv = await api(SALES, 'POST', '/quotes/preview', QUOTE);
  assert.strictEqual(pv.status, 200);
  assert.strictEqual(sql('SELECT COUNT(*) n FROM quotes')[0].n, 0, 'preview saves nothing');
  const cr = await api(SALES, 'POST', '/quotes', QUOTE);
  assert.strictEqual(cr.status, 201, JSON.stringify(cr.body));
  QID = cr.body.quote.id;
  assert.strictEqual(cr.body.quote.totals.total, pv.body.totals.total);
  const front = cr.body.quote.designs.find(d => d.name === 'Crest');
  assert.strictEqual(front.pieces, 230);
  assert.strictEqual(front.setup_fee, 0);
  assert.match(front.setup_waived_reason, /200/);
  assert.strictEqual(cr.body.quote.promo_products[0].estimated_delivery, '2027-02-20');
  assert.match(cr.body.quote.customer_link, /\/q\/[A-Za-z0-9_-]+$/);
  // same total as the app computes on screen
  assert.strictEqual(sql('SELECT total FROM quotes WHERE id = ?', QID)[0].total, cr.body.quote.totals.total);
  assert.ok(sql("SELECT COUNT(*) n FROM events WHERE quote_id = ? AND actor = 'Website quote builder (API)'", QID)[0].n >= 1);
  assert.ok(sql("SELECT COUNT(*) n FROM notifications WHERE message LIKE '%(API)%'")[0].n >= 1, 'owner/managers notified');
  // same email: refused unless the software asks to use the existing customer; no customer details echoed
  const refused = await api(SALES, 'POST', '/quotes', { customer: { name: 'J M', email: 'JORDAN@example.com' }, garments: [] });
  assert.strictEqual(refused.status, 409);
  assert.deepStrictEqual(Object.keys(refused.body).sort(), ['customer_id', 'error']);
  const again = await api(SALES, 'POST', '/quotes', { customer: { name: 'J M', email: 'JORDAN@example.com' }, match_existing_customer: true, garments: [] });
  assert.strictEqual(again.body.quote.customer.id, cr.body.quote.customer.id);
});

test('bad input is refused and nothing is half-saved', async () => {
  const before = sql('SELECT COUNT(*) n FROM quotes')[0].n;
  for (const bad of [
    { ...QUOTE, designs: [{ method: 'glitter' }] },
    { ...QUOTE, garments: [{ sizes: { XXXXL: 4 } }] },
    { ...QUOTE, garments: [{ sizes: { M: 4 }, designs: ['nope'] }] },
    { ...QUOTE, designs: [{ method: 'screen', level: 99 }] },
    { customer_id: 99999 },
    { title: 'no customer' },
    { ...QUOTE, designs: 'abc' }, { ...QUOTE, designs: {} }, { ...QUOTE, designs: [null] },
    { ...QUOTE, garments: [{ sizes: { M: 2 }, designs: {} }] },
    { ...QUOTE, promo_products: [{ description: 'x', qty: 1e308, price_each: 1e308 }] },
    { ...QUOTE, designs: [{ method: 'screen', level: 0, extra_each: 1e300 }] },
    { ...QUOTE, in_hands_date: '2026-99-99' },
    { ...QUOTE, charges: Array.from({ length: 201 }, () => ({ description: 'x', qty: 1, price_each: 1 })) },
    { ...QUOTE, customer: { name: ['array'] } }
  ]) {
    const r = await api(SALES, 'POST', '/quotes', bad);
    assert.ok([400, 404, 409].includes(r.status), `${r.status} ${JSON.stringify(r.body)}`);
    assert.ok(r.body.error);
  }
  assert.strictEqual(sql('SELECT COUNT(*) n FROM quotes')[0].n, before);
  const raw = await fetch(`${B}/api/v1/quotes`, { method: 'POST', headers: { authorization: `Bearer ${SALES}`, 'content-type': 'application/json' }, body: '{oops' });
  assert.strictEqual(raw.status, 400);
});

test('add and remove lines; approved quotes are locked for Sales', async () => {
  let r = await api(SALES, 'POST', `/quotes/${QID}/charges`, { description: 'Art time', qty: 1, price_each: 40 });
  assert.strictEqual(r.status, 201);
  const cid = r.body.quote.charges.find(c => c.description === 'Art time').id;
  r = await api(SALES, 'DELETE', `/quotes/${QID}/charges/${cid}`);
  assert.strictEqual(r.status, 200);
  assert.ok(!r.body.quote.charges.some(c => c.id === cid));
  r = await api(SALES, 'PATCH', `/quotes/${QID}`, { title: 'Spring league', discount: 10, discount_label: 'League discount' });
  assert.strictEqual(r.body.quote.title, 'Spring league');
  assert.strictEqual(r.body.quote.totals.discount, 10);
  sql("UPDATE quotes SET status = 'approved' WHERE id = ?", QID);
  r = await api(SALES, 'POST', `/quotes/${QID}/charges`, { description: 'x', qty: 1, price_each: 1 });
  assert.strictEqual(r.status, 409);
});

test('repeated design references count once', async () => {
  const r = await api(SALES, 'POST', '/quotes', { customer: { name: 'Dup Test' }, designs: [{ ref: 'f', method: 'screen', level: 0 }],
    garments: [{ description: 'Tee', sizes: { M: 12 }, designs: ['f', 'f', 'f', 0] }] });
  assert.strictEqual(r.status, 201);
  assert.strictEqual(r.body.quote.designs[0].pieces, 12);
  assert.deepStrictEqual(r.body.quote.garments[0].design_ids, [r.body.quote.designs[0].id]);
});

test('a Production-level key can only do what Production can', async () => {
  assert.strictEqual((await api(PROD, 'POST', '/quotes', QUOTE)).status, 403);
  assert.strictEqual((await api(PROD, 'GET', '/quotes')).status, 403);
  assert.strictEqual((await api(PROD, 'GET', '/customers')).status, 403);
  sql("UPDATE quotes SET stage = 'job' WHERE id = ?", QID);
  const j = await api(PROD, 'GET', `/quotes/${QID}`);
  assert.strictEqual(j.status, 200);
  assert.strictEqual(j.body.quote.totals, undefined, 'no prices for Production');
  assert.strictEqual(j.body.quote.garments[0].total, undefined);
  assert.strictEqual(j.body.quote.customer_link, undefined, 'no link to the priced customer page');
  assert.deepStrictEqual(Object.keys(j.body.quote.customer).sort(), ['company', 'id', 'name', 'phone']);
});

test('online requests: items, sizes, locations, notes and artwork come through the API', async () => {
  const html = await (await fetch(B + '/request')).text();
  const ts = html.match(/name="ts" value="([^"]+)"/)[1];
  await new Promise(r => setTimeout(r, 3200));
  const fd = new FormData();
  const add = (k, v) => fd.append(k, v);
  add('ts', ts); add('name', 'Jamie Lee'); add('company', 'Lone Peak Soccer'); add('email', 'jamie@example.com'); add('phone', '801-555-0101'); add('contact', 'Text');
  add('item1_product', 'T-shirts'); add('item1_color', 'Navy'); add('item1_style', 'Gildan 5000');
  add('quantity', '42');
  add('item2_product', 'Hats'); add('item2_color', 'Black');
  add('item3_product', 'Not a product');
  add('locations', 'Front'); add('locations', 'Back'); add('locations', 'Moon');
  add('decorations', 'Screen print'); add('design_colors', 'White and gold'); add('needed_by', '2027-01-15');
  add('details', 'Player numbers on the back.');
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex');
  fd.append('artwork', new Blob([png], { type: 'image/png' }), 'team logo.png');
  const sent = await fetch(B + '/request', { method: 'POST', body: fd, headers: { 'x-forwarded-for': '198.51.100.77' } });
  assert.strictEqual(sent.status, 200);

  const list = (await api(SALES, 'GET', '/quotes?status=request')).body.quotes;
  const row = list.find(q => q.customer.name === 'Jamie Lee');
  assert.ok(row && row.from_request, 'request shows in the list');
  const q = (await api(SALES, 'GET', `/quotes/${row.id}`)).body.quote;
  assert.strictEqual(q.notes, 'Player numbers on the back.', 'customer notes go in the quote notes');
  const r = q.request;
  assert.strictEqual(r.contact.prefers, 'Text');
  assert.strictEqual(r.items.length, 2, 'a bad product with nothing else is dropped');
  assert.deepStrictEqual(r.items[0], { product: 'T-shirts', color: 'Navy', style: 'Gildan 5000' });
  assert.deepStrictEqual(r.items[1], { product: 'Hats', color: 'Black', style: null });
  assert.strictEqual(r.quantity, '42');
  assert.deepStrictEqual(r.print_locations, ['Front', 'Back']);
  assert.deepStrictEqual(r.decorations, ['Screen print']);
  assert.strictEqual(r.design_colors, 'White and gold');
  assert.strictEqual(r.needed_by, '2027-01-15');
  assert.strictEqual(r.files.length, 1);
  const f = r.files[0];
  assert.ok(f.is_image && f.name === 'team logo.png');

  const dl = await fetch(f.download_url.replace(/^https?:\/\/[^/]+/, B), { headers: { authorization: `Bearer ${SALES}` } });
  assert.strictEqual(dl.status, 200);
  assert.match(dl.headers.get('content-disposition'), /attachment/);
  assert.ok(Buffer.from(await dl.arrayBuffer()).equals(png), 'downloaded bytes match');
  const b64 = await api(SALES, 'GET', `/quotes/${row.id}/files/${f.id}?format=base64`);
  assert.ok(Buffer.from(b64.body.data_base64, 'base64').equals(png), 'base64 matches');
  assert.strictEqual((await fetch(`${B}/api/v1/quotes/${row.id}/files/${f.id}`)).status, 401, 'needs a key');
  assert.strictEqual((await api(SALES, 'GET', `/quotes/${row.id}/files/999999`)).status, 404);
  const other = list.find(x => x.id !== row.id) || (await api(SALES, 'GET', '/quotes')).body.quotes.find(x => x.id !== row.id);
  if (other) assert.strictEqual((await api(SALES, 'GET', `/quotes/${other.id}/files/${f.id}`)).status, 404, 'file must belong to that quote');
  // Staff page shows it too.
  const page = await (await owner.get(`/quotes/${row.id}`)).text();
  for (const t of ['Gildan 5000', '42', 'Front, Back', 'White and gold', "Customer's notes"]) assert.ok(page.includes(t), 'staff page shows ' + t);
});

test('discounts: dollars or percent, always with a note', async () => {
  const made = await api(SALES, 'POST', '/quotes', { customer: { name: 'Discount Dan' }, charges: [{ description: 'Setup', qty: 1, price_each: 200 }] });
  assert.strictEqual(made.status, 201, JSON.stringify(made.body));
  const id = made.body.quote.id;
  let r = await api(SALES, 'PATCH', `/quotes/${id}`, { discount_percent: 10 });
  assert.strictEqual(r.status, 400, 'percent without a note is refused');
  r = await api(SALES, 'PATCH', `/quotes/${id}`, { discount_percent: 10, discount_label: 'Returning customer' });
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  let t = (await api(SALES, 'GET', `/quotes/${id}`)).body.quote.totals;
  assert.strictEqual(t.discount, 20); assert.strictEqual(t.discount_percent, 10); assert.strictEqual(t.discount_label, 'Returning customer');
  r = await api(SALES, 'PATCH', `/quotes/${id}`, { discount: 15 });
  assert.strictEqual(r.status, 200, 'switching to dollars keeps the note');
  t = (await api(SALES, 'GET', `/quotes/${id}`)).body.quote.totals;
  assert.strictEqual(t.discount, 15); assert.strictEqual(t.discount_percent, null);
  assert.strictEqual((await api(SALES, 'PATCH', `/quotes/${id}`, { discount_label: '' })).status, 400, 'cannot remove the note while a discount is on');
  assert.strictEqual((await api(SALES, 'PATCH', `/quotes/${id}`, { discount_percent: 150, discount_label: 'x' })).status, 400, 'over 100% refused');
  assert.strictEqual((await api(SALES, 'PATCH', `/quotes/${id}`, { discount: 0, discount_label: '' })).status, 200, 'removing both is fine');
  const before = (await api(SALES, 'GET', '/quotes?limit=200')).body.quotes.length;
  assert.strictEqual((await api(SALES, 'POST', '/quotes', { customer: { name: 'No Note' }, discount: 5 })).status, 400);
  assert.strictEqual((await api(SALES, 'GET', '/quotes?limit=200')).body.quotes.length, before, 'refused create saves nothing');
  // Staff page: % with a note shows on the customer copy.
  const html = await (await owner.get(`/quotes/${id}`)).text();
  const tok = html.match(/name="_csrf" value="([^"]+)"/);
  const post = await owner.post(`/quotes/${id}/details`, { title: 'D', tax_rate: '0', discount_kind: 'percent', discount: '25', discount_label: 'Team discount', ...(tok ? { _csrf: tok[1] } : {}) });
  assert.strictEqual(post.status, 302);
  sql("UPDATE quotes SET status = 'sent' WHERE id = " + Number(id));
  const link = (await api(SALES, 'GET', `/quotes/${id}`)).body.quote.customer_link.replace(/^https?:\/\/[^/]+/, B);
  const pub = await (await fetch(link)).text();
  assert.match(pub, /Discount: Team discount \(25%\)/);
  assert.match(pub, /−\$50\.00/);
  const nonote = await owner.post(`/quotes/${id}/details`, { title: 'D', tax_rate: '0', discount_kind: 'amount', discount: '10', discount_label: '', ...(tok ? { _csrf: tok[1] } : {}) });
  assert.strictEqual(nonote.status, 302);
  assert.strictEqual((await api(SALES, 'GET', `/quotes/${id}`)).body.quote.totals.discount_percent, 25, 'no note: nothing changed');
});

test('screen print: colors + 1 underbase screen by default, changeable', async () => {
  const mk = async designs => (await api(SALES, 'POST', '/quotes', { customer: { name: 'Screen Sam' }, designs })).body.quote;
  let q = await mk([{ name: 'Front', method: 'screen', level: 1 }, { name: 'Back', method: 'screen', level: 3 }, { name: 'White tee', method: 'screen', level: 1, screens: 2 }]);
  assert.deepStrictEqual(q.designs.map(d => d.screens), [3, 5, 2], '2 colors = 3 screens, 4 colors = 5, typed-in number kept');
  const emb = await mk([{ name: 'Hat', method: 'embroidery', level: 2 }]);
  assert.strictEqual(emb.designs[0].screens, undefined, 'embroidery has no screens');
  // Owner changes the shop default to 0 on the Pricing page.
  const html = await (await owner.get('/pricing')).text();
  assert.match(html, /name="screen_extra"[^>]*value="1"/);
  assert.strictEqual((await owner.post('/pricing-screens', { screen_extra: '9' })).status, 302);
  assert.strictEqual(sql("SELECT value FROM settings WHERE key = 'screenExtra'").length, 0, 'out-of-range refused');
  await owner.post('/pricing-screens', { screen_extra: '0', type: 'retail' });
  q = await mk([{ name: 'Front', method: 'screen', level: 1 }]);
  assert.strictEqual(q.designs[0].screens, 2);
  await owner.post('/pricing-screens', { screen_extra: '1', type: 'retail' });
  // Someone without pricing rights can't change it.
  const prodKeyless = browser();
  assert.notStrictEqual((await prodKeyless.post('/pricing-screens', { screen_extra: '3' })).status, 200);
  assert.strictEqual(JSON.parse(sql("SELECT value FROM settings WHERE key = 'screenExtra'")[0].value), 1);
});

test('address limits, browser requests from other sites, turning a key off, rate limit', async () => {
  const fixed = await makeKey('Partner', 'sales', '203.0.113.9');
  assert.strictEqual((await api(fixed, 'GET', '/me')).status, 403);
  assert.strictEqual((await api(fixed, 'GET', '/me', null, { 'x-forwarded-for': '203.0.113.9' })).status, 200);
  const evil = await api(SALES, 'POST', '/customers', { name: 'X' }, { origin: 'https://evil.example' });
  assert.strictEqual(evil.status, 403);
  const id = sql("SELECT id FROM api_keys WHERE name = 'Partner'")[0].id;
  await owner.post(`/settings/api/${id}/revoke`);
  assert.strictEqual((await api(fixed, 'GET', '/me', null, { 'x-forwarded-for': '203.0.113.9' })).status, 401);
  let last;
  for (let i = 0; i < 125; i++) last = await api(SALES, 'GET', '/me');
  assert.strictEqual(last.status, 429);
});
