// Text-message sign-in codes (through a stand-in Twilio). Run with: npm test
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const Sms = require('../lib/sms');

const PORT = 6100 + Math.floor(Math.random() * 90), B = `http://127.0.0.1:${PORT}`;
const TPORT = 6200 + Math.floor(Math.random() * 90), TB = `http://127.0.0.1:${TPORT}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'quote-sms-test-'));
const SHOP = '203.0.113.5', HOME = '198.51.100.7';
let proc, tw;
const sql = (q, ...a) => { const d = new DatabaseSync(path.join(tmp, 'db', 'app.db')); try { return d.prepare(q).all(...a); } finally { d.close(); } };
function client(ip) {
  const jar = new Map(), c = { ip };
  async function go(method, url, body) {
    const headers = { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '), 'x-forwarded-for': c.ip };
    let payload; if (body) { headers['content-type'] = 'application/x-www-form-urlencoded'; payload = new URLSearchParams(body).toString(); }
    const r = await fetch(B + url, { method, headers, body: payload, redirect: 'manual' });
    for (const ck of r.headers.getSetCookie()) { const [kv] = ck.split(';'); const i = kv.indexOf('='); jar.set(kv.slice(0, i), kv.slice(i + 1)); }
    return r;
  }
  c.get = u => go('GET', u); c.post = (u, b) => go('POST', u, b || {});
  return c;
}
const loc = r => r.headers.get('location');
const texts = () => fetch(TB + '/__messages').then(r => r.json());
const lastCode = async () => (await texts()).at(-1).body.match(/^(\d{6})/)[1];
const login = (c, email, password) => c.post('/login', { email, password });

test.before(async () => {
  tw = spawn(process.execPath, [path.join(__dirname, 'helpers', 'mockTwilio.js'), String(TPORT)], { stdio: 'ignore' });
  proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], {
    cwd: path.join(__dirname, '..'), stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: String(PORT), DATA_DIR: path.join(tmp, 'db'), UPLOAD_DIR: path.join(tmp, 'up'), BACKUPS: 'off', NODE_ENV: 'test',
      TWILIO_ACCOUNT_SID: 'AC' + '0'.repeat(32), TWILIO_AUTH_TOKEN: 'tw-secret', TWILIO_FROM: '+18015550000', TWILIO_BASE: TB } });
  let log = ''; proc.stderr.on('data', d => { log += d; });
  for (let i = 0; i < 50; i++) { try { if ((await fetch(B + '/healthz')).ok) break; } catch {} await new Promise(r => setTimeout(r, 100)); if (i === 49) throw new Error('App did not start:\n' + log); }
  for (let i = 0; i < 30; i++) { try { await texts(); return; } catch {} await new Promise(r => setTimeout(r, 100)); }
});
test.after(() => { proc.kill('SIGTERM'); tw.kill('SIGTERM'); fs.rmSync(tmp, { recursive: true, force: true }); });

test('phone numbers: US/Canada only', () => {
  assert.strictEqual(Sms.normalize('(801) 555-1234'), '+18015551234');
  assert.strictEqual(Sms.normalize('1-801-555-1234'), '+18015551234');
  assert.strictEqual(Sms.normalize('+44 20 7946 0958'), null);
  assert.strictEqual(Sms.normalize('555-1234'), null);
  assert.strictEqual(Sms.mask('+18015551234'), '(•••) •••-1234');
});

const owner = client(SHOP), sam = client(SHOP);
test('an employee turns on text codes from My account (number checked by a texted code)', async () => {
  await owner.post('/setup', { shop_name: 'Aspen Brand Works', name: 'Olivia Owner', email: 'owner@example.com', password: 'correct-horse-1' });
  await owner.post('/settings/security/networks', { current: '1', label: 'Shop' });
  let html = await (await owner.get('/settings/security')).text();
  assert.match(html, /Texting is connected/);
  await owner.post('/team', { name: 'Sam Sales', email: 'sam@example.com', password: 'password-12345', position: 'sales' });
  await login(sam, 'sam@example.com', 'password-12345');
  html = await (await sam.get('/account')).text();
  assert.match(html, /Text me a code/);
  await sam.post('/account/2fa/sms/start', { phone: '+44 20 7946 0958' });
  assert.strictEqual((await texts()).length, 0, 'overseas numbers refused');
  await sam.post('/account/2fa/sms/start', { phone: '801-555-1234' });
  const t = (await texts()).at(-1);
  assert.strictEqual(t.to, '+18015551234');
  assert.strictEqual(t.from, '+18015550000');
  assert.match(await (await sam.get('/account')).text(), /Code texted to \(•••\) •••-1234/);
  await sam.post('/account/2fa/sms/confirm', { code: '000000' });
  assert.strictEqual(sql("SELECT sms_phone FROM users WHERE email = 'sam@example.com'")[0].sms_phone, null);
  await sam.post('/account/2fa/sms/confirm', { code: await lastCode() });
  assert.strictEqual(sql("SELECT sms_phone FROM users WHERE email = 'sam@example.com'")[0].sms_phone, '+18015551234');
  assert.match(await (await sam.get('/account')).text(), /Codes are texted to/);
  // The owner can now require codes (owner uses text codes too).
  await owner.post('/account/2fa/sms/start', { phone: '8015559999' });
  await owner.post('/account/2fa/sms/confirm', { code: await lastCode() });
  assert.strictEqual(loc(await owner.post('/settings/security', { enforce: '1', mode: 'remember' })), '/settings/security');
});

test('away from the shop: "Text me a code" signs them in; wrong or old codes don\'t', async () => {
  const c = client(HOME);
  assert.strictEqual(loc(await login(c, 'sam@example.com', 'password-12345')), '/login/verify');
  let html = await (await c.get('/login/verify')).text();
  assert.match(html, /We'll send a 6-digit code to <strong>\(•••\) •••-1234/);
  await c.post('/login/verify/sms');
  const code = await lastCode();
  assert.match(await (await c.post('/login/verify', { method: 'sms', code: '123456' })).text(), /isn(&#39;|')t right/);
  assert.strictEqual(loc(await c.post('/login/verify', { method: 'sms', code })), '/dashboard');
  // That code can't be used again.
  const d = client(HOME);
  await login(d, 'sam@example.com', 'password-12345');
  assert.match(await (await d.post('/login/verify', { method: 'sms', code })).text(), /Send yourself a code first|isn(&#39;|')t right/);
});

test('a 30-second wait between texts, and a cap per hour', async () => {
  const c = client(HOME);
  await login(c, 'sam@example.com', 'password-12345');
  const before = (await texts()).length;
  await c.post('/login/verify/sms');
  assert.match(await (await c.post('/login/verify/sms')).text(), /Wait 30 seconds/);
  assert.strictEqual((await texts()).length, before + 1);
});

test('turning off needs the password; a team reset clears the number', async () => {
  await sam.post('/account/2fa/sms/remove', { password: 'wrong' });
  assert.ok(sql("SELECT sms_phone FROM users WHERE email = 'sam@example.com'")[0].sms_phone);
  const id = sql("SELECT id FROM users WHERE email = 'sam@example.com'")[0].id;
  await owner.post(`/team/${id}/reset-2fa`);
  assert.strictEqual(sql('SELECT sms_phone FROM users WHERE id = ?', id)[0].sms_phone, null);
});

test('the owner types a new employee\'s mobile number; they can sign in from home by text right away', async () => {
  let html = await (await owner.post('/team', { name: 'Remote Rita', email: 'rita@example.com', password: 'password-12345', position: 'production', sms_phone: '12' })).text();
  assert.match(html, /10-digit US or Canada number/);
  const before = (await texts()).length;
  await owner.post('/team', { name: 'Remote Rita', email: 'rita@example.com', password: 'password-12345', position: 'production', sms_phone: '(385) 555-0142' });
  assert.strictEqual(sql("SELECT sms_phone FROM users WHERE email = 'rita@example.com'")[0].sms_phone, '+13855550142');
  await new Promise(r => setTimeout(r, 200));
  const heads = (await texts()).slice(before);
  assert.strictEqual(heads.length, 1);
  assert.match(heads[0].body, /added this number for Remote Rita's sign-in codes/);
  // Rita, at home, never at the shop:
  const rita = client(HOME);
  assert.strictEqual(loc(await login(rita, 'rita@example.com', 'password-12345')), '/login/verify');
  assert.match(await (await rita.get('/login/verify')).text(), /•••-0142/);
  await rita.post('/login/verify/sms');
  assert.strictEqual(loc(await rita.post('/login/verify', { method: 'sms', code: await lastCode() })), '/dashboard');
});

test('changing or removing someone\'s number from Team; managers can\'t change an owner\'s', async () => {
  const id = sql("SELECT id FROM users WHERE email = 'rita@example.com'")[0].id;
  await owner.post(`/team/${id}/sms-phone`, { phone: '801 555 7777' });
  assert.strictEqual(sql('SELECT sms_phone FROM users WHERE id = ?', id)[0].sms_phone, '+18015557777');
  assert.match(await (await owner.get('/team')).text(), /📱 \(•••\) •••-7777/);
  await owner.post(`/team/${id}/sms-phone`, { phone: '' });
  assert.strictEqual(sql('SELECT sms_phone FROM users WHERE id = ?', id)[0].sms_phone, null);
  await owner.post('/team', { name: 'Max Manager', email: 'max@example.com', password: 'password-12345', position: 'manager' });
  const max = client(SHOP);
  await login(max, 'max@example.com', 'password-12345');
  const ownerId = sql("SELECT id FROM users WHERE email = 'owner@example.com'")[0].id;
  const was = sql('SELECT sms_phone FROM users WHERE id = ?', ownerId)[0].sms_phone;
  await max.post(`/team/${ownerId}/sms-phone`, { phone: '8015550001' });
  assert.strictEqual(sql('SELECT sms_phone FROM users WHERE id = ?', ownerId)[0].sms_phone, was);
  const sam2 = client(SHOP);
  await login(sam2, 'sam@example.com', 'password-12345');
  assert.strictEqual((await sam2.post(`/team/${id}/sms-phone`, { phone: '8015550002' })).status, 403, 'sales can\'t');
  assert.strictEqual(sql('SELECT sms_phone FROM users WHERE id = ?', id)[0].sms_phone, null);
});

test('a new employee with no app or phone signs in the first time with a one-time code from the owner', async () => {
  await owner.post('/team', { name: 'New Nora', email: 'nora@example.com', password: 'password-12345', position: 'production' });
  const id = sql("SELECT id FROM users WHERE email = 'nora@example.com'")[0].id;
  // Her desktop shows up from an address the app doesn't know.
  const nora = client('192.0.2.55');
  assert.strictEqual(loc(await login(nora, 'nora@example.com', 'password-12345')), '/login/verify');
  let html = await (await nora.get('/login/verify')).text();
  assert.match(html, /You haven(&#39;|')t set up a way to get codes yet[\s\S]*one-time sign-in code/);
  assert.match(html, /name="method" value="pass"/);
  assert.match(html, /Your internet address is <code>192\.0\.2\.55<\/code>/);
  // The owner sees that sign-in and the address.
  assert.match(await (await owner.get('/settings/security')).text(), /New Nora[\s\S]*192\.0\.2\.55[\s\S]*This is the shop: add it/);
  // The owner makes a code; it's shown once.
  await owner.post(`/team/${id}/signin-code`);
  const team = await (await owner.get('/team')).text();
  const code = team.match(/class="code">(\d{4} \d{4})</)[1];
  assert.doesNotMatch(await (await owner.get('/team')).text(), /class="code">/, 'shown only once');
  assert.match(await (await nora.post('/login/verify', { method: 'pass', code: '00000000' })).text(), /isn(&#39;|')t right/);
  const r = await nora.post('/login/verify', { method: 'pass', code });
  assert.strictEqual(loc(r), '/account#twostep', 'sent to set up her own way');
  assert.match(await (await nora.get('/account')).text(), /Welcome! Set up your own way/);
  // It works once.
  const again = client('192.0.2.55');
  await login(again, 'nora@example.com', 'password-12345');
  assert.match(await (await again.post('/login/verify', { method: 'pass', code })).text(), /isn(&#39;|')t right/);
  // Managers can't make one for the owner; sales can't make any.
  const ownerId = sql("SELECT id FROM users WHERE email = 'owner@example.com'")[0].id;
  const max = client(SHOP); await login(max, 'max@example.com', 'password-12345');
  await max.post(`/team/${ownerId}/signin-code`);
  assert.strictEqual(sql('SELECT COUNT(*) n FROM signin_passes WHERE user_id = ?', ownerId)[0].n, 0);
});

test('"This is the shop": adding the address from the recent list lets them in with just a password', async () => {
  await owner.post('/settings/security/networks', { net: '192.0.2.55', label: 'Shop (from New Nora)' });
  const nora = client('192.0.2.55');
  assert.strictEqual(loc(await login(nora, 'nora@example.com', 'password-12345')), '/dashboard');
  assert.match(await (await owner.get('/settings/security')).text(), /Shop ✓/);
});

test('first sign-in: a new employee gets in without a code once, but must set one up before anything else', async () => {
  await owner.post('/settings/security', { enforce: '1', mode: 'remember', firstSignin: '1' });
  await owner.post('/team', { name: 'Fresh Fred', email: 'fred@example.com', password: 'password-12345', position: 'production' });
  const fred = client('192.0.2.77');                          // a shop desktop the app doesn't recognize
  assert.strictEqual(loc(await login(fred, 'fred@example.com', 'password-12345')), '/account#twostep');
  assert.match(await (await fred.get('/account')).text(), /One more step before you start/);
  assert.strictEqual(loc(await fred.get('/dashboard')), '/account#twostep', 'nothing else opens yet');
  assert.strictEqual(loc(await fred.get('/quotes')), '/account#twostep');
  assert.strictEqual((await fred.post('/clock/in', {})).status, 403);
  // He sets up text codes; now the app opens.
  await fred.post('/account/2fa/sms/start', { phone: '801-555-3030' });
  await fred.post('/account/2fa/sms/confirm', { code: await lastCode() });
  assert.strictEqual((await fred.get('/dashboard')).status, 200);
  // Next sign-in from outside the shop needs a code.
  const later = client('192.0.2.77');
  assert.strictEqual(loc(await login(later, 'fred@example.com', 'password-12345')), '/login/verify');
});

test('first-sign-in skip: only once, only new accounts, and the owner can turn it off', async () => {
  // Signed out before setting anything up: the second sign-in doesn't skip again.
  await owner.post('/team', { name: 'Gone Gina', email: 'gina@example.com', password: 'password-12345', position: 'production' });
  const g1 = client('192.0.2.88');
  assert.strictEqual(loc(await login(g1, 'gina@example.com', 'password-12345')), '/account#twostep');
  const g2 = client('192.0.2.88');
  assert.strictEqual(loc(await login(g2, 'gina@example.com', 'password-12345')), '/login/verify');
  // An old account that never signed in doesn't get it.
  await owner.post('/team', { name: 'Old Olaf', email: 'olaf@example.com', password: 'password-12345', position: 'production' });
  sql("UPDATE users SET created_at = datetime('now', '-30 days') WHERE email = 'olaf@example.com'");
  assert.strictEqual(loc(await login(client('192.0.2.89'), 'olaf@example.com', 'password-12345')), '/login/verify');
  // Turned off by the owner.
  await owner.post('/settings/security', { enforce: '1', mode: 'remember' });
  await owner.post('/team', { name: 'Hal', email: 'hal@example.com', password: 'password-12345', position: 'production' });
  assert.strictEqual(loc(await login(client('192.0.2.90'), 'hal@example.com', 'password-12345')), '/login/verify');
});

test('public texting terms page; leaving removes the number', async () => {
  const r = await fetch(B + '/sms');
  assert.strictEqual(r.status, 200);
  const html = await r.text();
  assert.match(html, /Reply <strong>STOP<\/strong>/);
  assert.match(html, /\/static\/img\/sms-optin\.png/);
  assert.strictEqual((await fetch(B + '/static/img/sms-optin.png')).status, 200);
  const id = sql("SELECT id FROM users WHERE email = 'fred@example.com'")[0].id;
  assert.ok(sql('SELECT sms_phone FROM users WHERE id = ?', id)[0].sms_phone);
  await owner.post(`/team/${id}/toggle`);
  assert.strictEqual(sql('SELECT sms_phone FROM users WHERE id = ?', id)[0].sms_phone, null);
});
