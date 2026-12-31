// Shop PIN time clock (16.12): at the shop, a signed-in computer clocks anyone in or out by PIN;
// away from the shop the PIN does nothing. Run with: npm test
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const PORT = 8300 + Math.floor(Math.random() * 80), B = `http://127.0.0.1:${PORT}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'quote-pin-test-'));
const SHOP = '203.0.113.5', HOME = '198.51.100.7';
let proc;
const sql = (q, ...a) => { const d = new DatabaseSync(path.join(tmp, 'db', 'app.db')); try { return d.prepare(q).all(...a); } finally { d.close(); } };
function client(ip) {
  const jar = new Map(), c = { ip };
  async function go(method, url, body) {
    const headers = { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '), 'x-forwarded-for': c.ip };
    let payload;
    if (body) { headers['content-type'] = 'application/x-www-form-urlencoded'; payload = new URLSearchParams(body).toString(); }
    const r = await fetch(B + url, { method, headers, body: payload, redirect: 'manual' });
    for (const ck of r.headers.getSetCookie()) { const [kv] = ck.split(';'); const i = kv.indexOf('='); jar.set(kv.slice(0, i), kv.slice(i + 1)); }
    return r;
  }
  c.get = u => go('GET', u); c.post = (u, b) => go('POST', u, b || {});
  return c;
}
const flashText = async c => (await (await c.get('/account')).text());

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

test('PIN clock: works at the shop, not away; wrong PINs lock it for a while', async () => {
  const owner = client(SHOP);
  await owner.post('/setup', { shop_name: 'Aspen Brand Works', name: 'Olivia Owner', email: 'owner@example.com', password: 'correct-horse-1' });
  // Before the shop's internet is set, the page says so.
  assert.match(await (await owner.get('/timeclock')).text(), /shop's internet address isn't set yet/);
  await owner.post('/settings/security/networks', { current: '1', label: 'Shop Wi-Fi' });
  await owner.post('/team', { name: 'Melody Promo', email: 'melody@example.com', password: 'password-12345', position: 'production' });
  const mel = sql("SELECT id FROM users WHERE email = 'melody@example.com'")[0].id;

  // A manager makes Melody's PIN; it's shown once and only a hash is stored.
  await owner.post(`/team/${mel}/clock-pin`, {});
  const teamHtml = await (await owner.get('/team')).text();
  const pin = (teamHtml.match(/Melody Promo(?:'|&#39;)s time clock PIN is (\d{4})/) || [])[1];
  assert.ok(pin, 'PIN shown once');
  assert.doesNotMatch(await (await owner.get('/team')).text(), /time clock PIN is \d{4}/, 'not shown again');
  const stored = sql('SELECT clock_pin FROM users WHERE id = ?', mel)[0].clock_pin;
  assert.ok(stored && stored.length === 64 && !stored.includes(pin));

  // At the shop: header shows the Time clock button; Melody clocks in with the owner's computer.
  const page = await (await owner.get('/timeclock')).text();
  assert.match(page, /Type your 4-digit PIN/);
  assert.match(await (await owner.get('/dashboard')).text(), /href="\/timeclock" class="clockbtn/);
  let j = await (await owner.post('/timeclock', { action: 'in', pin })).json();
  assert.strictEqual(j.ok, true); assert.match(j.msg, /^Melody, you're clocked in at/);
  j = await (await owner.post('/timeclock', { action: 'in', pin })).json();
  assert.strictEqual(j.ok, false); assert.match(j.msg, /already clocked in/);
  let rows = sql('SELECT * FROM time_entries WHERE user_id = ?', mel);
  assert.strictEqual(rows.length, 1); assert.strictEqual(rows[0].in_loc, 'pin');
  assert.strictEqual(sql("SELECT COUNT(*) AS n FROM time_entries WHERE user_id = (SELECT id FROM users WHERE email = 'owner@example.com')")[0].n, 0, 'the signed-in owner is not clocked in');
  j = await (await owner.post('/timeclock', { action: 'out', pin })).json();
  assert.strictEqual(j.ok, true); assert.match(j.msg, /clocked out at .* That shift: 0\.00 hours/);
  assert.ok(sql('SELECT clock_out FROM time_entries WHERE user_id = ?', mel)[0].clock_out);
  assert.match(await (await owner.get('/time')).text(), /Shop PIN/);

  // Away from the shop: PIN refused, even signed in. The header keeps the normal Clock in button.
  const away = client(HOME);
  await away.post('/login', { email: 'melody@example.com', password: 'password-12345' });
  let r = await away.post('/timeclock', { action: 'in', pin });
  assert.strictEqual(r.status, 403);
  assert.match((await r.json()).error, /only works on a computer at the shop/);
  assert.strictEqual(sql('SELECT COUNT(*) AS n FROM time_entries WHERE user_id = ?', mel)[0].n, 1);
  const awayPage = await (await away.get('/timeclock')).text();
  assert.match(awayPage, /isn't on the shop's internet/);
  // Not signed in at all: no PIN clock.
  r = await client(SHOP).post('/timeclock', { action: 'in', pin });
  assert.notStrictEqual(r.status, 200);

  // Melody gets a new PIN herself (signed in as herself): the old one stops working.
  const melShop = client(SHOP);
  await melShop.post('/login', { email: 'melody@example.com', password: 'password-12345' });
  await melShop.post('/account/clock-pin', {});
  const pin2 = ((await flashText(melShop)).match(/Your time clock PIN is (\d{4})/) || [])[1];
  assert.ok(pin2);
  if (pin2 !== pin) assert.match((await (await owner.post('/timeclock', { action: 'in', pin })).json()).error, /didn't match/);

  // Wrong PINs: locked after 5 tries, and the right PIN waits too.
  const bad = pin2 === '5555' ? '7777' : '5555';  // repeated digits are never handed out
  for (let i = 0; i < 4; i++) await owner.post('/timeclock', { action: 'in', pin: bad });
  r = await owner.post('/timeclock', { action: 'in', pin: bad });
  assert.match((await r.json()).error, /Too many wrong PINs/);
  r = await owner.post('/timeclock', { action: 'in', pin: pin2 });
  assert.strictEqual(r.status, 429);
  assert.strictEqual(sql("SELECT COUNT(*) AS n FROM events WHERE action = 'Time clock locked after wrong PINs'")[0].n, 1);

  // Owner can turn the PIN clock off.
  await owner.post('/settings/timeclock', { ask: 'phones', radiusFt: '800' });
  assert.match(await (await owner.get('/timeclock')).text(), /PIN clock is turned off/);
  assert.doesNotMatch(await (await owner.get('/dashboard')).text(), /href="\/timeclock" class="clockbtn/);
});
