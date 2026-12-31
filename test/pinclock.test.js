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

test('easy PINs are refused, ordinary ones are fine', () => {
  const { pinProblem } = require('../lib/timeclock');
  for (const p of ['123456', '654321', '111111', '000000', '121212', '123123', '112233', '135791', '890123', '113311', '112358', '071590', '199804', '12345', '1234567', 'abcdef'])
    assert.ok(pinProblem(p), `${p} should be refused`);
  for (const p of ['482915', '739204', '305718', '914263', '560382']) assert.strictEqual(pinProblem(p), null, `${p} should be fine`);
});

test('PIN clock: works at the shop, not away; wrong PINs lock it for a while', async () => {
  const owner = client(SHOP);
  await owner.post('/setup', { shop_name: 'Aspen Brand Works', name: 'Olivia Owner', email: 'owner@example.com', password: 'correct-horse-1' });
  // Before the shop's internet is set, the page says so.
  assert.match(await (await owner.get('/timeclock')).text(), /shop's internet address isn't set yet/);
  await owner.post('/settings/security/networks', { current: '1', label: 'Shop Wi-Fi' });
  await owner.post('/team', { name: 'Melody Promo', email: 'melody@example.com', password: 'password-12345', position: 'production' });
  const mel = sql("SELECT id FROM users WHERE email = 'melody@example.com'")[0].id;

  // Melody picks her own PIN under My account (needs her password; easy PINs refused).
  const melShop = client(SHOP);
  await melShop.post('/login', { email: 'melody@example.com', password: 'password-12345' });
  const pick = async (pin, pin2 = pin, password = 'password-12345') => { await melShop.post('/account/clock-pin', { pin, pin2, password }); return (await flashText(melShop)); };
  assert.match(await pick('482915', '482915', 'wrong-password'), /password didn(?:'|&#39;)t match/);
  assert.match(await pick('482915', '482916'), /two PINs didn(?:'|&#39;)t match/);
  assert.match(await pick('1234'), /exactly 6 digits/);
  const pin = '482915';
  assert.match(await pick(pin), /time clock PIN is saved/);
  const stored = sql('SELECT clock_pin FROM users WHERE id = ?', mel)[0].clock_pin;
  assert.ok(stored && stored.length === 64 && !stored.includes(pin), 'only a hash is stored');

  // At the shop: one Clock in/out button; the PIN clocks Melody in, then out, whoever is signed in.
  assert.match(await (await owner.get('/timeclock')).text(), /Type your 6-digit PIN to clock in or out/);
  assert.match(await (await owner.get('/dashboard')).text(), /href="\/timeclock" class="clockbtn"[^>]*>🕒 Clock in\/out/);
  let j = await (await owner.post('/timeclock', { pin })).json();
  assert.strictEqual(j.dir, 'in'); assert.match(j.msg, /^Melody, you're clocked IN at/);
  let rows = sql('SELECT * FROM time_entries WHERE user_id = ?', mel);
  assert.strictEqual(rows.length, 1); assert.strictEqual(rows[0].in_loc, 'pin');
  assert.strictEqual(sql("SELECT COUNT(*) AS n FROM time_entries WHERE user_id = (SELECT id FROM users WHERE email = 'owner@example.com')")[0].n, 0, 'the signed-in owner is not clocked in');
  j = await (await owner.post('/timeclock', { pin })).json();
  assert.strictEqual(j.dir, 'out'); assert.match(j.msg, /clocked OUT at .* That shift: 0\.00 hours/);
  assert.ok(sql('SELECT clock_out FROM time_entries WHERE user_id = ?', mel)[0].clock_out);
  const timePage = await (await owner.get('/time')).text();
  assert.match(timePage, /Shop PIN/);
  assert.match(timePage, /href="\/timeclock">🕒 Clock in\/out/);
  assert.doesNotMatch(timePage, /action="\/clock\/in"/, 'no PIN-free Clock in button at the shop');
  // At the shop the old buttons don't work without a PIN.
  let rr = await owner.post('/clock/in', {});
  assert.strictEqual(rr.headers.get('location'), '/timeclock');
  assert.strictEqual(sql("SELECT COUNT(*) AS n FROM time_entries WHERE user_id = (SELECT id FROM users WHERE email = 'owner@example.com')")[0].n, 0);

  // A manager can type a PIN for someone; the same rules apply, and a PIN in use can't be reused.
  await owner.post('/team', { name: 'Pat Press', email: 'pat@example.com', password: 'password-12345', position: 'production' });
  const pat = sql("SELECT id FROM users WHERE email = 'pat@example.com'")[0].id;
  await owner.post(`/team/${pat}/clock-pin`, { pin });
  assert.match(await (await owner.get('/team')).text(), /That PIN can(?:'|&#39;)t be used/);
  await owner.post(`/team/${pat}/clock-pin`, { pin: '739204' });
  assert.match(await (await owner.get('/team')).text(), /Pat Press(?:'|&#39;)s time clock PIN is saved/);
  assert.strictEqual((await (await owner.post('/timeclock', { pin: '739204' })).json()).name, 'Pat');

  // Away from the shop: PIN refused, even signed in.
  const away = client(HOME);
  await away.post('/login', { email: 'melody@example.com', password: 'password-12345' });
  let r = await away.post('/timeclock', { pin });
  assert.strictEqual(r.status, 403);
  assert.match((await r.json()).error, /only works on a computer at the shop/);
  assert.strictEqual(sql('SELECT COUNT(*) AS n FROM time_entries WHERE user_id = ?', mel)[0].n, 1);
  assert.match(await (await away.get('/timeclock')).text(), /isn't on the shop's internet/);
  assert.match(await (await away.get('/time')).text(), /action="\/clock\/in"/, 'away: the normal button');
  await away.post('/clock/in', {});
  assert.strictEqual(sql('SELECT COUNT(*) AS n FROM time_entries WHERE user_id = ? AND clock_out IS NULL', mel)[0].n, 1, 'away: clocks in with username and password');
  await away.post('/clock/out', {});
  r = await client(SHOP).post('/timeclock', { pin });
  assert.notStrictEqual(r.status, 200, 'not signed in: no PIN clock');

  // Wrong PINs: locked after 5 tries, and the right PIN waits too.
  for (let i = 0; i < 4; i++) await owner.post('/timeclock', { pin: '555000' });
  r = await owner.post('/timeclock', { pin: '555000' });
  assert.match((await r.json()).error, /Too many wrong PINs/);
  r = await owner.post('/timeclock', { pin });
  assert.strictEqual(r.status, 429);
  assert.strictEqual(sql("SELECT COUNT(*) AS n FROM events WHERE action = 'Time clock locked after wrong PINs'")[0].n, 1);

  // Owner can turn the PIN clock off.
  await owner.post('/settings/timeclock', { ask: 'phones', radiusFt: '800' });
  assert.match(await (await owner.get('/timeclock')).text(), /PIN clock is turned off/);
  assert.doesNotMatch(await (await owner.get('/dashboard')).text(), /href="\/timeclock" class="clockbtn/);
});
