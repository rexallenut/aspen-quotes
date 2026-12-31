// Website part 2: designer prices, logo upload, cart, checkout (stand-in Stripe), order → quote, print areas. Run with: npm test
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const PORT = 6500 + Math.floor(Math.random() * 90), B = `http://127.0.0.1:${PORT}`;
const SPORT = 6600 + Math.floor(Math.random() * 90), SB = `http://127.0.0.1:${SPORT}`;
const TPORT = 6700 + Math.floor(Math.random() * 90), TB = `http://127.0.0.1:${TPORT}`;
const HOOK = 'whsec_test_secret_789';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'quote-designer-test-'));
let proc, sup, stripe;
const sql = (q, ...a) => { const d = new DatabaseSync(path.join(tmp, 'db', 'app.db')); try { return d.prepare(q).all(...a); } finally { d.close(); } };
const sign = (body, t = Math.floor(Date.now() / 1000)) => `t=${t},v1=${crypto.createHmac('sha256', HOOK).update(`${t}.${body}`).digest('hex')}`;
function client(ip) {
  const jar = new Map();
  async function go(method, url, { form, json, multipart } = {}) {
    const h = { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '), 'x-forwarded-for': ip, origin: B };
    let body;
    if (form) { h['content-type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(form).toString(); }
    if (json) { h['content-type'] = 'application/json'; body = JSON.stringify(json); }
    if (multipart) body = multipart;
    const r = await fetch(B + url, { method, headers: h, body, redirect: 'manual' });
    for (const c of r.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar.set(kv.slice(0, i), kv.slice(i + 1)); }
    return r;
  }
  return { get: u => go('GET', u), post: (u, form) => go('POST', u, { form: form || {} }), json: (u, json) => go('POST', u, { json }).then(r => r.json()), multipart: (u, fd) => go('POST', u, { multipart: fd }), jar };
}
// 1×1 PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const pngFile = (name = 'logo.png') => { const fd = new FormData(); fd.append('file', new Blob([PNG], { type: 'image/png' }), name); return fd; };

test.before(async () => {
  sup = spawn(process.execPath, [path.join(__dirname, 'helpers', 'fakeSuppliers.js'), String(SPORT)], { stdio: 'ignore' });
  stripe = spawn(process.execPath, [path.join(__dirname, 'helpers', 'mockStripe.js'), String(TPORT)], { stdio: 'ignore' });
  proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], {
    cwd: path.join(__dirname, '..'), stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: String(PORT), DATA_DIR: path.join(tmp, 'db'), UPLOAD_DIR: path.join(tmp, 'up'), BACKUPS: 'off', NODE_ENV: 'test',
      SS_ACCOUNT_NUMBER: '98765', SS_API_KEY: 'ss-key-abc', SS_BASE: SB, SANMAR_CUSTOMER_NUMBER: '123456', SANMAR_USERNAME: 'aspenapi', SANMAR_PASSWORD: 'sm-secret', SANMAR_BASE: SB,
      SITE_LOAD_PAUSE_MS: '5', STRIPE_SECRET_KEY: 'sk_test_mock123', STRIPE_WEBHOOK_SECRET: HOOK, STRIPE_BASE: TB } });
  let log = ''; proc.stderr.on('data', d => { log += d; });
  for (let i = 0; i < 50; i++) { try { if ((await fetch(B + '/healthz')).ok) break; } catch {} await new Promise(r => setTimeout(r, 100)); if (i === 49) throw new Error('App did not start:\n' + log); }
  for (let i = 0; i < 30; i++) { try { await fetch(SB + '/__orders'); await fetch(TB + '/__sessions'); break; } catch {} await new Promise(r => setTimeout(r, 100)); }
  const owner = client('198.51.100.1');
  await owner.post('/setup', { shop_name: 'Aspen Brand Works', name: 'Rex', email: 'rex@example.com', password: 'correct-horse-1' });
  await owner.post('/website/starter');
  for (let i = 0; i < 150; i++) {
    if (sql("SELECT COUNT(*) n FROM site_products WHERE load_state = 'ok' AND style IN ('5000', '112', 'K500') AND data LIKE '%\"front\"%'")[0].n >= 3
      && !sql("SELECT COUNT(*) n FROM site_products WHERE load_state IN ('waiting','loading')")[0].n) break;
    await new Promise(r => setTimeout(r, 100));
  }
  global.owner = owner;
});
test.after(() => { proc.kill('SIGTERM'); sup.kill('SIGTERM'); stripe.kill('SIGTERM'); fs.rmSync(tmp, { recursive: true, force: true }); });

