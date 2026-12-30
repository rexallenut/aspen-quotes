// Companies with several people: contacts, who ordered, company-first lists, merging, matching requests. Run with: npm test
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const PORT = 6800 + Math.floor(Math.random() * 90), B = `http://127.0.0.1:${PORT}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'quote-contacts-test-'));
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
  return { get: u => go('GET', u), post: (u, b) => go('POST', u, b || {}), html: async u => (await go('GET', u)).text() };
}
test.before(async () => {
  proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], {
    cwd: path.join(__dirname, '..'), stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: String(PORT), DATA_DIR: path.join(tmp, 'db'), UPLOAD_DIR: path.join(tmp, 'up'), BACKUPS: 'off', NODE_ENV: 'test' } });
  let log = ''; proc.stderr.on('data', d => { log += d; });
  for (let i = 0; i < 50; i++) { try { if ((await fetch(B + '/healthz')).ok) break; } catch {} await new Promise(r => setTimeout(r, 100)); if (i === 49) throw new Error('App did not start:\n' + log); }
});
test.after(() => { proc.kill('SIGTERM'); fs.rmSync(tmp, { recursive: true, force: true }); });

const owner = browser('198.51.100.1');
const S = {};
const contacts = cid => sql('SELECT * FROM customer_contacts WHERE customer_id = ? ORDER BY id', cid);

test('a company holds several people; the main contact mirrors the customer', async () => {
  await owner.post('/setup', { shop_name: 'Aspen Brand Works', name: 'Rex', email: 'rex@example.com', password: 'correct-horse-1' });
  await owner.post('/customers', { company: 'BYU Bookstore', name: 'Jane Main', email: 'jane@byu.edu', phone: '801-555-0101', price_type: 'byu' });
  S.byu = sql("SELECT id FROM customers WHERE company = 'BYU Bookstore'")[0].id;
  assert.deepStrictEqual(contacts(S.byu).map(k => [k.name, k.email, k.is_primary]), [['Jane Main', 'jane@byu.edu', 1]]);
  await owner.post(`/customers/${S.byu}/contacts`, { name: 'Bob Buyer', title: 'Buyer', email: 'BOB@byu.edu', phone: '801-555-0102' });
  await owner.post(`/customers/${S.byu}/contacts`, { name: 'Cara Coach', email: 'cara@byu.edu' });
  assert.strictEqual(await owner.post(`/customers/${S.byu}/contacts`, { name: '' }).then(r => r.status), 302);
  const k = contacts(S.byu);
  assert.deepStrictEqual(k.map(x => x.name), ['Jane Main', 'Bob Buyer', 'Cara Coach']);
  assert.strictEqual(k[1].email, 'bob@byu.edu');
  S.bob = k[1].id; S.cara = k[2].id; S.jane = k[0].id;
  const page = await owner.html(`/customers/${S.byu}`);
  assert.match(page, /<h1>BYU Bookstore<\/h1>/);
  assert.match(page, /People \(3\)/);
  assert.match(page, /Bob Buyer[\s\S]*Buyer[\s\S]*bob@byu\.edu/);
  // Editing the customer's main contact on the edit form updates that person.
  await owner.post(`/customers/${S.byu}`, { company: 'BYU Bookstore', name: 'Jane Main', email: 'jane.main@byu.edu', price_type: 'byu' });
  assert.strictEqual(contacts(S.byu)[0].email, 'jane.main@byu.edu');
  // Making Cara the main contact copies her into the customer record; the main contact can't be removed.
  await owner.post(`/customers/${S.byu}/contacts/${S.cara}/primary`);
  assert.deepStrictEqual(sql('SELECT name, email FROM customers WHERE id = ?', S.byu).map(c => [c.name, c.email])[0], ['Cara Coach', 'cara@byu.edu']);
  await owner.post(`/customers/${S.byu}/contacts/${S.cara}/delete`);
  assert.strictEqual(contacts(S.byu).length, 3);
});

test('quotes remember who ordered; lists show the company first', async () => {
  const r = await owner.post('/quotes', { customer_id: `${S.byu}:${S.bob}`, title: 'Bookstore tees' });
  S.q1 = Number(r.headers.get('location').split('/').pop());
  assert.strictEqual(sql('SELECT contact_id FROM quotes WHERE id = ?', S.q1)[0].contact_id, S.bob);
  let html = await owner.html(`/quotes/${S.q1}`);
  assert.match(html, /<option value="\d+" selected>Ordered by Bob Buyer<\/option>/);
  assert.match(html, /Podium conversation with Bob Buyer \(801-555-0102\)/, 'texts and emails go to the person who ordered');
  // Change who ordered.
  await owner.post(`/quotes/${S.q1}/contact`, { contact_id: String(S.jane) });
  assert.strictEqual(sql('SELECT contact_id FROM quotes WHERE id = ?', S.q1)[0].contact_id, S.jane);
  // Someone from another company can't be picked.
  const other = Number(sql("INSERT INTO customers (name) VALUES ('Zed Solo') RETURNING id")[0].id);
  await owner.post(`/quotes/${S.q1}/contact`, { contact_id: String(contacts(other)[0].id) });
  assert.strictEqual(sql('SELECT contact_id FROM quotes WHERE id = ?', S.q1)[0].contact_id, null);
  await owner.post(`/quotes/${S.q1}/contact`, { contact_id: String(S.bob) });
  // A plain customer id still works and uses the main contact.
  const r2 = await owner.post('/quotes', { customer_id: String(S.byu) });
  S.q2 = Number(r2.headers.get('location').split('/').pop());
  assert.strictEqual(sql('SELECT contact_id FROM quotes WHERE id = ?', S.q2)[0].contact_id, S.cara);
  html = await owner.html('/quotes');
  assert.match(html, /BYU Bookstore <span class="muted">· Bob Buyer<\/span>/);
  // New quote picker groups a company's people.
  html = await owner.html('/quotes/new');
  assert.match(html, /<optgroup label="BYU Bookstore">[\s\S]*BYU Bookstore · Bob Buyer \(Buyer\)/);
  // Customer list: company first, people listed, searchable by a person's name; sorted by company.
  sql("INSERT INTO customers (name, company) VALUES ('Al Apple', 'Acme Co')");
  html = await owner.html('/customers');
  assert.match(html, /<strong>Acme Co<\/strong>[\s\S]*<strong>BYU Bookstore<\/strong>[\s\S]*Cara Coach, Bob Buyer, Jane Main[\s\S]*<strong>Zed Solo<\/strong>/);
  html = await owner.html('/customers?q=Bob');
  assert.match(html, /BYU Bookstore/);
  assert.doesNotMatch(html, /Acme Co/);
  // Customer page: filter by person.
  html = await owner.html(`/customers/${S.byu}?person=${S.bob}`);
  assert.match(html, /Bookstore tees/);
  assert.match(html, /<th>Ordered by<\/th>/);
  html = await owner.html(`/customers/${S.byu}?person=${S.jane}`);
  assert.doesNotMatch(html, /Bookstore tees/);
});

test('merging a duplicate moves its people and orders, then archives it', async () => {
  await owner.post('/customers', { company: 'BYU bookstore', name: 'Dan Dup', email: 'dan@byu.edu' });
  const dup = sql("SELECT id FROM customers WHERE name = 'Dan Dup'")[0].id;
  // A person who is at both (same email) isn't duplicated.
  await owner.post(`/customers/${dup}/contacts`, { name: 'Bob B.', email: 'bob@byu.edu' });
  const qd = Number(sql("INSERT INTO quotes (number, customer_id, title, public_token, created_by) VALUES (5001, ?, 'Dan order', 'tokdan', 1) RETURNING id", dup)[0].id);
  const qb = Number(sql("INSERT INTO quotes (number, customer_id, title, public_token, created_by, contact_id) VALUES (5002, ?, 'Bob order', 'tokbob', 1, ?) RETURNING id", dup, contacts(dup)[1].id)[0].id);
  sql("INSERT INTO statements (customer_id, statement_date, token, data, total) VALUES (?, '2026-12-01', 'st1', '{}', 0)", dup);
  await owner.post(`/customers/${dup}/merge`, { into: String(S.byu) });
  assert.ok(sql('SELECT archived_at FROM customers WHERE id = ?', dup)[0].archived_at);
  assert.deepStrictEqual(sql('SELECT customer_id FROM quotes WHERE id IN (?, ?)', qd, qb).map(q => q.customer_id), [S.byu, S.byu]);
  assert.strictEqual(sql('SELECT customer_id FROM statements WHERE token = ?', 'st1')[0].customer_id, S.byu);
  const names = contacts(S.byu).map(k => k.name);
  assert.ok(names.includes('Dan Dup') && !names.includes('Bob B.'), names.join());
  assert.strictEqual(sql('SELECT contact_id FROM quotes WHERE id = ?', qb)[0].contact_id, S.bob, 'Bob\'s order is filed under the existing Bob');
  assert.strictEqual(sql('SELECT k.name FROM quotes q JOIN customer_contacts k ON k.id = q.contact_id WHERE q.id = ?', qd)[0].name, 'Dan Dup');
  // Only people who can archive may merge.
  await owner.post('/team', { name: 'Sal Sales', email: 'sal@x.com', password: 'password-12345', position: 'sales' });
  const sal = browser('198.51.100.40');
  await sal.post('/login', { email: 'sal@x.com', password: 'password-12345' });
  const z = sql("SELECT id FROM customers WHERE name = 'Zed Solo'")[0].id;
  await sal.post(`/customers/${z}/merge`, { into: String(S.byu) });
  assert.strictEqual(sql('SELECT archived_at FROM customers WHERE id = ?', z)[0].archived_at, null);
});

test('quote requests find the person at their company by email or phone', async () => {
  const form = async () => { const h = await (await fetch(B + '/request')).text(); return h.match(/name="ts" value="([^"]+)"/)[1]; };
  const ts = await form();
  await new Promise(r => setTimeout(r, 3200));
  const send = async (b, ip) => { const fd = new URLSearchParams({ ts, details: 'Need 48 shirts', ...b });
    return fetch(B + '/request', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: B, 'x-forwarded-for': ip }, body: fd.toString() }); };
  await send({ name: 'Bob Buyer', email: 'Bob@BYU.edu' }, '203.0.113.71');
  let q = sql("SELECT * FROM quotes WHERE status = 'request' ORDER BY id DESC LIMIT 1")[0];
  assert.deepStrictEqual([q.customer_id, q.contact_id], [S.byu, S.bob]);
  await send({ name: 'Cara', phone: '(801) 555-0102' }, '203.0.113.72');
  q = sql("SELECT * FROM quotes WHERE status = 'request' ORDER BY id DESC LIMIT 1")[0];
  assert.deepStrictEqual([q.customer_id, q.contact_id], [S.byu, S.bob], 'phone match');
  // A new person naming an existing company becomes their own customer, with a note to merge.
  await send({ name: 'Newt New', email: 'newt@byu.edu', company: 'BYU Bookstore' }, '203.0.113.73');
  q = sql("SELECT * FROM quotes WHERE status = 'request' ORDER BY id DESC LIMIT 1")[0];
  assert.notStrictEqual(q.customer_id, S.byu);
  assert.match(sql("SELECT detail FROM events WHERE quote_id = ? AND action = 'Check the customer'", q.id)[0].detail, /Newt New named BYU Bookstore, which is already a customer/);
});

test('suggestions while typing: people with their company, companies, order numbers', async () => {
  const j = async (u, who = owner) => (await who.get(u)).json();
  assert.deepStrictEqual((await j('/search/suggest?q=b')).items, [], 'needs 2 letters');
  let r = await j('/search/suggest?q=bo');
  const bob = r.items.find(i => i.label === 'Bob Buyer');
  assert.deepStrictEqual([bob.type, bob.company, bob.url, bob.value], ['person', 'BYU Bookstore', `/customers/${S.byu}`, `${S.byu}:${S.bob}`]);
  assert.ok(r.items.some(i => i.type === 'company' && i.label === 'BYU Bookstore'), 'company by name');
  assert.ok(r.items.some(i => i.type === 'order' && i.detail === 'Bookstore tees'), 'orders by title');
  r = await j('/search/suggest?q=801-555-0102');
  assert.strictEqual(r.items[0].label, 'Bob Buyer', 'by phone');
  r = await j('/search/suggest?q=bo&only=customers');
  assert.ok(!r.items.some(i => i.type === 'order'));
  // Archived customers don't show; production staff (no customer access) get no people.
  assert.ok(!(await j('/search/suggest?q=Dan')).items.some(i => i.label === 'Dan Dup' && i.url === `/customers/${sql("SELECT id FROM customers WHERE name = 'Dan Dup'")[0].id}`));
  await owner.post('/team', { name: 'Pete Press', email: 'pete@x.com', password: 'password-12345', position: 'production' });
  const pete = browser('198.51.100.41');
  await pete.post('/login', { email: 'pete@x.com', password: 'password-12345' });
  r = await j('/search/suggest?q=bo', pete);
  assert.ok(!r.items.some(i => i.type !== 'order'));
  assert.strictEqual((await fetch(B + '/search/suggest?q=bo', { redirect: 'manual' })).status, 302, 'sign-in needed');
  // The pages have the boxes.
  assert.match(await owner.html('/quotes/new'), /data-suggest="customer" data-suggest-target="#custpick"/);
  assert.match(await owner.html('/customers'), /data-suggest="go"/);
});

test('find duplicates: same company name, email or phone; merge many at once, keeping every person', async () => {
  const add = (name, company, email, phone, type = 'retail') => Number(sql('INSERT INTO customers (name, company, email, phone, price_type) VALUES (?, ?, ?, ?, ?) RETURNING id', name, company, email, phone, type)[0].id);
  const a = add('Dr. Tanner', 'Timp Dental', 'tanner@timp.com', '801-555-0201');
  const b = add('Sue Front Desk', 'TIMP DENTAL, INC.', 'sue@timp.com', null);
  const c = add('Dr. Tanner', 'Timp Dental LLC', 'tanner@timp.com', null, 'wholesale');
  const e1 = add('Gary Golf', null, 'gary@golf.com', null), e2 = add('Gary G.', 'Gary Golf Co', 'GARY@golf.com', null);
  const p1 = add('Pat One', 'Alpine School', null, '(801) 555-9999'), p2 = add('Pat Two', 'Alpine District Office', null, '801.555.9999');
  sql("INSERT INTO quotes (number, customer_id, title, public_token, created_by) VALUES (6001, ?, 'Cleaning shirts', 'tokd1', 1), (6002, ?, 'Front desk polos', 'tokd2', 1)", b, c);
  const html = await owner.html('/customers/duplicates');
  assert.match(html, /<h2[^>]*>Timp Dental/i);
  for (const id of [a, b, c, e1, e2, p1, p2]) assert.match(html, new RegExp(`value="${id}"`));
  assert.match(html, /only the phone matches/, 'phone-only groups are flagged and not pre-ticked');
  assert.match(html, /different price types/);
  // The one with the most orders is kept by default; merge the Timp Dental group into it.
  const g = html.match(/name="keep_(\d+)" value="(\d+)" checked[^>]*aria-label="Keep Timp/i);
  assert.ok(g, 'a keep radio for the Timp group');
  const [, n, keep] = g;
  const others = [a, b, c].filter(id => id !== Number(keep));
  await owner.post('/customers/duplicates/merge', new URLSearchParams([[`keep_${n}`, keep], ...others.map(id => [`merge_${n}`, String(id)])]).toString().split('&').reduce((o, kv) => { const [k, v] = kv.split('=').map(decodeURIComponent); (o[k] = o[k] ? [].concat(o[k], v) : v); return o; }, {}));
  for (const id of others) assert.ok(sql('SELECT archived_at FROM customers WHERE id = ?', id)[0].archived_at);
  const people = sql('SELECT name, email FROM customer_contacts WHERE customer_id = ? ORDER BY name', Number(keep)).map(k => k.name);
  assert.deepStrictEqual(people, ['Dr. Tanner', 'Sue Front Desk'], 'both people kept, the repeated Dr. Tanner once');
  assert.strictEqual(sql('SELECT COUNT(*) n FROM quotes WHERE number IN (6001, 6002) AND customer_id = ?', Number(keep))[0].n, 2);
  assert.match(sql('SELECT notes FROM customers WHERE id = ?', Number(keep))[0].notes, /Merged from/);
  // Picking customers by hand from the list: they form one group.
  const pickedHtml = await owner.html(`/customers/duplicates?ids=${p1},${p2}`);
  assert.match(pickedHtml, /The customers you picked/);
  assert.match(pickedHtml, new RegExp(`name="merge_0" value="${p2}" checked`));
  // Only people who can archive.
  const sal = browser('198.51.100.40');
  await sal.post('/login', { email: 'sal@x.com', password: 'password-12345' });
  assert.strictEqual((await sal.get('/customers/duplicates')).status, 403);
  await sal.post('/customers/duplicates/merge', { keep_0: String(p1), merge_0: String(p2) });
  assert.strictEqual(sql('SELECT archived_at FROM customers WHERE id = ?', p2)[0].archived_at, null);
});

test('quote form: quantity must be a number of pieces; texting needs a phone number', async () => {
  const h = await (await fetch(B + '/request')).text();
  const ts = h.match(/name="ts" value="([^"]+)"/)[1];
  assert.match(h, /Signs \/ banners/);
  assert.doesNotMatch(h, /Team or company store/);
  await new Promise(r => setTimeout(r, 3200));
  const send = b => fetch(B + '/request', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: B, 'x-forwarded-for': '203.0.113.90' },
    body: new URLSearchParams({ ts, name: 'Quinn Q', email: 'quinn@example.com', details: 'Shirts', ...b }).toString() }).then(r => r.text());
  assert.match(await send({ quantity: '-5 lots' }), /Enter how many pieces you need/);
  assert.match(await send({ quantity: 'lots' }), /Enter how many pieces you need/);
  assert.match(await send({ quantity: '48', contact: 'Text' }), /Add your phone number so we can text or call you/);
  assert.match(await send({ quantity: 'about 50', contact: 'Email' }), /Thanks|thank you|got it/i);
});
