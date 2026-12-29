// Production: departments with their own status/date/person, holds, receiving by size, shop notes and photos,
// special instructions, ink lines, customer-provided garments, search, box labels, tab counts. Run with: npm test
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const PORT = 6900 + Math.floor(Math.random() * 90), B = `http://127.0.0.1:${PORT}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'quote-production-test-'));
let proc;
const sql = (q, ...a) => { const d = new DatabaseSync(path.join(tmp, 'db', 'app.db')); try { return d.prepare(q).all(...a); } finally { d.close(); } };
function browser(ip) {
  const jar = new Map();
  async function go(method, url, body, multipart) {
    const h = { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '), 'x-forwarded-for': ip, origin: B };
    let payload; if (body) { h['content-type'] = 'application/x-www-form-urlencoded'; payload = new URLSearchParams(body).toString(); }
    if (multipart) payload = multipart;
    const r = await fetch(B + url, { method, headers: h, body: payload, redirect: 'manual' });
    for (const c of r.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar.set(kv.slice(0, i), kv.slice(i + 1)); }
    return r;
  }
  return { get: u => go('GET', u), post: (u, b) => go('POST', u, b || {}), multipart: (u, fd) => go('POST', u, null, fd), html: async u => (await go('GET', u)).text(),
    flash: async u => { const h = await (await go('GET', u)).text(); const all = [...h.matchAll(/class="flash (?:ok|err)[^"]*"[^>]*>([\s\S]*?)<\/div>/g)].map(m => m[1].replace(/<[^>]+>/g, '').trim()).filter(t => !/last upload looks incomplete/.test(t)); return all[0] || ''; } };
}
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
test.before(async () => {
  proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], {
    cwd: path.join(__dirname, '..'), stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: String(PORT), DATA_DIR: path.join(tmp, 'db'), UPLOAD_DIR: path.join(tmp, 'up'), BACKUPS: 'off', NODE_ENV: 'test' } });
  let log = ''; proc.stderr.on('data', d => { log += d; });
  for (let i = 0; i < 50; i++) { try { if ((await fetch(B + '/healthz')).ok) break; } catch {} await new Promise(r => setTimeout(r, 100)); if (i === 49) throw new Error('App did not start:\n' + log); }
});
test.after(() => { proc.kill('SIGTERM'); fs.rmSync(tmp, { recursive: true, force: true }); });

const owner = browser('198.51.100.1'), pete = browser('198.51.100.2');
const S = {};
const depts = () => Object.fromEntries(sql('SELECT d.name, qd.* FROM quote_departments qd JOIN departments d ON d.id = qd.department_id WHERE qd.quote_id = ?', S.q).map(r => [r.name, r]));
const job = () => sql('SELECT * FROM quotes WHERE id = ?', S.q)[0];

test('a combo job gets a status, date and person per department; a due date is required', async () => {
  await owner.post('/setup', { shop_name: 'Aspen Brand Works', name: 'Rex', email: 'rex@example.com', password: 'correct-horse-1' });
  await owner.post('/team', { name: 'Pete Press', email: 'pete@x.com', password: 'password-12345', position: 'production' });
  await pete.post('/login', { email: 'pete@x.com', password: 'password-12345' });
  S.pete = sql("SELECT id FROM users WHERE name = 'Pete Press'")[0].id;
  const retail = JSON.stringify(require('../price_sheets').retail);
  const cid = Number(sql("INSERT INTO customers (name, company) VALUES ('Coach K', 'Lone Peak FC') RETURNING id")[0].id);
  S.q = Number(sql(`INSERT INTO quotes (number, customer_id, title, public_token, status, tax_rate, price_type, pricing, created_by, total, approved_at, approved_name, deposit_percent)
    VALUES (1032, ?, 'Team kit', 'tokjob', 'approved', 0, 'retail', ?, 1, 500, datetime('now'), 'Coach K', 0) RETURNING id`, cid, retail)[0].id);
  S.d1 = Number(sql("INSERT INTO designs (quote_id, position, name, location, method_id, level_index, screens) VALUES (?, 0, 'Black shirts front', 'Front', 'screen', 2, 3) RETURNING id", S.q)[0].id);
  S.d2 = Number(sql("INSERT INTO designs (quote_id, position, name, location, method_id, level_index) VALUES (?, 1, 'Crest', 'Left chest', 'embroidery', 0) RETURNING id", S.q)[0].id);
  S.i1 = Number(sql(`INSERT INTO quote_items (quote_id, position, description, style, color, supplier, blank_cost, sizes, design_ids) VALUES (?, 0, 'Next Level 6210', 'NL6210', 'Heather Tan', 'SanMar', 4, '{"M":10,"2XL":5}', ?) RETURNING id`, S.q, JSON.stringify([S.d1, S.d2]))[0].id);
  await owner.post(`/quotes/${S.q}/convert`, {});
  assert.match(await owner.flash(`/quotes/${S.q}`), /Enter the due date/);
  assert.strictEqual(job().stage, 'quote');
  await owner.post(`/quotes/${S.q}/convert`, { due_date: '2027-01-20' });
  const j = job();
  assert.deepStrictEqual([j.stage, j.due_date, j.blank_status, j.job_status], ['job', '2027-01-20', 'new', 'new']);
  assert.deepStrictEqual(Object.keys(depts()).sort(), ['Embroidery', 'Screen Print']);
  S.sp = depts()['Screen Print'].department_id; S.em = depts().Embroidery.department_id;
  // The job page and the work order both show the production panel.
  assert.match(await owner.html(`/quotes/${S.q}`), /<h3>Departments<\/h3>[\s\S]*Embroidery[\s\S]*Screen Print/);
  assert.match(await pete.html(`/quotes/${S.q}`), /Work order[\s\S]*Departments/, 'production sees the work order with the panel');
});

test('holds: no press date until art is approved and blanks are in, unless a manager overrides', async () => {
  let page = await owner.html(`/quotes/${S.q}`);
  assert.match(page, /On hold:<\/strong> No mockup yet · Blanks not received/);
  await owner.post(`/jobs/${S.q}/dept/${S.sp}`, { status: 'waiting', production_date: '2027-01-12', assigned_to: '' });
  assert.strictEqual(depts()['Screen Print'].production_date, null);
  assert.match(await owner.flash(`/quotes/${S.q}`), /on hold: no mockup yet, blanks not received/);
  // Production can't set dates at all (and can't override).
  await pete.post(`/jobs/${S.q}/dept/${S.sp}`, { status: 'waiting', production_date: '2027-01-12', override: '1' });
  assert.strictEqual(depts()['Screen Print'].production_date, null);
  // The owner schedules it anyway: recorded; the order-by date fills itself in (5 days before).
  await owner.post(`/jobs/${S.q}/dept/${S.sp}`, { status: 'waiting', production_date: '2027-01-12', assigned_to: String(S.pete), override: '1' });
  assert.strictEqual(depts()['Screen Print'].production_date, '2027-01-12');
  assert.strictEqual(depts()['Screen Print'].assigned_to, S.pete);
  assert.match(job().hold_override, /Rex scheduled it on hold \(No mockup yet, Blanks not received\)/);
  assert.deepStrictEqual([job().production_date, job().order_date], ['2027-01-12', '2027-01-07']);
  assert.ok(sql("SELECT 1 FROM notifications WHERE user_id = ? AND message LIKE '%Screen Print part of Job #1032%'", S.pete).length);
  // An approved mockup clears that hold.
  sql("INSERT INTO mockups (quote_id, file_name, original_name, mime, label, status) VALUES (?, 'm.pdf', 'proof.pdf', 'application/pdf', 'Front', 'approved')", S.q);
  page = await owner.html(`/quotes/${S.q}`);
  assert.match(page, /On hold:<\/strong> Blanks not received/);
  assert.match(page, /<canvas data-pdf="\/files\/mockups\/\d+">/, 'PDF mockups get a preview');
});

test('receiving by size: partial, short sizes flagged, then all in', async () => {
  await pete.post(`/jobs/${S.q}/receive`, { [`r_${S.i1}_M`]: '10', [`r_${S.i1}_2XL`]: '4' });
  assert.strictEqual(job().blank_status, 'partial_received');
  assert.strictEqual(job().job_status, 'partial_received');
  let page = await owner.html(`/quotes/${S.q}`);
  assert.match(page, /14 of 15 pieces/);
  assert.match(page, /Short: NL6210 · Heather Tan 2XL 4 of 5/);
  assert.match(page, /On hold:<\/strong> Blanks partly received/);
  await owner.post(`/jobs/${S.q}/receive`, { [`r_${S.i1}_M`]: '10', [`r_${S.i1}_2XL`]: '5' });
  assert.deepStrictEqual([job().blank_status, job().job_status], ['received', 'received']);
  assert.doesNotMatch(await owner.html(`/quotes/${S.q}`), /On hold:/);
  assert.ok(sql("SELECT 1 FROM notifications WHERE user_id = ? AND message LIKE 'Blanks are all in for Job #1032%'", S.pete).length);
});

test('each department moves on its own; the job is complete when all are done', async () => {
  await owner.post(`/jobs/${S.q}/dept/${S.em}`, { status: 'waiting', production_date: '2027-01-14' });
  assert.strictEqual(job().production_date, '2027-01-12', 'the job shows the first department date');
  await pete.post(`/jobs/${S.q}/dept/${S.sp}`, { status: 'screens_burned' });
  assert.strictEqual(job().job_status, 'screens_burned');
  await pete.post(`/jobs/${S.q}/dept/${S.sp}`, { status: 'issue', issue: '' });
  assert.strictEqual(depts()['Screen Print'].status, 'screens_burned', 'an issue needs a reason');
  await pete.post(`/jobs/${S.q}/dept/${S.sp}`, { status: 'issue', issue: 'Gold screen blew out' });
  assert.deepStrictEqual([depts()['Screen Print'].issue, job().job_status], ['Gold screen blew out', 'issue']);
  assert.ok(sql("SELECT 1 FROM notifications WHERE user_id = 1 AND message LIKE 'Production issue on Job #1032 (Screen Print): Gold screen blew out'").length);
  // Production can't move dates.
  await pete.post(`/jobs/${S.q}/dept/${S.sp}`, { status: 'done', production_date: '2027-02-01' });
  assert.deepStrictEqual([depts()['Screen Print'].status, depts()['Screen Print'].production_date], ['done', '2027-01-12']);
  assert.strictEqual(job().job_status, 'dept_done');
  await pete.post(`/jobs/${S.q}/dept/${S.em}`, { status: 'in_production' });
  assert.strictEqual(job().job_status, 'dept_done', 'one done, one running: waiting on another department');
  await pete.post(`/jobs/${S.q}/dept/${S.em}`, { status: 'done' });
  assert.strictEqual(job().job_status, 'complete');
  assert.ok(job().completed_at);
  assert.ok(sql("SELECT 1 FROM notifications WHERE user_id = 1 AND message LIKE 'Job #1032 is complete%'").length);
  // Back to in production from the jobs list (applies to every department).
  await owner.post(`/jobs/${S.q}/status`, { job_status: 'in_production' });
  assert.deepStrictEqual(Object.values(depts()).map(d => d.status), ['in_production', 'in_production']);
  assert.strictEqual(job().job_status, 'in_production');
});

test('calendar: each department on its own day; holds and special instructions marked', async () => {
  await owner.post(`/jobs/${S.q}/special`, { special: 'Wants press checks' });
  const cal = await owner.html('/calendar?view=month&date=2027-01-12&cal=all');
  assert.match(cal, /#1032 Lone Peak FC · Screen Print/);
  assert.match(cal, /#1032 Lone Peak FC · Embroidery/);
  assert.match(cal, /title="Wants press checks">⚑/);
  const em = await owner.html(`/calendar?view=week&date=2027-01-14&cal=${S.em}`);
  assert.match(em, /#1032 Lone Peak FC/);
  assert.match(em, /⚑ Wants press checks/);
  // At the top of the job page and the work order.
  assert.match(await owner.html(`/quotes/${S.q}`), /topspecial">⚑ <strong>Special instructions:<\/strong> Wants press checks/);
  assert.match(await pete.html(`/quotes/${S.q}`), /topspecial">⚑ <strong>Special instructions:<\/strong> Wants press checks/);
  // Jobs list: tag, and tab counts follow the department filter.
  const other = Number(sql("INSERT INTO quotes (number, customer_id, title, public_token, status, stage, job_status, blank_status, created_by, due_date) VALUES (1040, 1, 'Hats', 'tokhat', 'approved', 'job', 'new', 'new', 1, '2027-02-01') RETURNING id")[0].id);
  sql('INSERT INTO quote_departments (quote_id, department_id) VALUES (?, ?)', other, S.em);
  const all = await owner.html('/jobs?dept=0');
  assert.match(all, /All open <span class="count">2<\/span>/);
  const sp = await owner.html(`/jobs?dept=${S.sp}`);
  assert.match(sp, /All open <span class="count">1<\/span>/);
  assert.match(sp, new RegExp(`href="/jobs\\?status=in_production&dept=${S.sp}"`), 'tabs keep the department');
  assert.match(all, /specialtag[^>]*>⚑ Wants press checks/);
});

test('shop notes and photos from the work order', async () => {
  const fd = new FormData(); fd.append('text', 'Pallet 2 off-registration'); fd.append('photo', new Blob([PNG], { type: 'image/png' }), 'press.png');
  fd.append('back', `/quotes/${S.q}?view=workorder#production`);
  const r = await pete.multipart(`/jobs/${S.q}/notes`, fd);
  assert.strictEqual(r.headers.get('location'), `/quotes/${S.q}?view=workorder#production`);
  const n = sql('SELECT * FROM job_notes WHERE quote_id = ?', S.q)[0];
  assert.ok(n.photo_file && n.text === 'Pallet 2 off-registration' && n.user_id === S.pete);
  const wo = await pete.html(`/quotes/${S.q}`);
  assert.match(wo, new RegExp(`<img src="/files/jobnotes/${n.id}"`));
  assert.match(wo, /Pallet 2 off-registration[\s\S]*Pete Press/);
  assert.strictEqual((await pete.get(`/files/jobnotes/${n.id}`)).status, 200);
  assert.strictEqual((await fetch(`${B}/files/jobnotes/${n.id}`, { redirect: 'manual' })).status, 302);
  const bad = new FormData(); bad.append('photo', new Blob(['MZ'], { type: 'application/octet-stream' }), 'x.exe');
  await pete.multipart(`/jobs/${S.q}/notes`, bad);
  assert.strictEqual(sql('SELECT COUNT(*) n FROM job_notes WHERE quote_id = ?', S.q)[0].n, 1);
});

