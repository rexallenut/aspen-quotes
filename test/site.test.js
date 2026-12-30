// The public website: products loaded from (stand-in) suppliers, pages, its own address, search. Run with: npm test
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const PORT = 6300 + Math.floor(Math.random() * 90), B = `http://127.0.0.1:${PORT}`;
const SPORT = 6400 + Math.floor(Math.random() * 90), SB = `http://127.0.0.1:${SPORT}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'quote-site-test-'));
let proc, sup;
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
// A visit to the website's own address (the Host header can't be set with fetch).
const onSite = (url, host = 'aspenbrandworks.com') => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port: PORT, path: url, headers: { host, 'x-forwarded-for': '203.0.113.50' } }, res => {
    let body = ''; res.on('data', d => { body += d; }); res.on('end', () => resolve({ status: res.statusCode, body, headers: res.headers }));
  }).on('error', reject);
});

test.before(async () => {
  sup = spawn(process.execPath, [path.join(__dirname, 'helpers', 'fakeSuppliers.js'), String(SPORT)], { stdio: 'ignore' });
  proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], {
    cwd: path.join(__dirname, '..'), stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: String(PORT), DATA_DIR: path.join(tmp, 'db'), UPLOAD_DIR: path.join(tmp, 'up'), BACKUPS: 'off', NODE_ENV: 'test',
      SS_ACCOUNT_NUMBER: '98765', SS_API_KEY: 'ss-key-abc', SS_BASE: SB, SANMAR_CUSTOMER_NUMBER: '123456', SANMAR_USERNAME: 'aspenapi', SANMAR_PASSWORD: 'sm-secret', SANMAR_BASE: SB,
      SITE_LOAD_PAUSE_MS: '5' } });
  let log = ''; proc.stderr.on('data', d => { log += d; });
  for (let i = 0; i < 50; i++) { try { if ((await fetch(B + '/healthz')).ok) break; } catch {} await new Promise(r => setTimeout(r, 100)); if (i === 49) throw new Error('App did not start:\n' + log); }
  for (let i = 0; i < 30; i++) { try { await fetch(SB + '/__orders'); return; } catch {} await new Promise(r => setTimeout(r, 100)); }
});
test.after(() => { proc.kill('SIGTERM'); sup.kill('SIGTERM'); fs.rmSync(tmp, { recursive: true, force: true }); });

const owner = browser('198.51.100.1');
const slugOf = (brand, style) => sql('SELECT slug FROM site_products WHERE brand = ? AND style = ?', brand, style)[0].slug;

test('starter list loads colors and photos from the right supplier and style', async () => {
  await owner.post('/setup', { shop_name: 'Aspen Brand Works', name: 'Rex', email: 'rex@example.com', password: 'correct-horse-1' });
  assert.match(await (await owner.get('/website')).text(), /Load the 46 starter styles/);
  await owner.post('/website/starter');
  assert.strictEqual(sql('SELECT COUNT(*) n FROM site_products')[0].n, 46);
  for (let i = 0; i < 100; i++) {
    if (!sql("SELECT COUNT(*) n FROM site_products WHERE load_state IN ('waiting','loading')")[0].n) break;
    await new Promise(r => setTimeout(r, 100));
  }
  const get = (brand, style) => { const r = sql('SELECT * FROM site_products WHERE brand = ? AND style = ?', brand, style)[0]; return { ...r, d: JSON.parse(r.data || '{}') }; };
  const g = get('Gildan', '5000');
  assert.strictEqual(g.load_state, 'ok');
  assert.strictEqual(g.d.source, 'ss');
  assert.match(g.d.colors[0].front, /^https:\/\/cdn\.ssactivewear\.com\/Images\/Color\/39_/, 'Gildan 5000, not the other brand\'s 5000');
  assert.match(g.d.colors[0].back, /_b\.jpg$/);
  assert.deepStrictEqual(g.d.colors[0].sizes, ['S', 'M', 'L', 'XL', '2XL']);
  assert.strictEqual(get('Comfort Colors', '1717').load_state, 'ok');
  const pc = get('Port & Company', 'PC54');
  assert.strictEqual(pc.d.source, 'sanmar');
  assert.match(pc.d.colors[0].front, /^https:\/\/cdnm\.sanmar\.com\/flat\//);
  assert.match(pc.d.colors[0].swatch, /^https:\/\/cdnm\.sanmar\.com\/swatch\//, 'the color\'s own square, not the style\'s color chart');
  // Styles the stand-in suppliers don't carry say so.
  assert.strictEqual(get('Nike', 'NKDC1963').load_state, 'error');
  const page = await (await owner.get('/website')).text();
  assert.match(page, /Gildan 5000/);
  assert.match(page, /3 colors/);
});

test('home, category and product pages show loaded products with prices', async () => {
  let html = await (await fetch(B + '/site')).text();
  assert.match(html, /Your logo, on gear people actually wear\./);
  assert.match(html, /Customer favorites/);
  assert.match(html, /Comfort Colors 1717/);
  assert.match(html, /From <strong>\$\d+\.\d\d<\/strong> each/);
  assert.match(html, /\/site\/img\?u=https%3A%2F%2Fcdn\.ssactivewear\.com/);
  html = await (await fetch(B + '/site/c/t-shirts?type=tshirts')).text();
  assert.match(html, /Heavy Cotton T-Shirt/);
  assert.doesNotMatch(html, /Heavy Cotton Long Sleeve/);
  const slug = slugOf('Comfort Colors', '1717');
  html = await (await fetch(B + `/site/p/${slug}?color=black`)).text();
  assert.match(html, /Garment-Dyed Heavyweight Tee/);
  assert.match(html, /aria-label="Black"[^>]*aria-pressed="true"|aria-pressed="true"[^>]*/);
  assert.match(html, /id="colorname">Black</);
  assert.match(html, /data-dview="back"/);
  assert.match(html, /href="\/request\?style=Comfort\+Colors\+1717&amp;color=Black"/);
  assert.match(html, /id="designer-data"/);   // the designer replaces the plain size list
  assert.match(html, /"sizes":\["S","M"/);
  // A product whose colors didn't load still has a page, without photos.
  assert.strictEqual((await fetch(B + `/site/p/${slugOf('Nike', 'NKDC1963')}`)).status, 200);
  assert.strictEqual((await fetch(B + '/site/p/nothing-here')).status, 404);
});

test('on the website\'s own address: pages without /site, staff pages don\'t exist, the quote form is filled in', async () => {
  let r = await onSite('/');
  assert.strictEqual(r.status, 200);
  assert.match(r.body, /href="\/c\/t-shirts"/);
  assert.doesNotMatch(r.body, /href="\/site\//);
  assert.match(r.body, /src="\/img\?u=/);
  r = await onSite(`/p/${slugOf('Gildan', '5000')}`);
  assert.match(r.body, /Heavy Cotton T-Shirt/);
  r = await onSite('/quotes');
  assert.strictEqual(r.status, 404);
  r = await onSite('/website');
  assert.strictEqual(r.status, 404);
  r = await onSite('/request?style=Comfort%20Colors%201717&color=Black');
  assert.strictEqual(r.status, 200);
  assert.match(r.body, /name="item1_style" value="Comfort Colors 1717"/);
  assert.match(r.body, /name="item1_color" value="Black"/);
  assert.strictEqual((await onSite('/sms')).status, 200);
  assert.strictEqual(r.headers['x-robots-tag'], undefined);
  assert.strictEqual((await onSite('/')).headers['x-robots-tag'], 'all');
  assert.strictEqual((await fetch(B + '/site')).headers.get('x-robots-tag'), 'noindex', 'the preview isn\'t indexed');
});

test('search all apparel: our favorites, supplier styles and colors, each linking to a quote', async () => {
  let html = await (await fetch(B + '/site/search?q=PC54')).text();
  assert.match(html, /From our favorites/);
  assert.match(html, /Core Cotton Tee/);
  assert.match(html, /href="\/request\?style=PC54&amp;color=Navy"/);
  html = await (await fetch(B + '/site/search?q=62')).text();
  assert.match(html, /Matching styles/);
  assert.match(html, /Next Level 6210/);
  html = await (await fetch(B + '/site/search?q=zzzz9')).text();
  assert.match(html, /couldn(&#39;|')t find that one here/);
  assert.doesNotMatch(html, /SanMar|S&amp;S|connected/i, 'no supplier names or setup messages for customers');
  // Our own products: any word order, spaces/dashes/plus ignored, product words.
  for (const [q, want] of [['gildan heavy', /Heavy Cotton/], ['next level', /6210/], ['heavy-cotton', /Heavy Cotton/]]) {
    assert.match(await (await fetch(B + '/site/search?q=' + encodeURIComponent(q))).text(), want, q);
  }
  // Team stores are private: no page, no menu link.
  const home = await (await fetch(B + '/site')).text();
  assert.doesNotMatch(home, /team-stores|Team stores/);
  assert.strictEqual((await fetch(B + '/site/team-stores', { redirect: 'manual' })).status, 301);
});

test('photo proxy only fetches supplier photos', async () => {
  assert.strictEqual((await fetch(B + '/site/img?u=' + encodeURIComponent('https://evil.example.com/x.jpg'))).status, 404);
  assert.strictEqual((await fetch(B + '/site/img?u=' + encodeURIComponent('http://www.ssactivewear.com/x.jpg'))).status, 404, 'https only');
  assert.strictEqual((await fetch(B + '/site/img?u=' + encodeURIComponent(SB + '/v2/styles'))).status, 404);
});

test('staff: edit, hide, add, home page text; sales can\'t manage the website', async () => {
  const id = sql("SELECT id FROM site_products WHERE brand = 'Gildan' AND style = '5000'")[0].id;
  await owner.post(`/website/products/${id}`, { name: 'Heavy Cotton T-Shirt', brand: 'Gildan', category: 'tshirts', template: 'tee', methods: 'screen', supplier: 'ss', position: '5' });
  assert.strictEqual(sql('SELECT active FROM site_products WHERE id = ?', id)[0].active, 0);
  assert.strictEqual((await fetch(B + `/site/p/${slugOf('Gildan', '5000')}`)).status, 404, 'hidden');
  await owner.post('/website/products', { style: '6210', brand: 'Next Level', name: 'CVC Crew', category: 'tshirts', template: 'tee', methods: ['screen'], supplier: 'ss' });
  assert.strictEqual(sql("SELECT COUNT(*) n FROM site_products WHERE style = '6210'")[0].n, 1);
  const dup = await owner.post('/website/products', { style: '6210', brand: 'Next Level', name: 'Again', category: 'tshirts', supplier: 'ss' });
  assert.strictEqual(sql("SELECT COUNT(*) n FROM site_products WHERE style = '6210'")[0].n, 1);
  assert.strictEqual(dup.status, 302);
  await owner.post('/website/settings', { eyebrow: 'Spanish Fork, Utah', headline: 'Gear for your team.', sub: '', announcement: 'Closed Dec 25.' });
  const html = await (await fetch(B + '/site')).text();
  assert.match(html, /Gear for your team\./);
  assert.match(html, /class="announce">Closed Dec 25\./);
  assert.match(html, /Pick a shirt, hat or hoodie/, 'blank text falls back to the default');
  await owner.post('/team', { name: 'Sam', email: 'sam@example.com', password: 'password-12345', position: 'sales' });
  const sam = browser('198.51.100.9');
  await sam.post('/login', { email: 'sam@example.com', password: 'password-12345' });
  assert.strictEqual((await sam.get('/website')).status, 403);
  assert.strictEqual((await sam.post('/website/starter')).status, 403);
});
