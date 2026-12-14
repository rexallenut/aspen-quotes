// Search across customers and quote / job / invoice numbers. Run with: npm test
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const PORT = 5300 + Math.floor(Math.random() * 90), B = `http://127.0.0.1:${PORT}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'quote-search-test-'));
let proc;
const sql = (q, ...a) => { const d = new DatabaseSync(path.join(tmp, 'db', 'app.db')); try { return d.prepare(q).all(...a); } finally { d.close(); } };

function browser() {
  const jar = new Map();
  async function go(method, url, body) {
    const h = { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') };
    let payload; if (body) { h['content-type'] = 'application/x-www-form-urlencoded'; payload = new URLSearchParams(body).toString(); }
    const r = await fetch(B + url, { method, headers: h, body: payload, redirect: 'manual' });
    for (const c of r.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar.set(kv.slice(0, i), kv.slice(i + 1)); }
    return r;
  }
  return { get: u => go('GET', u), post: (u, b) => go('POST', u, b || {}) };
}

test.before(async () => {
  proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], {
    cwd: path.join(__dirname, '..'), env: { ...process.env, PORT: String(PORT), DATA_DIR: path.join(tmp, 'db'), UPLOAD_DIR: path.join(tmp, 'up'), BACKUPS: 'off', NODE_ENV: 'test' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; proc.stderr.on('data', d => { log += d; });
  for (let i = 0; i < 50; i++) { try { if ((await fetch(B + '/healthz')).ok) return; } catch {} await new Promise(r => setTimeout(r, 100)); }
  throw new Error('App did not start:\n' + log);
});
test.after(() => { proc.kill('SIGTERM'); fs.rmSync(tmp, { recursive: true, force: true }); });

const owner = browser(), prod = browser();
const ids = {};
const page = async (who, q) => { const r = await who.get('/search?q=' + encodeURIComponent(q)); return { status: r.status, loc: r.headers.get('location'), html: r.status === 200 ? await r.text() : '' }; };

test('setup', async () => {
  await owner.post('/setup', { shop_name: 'Aspen Brand Works', name: 'Olivia Owner', email: 'owner@example.com', password: 'correct-horse-1' });
  const add = (name, company, email, phone, archived) => Number(sql(`INSERT INTO customers (name, company, email, phone, archived_at) VALUES (?, ?, ?, ?, ?) RETURNING id`, name, company, email, phone, archived ? '2026-01-01' : null)[0].id);
  ids.lehi = add('Jamie Lee', 'Lehi Lacrosse', 'jamie@lehilax.org', '(801) 555-0199');
  ids.byu = add('Pat Cougar', 'BYU Athletics', 'pat@byu.edu', '801-555-7000');
  ids.old = add('Old Archived', 'Gone Co', 'old@x.com', '', true);
  const q = (number, cid, title, stage, extra = {}) => Number(sql(`INSERT INTO quotes (number, customer_id, title, stage, status, job_status, public_token, archived_at, paid_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`, number, cid, title, stage, extra.status || 'draft', extra.job || 'new', 'tok' + number, extra.archived || null, extra.paid || null)[0].id);
  ids.q1042 = q(1042, ids.lehi, 'Spring league jerseys', 'quote', { status: 'sent' });
  ids.j1050 = q(1050, ids.lehi, 'Coach polos', 'job', { job: 'in_production' });
  ids.i1077 = q(1077, ids.byu, 'Camp tees', 'invoice', { paid: '2026-11-01' });
  ids.a1090 = q(1090, ids.byu, 'Old banners', 'quote', { archived: '2026-01-01' });
  await owner.post('/team', { name: 'Pete Press', email: 'pete@x.com', password: 'password-12345', position: 'production' });
  await prod.post('/login', { email: 'pete@x.com', password: 'password-12345' });
});

test('exact numbers open the order; #1042 works too', async () => {
  for (const [term, id] of [['1042', ids.q1042], ['#1050', ids.j1050], [' 1077 ', ids.i1077]]) {
    const r = await page(owner, term);
    assert.strictEqual(r.status, 302, term);
    assert.strictEqual(r.loc, `/quotes/${id}`);
  }
  const list = await page(owner, '10');
  assert.strictEqual(list.status, 200, 'partial number lists matches');
  for (const n of ['#1042', '#1050', '#1077']) assert.ok(list.html.includes(n), n);
  assert.strictEqual((await page(owner, '9999')).status, 200, 'no such number: results page');
  assert.match((await page(owner, '9999')).html, /Nothing found/);
});

test('names, companies, emails, phones and titles', async () => {
  let r = await page(owner, 'lacrosse');
  assert.match(r.html, /Jamie Lee/); assert.match(r.html, /#1042/); assert.match(r.html, /#1050/);
  assert.doesNotMatch(r.html, /#1077/);
  r = await page(owner, 'byu.edu'); assert.match(r.html, /Pat Cougar/); assert.match(r.html, /#1077/);
  r = await page(owner, '8015550199'); assert.match(r.html, /Jamie Lee/, 'phone digits match any format');
  r = await page(owner, '555-0199'); assert.match(r.html, /Jamie Lee/);
  r = await page(owner, 'polos'); assert.match(r.html, /Coach polos/); assert.match(r.html, /In production/);
  r = await page(owner, 'camp'); assert.match(r.html, /Paid/);
  r = await page(owner, '%'); assert.match(r.html, /Nothing found/, '% is a plain character, not "match everything"');
  r = await page(owner, '<script>alert(1)</script>'); assert.doesNotMatch(r.html, /<script>alert\(1\)/, 'escaped');
});

test('archived: owner sees them marked; others with no archive permission do not', async () => {
  let r = await page(owner, 'banners'); assert.match(r.html, /Old banners/); assert.match(r.html, /Archived/);
  r = await page(owner, 'Gone Co'); assert.match(r.html, /Old Archived/);
  await owner.post('/team', { name: 'Sam Sales', email: 'sam@x.com', password: 'password-12345', position: 'sales' });
  const sales = browser(); await sales.post('/login', { email: 'sam@x.com', password: 'password-12345' });
  r = await page(sales, 'banners'); assert.match(r.html, /Nothing found/);
  r = await page(sales, '1090'); assert.strictEqual(r.status, 200, 'archived number not opened');
  r = await page(sales, 'Gone Co'); assert.match(r.html, /Nothing found/);
  r = await page(sales, '1042'); assert.strictEqual(r.status, 302);
});

test('production only finds jobs, never customers, quotes or invoices', async () => {
  let r = await page(prod, 'lacrosse');
  assert.match(r.html, /#1050/);
  assert.doesNotMatch(r.html, /#1042/); assert.doesNotMatch(r.html, /jamie@lehilax.org/); assert.doesNotMatch(r.html, /<h2>Customers/);
  assert.strictEqual((await page(prod, '1042')).status, 200, 'quote number is not opened for production');
  assert.match((await page(prod, '1042')).html, /Nothing found/);
  assert.strictEqual((await page(prod, '1050')).loc, `/quotes/${ids.j1050}`);
  r = await page(prod, '1077'); assert.match(r.html, /Nothing found/, 'no invoices');
  assert.strictEqual((await fetch(B + '/search?q=1042', { redirect: 'manual' })).status, 302, 'signed out: sent to sign in');
});

test('search box is on every page', async () => {
  const html = await (await owner.get('/dashboard')).text();
  assert.match(html, /id="topsearch"/);
  assert.match(html, /action="\/search"/);
});
