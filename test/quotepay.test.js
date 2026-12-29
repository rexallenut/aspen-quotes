// Card deposits on quotes and card payments on invoices, through a stand-in Stripe. Run with: npm test
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const PORT = 5700 + Math.floor(Math.random() * 90), B = `http://127.0.0.1:${PORT}`;
const SPORT = 5800 + Math.floor(Math.random() * 90), SB = `http://127.0.0.1:${SPORT}`;
const HOOK = 'whsec_test_secret_456';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'quote-pay-test-'));
let proc, stripe;
const sql = (q, ...a) => { const d = new DatabaseSync(path.join(tmp, 'db', 'app.db')); try { return d.prepare(q).all(...a); } finally { d.close(); } };
function browser(ip = '203.0.113.5') {
  const jar = new Map();
  async function go(method, url, body, headers = {}) {
    const h = { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '), 'x-forwarded-for': ip, origin: B, ...headers };
    let payload; if (body) { h['content-type'] = 'application/x-www-form-urlencoded'; payload = new URLSearchParams(body).toString(); }
    const r = await fetch(B + url, { method, headers: h, body: payload, redirect: 'manual' });
    for (const c of r.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar.set(kv.slice(0, i), kv.slice(i + 1)); }
    return r;
  }
  return { get: (u, h) => go('GET', u, null, h), post: (u, b, h) => go('POST', u, b || {}, h) };
}
const sessions = () => fetch(SB + '/__sessions').then(r => r.json());
const sign = (body, t = Math.floor(Date.now() / 1000)) => `t=${t},v1=${crypto.createHmac('sha256', HOOK).update(`${t}.${body}`).digest('hex')}`;

test.before(async () => {
  stripe = spawn(process.execPath, [path.join(__dirname, 'helpers', 'mockStripe.js'), String(SPORT)], { stdio: 'ignore' });
  proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], {
    cwd: path.join(__dirname, '..'), stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: String(PORT), DATA_DIR: path.join(tmp, 'db'), UPLOAD_DIR: path.join(tmp, 'up'), BACKUPS: 'off', NODE_ENV: 'test',
      STRIPE_SECRET_KEY: 'sk_test_mock123', STRIPE_WEBHOOK_SECRET: HOOK, STRIPE_BASE: SB } });
  let log = ''; proc.stderr.on('data', d => { log += d; });
  for (let i = 0; i < 50; i++) { try { if ((await fetch(B + '/healthz')).ok) break; } catch {} await new Promise(r => setTimeout(r, 100)); if (i === 49) throw new Error('App did not start:\n' + log); }
  for (let i = 0; i < 30; i++) { try { await fetch(SB + '/__sessions'); return; } catch {} await new Promise(r => setTimeout(r, 100)); }
});
test.after(() => { proc.kill('SIGTERM'); stripe.kill('SIGTERM'); fs.rmSync(tmp, { recursive: true, force: true }); });

const owner = browser('198.51.100.1'), cust = browser();
const S = {};
const page = async () => (await cust.get('/q/tokpay')).text();
const amountOf = html => { const m = html.match(/name="amount" value="([\d.]+)"/); return m ? Number(m[1]) : null; };

test('no pay button before approval; 50% deposit after', async () => {
  await owner.post('/setup', { shop_name: 'Aspen Brand Works', name: 'Olivia Owner', email: 'owner@example.com', password: 'correct-horse-1' });
  const retail = JSON.stringify(require('../price_sheets').retail);
  const cid = Number(sql("INSERT INTO customers (name, email) VALUES ('Pat Buyer', 'pat@example.com') RETURNING id")[0].id);
  S.qid = Number(sql(`INSERT INTO quotes (number, customer_id, title, public_token, status, tax_rate, price_type, pricing, created_by, total) VALUES (3100, ?, 'Polos', 'tokpay', 'sent', 0, 'retail', ?, 1, 200) RETURNING id`, cid, retail)[0].id);
  sql(`INSERT INTO quote_items (quote_id, position, description, style, color, blank_cost, sizes, design_ids) VALUES (?, 0, 'Polo', 'K500', 'Navy', 10, '{"M":10}', '[]')`, S.qid);
  let html = await page();
  assert.doesNotMatch(html, /id="pay"/);
  assert.match(html, /Deposit due today: \$100\.00/);
  assert.strictEqual((await cust.post('/q/tokpay/pay', { kind: 'deposit', amount: '1.00' })).headers.get('location'), '/q/tokpay?done=pay_changed#pay');
  await cust.post('/q/tokpay/approve', { name: 'Pat Buyer', agree: '1' });
  html = await page();
  assert.match(html, /id="pay"/);
  assert.match(html, /Test mode/);
  S.dep = amountOf(html);
  assert.strictEqual(S.dep, 100);
  // Staff preview can't pay.
  const sp = await owner.get('/q/tokpay');
  assert.match(await sp.text(), /Staff preview: customers see this button/);
});

