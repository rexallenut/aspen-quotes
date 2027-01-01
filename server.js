// Shop quoting app - prototype.
// Run with: npm start   (then open http://localhost:3000)
const express = require('express');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const multer = require('multer');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { db, getSetting, setSetting, logEvent, fixFileName, DATA_DIR } = require('./db');
const twoFactor = require('./lib/twofactor')({ db, getSetting, setSetting });
const Sms = require('./lib/sms');
const Pricing = require('./pricing');
const PRICE_SHEETS = require('./price_sheets');

const PORT = Number(process.env.PORT) || 3000;
const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(__dirname, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const app = express();
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.set('trust proxy', 1);
// Exact web addresses only: /Backups or /backups/ must not slip past the permission rules.
app.set('case sensitive routing', true);
app.set('strict routing', true);
app.disable('x-powered-by');
// Only the public request form may be shown inside another website. Everything else refuses,
// which stops other sites from tricking staff into clicking buttons inside a hidden frame.
app.use((req, res, next) => {
  if (req.path !== '/request/embed') { res.setHeader('X-Frame-Options', 'SAMEORIGIN'); res.setHeader('Content-Security-Policy', "frame-ancestors 'self'"); }
  next();
});
// Safe defaults so any page (including error pages) can always render.
Object.assign(app.locals, {
  user: null, flash: null, path: '', logoUrl: null, shop: { name: 'Quote App', email: '', phone: '', address: '', terms: '' },
  money: n => '$' + (Number(n) || 0).toFixed(2), fmtDate: s => s || '', STATUS_LABELS: {}, PRICE_TYPES: [], typeName: t => t,
  safeJson: v => JSON.stringify(v).replace(/</g, '\\u003c'),
  can: () => false, POSITIONS: [], positionName: p => p || ''
});

// ---------- helpers ----------
function getSessionSecret() {
  let s = getSetting('sessionSecret');
  if (!s) { s = crypto.randomBytes(32).toString('hex'); setSetting('sessionSecret', s); }
  return s;
}
const TYPE_IDS = Pricing.PRICE_TYPES.map(t => t.id);
const validType = t => (TYPE_IDS.includes(t) ? t : 'retail');
const typeName = t => (Pricing.PRICE_TYPES.find(x => x.id === t) || { name: t }).name;
function pricingConfig(type) {
  type = validType(type);
  return getSetting(`pricing_${type}`) || PRICE_SHEETS[type];
}
// One-time price sheet fixes (16.11): the saved copies the Pricing page edits get the same corrections as the defaults,
// cell by cell, only where a cell still has the old value. Logged in the activity log.
(function priceFixes() {
  if (getSetting('priceFixes20261231')) return;
  const { apply } = require('./lib/pricefixes');
  const all = [];
  for (const type of ['retail', 'wholesale', 'byu']) {
    const saved = getSetting(`pricing_${type}`);
    if (!saved) continue;                      // not edited yet: uses the (fixed) defaults
    const done = apply(type, saved);
    if (done.length) { setSetting(`pricing_${type}`, saved); all.push(...done.map(d => `${type}: ${d}`)); }
  }
  setSetting('priceFixes20261231', { at: new Date().toISOString(), changed: all });
  if (all.length) logEvent(null, 'System', 'Price sheet fixes', all.join('; '), null);
})();
function shopInfo() {
  const s = getSetting('shop', { name: 'Your Shop', email: '', phone: '', address: '', defaultTaxRate: 0, terms: '' });
  if (s.logo === undefined) s.logo = ''; // '' = no logo, otherwise an uploaded file in uploads
  return s;
}
const money = n => '$' + (Number(n) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
function fmtDate(s) {
  if (!s) return '';
  const d = new Date(s.includes('T') ? s : s.replace(' ', 'T') + 'Z');
  return isNaN(d) ? s : d.toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
}
const STATUS_LABELS = { request: 'New request', draft: 'Draft', sent: 'Sent', changes_requested: 'Changes requested', approved: 'Approved' };
const JOB_STATUSES = { new: 'New: needs ordering', ordered: 'Blanks ordered', partial_received: 'Partially received', received: 'Blanks received',
  screens_burned: 'Screens burned', ready: 'Ready to print', in_production: 'In production', partial_complete: 'Partially complete',
  issue: 'Production issue', dept_done: 'Part done, waiting on another department', complete: 'Complete' };
const STAGE_LABELS = { quote: 'Quote', job: 'Job', invoice: 'Invoice' };
// Local calendar date (YYYY-MM-DD) on this computer.
function localDate(d = new Date()) {
  const z = new Date(d.getTime() - d.getTimezoneOffset() * 60000);
  return z.toISOString().slice(0, 10);
}
function addDays(ymd, n) {
  const d = new Date(ymd + 'T12:00:00'); d.setDate(d.getDate() + n); return localDate(d);
}
function fmtDay(ymd) {
  if (!ymd) return '';
  const d = new Date(ymd + 'T12:00:00');
  return isNaN(d) ? ymd : d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
}
// In-app notifications. Sends one to each listed user (skipping duplicates, inactive users, and the person who did it).
function notify(userIds, message, link, exceptUserId) {
  const ids = [...new Set(userIds.filter(Boolean).map(Number))].filter(id => id !== exceptUserId);
  for (const id of ids) {
    const u = db.prepare('SELECT active FROM users WHERE id = ?').get(id);
    if (u && u.active) db.prepare('INSERT INTO notifications (user_id, message, link) VALUES (?, ?, ?)').run(id, message, link || null);
  }
}
const ownerIds = () => db.prepare("SELECT id FROM users WHERE position IN ('owner', 'manager') AND active = 1").all().map(r => r.id);
function watchersOf(q) { return [...ownerIds(), q.created_by, q.assigned_to]; }
const safeJson = v => JSON.stringify(v).replace(/</g, '\\u003c');
const userCount = () => db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
const clientIp = req => req.ip || '';

function flash(req, type, msg) { req.session.flash = { type, msg }; }
function back(req, res, fallback) { res.redirect(req.get('Referer') || fallback || '/'); }

// ---------- middleware ----------
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(self)');
  if (req.secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  next();
});
// The hosting service checks this address to know the app is running.
// Public AI connection (lib/ai.js). Registered here, before sessions and the same-site check, so it never
// reads or sets a sign-in cookie; the handler is filled in once the modules load.
const lateHandlers = {};
// Did the last upload go through completely? (see lib/selfcheck.js)
const UPLOAD_CHECK = require('./lib/selfcheck')(__dirname);
app.locals.uploadCheck = UPLOAD_CHECK;
app.all('/mcp', (req, res, next) => (lateHandlers.mcp ? lateHandlers.mcp(req, res, next) : next()));
// Stripe's payment notifications for webstores (lib/stores.js): needs the raw, unparsed body to check Stripe's signature.
app.post('/stripe/webhook', (req, res, next) => (lateHandlers.stripeWebhook ? lateHandlers.stripeWebhook(req, res, next) : res.sendStatus(503)));
// North's webhook: the address given to North may be the base (/pay/north, North adds /transaction) or the full one.
app.post(['/pay/north', '/pay/north/transaction', '/pay/north/transaction/transaction'], (req, res, next) => (lateHandlers.northWebhook ? lateHandlers.northWebhook(req, res, next) : res.sendStatus(503)));
// Team webstores live on their own address (shop.aspenbrandworks.com/<store>). On that address, every page is a
// store page: shop.…/mapletonsoccer is served as /shop/mapletonsoccer, and staff pages simply don't exist there.
// The public website lives on its own address too (SITE_HOSTS, default aspenbrandworks.com and www): every page there
// is a website page (aspenbrandworks.com/p/… is /site/p/…), plus the quote request form and the texting terms.
const SITE_HOSTS = String(process.env.SITE_HOSTS || 'aspenbrandworks.com,www.aspenbrandworks.com').toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
app.use((req, res, next) => {
  const host = String(req.hostname || '').toLowerCase();
  if (/^shop\./i.test(host) && !/^\/(static|shop|healthz|stripe|logo)(\/|$)/.test(req.path)) req.url = '/shop' + (req.url === '/' ? '' : req.url);
  else if (SITE_HOSTS.includes(host)) {
    req.siteHost = true;
    if (!/^\/(static|site|healthz|stripe|logo|request|sms)(\/|$)/.test(req.path)) req.url = '/site' + (req.url === '/' ? '' : req.url);
  }
  next();
});
app.get('/healthz', (req, res) => { try { db.prepare('SELECT 1').get(); res.type('text').send('ok'); } catch { res.status(500).type('text').send('database error'); } });
app.use('/static', express.static(path.join(__dirname, 'public'), { maxAge: '1h' }));
// Install on phones ("Add to Home Screen"): the app description and a small background helper.
app.get('/manifest.webmanifest', (req, res) => {
  const name = (shopInfo().name || 'Quotes').slice(0, 45);
  res.type('application/manifest+json').set('Cache-Control', 'no-cache').send(JSON.stringify({
    name, short_name: name.split(' ')[0].slice(0, 12), id: '/', start_url: '/dashboard', scope: '/', display: 'standalone',
    background_color: '#ffffff', theme_color: '#16202e', description: `${name}: quotes, jobs and production`,
    icons: [
      { src: '/static/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/static/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/static/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }
    ],
    shortcuts: [
      { name: 'Calendar', url: '/calendar' }, { name: 'Jobs', url: '/jobs' }, { name: 'Time clock', url: '/time' }
    ]
  }));
});
app.get('/sw.js', (req, res) => {
  res.type('application/javascript').set('Cache-Control', 'no-cache').sendFile(path.join(__dirname, 'public', 'sw.js'));
});
app.get('/logo', (req, res) => {
  const logo = shopInfo().logo;
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (!logo || !/^logo-[a-f0-9]+\.(png|jpg|webp|gif)$/.test(logo)) return res.sendStatus(404);
  res.sendFile(path.join(UPLOAD_DIR, logo));
});
app.get('/static/js/pricing.js', (req, res) => res.sendFile(path.join(__dirname, 'pricing.js')));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));
// Online (NODE_ENV=production) the app is only reachable over https, so cookies are marked secure.
const IS_PROD = process.env.NODE_ENV === 'production';
// Which version is running: package version plus the GitHub commit Render deployed (shown at the bottom of Admin pages).
const APP_VERSION = require('./package.json').version + (process.env.RENDER_GIT_COMMIT ? ' (' + process.env.RENDER_GIT_COMMIT.slice(0, 7) + ')' : '');
app.locals.APP_VERSION = APP_VERSION;
const sessionStore = require('./lib/sessionStore')(session, db);
app.use(session({
  name: 'shopq.sid',
  secret: process.env.SESSION_SECRET || getSessionSecret(),
  store: sessionStore,
  resave: false,
  saveUninitialized: false,
  rolling: true,                       // stay signed in while you're using it; sign out after 12 idle hours
  cookie: { httpOnly: true, sameSite: 'lax', secure: IS_PROD || process.env.COOKIE_SECURE === '1', maxAge: 12 * 60 * 60 * 1000 }
}));

// Basic protection against other websites submitting forms to this app.
app.use((req, res, next) => {
  if (req.method === 'POST' && req.headers.origin) {
    try {
      if (new URL(req.headers.origin).host !== req.headers.host) return res.status(403).send('Blocked: request came from another site.');
    } catch { return res.status(403).send('Blocked.'); }
  }
  next();
});

app.use((req, res, next) => {
  res.locals.user = null;
  if (req.session.userId) {
    const u = db.prepare('SELECT id, name, email, role, position, department_id, active FROM users WHERE id = ?').get(req.session.userId);
    if (u && u.active) { req.user = u; res.locals.user = u; }
    else delete req.session.userId;
  }
  // 2-step sign-in: a session that moved away from the shop is asked for a code (see lib/twofactorRoutes.js).
  if (req.user && ctx.roamingCheck) return ctx.roamingCheck(req, res, () => ctx.setupGate(req, res, () => afterUser(req, res, next)));
  afterUser(req, res, next);
});
function afterUser(req, res, next) {
  res.locals.shop = shopInfo();
  res.locals.logoUrl = res.locals.shop.logo ? `/logo?v=${encodeURIComponent(res.locals.shop.logo)}` : null;
  res.locals.money = money;
  res.locals.payName = require('./lib/payments').name();
  res.locals.fmtDate = fmtDate;
  res.locals.STATUS_LABELS = STATUS_LABELS;
  res.locals.safeJson = safeJson;
  res.locals.PRICE_TYPES = Pricing.PRICE_TYPES;
  res.locals.typeName = typeName;
  res.locals.JOB_STATUSES = JOB_STATUSES;
  res.locals.BLANK_LABELS = [['new', 'Needs ordering'], ['ordered', 'Ordered'], ['partial_received', 'Partially received'], ['received', 'All received']];
  res.locals.STAGE_LABELS = STAGE_LABELS;
  res.locals.fmtDay = fmtDay;
  res.locals.today = localDate();
  res.locals.unread = 0;
  res.locals.clockedIn = null;
  res.locals.locAsk = ctx.locSettings ? ctx.locSettings().ask : 'phones';
  if (req.user) {
    res.locals.unread = db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL').get(req.user.id).n;
    res.locals.clockedIn = db.prepare('SELECT * FROM time_entries WHERE user_id = ? AND clock_out IS NULL ORDER BY id DESC LIMIT 1').get(req.user.id) || null;
    res.locals.shopClock = ctx.pinClockOn ? ctx.pinClockOn(req) : false;
    // For the Webstores drop-down in the menu (shown only to people who can run stores): open ones first.
    res.locals.menuStores = () => db.prepare(`SELECT s.id, s.title, s.status, s.closes_on, s.job_id, c.company, c.name AS cname FROM stores s JOIN customers c ON c.id = s.customer_id
      ORDER BY CASE WHEN s.status = 'open' AND (s.closes_on IS NULL OR s.closes_on >= ?) THEN 0 WHEN s.status = 'draft' THEN 1 ELSE 2 END, s.updated_at DESC LIMIT 15`).all(res.locals.today);
  }
  res.locals.flash = req.session.flash || null;
  res.locals.path = req.path;
  delete req.session.flash;
  next();
}

