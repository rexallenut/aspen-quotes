// Starts the real app on a spare port with an empty, temporary database and checks the
// things that matter most before going live. Run with: npm test
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');

const PORT = 3900 + Math.floor(Math.random() * 90);
const B = `http://127.0.0.1:${PORT}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'quote-app-test-'));
let proc;

function client() {
  const jar = new Map();
  async function go(method, url, body, extraHeaders = {}) {
    const headers = { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '), ...extraHeaders };
    let payload;
    if (body instanceof FormData) payload = body;
    else if (body) { headers['content-type'] = 'application/x-www-form-urlencoded'; payload = new URLSearchParams(body).toString(); }
    const r = await fetch(B + url, { method, headers, body: payload, redirect: 'manual' });
    for (const c of r.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar.set(kv.slice(0, i), kv.slice(i + 1)); }
    return r;
  }
  return { get: (u, h) => go('GET', u, null, h), post: (u, b, h) => go('POST', u, b, h) };
}

test.before(async () => {
  proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: String(PORT), DATA_DIR: path.join(tmp, 'db'), UPLOAD_DIR: path.join(tmp, 'uploads'), BACKUP_DIR: path.join(tmp, 'backups'), BACKUPS: 'off', NODE_ENV: 'test' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let log = ''; proc.stderr.on('data', d => { log += d; });
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(B + '/healthz')).ok) return; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('App did not start:\n' + log);
});
test.after(() => { proc.kill('SIGTERM'); fs.rmSync(tmp, { recursive: true, force: true }); });

const owner = client();

test('first run: creates the owner, then setup is closed', async () => {
  let r = await owner.get('/dashboard');
  assert.strictEqual(r.headers.get('location'), '/setup');
  r = await owner.post('/setup', { shop_name: 'Aspen Brand Works', name: 'Olivia Owner', email: 'owner@example.com', password: 'correct-horse-1' });
  assert.strictEqual(r.headers.get('location'), '/dashboard');
  assert.strictEqual((await owner.get('/dashboard')).status, 200);
  const intruder = client();
  r = await intruder.post('/setup', { shop_name: 'x', name: 'x', email: 'x@x.com', password: 'aaaaaaaaaaaa' });
  assert.strictEqual(r.headers.get('location'), '/login');
});

test('signed-out visitors cannot see internal pages', async () => {
  const anon = client();
  for (const u of ['/dashboard', '/quotes', '/customers', '/reports', '/backups', '/settings', '/team']) {
    const r = await anon.get(u);
    assert.strictEqual(r.status, 302, u);
    assert.strictEqual(r.headers.get('location'), '/login', u);
  }
});

test('security headers and health check', async () => {
  const r = await fetch(B + '/login');
  assert.strictEqual(r.headers.get('x-frame-options'), 'SAMEORIGIN');
  assert.strictEqual(r.headers.get('x-content-type-options'), 'nosniff');
  assert.strictEqual(r.headers.get('x-powered-by'), null);
  const embed = await fetch(B + '/request/embed');
  assert.strictEqual(embed.headers.get('x-frame-options'), null, 'request form can be embedded');
  assert.strictEqual(await (await fetch(B + '/healthz')).text(), 'ok');
});

test('posts from another website are refused', async () => {
  const r = await owner.post('/customers', { name: 'Forged', price_type: 'retail' }, { origin: 'https://evil.example' });
  assert.strictEqual(r.status, 403);
});

test('wrong passwords lock that account for a while, not everyone', async () => {
  const c = client();
  for (let i = 0; i < 5; i++) assert.strictEqual((await c.post('/login', { email: 'nobody@example.com', password: 'nope' })).status, 401);
  assert.strictEqual((await c.post('/login', { email: 'nobody@example.com', password: 'nope' })).status, 429);
  const r = await client().post('/login', { email: 'owner@example.com', password: 'correct-horse-1' });
  assert.strictEqual(r.headers.get('location'), '/dashboard', 'others at the same address can still sign in');
});

test('customer, quote and public link', async () => {
  let r = await owner.post('/customers', { name: 'Test Customer', email: 't@example.com', price_type: 'retail', then: 'quote' });
  assert.strictEqual(r.status, 302);
  const quoteUrl = r.headers.get('location');
  assert.match(quoteUrl, /^\/quotes\/\d+$/);
  const html = await (await owner.get(quoteUrl)).text();
  assert.match(html, /Test Customer/);
  const token = (html.match(/\/q\/([A-Za-z0-9_-]{16,})/) || [])[1];
  assert.ok(token, 'quote page shows the customer link');
  assert.strictEqual((await fetch(`${B}/q/${token}`)).status, 200);
  assert.strictEqual((await fetch(`${B}/q/${token.slice(0, -1)}${token.endsWith("x") ? "y" : "x"}`)).status, 404);
});

test('production staff cannot see prices, reports or the team page', async () => {
  let r = await owner.post('/team', { name: 'Pat Production', email: 'pat@example.com', password: 'password-12345', position: 'production' });
  assert.strictEqual(r.status, 302);
  const pat = client();
  r = await pat.post('/login', { email: 'pat@example.com', password: 'password-12345' });
  assert.strictEqual(r.headers.get('location'), '/dashboard');
  for (const u of ['/reports', '/team', '/pricing', '/backups', '/customers/import']) {
    const s = (await pat.get(u)).status;
    assert.ok(s === 403 || s === 302, `${u} gave ${s}`);
  }
});

test('customer import from a Printavo export', async () => {
  const csv = 'Customer ID,First Name,Last Name,Company,Email,Phone,Tax Exempt?\n' +
    '1,Jo,Lee,"Lee, Inc.",jo@lee.example,801-555-0001,true\n2,Al,Ng,,t@example.com,,false\n';
  const fd = new FormData(); fd.append('file', new Blob([csv], { type: 'text/csv' }), 'customers.csv');
  const prev = await (await owner.post('/customers/import/preview', fd)).text();
  const token = prev.match(/name="token" value="([a-f0-9]+)"/)[1];
  assert.match(prev, /Email already in the app/);
  const r = await owner.post('/customers/import/confirm', { token, price_type: 'wholesale' });
  assert.strictEqual(r.headers.get('location'), '/customers');
  const list = await (await owner.get('/customers')).text();
  assert.match(list, /Jo Lee/);
  const again = await owner.post('/customers/import/confirm', { token, price_type: 'wholesale' });
  assert.strictEqual(again.headers.get('location'), '/customers/import', 'a preview can only be imported once');
});

test('owner can download a backup', async () => {
  const r = await owner.get('/backups/download-now');
  assert.strictEqual(r.status, 200);
  assert.match(r.headers.get('content-type'), /zip/);
  const buf = Buffer.from(await r.arrayBuffer());
  assert.strictEqual(buf.subarray(0, 2).toString(), 'PK');
});

test('changing letter case or adding a slash does not get past permissions', async () => {
  const sam = client();
  await owner.post('/team', { name: 'Sam Sales', email: 'sam@example.com', password: 'password-12345', position: 'sales' });
  assert.strictEqual((await sam.post('/login', { email: 'sam@example.com', password: 'password-12345' })).headers.get('location'), '/dashboard');
  const pat = client();
  await pat.post('/login', { email: 'pat@example.com', password: 'password-12345' });
  for (const u of ['/Backups', '/BACKUPS/download-now', '/backups/', '/backups/download-now/', '/Team', '/team/', '/Settings', '/settings/email/', '/Pricing', '/INVOICES', '/invoices/', '/Quotes', '/quotes/', '/Customers', '/customers/import/', '/Reports', '/reports/']) {
    const s = (await pat.get(u)).status;
    assert.ok(s === 403 || s === 404 || s === 302, `production ${u} gave ${s}`);
  }
  for (const u of ['/Backups/download-now', '/backups/download-now/', '/Settings/email', '/settings/email']) {
    const s = (await sam.get(u)).status;
    assert.ok(s === 403 || s === 404, `sales ${u} gave ${s}`);
  }
  const before = (await (await owner.get('/team')).text()).match(/Evil/g);
  for (const u of ['/Team', '/team/']) {
    const r = await pat.post(u, { name: 'Evil', email: `evil${u.length}@x.com`, password: 'password-12345', position: 'owner' });
    assert.ok([403, 404].includes(r.status), `POST ${u} gave ${r.status}`);
  }
  assert.strictEqual((await (await owner.get('/team')).text()).match(/Evil/g), before);
});

test('email settings: the saved password is never sent to a new mail server', async () => {
  let r = await owner.post('/settings/email', { address: 'shop@example.com', appPassword: 'abcd efgh ijkl mnop', host: 'smtp.gmail.com', port: '465' });
  assert.strictEqual(r.status, 302);
  r = await owner.post('/settings/email', { address: 'shop@example.com', appPassword: '••••••••', host: 'evil.example', port: '465' });
  await owner.get(r.headers.get('location'));
  const page = await (await owner.get('/settings/email')).text();
  assert.match(page, /smtp\.gmail\.com/);
  assert.doesNotMatch(page, /evil\.example/);
});

test('public quote page survives odd links', async () => {
  const r = await fetch(`${B}/q/nope?done=a&done=b`);
  assert.ok(r.status < 500);
});
