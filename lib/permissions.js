// Positions and permissions.
// Every page and action is checked here, in one place, before it runs.
// Owners can change what each position may do on Admin -> Positions & permissions.

const POSITIONS = [
  { id: 'production', name: 'Production' },
  { id: 'design', name: 'Graphic Design' },
  { id: 'sales', name: 'Sales' },
  { id: 'dept_manager', name: 'Dept Manager' },
  { id: 'manager', name: 'Manager' },
  { id: 'owner', name: 'Owner' }
];

const PERMS = [
  { id: 'view_quotes', group: 'Quotes & customers', name: 'See quotes and customers' },
  { id: 'edit_quotes', group: 'Quotes & customers', name: 'Create and change quotes, customers, designs and mockups' },
  { id: 'view_jobs', group: 'Jobs', name: 'See jobs and the production calendar' },
  { id: 'job_status', group: 'Jobs', name: 'Update job status only (ordered, in production, complete)' },
  { id: 'edit_jobs', group: 'Jobs', name: 'Schedule, assign and change jobs' },
  { id: 'shop_floor', group: 'Jobs', name: 'Update jobs from the work order: department status, blanks counted in, notes and photos' },
  { id: 'override_holds', group: 'Jobs', name: 'Schedule a job that is on hold (mockup not approved or blanks not in)' },
  { id: 'approve_rush', group: 'Jobs', name: 'Sign off on rush dates (sooner than the soonest date, or a fully booked day)' },
  { id: 'see_prices', group: 'Jobs', name: 'See prices and totals (without this, jobs open as a work order with no prices)' },
  { id: 'view_invoices', group: 'Money', name: 'See invoices, payments and sales totals' },
  { id: 'edit_invoices', group: 'Money', name: 'Create invoices and record payments' },
  { id: 'manage_website', group: 'Website', name: 'Manage the public website: products and home page text' },
  { id: 'take_payments', group: 'Money', name: 'Take card payments in the shop and record payments and deposits' },
  { id: 'skip_deposit', group: 'Money', name: 'Start a job before its required deposit is paid' },
  { id: 'set_credit', group: 'Money', name: 'Set up charge accounts and credit limits' },
  { id: 'void_invoices', group: 'Money', name: 'Void invoices and delete payments' },
  { id: 'edit_locked', group: 'Money', name: 'Change approved jobs and invoices without reopening them' },
  { id: 'statements', group: 'Money', name: 'Send statements, set interest rates and waive interest' },
  { id: 'order_blanks', group: 'Money', name: 'Order blanks from SanMar and S&S' },
  { id: 'manage_stores', group: 'Webstores', name: 'Create and run team webstores, see their orders and sales' },
  { id: 'archive', group: 'Admin', name: 'Archive and restore customers, quotes, jobs and invoices' },
  { id: 'view_reports', group: 'Reports', name: 'See all reports' },
  { id: 'view_reports_dept', group: 'Reports', name: 'See reports for their own department only' },
  { id: 'manage_time', group: 'Time & expenses', name: "See everyone's time and fix punches" },
  { id: 'manage_expenses', group: 'Time & expenses', name: "See and change everyone's expenses" },
  { id: 'edit_pricing', group: 'Admin', name: 'See and change pricing' },
  { id: 'manage_team', group: 'Admin', name: 'Add and change employees and departments' },
  { id: 'manage_settings', group: 'Admin', name: 'Change shop settings and logo' }
];
// Everyone can always: use the dashboard, clock in/out, see their own time, enter their own expenses.
// Only Owners can change this permission table.

const EDITOR = ['view_quotes', 'edit_quotes', 'view_jobs', 'job_status', 'edit_jobs', 'see_prices', 'shop_floor'];
const DEFAULTS = {
  production: ['view_jobs', 'shop_floor'],
  design: [...EDITOR],
  sales: [...EDITOR, 'view_invoices', 'edit_invoices', 'manage_stores', 'take_payments'],
  dept_manager: [...EDITOR, 'view_invoices', 'edit_invoices', 'view_reports_dept', 'manage_stores', 'take_payments'],
  manager: PERMS.map(p => p.id),
  owner: PERMS.map(p => p.id)
};

