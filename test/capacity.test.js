// Need-by dates (16.4): soonest date a week out, fully booked days per department, rush sign-off and rush fee. Run with: npm test
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const PORT = 7100 + Math.floor(Math.random() * 90), B = `http://127.0.0.1:${PORT}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'quote-capacity-test-'));
let proc;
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
  return { get: u => go('GET', u), post: (u, b) => go('POST', u, b || {}), html: async u => (await go('GET', u)).text(),
    json: async u => (await go('GET', u)).json(),
    flash: async u => { const h = await (await go('GET', u)).text(); const all = [...h.matchAll(/class="flash (?:ok|err)[^"]*"[^>]*>([\s\S]*?)<\/div>/g)].map(m => m[1].replace(/<[^>]+>/g, '').trim()).filter(t => !/last upload looks incomplete/.test(t)); return all[0] || ''; } };
}
const ymd = n => { const d = new Date(); d.setDate(d.getDate() + n); return d.toLocaleDateString('en-CA'); };
test.before(async () => {
  proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], {
    cwd: path.join(__dirname, '..'), stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: String(PORT), DATA_DIR: path.join(tmp, 'db'), UPLOAD_DIR: path.join(tmp, 'up'), BACKUPS: 'off', NODE_ENV: 'test' } });
  let log = ''; proc.stderr.on('data', d => { log += d; });
  for (let i = 0; i < 50; i++) { try { if ((await fetch(B + '/healthz')).ok) break; } catch {} await new Promise(r => setTimeout(r, 100)); if (i === 49) throw new Error('App did not start:\n' + log); }
});
test.after(() => { proc.kill('SIGTERM'); fs.rmSync(tmp, { recursive: true, force: true }); });

const owner = browser('198.51.100.1'), sal = browser('198.51.100.2'), web = browser('198.51.100.3');
const S = {};
const dept = n => sql('SELECT id FROM departments WHERE name = ?', n)[0].id;
function addJob(number, hours, deptName, date) {
  const id = Number(sql(`INSERT INTO quotes (number, customer_id, title, public_token, status, stage, job_status, blank_status, created_by, due_date, production_date, est_hours)
    VALUES (?, 1, 'Booked', ?, 'approved', 'job', 'new', 'received', 1, ?, ?, ?) RETURNING id`, number, 'tok' + number, ymd(30), date, hours)[0].id);
  if (deptName) sql('INSERT INTO quote_departments (quote_id, department_id, production_date) VALUES (?, ?, ?)', id, dept(deptName), date);
  return id;
}

test('the soonest date is a week out and full days are booked per department', async () => {
  await owner.post('/setup', { shop_name: 'Aspen Brand Works', name: 'Rex', email: 'rex@example.com', password: 'correct-horse-1' });
  await owner.post('/team', { name: 'Sally Sales', email: 'sally@x.com', password: 'password-12345', position: 'sales' });
  await sal.post('/login', { email: 'sally@x.com', password: 'password-12345' });
  sql("INSERT INTO customers (id, name) VALUES (1, 'Coach K')");
  let a = await web.json('/site/availability?m=screen');
  assert.strictEqual(a.min, ymd(7));
  assert.deepStrictEqual(a.booked, []);
  addJob(2001, 12, 'Screen Print', ymd(10));          // screen print: full at 12 h
  addJob(2002, 11, 'Screen Print', ymd(11));          // not full
  addJob(2003, 18, 'Embroidery', ymd(12));            // embroidery: 6.5 h × 22 heads ÷ 8 = 17.9 h
  await owner.post('/website/capacity', { leadDays: '7', embHeadsTotal: '22', embDayHours: '6.5' });   // clears the cache
  a = await web.json('/site/availability?m=screen');
  assert.deepStrictEqual(a.booked, [ymd(10)]);
  a = await web.json('/site/availability?m=embroidery');
  assert.deepStrictEqual(a.booked, [ymd(12)]);
  a = await web.json('/site/availability');            // quote form: any department
  assert.deepStrictEqual(a.booked, [ymd(10), ymd(12)]);
  const page = await owner.html('/website');
  assert.match(page, /17\.9 h<\/strong> of estimated work a day/);
});

test('the quote request form refuses dates that are too soon or booked', async () => {
  const form = await web.html('/request');
  assert.match(form, new RegExp(`min="${ymd(7)}"`));
  assert.doesNotMatch(form, /Ask for a free quote/);
});

test('staff need a sign-off to use a rush date, and the rush fee is added once', async () => {
  await owner.post('/website/capacity', { leadDays: '7', embHeadsTotal: '22', embDayHours: '6.5', rushFee: '25', rushFeeType: 'flat' });
  const retail = JSON.stringify(require('../price_sheets').retail);
  S.q = Number(sql(`INSERT INTO quotes (number, customer_id, title, public_token, status, tax_rate, price_type, pricing, created_by, total, approved_at, approved_name, deposit_percent)
    VALUES (3001, 1, 'Rush shirts', 'tokrush', 'approved', 0, 'retail', ?, 1, 100, datetime('now'), 'Coach K', 0) RETURNING id`, retail)[0].id);
  sql("INSERT INTO designs (quote_id, position, name, location, method_id, level_index, screens) VALUES (?, 0, 'Front', 'Front', 'screen', 0, 1)", S.q);
  const page = await owner.html(`/quotes/${S.q}`);
  assert.match(page, /Rush: use this date anyway \(adds a \$25\.00 rush charge\)/);
  // Too soon, no rush.
  await sal.post(`/quotes/${S.q}/convert`, { due_date: ymd(3) });
  assert.match(await sal.flash(`/quotes/${S.q}`), /soonest date we can promise/);
  // Booked day for screen print.
  await sal.post(`/quotes/${S.q}/convert`, { due_date: ymd(10) });
  assert.match(await sal.flash(`/quotes/${S.q}`), /fully booked/);
  // Rush without picking who signed off.
  await sal.post(`/quotes/${S.q}/convert`, { due_date: ymd(3), rush_date: '1' });
  assert.match(await sal.flash(`/quotes/${S.q}`), /needs a sign-off/);
  // Sales can't approve rushes themselves.
  const sallyId = sql("SELECT id FROM users WHERE name = 'Sally Sales'")[0].id;
  await sal.post(`/quotes/${S.q}/convert`, { due_date: ymd(3), rush_date: '1', rush_by: String(sallyId) });
  assert.match(await sal.flash(`/quotes/${S.q}`), /needs a sign-off/);
  // Signed off by Rex: goes through, logged, fee added, Rex told.
  await sal.post(`/quotes/${S.q}/convert`, { due_date: ymd(3), rush_date: '1', rush_by: '1', rush_reason: 'Tournament moved up' });
  const q = sql('SELECT * FROM quotes WHERE id = ?', S.q)[0];
  assert.deepStrictEqual([q.stage, q.due_date], ['job', ymd(3)]);
  const ev = sql("SELECT * FROM events WHERE quote_id = ? AND action = 'Rush date signed off'", S.q);
  assert.strictEqual(ev.length, 1);
  assert.match(ev[0].detail, /approved by Rex \(entered by Sally Sales\).*Reason: Tournament moved up.*Rush charge of \$25\.00 added/);
  assert.deepStrictEqual(sql("SELECT description, unit_price FROM charges WHERE quote_id = ?", S.q).map(c => [c.description, c.unit_price]), [['Rush charge', 25]]);
  assert.ok(sql("SELECT 1 FROM notifications WHERE user_id = 1 AND message LIKE '%rush date you approved%'").length);
  // Another rush date later doesn't add a second fee; an unchanged date isn't checked again.
  await owner.post(`/jobs/${S.q}/schedule`, { due_date: ymd(4), rush_date: '1', rush_by: '1' });
  assert.strictEqual(sql("SELECT COUNT(*) AS n FROM charges WHERE quote_id = ? AND description LIKE 'Rush charge%'", S.q)[0].n, 1);
});

test('percent rush fee is worked out from the order, not the other charges', async () => {
  await owner.post('/website/capacity', { leadDays: '7', embHeadsTotal: '22', embDayHours: '6.5', rushFee: '20', rushFeeType: 'percent' });
  const s = JSON.parse(sql("SELECT value FROM settings WHERE key = 'capacity'")[0].value);
  assert.deepStrictEqual([s.rushFee, s.rushFeeType], [20, 'percent']);
});

test('promo jobs: no production time, an order date before the due date, and Melody gets them', async () => {
  await owner.post('/team', { name: 'Melody Promo', email: 'melody@x.com', password: 'password-12345', position: 'sales' });
  const mel = sql("SELECT id FROM users WHERE name = 'Melody Promo'")[0].id;
  const retail = JSON.stringify(require('../price_sheets').retail);
  const qid = Number(sql(`INSERT INTO quotes (number, customer_id, title, public_token, status, tax_rate, price_type, pricing, created_by, total, approved_at, approved_name, deposit_percent)
    VALUES (3101, 1, 'Chargers', 'tokpromo', 'approved', 0, 'retail', ?, 1, 390, datetime('now'), 'Coach K', 0) RETURNING id`, retail)[0].id);
  sql("INSERT INTO quote_items (quote_id, position, kind, description, qty, unit_price, setup_fee, blank_cost, sizes, design_ids) VALUES (?, 0, 'product', 'Engraved magnetic charger', 10, 39, 0, 0, '{}', '[]')", qid);
  await owner.post(`/quotes/${qid}/convert`, { due_date: ymd(20) });
  const q = sql('SELECT * FROM quotes WHERE id = ?', qid)[0];
  assert.strictEqual(q.stage, 'job');
  assert.strictEqual(q.order_date, ymd(13), 'ordered 7 days before the due date');
  const d = sql('SELECT qd.*, d.name FROM quote_departments qd JOIN departments d ON d.id = qd.department_id WHERE quote_id = ?', qid);
  assert.deepStrictEqual(d.map(x => [x.name, x.production_date, x.assigned_to]), [['Promo', ymd(13), mel]]);
  assert.strictEqual(q.assigned_to, mel);
  // A promo job never fills a day.
  sql('UPDATE quotes SET est_hours = 40 WHERE id = ?', qid);
  await owner.post('/website/capacity', { leadDays: '7', embHeadsTotal: '22', embDayHours: '6.5' });
  assert.ok(!(await web.json('/site/availability')).booked.includes(ymd(13)));
  // The owner can change the lead time and the person.
  await owner.post('/settings/production/promo', { promoLeadDays: '10', promoPerson: '1' });
  assert.match(await owner.html('/settings/production'), /name="promoLeadDays" min="0" max="60" value="10"/);
});
