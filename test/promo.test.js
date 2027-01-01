// Promo products on the website (16.8): the two starting items, more coming soon, artwork, cart, checkout, the quote's
// promo line (Promo department), and adding/editing items on Website → Promo products. Run with: npm test
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const PORT = 7900 + Math.floor(Math.random() * 90), B = `http://127.0.0.1:${PORT}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'quote-promo-test-'));
let proc;
const sql = (q, ...a) => { const d = new DatabaseSync(path.join(tmp, 'db', 'app.db')); try { return d.prepare(q).all(...a); } finally { d.close(); } };
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
function client(ip) {
  const jar = new Map();
  async function go(method, url, { body, json, form } = {}) {
    const h = { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '), 'x-forwarded-for': ip, origin: B };
    let payload = form;
    if (json) { h['content-type'] = 'application/json'; payload = JSON.stringify(json); }
    else if (body) { h['content-type'] = 'application/x-www-form-urlencoded'; payload = new URLSearchParams(body).toString(); }
    const r = await fetch(B + url, { method, headers: h, body: payload, redirect: 'manual' });
    for (const c of r.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar.set(kv.slice(0, i), kv.slice(i + 1)); }
    return r;
  }
  return { cookie: () => [...jar].map(([k, v]) => `${k}=${v}`).join('; '), get: u => go('GET', u), post: (u, b) => go('POST', u, { body: b || {} }), json: async (u, j) => (await go('POST', u, { json: j })).json(),
    html: async u => (await go('GET', u)).text(), upload: async () => { const fd = new FormData(); fd.append('file', new Blob([PNG], { type: 'image/png' }), 'mylogo.png'); return (await go('POST', '/site/art', { form: fd })).json(); },
    flash: async u => { const h = await (await go('GET', u)).text(); const m = h.match(/class="flash (?:ok|err)[^"]*"[^>]*>([\s\S]*?)<\/div>/g) || []; return m.map(x => x.replace(/<[^>]+>/g, '').trim()).filter(t => !/upload looks incomplete/.test(t))[0] || ''; } };
}
test.before(async () => {
  proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], { cwd: path.join(__dirname, '..'), stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: String(PORT), DATA_DIR: path.join(tmp, 'db'), UPLOAD_DIR: path.join(tmp, 'up'), BACKUPS: 'off', NODE_ENV: 'test', STRIPE_SECRET_KEY: '' } });
  let log = ''; proc.stderr.on('data', d => { log += d; });
  for (let i = 0; i < 50; i++) { try { if ((await fetch(B + '/healthz')).ok) break; } catch {} await new Promise(r => setTimeout(r, 100)); if (i === 49) throw new Error('App did not start:\n' + log); }
});
test.after(() => { proc.kill('SIGTERM'); fs.rmSync(tmp, { recursive: true, force: true }); });
const owner = client('198.51.100.1'), v = client('203.0.113.40');

test('the promo page lists the charger and the banner, and says more is coming', async () => {
  await owner.post('/setup', { shop_name: 'Aspen Brand Works', name: 'Rex', email: 'rex@example.com', password: 'correct-horse-1' });
  const page = await v.html('/site/promo');
  assert.match(page, /Engraved magnetic phone charger<\/span>\s*<span class="promoprice">\$39\.00 each/);
  assert.match(page, /Pull-up banner, 33″ × 87″<\/span>\s*<span class="promoprice">\$149\.00 each/);
  assert.match(page, /More items are coming soon\./);
  const item = await v.html('/site/promo/engraved-magnetic-phone-charger');
  assert.match(item, /Lion Energy magnetic phone charger, laser engraved/);
  assert.match(item, /\$39\.00 <span class="muted">each/);
});

test('artwork required; 3 chargers + a banner check out as promo lines on one quote', async () => {
  const ch = sql("SELECT id FROM site_promo WHERE slug = 'engraved-magnetic-phone-charger'")[0].id, bn = sql("SELECT id FROM site_promo WHERE slug = 'pull-up-banner-33x87'")[0].id;
  assert.match((await v.json('/site/promo/add', { promoId: ch, qty: 3 })).error, /Upload your artwork/);
  assert.match((await v.json('/site/promo/add', { promoId: ch, qty: 0 })).error, /minimum/);
  const art = await v.upload();
  assert.deepStrictEqual(await v.json('/site/promo/add', { promoId: ch, qty: 3, art: art.id, artName: 'mylogo.png', notes: 'Engrave on the back' }), { ok: true, count: 1 });
  assert.ok((await v.json('/site/promo/add', { promoId: bn, qty: 1, art: art.id, artName: 'banner.pdf' })).ok);
  const cart = await v.html('/site/cart');
  assert.match(cart, /Engraved magnetic phone charger, laser engraved<\/strong><br>\s*3 × \$39\.00/);
  assert.match(cart, /<span>Subtotal<\/span><span>\$266\.00<\/span>/);   // 117 + 149
  const wk = new Date(); wk.setDate(wk.getDate() + 10);
  await v.post('/site/checkout', { name: 'Pat Promo', email: 'pat@example.com', delivery: 'pickup', need_by: wk.toLocaleDateString('en-CA') });
  const q = sql("SELECT * FROM quotes WHERE title LIKE 'Website order: Engraved magnetic phone charger%'")[0];
  assert.ok(q);
  assert.strictEqual(q.total, 266);
  assert.deepStrictEqual(sql('SELECT kind, description, qty, unit_price, imprint FROM quote_items WHERE quote_id = ? ORDER BY position', q.id).map(x => [x.kind, x.description, x.qty, x.unit_price, x.imprint]),
    [['product', 'Engraved magnetic phone charger, laser engraved', 3, 39, 'Engrave on the back'], ['product', 'Pull-up banner, 33″ × 87″', 1, 149, null]]);
  assert.strictEqual(sql('SELECT COUNT(*) AS n FROM request_files WHERE quote_id = ?', q.id)[0].n, 1, 'the same file is attached once');
});

test('staff add a product with a photo, hide it, and remove it', async () => {
  const fd = new FormData();
  for (const [k, val] of Object.entries({ name: 'Engraved tumbler', price: '24.50', min_qty: '12', box_qty: '24', needs_art: '1', active: '1', position: '5', description: '20 oz, laser engraved.' })) fd.append(k, val);
  fd.append('image', new Blob([PNG], { type: 'image/png' }), 'tumbler.png');
  const r = await fetch(B + '/website/promo', { method: 'POST', body: fd, headers: { cookie: owner.cookie(), origin: B, 'x-forwarded-for': '198.51.100.1' }, redirect: 'manual' });
  assert.strictEqual(r.status, 302);
  const t = sql("SELECT * FROM site_promo WHERE name = 'Engraved tumbler'")[0];
  assert.deepStrictEqual([t.slug, t.price, t.min_qty, t.box_qty, t.source], ['engraved-tumbler', 24.5, 12, 24, 'manual']);
  assert.match(t.image, /^promo-[a-f0-9]{16}\.png$/);
  assert.strictEqual((await v.get(`/site/promo-img/${t.image}`)).status, 200);
  assert.match(await v.html('/site/promo'), /Engraved tumbler/);
  assert.match((await v.json('/site/promo/add', { promoId: t.id, qty: 6 })).error, /minimum for Engraved tumbler is 12/);
  // A photo that isn't PNG/JPG/WebP says why, and the rest still saves.
  const send = async (file, name, type) => { const f = new FormData(); for (const [k, val] of Object.entries({ name: 'Engraved tumbler', price: '25', min_qty: '12', active: '1', position: '5' })) f.append(k, val);
    f.append('image', new Blob([file], { type }), name);
    await fetch(B + `/website/promo/${t.id}`, { method: 'POST', body: f, headers: { cookie: owner.cookie(), origin: B, 'x-forwarded-for': '198.51.100.1' }, redirect: 'manual' }); };
  await send(Buffer.from('....ftypheic'), 'IMG_0042.HEIC', 'image/heic');
  assert.match(await owner.flash('/website'), /Saved Engraved tumbler, but not the photo: IMG_0042\.HEIC is an iPhone photo \(HEIC\)/);
  assert.strictEqual(sql('SELECT price FROM site_promo WHERE id = ?', t.id)[0].price, 25);
  assert.strictEqual(sql('SELECT image FROM site_promo WHERE id = ?', t.id)[0].image, t.image, 'the old photo stays');
  await send(Buffer.from('not a picture'), 'fake.png', 'image/png');
  assert.match(await owner.flash('/website'), /doesn(&#39;|')t look like a real PNG/);
  // Hide it.
  await owner.post(`/website/promo/${t.id}`, { name: 'Engraved tumbler', price: '24.50', min_qty: '12', position: '5' });
  assert.doesNotMatch(await v.html('/site/promo'), /Engraved tumbler/);
  assert.strictEqual((await v.get('/site/promo/engraved-tumbler')).status, 404);
  // Remove it.
  await owner.post(`/website/promo/${t.id}`, { delete: '1' });
  assert.strictEqual(sql("SELECT COUNT(*) AS n FROM site_promo WHERE name = 'Engraved tumbler'")[0].n, 0);
  // Sales can't change promo products.
  assert.match(await owner.html('/website'), /Promo products/);
});

test('a line under the logo: "By: Anderson Monograms" by default, changeable, can be removed', async () => {
  let home = await v.html('/site');
  assert.match(home, /<span class="byline">By: Anderson Monograms<\/span>/);
  await owner.post('/website/settings', { eyebrow: 'Screen printing', headline: 'Your logo', sub: 'Pick a shirt', byline: 'By: Anderson Monograms Inc.', hideName: '1' });
  home = await v.html('/site/stickers');
  assert.match(home, /<span class="byline">By: Anderson Monograms Inc\.<\/span>/);
  assert.match(home, /<span>Aspen Brand Works<\/span>/, 'no logo uploaded, so the name stays');
  await owner.post('/website/settings', { eyebrow: 'Screen printing', headline: 'Your logo', sub: 'Pick a shirt', byline: '' });
  assert.doesNotMatch(await v.html('/site'), /class="byline"/);
});

test('volume pricing, the preview area, and the customer\'s preview saved with the order', async () => {
  const ch = sql("SELECT * FROM site_promo WHERE slug = 'engraved-magnetic-phone-charger'")[0];
  assert.strictEqual(ch.preview, 'engrave', 'the charger previews as an engraving');
  await owner.post(`/website/promo/${ch.id}`, { name: ch.name, price: '39', min_qty: '5', box_qty: '20', needs_art: '1', active: '1', position: '0',
    price_breaks: '25 = 35\n100 = $32.50\nnonsense', area_x: '35', area_y: '40', area_w: '30', area_h: '20', preview: 'engrave' });
  const s = sql('SELECT * FROM site_promo WHERE id = ?', ch.id)[0];
  assert.deepStrictEqual(JSON.parse(s.price_breaks), [[25, 35], [100, 32.5]]);
  assert.deepStrictEqual(JSON.parse(s.area), { x: 0.35, y: 0.4, w: 0.3, h: 0.2 });
  const P = async q => v.json('/site/promo/price', { promoId: ch.id, qty: q });
  assert.match((await P(4)).error, /minimum for Engraved magnetic phone charger is 5/);
  assert.deepStrictEqual([(await P(10)).each, (await P(10)).total], [39, 390]);
  assert.deepStrictEqual([(await P(30)).each, (await P(30)).total], [35, 1050]);
  assert.deepStrictEqual([(await P(150)).each, (await P(150)).total], [32.5, 4875]);
  // 24 at $39 = $936 costs more than 25 at $35 = $875: say so.
  assert.deepStrictEqual((await P(24)).more, { add: 1, qty: 25, total: 875, save: 61 });
  assert.strictEqual((await P(10)).more, null);
  const page = await v.html('/site/promo/engraved-magnetic-phone-charger');
  assert.match(page, /<strong>5–24<\/strong><\/td><td>\$39\.00/);
  assert.match(page, /<strong>100\+<\/strong><\/td><td>\$32\.50/);
  assert.match(page, /"engrave":true/);
  assert.match(page, /"area":\{"x":0\.35,"y":0\.4,"w":0\.3,"h":0\.2\}/);
  assert.match(await v.html('/site/promo'), /From \$32\.50 each · min 5/);
  // Order 30 with a preview picture: the cart uses the volume price; the quote gets the preview as an approved mockup.
  const c = client('203.0.113.77'), art = await c.upload();
  const mock = 'data:image/png;base64,' + PNG.toString('base64');
  assert.ok((await c.json('/site/promo/add', { promoId: ch.id, qty: 30, art: art.id, artName: 'logo.png', mockup: mock })).ok);
  const cart = await c.html('/site/cart');
  assert.match(cart, /30 × \$35\.00/);
  assert.match(cart, /src="\/site\/mockup\/[A-Za-z0-9_-]+" alt="Your preview"/);
  const wk = new Date(); wk.setDate(wk.getDate() + 10);
  await c.post('/site/checkout', { name: 'Mo Mock', email: 'mo@example.com', delivery: 'pickup', need_by: wk.toLocaleDateString('en-CA') });
  const q = sql("SELECT * FROM quotes ORDER BY id DESC LIMIT 1")[0];
  assert.strictEqual(q.total, 1050);
  assert.deepStrictEqual(sql('SELECT qty, unit_price FROM quote_items WHERE quote_id = ?', q.id).map(x => [x.qty, x.unit_price]), [[30, 35]]);
  const m = sql('SELECT label, status FROM mockups WHERE quote_id = ?', q.id);
  assert.deepStrictEqual(m.map(x => [x.label, x.status]), [["Customer's online preview: Engraved magnetic phone charger", 'approved']]);
});