const prod = (brand, style) => { const r = sql('SELECT * FROM site_products WHERE brand = ? AND style = ?', brand, style)[0]; return { ...r, d: JSON.parse(r.data || '{}') }; };
const designerData = html => JSON.parse(html.match(/<script type="application\/json" id="designer-data">([\s\S]*?)<\/script>/)[1]);

test('product page shows the designer with the template\'s spots', async () => {
  const g = prod('Gildan', '5000');
  const html = await (await fetch(`${B}/site/p/${g.slug}`)).text();
  assert.match(html, /Upload your logo/);
  assert.match(html, /Add to cart/);
  const d = designerData(html);
  assert.strictEqual(d.productId, g.id);
  assert.deepStrictEqual(d.locs.map(l => l.key), ['full-front', 'left-chest', 'full-back']);
  assert.ok(d.colors[0].front.startsWith('/site/img?u='));
  assert.ok(!/<\/script>/.test(JSON.stringify(d)));
});

test('prices come from the price list and the server checks every choice', async () => {
  const g = prod('Gildan', '5000'), c = g.d.colors[0], v = client('203.0.113.10');
  const line = { productId: g.id, colorKey: c.key, sizes: { M: 10, L: 14 }, placements: [{ loc: 'full-front', method: 'screen', inks: 2 }] };
  const r = await v.json('/site/price', line);
  assert.ok(r.total > 0 && r.qty === 24, JSON.stringify(r));
  assert.strictEqual(r.problem, null);
  assert.ok(Math.abs(r.each * 24 - r.total) <= 0.13, 'each is the total split over the pieces');
  // More ink colors cost more; a second spot costs more.
  const r2 = await v.json('/site/price', { ...line, placements: [{ loc: 'full-front', method: 'screen', inks: 4 }] });
  assert.ok(r2.total > r.total);
  const r3 = await v.json('/site/price', { ...line, placements: [...line.placements, { loc: 'full-back', method: 'screen', inks: 1 }] });
  assert.ok(r3.total > r.total);
  // Below the minimum, a size the color doesn't come in, a made-up spot, a method the spot can't do.
  assert.match((await v.json('/site/price', { ...line, sizes: { M: 5 } })).problem, /Screen print starts at 12 pieces. For 5, choose DTF/);
  assert.match((await v.json('/site/price', { ...line, sizes: { M: 3 } })).problem, /minimum is 4 pieces with DTF, or 12 for screen print/);
  assert.match((await v.json('/site/price', { ...line, sizes: { '6XL': 20 } })).error, /isn't available/);
  assert.match((await v.json('/site/price', { ...line, placements: [{ loc: 'sleeve-of-doom', method: 'screen' }] })).error, /Choose where/);
  const forced = await v.json('/site/price', { ...line, placements: [{ loc: 'full-front', method: 'embroidery' }] });
  assert.strictEqual(forced.breakdown[0].method, 'Screen print');
  assert.match((await v.json('/site/price', { ...line, colorKey: 'plaid' })).error, /Pick a color/);
});

let artId;
test('embroidery is priced by stitches from the logo size (3.5 × 1.5 in ≈ 7,000)', async () => {
  const g = prod('Gildan', '5000'), c = g.d.colors[0], v = client('203.0.113.15');
  const line = { productId: g.id, colorKey: c.key, sizes: { L: 24 } };
  const chest = await v.json('/site/price', { ...line, placements: [{ loc: 'left-chest', method: 'embroidery', aspect: 3.5 / 1.5 }] });
  assert.deepStrictEqual([chest.breakdown[0].w, chest.breakdown[0].h, chest.breakdown[0].stitches], [3.5, 1.5, 7000]);
  const small = await v.json('/site/price', { ...line, placements: [{ loc: 'left-chest', method: 'embroidery', aspect: 3.5 / 1.5, scale: 50 }] });
  assert.ok(small.breakdown[0].stitches < 3000 && small.total < chest.total, 'smaller logo, fewer stitches, lower price');
  const square = await v.json('/site/price', { ...line, placements: [{ loc: 'left-chest', method: 'embroidery', aspect: 1 }] });
  assert.ok(square.breakdown[0].stitches > 7000, 'a square logo fills more of the spot');
  // Full front and left chest can't both be ordered: the first one counts.
  const both = await v.json('/site/price', { ...line, placements: [{ loc: 'full-front', method: 'screen', inks: 1 }, { loc: 'left-chest', method: 'screen', inks: 1 }, { loc: 'full-back', method: 'screen', inks: 1 }] });
  assert.deepStrictEqual(both.breakdown.map(b => b.name), ['Full front', 'Full back']);
  // Position can't be pushed outside the area.
  const off = await v.json('/site/price', { ...line, placements: [{ loc: 'left-chest', method: 'embroidery', fx: 9, fy: -4 }] });
  assert.strictEqual(off.breakdown[0].stitches, 7000);
  // No picture of the logo (an .ai file): the typical shape is assumed.
  const ai = await v.json('/site/price', { ...line, placements: [{ loc: 'left-chest', method: 'embroidery' }] });
  assert.strictEqual(ai.breakdown[0].stitches, 7000);
  // Too big to embroider at a list price.
  const p = prod('Port Authority', 'K500');
  const back = await v.json('/site/price', { productId: p.id, colorKey: p.d.colors[0].key, sizes: { [p.d.colors[0].sizes[0]]: 24 }, placements: [{ loc: 'full-back', method: 'embroidery', aspect: 1 }] });
  assert.match(back.problem, /needs a quote/);
});

test('logo upload takes artwork files only', async () => {
  const v = client('203.0.113.11');
  const ok = await (await v.multipart('/site/art', pngFile())).json();
  assert.ok(ok.id && ok.name === 'logo.png');
  artId = ok.id;
  const fd = new FormData(); fd.append('file', new Blob(['MZ'], { type: 'application/octet-stream' }), 'virus.exe');
  const bad = await v.multipart('/site/art', fd);
  assert.strictEqual(bad.status, 400);
  assert.strictEqual(sql("SELECT COUNT(*) n FROM site_art WHERE kind = 'art'")[0].n, 1);
  // The browser sends a picture of the logo and what it found (colors, background).
  const ok2 = await v.json(`/site/art/${artId}/preview`, { image: 'data:image/png;base64,' + PNG.toString('base64'),
    info: { colors: ['#1f2a44', '#e3a93b', 'javascript:alert(1)'], transparent: true, solidBg: null, width: 600, height: 400 } });
  assert.deepStrictEqual(ok2, { ok: true });
  const art = sql('SELECT * FROM site_art WHERE token = ?', artId)[0];
  assert.match(art.preview_file, /^site-art-preview-[\w-]+\.png$/);
  assert.deepStrictEqual(JSON.parse(art.info).colors, ['#1f2a44', '#e3a93b'], 'only real colors are kept');
  // Not a PNG: refused, nothing changes.
  assert.ok((await v.json(`/site/art/${artId}/preview`, { image: 'data:image/png;base64,PHN2Zz4=', info: {} })).error);
  assert.deepStrictEqual({ ...sql('SELECT preview_file, info FROM site_art WHERE token = ?', artId)[0] }, { preview_file: art.preview_file, info: art.info });
  assert.strictEqual((await fetch(`${B}/site/art/nope/preview`, { method: 'POST', headers: { 'content-type': 'application/json', origin: B }, body: '{}' })).status, 404);
});

let buyer, orderToken, session;
test('cart: needs a logo, keeps a mockup, prices again on the cart page', async () => {
  const g = prod('Gildan', '5000'), c = g.d.colors[0];
  buyer = client('203.0.113.12');
  const line = { productId: g.id, colorKey: c.key, sizes: { M: 10, L: 14 }, placements: [{ loc: 'full-front', method: 'screen', inks: 2 }], notes: 'Navy and gold ink' };
  assert.match((await buyer.json('/site/cart/add', line)).error, /Upload your logo/);
  const mock = 'data:image/png;base64,' + PNG.toString('base64');
  const added = await buyer.json('/site/cart/add', { ...line, placements: [{ ...line.placements[0], art: artId, fx: 0.5, fy: 0.2, aspect: 2 }], mockup: mock });
  assert.deepStrictEqual(added, { ok: true, count: 1 });
  // A fake "mockup" that isn't a PNG is just dropped.
  const h = prod('Richardson', '112');
  const hat = await buyer.json('/site/cart/add', { productId: h.id, colorKey: h.d.colors[0].key, sizes: Object.fromEntries([[h.d.colors[0].sizes[0], 12]]),
    placements: [{ loc: 'front', method: 'embroidery', art: artId }], mockup: 'data:image/png;base64,PHNjcmlwdD4=' });
  assert.strictEqual(hat.count, 2);
  const cart = await (await buyer.get('/site/cart')).text();
  assert.match(cart, /Navy and gold ink/);
  assert.match(cart, /24 pieces: M 10, L 14/);
  assert.match(cart, /\/site\/mockup\/[\w-]+/);
  assert.match(cart, /href="\/site\/checkout"/);
  const mk = cart.match(/\/site\/mockup\/([\w-]+)/)[1];
  assert.strictEqual((await fetch(`${B}/site/mockup/${mk}`)).headers.get('content-type'), 'image/png');
  // Someone else's browser has its own (empty) cart.
  assert.match(await (await client('203.0.113.13').get('/site/cart')).text(), /Your cart is empty/);
  // Remove the hat, then put it back later.
  const lines = JSON.parse(sql('SELECT data FROM site_carts')[0].data);
  await buyer.post('/site/cart/remove', { id: lines[1].id });
  assert.strictEqual(JSON.parse(sql('SELECT data FROM site_carts')[0].data).length, 1);
});

test('checkout sends the exact total to Stripe; paying makes an approved quote once', async () => {
  const bad = await buyer.post('/site/checkout', { name: 'Jo Buyer', email: 'nope' });
  assert.strictEqual(bad.status, 400);
  const r = await buyer.post('/site/checkout', { name: 'Jo Buyer', email: 'Jo@Example.com', phone: '801-555-0100', company: 'Lone Peak FC', delivery: 'pickup', need_by: '2099-02-02', notes: 'Call when ready' });
  assert.strictEqual(r.status, 303);
  assert.match(r.headers.get('location'), /^https:\/\/checkout\.stripe\.test\/pay\/cs_test_/);
  const o = sql('SELECT * FROM site_orders')[0];
  assert.strictEqual(o.status, 'pending');
  orderToken = o.token;
  session = (await (await fetch(TB + '/__sessions')).json()).find(s => s.id === o.session);
  assert.strictEqual(session.amount_total, Math.round(o.amount * 100));
  assert.match(session.success_url, new RegExp(`/site/order/${o.token}\\?session_id=\\{CHECKOUT_SESSION_ID\\}$`));
  // Before paying: no quote yet.
  assert.match(await (await buyer.get(`/site/order/${o.token}?session_id=${o.session}`)).text(), /Finishing your order/);
  await fetch(`${TB}/__pay/${o.session}`, { method: 'POST' });
  const page = await (await buyer.get(`/site/order/${o.token}?session_id=${o.session}`)).text();
  assert.match(page, /Thanks, Jo!/);
  const paidSession = (await (await fetch(TB + '/__sessions')).json()).find(s => s.id === o.session);
  const body = JSON.stringify({ type: 'checkout.session.completed', data: { object: paidSession } });
  const hook = await fetch(B + '/stripe/webhook', { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': sign(body) }, body });
  assert.strictEqual(hook.status, 200);
  const o2 = sql('SELECT * FROM site_orders')[0];
  assert.strictEqual(o2.status, 'paid');
  const q = sql('SELECT * FROM quotes WHERE id = ?', o2.quote_id)[0];
  assert.strictEqual(q.status, 'approved');
  assert.strictEqual(q.approved_name, 'Jo Buyer');
  assert.strictEqual(q.due_date, '2099-02-02');
  assert.match(q.notes, /Pickup at the shop[\s\S]*Call when ready/);
  assert.ok(Math.abs(q.total - o2.amount) < 0.005, `quote ${q.total} vs paid ${o2.amount}`);
  const pays = sql('SELECT * FROM payments WHERE quote_id = ?', q.id);
  assert.strictEqual(pays.length, 1, 'one payment even though both the return page and the webhook confirmed it');
  assert.strictEqual(pays[0].method, 'Card (Stripe TEST)');
  const c = sql('SELECT * FROM customers WHERE id = ?', q.customer_id)[0];
  assert.strictEqual(c.email, 'jo@example.com');
  assert.strictEqual(c.company, 'Lone Peak FC');
  const items = sql('SELECT * FROM quote_items WHERE quote_id = ?', q.id);
  assert.strictEqual(items.length, 1);
  assert.deepStrictEqual(JSON.parse(items[0].sizes), { M: 10, L: 14 });
  const designs = sql('SELECT * FROM designs WHERE quote_id = ?', q.id);
  assert.deepStrictEqual(designs.map(d => [d.location, d.method_id, d.level_index]), [['Full front', 'screen', 1]]);
  assert.match(designs[0].notes, /Customer's size: about 12 × [\d.]+ in/);
  assert.match(designs[0].notes, /Placed centered side to side, [\d.]+ in below the top of the area \(print area 12 × 12 in\)/);
  assert.strictEqual(sql("SELECT COUNT(*) n FROM mockups WHERE quote_id = ? AND status = 'approved'", q.id)[0].n, 1);
  const rf = sql('SELECT * FROM request_files WHERE quote_id = ?', q.id)[0];
  assert.match(rf.original_name, /Full front - logo\.png/);
  assert.ok(rf.preview_file && JSON.parse(rf.info).transparent);
  // Staff see the artwork on the quote, and can download it all at once.
  const qp = await (await global.owner.get(`/quotes/${q.id}`)).text();
  assert.match(qp, /Customer's artwork \(1\)[\s\S]*See-through background[\s\S]*2 colors/);
  assert.match(qp, new RegExp(`href="/files/requests/quote/${q.id}\\.zip"`));
  const zip = await global.owner.get(`/files/requests/quote/${q.id}.zip`);
  assert.strictEqual(zip.headers.get('content-type'), 'application/zip');
  const zb = Buffer.from(await zip.arrayBuffer());
  assert.strictEqual(zb.readUInt32LE(0), 0x04034b50);
  assert.ok(zb.includes(Buffer.from('Full front - logo.png')));
  const method = zb.readUInt16LE(8), csize = zb.readUInt32LE(18), nlen = zb.readUInt16LE(26), packed = zb.subarray(30 + nlen, 30 + nlen + csize);
  assert.deepStrictEqual(method ? require('node:zlib').inflateRawSync(packed) : packed, PNG, 'the original file is inside');
  assert.strictEqual((await global.owner.get(`/files/requests/${rf.id}/preview`)).headers.get('content-type'), 'image/png');
  assert.strictEqual((await fetch(`${B}/files/requests/quote/${q.id}.zip`, { redirect: 'manual' })).status, 302, 'not public');
  assert.ok(sql("SELECT COUNT(*) n FROM notifications WHERE message LIKE 'New website order%'")[0].n >= 1);
  // The cart is emptied; the order shows on the staff Website page.
  assert.match(await (await buyer.get('/site/cart')).text(), /Your cart is empty/);
  const staff = await (await global.owner.get('/website')).text();
  assert.match(staff, /Recent website orders[\s\S]*Jo Buyer[\s\S]*Paid/);
});

test('a webhook for a different amount doesn\'t create an order', async () => {
  const g = prod('Gildan', '5000');
  const v = client('203.0.113.14');
  await v.json('/site/cart/add', { productId: g.id, colorKey: g.d.colors[0].key, sizes: { L: 12 }, placements: [{ loc: 'left-chest', method: 'screen', inks: 1, art: artId }] });
  const r = await v.post('/site/checkout', { name: 'Sly', email: 'sly@example.com' });
  assert.strictEqual(r.status, 303);
  const o = sql('SELECT * FROM site_orders ORDER BY id DESC LIMIT 1')[0];
  const body = JSON.stringify({ type: 'checkout.session.completed', data: { object: { id: o.session, payment_status: 'paid', amount_total: 100 } } });
  await fetch(B + '/stripe/webhook', { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': sign(body) }, body });
  assert.strictEqual(sql('SELECT quote_id FROM site_orders WHERE id = ?', o.id)[0].quote_id, null);
});

test('staff can adjust a product\'s print areas; bad boxes are ignored', async () => {
  const g = prod('Gildan', '5000');
  const page = await (await global.owner.get(`/website/products/${g.id}/areas`)).text();
  assert.match(page, /Full front/);
  await global.owner.post(`/website/products/${g.id}/areas`, { areas: JSON.stringify({ 'left-chest': { x: 50, y: 20, w: 15, h: 15 }, 'full-front': { x: 90, y: 0, w: 40, h: 40 } }) });
  const d = designerData(await (await fetch(`${B}/site/p/${g.slug}`)).text());
  assert.deepStrictEqual(d.locs.find(l => l.key === 'left-chest').box, { x: 50, y: 20, w: 15, h: 15 });
  assert.deepStrictEqual(d.locs.find(l => l.key === 'full-front').box, { x: 31, y: 27, w: 38, h: 38 }, 'off the photo: standard box kept');
  await global.owner.post(`/website/products/${g.id}/areas`, { reset: '1' });
  assert.strictEqual(sql('SELECT areas FROM site_products WHERE id = ?', g.id)[0].areas, null);
  // Not for the public.
  const r = await fetch(`${B}/website/products/${g.id}/areas`, { redirect: 'manual' });
  assert.strictEqual(r.status, 302);
});

test('cart and checkout work on the website\'s own address', async () => {
  const res = await new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: PORT, path: '/cart', headers: { host: 'aspenbrandworks.com', 'x-forwarded-for': '203.0.113.60' } }, r => {
      let b = ''; r.on('data', d => { b += d; }); r.on('end', () => resolve({ status: r.statusCode, body: b }));
    }).on('error', reject);
  });
  assert.strictEqual(res.status, 200);
  assert.match(res.body, /Your cart is empty/);
  assert.match(res.body, /href="\/cart"/);
});

test('website pricing matches quotes: underbase screen, From price = designer price, price-break tip', async () => {
  const g = prod('Gildan', '5000'), v = client('203.0.113.30');
  const cheapest = g.d.colors.reduce((a, c) => (c.baseCost < a.baseCost ? c : a));
  const line = { productId: g.id, colorKey: cheapest.key, sizes: { L: 48 }, placements: [{ loc: 'full-front', method: 'screen', inks: 1 }] };
  const r = await v.json('/site/price', line);
  // The advertised "From" price is exactly what the designer charges for that order.
  const page = await (await fetch(`${B}/site/p/${g.slug}`)).text();
  const from = Number(page.match(/From <strong>\$([\d.]+)<\/strong> each for 48 with a 1-color print, setup included/)[1]);
  assert.strictEqual(from, r.each);
  // One ink color is two screens (the ink plus the underbase), like a staff quote.
  const two = await v.json('/site/price', { ...line, placements: [{ loc: 'full-front', method: 'screen', inks: 2 }] });
  assert.ok(two.total > r.total);
  // Just under a price break: the tip says how many to add and how much it saves.
  const brk = await v.json('/site/price', { ...line, sizes: { L: 47 } });
  if (brk.more) {
    assert.ok(brk.more.add >= 1 && brk.more.save > 0 && brk.more.size === 'L');
    const after = await v.json('/site/price', { ...line, sizes: { L: 47 + brk.more.add } });
    assert.ok(Math.abs(after.total - brk.more.total) < 0.01 && after.total < brk.total);
  }
  // Embroidery "From" assumes a typical 3.5" x 1.5" left chest logo.
  const k = prod('Port Authority', 'K500');
  const kp = await (await fetch(`${B}/site/p/${k.slug}`)).text();
  assert.match(kp, /each for 48 with an embroidered logo, setup included/);
});

test('minimums: shop default, or each product\'s own', async () => {
  const g = prod('Gildan', '5000'), v = client('203.0.113.31');
  const line = { productId: g.id, colorKey: g.d.colors[0].key, sizes: { L: 8 }, placements: [{ loc: 'full-front', method: 'screen', inks: 1 }] };
  assert.match((await v.json('/site/price', line)).problem, /Screen print starts at 12 pieces/);
  await global.owner.post(`/website/products/${g.id}`, { name: g.name, category: g.category, template: g.template, methods: 'screen', supplier: g.supplier, active: '1', min_qty: '6' });
  assert.strictEqual(sql('SELECT min_qty FROM site_products WHERE id = ?', g.id)[0].min_qty, 6);
  assert.strictEqual((await v.json('/site/price', line)).problem, null);
  assert.match(await (await fetch(`${B}/site/p/${g.slug}`)).text(), /From 4 pieces with DTF; screen print from 6\./);
  await global.owner.post('/website/shop', { minQty: '24' });
  assert.strictEqual((await v.json('/site/price', line)).problem, null, 'the product\'s own minimum wins');
  await global.owner.post(`/website/products/${g.id}`, { name: g.name, category: g.category, template: g.template, methods: 'screen', supplier: g.supplier, active: '1', min_qty: '' });
  assert.match((await v.json('/site/price', { ...line, sizes: { L: 20 } })).problem, /Screen print starts at 24 pieces/, 'empty = the shop default');
  await global.owner.post('/website/shop', { minQty: '12' });
});

test('DTF: from 4 pieces, sized from the logo, and tips toward the cheaper of screen print or DTF', async () => {
  const g = prod('Gildan', '5000'), c = g.d.colors[0], v = client('203.0.113.33');
  const page = await (await fetch(`${B}/site/p/${g.slug}`)).text();
  assert.match(page, /From 4 pieces with DTF; screen print from 12\./);
  assert.match(page, /"dtf":"DTF \(full color\)"/);
  const line = (sizes, method, extra = {}) => ({ productId: g.id, colorKey: c.key, sizes, placements: [{ loc: 'full-front', method, inks: 1, ...extra }] });
  // 6 shirts: DTF is fine; screen print offers the switch.
  const d6 = await v.json('/site/price', line({ L: 6 }, 'dtf'));
  assert.strictEqual(d6.problem, null);
  assert.strictEqual(d6.breakdown[0].method, 'DTF (full color)');
  const s6 = await v.json('/site/price', line({ L: 6 }, 'screen'));
  assert.match(s6.problem, /Screen print starts at 12/);
  assert.deepStrictEqual([s6.other.method, s6.other.needed, s6.other.locs], ['dtf', true, ['full-front']]);
  assert.strictEqual(s6.other.total, d6.total);
  // The DTF size follows the logo: a small left chest costs less than a full front.
  const lc = await v.json('/site/price', { ...line({ L: 6 }, 'dtf'), placements: [{ loc: 'left-chest', method: 'dtf' }] });
  assert.ok(lc.total < d6.total, `${lc.total} < ${d6.total}`);
  // A big order: screen print is cheaper, so a DTF order gets the tip (and the reverse never fires).
  const d100 = await v.json('/site/price', line({ L: 100 }, 'dtf'));
  assert.ok(d100.other && d100.other.method === 'screen' && d100.other.save > 0, JSON.stringify(d100.other));
  const s100 = await v.json('/site/price', line({ L: 100 }, 'screen'));
  assert.strictEqual(s100.other, null);
  // The owner can change the minimums or turn DTF off.
  await global.owner.post('/website/shop', { minQty: '12', minSmall: '6', dtfOnline: '1' });
  assert.match((await v.json('/site/price', line({ L: 5 }, 'dtf'))).problem, /minimum is 6/);
  await global.owner.post('/website/shop', { minQty: '12', minSmall: '4', dtfOnline: '0' });
  assert.strictEqual((await v.json('/site/price', line({ L: 20 }, 'dtf'))).breakdown[0].method, 'Screen print', 'DTF off: not offered');
  await global.owner.post('/website/shop', { minQty: '12', minSmall: '4', dtfOnline: '1' });
});

test('shipping: a flat price per box; boxes estimated from pieces per box', async () => {
  const g = prod('Gildan', '5000'), v = client('203.0.113.32');
  await global.owner.post('/website/shop', { minQty: '12', shipFee: '12', box_tshirts: '50', box_hoodies: '7', stickersPerBox: '10' });
  const set = JSON.parse(sql("SELECT value FROM settings WHERE key = 'siteShop'")[0].value);
  assert.deepStrictEqual([set.shipFee, set.boxPer.tshirts, set.boxPer.hoodies, set.stickersPerBox], [12, 50, 7, 10]);
  const add = sizes => v.json('/site/cart/add', { productId: g.id, colorKey: g.d.colors[0].key, sizes, placements: [{ loc: 'full-front', method: 'screen', inks: 1, art: artId }] });
  assert.ok((await add({ L: 25 })).ok);
  assert.match(await (await v.get('/site/cart')).text(), /1 box × \$12\.00 = \$12\.00/);
  assert.ok((await add({ L: 60 })).ok);                       // 85 tees ÷ 50 = 1.7 → 2 boxes
  assert.match(await (await v.get('/site/cart')).text(), /2 boxes × \$12\.00 = \$24\.00/);
  // This product packs 7 to a box (say, a heavy shirt): 85 ÷ 7 = 12.1 → 13 boxes.
  await global.owner.post(`/website/products/${g.id}`, { name: g.name, category: g.category, template: g.template, methods: 'screen', supplier: g.supplier, active: '1', box_qty: '7' });
  assert.strictEqual(sql('SELECT box_qty FROM site_products WHERE id = ?', g.id)[0].box_qty, 7);
  assert.match(await (await v.get('/site/checkout')).text(), /Ship it: 13 boxes × \$12\.00 = \$156\.00/);
  await global.owner.post(`/website/products/${g.id}`, { name: g.name, category: g.category, template: g.template, methods: 'screen', supplier: g.supplier, active: '1', box_qty: '' });
  assert.match(await (await v.get('/site/checkout')).text(), /Ship it: 2 boxes × \$12\.00 = \$24\.00/);
  await global.owner.post('/website/shop', { minQty: '12' });
  assert.doesNotMatch(await (await v.get('/site/checkout')).text(), /Ship it/, 'no price per box = pickup only');
});

test('checks: whole-number quantities, real logo files, no past need-by date', async () => {
  const g = prod('Gildan', '5000'), v = client('203.0.113.32');
  const line = { productId: g.id, colorKey: g.d.colors[0].key, placements: [{ loc: 'full-front', method: 'screen', inks: 1 }] };
  assert.match((await v.json('/site/price', { ...line, sizes: { L: -5 } })).error, /whole numbers/);
  assert.match((await v.json('/site/price', { ...line, sizes: { L: 12.5 } })).error, /whole numbers/);
  const empty = new FormData(); empty.append('file', new Blob([], { type: 'image/png' }), 'logo.png');
  assert.match((await (await v.multipart('/site/art', empty)).json()).error, /empty/);
  const fake = new FormData(); fake.append('file', new Blob(['this is not a picture at all'], { type: 'image/png' }), 'logo.png');
  assert.match((await (await v.multipart('/site/art', fake)).json()).error, /doesn't look like a real PNG/);
  const pdf = new FormData(); pdf.append('file', new Blob(['%PDF-1.4\n%fake but starts right\n'], { type: 'application/pdf' }), 'logo.pdf');
  assert.ok((await (await v.multipart('/site/art', pdf)).json()).id);
  const ok = await (await v.multipart('/site/art', pngFile())).json();
  await v.json('/site/cart/add', { ...line, sizes: { L: 12 }, placements: [{ ...line.placements[0], art: ok.id }] });
  const r = await v.post('/site/checkout', { name: 'Past Pat', email: 'pat@example.com', need_by: '2020-01-01' });
  assert.strictEqual(r.status, 400);
  assert.match(await r.text(), /soonest date/);
  // Going back from payment keeps what they typed.
  const co = await (await v.get('/site/checkout')).text();
  assert.match(co, /value="Past Pat"/);
  const wk = new Date(); wk.setDate(wk.getDate() + 7);
  assert.match(co, new RegExp(`min="${wk.toLocaleDateString('en-CA')}"`));
  assert.match(co, /Need it sooner, or want something you don't see here\? <a href="\/request">Ask for a free quote<\/a>/);
});

test('the supplier\'s brand has to match: a style number from another brand is refused', async () => {
  sql("INSERT INTO site_products (brand, style, name, category, template, methods, supplier, slug, active, position) VALUES ('Richardson', 'K500', 'Not really', 'hats', 'structured-hat', '[\"embroidery\"]', 'sanmar', 'richardson-k500-test', 1, 999)");
  const id = sql("SELECT id FROM site_products WHERE slug = 'richardson-k500-test'")[0].id;
  await global.owner.post(`/website/products/${id}/refresh`);
  for (let i = 0; i < 50 && ['waiting', 'loading'].includes(sql('SELECT load_state FROM site_products WHERE id = ?', id)[0].load_state); i++) await new Promise(r => setTimeout(r, 100));
  const p = sql('SELECT load_state, load_error, data FROM site_products WHERE id = ?', id)[0];
  assert.notStrictEqual(p.load_state, 'ok');
  assert.match(p.load_error || '', /Port Authority product, not Richardson/);
});