test('tampered amount is refused; real deposit goes to Stripe for the right cents', async () => {
  const bad = await cust.post('/q/tokpay/pay', { kind: 'deposit', amount: '0.50' });
  assert.match(bad.headers.get('location'), /pay_changed/);
  const r = await cust.post('/q/tokpay/pay', { kind: 'deposit', amount: S.dep.toFixed(2) });
  assert.strictEqual(r.status, 303);
  assert.match(r.headers.get('location'), /^https:\/\/checkout\.stripe\.test\/pay\/cs_test_/);
  const s = (await sessions()).at(-1);
  assert.strictEqual(s.amount_total, Math.round(S.dep * 100));
  assert.match(s.success_url, /\/q\/tokpay\/paid\?op=\d+&session_id=\{CHECKOUT_SESSION_ID\}/);
  S.sess = s; S.op = Number(s.success_url.match(/op=(\d+)/)[1]);
});

test('returning without paying records nothing; a forged session id is ignored', async () => {
  let r = await cust.get(`/q/tokpay/paid?op=${S.op}&session_id=${S.sess.id}`);
  assert.match(r.headers.get('location'), /pay_pending/);
  r = await cust.get(`/q/tokpay/paid?op=${S.op}&session_id=cs_test_fake`);
  assert.strictEqual(r.headers.get('location'), '/q/tokpay');
  assert.strictEqual(sql('SELECT COUNT(*) n FROM payments WHERE quote_id = ?', S.qid)[0].n, 0);
});

