// Stickers on the website (16.6): six kinds, set or custom sizes, quantity breaks, prices per square foot from the
// owner's table, artwork required, same cart and checkout, and the order becomes a quote. Run with: npm test
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const PORT = 7700 + Math.floor(Math.random() * 90), B = `http://127.0.0.1:${PORT}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'quote-stickers-test-'));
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
  return { get: u => go('GET', u), post: (u, b) => go('POST', u, { body: b || {} }), json: async (u, j) => (await go('POST', u, { json: j })).json(),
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

test('Stickers replace Signs; prices from the pricing sheet are there from the start', async () => {
  await owner.post('/setup', { shop_name: 'Aspen Brand Works', name: 'Rex', email: 'rex@example.com', password: 'correct-horse-1' });
  const home = await v.html('/site');
  assert.match(home, /href="\/site\/stickers">Stickers<\/a>/);
  assert.doesNotMatch(home, /\/site\/signs/);
  assert.strictEqual((await v.get('/site/signs')).headers.get('location'), '/site/stickers');
  const list = await v.html('/site/stickers');
  for (const n of ['Custom cut stickers', 'Rectangle / square stickers', 'Circle stickers', 'Clear stickers', 'Bumper stickers', 'Transfer stickers']) assert.ok(list.includes(n), n);
  // Custom cut 2×2: the sheet's matched totals.
  const page = await v.html('/site/stickers/custom-cut');
  assert.match(page, /<td><strong>25<\/strong><\/td><td>\$1\.41<\/td><td>\$35\.21<\/td>/);
  assert.match(page, /<td><strong>1,000<\/strong><\/td><td>\$0\.24<\/td><td>\$235\.38<\/td>/);
  assert.match(page, /2″ × 2″<\/button>[\s\S]*5″ × 5″<\/button>[\s\S]*Custom<\/button>/);
  // Bumpers have their own sizes.
  assert.match(await v.html('/site/stickers/bumper'), /7\.5″ × 3\.75″<\/button>[\s\S]*11\.5″ × 3″<\/button>[\s\S]*15″ × 3\.75″<\/button>/);
});

test('prices match the sheet: fixed charge + area bands, lower break, capped by bigger breaks', async () => {
  const P = async (type, w, h, qty) => (await v.json('/site/stickers/price', { type, w, h, qty })).total;
  assert.strictEqual(await P('custom-cut', 3, 3, 100), 92.7);
  assert.strictEqual(await P('custom-cut', 3.5, 2.75, 100), 95.02);       // the sheet's Custom Calculator example
  assert.strictEqual(await P('rectangle', 2, 2, 25), 33.98);
  assert.strictEqual(await P('circle', 5, 5, 1000), 620.89);
  assert.strictEqual(await P('clear', 4, 4, 500), 359.46);
  assert.strictEqual(await P('clear', 2, 2, 30), 37.93);                  // exactly x.xx5: rounds up like Excel
  assert.strictEqual(await P('bumper', 7.5, 3.75, 100), 143.39);
  assert.strictEqual(await P('transfer', 5, 5, 1000), 1577.13);
  assert.strictEqual(await P('custom-cut', 8, 8, 250), 514.31);           // above 25 sq in
  // Between breaks: never more than the next break.
  const at45 = await P('custom-cut', 2, 2, 45), at50 = await P('custom-cut', 2, 2, 50);
  assert.ok(at45 <= at50);
  // Limits from the sheet.
  assert.match((await v.json('/site/stickers/price', { type: 'custom-cut', w: 3, h: 3, qty: 10 })).error, /smallest order is 25/);
  assert.match((await v.json('/site/stickers/price', { type: 'custom-cut', w: 30, h: 30, qty: 100 })).error, /up to 36″ × 24″/);
  assert.strictEqual(await P('custom-cut', 30, 20, 25) > 0, true);
  assert.match((await v.json('/site/stickers/price', { type: 'transfer', w: 16, h: 3, qty: 100 })).error, /up to 15″ on each side/);
  assert.match((await v.json('/site/stickers/price', { type: 'circle', w: 0.5, h: 0.5, qty: 100 })).error, /from 0\.75″/);
  assert.match((await v.json('/site/stickers/price', { type: 'custom-cut', w: 3.1, h: 3, qty: 100 })).error, /quarter inch/);
});

test('the owner pastes rows from the Rates tab; adjust % and minimum; old-style prices are replaced', async () => {
  await owner.post('/website/stickers/paste', { paste: 'Pricing group\tFrom quantity\tTo quantity\tFixed charge\tFirst 4\tTo 25\tAbove 25\nCustom cut\t25\t49\t30\t10\t7\t5\nRectangle/Square/Circle\t25\t49\t31\t8\t6\t4\nRainbow\t25\t49\t1\t1\t1\t1' });
  assert.match(await owner.flash('/website'), /Pasted 2 price rows\. Didn(&#39;|')t recognise: Rainbow/);
  const s = JSON.parse(sql("SELECT value FROM settings WHERE key = 'stickers'")[0].value);
  assert.deepStrictEqual(s.rates['custom-cut'][25], [30, 10, 7, 5]);
  assert.deepStrictEqual([s.rates.rectangle[25], s.rates.circle[25]], [[31, 8, 6, 4], [31, 8, 6, 4]]);
  assert.deepStrictEqual(s.rates['custom-cut'][50], [47.77, 9.29, 6.04, 4.78], 'other breaks kept');
  // 2×2 × 25 = 30 + 25/144 × 40 = 36.94.
  assert.strictEqual((await v.json('/site/stickers/price', { type: 'custom-cut', w: 2, h: 2, qty: 25 })).total, 36.94);
  const csv = await (await owner.get('/website/stickers.csv')).text();
  assert.match(csv, /^Sticker,From quantity,To quantity,Fixed charge per order \(USD\),First 4 sq in/);
  assert.match(csv, /"Custom cut stickers",25,49,30,10,7,5\r\n/);
  // Save the form with a -10% adjustment and a $40 minimum.
  const page = await owner.html('/website');
  const form = {};
  for (const m of page.matchAll(/name="((?:rate|lim|name|blurb|sizes)_[^"]+|sizes|qtys)" value="([^"]*)"/g)) form[m[1]] = m[2].replace(/&#34;/g, '"').replace(/&amp;/g, '&');
  for (const k of ['custom-cut', 'rectangle', 'circle', 'clear', 'bumper', 'transfer']) form[`on_${k}`] = '1';
  await owner.post('/website/stickers', { ...form, adjustPct: '-10', minOrder: '40' });
  assert.strictEqual((await v.json('/site/stickers/price', { type: 'custom-cut', w: 3, h: 3, qty: 100 })).total, 83.43);   // 92.70 − 10%
  assert.deepStrictEqual(await v.json('/site/stickers/price', { type: 'custom-cut', w: 2, h: 2, qty: 25 }), { total: 40, each: 1.6, minimum: true });
  await owner.post('/website/stickers', { ...form, adjustPct: '0', minOrder: '' });
  // Prices saved by 16.6.0 (one number per break) fall back to the sheet.
  sql("UPDATE settings SET value = ? WHERE key = 'stickers'", JSON.stringify({ rates: { 'custom-cut': { 25: 12 }, transfer: {} }, qtys: [25, 50, 100, 250, 500, 1000] }));
  assert.strictEqual((await v.json('/site/stickers/price', { type: 'custom-cut', w: 3, h: 3, qty: 100 })).total, 92.7);
  assert.strictEqual((await v.json('/site/stickers/price', { type: 'transfer', w: 5, h: 5, qty: 1000 })).total, 1577.13);
  // 16.6.0 saved with no prices typed in (every kind empty): still the sheet's prices.
  sql("UPDATE settings SET value = ? WHERE key = 'stickers'", JSON.stringify({ rates: { 'custom-cut': {}, rectangle: {}, circle: {}, clear: {}, bumper: {}, transfer: {} }, qtys: [25, 50, 100, 250, 500, 1000], minIn: 1, maxIn: 24 }));
  assert.strictEqual((await v.json('/site/stickers/price', { type: 'custom-cut', w: 3, h: 3, qty: 100 })).total, 92.7);
  assert.strictEqual((await v.json('/site/stickers/price', { type: 'bumper', w: 7.5, h: 3.75, qty: 100 })).total, 143.39);
});

test('artwork is required; the line goes in the same cart and becomes a quote with the art', async () => {
  assert.match((await v.json('/site/stickers/add', { type: 'custom-cut', w: 3, h: 3, qty: 100 })).error, /Upload your artwork first/);
  const art = await v.upload();
  assert.ok(art.id);
  // The browser can't set the price.
  assert.deepStrictEqual(await v.json('/site/stickers/add', { type: 'custom-cut', w: 3, h: 3, qty: 100, art: art.id, artName: 'mylogo.png', notes: 'White border', total: 1 }), { ok: true, count: 1 });
  const cart = await v.html('/site/cart');
  assert.match(cart, /Custom cut stickers<\/strong><br>\s*3″ × 3″ · 100 stickers \(\$0\.93 each\)/);
  assert.match(cart, /Artwork: mylogo\.png/);
  assert.match(cart, /<span>Subtotal<\/span><span>\$92\.70<\/span>/);
  assert.strictEqual((await v.get(`/site/art/${art.id}/thumb`)).status, 200);
  const co = await v.html('/site/checkout');
  assert.match(co, /Custom cut stickers, 3″ × 3″ × 100<\/span><span>\$92\.70/);
  // Without online payment set up the order comes in as a request quote.
  const wk = new Date(); wk.setDate(wk.getDate() + 10);
  const r = await v.post('/site/checkout', { name: 'Sue Sticker', email: 'sue@example.com', phone: '', delivery: 'pickup', need_by: wk.toLocaleDateString('en-CA') });
  assert.strictEqual(r.status, 302);
  const q = sql("SELECT * FROM quotes WHERE title LIKE 'Website order: Custom cut stickers%'")[0];
  assert.ok(q);
  assert.strictEqual(q.total, 92.7);
  const it = sql("SELECT kind, description, supplier, imprint, qty, unit_price FROM quote_items WHERE quote_id = ?", q.id);
  assert.deepStrictEqual(it.map(c => [c.kind, c.description, c.supplier, c.imprint, c.qty, c.unit_price]), [['product', '100 × Custom cut stickers, 3″ × 3″', 'Stickers', 'White border', 1, 92.7]]);
  const f = sql('SELECT original_name FROM request_files WHERE quote_id = ?', q.id);
  assert.deepStrictEqual(f.map(x => x.original_name), ['Custom cut stickers 3″ × 3″ - mylogo.png']);
});

test('shipped sticker order: one box, and the quote shows the boxes', async () => {
  await owner.post('/website/shop', { minQty: '12', shipFee: '12', stickersPerBox: '10' });
  const c = client('203.0.113.41'), art = await c.upload();
  await c.json('/site/stickers/add', { type: 'custom-cut', w: 3, h: 3, qty: 100, art: art.id, artName: 'a.png' });
  assert.match(await c.html('/site/checkout'), /Ship it: 1 box × \$12\.00 = \$12\.00/);
  const wk = new Date(); wk.setDate(wk.getDate() + 10);
  await c.post('/site/checkout', { name: 'Ship Sam', email: 'sam@example.com', delivery: 'ship', address: '123 Main St, Provo UT 84601', need_by: wk.toLocaleDateString('en-CA') });
  const q = sql("SELECT * FROM quotes ORDER BY id DESC LIMIT 1")[0];
  assert.deepStrictEqual(sql("SELECT description, unit_price FROM quote_items WHERE quote_id = ?", q.id).map(x => [x.description, x.unit_price]), [['100 × Custom cut stickers, 3″ × 3″', 92.7]]);
  assert.deepStrictEqual(sql('SELECT description, unit_price FROM charges WHERE quote_id = ? ORDER BY id', q.id).map(x => [x.description, x.unit_price]), [['Shipping (1 box × $12.00)', 12]]);
  assert.strictEqual(q.total, 104.7);
  await owner.post('/website/shop', { minQty: '12' });
});

test('turning a kind off hides it', async () => {
  await owner.post('/website/stickers', { sizes: '2x2, 3x3', qtys: '25, 50, 100, 250, 500, 1000', 'on_custom-cut': '1', 'rate_custom-cut_25_0': '28.27', 'rate_custom-cut_25_1': '9.99', 'rate_custom-cut_25_2': '6.94', 'rate_custom-cut_25_3': '5.31' });
  assert.doesNotMatch(await v.html('/site/stickers'), /Bumper stickers/);
  assert.strictEqual((await v.get('/site/stickers/bumper')).status, 404);
  assert.strictEqual((await v.json('/site/stickers/price', { type: 'custom-cut', w: 2, h: 2, qty: 25 })).total, 35.21);
});