// First run: create the owner account before anything else.
app.use((req, res, next) => {
  if (req.path.startsWith('/static') || req.path === '/setup') return next();
  if (userCount() === 0) return res.redirect('/setup');
  next();
});

const Perm = require('./lib/permissions')(app, { db, getSetting, setSetting });

function requireLogin(req, res, next) {
  if (!req.user) { req.session.returnTo = req.originalUrl; return res.redirect('/login'); }
  next();
}
function requireOwner(req, res, next) {
  // Login check only; routes use requirePerm(...) below for the actual permission.
  if (!req.user) return res.redirect('/login');
  next();
}
// A second, independent check for the most sensitive pages, so one rulebook mistake can't open them.
const requirePerm = (...perms) => (req, res, next) => {
  if (!req.user) return res.redirect('/login');
  const ok = perms.some(p => (p === '__owner' ? req.user.position === 'owner' : req.can(p)));
  if (ok) return next();
  res.status(403).render('error', { title: 'Not available for your position', message: 'Your position doesn\'t have access to this.' });
};

// ---------- setup & login ----------
app.get('/setup', (req, res) => {
  if (userCount() > 0) return res.redirect('/login');
  res.render('setup', { title: 'Set up your shop', error: null, form: {}, needToken: Boolean(process.env.SETUP_TOKEN) });
});
app.post('/setup', (req, res) => {
  if (userCount() > 0) return res.redirect('/login');
  // Online, the first-run page also asks for the SETUP_TOKEN from the host's settings, so a stranger can't claim the shop first.
  const need = process.env.SETUP_TOKEN;
  if (need) {
    const got = Buffer.from(String(req.body.setup_token || '').trim()), want = Buffer.from(need);
    if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) {
      return res.status(403).render('setup', { title: 'Set up your shop', error: 'That setup code isn\'t right. Copy SETUP_TOKEN from the Environment page in Render.', form: req.body, needToken: true });
    }
  }
  const { shop_name, name, email, password } = req.body;
  const error = !shop_name || !name || !email ? 'Fill in every field.' : (!password || password.length < 10 ? 'Use a password of at least 10 characters.' : null);
  if (error) return res.render('setup', { title: 'Set up your shop', error, form: req.body, needToken: Boolean(need) });
  setSetting('shop', { ...shopInfo(), name: shop_name.trim() });
  for (const t of TYPE_IDS) if (!getSetting(`pricing_${t}`)) setSetting(`pricing_${t}`, PRICE_SHEETS[t]);
  const r = db.prepare('INSERT INTO users (name, email, password_hash, role, position) VALUES (?, ?, ?, ?, ?)')
    .run(name.trim(), email.trim(), bcrypt.hashSync(password, 12), 'owner', 'owner');
  req.session.regenerate(() => { req.session.userId = Number(r.lastInsertRowid); req.session.via = 'setup'; res.redirect('/dashboard'); });
});

// Wrong passwords are limited per account from each internet address (5 per 15 min) and per address overall (30).
// Everyone in the shop shares one address, so one person's typos shouldn't lock out the others.
const loginAttempts = new Map(); // key -> {count, first}
const WINDOW = 15 * 60 * 1000;
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password-' + Date.now(), 12);
const over = (key, max) => { const r = loginAttempts.get(key); return r && r.count >= max && Date.now() - r.first < WINDOW; };
const bump = key => { const r = loginAttempts.get(key); const n = r && Date.now() - r.first < WINDOW ? r : { count: 0, first: Date.now() }; n.count++; loginAttempts.set(key, n); };
setInterval(() => { for (const [k, r] of loginAttempts) if (Date.now() - r.first > WINDOW) loginAttempts.delete(k); }, WINDOW).unref();
app.get('/login', (req, res) => {
  if (req.user) return res.redirect('/dashboard');
  res.render('login', { title: 'Sign in', error: null, email: '' });
});
app.post('/login', (req, res) => {
  const ip = clientIp(req);
  const email = String(req.body.email || '').trim();
  const acct = 'acct:' + email.toLowerCase() + '|' + ip, addr = 'ip:' + ip;
  if (over(acct, 5) || over(addr, 30)) {
    return res.status(429).render('login', { title: 'Sign in', error: 'Too many attempts. Wait 15 minutes and try again.', email });
  }
  const u = db.prepare('SELECT * FROM users WHERE email = ? COLLATE NOCASE').get(email);
  const pwOk = bcrypt.compareSync(String(req.body.password || ''), u ? u.password_hash : DUMMY_HASH); // same time either way
  if (!u || !u.active || !pwOk) {
    bump(acct); bump(addr);
    return res.status(401).render('login', { title: 'Sign in', error: 'That email and password don\'t match an active account.', email });
  }
  loginAttempts.delete(acct);
  const returnTo = req.session.returnTo;
  if (twoFactor.needed(req, u)) {
    // A brand-new employee with no way to get a code: let the very first sign-in through, then make them set one up.
    if (!ctx.firstSigninGrace(u)) return ctx.startTwoFactor(req, res, u, returnTo);
    return req.session.regenerate(() => {
      req.session.userId = u.id; req.session.via = 'first'; req.session.mustSetup2fa = true;
      ctx.markSignedIn(u.id);
      logEvent(null, u.name, 'First sign-in (code skipped once)', '', ip);
      res.redirect('/account#twostep');
    });
  }
  const via = twoFactor.atShop(req) ? 'shop' : (twoFactor.settings().enforce ? 'device' : 'password');
  ctx.markSignedIn(u.id);
  req.session.regenerate(() => {
    req.session.userId = u.id; req.session.via = via;
    res.redirect(returnTo && returnTo.startsWith('/') && !returnTo.startsWith('//') ? returnTo : '/dashboard');
  });
});
// Public page describing the sign-in code texts (Twilio's toll-free verification asks for an opt-in and privacy link).
app.get('/sms', (req, res) => res.set('Cache-Control', 'public, max-age=600').render('sms_terms', { shop: shopInfo() }));
app.post('/logout', (req, res) => req.session.destroy(() => res.redirect('/login')));

app.get('/', (req, res) => res.redirect(req.user ? '/dashboard' : '/login'));

// ---------- account & team ----------
app.get('/account', requireLogin, (req, res) => res.render('account', { title: 'My account', error: null, hasClockPin: ctx.hasClockPin(req.user.id), ...ctx.accountExtras(req) }));
app.post('/account/password', requireLogin, (req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  const { current, next: nextPw } = req.body;
  if (!bcrypt.compareSync(String(current || ''), u.password_hash)) return res.render('account', { title: 'My account', error: 'Current password is wrong.', hasClockPin: ctx.hasClockPin(req.user.id), ...ctx.accountExtras(req) });
  if (!nextPw || nextPw.length < 10) return res.render('account', { title: 'My account', error: 'New password must be at least 10 characters.', ...ctx.accountExtras(req) });
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(bcrypt.hashSync(nextPw, 12), u.id);
  sessionStore.destroyForUser(u.id);                    // sign out everywhere else
  const via = req.session.via;
  req.session.regenerate(() => {
    req.session.userId = u.id; req.session.via = via;
    flash(req, 'ok', 'Password changed. Any other devices were signed out.');
    res.redirect('/account');
  });
});

app.get('/team', requireLogin, requirePerm('manage_team'), (req, res) => {
  const users = db.prepare('SELECT id, name, email, role, position, active, created_at, department_id, hourly_rate, sms_phone, (clock_pin IS NOT NULL) AS clock_pin FROM users ORDER BY active DESC, name').all();
  const departments = db.prepare('SELECT * FROM departments ORDER BY active DESC, name').all();
  res.render('team', { title: 'Team', users, departments, passShown: ctx.takePassShown ? ctx.takePassShown(req) : null, error: null, ...teamExtras() });
});
function teamExtras() {
  const methods = new Map();
  for (const t of TYPE_IDS) for (const m of pricingConfig(t).methods) if (!methods.has(m.id)) methods.set(m.id, m.name);
  methods.set('promo-product', 'Promo products (flat-price items)');
  return { methods: [...methods].map(([id, name]) => ({ id, name })), methodMap: ctx.methodCalendarMap(), smsReady: Sms.ready(), maskPhone: Sms.mask };
}
app.post('/team', requireLogin, requirePerm('manage_team'), (req, res) => {
  const { name, email, password } = req.body;
  const users = () => db.prepare('SELECT id, name, email, role, position, active, created_at, department_id, hourly_rate, sms_phone, (clock_pin IS NOT NULL) AS clock_pin FROM users ORDER BY active DESC, name').all();
  const departments = db.prepare('SELECT * FROM departments ORDER BY active DESC, name').all();
  if (!name || !email) return res.render('team', { title: 'Team', users: users(), departments, ...teamExtras(), error: 'Name and email are required.' });
  if (!password || password.length < 10) return res.render('team', { title: 'Team', users: users(), departments, ...teamExtras(), error: 'Temporary password must be at least 10 characters.' });
  // Optional mobile number for text-message sign-in codes, typed in by the owner or manager.
  const rawPhone = String(req.body.sms_phone || '').trim(), phone = rawPhone ? Sms.normalize(rawPhone) : null;
  if (rawPhone && !phone) return res.render('team', { title: 'Team', users: users(), departments, ...teamExtras(), error: 'The mobile number needs to be a 10-digit US or Canada number.' });
  let newId;
  try {
    const rate = Number(req.body.hourly_rate);
    let position = Perm.validPosition(req.body.position);
    if (position === 'owner' && req.user.position !== 'owner') position = 'manager';   // only owners can create owners
    newId = Number(db.prepare('INSERT INTO users (name, email, password_hash, role, position, department_id, hourly_rate, sms_phone) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(name.trim(), email.trim(), bcrypt.hashSync(password, 12), position === 'owner' ? 'owner' : 'staff', position,
        Number(req.body.department_id) || null, Number.isFinite(rate) && rate > 0 ? rate : null, phone).lastInsertRowid);
  } catch {
    return res.render('team', { title: 'Team', users: users(), departments, ...teamExtras(), error: 'An account with that email already exists.' });
  }
  if (phone) ctx.smsPhoneSet(req, { id: newId, name: name.trim() }, phone);
  flash(req, 'ok', `Added ${name}. Give them their temporary password and ask them to change it under My account.${phone ? ` Their sign-in codes will be texted to ${Sms.mask(phone)}.` : ''}`);
  res.redirect('/team');
});
app.post('/team/:id/toggle', requireLogin, requirePerm('manage_team'), (req, res) => {
  const id = Number(req.params.id);
  if (id === req.user.id) { flash(req, 'err', 'You can\'t turn off your own account.'); return res.redirect('/team'); }
  const tgt = db.prepare('SELECT position FROM users WHERE id = ?').get(id);
  if (tgt && tgt.position === 'owner' && req.user.position !== 'owner') { flash(req, 'err', 'Only an owner can change an owner\'s account.'); return res.redirect('/team'); }
  db.prepare('UPDATE users SET active = 1 - active WHERE id = ?').run(id);
  // Someone who leaves: their texting number is removed (the texting terms page promises this).
  db.prepare('UPDATE users SET sms_phone = NULL WHERE id = ? AND active = 0').run(id);
  sessionStore.destroyForUser(id);
  res.redirect('/team');
});
app.post('/team/:id/details', requireLogin, requirePerm('manage_team'), (req, res) => {
  const id = Number(req.params.id), rate = Number(req.body.hourly_rate);
  const target = db.prepare('SELECT position FROM users WHERE id = ?').get(id);
  if (!target) return res.redirect('/team');
  if (target.position === 'owner' && req.user.position !== 'owner') { flash(req, 'err', 'Only an owner can change an owner\'s account.'); return res.redirect('/team'); }
  let position = Perm.validPosition(req.body.position);
  if (position === 'owner' && req.user.position !== 'owner') { flash(req, 'err', 'Only an owner can make someone an owner.'); return res.redirect('/team'); }
  if (id === req.user.id && position !== req.user.position) { flash(req, 'err', 'You can\'t change your own position. Ask an owner.'); return res.redirect('/team'); }
  if (target.position === 'owner' && position !== 'owner' && db.prepare("SELECT COUNT(*) AS n FROM users WHERE position = 'owner' AND active = 1").get().n <= 1) {
    flash(req, 'err', 'There must always be at least one owner.'); return res.redirect('/team');
  }
  db.prepare('UPDATE users SET department_id = ?, hourly_rate = ?, position = ?, role = ? WHERE id = ?')
    .run(Number(req.body.department_id) || null, Number.isFinite(rate) && rate > 0 ? rate : null, position, position === 'owner' ? 'owner' : 'staff', id);
  flash(req, 'ok', 'Saved.');
  res.redirect('/team');
});
app.post('/departments', requireLogin, requirePerm('manage_team'), (req, res) => {
  const name = String(req.body.name || '').trim();
  if (name) { try { db.prepare('INSERT INTO departments (name, production) VALUES (?, ?)').run(name, req.body.production ? 1 : 0); } catch { flash(req, 'err', 'That department already exists.'); } }
  res.redirect('/team#departments');
});
// Which production calendar each decoration method goes on when a quote becomes a job.
app.post('/departments/methods', requireLogin, requirePerm('manage_team'), (req, res) => {
  const map = {};
  for (const [k, v] of Object.entries(req.body)) if (k.startsWith('m_') && Number(v)) map[k.slice(2)] = Number(v);
  setSetting('methodCalendars', map);
  flash(req, 'ok', 'Calendar matching saved. It applies to quotes converted to jobs from now on.');
  res.redirect('/team#calendars');
});
app.post('/departments/:id', requireLogin, requirePerm('manage_team'), (req, res) => {
  const name = String(req.body.name || '').trim();
  try { if (name) db.prepare('UPDATE departments SET name = ?, active = ?, production = ? WHERE id = ?').run(name, req.body.active ? 1 : 0, req.body.production ? 1 : 0, Number(req.params.id)); }
  catch { flash(req, 'err', 'That name is already used.'); }
  res.redirect('/team#departments');
});
app.post('/team/:id/reset', requireLogin, requirePerm('manage_team'), (req, res) => {
  const pw = String(req.body.password || '');
  if (pw.length < 10) { flash(req, 'err', 'Temporary password must be at least 10 characters.'); return res.redirect('/team'); }
  const tgt = db.prepare('SELECT position FROM users WHERE id = ?').get(Number(req.params.id));
  if (tgt && tgt.position === 'owner' && req.user.position !== 'owner') { flash(req, 'err', 'Only an owner can reset an owner\'s password.'); return res.redirect('/team'); }
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(bcrypt.hashSync(pw, 12), Number(req.params.id));
  sessionStore.destroyForUser(Number(req.params.id));
  twoFactor.forgetDevices(Number(req.params.id));
  flash(req, 'ok', 'Password reset.');
  res.redirect('/team');
});

