// Employee time clock: clock in/out, owner corrections, hours by employee and department.
module.exports = function (app, ctx) {
  const { db, requireLogin, flash, localDate, addDays, Pricing } = ctx;

  const isYmd = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
  // "2026-12-10T08:30" typed in the browser is local time on this computer.
  const fromLocalInput = v => { if (!v) return null; const d = new Date(v); return isNaN(d) ? null : d.toISOString(); };
  const toLocalInput = iso => { if (!iso) return ''; const d = new Date(iso); const z = new Date(d.getTime() - d.getTimezoneOffset() * 60000); return z.toISOString().slice(0, 16); };
  const startOfDayIso = ymd => new Date(ymd + 'T00:00:00').toISOString();
  const fmtTime = iso => (iso ? new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }) : '');
  const fmtDayOf = iso => (iso ? new Date(iso).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }) : '');

  // Entries in a date range (by local clock-in date), with hours and labor cost.
  function timeEntries({ from, to, userId, deptId }) {
    let where = 'te.clock_in >= ? AND te.clock_in < ?';
    const args = [startOfDayIso(from), startOfDayIso(addDays(to, 1))];
    if (userId) { where += ' AND te.user_id = ?'; args.push(userId); }
    if (deptId) { where += ' AND te.department_id = ?'; args.push(deptId); }
    const now = Date.now();
    return db.prepare(`SELECT te.*, u.name AS user_name, u.hourly_rate, d.name AS department_name
      FROM time_entries te JOIN users u ON u.id = te.user_id LEFT JOIN departments d ON d.id = te.department_id
      WHERE ${where} ORDER BY u.name, te.clock_in`).all(...args).map(e => {
      const end = e.clock_out ? new Date(e.clock_out).getTime() : now;
      const hours = Math.max(0, (end - new Date(e.clock_in).getTime()) / 3600000);
      return { ...e, hours: Math.round(hours * 100) / 100, open: !e.clock_out, cost: e.hourly_rate ? Pricing.r2(hours * e.hourly_rate) : null,
        day: fmtDayOf(e.clock_in), inTime: fmtTime(e.clock_in), outTime: fmtTime(e.clock_out) };
    });
  }
  function summarize(entries) {
    const by = key => {
      const m = new Map();
      for (const e of entries) {
        const k = e[key] || 'No department';
        const r = m.get(k) || { name: k, hours: 0, cost: 0, entries: 0, missingRate: false };
        r.hours += e.hours; r.entries++;
        if (e.cost === null) r.missingRate = true; else r.cost += e.cost;
        m.set(k, r);
      }
      return [...m.values()].map(r => ({ ...r, hours: Math.round(r.hours * 100) / 100, cost: Pricing.r2(r.cost) }));
    };
    const hours = Math.round(entries.reduce((s, e) => s + e.hours, 0) * 100) / 100;
    const cost = Pricing.r2(entries.reduce((s, e) => s + (e.cost || 0), 0));
    return { byUser: by('user_name'), byDept: by('department_name'), hours, cost, open: entries.filter(e => e.open).length };
  }
  ctx.timeEntries = timeEntries;
  ctx.summarizeTime = summarize;
  ctx.toLocalInput = toLocalInput;

  const departments = () => db.prepare('SELECT * FROM departments WHERE active = 1 ORDER BY name').all();
  const back = (req, res) => res.redirect(req.get('Referer') || '/time');

  // ---------- clock in / out ----------
  app.post('/clock/in', requireLogin, (req, res) => {
    const open = db.prepare('SELECT id FROM time_entries WHERE user_id = ? AND clock_out IS NULL').get(req.user.id);
    if (open) { flash(req, 'err', 'You\'re already clocked in.'); return back(req, res); }
    const u = db.prepare('SELECT department_id FROM users WHERE id = ?').get(req.user.id);
    const dept = Number(req.body.department_id) || u.department_id || null;
    db.prepare('INSERT INTO time_entries (user_id, department_id, clock_in) VALUES (?, ?, ?)').run(req.user.id, dept, new Date().toISOString());
    flash(req, 'ok', `Clocked in at ${fmtTime(new Date().toISOString())}.`);
    back(req, res);
  });
  app.post('/clock/out', requireLogin, (req, res) => {
    const open = db.prepare('SELECT * FROM time_entries WHERE user_id = ? AND clock_out IS NULL ORDER BY id DESC LIMIT 1').get(req.user.id);
    if (!open) { flash(req, 'err', 'You\'re not clocked in.'); return back(req, res); }
    const now = new Date().toISOString();
    db.prepare('UPDATE time_entries SET clock_out = ?, note = COALESCE(?, note) WHERE id = ?').run(now, String(req.body.note || '').trim() || null, open.id);
    const hrs = (new Date(now) - new Date(open.clock_in)) / 3600000;
    flash(req, 'ok', `Clocked out at ${fmtTime(now)}. That shift: ${hrs.toFixed(2)} hours.`);
    back(req, res);
  });

  // ---------- timesheets ----------
  app.get('/time', requireLogin, (req, res) => {
    const owner = req.can('manage_time');
    const today = localDate();
    const f = {
      from: isYmd(req.query.from) ? req.query.from : addDays(today, -13),
      to: isYmd(req.query.to) ? req.query.to : today,
      user: owner ? Number(req.query.user) || 0 : req.user.id,
      dept: Number(req.query.dept) || 0
    };
    const entries = timeEntries({ from: f.from, to: f.to, userId: f.user, deptId: f.dept });
    const users = owner ? db.prepare('SELECT id, name FROM users ORDER BY active DESC, name').all() : [];
    const onClock = owner ? db.prepare(`SELECT te.*, u.name AS user_name FROM time_entries te JOIN users u ON u.id = te.user_id
      WHERE te.clock_out IS NULL ORDER BY te.clock_in`).all().map(e => ({ ...e, inTime: fmtTime(e.clock_in), day: fmtDayOf(e.clock_in) })) : [];
    res.render('time', { title: owner ? 'Time clock' : 'My time', owner, f, entries, sum: summarize(entries), users, departments: departments(), onClock, nowInput: toLocalInput(new Date().toISOString()) });
  });

  function entryFromBody(b) {
    const clockIn = fromLocalInput(b.clock_in), clockOut = fromLocalInput(b.clock_out);
    if (!clockIn) return { error: 'Enter a clock-in time.' };
    if (clockOut && clockOut <= clockIn) return { error: 'Clock-out must be after clock-in.' };
    return { clockIn, clockOut, dept: Number(b.department_id) || null, note: String(b.note || '').trim().slice(0, 300) || null };
  }
  app.post('/time', requireLogin, ctx.requirePerm('manage_time'), (req, res) => {
    const e = entryFromBody(req.body);
    const userId = Number(req.body.user_id);
    if (!userId) e.error = 'Choose an employee.';
    if (e.error) { flash(req, 'err', e.error); return back(req, res); }
    db.prepare('INSERT INTO time_entries (user_id, department_id, clock_in, clock_out, note, edited_by) VALUES (?, ?, ?, ?, ?, ?)')
      .run(userId, e.dept, e.clockIn, e.clockOut, e.note, req.user.id);
    flash(req, 'ok', 'Time entry added.');
    back(req, res);
  });
  app.get('/time/:id/edit', requireLogin, ctx.requirePerm('manage_time'), (req, res) => {
    const entry = db.prepare('SELECT te.*, u.name AS user_name FROM time_entries te JOIN users u ON u.id = te.user_id WHERE te.id = ?').get(Number(req.params.id));
    if (!entry) return res.redirect('/time');
    res.render('time_edit', { title: 'Edit time entry', entry, departments: departments(), toLocalInput, backTo: req.get('Referer') || '/time' });
  });
  app.post('/time/:id', requireLogin, ctx.requirePerm('manage_time'), (req, res) => {
    const e = entryFromBody(req.body);
    if (e.error) { flash(req, 'err', e.error); return res.redirect(`/time/${req.params.id}/edit`); }
    db.prepare('UPDATE time_entries SET department_id = ?, clock_in = ?, clock_out = ?, note = ?, edited_by = ? WHERE id = ?')
      .run(e.dept, e.clockIn, e.clockOut, e.note, req.user.id, Number(req.params.id));
    flash(req, 'ok', 'Time entry saved.');
    const to = String(req.body.back || '');
    res.redirect(to.startsWith('/') && !to.startsWith('//') ? to : '/time');
  });
  app.post('/time/:id/delete', requireLogin, ctx.requirePerm('manage_time'), (req, res) => {
    db.prepare('DELETE FROM time_entries WHERE id = ?').run(Number(req.params.id));
    flash(req, 'ok', 'Time entry deleted.');
    res.redirect('/time');
  });
};
