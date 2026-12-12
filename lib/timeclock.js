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

  // ---------- location at clock in / out ----------
  const LOC_DEFAULTS = { ask: 'phones', requireOnPhones: false, shopLat: null, shopLng: null, radiusFt: 800 };
  const locSettings = () => ({ ...LOC_DEFAULTS, ...(ctx.getSetting('timeclockLocation', null) || {}) });
  ctx.locSettings = locSettings;
  function locFromBody(req) {
    const b = req.body, ip = String(req.ip || '').replace(/^::ffff:/, '');
    const lat = Number(b.loc_lat), lng = Number(b.loc_lng), acc = Number(b.loc_acc);
    const ok = b.loc_status === 'ok' && b.loc_lat !== '' && Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && !(lat === 0 && lng === 0);
    const status = ok ? 'ok' : (['denied', 'unavailable'].includes(b.loc_status) ? b.loc_status : 'not_asked');
    return { lat: ok ? Math.round(lat * 1e6) / 1e6 : null, lng: ok ? Math.round(lng * 1e6) / 1e6 : null,
      acc: ok && Number.isFinite(acc) ? Math.min(100000, Math.max(0, Math.round(acc))) : null, status, ip, phone: b.loc_phone === '1' };
  }
  // Shop Wi-Fi counts as "at the shop" (addresses from Admin -> Sign-in security).
  const onShopNetwork = ip => Boolean(ip && ctx.twoFactor && ctx.twoFactor.atShop({ ip }));
  const miles = (a, b, c, d) => {
    const R = 3958.8, r = x => x * Math.PI / 180, dLat = r(c - a), dLng = r(d - b);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(r(a)) * Math.cos(r(c)) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  };
  // A short label for one punch: "At shop", "2.4 mi away", "Location blocked"...
  function where(e, side) {
    const s = locSettings(), lat = e[`${side}_lat`], lng = e[`${side}_lng`], acc = e[`${side}_acc`], st = e[`${side}_loc`], ip = e[`${side}_ip`];
    if (st === 'ok' && lat !== null) {
      const map = `https://www.google.com/maps?q=${lat},${lng}`;
      const accNote = acc ? ` (within about ${acc < 1609 ? Math.round(acc * 3.281) + ' ft' : (acc / 1609).toFixed(1) + ' mi'})` : '';
      if (s.shopLat === null) return { text: 'Location saved', cls: '', map, title: 'Set the shop location to see distance' + accNote };
      const mi = miles(s.shopLat, s.shopLng, lat, lng), ft = mi * 5280;
      if (ft <= s.radiusFt) return { text: 'At shop', cls: 'ok', map, title: 'At the shop' + accNote };
      return { text: mi < 0.1 ? `${Math.round(ft)} ft away` : `${mi.toFixed(mi < 10 ? 1 : 0)} mi away`, cls: 'warn', map, title: 'Distance from the shop' + accNote };
    }
    if (onShopNetwork(ip)) return { text: 'Shop Wi-Fi', cls: 'ok', title: 'Clocked from the shop\'s internet connection' };
    if (st === 'denied') return { text: 'Location blocked', cls: 'warn', title: 'The phone didn\'t allow location' };
    if (st === 'unavailable') return { text: 'No location', cls: 'warn', title: 'The phone couldn\'t find its location' };
    return null;
  }
  ctx.punchWhere = where;
  function locationRequiredButMissing(req, loc) {
    const s = locSettings();
    return s.requireOnPhones && loc.phone && loc.status !== 'ok' && !onShopNetwork(loc.ip);
  }
  const NEED_LOC = 'Location is required to clock in or out from a phone away from the shop. Allow location for this site in your phone\'s settings, then try again.';

  const departments = () => db.prepare('SELECT * FROM departments WHERE active = 1 ORDER BY name').all();
  const back = (req, res) => res.redirect(req.get('Referer') || '/time');

  // ---------- clock in / out ----------
  app.post('/clock/in', requireLogin, (req, res) => {
    const open = db.prepare('SELECT id FROM time_entries WHERE user_id = ? AND clock_out IS NULL').get(req.user.id);
    if (open) { flash(req, 'err', 'You\'re already clocked in.'); return back(req, res); }
    const u = db.prepare('SELECT department_id FROM users WHERE id = ?').get(req.user.id);
    const dept = Number(req.body.department_id) || u.department_id || null;
    const loc = locFromBody(req);
    if (locationRequiredButMissing(req, loc)) { flash(req, 'err', NEED_LOC); return back(req, res); }
    db.prepare(`INSERT INTO time_entries (user_id, department_id, clock_in, in_lat, in_lng, in_acc, in_loc, in_ip) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(req.user.id, dept, new Date().toISOString(), loc.lat, loc.lng, loc.acc, loc.status, loc.ip);
    flash(req, 'ok', `Clocked in at ${fmtTime(new Date().toISOString())}.`);
    back(req, res);
  });
  app.post('/clock/out', requireLogin, (req, res) => {
    const open = db.prepare('SELECT * FROM time_entries WHERE user_id = ? AND clock_out IS NULL ORDER BY id DESC LIMIT 1').get(req.user.id);
    if (!open) { flash(req, 'err', 'You\'re not clocked in.'); return back(req, res); }
    const now = new Date().toISOString();
    const loc = locFromBody(req);
    if (locationRequiredButMissing(req, loc)) { flash(req, 'err', NEED_LOC); return back(req, res); }
    db.prepare(`UPDATE time_entries SET clock_out = ?, note = COALESCE(?, note), out_lat = ?, out_lng = ?, out_acc = ?, out_loc = ?, out_ip = ? WHERE id = ?`)
      .run(now, String(req.body.note || '').trim().slice(0, 300) || null, loc.lat, loc.lng, loc.acc, loc.status, loc.ip, open.id);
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
    res.render('time', { title: owner ? 'Time clock' : 'My time', owner, where, locSet: locSettings(), isOwner: req.user.position === 'owner', f, entries, sum: summarize(entries), users, departments: departments(), onClock, nowInput: toLocalInput(new Date().toISOString()) });
  });

  // ---------- Admin -> Time clock location (owner only) ----------
  app.get('/settings/timeclock', requireLogin, ctx.requirePerm('__owner'), (req, res) =>
    res.render('settings_timeclock', { title: 'Time clock location', s: locSettings() }));
  app.post('/settings/timeclock', requireLogin, ctx.requirePerm('__owner'), (req, res) => {
    const b = req.body, cur = locSettings();
    const ask = ['phones', 'all', 'off'].includes(b.ask) ? b.ask : 'phones';
    let shopLat = cur.shopLat, shopLng = cur.shopLng;
    if (b.clearShop) { shopLat = null; shopLng = null; }
    else if (String(b.shopLat || '').trim() !== '' || String(b.shopLng || '').trim() !== '') {
      const la = Number(b.shopLat), ln = Number(b.shopLng);
      if (!Number.isFinite(la) || !Number.isFinite(ln) || Math.abs(la) > 90 || Math.abs(ln) > 180) { flash(req, 'err', 'The shop location needs a latitude and longitude, like 40.3916 and -111.8508.'); return res.redirect('/settings/timeclock'); }
      shopLat = Math.round(la * 1e6) / 1e6; shopLng = Math.round(ln * 1e6) / 1e6;
    }
    const radiusFt = Math.min(5280, Math.max(100, Math.round(Number(b.radiusFt) || 800)));
    ctx.setSetting('timeclockLocation', { ask, requireOnPhones: Boolean(b.requireOnPhones) && ask !== 'off', shopLat, shopLng, radiusFt });
    ctx.logEvent(null, req.user.name, 'Time clock location settings changed', `${ask}${b.requireOnPhones ? ', required on phones' : ''}`, ctx.clientIp(req));
    flash(req, 'ok', 'Saved.');
    res.redirect('/settings/timeclock');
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
