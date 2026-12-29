// 2-step sign-in: shop address skips it, elsewhere needs a code. Run with: npm test
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const tfLib = require('../lib/twofactor');

const PORT = 4100 + Math.floor(Math.random() * 90), B = `http://127.0.0.1:${PORT}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'quote-2fa-test-'));
const SHOP = '203.0.113.5', HOME = '198.51.100.7', CELL = '2001:db8:aaaa:bbbb::1234';
let proc;
const sql = (q, ...a) => { const d = new DatabaseSync(path.join(tmp, 'db', 'app.db')); try { return d.prepare(q).all(...a); } finally { d.close(); } };
const tf = tfLib({ db: null, getSetting: () => null, setSetting: () => {} });

function client(ip) {
  const jar = new Map();
  const c = { ip };
  async function go(method, url, body) {
    const headers = { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '), 'x-forwarded-for': c.ip };
    let payload;
    if (body) { headers['content-type'] = 'application/x-www-form-urlencoded'; payload = new URLSearchParams(body).toString(); }
    const r = await fetch(B + url, { method, headers, body: payload, redirect: 'manual' });
    for (const ck of r.headers.getSetCookie()) { const [kv] = ck.split(';'); const i = kv.indexOf('='); jar.set(kv.slice(0, i), kv.slice(i + 1)); }
    return r;
  }
  c.get = u => go('GET', u); c.post = (u, b) => go('POST', u, b || {}); c.jar = jar;
  return c;
}
const loc = r => r.headers.get('location');
const appCode = (secret, offset = 0) => tf.totpAt(secret, Math.floor(Date.now() / 30000) + offset);

test.before(async () => {
  proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: String(PORT), DATA_DIR: path.join(tmp, 'db'), UPLOAD_DIR: path.join(tmp, 'up'), BACKUPS: 'off', NODE_ENV: 'test' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let log = ''; proc.stderr.on('data', d => { log += d; });
  for (let i = 0; i < 50; i++) { try { if ((await fetch(B + '/healthz')).ok) return; } catch {} await new Promise(r => setTimeout(r, 100)); }
  throw new Error('App did not start:\n' + log);
});
test.after(() => { proc.kill('SIGTERM'); fs.rmSync(tmp, { recursive: true, force: true }); });

const owner = client(SHOP);
let secret;
const login = (c, email = 'owner@example.com', password = 'correct-horse-1') => c.post('/login', { email, password });

test('owner sets up: shop address, authenticator app, then turns it on', async () => {
  await owner.post('/setup', { shop_name: 'Aspen Brand Works', name: 'Olivia Owner', email: 'owner@example.com', password: 'correct-horse-1' });
  let html = await (await owner.get('/settings/security')).text();
  assert.match(html, /203\.0\.113\.5/);
  // can't turn on before having a way to get codes
  html = await (await owner.post('/settings/security', { enforce: '1', mode: 'remember' })).text();
  assert.match(html, /Before turning this on/);
  await owner.post('/settings/security/networks', { current: '1', label: 'Shop Wi-Fi' });
  // authenticator app
  html = await (await owner.post('/account/2fa/app/start')).text();
  assert.match(html, /data:image\/png;base64/);
  secret = html.match(/<code[^>]*>([A-Z2-7 ]+)<\/code>/)[1].replace(/ /g, '');
  html = await (await owner.post('/account/2fa/app/confirm', { code: '000000' })).text();
  assert.match(html, /didn(&#39;|')t match/);
  assert.strictEqual(loc(await owner.post('/account/2fa/app/confirm', { code: appCode(secret) })), '/account');
  assert.strictEqual(loc(await owner.post('/settings/security', { enforce: '1', mode: 'remember' })), '/settings/security');
  assert.strictEqual((await owner.get('/dashboard')).status, 200, 'owner at the shop stays signed in');
});

test('at the shop: password only', async () => {
  const c = client(SHOP);
  assert.strictEqual(loc(await login(c)), '/dashboard');
});

test('away from the shop: a code is needed, wrong codes refused', async () => {
  sql('UPDATE users SET totp_last_step = NULL');
  const c = client(HOME);
  assert.strictEqual(loc(await login(c)), '/login/verify');
  assert.strictEqual(loc(await c.get('/dashboard')), '/login', 'not signed in until the code is entered');
  const page = await (await c.get('/login/verify')).text();
  assert.match(page, /authenticator app/i);
  assert.match(await (await c.post('/login/verify', { method: 'app', code: '123456' })).text(), /isn(&#39;|')t right/);
  assert.strictEqual(loc(await c.post('/login/verify', { method: 'app', code: appCode(secret) })), '/dashboard');
  assert.strictEqual((await c.get('/dashboard')).status, 200);
  // the same code can't be used twice
  const d = client(HOME);
  await login(d);
  assert.match(await (await d.post('/login/verify', { method: 'app', code: appCode(secret) })).text(), /isn(&#39;|')t right/);
});

test('5 wrong codes sends you back to sign in', async () => {
  const c = client(HOME);
  await login(c);
  for (let i = 0; i < 4; i++) await c.post('/login/verify', { method: 'app', code: '111111' });
  assert.strictEqual(loc(await c.post('/login/verify', { method: 'app', code: '111111' })), '/login');
  assert.strictEqual(loc(await c.get('/login/verify')), '/login');
});

test('signed in at the shop, then taken home: asked for a code', async () => {
  sql('UPDATE users SET totp_last_step = NULL');
  const c = client(SHOP);
  await login(c);
  assert.strictEqual((await c.get('/quotes')).status, 200);
  c.ip = HOME;
  assert.strictEqual(loc(await c.get('/quotes')), '/login/verify');
  assert.strictEqual(loc(await c.post('/login/verify', { method: 'app', code: appCode(secret) })), '/quotes');
  assert.strictEqual((await c.get('/quotes')).status, 200);
});

test('remember this device skips the code next time; "every time" mode ignores it', async () => {
  sql('UPDATE users SET totp_last_step = NULL');
  const c = client(CELL);
  await login(c);
  await c.post('/login/verify', { method: 'app', code: appCode(secret), remember: '1' });
  assert.ok(c.jar.has('shopq.td'));
  await c.post('/logout');
  assert.strictEqual(loc(await login(c)), '/dashboard', 'remembered device');
  c.ip = '2001:db8:aaaa:cccc::9';
  await c.post('/logout');
  assert.strictEqual(loc(await login(c)), '/dashboard', 'remembered device works on a new network');
  const acct = await (await c.get('/account')).text();
  assert.match(acct, /Remembered devices[\s\S]*Forget/);
  await owner.post('/settings/security', { enforce: '1', mode: 'every' });
  await c.post('/logout');
  assert.strictEqual(loc(await login(c)), '/login/verify', 'every-time mode');
  assert.strictEqual(sql('SELECT COUNT(*) n FROM trusted_devices')[0].n, 0);
  await owner.post('/settings/security', { enforce: '1', mode: 'remember' });
});

test('employee without an app, phone or email is offered a one-time code from the owner', async () => {
  await owner.post('/team', { name: 'Sam Sales', email: 'sam@example.com', password: 'password-12345', position: 'sales' });
  const s = client(HOME);
  assert.strictEqual(loc(await login(s, 'sam@example.com', 'password-12345')), '/login/verify');
  const html = await (await s.get('/login/verify')).text();
  assert.match(html, /one-time sign-in code/);
  assert.doesNotMatch(html, /no way to send you a code/);
  const atShop = client(SHOP);
  assert.strictEqual(loc(await login(atShop, 'sam@example.com', 'password-12345')), '/dashboard');
});

test('only the owner can change sign-in security; team reset clears a lost phone', async () => {
  const s = client(SHOP);
  await login(s, 'sam@example.com', 'password-12345');
  assert.strictEqual((await s.get('/settings/security')).status, 403);
  assert.strictEqual((await s.post('/settings/security', { enforce: '' })).status, 403);
  const samId = sql("SELECT id FROM users WHERE email='sam@example.com'")[0].id;
  sql("UPDATE users SET totp_secret = 'JBSWY3DPEHPK3PXP' WHERE id = ?", samId);
  assert.strictEqual(loc(await owner.post(`/team/${samId}/reset-2fa`)), '/team');
  assert.strictEqual(sql('SELECT totp_secret FROM users WHERE id = ?', samId)[0].totp_secret, null);
  assert.strictEqual(loc(await s.get('/dashboard')), '/login', 'they were signed out');
});

test('a forged forwarded address cannot pretend to be the shop through the real proxy', async () => {
  // With one proxy in front (Render), the app trusts only the last address the proxy adds.
  const c = client(`${SHOP}, ${HOME}`);
  assert.strictEqual(loc(await login(c)), '/login/verify');
});