// ---------- settings & pricing ----------
app.get('/settings', requireLogin, requirePerm('manage_settings'), (req, res) => res.render('settings', { title: 'Shop settings' }));
const LOGO_TYPES = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif' };
const logoUpload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (req, file, cb) => cb(null, 'logo-' + crypto.randomBytes(8).toString('hex') + LOGO_TYPES[file.mimetype])
  }),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => cb(null, Boolean(LOGO_TYPES[file.mimetype]))
});
app.post('/settings', requireLogin, requirePerm('manage_settings'), (req, res) => {
  logoUpload.single('logo')(req, res, err => {
    if (err) { flash(req, 'err', err.code === 'LIMIT_FILE_SIZE' ? 'Logo must be under 5 MB.' : 'Logo upload failed. Use a PNG, JPG, WEBP or GIF.'); return res.redirect('/settings'); }
    const b = req.body;
    const old = shopInfo();
    let logo = old.logo;
    if (req.file) logo = req.file.filename;
    else if (b.logo_action === 'none') logo = '';
    if (logo !== old.logo && old.logo) fs.rm(path.join(UPLOAD_DIR, old.logo), { force: true }, () => {});
    const rate = Number(b.defaultTaxRate);
    setSetting('shop', {
      name: String(b.name || '').trim() || 'Your Shop',
      email: String(b.email || '').trim(),
      phone: String(b.phone || '').trim(),
      address: String(b.address || '').trim(),
      defaultTaxRate: Number.isFinite(rate) && rate >= 0 ? rate : 0,
      terms: String(b.terms || '').trim(),
      followUpDays: Math.max(1, Math.floor(Number(b.followUpDays) || 5)),
      invoiceTermsDays: Math.max(0, Math.floor(Number(b.invoiceTermsDays) || 0)),
      logo
    });
    flash(req, 'ok', 'Settings saved.');
    res.redirect('/settings');
  });
});
app.get('/pricing', requireLogin, requirePerm('edit_pricing'), (req, res) => {
  const type = validType(req.query.type);
  res.render('pricing', { title: 'Pricing', type, config: pricingConfig(type), error: null, screenExtra: screenExtra() });
});
app.post('/pricing-screens', requireLogin, requirePerm('edit_pricing'), (req, res) => {
  const n = Number(req.body.screen_extra);
  if (!Number.isInteger(n) || n < 0 || n > 5) { flash(req, 'error', 'Extra screens must be a whole number from 0 to 5.'); return res.redirect('/pricing#screens'); }
  setSetting('screenExtra', n);
  flash(req, 'ok', `Saved. New screen-print designs start with ${n ? `the number of colors + ${n}` : 'one screen per color'}. Existing designs keep their screen counts.`);
  res.redirect(`/pricing?type=${validType(req.body.type)}#screens`);
});
app.post('/pricing/:type', requireLogin, requirePerm('edit_pricing'), (req, res) => {
  const type = validType(req.params.type);
  let parsed;
  try {
    parsed = Pricing.validateConfig(JSON.parse(req.body.config || '{}'));
  } catch (e) {
    let raw; try { raw = JSON.parse(req.body.config); } catch { raw = pricingConfig(type); }
    return res.status(400).render('pricing', { title: 'Pricing', type, config: raw, error: e.message, screenExtra: screenExtra() });
  }
  setSetting(`pricing_${type}`, parsed);
  flash(req, 'ok', `${typeName(type)} pricing saved. Existing quotes keep their old prices until you click "Reprice" on them.`);
  res.redirect(`/pricing?type=${type}`);
});
app.post('/pricing/:type/copy', requireLogin, requirePerm('edit_pricing'), (req, res) => {
  const type = validType(req.params.type), from = validType(req.body.from);
  if (from !== type) {
    setSetting(`pricing_${type}`, pricingConfig(from));
    flash(req, 'ok', `Copied ${typeName(from)} pricing into ${typeName(type)}. Adjust the numbers and save.`);
  }
  res.redirect(`/pricing?type=${type}`);
});
app.post('/pricing/:type/reset', requireLogin, requirePerm('edit_pricing'), (req, res) => {
  const type = validType(req.params.type);
  setSetting(`pricing_${type}`, PRICE_SHEETS[type]);
  flash(req, 'ok', `${typeName(type)} pricing reset to the 2026 price sheet.`);
  res.redirect(`/pricing?type=${type}`);
});

