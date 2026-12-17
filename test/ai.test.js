// Public AI access (MCP server, llms.txt, price list). Run with: npm test
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const PORT = 5100 + Math.floor(Math.random() * 90), B = `http://127.0.0.1:${PORT}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'quote-ai-test-'));
let proc;
const sql = (q, ...a) => { const d = new DatabaseSync(path.join(tmp, 'db', 'app.db')); try { return d.prepare(q).all(...a); } finally { d.close(); } };

function browser() {
  const jar = new Map();
  async function go(method, url, body, headers = {}) {
    const h = { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '), ...headers };
    let payload; if (body) { h['content-type'] = 'application/x-www-form-urlencoded'; payload = new URLSearchParams(body).toString(); }
    const r = await fetch(B + url, { method, headers: h, body: payload, redirect: 'manual' });
    for (const c of r.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar.set(kv.slice(0, i), kv.slice(i + 1)); }
    return r;
  }
  return { get: u => go('GET', u), post: (u, b, h) => go('POST', u, b || {}, h) };
}
let nextId = 1;
async function rpc(method, params, { ip = '203.0.113.10', headers = {}, raw } = {}) {
  const r = await fetch(B + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-forwarded-for': ip, ...headers },
    body: raw !== undefined ? raw : JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }) });
  let body = null; try { body = await r.json(); } catch {}
  return { status: r.status, body, headers: r.headers };
}
const call = (name, args, opts) => rpc('tools/call', { name, arguments: args }, opts);

test.before(async () => {
  proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], {
    cwd: path.join(__dirname, '..'), env: { ...process.env, PORT: String(PORT), DATA_DIR: path.join(tmp, 'db'), UPLOAD_DIR: path.join(tmp, 'up'), BACKUPS: 'off', NODE_ENV: 'test' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; proc.stderr.on('data', d => { log += d; });
  for (let i = 0; i < 50; i++) { try { if ((await fetch(B + '/healthz')).ok) return; } catch {} await new Promise(r => setTimeout(r, 100)); }
  throw new Error('App did not start:\n' + log);
});
test.after(() => { proc.kill('SIGTERM'); fs.rmSync(tmp, { recursive: true, force: true }); });

const owner = browser();

test('off until the owner turns it on; only the owner can', async () => {
  await owner.post('/setup', { shop_name: 'Aspen Brand Works', name: 'Olivia Owner', email: 'owner@example.com', password: 'correct-horse-1' });
  await owner.post('/settings', { name: 'Aspen Brand Works', email: 'hello@aspenbrandworks.com', phone: '801-555-0100', address: '123 Main St, Lehi UT', default_tax_rate: '7.25', terms: '' });
  const r = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.strictEqual(r.status, 404, 'off by default');
  assert.strictEqual((await fetch(B + '/prices.md')).status, 404, 'price list unpublished by default');
  await owner.post('/team', { name: 'Mia Manager', email: 'mia@x.com', password: 'password-12345', position: 'manager' });
  const mia = browser(); await mia.post('/login', { email: 'mia@x.com', password: 'password-12345' });
  assert.strictEqual((await mia.get('/settings/ai')).status, 403);
  assert.strictEqual((await mia.post('/settings/ai', { enabled: '1' })).status, 403);
  assert.strictEqual((await fetch(B + '/settings/ai', { redirect: 'manual' })).status, 302, 'signed-out people are sent to sign in');
  const page = await (await owner.get('/settings/ai')).text();
  assert.match(page, /\/mcp/);
  await owner.post('/settings/ai', { enabled: '1', publishPrices: '1', garmentPrices: '1', about: 'Custom screen printing and embroidery in Lehi, Utah.', website: 'aspenbrandworks.com', area: 'Utah County', turnaround: '7-10 business days' });
  assert.match(JSON.stringify(sql("SELECT value FROM settings WHERE key = 'aiAccess'")), /https:\/\/aspenbrandworks.com/);
});

test('MCP handshake, tool list, and what it refuses', async () => {
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'Claude', version: '1' } });
  assert.strictEqual(init.status, 200);
  assert.strictEqual(init.body.result.protocolVersion, '2025-06-18');
  assert.ok(init.body.result.capabilities.tools);
  assert.strictEqual(init.headers.get('set-cookie'), null, 'never sets a cookie');
  const old = await rpc('initialize', { protocolVersion: '1999-01-01', capabilities: {} });
  assert.strictEqual(old.body.result.protocolVersion, '2025-11-25', 'unknown version gets the newest');
  const note = await fetch(B + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });
  assert.strictEqual(note.status, 202);
  const list = await rpc('tools/list', {});
  const names = list.body.result.tools.map(t => t.name).sort();
  assert.deepStrictEqual(names, ['check_quote_status', 'get_price_estimate', 'get_shop_info', 'submit_quote_request']);
  for (const t of list.body.result.tools) assert.strictEqual(t.inputSchema.type, 'object');
  assert.strictEqual((await rpc('ping', {})).body.result && 1, 1);
  assert.strictEqual((await rpc('nope/nothing', {})).body.error.code, -32601);
  assert.strictEqual((await call('delete_everything', {})).body.error.code, -32602, 'only the four tools exist');
  for (const n of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) assert.strictEqual((await call(n, {})).body.error.code, -32602, n);
  assert.strictEqual((await rpc(null, null, { raw: '{not json' })).body.error.code, -32700);
  assert.strictEqual((await rpc(null, null, { raw: JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'ping' }]) })).status, 400, 'no batches');
  assert.strictEqual((await rpc(null, null, { raw: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', big: 'x'.repeat(70000) }) })).status, 413);
  assert.strictEqual((await rpc('ping', {}, { headers: { 'mcp-protocol-version': '1900-01-01' } })).status, 400);
  assert.strictEqual((await fetch(B + '/mcp')).status, 405, 'GET is not used');
  // The owner's session cookie gives the AI connection nothing extra (it never reads it).
  const withCookie = await rpc('tools/list', {}, { headers: { cookie: 'connect.sid=anything' } });
  assert.strictEqual(withCookie.body.result.tools.length, 4);
  // A browser on another site can call it (no cookies are involved), and preflight works.
  const pre = await fetch(B + '/mcp', { method: 'OPTIONS', headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' } });
  assert.strictEqual(pre.status, 204);
  assert.strictEqual(pre.headers.get('access-control-allow-credentials'), null);
});

test('price estimates match the retail price list and say they are estimates', async () => {
  const r = await call('get_price_estimate', { quantity: 48, designs: [{ method: 'screen', option: 2, location: 'Front' }, { method: 'embroidery', option: 6500, location: 'Left chest' }] });
  assert.strictEqual(r.status, 200);
  const d = r.body.result.structuredContent;
  assert.strictEqual(d.estimate_only, true);
  assert.match(r.body.result.content[0].text, /estimate/i);
  assert.strictEqual(d.designs.length, 2);
  assert.match(d.designs[0].option, /2 colors/);
  assert.strictEqual(d.designs[0].setup_fee, 75, 'two colors = three screens with the underbase');
  assert.match(d.designs[1].option, /6,001-7,000/);
  assert.strictEqual(d.garment, null);
  assert.ok(d.notes.some(n => /decoration only/.test(n)));
  assert.strictEqual(Math.round(d.estimated_total * 100), Math.round((d.price_each * 48 + d.setup_fees) * 100));
  // Over 200 pieces of one design: screens waived.
  const big = (await call('get_price_estimate', { quantity: 250, designs: [{ method: 'screen', option: 3 }] })).body.result.structuredContent;
  assert.strictEqual(big.setup_fees, 0);
  assert.match(big.designs[0].setup_note, /waived/i);
  // Bad input comes back as a readable tool error, not a crash.
  for (const bad of [{ quantity: 0, designs: [{ method: 'screen', option: 1 }] }, { quantity: 10, designs: [] }, { quantity: 10, designs: [{ method: 'tattoo' }] },
    { quantity: 10, designs: [{ method: 'screen', option: 12 }] }, { quantity: 10, designs: [{ method: 'embroidery', option: 90000 }] }, { quantity: 10, designs: [{ method: 'dtf', option: '99x99' }] },
    { quantity: 'lots', designs: 'front' }]) {
    const e = await call('get_price_estimate', bad);
    assert.strictEqual(e.body.result.isError, true, JSON.stringify(bad));
    assert.ok(e.body.result.content[0].text.length > 5);
  }
  const dtf = (await call('get_price_estimate', { quantity: 30, designs: [{ method: 'dtf', option: '8 x 8' }] })).body.result.structuredContent;
  assert.ok(dtf.price_each > 0);
});

test('requests: confirmed, validated, saved as New request, retry-safe, rate limited', async () => {
  const base = { name: 'Jamie Lee', email: 'jamie@example.com', company: 'Lone Peak Soccer', items: [{ product: 'T-shirts', color: 'Navy', style: 'Gildan 5000' }],
    quantity: 40, print_locations: ['Front', 'Back', 'Moon'], decorations: ['Screen print'], design_colors: 'White and gold', needed_by: '2099-01-15',
    notes: 'Player numbers on the back.', artwork_url: 'https://drive.google.com/file/d/abc/view', preferred_contact: 'Text' };
  const ip = '198.51.100.20';
  let r = await call('submit_quote_request', { ...base }, { ip });
  assert.strictEqual(r.body.result.isError, true, 'must be confirmed');
  assert.match(r.body.result.content[0].text, /customer_confirmed/);
  for (const bad of [{ email: '' }, { email: 'nope' }, { needed_by: '2001-01-01' }, { artwork_url: 'http://x.com/a.png' }, { artwork_url: 'javascript:alert(1)' }, { artwork_url: 'https://user:pw@x.com/' },
    { items: [], notes: '' }, { name: '' }]) {
    r = await call('submit_quote_request', { ...base, ...bad, customer_confirmed: true }, { ip });
    assert.strictEqual(r.body.result.isError, true, JSON.stringify(bad));
  }
  assert.strictEqual(sql("SELECT COUNT(*) AS n FROM quotes WHERE status = 'request'")[0].n, 0, 'nothing saved yet');
  r = await call('submit_quote_request', { ...base, customer_confirmed: true }, { ip });
  const out = r.body.result.structuredContent;
  assert.ok(out.request_number > 1000 && out.status_code.length >= 12, JSON.stringify(r.body));
  const q = sql('SELECT * FROM quotes WHERE number = ?', out.request_number)[0];
  assert.strictEqual(q.status, 'request');
  const info = JSON.parse(q.request_info);
  assert.strictEqual(info.page, 'AI assistant');
  assert.deepStrictEqual(info.locations, ['Front', 'Back'], 'unknown locations dropped');
  assert.strictEqual(info.contact, 'Text');
  assert.match(q.notes, /Player numbers/); assert.match(q.notes, /drive.google.com/);
  assert.strictEqual(sql('SELECT COUNT(*) AS n FROM notifications')[0].n > 0, true, 'staff notified');
  // An AI retrying the same thing gets the same request back, not a duplicate.
  const again = (await call('submit_quote_request', { ...base, customer_confirmed: true }, { ip })).body.result.structuredContent;
  assert.strictEqual(again.request_number, out.request_number);
  assert.strictEqual(again.already_sent, true);
  // Staff see it on the quote, with the link shown as text only.
  const html = await (await owner.get(`/quotes/${q.id}`)).text();
  assert.match(html, /via AI assistant/);
  assert.match(html, /Sent through an AI assistant/);
  assert.doesNotMatch(html, /href="https:\/\/drive.google.com/);
  // Three new requests an hour from one connection.
  await call('submit_quote_request', { ...base, notes: 'second', customer_confirmed: true }, { ip });
  await call('submit_quote_request', { ...base, notes: 'third', customer_confirmed: true }, { ip });
  r = await call('submit_quote_request', { ...base, notes: 'fourth', customer_confirmed: true }, { ip });
  assert.strictEqual(r.body.result.isError, true);
  assert.match(r.body.result.content[0].text, /Too many/);
  // Status: right code works; wrong code, wrong number and other customers' requests don't.
  let s = (await call('check_quote_status', { request_number: out.request_number, status_code: out.status_code })).body.result;
  assert.strictEqual(s.structuredContent.status, 'received');
  assert.strictEqual(s.structuredContent.quote_link, undefined, 'never returns the quote link');
  s = (await call('check_quote_status', { request_number: out.request_number, status_code: out.status_code.slice(0, -1) + (out.status_code.endsWith('A') ? 'B' : 'A') })).body.result;
  assert.strictEqual(s.isError, true);
  s = (await call('check_quote_status', { request_number: out.request_number + 1, status_code: out.status_code })).body.result;
  assert.strictEqual(s.isError, true);
  // Once sent, it says where the quote went, but never hands out the link (someone could have used another person's email).
  sql("UPDATE quotes SET status = 'sent' WHERE id = ?", q.id);
  s = (await call('check_quote_status', { request_number: out.request_number, status_code: out.status_code })).body.result;
  assert.strictEqual(s.structuredContent.status, 'quote_ready');
  assert.match(s.structuredContent.detail, /sent to the email/);
  assert.ok(!JSON.stringify(s).includes(q.public_token), 'quote link not exposed');
  sql("UPDATE quotes SET stage = 'job', job_status = 'in_production' WHERE id = ?", q.id);
  assert.strictEqual((await call('check_quote_status', { request_number: out.request_number, status_code: out.status_code })).body.result.structuredContent.status, 'in_production');
  // Guessing codes is cut off.
  let blocked = false;
  for (let i = 0; i < 12; i++) {
    const g = (await call('check_quote_status', { request_number: out.request_number, status_code: 'guess' + i }, { ip: '198.51.100.99' })).body.result;
    if (/Too many/.test(g.content[0].text)) { blocked = true; break; }
  }
  assert.ok(blocked, 'wrong-code guesses are limited');
  // The website form turned off means AI requests are refused too.
  await owner.post('/share-form', { title: 'Request a quote', intro: 'x', thanks: 'y' });
  r = await call('submit_quote_request', { ...base, name: 'Other Person', email: 'o@example.com', customer_confirmed: true }, { ip: '198.51.100.21' });
  assert.match(r.body.result.content[0].text, /isn't taking online requests/);
  await owner.post('/share-form', { enabled: '1', title: 'Request a quote', intro: 'x', thanks: 'y' });
});

test('calls per minute are limited', async () => {
  let last;
  for (let i = 0; i < 65; i++) last = await rpc('ping', {}, { ip: '198.51.100.50' });
  assert.strictEqual(last.status, 429);
});

test('llms.txt, price list, schema markup and robots.txt', async () => {
  const llms = await fetch(B + '/llms.txt');
  assert.match(llms.headers.get('content-type'), /text\/plain/);
  const t = await llms.text();
  assert.match(t, /^# Aspen Brand Works/);
  assert.match(t, /> Custom screen printing and embroidery in Lehi, Utah\./);
  assert.match(t, /\/mcp/); assert.match(t, /\/prices\.md/); assert.match(t, /\/request/);
  const md = await (await fetch(B + '/prices.md')).text();
  assert.match(md, /## Screen print/);
  assert.match(md, /\| 6\+ \|/);
  assert.match(md, /Screens: \$25\.00 per screen/);
  assert.doesNotMatch(md, /BYU|Wholesale/i, 'retail only');
  const page = await (await fetch(B + '/prices')).text();
  assert.match(page, /<table/);
  const ld = JSON.parse(page.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]);
  assert.strictEqual(ld['@type'], 'LocalBusiness');
  assert.strictEqual(ld.telephone, '801-555-0100');
  assert.ok(ld.hasOfferCatalog.itemListElement.length > 3);
  const form = await (await fetch(B + '/request')).text();
  assert.match(form, /application\/ld\+json/);
  const embed = await (await fetch(B + '/request/embed')).text();
  assert.doesNotMatch(embed, /application\/ld\+json/, 'not inside other sites');
  const robots = await (await fetch(B + '/robots.txt')).text();
  assert.match(robots, /Allow: \/llms.txt/); assert.match(robots, /Disallow: \/\n/);
  // Staff price editor still works at /pricing.
  assert.strictEqual((await owner.get('/pricing')).status, 200);
  // Turning it off hides the price list and the AI connection, and llms.txt stops mentioning them.
  await owner.post('/settings/ai', { about: 'x' });
  assert.strictEqual((await fetch(B + '/prices')).status, 404);
  assert.strictEqual((await rpc('tools/list', {})).status, 404);
  assert.doesNotMatch(await (await fetch(B + '/llms.txt')).text(), /\/mcp|prices\.md/);
});
