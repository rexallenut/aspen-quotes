// Car magnets and custom vinyl banners (16.16): a set-size blank panel, and a banner priced by the square foot with
// material, grommet and pole pocket choices that reach the quote. Run with: npm test
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const PORT = 8500 + Math.floor(Math.random() * 90), B = `http://127.0.0.1:${PORT}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'quote-promo2-test-'));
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


test('car magnets and banners are listed with their prices', async () => {
  await owner.post('/setup', { shop_name: 'Aspen Brand Works', name: 'Rex', email: 'rex@example.com', password: 'correct-horse-1' });
  const page = await v.html('/site/promo');
  assert.match(page, /Car magnets, 12″ × 24″<\/span>\s*<span class="promoprice">\$69\.00 per set of 2/);
  assert.match(page, /Custom vinyl banner<\/span>\s*<span class="promoprice">\$5\.00 per sq ft/);
  const mag = await v.html('/site/promo/car-magnets-12x24');
  assert.match(mag, /\$69\.00 <span class="muted">per set of 2/);
  assert.match(mag, /How many sets/);
  const img = sql("SELECT image FROM site_promo WHERE slug = 'car-magnets-12x24'")[0].image;
  assert.strictEqual(img, 'promo-ca7a91e7c0ffee02.jpg', 'starting photo: a magnet on a car door');
  assert.strictEqual(sql("SELECT image FROM site_promo WHERE slug = 'vinyl-banner'")[0].image, 'promo-ba22e7c0ffee0003.jpg', 'starting photo: a rolled banner');
  const r = await v.get('/site/promo-img/' + img);
  assert.strictEqual(r.status, 200); assert.ok((await r.arrayBuffer()).byteLength > 20000);
  assert.match(page, new RegExp(`promo-img/${img}`));
  assert.match(mag, /class="promostage blank"/);
  const ban = await v.html('/site/promo/vinyl-banner');
  assert.match(ban, /<span id="bigprice">\$90\.00<\/span><br><span class="promorate muted" id="ratetxt">\$5\.00 per sq ft/);
  assert.match(ban, /<p class="sizecap">Largest size: up to 50 ft × 150 ft/);
  assert.match(ban, /<option value="all" selected>Grommets every 2 ft, all sides<\/option>/);
  assert.match(ban, /<option value="none" selected>No pole pockets<\/option>/);
  for (const t of ['Grommets every 2 ft, top only', 'Grommets every 2 ft, top and bottom', 'Grommets every 2 ft, left and right', 'Grommets in the four corners only', 'No grommets', '3″ pole pockets, top and bottom', '3″ pole pocket, top only'])
    assert.ok(ban.includes(t), t);
  assert.match(ban, /18 oz heavy-duty vinyl<\/strong> · \$8\.00 per sq ft/);
});

test('banner price: square feet × rate; sizes checked; 18 oz upgrade', async () => {
  const bn = sql("SELECT id FROM site_promo WHERE slug = 'vinyl-banner'")[0].id;
  let r = await v.json('/site/promo/price', { promoId: bn, qty: 1, wIn: 72, hIn: 36 });
  assert.deepStrictEqual([r.total, r.each, r.sqft], [90, 90, 18]);
  r = await v.json('/site/promo/price', { promoId: bn, qty: 2, wIn: 72, hIn: 36, material: 'upgrade' });
  assert.deepStrictEqual([r.total, r.each], [288, 144]);
  r = await v.json('/site/promo/price', { promoId: bn, qty: 1, wIn: 40, hIn: 30 });
  assert.strictEqual(r.each, 41.67, '8.33 sq ft × $5');
  assert.match((await v.json('/site/promo/price', { promoId: bn, qty: 1, wIn: 6, hIn: 36 })).error, /at least 1 ft/);
  assert.strictEqual((await v.json('/site/promo/price', { promoId: bn, qty: 1, wIn: 1800, hIn: 600 })).each, 37500, '150 ft × 50 ft is allowed');
  assert.strictEqual((await v.json('/site/promo/price', { promoId: bn, qty: 1, wIn: 600, hIn: 1800 })).each, 37500, 'either way round');
  assert.match((await v.json('/site/promo/price', { promoId: bn, qty: 1, wIn: 1812, hIn: 36 })).error, /up to 50 ft × 150 ft/);
  assert.match((await v.json('/site/promo/price', { promoId: bn, qty: 1, wIn: 612, hIn: 612 })).error, /50 ft on the short side/);
  assert.match((await v.json('/site/promo/price', { promoId: bn, qty: 0, wIn: 72, hIn: 36 })).error, /how many banners/);
});

test('magnets and a banner check out; the banner choices are on the quote', async () => {
  const mg = sql("SELECT id FROM site_promo WHERE slug = 'car-magnets-12x24'")[0].id, bn = sql("SELECT id FROM site_promo WHERE slug = 'vinyl-banner'")[0].id;
  assert.match((await v.json('/site/promo/add', { promoId: mg, qty: 1 })).error, /Upload your artwork/);
  const art = await v.upload();
  assert.ok((await v.json('/site/promo/add', { promoId: mg, qty: 2, art: art.id, artName: 'magnet.png' })).ok);
  assert.ok((await v.json('/site/promo/add', { promoId: bn, qty: 1, art: art.id, artName: 'banner.png', wIn: 96, hIn: 36, material: 'upgrade', grommets: 'topbottom', pocket: 'top' })).ok);
  const cart = await v.html('/site/cart');
  assert.match(cart, /Car magnets, 12″ × 24″ \(set of 2\)<\/strong><br>\s*2 × \$69\.00/);
  assert.match(cart, /Custom vinyl banner, 8 ft wide × 3 ft tall, 18 oz heavy-duty vinyl, grommets every 2 ft, top and bottom, 3″ pole pocket, top only \(grommets on the banner side of the pole pocket line\)/);
  assert.match(cart, /<span>Subtotal<\/span><span>\$330\.00<\/span>/);   // 138 + 24 sq ft × $8
  const wk = new Date(); wk.setDate(wk.getDate() + 10);
  await v.post('/site/checkout', { name: 'Bea Banner', email: 'bea@example.com', delivery: 'pickup', need_by: wk.toLocaleDateString('en-CA') });
  const q = sql("SELECT * FROM quotes WHERE title LIKE 'Website order: Car magnets%'")[0];
  assert.ok(q);
  assert.strictEqual(q.total, 330);
  assert.deepStrictEqual(sql('SELECT description, qty, unit_price FROM quote_items WHERE quote_id = ? ORDER BY position', q.id).map(x => [x.description, x.qty, x.unit_price]),
    [['Car magnets, 12″ × 24″ (set of 2)', 2, 69], ['Custom vinyl banner, 8 ft wide × 3 ft tall, 18 oz heavy-duty vinyl, grommets every 2 ft, top and bottom, 3″ pole pocket, top only (grommets on the banner side of the pole pocket line)', 1, 192]]);
});

test('staff can change the banner rates and the magnet size', async () => {
  const p = sql("SELECT * FROM site_promo WHERE slug = 'vinyl-banner'")[0];
  const fd = new FormData();
  for (const [k, val] of Object.entries({ name: p.name, price: '5.50', min_qty: '1', position: '3', description: p.description, needs_art: '1', active: '1', upgrade_name: '18 oz heavy-duty vinyl', upgrade_rate: '8.75', max_ft: '20', max_long_ft: '100' })) fd.append(k, val);
  await fetch(`${B}/website/promo/${p.id}`, { method: 'POST', body: fd, headers: { cookie: owner.cookie(), origin: B, 'x-forwarded-for': '198.51.100.1' }, redirect: 'manual' });
  const after = sql('SELECT price, config, kind FROM site_promo WHERE id = ?', p.id)[0];
  assert.strictEqual(after.price, 5.5); assert.strictEqual(after.kind, 'banner');
  assert.deepStrictEqual(JSON.parse(after.config), { upgrade: { name: '18 oz heavy-duty vinyl', perSqFt: 8.75 }, maxFt: 20, maxLongFt: 100 });
  assert.match((await v.json('/site/promo/price', { promoId: p.id, qty: 1, wIn: 300, hIn: 300 })).error, /up to 20 ft × 100 ft/);
  assert.ok((await v.json('/site/promo/price', { promoId: p.id, qty: 1, wIn: 1200, hIn: 36 })).each > 0, '100 ft long is fine');
  assert.match(await owner.html('/website'), /Upgrade price per sq ft/);
});

test('a promo item can have a display photo and a separate design photo', async () => {
  const p = sql("SELECT * FROM site_promo WHERE slug LIKE 'engraved-magnetic%'")[0];
  const jpg = n => new Blob([Buffer.concat([Buffer.from('ffd8ffe000104a464946', 'hex'), Buffer.alloc(2000, n)])], { type: 'image/jpeg' });
  const send = async extra => {
    const fd = new FormData();
    for (const [k, val] of Object.entries({ name: p.name, price: String(p.price), min_qty: String(p.min_qty), position: String(p.position), needs_art: '1', active: '1', preview: 'engrave', dtf: '1', ...extra.fields })) fd.append(k, val);
    for (const [k, b] of Object.entries(extra.files || {})) fd.append(k, b, k + '.jpg');
    await fetch(`${B}/website/promo/${p.id}`, { method: 'POST', body: fd, headers: { cookie: owner.cookie(), origin: B, 'x-forwarded-for': '198.51.100.1' }, redirect: 'manual' });
    return sql('SELECT image, mockup_image FROM site_promo WHERE id = ?', p.id)[0];
  };
  let r = await send({ files: { image: jpg(1), mockup_image: jpg(2) } });
  assert.ok(r.image && r.mockup_image && r.image !== r.mockup_image);
  assert.match(await v.html('/site/promo'), new RegExp(`promo-img/${r.image}`), 'cards use the display photo');
  const item = await v.html('/site/promo/' + p.slug);
  assert.match(item, new RegExp(`promo-img\\\\/${r.mockup_image}|promo-img/${r.mockup_image}`), 'the design preview uses the design photo');
  assert.strictEqual((await v.get('/site/promo-img/' + r.mockup_image)).status, 200);
  const oldDisplay = r.image;
  r = await send({ files: { image: jpg(3) } });
  assert.ok(r.image !== oldDisplay && r.mockup_image, 'changing the display photo keeps the design photo');
  r = await send({ fields: { remove_mockup_image: '1' } });
  assert.strictEqual(r.mockup_image, null);
  assert.match(await v.html('/site/promo/' + p.slug), new RegExp(`promo-img\\\\/${r.image}|promo-img/${r.image}`), 'no design photo: the display photo is used');
});

test('the charger: laser engraved by default, or full-color DTF at the same price', async () => {
  const p = sql("SELECT * FROM site_promo WHERE slug LIKE 'engraved-magnetic%'")[0];
  assert.strictEqual(JSON.parse(p.config).dtf, true);
  const page = await v.html('/site/promo/' + p.slug);
  assert.match(page, /<input type="radio" name="dec" value="engrave" checked> <span><strong>Laser engraved<\/strong>/);
  assert.match(page, /Full-color DTF<\/strong> · same price\. <span class="muted">Not as durable long term as laser engraving\./);
  assert.doesNotMatch(await v.html('/site/promo/vinyl-banner'), /type="radio" name="dec"/);
  const a = await v.json('/site/promo/price', { promoId: p.id, qty: 10 }), b = await v.json('/site/promo/price', { promoId: p.id, qty: 10, decoration: 'dtf' });
  assert.strictEqual(a.total, b.total, 'same price');
  const art = await v.upload();
  await v.json('/site/promo/add', { promoId: p.id, qty: 10, art: art.id, artName: 'x.png', decoration: 'dtf' });
  await v.json('/site/promo/add', { promoId: p.id, qty: 10, art: art.id, artName: 'x.png' });
  const cart = await v.html('/site/cart');
  assert.match(cart, /Engraved magnetic phone charger, full-color DTF/);
  assert.match(cart, /Engraved magnetic phone charger, laser engraved/);
  // Turning the option off on the Website page: everything is engraved again.
  const fd = new FormData();
  for (const [k, val] of Object.entries({ name: p.name, price: String(p.price), min_qty: String(p.min_qty), position: String(p.position), needs_art: '1', active: '1', preview: 'engrave' })) fd.append(k, val);
  await fetch(`${B}/website/promo/${p.id}`, { method: 'POST', body: fd, headers: { cookie: owner.cookie(), origin: B, 'x-forwarded-for': '198.51.100.1' }, redirect: 'manual' });
  assert.strictEqual(JSON.parse(sql('SELECT config FROM site_promo WHERE id = ?', p.id)[0].config).dtf, false);
  assert.doesNotMatch(await v.html('/site/promo/' + p.slug), /type="radio" name="dec"/);
});
