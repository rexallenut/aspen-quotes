// Knowing when a customer opens their quote link. Run with: npm test
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const PORT = 5400 + Math.floor(Math.random() * 90), B = `http://127.0.0.1:${PORT}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'quote-opened-test-'));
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

const owner = browser();
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const seen = (tok, ua = UA, ip = '198.51.100.7', extra = {}) => fetch(`${B}/q/${tok}/seen`, { method: 'POST', headers: { 'user-agent': ua, 'x-forwarded-for': ip, origin: B, ...extra } });
let qid, tok;

test('customer opening the link is counted once per visit; staff, robots and drafts are not', async () => {
  await owner.post('/setup', { shop_name: 'Aspen Brand Works', name: 'Olivia Owner', email: 'owner@example.com', password: 'correct-horse-1' });
  const cid = Number(sql("INSERT INTO customers (name, email) VALUES ('Jamie Lee', 'j@x.com') RETURNING id")[0].id);
  qid = Number(sql("INSERT INTO quotes (number, customer_id, title, status, public_token, created_by) VALUES (2001, ?, 'Jerseys', 'draft', 'tok-open-1', 1) RETURNING id", cid)[0].id);
  tok = 'tok-open-1';
  const count = () => sql('SELECT view_count FROM quotes WHERE id = ?', qid)[0].view_count;
  assert.strictEqual((await seen(tok)).status, 204);
  assert.strictEqual(count(), 0, 'drafts are not counted');
  let page = await (await owner.get(`/quotes/${qid}`)).text();
  assert.doesNotMatch(page, /Not opened yet/, 'nothing shown before it is sent');
  sql("UPDATE quotes SET status = 'sent', sent_at = datetime('now') WHERE id = ?", qid);
  page = await (await owner.get(`/quotes/${qid}`)).text();
  assert.match(page, /Not opened yet/);
  // The page itself includes the "seen" signal for customers, not for staff previews.
  const pub = await (await fetch(`${B}/q/${tok}`, { headers: { 'user-agent': UA } })).text();
  assert.match(pub, /\/seen'/);
  const preview = await (await owner.get(`/q/${tok}`)).text();
  assert.doesNotMatch(preview, /\/seen'/);
  for (const bot of ['Mozilla/5.0 (compatible; Googlebot/2.1)', 'Microsoft Office/16.0 SafeLinks', 'curl/8.0', '']) await seen(tok, bot);
  assert.strictEqual(count(), 0, 'robots and link scanners are not counted');
  await owner.post(`/q/${tok}/seen`);
  assert.strictEqual(count(), 0, 'signed-in staff are not counted');
  await seen(tok); await seen(tok); await seen(tok);
  assert.strictEqual(count(), 1, 'reloading counts once');
  await seen(tok, UA.replace('iPhone; CPU iPhone OS 18_0 like Mac OS X', 'Windows NT 10.0; Win64; x64'), '198.51.100.8');
  assert.strictEqual(count(), 2, 'another device counts');
  const n = sql("SELECT message FROM notifications WHERE message LIKE '%opened%'");
  assert.strictEqual(n.length, 1, 'staff told once, on the first open');
  page = await (await owner.get(`/quotes/${qid}`)).text();
  assert.match(page, /Customer opened it 2 times/);
  assert.match(page, /iPhone\/iPad/); assert.match(page, /Windows/);
  const list = await (await owner.get('/quotes')).text();
  assert.match(list, /👁/); assert.match(list, /\(2×\)/);
  assert.strictEqual((await seen('no-such-token')).status, 204, 'unknown links say nothing');
  assert.strictEqual((await fetch(`${B}/q/${tok}/seen`, { method: 'POST', headers: { 'user-agent': UA, origin: 'https://evil.example' } })).status, 403, 'other sites cannot fake it');
});

test('seen signals never use up the customer\'s approve/changes tries', async () => {
  for (let i = 0; i < 25; i++) await seen(tok, UA, '198.51.100.30');
  const r = await fetch(`${B}/q/${tok}/approve`, { method: 'POST', headers: { 'user-agent': UA, 'x-forwarded-for': '198.51.100.30', origin: B, 'content-type': 'application/x-www-form-urlencoded' }, body: 'name=Jamie&agree=1', redirect: 'manual' });
  assert.strictEqual(r.status, 302);
  assert.strictEqual(sql('SELECT status FROM quotes WHERE id = ?', qid)[0].status, 'approved');
});
