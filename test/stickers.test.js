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

test('Stickers replace Signs; unpriced kinds ask for a quote', async () => {
  await owner.post('/setup', { shop_name: 'Aspen Brand Works', name: 'Rex', email: 'rex@example.com', password: 'correct-horse-1' });
  const home = await v.html('/site');
  assert.match(home, /href="\/site\/stickers">Stickers<\/a>/);
  assert.doesNotMatch(home, /\/site\/signs/);
  assert.strictEqual((await v.get('/site/signs')).headers.get('location'), '/site/stickers');
  const list = await v.html('/site/stickers');
  for (const n of ['Custom cut stickers', 'Rectangle / square stickers', 'Circle stickers', 'Clear stickers', 'Bumper stickers', 'Transfer stickers']) assert.ok(list.includes(n), n);
  const page = await v.html('/site/stickers/clear');
  assert.match(page, /coming soon/);
  assert.match(page, /Ask for a free quote/);
});

test('the owner pastes prices from a spreadsheet; the template downloads', async () => {
  const csv = await (await owner.get('/website/stickers.csv')).text();
  assert.match(csv, /^Sticker \(dollars per square foot\),25,50,100,250,500,1000\r\n"Custom cut stickers",/);
  await owner.post('/website/stickers/paste', { paste: 'Sticker\t25\t50\t100\t250\t500\t1000\nCustom cut stickers\t$12\t10\t8\t6.50\t5\t4\nClear\t14\t12\t10\t8\t6\t5\nRainbow\t1\t1\t1\t1\t1\t1' });
  assert.match(await owner.flash('/website'), /Prices pasted for 2 kinds of sticker\. Didn(&#39;|')t recognise: Rainbow/);
  const s = JSON.parse(sql("SELECT value FROM settings WHERE key = 'stickers'")[0].value);
  assert.deepStrictEqual(s.rates['custom-cut'], { 25: 12, 50: 10, 100: 8, 250: 6.5, 500: 5, 1000: 4 });
  assert.strictEqual(s.rates.clear[1000], 5);
  const page = await owner.html('/website');
  assert.match(page, /name="rate_custom-cut_250" value="6.5"/);
});

test('prices: square feet × quantity × the rate for that break; custom sizes and amounts', async () => {
  // 3×3 = 0.0625 sq ft. 100 at $8 = $50.00. 2×2 × 25 at $12 = 0.02778 × 25 × 12 = $8.33.
  const page = await v.html('/site/stickers/custom-cut');
  assert.match(page, /<td><strong>25<\/strong><\/td><td>\$0\.33<\/td><td>\$8\.33<\/td>/);
  assert.match(page, /2″ × 2″<\/button>[\s\S]*5″ × 5″<\/button>[\s\S]*Custom<\/button>/);
  assert.deepStrictEqual(await v.json('/site/stickers/price', { type: 'custom-cut', w: 3, h: 3, qty: 100 }), { total: 50, each: 0.5, minimum: false });
  // 750 uses the 500 break ($5): 4×2.5 = 0.06944 × 750 × 5 = $260.42.
  assert.strictEqual((await v.json('/site/stickers/price', { type: 'custom-cut', w: 4, h: 2.5, qty: 750 })).total, 260.42);
  assert.match((await v.json('/site/stickers/price', { type: 'custom-cut', w: 3, h: 3, qty: 10 })).error, /smallest order is 25/);
  assert.match((await v.json('/site/stickers/price', { type: 'custom-cut', w: 30, h: 3, qty: 100 })).error, /1″ to 24″/);
  assert.match((await v.json('/site/stickers/price', { type: 'custom-cut', w: 3.1, h: 3, qty: 100 })).error, /quarter inch/);
  assert.match((await v.json('/site/stickers/price', { type: 'circle', w: 3, h: 3, qty: 100 })).error, /need a quote/);
  // Minimum order.
  await owner.post('/website/stickers', { sizes: '2x2, 3x3, 4x4, 5x5', qtys: '25, 50, 100, 250, 500, 1000', minIn: '1', maxIn: '24', minOrder: '25',
    'on_custom-cut': '1', on_rectangle: '1', on_circle: '1', on_clear: '1', on_bumper: '1', on_transfer: '1',
    'rate_custom-cut_25': '12', 'rate_custom-cut_50': '10', 'rate_custom-cut_100': '8', 'rate_custom-cut_250': '6.5', 'rate_custom-cut_500': '5', 'rate_custom-cut_1000': '4', rate_clear_25: '14' });
  assert.deepStrictEqual(await v.json('/site/stickers/price', { type: 'custom-cut', w: 2, h: 2, qty: 25 }), { total: 25, each: 1, minimum: true });
});

test('artwork is required; the line goes in the same cart and becomes a quote with the art', async () => {
  assert.match((await v.json('/site/stickers/add', { type: 'custom-cut', w: 3, h: 3, qty: 100 })).error, /Upload your artwork first/);
  const art = await v.upload();
  assert.ok(art.id);
  // The browser can't set the price.
  assert.deepStrictEqual(await v.json('/site/stickers/add', { type: 'custom-cut', w: 3, h: 3, qty: 100, art: art.id, artName: 'mylogo.png', notes: 'White border', total: 1 }), { ok: true, count: 1 });
  const cart = await v.html('/site/cart');
  assert.match(cart, /Custom cut stickers<\/strong><br>\s*3″ × 3″ · 100 stickers \(\$0\.50 each\)/);
  assert.match(cart, /Artwork: mylogo\.png/);
  assert.match(cart, /<span>Subtotal<\/span><span>\$50\.00<\/span>/);
  assert.strictEqual((await v.get(`/site/art/${art.id}/thumb`)).status, 200);
  const co = await v.html('/site/checkout');
  assert.match(co, /Custom cut stickers, 3″ × 3″ × 100<\/span><span>\$50\.00/);
  // Without online payment set up the order comes in as a request quote.
  const wk = new Date(); wk.setDate(wk.getDate() + 10);
  const r = await v.post('/site/checkout', { name: 'Sue Sticker', email: 'sue@example.com', phone: '', delivery: 'pickup', need_by: wk.toLocaleDateString('en-CA') });
  assert.strictEqual(r.status, 302);
  const q = sql("SELECT * FROM quotes WHERE title LIKE 'Website order: Custom cut stickers%'")[0];
  assert.ok(q);
  assert.strictEqual(q.total, 50);
  const ch = sql('SELECT description, qty, unit_price FROM charges WHERE quote_id = ?', q.id);
  assert.deepStrictEqual(ch.map(c => [c.description, c.qty, c.unit_price]), [['100 × Custom cut stickers, 3″ × 3″ (notes: White border)', 1, 50]]);
  const f = sql('SELECT original_name FROM request_files WHERE quote_id = ?', q.id);
  assert.deepStrictEqual(f.map(x => x.original_name), ['Custom cut stickers 3″ × 3″ - mylogo.png']);
});

test('turning a kind off hides it', async () => {
  await owner.post('/website/stickers', { sizes: '2x2, 3x3', qtys: '25, 50', minIn: '1', maxIn: '24', 'on_custom-cut': '1', 'rate_custom-cut_25': '12' });
  assert.doesNotMatch(await v.html('/site/stickers'), /Bumper stickers/);
  assert.strictEqual((await v.get('/site/stickers/bumper')).status, 404);
});
