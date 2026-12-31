// Need-by dates (16.4): the soonest a customer can ask for is a week out, and days when a department is already
// booked (7+ hours of production on the calendar) can't be picked. Both numbers are settings.
// - Website checkout: only the departments the order needs (screen print, embroidery…).
// - Quote request form: any department (we don't know yet how it'll be made).
// - Staff (quotes and jobs): the same rules, but "Rush" lets staff pick a sooner or booked date anyway.
module.exports = function (app, ctx) {
  const { db, getSetting, setSetting, addDays, localDate, requireLogin, requirePerm, flash } = ctx;
  // maxHours: the limit for departments without their own. depts: { deptId: hours }.
  // Embroidery is worked out from the machines: estimates assume one embHeads-head machine per job, so a day holds
  // productive hours × all heads ÷ embHeads of estimated work (6.5 h × 22 heads ÷ 8 ≈ 17.9 h).
  const settings = () => ({ leadDays: 7, maxHours: 7, screenHours: 12, embHeadsTotal: 22, embDayHours: 6.5, depts: {}, rushFeeType: 'percent', rushFee: 0, ...(getSetting('capacity', {}) || {}) });
  const deptOf = m => Number((ctx.methodCalendarMap ? ctx.methodCalendarMap() : {})[m]) || null;
  function limitHours(deptId) {
    const s = settings(), id = Number(deptId);
    if (id && id === deptOf('embroidery')) {
      const heads = Math.max(1, Number((ctx.productionRates ? ctx.productionRates() : {}).embHeads) || 8);
      return Math.round(Number(s.embDayHours) * Number(s.embHeadsTotal) / heads * 10) / 10;
    }
    if (s.depts && s.depts[id] != null && s.depts[id] !== '') return Number(s.depts[id]);
    if (id && id === deptOf('screen')) return Number(s.screenHours);
    return Number(s.maxHours);
  }
  ctx.capacityLimit = limitHours;
  ctx.capacitySettings = settings;
  const isYmd = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));

  // Departments for a list of decoration methods (screen → Screen Print calendar…). Empty = every department.
  function deptsFor(methods) {
    const map = ctx.methodCalendarMap ? ctx.methodCalendarMap() : {};
    return [...new Set((methods || []).map(m => Number(map[m])).filter(Boolean))];
  }
  ctx.deptsForMethods = deptsFor;

  // Hours already on the calendar, per day and department, from today to `days` ahead.
  let memo = { at: 0, key: '', data: null };
  function load(days) {
    const key = `${localDate()}|${days}`;
    if (memo.key === key && Date.now() - memo.at < 60000) return memo.data;
    const from = localDate(), to = addDays(from, days);
    const byDay = {};                       // { ymd: { deptId: minutes, any: minutes } }
    const add = (d, dept, min) => { if (!min) return; const o = byDay[d] || (byDay[d] = {}); o[dept] = (o[dept] || 0) + min; };
    const jobs = db.prepare(`SELECT * FROM quotes WHERE stage = 'job' AND archived_at IS NULL AND job_status != 'complete'
      AND (production_date BETWEEN ? AND ? OR EXISTS (SELECT 1 FROM quote_departments x WHERE x.quote_id = quotes.id AND x.production_date BETWEEN ? AND ?))`).all(from, to, from, to);
    const deptRows = db.prepare('SELECT * FROM quote_departments WHERE quote_id = ?');
    const inRange = d => d && d >= from && d <= to;
    for (const j of jobs) {
      const mine = deptRows.all(j.id);
      if (mine.length) {
        for (const r of mine) {
          const d = r.production_date || j.production_date;               // same as the calendar: the job's date if the department has none
          if (r.status === 'done' || !inRange(d)) continue;
          const h = ctx.jobHours ? ctx.jobHours(j, r.department_id) : null; if (h) add(d, r.department_id, h.min);
        }
      } else if (inRange(j.production_date)) {
        const h = ctx.jobHours ? ctx.jobHours(j) : null;                  // a job on no calendar counts for every department
        if (h) add(j.production_date, 'any', h.min);
      }
    }
    memo = { at: Date.now(), key, data: byDay };
    return byDay;
  }
  ctx.capacityChanged = () => { memo.key = ''; };

  // { min: earliest date allowed, booked: [ymd…], leadDays, maxHours } for these departments (empty = any).
  function availability(depts, days = 180) {
    const s = settings(), byDay = load(days);
    const full = (id, o) => limitHours(id) > 0 && (o[id] || 0) + (o.any || 0) >= limitHours(id) * 60;
    const booked = Object.entries(byDay).filter(([, o]) => {
      const ids = depts.length ? depts : Object.keys(o).filter(k => k !== 'any');
      if (!ids.length) return Number(s.maxHours) > 0 && (o.any || 0) >= Number(s.maxHours) * 60;
      return ids.some(id => full(id, o));
    }).map(([d]) => d).sort();
    return { min: addDays(localDate(), Math.max(0, Number(s.leadDays) || 0)), booked, leadDays: Number(s.leadDays) || 0 };
  }
  ctx.dateAvailability = (methods) => availability(deptsFor(methods));
  ctx.quoteMethods = qid => db.prepare('SELECT DISTINCT method_id FROM designs WHERE quote_id = ?').all(Number(qid)).map(r => r.method_id);

  // null = fine; otherwise why the date can't be used.
  ctx.needByProblem = (date, methods) => {
    if (!isYmd(date)) return null;
    const a = ctx.dateAvailability(methods);
    const fmt = d => new Date(`${d}T12:00:00`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
    if (date < a.min) return `The soonest date we can promise is ${fmt(a.min)} (${a.leadDays} days out).`;
    if (a.booked.includes(date)) return `We're fully booked on ${fmt(date)}. Please pick another day.`;
    return null;
  };

  // Rush sign-off: staff can use a date that breaks the rules only if someone allowed to (approve_rush) signs off.
  ctx.rushApprovers = () => {
    const m = ctx.Perm.matrix();
    return db.prepare("SELECT id, name, position FROM users WHERE active = 1 ORDER BY name").all().filter(u => (m[u.position] || []).includes('approve_rush'));
  };
  // Returns { error } to refuse, or { ok, note } (note = text for the history when a rush was signed off).
  ctx.checkStaffDate = (req, q, date, methods) => {
    if (!isYmd(date) || date === q.due_date) return { ok: true };
    const prob = ctx.needByProblem(date, methods || ctx.quoteMethods(q.id));
    if (!prob) return { ok: true };
    if (!req.body.rush_date) return { error: `${prob} Tick "Rush" and get a sign-off to use it anyway.` };
    const who = ctx.rushApprovers().find(u => u.id === Number(req.body.rush_by));
    if (!who) return { error: 'A rush date needs a sign-off: pick who approved it.' };
    const reason = String(req.body.rush_reason || '').trim().replace(/\s+/g, ' ').slice(0, 200);
    const note = `${date}, approved by ${who.name}${who.id === req.user.id ? '' : ` (entered by ${req.user.name})`}. ${prob.replace(' Please pick another day.', '')}${reason ? ` Reason: ${reason}` : ''}`;
    return { ok: true, note, approver: who };
  };
  // The rush fee goes on the quote once (a "Rush charge" line), when a rush date is signed off. 0 = no fee.
  ctx.rushFeeFor = qid => {
    const s = settings(), fee = Number(s.rushFee) || 0;
    if (fee <= 0) return 0;
    if (s.rushFeeType === 'flat') return Math.round(fee * 100) / 100;
    const data = ctx.loadQuote(qid); if (!data) return 0;
    const charges = db.prepare('SELECT COALESCE(SUM(qty * unit_price), 0) AS t FROM charges WHERE quote_id = ?').get(qid).t;
    return Math.max(0, Math.round((Number(data.totals.subtotal) - charges) * fee) / 100);
  };
  function addRushFee(req, q) {
    if (db.prepare("SELECT 1 FROM charges WHERE quote_id = ? AND description LIKE 'Rush charge%'").get(q.id)) return null;
    const amt = ctx.rushFeeFor(q.id);
    if (!amt) return null;
    const s = settings();
    const label = s.rushFeeType === 'flat' ? 'Rush charge' : `Rush charge (${Number(s.rushFee)}%)`;
    db.prepare('INSERT INTO charges (quote_id, description, qty, unit_price) VALUES (?, ?, 1, ?)').run(q.id, label, amt);
    if (ctx.saveTotal) ctx.saveTotal(q.id, req);
    return { label, amt };
  }
  ctx.logRush = (req, q, r) => {
    if (!r || !r.note) return;
    const fee = addRushFee(req, q);
    if (fee) { r.note += ` ${fee.label} of ${ctx.money(fee.amt)} added.`; flash(req, 'ok', `Rush date signed off. ${fee.label} of ${ctx.money(fee.amt)} added to the quote.`); }
    ctx.logEvent(q.id, req.user.name, 'Rush date signed off', r.note, ctx.clientIp(req));
    if (r.approver && r.approver.id !== req.user.id && ctx.notify) ctx.notify([r.approver.id], `${req.user.name} entered a rush date you approved on #${q.number}: ${r.note}`, `/quotes/${q.id}`, req.user.id);
  };

  // Public: for the date pickers on the website and quote form.
  app.get('/site/availability', (req, res) => {
    const methods = String(req.query.m || '').split(',').filter(m => /^[a-z_]{2,30}$/.test(m)).slice(0, 6);
    res.set('Cache-Control', 'no-store');
    res.json(ctx.dateAvailability(methods));
  });

  // Settings (on Website → Online ordering).
  ctx.capacityDepartments = () => db.prepare('SELECT id, name FROM departments WHERE active = 1 AND production = 1 ORDER BY name').all()
    .map(d => ({ ...d, emb: d.id === deptOf('embroidery'), limit: limitHours(d.id), own: (settings().depts || {})[d.id] }));
  app.post('/website/capacity', requireLogin, requirePerm('manage_website'), (req, res) => {
    const num = (v, lo, hi, dflt, step = 0.25) => { const n = Number(v); return String(v ?? '').trim() !== '' && Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n / step) * step)) : dflt; };
    const cur = settings(), depts = {};
    for (const d of ctx.capacityDepartments()) {
      if (d.emb) continue;
      const v = req.body[`dept_${d.id}`];
      if (String(v ?? '').trim() !== '') depts[d.id] = num(v, 0, 48, cur.maxHours);
    }
    setSetting('capacity', {
      leadDays: num(req.body.leadDays, 0, 60, 7, 1), maxHours: cur.maxHours, screenHours: cur.screenHours, depts,
      embHeadsTotal: num(req.body.embHeadsTotal, 1, 200, cur.embHeadsTotal, 1), embDayHours: num(req.body.embDayHours, 0, 24, cur.embDayHours),
      rushFeeType: req.body.rushFeeType === 'flat' ? 'flat' : 'percent', rushFee: num(req.body.rushFee, 0, req.body.rushFeeType === 'flat' ? 10000 : 200, 0, 0.01)
    });
    memo.key = '';
    flash(req, 'ok', 'Need-by date rules saved.');
    res.redirect('/website#needby');
  });
};