test('paying records one payment (return page + webhook together)', async () => {
  await fetch(`${SB}/__pay/${S.sess.id}`, { method: 'POST' });
  const r = await cust.get(`/q/tokpay/paid?op=${S.op}&session_id=${S.sess.id}`);
  assert.match(r.headers.get('location'), /pay_ok/);
  const obj = { id: S.sess.id, payment_status: 'paid', amount_total: S.sess.amount_total, payment_intent: 'pi_x' };
  const body = JSON.stringify({ type: 'checkout.session.completed', data: { object: obj } });
  const h = await fetch(B + '/stripe/webhook', { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': sign(body) }, body });
  assert.strictEqual(h.status, 200);
  const pays = sql('SELECT * FROM payments WHERE quote_id = ?', S.qid);
  assert.strictEqual(pays.length, 1, 'recorded once');
  assert.strictEqual(pays[0].method, 'Card (Stripe TEST)');
  assert.strictEqual(pays[0].amount, S.dep);
  // Deposit is covered, so the button is gone.
  assert.doesNotMatch(await page(), /id="pay"/);
  assert.match(await (await owner.get(`/quotes/${S.qid}`)).text(), /Card \(Stripe TEST\)/);
});

test('forged or wrong-amount webhooks are refused', async () => {
  const r = await cust.post('/q/tokpay/pay', { kind: 'deposit', amount: '1' });
  assert.match(r.headers.get('location'), /pay_changed/);
  // A webhook with a bad signature.
  const body = JSON.stringify({ type: 'checkout.session.completed', data: { object: { id: S.sess.id, payment_status: 'paid', amount_total: 1 } } });
  const h = await fetch(B + '/stripe/webhook', { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': 't=1,v1=00' }, body });
  assert.strictEqual(h.status, 400);
});

test('staff deposit setting: % or $; a job needs the deposit first', async () => {
  await owner.post(`/quotes/${S.qid}/deposit`, { deposit: '100', deposit_type: 'percent' });
  assert.strictEqual(amountOf(await page()), 100, 'the other half');
  await owner.post(`/quotes/${S.qid}/deposit`, { deposit: '150', deposit_type: 'amount' });
  assert.strictEqual(amountOf(await page()), 50);
  // Not paid in full yet: can't convert; the owner can skip it (logged).
  let r = await owner.post(`/quotes/${S.qid}/convert`, { due_date: '2027-03-01' });
  assert.strictEqual(sql('SELECT stage FROM quotes WHERE id = ?', S.qid)[0].stage, 'quote');
  r = await owner.post(`/quotes/${S.qid}/convert`, { skip_deposit: '1', due_date: '2027-03-01' });
  assert.strictEqual(sql('SELECT stage, deposit_skipped_by FROM quotes WHERE id = ?', S.qid)[0].stage, 'job');
  assert.strictEqual(sql('SELECT deposit_skipped_by d FROM quotes WHERE id = ?', S.qid)[0].d, 'Olivia Owner');
  await owner.post(`/quotes/${S.qid}/deposit`, { deposit: 'abc' });
  assert.strictEqual(sql('SELECT deposit_amount d FROM quotes WHERE id = ?', S.qid)[0].d, 150, 'bad input changes nothing');
  await owner.post(`/quotes/${S.qid}/deposit`, { deposit: '0', deposit_type: 'percent' });
  assert.doesNotMatch(await page(), /id="pay"/);
});

test('in the shop: staff charge a card, it records with their name', async () => {
  const over = await owner.post(`/quotes/${S.qid}/charge`, { amount: '500' });
  assert.match(over.headers.get('location'), /#payments/);
  const r = await owner.post(`/quotes/${S.qid}/charge`, { amount: '25' });
  assert.strictEqual(r.status, 303);
  const s = (await sessions()).at(-1);
  assert.strictEqual(s.amount_total, 2500);
  const op = Number(s.success_url.match(/op=(\d+)/)[1]);
  assert.match(s.success_url, new RegExp(`/quotes/${S.qid}/card-paid`));
  // A customer can't use an in-shop session on the public page.
  assert.strictEqual((await cust.get(`/q/tokpay/paid?op=${op}&session_id=${s.id}`)).headers.get('location'), '/q/tokpay');
  await fetch(`${SB}/__pay/${s.id}`, { method: 'POST' });
  await owner.get(`/quotes/${S.qid}/card-paid?op=${op}&session_id=${s.id}`);
  const p = sql("SELECT * FROM payments WHERE quote_id = ? AND amount = 25", S.qid)[0];
  assert.ok(p && /in the shop/.test(p.note) && p.created_by === 1);
});

test('invoices: pay the balance; settings can turn it off; owner-only settings page', async () => {
  sql("UPDATE quotes SET stage = 'invoice', invoiced_at = datetime('now'), inv_total = 200 WHERE id = ?", S.qid);
  let html = await page();
  assert.match(html, /Pay this invoice/);
  const bal = amountOf(html);
  assert.strictEqual(bal, 75);
  const r = await cust.post('/q/tokpay/pay', { kind: 'balance', amount: bal.toFixed(2) });
  const s = (await sessions()).at(-1);
  const op = Number(s.success_url.match(/op=(\d+)/)[1]);
  await fetch(`${SB}/__pay/${s.id}`, { method: 'POST' });
  assert.match((await cust.get(`/q/tokpay/paid?op=${op}&session_id=${s.id}`)).headers.get('location'), /pay_ok/);
  assert.ok(sql('SELECT paid_at FROM quotes WHERE id = ?', S.qid)[0].paid_at, 'invoice marked paid');
  assert.doesNotMatch(await page(), /id="pay"/);
  assert.match(await (await owner.get('/settings/payments')).text(), /Test mode/);
  await owner.post('/settings/payments', { quotes: '1', depositPercent: '30' });
  assert.match(await (await owner.get('/settings/payments')).text(), /value="30"/);
  assert.strictEqual(r.status, 303);
});

test('charge accounts: only Owners/Managers set limits; approvals over the limit are refused', async () => {
  await owner.post('/team', { name: 'Sam Sales', email: 'sam@x.com', password: 'password-12345', position: 'sales' });
  const sales = browser('198.51.100.9');
  await sales.post('/login', { email: 'sam@x.com', password: 'password-12345' });
  const cid = Number(sql("INSERT INTO customers (name, company, email) VALUES ('Buyer', 'BYU', 'b@byu.edu') RETURNING id")[0].id);
  assert.strictEqual((await sales.post(`/customers/${cid}/credit`, { charge_account: '1', credit_limit: '999999' })).status, 403);
  await owner.post(`/customers/${cid}/credit`, { charge_account: '1', credit_limit: '' });
  assert.strictEqual(sql('SELECT charge_account c FROM customers WHERE id = ?', cid)[0].c, 0, 'a limit is required');
  await owner.post(`/customers/${cid}/credit`, { charge_account: '1', credit_limit: '1000' });
  const mk = (n, tok, total, extra = '') => Number(sql(`INSERT INTO quotes (number, customer_id, title, public_token, status, total, created_by${extra ? ', stage' : ''}) VALUES (?, ?, 'x', ?, 'sent', ?, 1${extra ? `, '${extra}'` : ''}) RETURNING id`, n, cid, tok, total)[0].id);
  mk(4001, 'byu1', 700, 'job');                       // already in progress
  const q2 = mk(4002, 'byu2', 250), q3 = mk(4003, 'byu3', 400);
  // 700 + 250 fits; charge accounts need no deposit, so the job can start.
  await cust.post('/q/byu2/approve', { name: 'Buyer', agree: '1' });
  assert.strictEqual(sql('SELECT status FROM quotes WHERE id = ?', q2)[0].status, 'approved');
  assert.doesNotMatch(await (await cust.get('/q/byu2')).text(), /Deposit required/);
  await sales.post(`/quotes/${q2}/convert`, { due_date: '2027-03-01' });
  assert.strictEqual(sql('SELECT stage FROM quotes WHERE id = ?', q2)[0].stage, 'job');
  // 950 + 400 goes over: refused online and by staff.
  const r = await cust.post('/q/byu3/approve', { name: 'Buyer', agree: '1' });
  assert.match(r.headers.get('location'), /credit_limit/);
  assert.strictEqual(sql('SELECT status FROM quotes WHERE id = ?', q3)[0].status, 'sent');
  await owner.post(`/quotes/${q3}/convert`, { approved_name: 'Buyer by phone', skip_deposit: '1', due_date: '2027-03-01' });
  assert.strictEqual(sql('SELECT stage FROM quotes WHERE id = ?', q3)[0].stage, 'quote');
  assert.match(await (await owner.get(`/customers/${cid}`)).text(), /available <strong[^>]*>\$50\.00/);
  // Raise the limit: now it works.
  await owner.post(`/customers/${cid}/credit`, { charge_account: '1', credit_limit: '2000' });
  await cust.post('/q/byu3/approve', { name: 'Buyer', agree: '1' });
  assert.strictEqual(sql('SELECT status FROM quotes WHERE id = ?', q3)[0].status, 'approved');
  // Sales can take payments but can't skip a deposit.
  const q4 = Number(sql("INSERT INTO quotes (number, customer_id, title, public_token, status, total, created_by) VALUES (4004, 1, 'y', 'tok4', 'approved', 100, 1) RETURNING id")[0].id);
  await sales.post(`/quotes/${q4}/convert`, { skip_deposit: '1', due_date: '2027-03-01' });
  assert.strictEqual(sql('SELECT stage FROM quotes WHERE id = ?', q4)[0].stage, 'quote');
  await sales.post(`/quotes/${q4}/payments`, { amount: '50', method: 'Cash' });
  await sales.post(`/quotes/${q4}/convert`, { due_date: '2027-03-01' });
  assert.strictEqual(sql('SELECT stage FROM quotes WHERE id = ?', q4)[0].stage, 'job');
});

test('approving: mockups are approved with the quote, then straight to the deposit payment', async () => {
  const up = path.join(tmp, 'up'); fs.mkdirSync(up, { recursive: true });
  const cid = Number(sql("INSERT INTO customers (name, email) VALUES ('Mo', 'mo@x.com') RETURNING id")[0].id);
  const qid = Number(sql("INSERT INTO quotes (number, customer_id, title, public_token, status, total, created_by) VALUES (7100, ?, 'Hats', 'tokmk', 'sent', 300, 1) RETURNING id", cid)[0].id);
  const mock = n => Number(sql("INSERT INTO mockups (quote_id, file_name, original_name, mime, label) VALUES (?, ?, ?, 'image/png', ?) RETURNING id", qid, `m${n}.png`, `m${n}.png`, `Front ${n}`)[0].id);
  const m1 = mock(1); mock(2);
  let html = await (await cust.get('/q/tokmk')).text();
  assert.match(html, /Approve your quote and mockups/);
  assert.match(html, /I've checked the 2 mockups above/);
  assert.match(html, /Approve and pay \$90\.00 deposit →/);
  assert.doesNotMatch(html, /Approve this mockup/, 'one approval, not one per mockup');
  // Forgot the mockup box.
  let r = await cust.post('/q/tokmk/approve', { name: 'Mo', agree: '1' });
  assert.match(r.headers.get('location'), /need_mockups/);
  // Asked for changes on one: can't approve until a new mockup is posted.
  await cust.post(`/q/tokmk/mockups/${m1}/respond`, { name: 'Mo', decision: 'changes', comment: 'Bigger logo' });
  html = await (await cust.get('/q/tokmk')).text();
  assert.match(html, /You asked for changes to a mockup/);
  r = await cust.post('/q/tokmk/approve', { name: 'Mo', agree: '1', mockups_ok: '1' });
  assert.match(r.headers.get('location'), /mockup_waiting/);
  mock(3);
  r = await cust.post('/q/tokmk/approve', { name: 'Mo', agree: '1', mockups_ok: '1' });
  assert.strictEqual(r.status, 303);
  assert.match(r.headers.get('location'), /^https:\/\/checkout\.stripe\.test\//);
  assert.strictEqual((await sessions()).at(-1).amount_total, 9000, "30% default set by the test above");
  assert.deepStrictEqual(sql('SELECT status FROM mockups WHERE quote_id = ? ORDER BY id', qid).map(x => x.status), ['changes', 'approved', 'approved']);
  assert.strictEqual(sql('SELECT status FROM quotes WHERE id = ?', qid)[0].status, 'approved');
  // They closed Stripe: the deposit box is at the top of their page.
  html = await (await cust.get('/q/tokmk?done=pay_cancelled')).text();
  assert.ok(html.indexOf('Almost done: pay your deposit') < html.indexOf('Prepared for'));
});

test('no deposit due: approving just approves', async () => {
  const cid = Number(sql("INSERT INTO customers (name, charge_account, credit_limit) VALUES ('Acct', 1, 5000) RETURNING id")[0].id);
  sql("INSERT INTO quotes (number, customer_id, title, public_token, status, total, created_by) VALUES (7101, ?, 'x', 'toknd', 'sent', 300, 1)", cid);
  assert.match(await (await cust.get('/q/toknd')).text(), />Approve quote</);
  const r = await cust.post('/q/toknd/approve', { name: 'Acct', agree: '1' });
  assert.strictEqual(r.headers.get('location'), '/q/toknd?done=approved');
});

test('invoices show Not paid, Partially paid or Paid', async () => {
  const cid = Number(sql("INSERT INTO customers (name) VALUES ('Inv') RETURNING id")[0].id);
  const qid = Number(sql("INSERT INTO quotes (number, customer_id, title, public_token, status, stage, total, inv_total, invoiced_at, created_by) VALUES (7102, ?, 'x', 'tokinv', 'approved', 'invoice', 200, 200, datetime('now'), 1) RETURNING id", cid)[0].id);
  const stamp = async () => (await (await cust.get('/q/tokinv')).text()).match(/class="paystamp ps-(\w+)">([^<]+)</).slice(1);
  assert.deepStrictEqual(await stamp(), ['unpaid', 'Not paid']);
  await owner.post(`/quotes/${qid}/payments`, { amount: '50', method: 'Check' });
  assert.deepStrictEqual(await stamp(), ['partial', 'Partially paid']);
  assert.match(await (await cust.get('/q/tokinv')).text(), /Paid \$50\.00 · Balance due <strong>\$150\.00/);
  assert.match(await (await owner.get('/invoices')).text(), /Partially paid/);
  await owner.post(`/quotes/${qid}/payments`, { amount: '150', method: 'Check' });
  assert.deepStrictEqual(await stamp(), ['paid', 'Paid']);
  assert.match(await (await owner.get(`/quotes/${qid}`)).text(), /class="status s-approved">Paid /);
});

test('invoices have a print button; the staff Print link opens the print dialog', async () => {
  const html = await (await cust.get('/q/tokinv')).text();
  assert.match(html, /onclick="window.print\(\)">🖨 Print or save as PDF/);
  assert.doesNotMatch(html, /setTimeout\(\(\) => window.print\(\)/);
  const qid = sql("SELECT id FROM quotes WHERE public_token = 'tokinv'")[0].id;
  assert.match(await (await owner.get(`/quotes/${qid}`)).text(), /href="\/q\/tokinv\?print=1" target="_blank">🖨 Print invoice/);
  assert.match(await (await owner.get('/q/tokinv?print=1')).text(), /setTimeout\(\(\) => window.print\(\), 300\)/);
});

test('customer page: All, Quotes, Jobs and Invoices tabs', async () => {
  const cid = Number(sql("INSERT INTO customers (name) VALUES ('Rex Allen') RETURNING id")[0].id);
  sql("INSERT INTO quotes (number, customer_id, title, public_token, status, total, created_by) VALUES (8001, ?, 'Hoodies quote', 'tq1', 'sent', 100, 1)", cid);
  sql("INSERT INTO quotes (number, customer_id, title, public_token, status, stage, job_status, total, created_by) VALUES (8002, ?, 'Tees job', 'tq2', 'approved', 'job', 'in_production', 200, 1)", cid);
  const inv = Number(sql("INSERT INTO quotes (number, customer_id, title, public_token, status, stage, total, inv_total, invoiced_at, created_by) VALUES (8003, ?, 'Hats invoice', 'tq3', 'approved', 'invoice', 300, 300, datetime('now'), 1) RETURNING id", cid)[0].id);
  sql("INSERT INTO payments (quote_id, amount, method, paid_on) VALUES (?, 100, 'Check', date('now'))", inv);
  const page = async show => (await owner.get(`/customers/${cid}${show ? '?show=' + show : ''}`)).text();
  let html = await page();
  assert.match(html, /All <span class="count">3<\/span>/);
  assert.match(html, /Quotes <span class="count">1<\/span>[\s\S]*Jobs <span class="count">1<\/span>[\s\S]*Invoices <span class="count">1<\/span>/);
  for (const t of ['Hoodies quote', 'Tees job', 'Hats invoice']) assert.ok(html.includes(t), t);
  assert.match(html, /In production/);
  assert.match(html, /Partially paid/);
  assert.match(html, /class="num" data-sort="200">\$200\.00<\/td>/, "invoice balance column");
  html = await page('invoice');
  assert.ok(html.includes('Hats invoice') && !html.includes('Hoodies quote') && !html.includes('Tees job'));
  html = await page('job');
  assert.ok(html.includes('Tees job') && !html.includes('Hats invoice'));
  html = await page('quote');
  assert.ok(html.includes('Hoodies quote') && !html.includes('Tees job'));
  // Someone who can't see invoices doesn't get the tab or the rows.
  await owner.post('/team', { name: 'Dee Design', email: 'pat@x.com', password: 'password-12345', position: 'design' });
  const pat = browser('198.51.100.33');
  await pat.post('/login', { email: 'pat@x.com', password: 'password-12345' });
  html = await (await pat.get(`/customers/${cid}?show=invoice`)).text();
  assert.ok(!html.includes('Hats invoice') && !/Invoices <span class="count">/.test(html) && html.includes('Tees job'));
});

test('card fee: only for chosen customer types, capped at 3%, refunded for debit cards', async () => {
  const save = async (fee, types) => owner.post('/settings/payments', new URLSearchParams([['quotes', '1'], ['invoices', '1'], ['depositPercent', '50'], ['cardFeePercent', fee], ...types.map(t => ['cardFeeTypes', t])]).toString(),
    { 'content-type': 'application/x-www-form-urlencoded' });
  await save('3.5', ['wholesale']);
  assert.strictEqual(sql("SELECT value FROM settings WHERE key = 'cardPayments'")[0].value.includes('"cardFeePercent":3'), true, 'capped at 3%');
  const retail = JSON.stringify(require('../price_sheets').retail);
  const mk = (n, type, tok) => {
    const cid = Number(sql(`INSERT INTO customers (name, email, price_type) VALUES ('Whole ${n}', 'w${n}@example.com', ?) RETURNING id`, type)[0].id);
    const qid = Number(sql(`INSERT INTO quotes (number, customer_id, title, public_token, status, stage, tax_rate, price_type, pricing, created_by, total, inv_total, invoiced_at)
      VALUES (?, ?, 'Tees', ?, 'approved', 'invoice', 0, ?, ?, 1, 1000, 1000, datetime('now')) RETURNING id`, 9100 + n, cid, tok, type, retail)[0].id);
    return qid;
  };
  // Retail customer: no fee.
  mk(1, 'retail', 'tokfee1');
  let html = await (await cust.get('/q/tokfee1')).text();
  assert.match(html, /Pay \$1,000\.00 by card</);
  // Wholesale: fee on the button and as its own line on Stripe's page.
  const q2 = mk(2, 'wholesale', 'tokfee2');
  html = await (await cust.get('/q/tokfee2')).text();
  assert.match(html, /Pay \$1,000\.00 by card \(\+ \$30\.00 card fee\)/);
  await cust.post('/q/tokfee2/pay', { kind: 'balance', amount: '1000.00' });
  let s = (await sessions()).at(-1);
  assert.strictEqual(s.amount_total, 103000);
  assert.match(s.form['line_items[1][price_data][product_data][name]'], /Credit card fee \(3%\)/);
  await fetch(`${SB}/__pay/${s.id}`, { method: 'POST' });
  await cust.get(`/q/tokfee2/paid?op=${s.success_url.match(/op=(\d+)/)[1]}&session_id=${s.id}`);
  await new Promise(r => setTimeout(r, 300));
  let p = sql('SELECT * FROM payments WHERE quote_id = ?', q2)[0];
  assert.deepStrictEqual([p.amount, p.fee], [1000, 30], 'the invoice is paid; the fee is recorded beside it');
  assert.ok(sql('SELECT paid_at FROM quotes WHERE id = ?', q2)[0].paid_at);
  assert.strictEqual((await (await fetch(SB + '/__refunds')).json()).length, 0, 'credit card: fee kept');
  // Debit card: the fee is refunded once, even if Stripe tells us twice.
  const q3 = mk(3, 'wholesale', 'tokfee3');
  await cust.post('/q/tokfee3/pay', { kind: 'balance', amount: '1000.00' });
  s = (await sessions()).at(-1);
  await fetch(`${SB}/__pay/${s.id}?funding=debit`, { method: 'POST' });
  const paidSession = (await sessions()).find(x => x.id === s.id);
  const body = JSON.stringify({ type: 'checkout.session.completed', data: { object: paidSession } });
  await fetch(B + '/stripe/webhook', { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': sign(body) }, body });
  await cust.get(`/q/tokfee3/paid?op=${s.success_url.match(/op=(\d+)/)[1]}&session_id=${s.id}`);
  await new Promise(r => setTimeout(r, 300));
  const refunds = await (await fetch(SB + '/__refunds')).json();
  assert.strictEqual(refunds.length, 1);
  assert.deepStrictEqual([refunds[0].amount, refunds[0].payment_intent], [3000, paidSession.payment_intent]);
  p = sql('SELECT * FROM payments WHERE quote_id = ?', q3)[0];
  assert.strictEqual(p.fee, 0);
  assert.match(p.note, /card fee refunded \(debit card\)/);
  // In the shop: staff see the fee note.
  assert.match(await (await owner.get(`/quotes/${mk(4, 'wholesale', 'tokfee4')}`)).text(), /\+ 3% card fee<\/strong> for this customer/);
  await save('0', ['wholesale']);
  assert.doesNotMatch(await (await cust.get('/q/tokfee4')).text(), /card fee/);
});