module.exports = function (app, { db, getSetting, setSetting }) {
  const positionIds = POSITIONS.map(p => p.id);
  const permIds = new Set(PERMS.map(p => p.id));
  const matrix = () => {
    const saved = getSetting('permissions', null) || {};
    const out = {};
    // Permissions added after the table was last saved start with their default setting.
    const known = new Set(Array.isArray(saved.__known) ? saved.__known : PERMS.map(p => p.id).filter(p => !['edit_locked', 'statements', 'order_blanks', 'archive', 'manage_stores', 'take_payments', 'skip_deposit', 'set_credit', 'manage_website', 'shop_floor', 'override_holds', 'approve_rush'].includes(p)));
    for (const pos of positionIds) {
      if (pos === 'owner') { out[pos] = [...permIds]; continue; }
      if (!Array.isArray(saved[pos])) { out[pos] = DEFAULTS[pos]; continue; }
      out[pos] = [...permIds].filter(p => known.has(p) ? saved[pos].includes(p) : DEFAULTS[pos].includes(p));
    }
    return out;
  };
  const positionName = id => (POSITIONS.find(p => p.id === id) || { name: id || 'No position' }).name;
  const validPosition = id => (positionIds.includes(id) ? id : 'production');

  // ---- who can do what ----
  function attach(req, res, next) {
    const m = matrix();
    const perms = new Set(req.user ? (m[req.user.position] || []) : []);
    if (req.user) req.user.perms = perms;
    const can = (...any) => Boolean(req.user) && any.some(p => perms.has(p));
    req.can = can;
    res.locals.can = can;
    res.locals.POSITIONS = POSITIONS;
    res.locals.positionName = positionName;
    next();
  }

  // ---- the rulebook: [method, path pattern, permissions (any one is enough)] ----
  const RULES = [
    ['POST', /^\/stores(\/|$)/, ['manage_stores']],
    ['POST', /^\/quotes\/\d+\/webstore$/, ['manage_stores']],
    ['GET', /^\/quotes\/\d+\/copy$/, ['edit_quotes']],
    ['GET', /^\/website/, ['manage_website']],
    ['POST', /^\/website/, ['manage_website']],
    ['POST', /^\/quotes\/\d+\/copy$/, ['edit_quotes']],
    ['POST', /^\/quotes\/\d+\/deposit$/, ['edit_quotes', 'edit_invoices', 'take_payments']],
    ['POST', /^\/quotes\/\d+\/charge$/, ['take_payments', 'edit_invoices']],
    ['GET', /^\/quotes\/\d+\/card-paid/, ['take_payments', 'edit_invoices']],
    ['POST', /^\/customers\/\d+\/credit$/, ['set_credit']],
    ['POST', /^\/customers\/\d+\/merge$/, ['archive']],
    ['POST', /^\/customers\/duplicates/, ['archive']],
    ['GET', /^\/customers\/duplicates/, ['archive']],
    ['POST', /^\/quotes\/\d+\/contact$/, ['edit_quotes', 'edit_invoices']],
    ['POST', /^\/(customers|quotes)\/\d+\/(archive|restore)$/, ['archive']],
    ['POST', /^\/archive\//, ['archive']],
    ['GET', /^\/statements/, ['statements']],
    ['POST', /^\/statements/, ['statements']],
    ['POST', /^\/finance-charges/, ['statements']],
    ['GET', /^\/customers\/\d+\/statement/, ['statements']],
    ['POST', /^\/customers\/\d+\/statement/, ['statements']],
    ['GET', /^\/reports\/ar/, ['view_reports', 'statements']],
    ['GET', /^\/customers\/import/, ['manage_settings']],
    ['POST', /^\/customers\/import/, ['manage_settings']],
    ['GET', /^\/stores(\/|$)/, ['manage_stores']],
    ['GET', /^\/quotes(\/new)?$/, ['view_quotes']],
    ['GET', /^\/customers/, ['view_quotes']],
    ['GET', /^\/quotes\/\d+$/, ['view_quotes', 'view_jobs']],          // the page itself checks quote vs job
    ['GET', /^\/files\/mockups\//, ['view_quotes', 'view_jobs']],
    ['GET', /^\/quotes\/\d+\/label/, ['view_jobs', 'view_quotes']],
    ['GET', /^\/(jobs|calendar)(\/|$)/, ['view_jobs']],
    ['GET', /^\/invoices/, ['view_invoices']],
    ['GET', /^\/reports/, ['view_reports', 'view_reports_dept']],
    ['GET', /^\/pricing/, ['edit_pricing']],
    ['GET', /^\/team/, ['manage_team']],
    ['GET', /^\/settings\/email/, ['__owner']],
    ['GET', /^\/settings\/security/, ['__owner']],
    ['GET', /^\/settings\/api/, ['__owner']],
    ['GET', /^\/settings\/ai(\/|$)/, ['__owner']],
    ['GET', /^\/settings\/timeclock/, ['__owner']],
    ['GET', /^\/settings\/suppliers/, ['__owner']],
    ['POST', /^\/settings\/suppliers/, ['__owner']],
    ['GET', /^\/suppliers\//, ['edit_quotes', 'order_blanks']],
    ['GET', /^\/jobs\/\d+\/order-blanks/, ['order_blanks']],
    ['POST', /^\/jobs\/\d+\/order-blanks/, ['order_blanks']],
    ['POST', /^\/settings\/timeclock/, ['__owner']],
    ['POST', /^\/settings\/api/, ['__owner']],
    ['POST', /^\/settings\/ai(\/|$)/, ['__owner']],
    ['POST', /^\/settings\/security/, ['__owner']],
    ['POST', /^\/settings\/email/, ['__owner']],
    ['GET', /^\/settings/, ['manage_settings']],
    ['GET', /^\/positions/, ['__owner']],
    ['GET', /^\/backups/, ['__owner']],
    ['POST', /^\/backups/, ['__owner']],
    ['GET', /^\/time\/\d+\/edit/, ['manage_time']],
    ['GET', /^\/files\/requests\//, ['view_quotes', 'view_jobs']],   // production needs the customer's artwork
    ['GET', /^\/share-form/, ['view_quotes']],
    ['POST', /^\/share-form/, ['manage_settings']],
    ['POST', /^\/customers/, ['edit_quotes']],
    ['POST', /^\/quotes$/, ['edit_quotes']],
    ['POST', /^\/quotes\/\d+\/(email|texted)$/, ['edit_quotes', 'edit_invoices']],
    ['POST', /^\/quotes\/\d+\/payments\/\d+\/delete/, ['void_invoices']],
    ['POST', /^\/quotes\/\d+\/payments/, ['edit_invoices', 'take_payments']],
    ['POST', /^\/quotes\/\d+\/designs\/\d+\/inks$/, ['edit_quotes', 'edit_jobs']],
    ['POST', /^\/quotes\/\d+\/(details|designs|items|products|charges|reprice|send|reopen|delete|mockups|followup|convert)/, ['edit_quotes']],
    ['POST', /^\/jobs\/\d+\/schedule/, ['edit_jobs']],
    ['POST', /^\/jobs\/\d+\/estimate/, ['edit_jobs']],
    ['POST', /^\/jobs\/\d+\/status/, ['edit_jobs', 'job_status']],
    ['POST', /^\/jobs\/\d+\/(dept\/\d+|receive|notes)$/, ['edit_jobs', 'shop_floor']],
    ['POST', /^\/jobs\/\d+\/special$/, ['edit_jobs', 'edit_quotes']],
    ['GET', /^\/files\/jobnotes\//, ['view_jobs']],
    ['POST', /^\/jobs\/\d+\/invoice/, ['edit_invoices']],
    ['POST', /^\/invoices\/\d+\/void/, ['void_invoices']],
    ['POST', /^\/pricing/, ['edit_pricing']],
    ['POST', /^\/(team|departments)/, ['manage_team']],
    ['POST', /^\/settings/, ['manage_settings']],
    ['POST', /^\/positions/, ['__owner']],
    ['POST', /^\/time(\/\d+.*)?$/, ['manage_time']]
  ];
  function gate(req, res, next) {
    if (!req.user) return next();                       // not signed in: the page's own login check handles it
    const p = (req.path.toLowerCase().replace(/\/{2,}/g, '/').replace(/\/+$/, '')) || '/';
    const method = req.method === 'HEAD' ? 'GET' : req.method;
    const rule = RULES.find(([m, re]) => m === method && re.test(p));
    if (!rule) return next();
    const ok = rule[2].some(p => (p === '__owner' ? req.user.position === 'owner' : req.user.perms.has(p)));
    if (ok) return next();
    res.status(403).render('error', { title: 'Not available for your position',
      message: `Your position (${positionName(req.user.position)}) doesn't have access to this. Ask an owner or manager if you need it.` });
  }

  app.use(attach);
  app.use(gate);

  // ---- positions & permissions page (owners only) ----
  app.get('/positions', (req, res) => {
    if (!req.user || req.user.position !== 'owner') return res.redirect('/login');
    const counts = Object.fromEntries(db.prepare('SELECT position, COUNT(*) AS n FROM users WHERE active = 1 GROUP BY position').all().map(r => [r.position, r.n]));
    res.render('positions', { title: 'Positions & permissions', PERMS, matrix: matrix(), counts, DEFAULTS });
  });
  app.post('/positions', (req, res) => {
    if (!req.user || req.user.position !== 'owner') return res.redirect('/login');
    if (req.body.reset) { setSetting('permissions', { ...DEFAULTS, __known: PERMS.map(p => p.id) }); req.session.flash = { type: 'ok', msg: 'Permissions reset to the starting setup.' }; return res.redirect('/positions'); }
    const out = {};
    for (const pos of positionIds) {
      if (pos === 'owner') continue;
      out[pos] = PERMS.map(p => p.id).filter(p => req.body[`${pos}__${p}`]);
    }
    out.__known = PERMS.map(p => p.id);
    setSetting('permissions', out);
    req.session.flash = { type: 'ok', msg: 'Permissions saved. They apply right away.' };
    res.redirect('/positions');
  });

  return { POSITIONS, PERMS, positionName, validPosition, matrix };
};
module.exports.POSITIONS = POSITIONS;