test('ink lines with PMS and underlay, print size, name check, search, box label sizes', async () => {
  await owner.post(`/quotes/${S.q}/designs/${S.d1}/inks`, { print_w: '11', print_h: '9.5', ink_color_0: 'Athletic gold', ink_pms_0: '123 C', ink_under_0: '1',
    ink_color_1: 'Black', ink_pms_1: 'Black C', ink_color_2: '', ink_pms_2: '650C' });
  const d = sql('SELECT * FROM designs WHERE id = ?', S.d1)[0];
  assert.deepStrictEqual(JSON.parse(d.inks), [{ color: 'Athletic gold', pms: '123 C', underlay: true }, { color: 'Black', pms: 'Black C', underlay: false }, { color: '', pms: '650C', underlay: false }]);
  assert.deepStrictEqual([d.print_w, d.print_h], [11, 9.5]);
  const wo = await pete.html(`/quotes/${S.q}`);
  assert.match(wo, /Print size:<\/strong> 11″ wide × 9\.5″ tall/);
  assert.match(wo, /<td>Athletic gold<\/td><td>123 C<\/td><td>Yes<\/td>/);
  assert.match(wo, /Design “Black shirts front” says <strong>black<\/strong>, but the garments are <strong>heather tan<\/strong>/);
  for (const term of ['6210', 'Next Level', 'Heather Tan', '650c', 'press checks', 'off-registration']) {
    const r = await owner.get(`/search?q=${encodeURIComponent(term)}&all=1`);
    assert.match(await r.text(), /#1032|1032<\/a>/, `search "${term}"`);
  }
  const label = await owner.html(`/quotes/${S.q}/label`);
  assert.match(label, /class="lsizes">M 10 · 2XL 5</);
});

test('customer-provided garments: no garment charge, brand and fabric, waiver at approval', async () => {
  const cid = sql("SELECT id FROM customers LIMIT 1")[0].id;
  const r = await owner.post('/quotes', { customer_id: String(cid) });
  const q2 = Number(r.headers.get('location').split('/').pop());
  await owner.post(`/quotes/${q2}/items`, { style: 'Polo', color: 'Navy', blank_cost: '22', size_M: '6', customer_supplied: '1', supplied_brand: 'Nike Dri-FIT polo', supplied_fabric: '100% polyester' });
  const it = sql('SELECT * FROM quote_items WHERE quote_id = ?', q2)[0];
  assert.deepStrictEqual([it.blank_cost, it.customer_supplied, it.supplied_brand, it.supplied_fabric, it.supplier], [0, 1, 'Nike Dri-FIT polo', '100% polyester', 'Customer supplied']);
  sql("UPDATE quotes SET status = 'sent', public_token = 'tokown' WHERE id = ?", q2);
  const cust = browser('203.0.113.9');
  assert.match(await cust.html('/q/tokown'), /I'm providing Nike Dri-FIT polo, 100% polyester/);
  const no = await cust.post('/q/tokown/approve', { name: 'Coach K', agree: '1' });
  assert.match(no.headers.get('location'), /need_goods/);
  await cust.post('/q/tokown/approve', { name: 'Coach K', agree: '1', goods_ok: '1' });
  assert.strictEqual(sql('SELECT status FROM quotes WHERE id = ?', q2)[0].status, 'approved');
});
