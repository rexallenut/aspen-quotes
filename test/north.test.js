// North Embedded Checkout (16.5): the processor switch, our pay page, server-side confirmation, card fee kept on
// credit and refunded on debit, declines, wrong amounts, the webhook. Run with: npm test
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const PORT = 7300 + Math.floor(Math.random() * 80), B = `http://127.0.0.1:${PORT}`;
const NPORT = PORT + 100, NB = `http://127.0.0.1:${NPORT}`;
const PORT2 = PORT + 200, B2 = `http://127.0.0.1:${PORT2}`;
const KEY = 'north_private_mock';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'quote-north-test-'));
const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'quote-north-test2-'));
let proc, proc2, mock;
const db = dir => (q, ...a) => { const d = new DatabaseSync(path.join(dir, 'db', 'app.db')); try { return d.prepare(q).all(...a); } finally { d.close(); } };
const sql = db(tmp), sql2 = db(tmp2);
function browser(base, ip) {
  const jar = new Map();
  async function go(method, url, body, json) {
    const h = { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '), 'x-forwarded-for': ip || '203.0.113.' + Math.floor(Math.random() * 200), origin: base };
    let payload;
    if (json) { h['content-type'] = 'application/json'; payload = JSON.stringify(json); }
    else if (body) { h['content-type'] = 'application/x-www-form-urlencoded'; payload = typeof body === 'string' ? body : new URLSearchParams(body).toString(); }
    const r = await fetch(base + url, { method, headers: h, body: payload, redirect: 'manual' });
    for (const c of r.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar.set(kv.slice(0, i), kv.slice(i + 1)); }
    return r;
  }
  return { get: u => go('GET', u), post: (u, b) => go('POST', u, b || {}), json: (u, j) => go('POST', u, null, j || {}), html: async u => (await go('GET', u)).text(),
    flash: async u => { const h = await (await go('GET', u)).text(); const all = [...h.matchAll(/class="flash (?:ok|err)[^"]*"[^>]*>([\s\S]*?)<\/div>/g)].map(m => m[1].replace(/<[^>]+>/g, '').trim()).filter(t => !/last upload looks incomplete/.test(t)); return all[0] || ''; } };
}
async function start(port, dir, extra) {
  const p = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], {
    cwd: path.join(__dirname, '..'), stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: String(port), DATA_DIR: path.join(dir, 'db'), UPLOAD_DIR: path.join(dir, 'up'), BACKUPS: 'off', NODE_ENV: 'test',
      STRIPE_SECRET_KEY: '', NORTH_PRIVATE_KEY: KEY, NORTH_CHECKOUT_ID: 'chk_mock', NORTH_PROFILE_ID: 'prof_mock', NORTH_BASE: NB, NORTH_POLL_TRIES: '3', NORTH_POLL_MS: '30', ...extra } });
  let log = ''; p.stderr.on('data', d => { log += d; });
  for (let i = 0; i < 50; i++) { try { if ((await fetch(`http://127.0.0.1:${port}/healthz`)).ok) break; } catch {} await new Promise(r => setTimeout(r, 100)); if (i === 49) throw new Error('App did not start:\n' + log); }
  return p;
}
test.before(async () => {
  mock = spawn(process.execPath, [path.join(__dirname, 'helpers', 'mockNorth.js'), String(NPORT)], { stdio: 'ignore' });
  proc = await start(PORT, tmp, { NORTH_REFUND_PATH: '/api/refund' });
  proc2 = await start(PORT2, tmp2, {});
});
test.after(() => { for (const p of [proc, proc2, mock]) p && p.kill('SIGTERM'); for (const d of [tmp, tmp2]) fs.rmSync(d, { recursive: true, force: true }); });

const owner = browser(B, '198.51.100.1'), cust = browser(B);
const N = async (p, m = 'GET') => (await fetch(NB + p, { method: m })).json();
const sessions = () => N('/__sessions');
const S = {};
const mk = (sq, n, type, tok, total = 1000) => {
  const cid = Number(sq(`INSERT INTO customers (name, email, price_type) VALUES ('Buyer ${n}', 'b${n}@example.com', ?) RETURNING id`, type)[0].id);
  return Number(sq(`INSERT INTO quotes (number, customer_id, title, public_token, status, stage, tax_rate, price_type, pricing, created_by, total, inv_total, invoiced_at)
    VALUES (?, ?, 'Tees', ?, 'approved', 'invoice', 0, ?, ?, 1, ?, ?, datetime('now')) RETURNING id`, 9200 + n, cid, tok, type, JSON.stringify(require('../price_sheets').retail), total, total)[0].id);
};
const settle = () => new Promise(r => setTimeout(r, 300));

test('the owner picks North; settings show what North needs', async () => {
  await owner.post('/setup', { shop_name: 'Aspen Brand Works', name: 'Rex', email: 'rex@example.com', password: 'correct-horse-1' });
  await owner.post('/settings/payments', new URLSearchParams([['quotes', '1'], ['invoices', '1'], ['depositPercent', '50'], ['cardFeePercent', '3'], ['cardFeeTypes', 'wholesale']]).toString());
  let html = await owner.html('/settings/payments');
  assert.match(html, /Card processor/);
  assert.match(html, /value="north"[^>]*>/);
  assert.doesNotMatch(html, /value="north"[^>]*disabled/);
  await owner.post('/settings/payments/processor', { provider: 'north' });
  assert.match(await owner.flash('/settings/payments'), /now go through North in test mode/);
  html = await owner.html('/settings/payments');
  assert.match(html, /Draft Mode \(sandbox\)/);
  assert.match(html, /\/pay\/north<\/code>/);
  assert.match(html, /Fee refunds on debit or prepaid cards: <strong>automatic/);
});

test('a wholesale invoice: our pay page with North fields, exact amount with the fee', async () => {
  S.q2 = mk(sql, 2, 'wholesale', 'tokn2');
  assert.match(await cust.html('/q/tokn2'), /Pay \$1,000\.00 by card \(\+ \$30\.00 card fee\)/);
  const r = await cust.post('/q/tokn2/pay', { kind: 'balance', amount: '1000.00' });
  assert.strictEqual(r.status, 303);
  S.url = r.headers.get('location');
  assert.match(S.url, /^\/pay\/n\/ns_[0-9a-f]{22}$/);
  S.id = S.url.split('/').pop();
  const s = (await sessions()).at(-1);
  assert.strictEqual(s.amount, 1030);
  assert.deepStrictEqual(s.products.map(p => [p.price, p.quantity]), [[1000, 1], [30, 1]]);
  assert.match(s.products[1].name, /Credit card fee \(3%\)/);
  assert.strictEqual(s.additionalFields.order_nbr, S.id);
  const page = await cust.html(S.url);
  assert.match(page, /<script src="https:\/\/checkout\.north\.com\/checkout\.js"><\/script>/);
  assert.match(page, new RegExp(`let token = "${s.token}"`));
  assert.match(page, /Pay \$1,030\.00/);
  assert.match(page, /Test mode: no real money/);
  assert.doesNotMatch(page, new RegExp(KEY), 'the private key never reaches the browser');
});

test('nothing is recorded before North approves; an incomplete card asks to check details', async () => {
  let d = await (await cust.json(`/pay/n/${S.id}/complete`, { quick: true })).json();
  assert.deepStrictEqual([d.pending, d.retry], [true, true]);
  assert.match(d.error, /check the card details/);
  d = await (await cust.json(`/pay/n/${S.id}/complete`, {})).json();
  assert.match(d.error, /still processing/);
  assert.strictEqual(sql('SELECT COUNT(*) n FROM payments WHERE quote_id = ?', S.q2)[0].n, 0);
});

test('approved on a credit card: one payment, the fee kept, method says North', async () => {
  await N('/__pay?card=C', 'POST');
  const d = await (await cust.json(`/pay/n/${S.id}/complete`, {})).json();
  assert.ok(d.ok);
  assert.match(d.redirect, new RegExp(`/q/tokn2/paid\\?op=\\d+&session_id=${S.id}$`));
  const back = await cust.get(d.redirect.replace(/^https?:\/\/[^/]+/, ''));
  assert.match(back.headers.get('location'), /pay_ok/);
  await settle();
  const p = sql('SELECT * FROM payments WHERE quote_id = ?', S.q2);
  assert.strictEqual(p.length, 1);
  assert.deepStrictEqual([p[0].amount, p[0].fee, p[0].method], [1000, 30, 'Card (North TEST)']);
  assert.match(p[0].note, /BRIC\d+/);
  assert.strictEqual((await N('/__refunds')).length, 0, 'credit card: fee kept');
  const ns = sql('SELECT * FROM north_sessions WHERE id = ?', S.id)[0];
  assert.deepStrictEqual([ns.status, ns.paid_cents, ns.last4, ns.card_l], ['paid', 103000, '4242', 'C']);
  // Paying page again just goes to the thank-you page.
  assert.match((await cust.get(S.url)).headers.get('location'), /\/q\/tokn2\/paid/);
});

test('approved on a debit card: the fee is refunded through North right away', async () => {
  const q3 = mk(sql, 3, 'wholesale', 'tokn3');
  const r = await cust.post('/q/tokn3/pay', { kind: 'balance', amount: '1000.00' });
  const id = r.headers.get('location').split('/').pop();
  await N('/__pay?card=D', 'POST');
  const d = await (await cust.json(`/pay/n/${id}/complete`, {})).json();
  await cust.get(d.redirect.replace(/^https?:\/\/[^/]+/, ''));
  await settle();
  const refunds = await N('/__refunds');
  assert.strictEqual(refunds.length, 1);
  assert.deepStrictEqual([refunds[0].amount, refunds[0].orig_auth_guid], [30, sql('SELECT auth_guid FROM north_sessions WHERE id = ?', id)[0].auth_guid]);
  const p = sql('SELECT * FROM payments WHERE quote_id = ?', q3)[0];
  assert.strictEqual(p.fee, 0);
  assert.match(p.note, /card fee refunded \(debit card\)/);
});

test('a declined card gets a fresh try; a wrong approved amount is never recorded', async () => {
  const q4 = mk(sql, 4, 'retail', 'tokn4', 200);
  const r = await cust.post('/q/tokn4/pay', { kind: 'balance', amount: '200.00' });
  const id = r.headers.get('location').split('/').pop();
  const before = (await sessions()).length;
  await N('/__decline', 'POST');
  let d = await (await cust.json(`/pay/n/${id}/complete`, {})).json();
  assert.match(d.error, /declined \(DO NOT HONOR\)/);
  assert.ok(d.token);
  assert.strictEqual((await sessions()).length, before + 1, 'a new North session for the retry');
  assert.strictEqual((await sessions()).at(-1).token, d.token);
  await N('/__pay?amount=2.00', 'POST');
  d = await (await cust.json(`/pay/n/${id}/complete`, {})).json();
  assert.match(d.error, /check this payment by hand/);
  assert.strictEqual(sql('SELECT COUNT(*) n FROM payments WHERE quote_id = ?', q4)[0].n, 0);
  assert.strictEqual(sql('SELECT status FROM north_sessions WHERE id = ?', id)[0].status, 'problem');
  assert.ok(sql("SELECT 1 FROM notifications WHERE message LIKE '%North card payment needs a look%'").length);
});

test('webhook: signed by North, records a payment even if the customer closed the window', async () => {
  const q5 = mk(sql, 5, 'retail', 'tokn5', 300);
  const r = await cust.post('/q/tokn5/pay', { kind: 'balance', amount: '300.00' });
  const id = r.headers.get('location').split('/').pop();
  await N('/__pay', 'POST');
  const body = JSON.stringify({ transaction: { authResp: '00', fullResponse: { auth_guid: 'BRICX', auth_amount: '300.00' } }, sessionData: { amount: 300, additionalFields: { order_nbr: id } }, additionalFormFields: {} });
  const ts = String(Date.now());
  // Bad signature: refused.
  let h = await fetch(B + '/pay/north/transaction', { method: 'POST', headers: { 'content-type': 'application/json', 'x-yourapp-signature-256': '0'.repeat(64), 'x-yourapp-timestamp': ts }, body });
  assert.strictEqual(h.status, 401);
  const full = body;
  const sig = crypto.createHmac('sha256', KEY).update(full).digest('hex');
  h = await fetch(B + '/pay/north/transaction', { method: 'POST', headers: { 'content-type': 'application/json', 'x-yourapp-signature-256': sig, 'x-yourapp-timestamp': ts }, body: full });
  assert.strictEqual(h.status, 200);
  await settle();
  const p = sql('SELECT * FROM payments WHERE quote_id = ?', q5);
  assert.strictEqual(p.length, 1);
  assert.strictEqual(p[0].amount, 300);
  // The same webhook at the base address (or with /transaction added twice) is accepted and not paid twice.
  for (const path of ['/pay/north', '/pay/north/transaction/transaction']) {
    h = await fetch(B + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-yourapp-signature-256': sig, 'x-yourapp-timestamp': ts }, body: full });
    assert.strictEqual(h.status, 200, path);
    const bad = await fetch(B + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-yourapp-signature-256': '0'.repeat(64), 'x-yourapp-timestamp': ts }, body: full });
    assert.strictEqual(bad.status, 401, path + ' checks the signature');
  }
  await settle();
  assert.strictEqual(sql('SELECT COUNT(*) AS n FROM payments WHERE quote_id = ?', q5)[0].n, 1);
});

test('without North\'s refund call set up, the owner is asked to refund the fee by hand', async () => {
  const o2 = browser(B2, '198.51.100.9'), c2 = browser(B2);
  await o2.post('/setup', { shop_name: 'Aspen', name: 'Rex', email: 'rex@example.com', password: 'correct-horse-1' });
  await o2.post('/settings/payments', new URLSearchParams([['quotes', '1'], ['invoices', '1'], ['depositPercent', '50'], ['cardFeePercent', '3'], ['cardFeeTypes', 'wholesale']]).toString());
  await o2.post('/settings/payments/processor', { provider: 'north' });
  assert.match(await o2.html('/settings/payments'), /by hand for now/);
  const q = mk(sql2, 6, 'wholesale', 'tokm6');
  const r = await c2.post('/q/tokm6/pay', { kind: 'balance', amount: '1000.00' });
  const id = r.headers.get('location').split('/').pop();
  await N('/__pay?card=P', 'POST');
  const d = await (await c2.json(`/pay/n/${id}/complete`, {})).json();
  await c2.get(d.redirect.replace(/^https?:\/\/[^/]+/, ''));
  await settle();
  const p = sql2('SELECT * FROM payments WHERE quote_id = ?', q)[0];
  assert.strictEqual(p.fee, 30, 'not refunded yet');
  const ev = sql2("SELECT detail FROM events WHERE quote_id = ? AND action = 'Card fee needs a refund'", q);
  assert.strictEqual(ev.length, 1);
  assert.match(ev[0].detail, /prepaid card.*Refund it in North's dashboard \(transaction BRIC\d+\)/);
  assert.ok(sql2("SELECT 1 FROM notifications WHERE message LIKE 'Refund a $30.00 card fee in North%'").length);
});

test('switching back to Stripe without a Stripe key warns; North payments already started still finish', async () => {
  await owner.post('/settings/payments/processor', { provider: 'stripe' });
  assert.match(await owner.flash('/settings/payments'), /Stripe isn(&#39;|')t set up/);
  const ns = sql("SELECT id FROM north_sessions WHERE status = 'paid' LIMIT 1")[0];
  assert.ok(ns);
  assert.match((await cust.get(`/pay/n/${ns.id}`)).headers.get('location') || '', /paid/);
});

test('webhooks signed with North\'s webhook signing secret are accepted (NORTH_WEBHOOK_SECRET)', () => {
  const saved = { ...process.env };
  try {
    process.env.NORTH_PRIVATE_KEY = 'pk_unit'; process.env.NORTH_CHECKOUT_ID = 'c'; process.env.NORTH_PROFILE_ID = 'p';
    process.env.NORTH_WEBHOOK_SECRET = 'whsec_unit';
    delete require.cache[require.resolve('../lib/pay_north')];
    const N = require('../lib/pay_north');
    const raw = JSON.stringify({ hello: 1 }), ts = String(Date.now());
    const sign = k => crypto.createHmac('sha256', k).update(raw).digest('hex');
    assert.deepStrictEqual(N.verifyWebhook(raw, sign('whsec_unit'), ts), { hello: 1 }, 'the signing secret works');
    assert.deepStrictEqual(N.verifyWebhook(raw, sign('pk_unit'), ts), { hello: 1 }, 'the private key still works');
    assert.throws(() => N.verifyWebhook(raw, sign('someone-else'), ts), /Bad signature/);
    // North's documented format: "v1=" + HMAC-SHA256(private key, "<timestamp>.<raw body>").
    const v1 = 'v1=' + crypto.createHmac('sha256', 'pk_unit').update(`${ts}.${raw}`).digest('hex');
    assert.deepStrictEqual(N.verifyWebhook(raw, v1, ts), { hello: 1 }, 'v1= header from North');
    assert.throws(() => N.verifyWebhook(raw, 'v1=' + '0'.repeat(64), ts), /Bad signature/);
    assert.throws(() => N.verifyWebhook(raw, sign('whsec_unit'), String(Date.now() - 10 * 60000)), /too old/);
  } finally { process.env = saved; delete require.cache[require.resolve('../lib/pay_north')]; }
});