// ---------- customers ----------
// Late-interest rate: blank = shop default, 0 = none. Only people who handle statements can change it.
function saveInterestRate(req, id) {
  if (!req.can('statements') || req.body.interest_rate === undefined) return;
  const v = String(req.body.interest_rate).trim();
  const n = Number(v);
  db.prepare('UPDATE customers SET interest_rate = ? WHERE id = ?').run(v === '' || !Number.isFinite(n) || n < 0 || n > 36 ? null : Math.round(n * 100) / 100, id);
}
function customerFromBody(b) {
  return [String(b.name || '').trim(), String(b.company || '').trim(), String(b.email || '').trim(),
    String(b.phone || '').trim(), String(b.address || '').trim(), b.tax_exempt ? 1 : 0, validType(b.price_type), String(b.notes || '').trim()];
}
app.get('/customers', requireLogin, (req, res) => {
  const q = String(req.query.q || '').trim();
  const like = `%${q}%`;
  const type = TYPE_IDS.includes(req.query.type) ? req.query.type : '';
  const archived = req.query.archived === '1' && req.can('archive');
  const customers = db.prepare(`
    SELECT c.*, (SELECT COUNT(*) FROM quotes WHERE customer_id = c.id) AS quote_count,
      (SELECT GROUP_CONCAT(name, ', ') FROM (SELECT name FROM customer_contacts WHERE customer_id = c.id ORDER BY is_primary DESC, name COLLATE NOCASE)) AS people,
      (SELECT COUNT(*) FROM customer_contacts WHERE customer_id = c.id) AS people_count
    FROM customers c
    WHERE (? = '' OR c.name LIKE ? OR c.company LIKE ? OR c.email LIKE ? OR c.phone LIKE ?
        OR EXISTS (SELECT 1 FROM customer_contacts k WHERE k.customer_id = c.id AND (k.name LIKE ? OR k.email LIKE ? OR k.phone LIKE ?)))
      AND (? = '' OR c.price_type = ?) AND c.archived_at IS ${archived ? 'NOT ' : ''}NULL
    ORDER BY COALESCE(NULLIF(TRIM(c.company), ''), c.name) COLLATE NOCASE LIMIT 500`).all(q, like, like, like, like, like, like, like, type, type);
  const archivedCount = db.prepare('SELECT COUNT(*) AS n FROM customers WHERE archived_at IS NOT NULL').get().n;
  res.render('customers', { title: 'Customers', customers, q, type, archived, archivedCount });
});
app.get('/customers/new', requireLogin, (req, res) => res.render('customer_form', { title: 'New customer', c: {}, error: null }));
app.post('/customers', requireLogin, (req, res) => {
  const vals = customerFromBody(req.body);
  if (!vals[0]) return res.render('customer_form', { title: 'New customer', c: req.body, error: 'Name is required.' });
  const r = db.prepare('INSERT INTO customers (name, company, email, phone, address, tax_exempt, price_type, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(...vals);
  saveInterestRate(req, Number(r.lastInsertRowid));
  if (req.body.then === 'quote') return createQuote(req, res, Number(r.lastInsertRowid));
  res.redirect(`/customers/${r.lastInsertRowid}`);
});
app.get('/customers/:id(\\d+)', requireLogin, (req, res) => {
  const c = db.prepare('SELECT * FROM customers WHERE id = ?').get(Number(req.params.id));
  if (!c) return res.status(404).render('error', { title: 'Not found', message: 'That customer doesn\'t exist.' });
  // Everything for this customer, with tabs: All, Quotes, Jobs, Invoices (invoices only for people who can see them).
  const seeInv = req.can('view_invoices', 'edit_invoices');
  const everything = db.prepare(`SELECT q.*, (SELECT COALESCE(SUM(amount), 0) FROM payments p WHERE p.quote_id = q.id) AS paid,
      (SELECT name FROM customer_contacts k WHERE k.id = q.contact_id) AS contact_name
    FROM quotes q WHERE q.customer_id = ? ${seeInv ? '' : "AND q.stage != 'invoice'"} ORDER BY q.number DESC`).all(c.id)
    .map(q => ({ ...q, amount: q.stage === 'invoice' && q.inv_total != null ? Pricing.r2(q.inv_total + (q.fin_total || 0)) : q.total }))
    .map(q => ({ ...q, balance: q.paid_at ? 0 : Pricing.r2(Math.max(0, q.amount - q.paid)) }));
  const counts = { all: everything.length };
  for (const st of ['quote', 'job', 'invoice']) counts[st] = everything.filter(q => q.stage === st).length;
  const show = ['quote', 'job', 'invoice'].includes(req.query.show) && (req.query.show !== 'invoice' || seeInv) ? req.query.show : 'all';
  const quotes = show === 'all' ? everything : everything.filter(q => q.stage === show);
  const money2 = req.can('view_invoices') || req.can('statements');
  const stores = req.can('manage_stores') ? db.prepare(`SELECT s.id, s.title, s.slug, s.status, s.closes_on, s.job_id,
      (SELECT COUNT(*) FROM store_orders o WHERE o.store_id = s.id AND o.status = 'paid') AS orders,
      (SELECT COALESCE(SUM(total), 0) FROM store_orders o WHERE o.store_id = s.id AND o.status = 'paid') AS sales
    FROM stores s WHERE s.customer_id = ? ORDER BY s.id DESC`).all(c.id) : null;
  const contacts = ctx.contactsOf(c.id);
  const byPerson = Number(req.query.person) || null;
  const shown = byPerson ? quotes.filter(q => q.contact_id === byPerson) : quotes;
  const mergeTargets = req.can('archive') ? db.prepare(`SELECT id, name, company FROM customers WHERE id != ? AND archived_at IS NULL
    ORDER BY COALESCE(NULLIF(TRIM(company), ''), name) COLLATE NOCASE`).all(c.id) : [];
  res.render('customer', { title: ctx.customerLabel(c), c, quotes: shown, show, counts, contacts, byPerson, mergeTargets, seeInv, stores, credit: ctx.creditFor(c.id), today: ctx.localDate(), bal: money2 && ctx.customerBalance ? ctx.customerBalance(c.id) : null,
    stmts: req.can('statements') && ctx.statementsFor ? ctx.statementsFor(c.id) : [], rate: ctx.interestRateFor ? ctx.interestRateFor(c) : null,
    BUCKETS: ctx.AGING_BUCKETS || [] });
});
app.get('/customers/:id(\\d+)/edit', requireLogin, (req, res) => {
  const c = db.prepare('SELECT * FROM customers WHERE id = ?').get(Number(req.params.id));
  if (!c) return res.status(404).render('error', { title: 'Not found', message: 'That customer doesn\'t exist.' });
  res.render('customer_form', { title: `Edit ${c.name}`, c, error: null, defaultRate: ctx.statementSettings ? ctx.statementSettings().defaultRate : 12 });
});
app.post('/customers/:id(\\d+)', requireLogin, (req, res) => {
  const id = Number(req.params.id);
  const vals = customerFromBody(req.body);
  if (!vals[0]) return res.render('customer_form', { title: 'Edit customer', c: { ...req.body, id }, error: 'Name is required.' });
  db.prepare('UPDATE customers SET name=?, company=?, email=?, phone=?, address=?, tax_exempt=?, price_type=?, notes=? WHERE id=?').run(...vals, id);
  saveInterestRate(req, id);
  flash(req, 'ok', 'Customer saved.');
  res.redirect(`/customers/${id}`);
});

// ---------- quotes ----------
const parse = (v, d) => { try { return v ? JSON.parse(v) : d; } catch { return d; } };
const quoteConfig = q => parse(q.pricing, null) || pricingConfig(q.price_type);
const isLocked = q => q.status === 'approved';

function loadQuote(id) {
  const q = db.prepare('SELECT * FROM quotes WHERE id = ?').get(id);
  if (!q) return null;
  const account = db.prepare('SELECT * FROM customers WHERE id = ?').get(q.customer_id);
  // The person who ordered (a company can have several): their name, email and phone are used for this quote.
  const contact = ctx.contactForQuote ? ctx.contactForQuote(q) : null;
  const customer = contact ? { ...account, name: contact.name, email: contact.email || account.email, phone: contact.phone || account.phone, contactId: contact.id } : account;
  const items = db.prepare('SELECT * FROM quote_items WHERE quote_id = ? ORDER BY position, id').all(id)
    .map(i => ({ ...i, sizes: parse(i.sizes, {}), designIds: parse(i.design_ids, []), blankCost: i.blank_cost,
      kind: i.kind || 'apparel', unitPrice: i.unit_price, unitCost: i.unit_cost, setupFee: i.setup_fee }));
  const designs = db.prepare('SELECT * FROM designs WHERE quote_id = ? ORDER BY position, id').all(id)
    .map(d => ({ ...d, methodId: d.method_id, levelIndex: d.level_index, adderIds: parse(d.adder_ids, []), waiveSetup: !!d.waive_setup, extraEach: d.extra_each }));
  const charges = db.prepare('SELECT * FROM charges WHERE quote_id = ? ORDER BY id').all(id).map(c => ({ ...c, unitPrice: c.unit_price }));
  const mockups = db.prepare('SELECT * FROM mockups WHERE quote_id = ? ORDER BY id').all(id);
  const events = db.prepare('SELECT * FROM events WHERE quote_id = ? ORDER BY id DESC').all(id);
  const config = quoteConfig(q);
  const base = { designs, charges, discount: q.discount, discountPercent: q.discount_percent, discountLabel: q.discount_label,
    taxRate: customer && customer.tax_exempt ? 0 : q.tax_rate };
  // Optional items that aren't chosen stay on the quote but out of the total. Each one is priced as if it were
  // chosen instead of the others in its group, so its price and "total if chosen" are right (quantity breaks, setups).
  const isOut = i => Boolean(i.option_group) && !i.option_selected;
  const inItems = items.filter(i => !isOut(i));
  const priced = Pricing.priceQuote(config, { ...base, items: inItems });
  const optionGroups = optionGroupsOf(items);
  for (const x of items.filter(isOut)) {
    const alt = Pricing.priceQuote(config, { ...base, items: inItems.filter(i => i.option_group !== x.option_group).concat(x) });
    priced.items[x.id] = { ...alt.items[x.id], excluded: true, totalIfChosen: alt.totals.total, difference: Pricing.r2(alt.totals.total - priced.totals.total) };
  }
  for (const i of items) if (i.option_group && priced.items[i.id]) priced.items[i.id].optional = true;
  const current = pricingConfig(q.price_type);
  const pricingOutdated = JSON.stringify(current) !== JSON.stringify(config);
  return { q, customer, account, contact, contacts: ctx.contactsOf ? ctx.contactsOf(q.customer_id) : [], items, designs, charges, mockups, events, config, priced, totals: priced.totals, pricingOutdated, optionGroups };
}
const OPTION_GROUP = 'Options';
// Option groups on a quote, in item order: { name, ids, single (an add-on with a checkbox), selected (id or null) }.
function optionGroupsOf(items) {
  const groups = [];
  for (const i of items) {
    if (!i.option_group) continue;
    let g = groups.find(x => x.name === i.option_group);
    if (!g) groups.push(g = { name: i.option_group, ids: [], selected: null, recommended: null });
    g.ids.push(i.id);
    if (i.option_selected) g.selected = i.id;
    if (i.option_recommended) g.recommended = i.id;
  }
  for (const g of groups) g.single = g.ids.length === 1;
  return groups;
}
// Keeps every choice group valid: exactly one item chosen (the recommended one, else the first).
function normalizeOptions(quoteId) {
  const items = db.prepare('SELECT id, option_group, option_selected, option_recommended FROM quote_items WHERE quote_id = ? ORDER BY position, id').all(quoteId);
  db.prepare('UPDATE quote_items SET option_selected = 1, option_recommended = 0 WHERE quote_id = ? AND option_group IS NULL').run(quoteId);
  for (const g of optionGroupsOf(items)) {
    if (g.single) continue;
    const pick = g.selected || g.recommended || g.ids[0];
    for (const id of g.ids) db.prepare('UPDATE quote_items SET option_selected = ? WHERE id = ?').run(id === pick ? 1 : 0, id);
  }
}
// Recalculate and store the total (used by lists and reports) after any change.
function saveTotal(id, req) {
  const data = loadQuote(id);
  if (!data) return;
  const before = data.q.stage === 'invoice' ? data.q.inv_total : data.q.total, t = data.totals;
  if (data.q.stage === 'invoice') {
    // Owner/Manager changed an invoice: re-lock the new totals and recheck whether it's paid.
    db.prepare(`UPDATE quotes SET total = ?, inv_subtotal = ?, inv_discount = ?, inv_tax = ?, inv_tax_rate = ?, inv_total = ?,
      updated_at = datetime('now') WHERE id = ?`).run(t.total, t.subtotal, t.discount, t.tax, t.taxRate, t.total, id);
    if (ctx.refreshPaid) ctx.refreshPaid(id);
  } else {
    db.prepare('UPDATE quotes SET total = ?, updated_at = datetime(\'now\') WHERE id = ?').run(t.total, id);
  }
  if (ctx.recomputeEstimate) ctx.recomputeEstimate(id, data);
  if (req && data.q.status === 'approved' && Math.abs((before || 0) - t.total) >= 0.005) {
    logEvent(id, req.user.name, data.q.stage === 'invoice' ? 'Changed invoice' : 'Changed after approval',
      `Total ${money(before || 0)} → ${money(t.total)}`, clientIp(req));
  }
}
function editableQuote(req, res) {
  const id = Number(req.params.id);
  const q = db.prepare('SELECT * FROM quotes WHERE id = ?').get(id);
  if (!q) { res.redirect('/quotes'); return null; }
  if (isLocked(q) && !req.can('edit_locked')) {
    flash(req, 'err', q.stage === 'invoice' ? 'This is invoiced. Only an Owner or Manager can change it.' : 'This quote is approved. Reopen it to make changes.');
    res.redirect(`/quotes/${id}`); return null;
  }
  return q;
}

function createQuote(req, res, customerId, contactId) {
  // The picker sends "customer:person" so the quote knows who ordered.
  const pick = String(req.body.customer_id || '');
  if (!contactId && /^\d+:\d+$/.test(pick) && Number(pick.split(':')[0]) === customerId) contactId = Number(pick.split(':')[1]);
  const c = db.prepare('SELECT * FROM customers WHERE id = ?').get(customerId);
  if (!c) { flash(req, 'err', 'Pick a customer first.'); return res.redirect('/quotes/new'); }
  const next = (db.prepare('SELECT MAX(number) AS n FROM quotes').get().n || 1000) + 1;
  const token = crypto.randomBytes(18).toString('base64url');
  const rate = c.tax_exempt ? 0 : (shopInfo().defaultTaxRate || 0);
  const type = validType(c.price_type);
  const contact = (contactId && db.prepare('SELECT id FROM customer_contacts WHERE id = ? AND customer_id = ?').get(Number(contactId), c.id)) || (ctx.primaryContact ? ctx.primaryContact(c.id) : null);
  const r = db.prepare('INSERT INTO quotes (number, customer_id, title, public_token, tax_rate, price_type, pricing, created_by, contact_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(next, c.id, String(req.body.title || '').trim() || null, token, rate, type, JSON.stringify(pricingConfig(type)), req.user.id, contact ? contact.id : null);
  logEvent(Number(r.lastInsertRowid), req.user.name, 'Created quote', `${typeName(type)} pricing`, clientIp(req));
  res.redirect(`/quotes/${r.lastInsertRowid}`);
}

const followUpDays = () => Number(shopInfo().followUpDays) || 5;
// Sent quotes with no customer answer and no follow-up for N days.
const FOLLOWUP_SQL = `q.stage = 'quote' AND q.status IN ('sent', 'changes_requested') AND q.archived_at IS NULL
  AND julianday('now') - julianday(COALESCE(q.last_followup_at, q.sent_at)) >= ?`;
app.get('/quotes', requireLogin, (req, res) => {
  const followup = req.query.status === 'followup';
  const status = STATUS_LABELS[req.query.status] ? req.query.status : '';
  const archived = req.query.archived === '1' && req.can('archive');
  const quotes = archived
    ? db.prepare(`SELECT q.*, COALESCE((SELECT name FROM customer_contacts k WHERE k.id = q.contact_id), c.name) AS customer_name, c.company AS customer_company FROM quotes q JOIN customers c ON c.id = q.customer_id
        WHERE q.stage = 'quote' AND q.archived_at IS NOT NULL ORDER BY q.archived_at DESC LIMIT 300`).all()
    : followup
    ? db.prepare(`SELECT q.*, COALESCE(k.name, c.name) AS customer_name, c.company AS customer_company, COALESCE(k.phone, c.phone) AS customer_phone, COALESCE(k.email, c.email) AS customer_email
        FROM quotes q JOIN customers c ON c.id = q.customer_id LEFT JOIN customer_contacts k ON k.id = q.contact_id WHERE ${FOLLOWUP_SQL}
        ORDER BY COALESCE(q.last_followup_at, q.sent_at) LIMIT 300`).all(followUpDays())
    : db.prepare(`SELECT q.*, COALESCE(k.name, c.name) AS customer_name, c.company AS customer_company
        FROM quotes q JOIN customers c ON c.id = q.customer_id LEFT JOIN customer_contacts k ON k.id = q.contact_id
        WHERE q.stage = 'quote' AND q.archived_at IS NULL AND (? = '' OR q.status = ?)
        ORDER BY q.updated_at DESC LIMIT 300`).all(status, status);
  const counts = Object.fromEntries(db.prepare("SELECT status, COUNT(*) AS n FROM quotes WHERE stage = 'quote' AND archived_at IS NULL GROUP BY status").all().map(r => [r.status, r.n]));
  counts.archived = db.prepare("SELECT COUNT(*) AS n FROM quotes WHERE stage = 'quote' AND archived_at IS NOT NULL").get().n;
  counts.followup = db.prepare(`SELECT COUNT(*) AS n FROM quotes q WHERE ${FOLLOWUP_SQL}`).get(followUpDays()).n;
  const pendingMockups = db.prepare(`SELECT COUNT(*) AS n FROM mockups WHERE status = 'changes'`).get().n;
  res.render('quotes', { title: 'Quotes', quotes, status: archived ? 'archived' : followup ? 'followup' : status, counts, pendingMockups, followDays: followUpDays(), archived });
});
app.get('/quotes/new', requireLogin, (req, res) => {
  const customers = db.prepare(`SELECT id, name, company, price_type FROM customers WHERE archived_at IS NULL
    ORDER BY COALESCE(NULLIF(TRIM(company), ''), name) COLLATE NOCASE`).all();
  const people = db.prepare('SELECT id, customer_id, name, title, is_primary FROM customer_contacts ORDER BY is_primary DESC, name COLLATE NOCASE').all();
  for (const c of customers) c.people = people.filter(k => k.customer_id === c.id);
  res.render('quote_new', { title: 'New quote', customers, preselect: Number(req.query.customer) || null, preContact: Number(req.query.contact) || null });
});
app.post('/quotes', requireLogin, (req, res) => createQuote(req, res, Number(String(req.body.customer_id || '').split(':')[0]), Number(req.body.contact_id) || null));

app.get('/quotes/:id', requireLogin, (req, res) => {
  const data = loadQuote(Number(req.params.id));
  if (!data) return res.status(404).render('error', { title: 'Not found', message: 'That quote doesn\'t exist.' });
  if (data.q.stage === 'quote' && !req.can('view_quotes')) {
    return res.status(403).render('error', { title: 'Not available for your position', message: 'This is still a quote. It will show up for you once it becomes a job.' });
  }
  if (data.q.stage !== 'quote' && !req.can('view_jobs', 'view_quotes')) {
    return res.status(403).render('error', { title: 'Not available for your position', message: 'Your position doesn\'t have access to jobs.' });
  }
  if (!req.can('see_prices') || req.query.view === 'workorder') {
    return res.render('workorder', { title: `Work order #${data.q.number}`, ...data, ...ctx.jobExtras(data.q), prod: ctx.productionFor(data.q) });
  }
  const editItem = req.query.edit ? data.items.find(i => i.id === Number(req.query.edit)) : null;
  const supplierOrders = ctx.supplierOrdersFor ? ctx.supplierOrdersFor(data.q.id) : [];
  const editDesign = req.query.design ? data.designs.find(d => d.id === Number(req.query.design)) : null;
  const publicUrl = `${ctx.publicBase(req)}/q/${data.q.public_token}`;
  const stageName = STAGE_LABELS[data.q.stage] || 'Quote';
  const requestInfo = data.q.request_info ? JSON.parse(data.q.request_info) : null;
  const views = db.prepare('SELECT viewed_at, stage, device FROM quote_views WHERE quote_id = ? ORDER BY id DESC LIMIT 10').all(data.q.id);
  const stores = db.prepare('SELECT id, slug, title, status FROM stores WHERE quote_id = ? ORDER BY id DESC').all(data.q.id);
  const jx = ctx.jobExtras(data.q);
  res.render('quote', { title: `${stageName} #${data.q.number}`, ...data, ...jx, needAvail: ctx.dateAvailability(ctx.quoteMethods(data.q.id)), rushApprovers: ctx.rushApprovers(), rushFeeText: (() => { const hasFee = db.prepare("SELECT 1 FROM charges WHERE quote_id = ? AND description LIKE 'Rush charge%'").get(data.q.id); const a = hasFee ? 0 : ctx.rushFeeFor(data.q.id); return a ? money(a) : ''; })(), prod: data.q.stage === 'job' ? ctx.productionFor(data.q) : null, cardPay: ctx.cardPayable(data.q, jx), cardInfo: ctx.cardPayInfo(), cardFeePct: ctx.cardFeeFor(data.q, 100).pct, deposit: ctx.depositFor(data.q, jx), credit: ctx.creditFor(data.q.customer_id), creditOver: data.q.stage === 'quote' ? ctx.creditBlock(data.q) : null, stageName, views, screenExtra: screenExtra(), stores, editItem, editDesign, publicUrl, supplierOrders, suppliersReady: ctx.suppliersReady ? ctx.suppliersReady() : {},
    requestInfo, requestFiles: ctx.requestFilesFor(data.q.id),
    sendWording: ctx.emailWording(data), emailReady: ctx.emailConfigured(), linkIsLocal: /\/\/(localhost|127\.0\.0\.1)/.test(publicUrl),
    locked: (isLocked(data.q) && !req.can('edit_locked')) || !req.can('edit_quotes'), lockedEdit: isLocked(data.q) && req.can('edit_locked') && req.can('edit_quotes'), followDays: followUpDays() });
});

app.post('/quotes/:id/details', requireLogin, (req, res) => {
  const q = editableQuote(req, res); if (!q) return;
  const id = q.id;
  const rate = Number(req.body.tax_rate), disc = Number(req.body.discount);
  const pctMode = req.body.discount_kind === 'percent';
  const newType = validType(req.body.price_type || q.price_type);
  if (newType !== q.price_type) {
    db.prepare('UPDATE quotes SET price_type = ?, pricing = ? WHERE id = ?').run(newType, JSON.stringify(pricingConfig(newType)), id);
    logEvent(id, req.user.name, 'Changed price list', `${typeName(q.price_type)} to ${typeName(newType)} (repriced)`, clientIp(req));
  }
  const discVal = Number.isFinite(disc) && disc >= 0 ? Pricing.r2(pctMode ? Math.min(disc, 100) : Math.min(disc, 1e7)) : 0;
  const discNote = String(req.body.discount_label || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 80);
  if (discVal && !discNote) { flash(req, 'error', 'Add a note saying why the discount is given (the customer sees it). Nothing was saved.'); return res.redirect(`/quotes/${id}`); }
  const rush = ctx.checkStaffDate(req, q, req.body.due_date);
  if (rush.error) { flash(req, 'err', rush.error); return res.redirect(`/quotes/${q.id}#details`); }
  db.prepare('UPDATE quotes SET title=?, tax_rate=?, discount=?, discount_percent=?, discount_label=?, notes=?, due_date=? WHERE id=?').run(
    String(req.body.title || '').trim() || null,
    Number.isFinite(rate) && rate >= 0 ? rate : 0,
    pctMode ? 0 : discVal, pctMode && discVal ? discVal : null,
    discVal ? discNote : null,
    String(req.body.notes || '').trim() || null,
    String(req.body.due_date || '').trim() || null,
    id);
  ctx.logRush(req, q, rush);
  saveTotal(id, req);
  flash(req, 'ok', newType !== q.price_type ? `Saved. Now using ${typeName(newType)} prices.` : 'Quote details saved.');
  res.redirect(`/quotes/${id}`);
});

// A mockup's title, unless the file name is just a long code (e.g. "656efcfacc34755e…" from a download).
const mockupTitle = (label, i) => {
  const t = String(label || '').trim();
  const codeLike = !t || /^[0-9a-f_-]{16,}$/i.test(t) || (!/\s/.test(t) && t.length > 30) || /^(img|image|dsc|pxl)[_ -]?\d/i.test(t);
  return codeLike ? `Mockup ${i + 1}` : t;
};
app.locals.mockupTitle = mockupTitle;
// An invoice's payment status from what's been paid: Not paid, Partially paid or Paid.
function payStatus(paid, balance, paidAt) {
  if (paidAt || Number(balance) <= 0.004) return { key: 'paid', label: 'Paid', cls: 's-approved' };
  if (Number(paid) > 0.004) return { key: 'partial', label: 'Partially paid', cls: 's-partial' };
  return { key: 'unpaid', label: 'Not paid', cls: 's-unpaid' };
}
app.locals.payStatus = payStatus;
// ----- designs -----
// Screen printing: extra screens added to the color count for an underbase (e.g. 2 colors = 3 screens).
// Set on the Pricing page; any design's screen count can still be changed by hand.
const screenExtra = () => { const n = Number(getSetting('screenExtra', 1)); return Number.isInteger(n) && n >= 0 && n <= 5 ? n : 1; };
const defaultScreens = (m, levelIndex) => levelIndex + 1 + (/color/i.test(m.levelLabel || '') ? screenExtra() : 0);
function designFromBody(body, config) {
  const m = config.methods.find(x => x.id === body.method_id) || config.methods[0];
  const levelIndex = Math.min(Math.max(0, Number(body.level_index) || 0), m.levels.length - 1);
  let screens = Math.max(0, Math.floor(Number(body.screens) || 0));
  if (m.setup.mode === 'perScreen' && (body.screens === undefined || body.screens === '')) screens = defaultScreens(m, levelIndex);
  const adderIds = (m.adders || []).filter(a => body[`adder_${a.id}`]).map(a => a.id);
  const location = String(body.location || '').trim();
  return {
    name: String(body.name || '').trim() || [location, m.name].filter(Boolean).join(' - '),
    location, method_id: m.id, level_index: levelIndex, screens: m.setup.mode === 'perScreen' ? screens : 0,
    adder_ids: JSON.stringify(adderIds), waive_setup: body.waive_setup ? 1 : 0,
    extra_each: Pricing.r2(Math.max(0, Number(body.extra_each) || 0)), notes: String(body.notes || '').trim() || null
  };
}
app.post('/quotes/:id/designs', requireLogin, (req, res) => {
  const q = editableQuote(req, res); if (!q) return;
  const d = designFromBody(req.body, quoteConfig(q));
  const pos = (db.prepare('SELECT MAX(position) AS p FROM designs WHERE quote_id = ?').get(q.id).p || 0) + 1;
  const r = db.prepare(`INSERT INTO designs (quote_id, position, name, location, method_id, level_index, screens, adder_ids, waive_setup, extra_each, notes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(q.id, pos, d.name, d.location, d.method_id, d.level_index, d.screens, d.adder_ids, d.waive_setup, d.extra_each, d.notes);
  const newId = Number(r.lastInsertRowid);
  if (req.body.add_to_all) {
    for (const it of db.prepare("SELECT id, design_ids FROM quote_items WHERE quote_id = ? AND COALESCE(kind, 'apparel') != 'product'").all(q.id)) {
      const ids = parse(it.design_ids, []); ids.push(newId);
      db.prepare('UPDATE quote_items SET design_ids = ? WHERE id = ?').run(JSON.stringify(ids), it.id);
    }
  }
  logEvent(q.id, req.user.name, 'Added design', d.name, clientIp(req));
  saveTotal(q.id, req);
  res.redirect(`/quotes/${q.id}#designs`);
});
app.post('/quotes/:id/designs/:did', requireLogin, (req, res) => {
  const q = editableQuote(req, res); if (!q) return;
  const d = designFromBody(req.body, quoteConfig(q));
  db.prepare(`UPDATE designs SET name=?, location=?, method_id=?, level_index=?, screens=?, adder_ids=?, waive_setup=?, extra_each=?, notes=? WHERE id=? AND quote_id=?`)
    .run(d.name, d.location, d.method_id, d.level_index, d.screens, d.adder_ids, d.waive_setup, d.extra_each, d.notes, Number(req.params.did), q.id);
  logEvent(q.id, req.user.name, 'Edited design', d.name, clientIp(req));
  saveTotal(q.id, req);
  res.redirect(`/quotes/${q.id}#designs`);
});
// Ink colors (PMS, underlay) and print size for production. Doesn't change the price, so it can be added after approval.
app.post('/quotes/:id/designs/:did/inks', requireLogin, (req, res) => {
  const q = db.prepare('SELECT * FROM quotes WHERE id = ?').get(Number(req.params.id));
  if (!q) return res.redirect('/quotes');
  const d = db.prepare('SELECT * FROM designs WHERE id = ? AND quote_id = ?').get(Number(req.params.did), q.id);
  if (!d) return res.redirect(`/quotes/${q.id}#designs`);
  const inks = [];
  for (let i = 0; i < 12; i++) {
    const color = String(req.body[`ink_color_${i}`] || '').trim().slice(0, 60), pms = String(req.body[`ink_pms_${i}`] || '').trim().slice(0, 30);
    if (color || pms) inks.push({ color, pms, underlay: !!req.body[`ink_under_${i}`] });
  }
  const size = v => { const n = Number(v); return Number.isFinite(n) && n > 0 && n < 200 ? Math.round(n * 100) / 100 : null; };
  db.prepare('UPDATE designs SET inks = ?, print_w = ?, print_h = ? WHERE id = ?').run(inks.length ? JSON.stringify(inks) : null, size(req.body.print_w), size(req.body.print_h), d.id);
  logEvent(q.id, req.user.name, 'Ink colors and print size', `${d.name}: ${inks.length} color${inks.length === 1 ? '' : 's'}${size(req.body.print_w) ? `, ${size(req.body.print_w)}″ × ${size(req.body.print_h) || '?'}″` : ''}`, clientIp(req));
  const back = String(req.body.back || '');
  res.redirect(/^\/(?![\/\\])/.test(back) ? back : `/quotes/${q.id}#designs`);
});
app.post('/quotes/:id/designs/:did/delete', requireLogin, (req, res) => {
  const q = editableQuote(req, res); if (!q) return;
  const did = Number(req.params.did);
  const d = db.prepare('SELECT name FROM designs WHERE id = ? AND quote_id = ?').get(did, q.id);
  db.prepare('DELETE FROM designs WHERE id = ? AND quote_id = ?').run(did, q.id);
  for (const it of db.prepare('SELECT id, design_ids FROM quote_items WHERE quote_id = ?').all(q.id)) {
    db.prepare('UPDATE quote_items SET design_ids = ? WHERE id = ?').run(JSON.stringify(parse(it.design_ids, []).filter(x => x !== did)), it.id);
  }
  if (d) logEvent(q.id, req.user.name, 'Removed design', d.name, clientIp(req));
  saveTotal(q.id, req);
  res.redirect(`/quotes/${q.id}#designs`);
});

// ----- garments (line items) -----
function itemFromBody(body, config, validDesignIds) {
  const sizes = {};
  for (const s of config.sizes) {
    const v = Math.max(0, Math.floor(Number(body[`size_${s}`]) || 0));
    if (v) sizes[s] = v;
  }
  const designIds = validDesignIds.filter(id => body[`design_${id}`]);
  const item = {
    description: String(body.description || '').trim(),
    style: String(body.style || '').trim(),
    color: String(body.color || '').trim(),
    supplier: String(body.supplier || '').trim(),
    blank_cost: Pricing.r2(Math.max(0, Number(body.blank_cost) || 0)),
    sizes: JSON.stringify(sizes), design_ids: JSON.stringify(designIds),
    catalog: ctx.cleanCatalog ? ctx.cleanCatalog(body.catalog) : null,      // SanMar / S&S link, if picked from the lookup
    // The customer brings their own garments: no garment charge; we note what they are.
    customer_supplied: body.customer_supplied ? 1 : 0,
    supplied_brand: body.customer_supplied ? String(body.supplied_brand || '').trim().slice(0, 120) || null : null,
    supplied_fabric: body.customer_supplied ? String(body.supplied_fabric || '').trim().slice(0, 120) || null : null
  };
  if (item.customer_supplied) { item.blank_cost = 0; item.catalog = null; if (!item.supplier) item.supplier = 'Customer supplied'; }
  // The supplier link only counts while the garment still shows that same style and color.
  if (item.catalog) { const c = JSON.parse(item.catalog); if (c.style !== item.style || c.color !== item.color) item.catalog = null; }
  if (!item.description) item.description = [item.style, item.color].filter(Boolean).join(' - ') || 'Item';
  return item;
}
const designIdsFor = qid => db.prepare('SELECT id FROM designs WHERE quote_id = ?').all(qid).map(r => r.id);

app.post('/quotes/:id/items', requireLogin, (req, res) => {
  const q = editableQuote(req, res); if (!q) return;
  const it = itemFromBody(req.body, quoteConfig(q), designIdsFor(q.id));
  const pos = (db.prepare('SELECT MAX(position) AS p FROM quote_items WHERE quote_id = ?').get(q.id).p || 0) + 1;
  db.prepare(`INSERT INTO quote_items (quote_id, position, description, style, color, supplier, blank_cost, sizes, design_ids, catalog, customer_supplied, supplied_brand, supplied_fabric)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(q.id, pos, it.description, it.style, it.color, it.supplier, it.blank_cost, it.sizes, it.design_ids, it.catalog, it.customer_supplied, it.supplied_brand, it.supplied_fabric);
  logEvent(q.id, req.user.name, 'Added garment', it.description, clientIp(req));
  saveTotal(q.id, req);
  res.redirect(`/quotes/${q.id}#items`);
});
app.post('/quotes/:id/items/:itemId', requireLogin, (req, res) => {
  const q = editableQuote(req, res); if (!q) return;
  const it = itemFromBody(req.body, quoteConfig(q), designIdsFor(q.id));
  db.prepare(`UPDATE quote_items SET description=?, style=?, color=?, supplier=?, blank_cost=?, sizes=?, design_ids=?, catalog=?, customer_supplied=?, supplied_brand=?, supplied_fabric=? WHERE id=? AND quote_id=?`)
    .run(it.description, it.style, it.color, it.supplier, it.blank_cost, it.sizes, it.design_ids, it.catalog, it.customer_supplied, it.supplied_brand, it.supplied_fabric, Number(req.params.itemId), q.id);
  logEvent(q.id, req.user.name, 'Edited garment', it.description, clientIp(req));
  saveTotal(q.id, req);
  res.redirect(`/quotes/${q.id}#items`);
});
// ----- promo products (flat price, no sizes or decoration) -----
function productFromBody(b) {
  const num = (v, d = null) => { if (v === '' || v === undefined || v === null) return d; const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : d; };
  const p = {
    supplier: String(b.supplier || '').trim().slice(0, 80) || null,
    item_number: String(b.item_number || '').trim().slice(0, 60) || null,
    description: String(b.description || '').trim().slice(0, 200),
    color: String(b.color || '').trim().slice(0, 80) || null,
    imprint: String(b.imprint || '').trim().slice(0, 500) || null,
    qty: num(b.qty, 0),
    unit_price: Pricing.r2(num(b.unit_price, 0)),
    unit_cost: num(b.unit_cost) === null ? null : Pricing.r2(num(b.unit_cost)),
    setup_fee: Pricing.r2(num(b.setup_fee, 0)),
    est_delivery: /^\d{4}-\d{2}-\d{2}$/.test(String(b.est_delivery || '')) ? b.est_delivery : null
  };
  if (!p.description) p.description = [p.item_number, p.color].filter(Boolean).join(' - ') || 'Promo product';
  return p;
}
app.post('/quotes/:id/products', requireLogin, (req, res) => {
  const q = editableQuote(req, res); if (!q) return;
  const p = productFromBody(req.body);
  const pos = (db.prepare('SELECT MAX(position) AS p FROM quote_items WHERE quote_id = ?').get(q.id).p || 0) + 1;
  db.prepare(`INSERT INTO quote_items (quote_id, position, kind, description, supplier, item_number, color, imprint, qty, unit_price, unit_cost, setup_fee, est_delivery, blank_cost, sizes, design_ids)
    VALUES (?, ?, 'product', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, '{}', '[]')`)
    .run(q.id, pos, p.description, p.supplier, p.item_number, p.color, p.imprint, p.qty, p.unit_price, p.unit_cost, p.setup_fee, p.est_delivery);
  logEvent(q.id, req.user.name, 'Added promo product', `${p.description}: ${p.qty} × ${money(p.unit_price)}`, clientIp(req));
  saveTotal(q.id, req);
  res.redirect(`/quotes/${q.id}#items`);
});
app.post('/quotes/:id/products/:itemId', requireLogin, (req, res) => {
  const q = editableQuote(req, res); if (!q) return;
  const p = productFromBody(req.body);
  const before = db.prepare("SELECT est_delivery FROM quote_items WHERE id = ? AND quote_id = ? AND kind = 'product'").get(Number(req.params.itemId), q.id);
  db.prepare(`UPDATE quote_items SET description=?, supplier=?, item_number=?, color=?, imprint=?, qty=?, unit_price=?, unit_cost=?, setup_fee=?, est_delivery=?
    WHERE id=? AND quote_id=? AND kind='product'`)
    .run(p.description, p.supplier, p.item_number, p.color, p.imprint, p.qty, p.unit_price, p.unit_cost, p.setup_fee, p.est_delivery, Number(req.params.itemId), q.id);
  if (before && (before.est_delivery || null) !== p.est_delivery) logEvent(q.id, req.user.name, 'Estimated delivery', `${p.description}: ${p.est_delivery ? fmtDay(p.est_delivery) : 'removed'}`, clientIp(req));
  logEvent(q.id, req.user.name, 'Edited promo product', `${p.description}: ${p.qty} × ${money(p.unit_price)}`, clientIp(req));
  saveTotal(q.id, req);
  res.redirect(`/quotes/${q.id}#items`);
});
app.post('/quotes/:id/items/:itemId/delete', requireLogin, (req, res) => {
  const q = editableQuote(req, res); if (!q) return;
  const it = db.prepare('SELECT description, option_group, option_selected FROM quote_items WHERE id = ? AND quote_id = ?').get(Number(req.params.itemId), q.id);
  db.prepare('DELETE FROM quote_items WHERE id = ? AND quote_id = ?').run(Number(req.params.itemId), q.id);
  // Removing the chosen option: the next one in its set takes its place in the total.
  if (it && it.option_group && it.option_selected) {
    const next = db.prepare('SELECT id FROM quote_items WHERE quote_id = ? AND option_group = ? ORDER BY option_recommended DESC, position, id LIMIT 1').get(q.id, it.option_group);
    if (next) db.prepare('UPDATE quote_items SET option_selected = 1 WHERE id = ?').run(next.id);
  }
  if (it) logEvent(q.id, req.user.name, 'Removed garment', it.description, clientIp(req));
  normalizeOptions(q.id);
  saveTotal(q.id, req);
  res.redirect(`/quotes/${q.id}#items`);
});

// Staff: make an item optional (put it in an option group), and mark the shop's recommended choice.
app.post('/quotes/:id/items/:itemId/option', requireLogin, (req, res) => {
  const q = editableQuote(req, res); if (!q) return;
  const it = db.prepare('SELECT * FROM quote_items WHERE id = ? AND quote_id = ?').get(Number(req.params.itemId), q.id);
  if (!it) return res.redirect(`/quotes/${q.id}#items`);
  if (q.stage !== 'quote') { flash(req, 'err', 'Options can only be set on a quote, before it becomes a job.'); return res.redirect(`/quotes/${q.id}#items`); }
  // Two checkboxes: Optional, and Recommended (only counts on an optional item). All optional items on a
  // quote are one "choose one" set; a single optional item is an add-on.
  const group = req.body.optional ? OPTION_GROUP : null;
  const rec = Boolean(group && req.body.recommended);
  db.prepare('UPDATE quote_items SET option_group = ?, option_recommended = ? WHERE id = ?').run(group, group && rec ? 1 : 0, it.id);
  if (group && rec) {
    // The recommended item is the one chosen to start with; only one recommendation per group.
    db.prepare('UPDATE quote_items SET option_selected = 0, option_recommended = 0 WHERE quote_id = ? AND option_group = ? AND id != ?').run(q.id, group, it.id);
    db.prepare('UPDATE quote_items SET option_selected = 1 WHERE id = ?').run(it.id);
  } else if (group) {
    // A new optional item starts unchosen. If that leaves a choose-one set with nothing chosen,
    // normalizeOptions picks the recommended item, or else the first one.
    if (it.option_group !== group) db.prepare('UPDATE quote_items SET option_selected = 0 WHERE id = ?').run(it.id);
    if (!db.prepare('SELECT 1 FROM quote_items WHERE quote_id = ? AND option_group = ? AND option_recommended = 1').get(q.id, group)) {
      const multi = db.prepare('SELECT COUNT(*) n FROM quote_items WHERE quote_id = ? AND option_group = ?').get(q.id, group).n > 1;
      const sel = db.prepare('SELECT COUNT(*) n FROM quote_items WHERE quote_id = ? AND option_group = ? AND option_selected = 1').get(q.id, group).n;
      if (multi && sel !== 1) db.prepare('UPDATE quote_items SET option_selected = 0 WHERE quote_id = ? AND option_group = ?').run(q.id, group);
    }
  }
  normalizeOptions(q.id);
  logEvent(q.id, req.user.name, group ? 'Made item optional' : 'Made item required', `${it.description}${rec ? ' (recommended)' : ''}`, clientIp(req));
  saveTotal(q.id, req);
  res.redirect(`/quotes/${q.id}#item-${it.id}`);
});

// ----- other charges -----
app.post('/quotes/:id/charges', requireLogin, (req, res) => {
  const q = editableQuote(req, res); if (!q) return;
  const desc = String(req.body.description || '').trim();
  const qty = Number(req.body.qty), price = Number(req.body.unit_price);
  if (!desc || !Number.isFinite(qty) || !Number.isFinite(price)) { flash(req, 'err', 'Enter a description, quantity and price.'); return res.redirect(`/quotes/${q.id}#charges`); }
  db.prepare('INSERT INTO charges (quote_id, description, qty, unit_price) VALUES (?, ?, ?, ?)').run(q.id, desc, qty, Pricing.r2(price));
  logEvent(q.id, req.user.name, 'Added charge', `${desc}: ${qty} × ${money(price)}`, clientIp(req));
  saveTotal(q.id, req);
  res.redirect(`/quotes/${q.id}#charges`);
});
app.post('/quotes/:id/charges/:cid/delete', requireLogin, (req, res) => {
  const q = editableQuote(req, res); if (!q) return;
  db.prepare('DELETE FROM charges WHERE id = ? AND quote_id = ?').run(Number(req.params.cid), q.id);
  saveTotal(q.id, req);
  res.redirect(`/quotes/${q.id}#charges`);
});

app.post('/quotes/:id/reprice', requireLogin, (req, res) => {
  const q = editableQuote(req, res); if (!q) return;
  db.prepare('UPDATE quotes SET pricing = ? WHERE id = ?').run(JSON.stringify(pricingConfig(q.price_type)), q.id);
  saveTotal(q.id, req);
  logEvent(q.id, req.user.name, 'Repriced with current pricing', null, clientIp(req));
  flash(req, 'ok', `Quote repriced using the current ${typeName(q.price_type)} price list.`);
  res.redirect(`/quotes/${q.id}`);
});

app.post('/quotes/:id/send', requireLogin, (req, res) => {
  const id = Number(req.params.id);
  const q = db.prepare('SELECT * FROM quotes WHERE id = ?').get(id);
  if (!q) return res.redirect('/quotes');
  const n = db.prepare('SELECT COUNT(*) AS n FROM quote_items WHERE quote_id = ?').get(id).n + db.prepare('SELECT COUNT(*) AS n FROM charges WHERE quote_id = ?').get(id).n;
  if (!n) { flash(req, 'err', 'Add at least one garment or charge before sending.'); return res.redirect(`/quotes/${id}`); }
  db.prepare('UPDATE quotes SET status = CASE WHEN status = \'approved\' THEN status ELSE \'sent\' END, sent_at = datetime(\'now\'), updated_at = datetime(\'now\') WHERE id = ?').run(id);
  logEvent(id, req.user.name, 'Marked as sent', null, clientIp(req));
  flash(req, 'ok', 'Marked as sent. Copy the customer link below and email or text it. (Sending from the app comes next.)');
  res.redirect(`/quotes/${id}`);
});

app.post('/quotes/:id/reopen', requireLogin, (req, res) => {
  const id = Number(req.params.id);
  const cur = db.prepare('SELECT stage FROM quotes WHERE id = ?').get(id);
  if (!cur) return res.redirect('/quotes');
  if (cur.stage === 'invoice') { flash(req, 'err', 'This has been invoiced. Void the invoice first.'); return res.redirect(`/quotes/${id}`); }
  db.prepare('UPDATE quotes SET stage = \'quote\', status = \'draft\', approved_at = NULL, approved_name = NULL, job_at = NULL, updated_at = datetime(\'now\') WHERE id = ?').run(id);
  logEvent(id, req.user.name, 'Reopened for editing', 'Customer approval cleared; it will need to be approved again.', clientIp(req));
  flash(req, 'ok', 'Quote reopened. The customer will need to approve it again.');
  res.redirect(`/quotes/${id}`);
});

app.post('/quotes/:id/delete', requireLogin, (req, res) => {
  const id = Number(req.params.id);
  const q = db.prepare('SELECT * FROM quotes WHERE id = ?').get(id);
  if (!q) return res.redirect('/quotes');
  if (!['draft', 'request'].includes(q.status) || q.sent_at) { flash(req, 'err', 'Only drafts and requests that were never sent can be deleted.'); return res.redirect(`/quotes/${id}`); }
  for (const f of db.prepare('SELECT file_name, preview_file FROM request_files WHERE quote_id = ?').all(id)) {
    fs.rm(path.join(UPLOAD_DIR, f.file_name), { force: true }, () => {});
    if (f.preview_file) fs.rm(path.join(UPLOAD_DIR, path.basename(f.preview_file)), { force: true }, () => {});
  }
  for (const m of db.prepare('SELECT file_name FROM mockups WHERE quote_id = ?').all(id)) {
    fs.rm(path.join(UPLOAD_DIR, m.file_name), { force: true }, () => {});
  }
  db.prepare('DELETE FROM quotes WHERE id = ?').run(id);
  flash(req, 'ok', `Draft quote #${q.number} deleted.`);
  res.redirect('/quotes');
});

// ---------- mockups ----------
const ALLOWED = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif', 'application/pdf': '.pdf' };
const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (req, file, cb) => cb(null, crypto.randomBytes(16).toString('hex') + ALLOWED[file.mimetype])
  }),
  limits: { fileSize: 20 * 1024 * 1024, files: 10 },
  fileFilter: (req, file, cb) => cb(null, Boolean(ALLOWED[file.mimetype]))
});

app.post('/quotes/:id/mockups', requireLogin, (req, res) => {
  upload.array('files', 10)(req, res, err => {
    const id = Number(req.params.id);
    if (err) { flash(req, 'err', err.code === 'LIMIT_FILE_SIZE' ? 'Each file must be under 20 MB.' : 'Upload failed.'); return res.redirect(`/quotes/${id}#mockups`); }
    const q = db.prepare('SELECT id FROM quotes WHERE id = ?').get(id);
    if (!q) return res.redirect('/quotes');
    const files = req.files || [];
    if (!files.length) { flash(req, 'err', 'Choose a PNG, JPG, WEBP, GIF or PDF file.'); return res.redirect(`/quotes/${id}#mockups`); }
    for (const f of files) {
      db.prepare('INSERT INTO mockups (quote_id, file_name, original_name, mime, label) VALUES (?, ?, ?, ?, ?)')
        .run(id, f.filename, fixFileName(f.originalname), f.mimetype, String(req.body.label || '').trim() || fixFileName(f.originalname).replace(/\.[^.]+$/, ''));
      logEvent(id, req.user.name, 'Uploaded mockup', fixFileName(f.originalname), clientIp(req));
    }
    db.prepare('UPDATE quotes SET updated_at = datetime(\'now\') WHERE id = ?').run(id);
    res.redirect(`/quotes/${id}#mockups`);
  });
});
app.post('/quotes/:id/mockups/:mid/delete', requireLogin, (req, res) => {
  const id = Number(req.params.id);
  const m = db.prepare('SELECT * FROM mockups WHERE id = ? AND quote_id = ?').get(Number(req.params.mid), id);
  if (m) {
    db.prepare('DELETE FROM mockups WHERE id = ?').run(m.id);
    fs.rm(path.join(UPLOAD_DIR, m.file_name), { force: true }, () => {});
    logEvent(id, req.user.name, 'Removed mockup', m.label || m.original_name, clientIp(req));
  }
  res.redirect(`/quotes/${id}#mockups`);
});
function sendMockup(res, m) {
  res.setHeader('Content-Type', m.mime);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Disposition', `inline; filename="${String(m.original_name || 'mockup').replace(/[^\w.\- ]/g, '_')}"`);
  res.sendFile(path.join(UPLOAD_DIR, m.file_name));
}
app.get('/files/mockups/:mid', requireLogin, (req, res) => {
  const m = db.prepare('SELECT * FROM mockups WHERE id = ?').get(Number(req.params.mid));
  if (!m) return res.sendStatus(404);
  const q = db.prepare('SELECT stage FROM quotes WHERE id = ?').get(m.quote_id);
  if (q && q.stage === 'quote' && !req.can('view_quotes')) return res.sendStatus(403);
  sendMockup(res, m);
});

// ---------- customer-facing (no login, private link) ----------
function loadPublic(req, res) {
  const q = db.prepare('SELECT id, status FROM quotes WHERE public_token = ?').get(String(req.params.token));
  if (!q) { res.status(404).render('public_missing', { title: 'Quote not found' }); return null; }
  return loadQuote(q.id);
}
app.get('/q/:token', (req, res) => {
  const data = loadPublic(req, res);
  if (!data) return;
  const preview = Boolean(req.user);
  if ((data.q.status === 'draft' || data.q.status === 'request') && !preview) return res.render('public_missing', { title: 'Quote not ready', notReady: true });
  const x = ctx.jobExtras(data.q);
  res.render('public_quote', { autoPrint: req.query.print === '1', title: `${data.q.stage === 'invoice' ? 'Invoice' : 'Quote'} #${data.q.number}`, ...data,
    cardPay: ctx.cardPayable(data.q, x), cardInfo: ctx.cardPayInfo(), deposit: ctx.depositFor(data.q, x), payOnApprove: ctx.payOnApprove(data.q, x), mk: mockupState(data.q.id), payments: x.payments, paid: x.paid, balance: x.balance, amountDue: x.amountDue, finCharges: x.finCharges,
    preview, token: req.params.token, done: String(req.query.done || '') || null });
});
app.get('/q/:token/mockups/:mid', (req, res) => {
  const q = db.prepare('SELECT id FROM quotes WHERE public_token = ?').get(String(req.params.token));
  if (!q) return res.sendStatus(404);
  const m = db.prepare('SELECT * FROM mockups WHERE id = ? AND quote_id = ?').get(Number(req.params.mid), q.id);
  if (!m) return res.sendStatus(404);
  sendMockup(res, m);
});
function publicGuard(req, res) {
  const q = db.prepare('SELECT * FROM quotes WHERE public_token = ?').get(String(req.params.token));
  if (!q || q.status === 'draft' || q.status === 'request') { res.status(404).render('public_missing', { title: 'Quote not found' }); return null; }
  return q;
}
const signer = b => String(b.name || '').trim().slice(0, 120);
// Customer buttons: at most 20 per hour from one address on one quote link.
const publicHits = new Map();
// The customer's page reports itself as seen once it has been open and visible for a moment.
// Staff previews (signed in) and obvious robots don't count; reloads within 30 minutes count once.
const BOT_UA = /bot|crawl|spider|preview|scan|proofpoint|mimecast|barracuda|safelinks|headless|phantom|python|curl|wget|java\/|okhttp|facebookexternalhit|slackbot|whatsapp|skypeuri/i;
const seenHits = new Map();
app.post('/q/:token/seen', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.user) return res.sendStatus(204);
  const ua = String(req.get('user-agent') || '');
  if (!ua || BOT_UA.test(ua)) return res.sendStatus(204);
  const ip = clientIp(req), now = Date.now(), key = ip + '|' + req.params.token;
  const last = seenHits.get(key);
  if (last && now - last < 30 * 60000) return res.sendStatus(204);
  if (seenHits.size > 20000) for (const [k, t] of seenHits) if (now - t > 30 * 60000) seenHits.delete(k);
  const q = db.prepare('SELECT id, number, stage, status, first_viewed_at FROM quotes WHERE public_token = ?').get(String(req.params.token));
  if (!q || q.status === 'draft' || q.status === 'request') return res.sendStatus(204);
  seenHits.set(key, now);
  const device = /iphone|ipad/i.test(ua) ? 'iPhone/iPad' : /android/i.test(ua) ? 'Android' : /mac os/i.test(ua) ? 'Mac' : /windows/i.test(ua) ? 'Windows' : 'Other';
  db.prepare("UPDATE quotes SET view_count = view_count + 1, first_viewed_at = COALESCE(first_viewed_at, datetime('now')), last_viewed_at = datetime('now') WHERE id = ?").run(q.id);
  db.prepare('INSERT INTO quote_views (quote_id, stage, ip, device) VALUES (?, ?, ?, ?)').run(q.id, q.stage, ip, device);
  db.prepare('DELETE FROM quote_views WHERE quote_id = ? AND id NOT IN (SELECT id FROM quote_views WHERE quote_id = ? ORDER BY id DESC LIMIT 200)').run(q.id, q.id);
  if (!q.first_viewed_at) notify(watchersOf(q), `The customer opened ${q.stage === 'invoice' ? 'invoice' : 'quote'} #${q.number}.`, `/quotes/${q.id}`);
  res.sendStatus(204);
});
app.post('/q/:token/*', (req, res, next) => {
  const key = clientIp(req) + '|' + req.params.token, now = Date.now();
  const list = (publicHits.get(key) || []).filter(t => now - t < 3600000); list.push(now); publicHits.set(key, list);
  if (publicHits.size > 5000) for (const [k, v] of publicHits) if (now - v[v.length - 1] > 3600000) publicHits.delete(k);
  if (list.length > 20) return res.status(429).send('Too many tries. Please wait a bit or call us.');
  next();
});

// Mockups the customer still has to approve before (or by) approving the quote, and whether any is waiting on a
// revision: a mockup they asked to change, with no newer mockup uploaded since.
function mockupState(quoteId) {
  const all = db.prepare('SELECT id, label, original_name, status, responded_at, created_at, changes_seen_id FROM mockups WHERE quote_id = ? ORDER BY id').all(quoteId);
  const pending = all.filter(m => m.status === 'pending');
  // Waiting on a revision: changes asked for, and nothing uploaded since (older rows: nothing newer at all).
  const waiting = all.filter(m => m.status === 'changes' && !all.some(n => n.id > (m.changes_seen_id || m.id)));
  return { all, pending, waiting };
}
app.post('/q/:token/approve', async (req, res) => {
  const q = publicGuard(req, res); if (!q) return;
  const name = signer(req.body);
  if (!name || !req.body.agree) return res.redirect(`/q/${req.params.token}?done=need_name#approve`);
  if (q.status !== 'approved' && !req.body.goods_ok && db.prepare('SELECT 1 FROM quote_items WHERE quote_id = ? AND customer_supplied = 1 LIMIT 1').get(q.id)) {
    return res.redirect(`/q/${req.params.token}?done=need_goods#approve`);
  }
  const mk = mockupState(q.id);
  if (q.status !== 'approved') {
    if (mk.waiting.length) return res.redirect(`/q/${req.params.token}?done=mockup_waiting#approve`);
    if (mk.pending.length && !req.body.mockups_ok) return res.redirect(`/q/${req.params.token}?done=need_mockups#approve`);
  }
  if (q.status !== 'approved' && q.stage === 'quote') {
    // Charge accounts can't approve past their credit limit.
    const over = ctx.creditBlock(q);
    if (over) {
      logEvent(q.id, `Customer: ${name}`, 'Approval refused: over credit limit', `Limit ${money(over.limit)}, owing ${money(over.used)}, this ${money(over.add)}`, clientIp(req));
      notify(watchersOf(q), `${name} tried to approve #${q.number} (${money(over.add)}), but it would put the account ${money(over.over)} over its ${money(over.limit)} credit limit.`, `/quotes/${q.id}`);
      return res.redirect(`/q/${req.params.token}?done=credit_limit#approve`);
    }
  }
  if (q.status !== 'approved') {
    // Approving the quote approves the mockups shown with it.
    for (const m of mk.pending) {
      db.prepare('UPDATE mockups SET status = \'approved\', response_name = ?, responded_at = datetime(\'now\'), response_ip = ? WHERE id = ? AND status = \'pending\'').run(name, clientIp(req), m.id);
      logEvent(q.id, `Customer: ${name}`, 'Approved mockup', `${m.label || m.original_name || 'Mockup'} (with the quote)`, clientIp(req));
    }
    db.prepare('UPDATE quotes SET status = \'approved\', approved_at = datetime(\'now\'), approved_name = ?, updated_at = datetime(\'now\') WHERE id = ?').run(name, q.id);
    const t = loadQuote(q.id).totals;
    logEvent(q.id, `Customer: ${name}`, 'Approved quote', `Total ${money(t.total)}${mk.pending.length ? ` and ${mk.pending.length} mockup${mk.pending.length > 1 ? 's' : ''}` : ''} | ${req.get('user-agent') || ''}`.slice(0, 400), clientIp(req));
    const fresh = db.prepare('SELECT * FROM quotes WHERE id = ?').get(q.id);
    const due = ctx.payOnApprove(fresh, ctx.jobExtras(fresh));
    notify(watchersOf(q), `Quote #${q.number} approved by ${name} (${money(t.total)}).${due ? ` They're paying the ${money(due)} deposit now; you'll be told when it's paid.` : ' Ready to convert to a job.'}`, `/quotes/${q.id}`);
    // Straight to the deposit payment.
    if (due && !req.user && await ctx.depositCheckout(req, res, fresh)) return;
    return res.redirect(`/q/${req.params.token}?done=${due ? 'approved_pay' : 'approved'}${due ? '#pay' : ''}`);
  }
  res.redirect(`/q/${req.params.token}?done=approved`);
});
// Customer picks between optional items (radio buttons) or adds/removes an add-on (checkbox), before approving.
app.post('/q/:token/options', (req, res) => {
  const q = publicGuard(req, res); if (!q) return;
  const back = `/q/${req.params.token}`;
  if (req.user) return res.redirect(`${back}#items`);
  if (q.stage !== 'quote' || q.status === 'approved') return res.redirect(`${back}?done=options_locked#items`);
  const items = db.prepare('SELECT id, description, option_group, option_selected, option_recommended FROM quote_items WHERE quote_id = ? ORDER BY position, id').all(q.id);
  const chosen = [];
  for (const g of optionGroupsOf(items)) {
    if (g.single) {
      const on = Boolean(req.body[`addon_${g.ids[0]}`]);
      db.prepare('UPDATE quote_items SET option_selected = ? WHERE id = ?').run(on ? 1 : 0, g.ids[0]);
      if (on) chosen.push(items.find(i => i.id === g.ids[0]).description);
    } else {
      const pick = Number(req.body[`group_${g.ids[0]}`]);
      if (!g.ids.includes(pick)) continue;
      for (const id of g.ids) db.prepare('UPDATE quote_items SET option_selected = ? WHERE id = ?').run(id === pick ? 1 : 0, id);
      chosen.push(items.find(i => i.id === pick).description);
    }
  }
  normalizeOptions(q.id);
  const before = q.total;
  saveTotal(q.id);
  const after = db.prepare('SELECT total FROM quotes WHERE id = ?').get(q.id).total;
  if (Math.abs((before || 0) - after) >= 0.005 || chosen.length) logEvent(q.id, 'Customer', 'Chose options', `${chosen.join(', ') || 'No add-ons'} · total ${money(after)}`, clientIp(req));
  res.redirect(`${back}?done=options#items`);
});
app.post('/q/:token/changes', (req, res) => {
  const q = publicGuard(req, res); if (!q) return;
  const name = signer(req.body), comment = String(req.body.comment || '').trim().slice(0, 2000);
  if (!name || !comment) return res.redirect(`/q/${req.params.token}?done=need_comment#changes`);
  if (q.status !== 'approved') {
    db.prepare('UPDATE quotes SET status = \'changes_requested\', updated_at = datetime(\'now\') WHERE id = ?').run(q.id);
    logEvent(q.id, `Customer: ${name}`, 'Requested changes to quote', comment, clientIp(req));
    notify(watchersOf(q), `${name} asked for changes on quote #${q.number}: "${comment.slice(0, 120)}"`, `/quotes/${q.id}`);
  }
  res.redirect(`/q/${req.params.token}?done=changes`);
});
app.post('/q/:token/mockups/:mid/respond', (req, res) => {
  const q = publicGuard(req, res); if (!q) return;
  const m = db.prepare('SELECT * FROM mockups WHERE id = ? AND quote_id = ?').get(Number(req.params.mid), q.id);
  if (!m) return res.sendStatus(404);
  const name = signer(req.body), comment = String(req.body.comment || '').trim().slice(0, 2000);
  const decision = req.body.decision === 'approve' ? 'approved' : 'changes';
  // Once a mockup is approved, or the job is invoiced, the answer is locked; ask the shop to reopen it.
  if (m.status === 'approved' || q.stage === 'invoice') return res.redirect(`/q/${req.params.token}?done=mockup_locked#mockup-${m.id}`);
  if (!name || (decision === 'changes' && !comment)) return res.redirect(`/q/${req.params.token}?done=need_mockup_${m.id}#mockup-${m.id}`);
  const mkName = mockupTitle(m.label, db.prepare('SELECT COUNT(*) AS n FROM mockups WHERE quote_id = ? AND id < ?').get(m.quote_id, m.id).n);
  db.prepare('UPDATE mockups SET status = ?, response_name = ?, response_comment = ?, responded_at = datetime(\'now\'), response_ip = ?, changes_seen_id = ? WHERE id = ?')
    .run(decision, name, comment || null, clientIp(req), decision === 'changes' ? db.prepare('SELECT MAX(id) AS n FROM mockups WHERE quote_id = ?').get(q.id).n : null, m.id);
  logEvent(q.id, `Customer: ${name}`, decision === 'approved' ? 'Approved mockup' : 'Requested mockup changes',
    `${m.label || m.original_name}${comment ? ': ' + comment : ''}`, clientIp(req));
  db.prepare('UPDATE quotes SET updated_at = datetime(\'now\') WHERE id = ?').run(q.id);
  notify(watchersOf(q), decision === 'approved'
    ? `${name} approved mockup "${mkName}" on #${q.number}`
    : `${name} wants changes to mockup "${mkName}" on #${q.number}: "${comment.slice(0, 120)}"`, `/quotes/${q.id}#mockups`);
  res.redirect(`/q/${req.params.token}?done=mockup#mockup-${m.id}`);
});

// ---------- jobs, invoices, dashboard, calendar, time clock, expenses, reports ----------
const ctx = {
  db, logEvent, getSetting, requireLogin, requireOwner, flash, money, fmtDate, fmtDay, localDate, addDays,
  loadQuote, clientIp, shopInfo, typeName, notify, ownerIds, watchersOf, followUpDays, FOLLOWUP_SQL,
  JOB_STATUSES, STATUS_LABELS, STAGE_LABELS, UPLOAD_DIR, requirePerm, screenExtra, twoFactor, sessionStore, bcrypt, secretKey: () => process.env.SESSION_SECRET || getSessionSecret(), multer, crypto, path, fs, Pricing, setSetting, pricingConfig, validType, Perm, fixFileName, DATA_DIR,
  designFromBody, itemFromBody, productFromBody, customerFromBody, quoteConfig, isLocked, designIdsFor, saveTotal, parse, lateHandlers, defaultScreens, screenExtra
};
require('./lib/payments').init(ctx);
require('./lib/requests')(app, ctx);
require('./lib/email')(app, ctx);
require('./lib/labels')(app, ctx);
require('./lib/backup')(app, ctx);
require('./lib/importCustomers')(app, ctx);
require('./lib/twofactorRoutes')(app, ctx);
require('./lib/estimate')(app, ctx);
require('./lib/statements')(app, ctx);
require('./lib/archive')(app, ctx);
require('./lib/suppliers')(app, ctx);
require('./lib/api')(app, ctx);
require('./lib/ai')(app, ctx);
require('./lib/search')(app, ctx);
require('./lib/workflow')(app, ctx);
require('./lib/production')(app, ctx);
require('./lib/capacity')(app, ctx);
require('./lib/northpay')(app, ctx);
require('./lib/stores')(app, ctx);
require('./lib/quotepay')(app, ctx);
require('./lib/copyquote')(app, ctx);
require('./lib/contacts')(app, ctx);
ctx.makeZip = require('./lib/zip');
require('./lib/stickers')(app, ctx);
require('./lib/promo')(app, ctx);
require('./lib/site')(app, ctx);
require('./lib/timeclock')(app, ctx);
require('./lib/expenses')(app, ctx);
require('./lib/reports')(app, ctx);

// ---------- errors ----------
app.use((req, res) => res.status(404).render('error', { title: 'Not found', message: 'That page doesn\'t exist.' }));
app.use((err, req, res, next) => {
  // A short code to match what the person saw with the details in the log (Render → Logs).
  const ref = Date.now().toString(36).slice(-6).toUpperCase();
  console.error(`[error ${ref}] ${req.method} ${req.path} (app version ${APP_VERSION})\n`, err);
  const upload = UPLOAD_CHECK.checked && !UPLOAD_CHECK.ok ? ' The last upload looks incomplete (some files are missing or from an older version), which is the likely cause: upload the whole app again.' : '';
  const message = `The app hit an error (code ${ref}, version ${APP_VERSION}).${upload} The details are in the app's log: in Render, open the service and click Logs, then search for ${ref}.`;
  if (res.headersSent) return;
  res.status(500).render('error', { title: 'Something went wrong', message }, (renderErr, html) => {
    if (!renderErr) return res.send(html);
    // Even the error page failed (e.g. mismatched files): fall back to a bare page that can't fail.
    console.error(`[error ${ref}] the error page also failed:`, renderErr.message);
    const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
    res.type('html').send(`<!DOCTYPE html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Something went wrong</title>
      <body style="font-family:system-ui,sans-serif;max-width:640px;margin:48px auto;padding:0 16px;line-height:1.5"><h1>Something went wrong</h1><p>${esc(message)}</p><p><a href="/">Go back</a></p></body>`);
  });
});

const server = app.listen(PORT, () => {
  console.log(`\n  Quote app running:  http://localhost:${PORT}\n  Press Ctrl+C to stop.\n`);
});
// The host stops the app with SIGTERM on every update; finish open requests and close the database cleanly.
for (const sig of ['SIGTERM', 'SIGINT']) process.once(sig, () => {
  server.close(() => { try { db.close(); } catch {} process.exit(0); });
  setTimeout(() => process.exit(0), 8000).unref();
});
