// Employee time clock: clock in/out, owner corrections, hours by employee and department.
// 6-digit PINs each person picks. Easy ones are refused.
const COMMON = new Set(['123456', '654321', '121212', '112233', '123123', '159753', '147258', '258369', '789456', '102030', '696969', '159357', '147852', '963852', '753951', '135790', '246810', '098765', '012345', '789123', '456789', '987654', '852456', '741852', '369258', '142536', '112358', '314159', '271828']);
function pinProblem(pin) {
  if (!/^\d{6}$/.test(pin)) return 'The PIN must be exactly 6 digits.';
  if (new Set(pin).size < 3) return 'That PIN is too easy. Use at least 3 different digits.';
  const steps = [...pin].slice(1).map((d, i) => (Number(d) - Number(pin[i]) + 10) % 10);
  if (steps.every(x => x === steps[0])) return 'That PIN is too easy. Don\'t use a straight run like 123456 or 135791.';
  if (/^(\d\d)\1\1$/.test(pin) || /^(\d{3})\1$/.test(pin) || /^(\d)\1(\d)\2(\d)\3$/.test(pin)) return 'That PIN is too easy. Don\'t use a repeating pattern like 123123 or 112233.';
  if (COMMON.has(pin)) return 'That PIN is too common. Pick another one.';
  if (/^(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])(\d\d)$/.test(pin) || /^(19|20)\d\d(0[1-9]|1[0-2])$/.test(pin)) return 'Don\'t use a date, like a birthday. Pick another one.';
  return null;
}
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
  const LOC_DEFAULTS = { ask: 'phones', requireOnPhones: false, shopLat: null, shopLng: null, radiusFt: 800, pinClock: true };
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
    if (st === 'pin') return { text: 'Shop PIN', cls: 'ok', title: 'Clocked with a PIN on a shop computer' };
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
  // The punch itself, shared by the header buttons and the shop PIN clock.
  function punchIn(userId, dept, loc) {
    const open = db.prepare('SELECT * FROM time_entries WHERE user_id = ? AND clock_out IS NULL ORDER BY id DESC LIMIT 1').get(userId);
    if (open) return { already: open };
    const u = db.prepare('SELECT department_id FROM users WHERE id = ?').get(userId);
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO time_entries (user_id, department_id, clock_in, in_lat, in_lng, in_acc, in_loc, in_ip) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(userId, dept || u.department_id || null, now, loc.lat, loc.lng, loc.acc, loc.status, loc.ip);
    return { at: now };
  }
  function punchOut(userId, note, loc) {
    const open = db.prepare('SELECT * FROM time_entries WHERE user_id = ? AND clock_out IS NULL ORDER BY id DESC LIMIT 1').get(userId);
    if (!open) return { notIn: true };
    const now = new Date().toISOString();
    db.prepare(`UPDATE time_entries SET clock_out = ?, note = COALESCE(?, note), out_lat = ?, out_lng = ?, out_acc = ?, out_loc = ?, out_ip = ? WHERE id = ?`)
      .run(now, String(note || '').trim().slice(0, 300) || null, loc.lat, loc.lng, loc.acc, loc.status, loc.ip, open.id);
    return { at: now, hours: (new Date(now) - new Date(open.clock_in)) / 3600000 };
  }

  app.post('/clock/in', requireLogin, (req, res) => {
    if (pinClockOn(req)) { flash(req, 'err', 'At the shop, clock in and out with your PIN.'); return res.redirect('/timeclock'); }
    const loc = locFromBody(req);
    if (locationRequiredButMissing(req, loc)) { flash(req, 'err', NEED_LOC); return back(req, res); }
    const r = punchIn(req.user.id, Number(req.body.department_id), loc);
    if (r.already) flash(req, 'err', 'You\'re already clocked in.');
    else flash(req, 'ok', `Clocked in at ${fmtTime(r.at)}.`);
    back(req, res);
  });
  app.post('/clock/out', requireLogin, (req, res) => {
    if (pinClockOn(req)) { flash(req, 'err', 'At the shop, clock in and out with your PIN.'); return res.redirect('/timeclock'); }
    const loc = locFromBody(req);
    if (locationRequiredButMissing(req, loc)) { flash(req, 'err', NEED_LOC); return back(req, res); }
    const r = punchOut(req.user.id, req.body.note, loc);
    if (r.notIn) flash(req, 'err', 'You\'re not clocked in.');
    else flash(req, 'ok', `Clocked out at ${fmtTime(r.at)}. That shift: ${r.hours.toFixed(2)} hours.`);
    back(req, res);
  });

  // ---------- shop PIN clock ----------
  // On a computer at the shop (the shop's internet, from Admin -> Sign-in security) that's already
  // signed in, anyone can click Clock in / Clock out and type their 4-digit PIN. Away from the
  // shop the PIN does nothing: people sign in with their own username and password.
  if (!db.prepare('PRAGMA table_info(users)').all().some(c => c.name === 'clock_pin')) db.exec('ALTER TABLE users ADD COLUMN clock_pin TEXT');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS users_clock_pin ON users(clock_pin) WHERE clock_pin IS NOT NULL');
  const crypto = require('crypto');
  function pinKey() {
    let k = ctx.getSetting('clockPinKey', null);
    if (!k) { k = crypto.randomBytes(32).toString('hex'); ctx.setSetting('clockPinKey', k); }
    return k;
  }
  const pinHash = pin => crypto.createHmac('sha256', pinKey()).update('clockpin|' + pin).digest('hex');
  ctx.clockPinProblem = pinProblem;
  // Set a PIN someone picked. Returns an error message, or null when saved.
  function setPin(userId, pin) {
    const bad = pinProblem(pin);
    if (bad) return bad;
    const h = pinHash(pin);
    if (db.prepare('SELECT 1 FROM users WHERE clock_pin = ? AND id != ?').get(h, userId)) return 'That PIN can\'t be used. Pick a different one.';
    db.prepare('UPDATE users SET clock_pin = ? WHERE id = ?').run(h, userId);
    return null;
  }
  // Each person gets 5 tries an hour at picking a PIN, so nobody can test which PINs are taken.
  const pickTries = new Map();
  function pickLimited(userId) {
    const now = Date.now(), list = (pickTries.get(userId) || []).filter(t => now - t < 3600000);
    list.push(now); pickTries.set(userId, list);
    return list.length > 5;
  }
  function pinClockOn(req) { return locSettings().pinClock !== false && onShopNetwork(String(req.ip || '').replace(/^::ffff:/, '')); }
  ctx.pinClockOn = pinClockOn;
  ctx.hasClockPin = userId => Boolean((db.prepare('SELECT clock_pin FROM users WHERE id = ?').get(userId) || {}).clock_pin);

  // Wrong PINs: 5 tries per computer, then a 5-minute wait.
  const pinFails = new Map();
  const PIN_TRIES = 5, PIN_WAIT = 5 * 60000;

  app.get('/timeclock', requireLogin, (req, res) => {
    const me = db.prepare('SELECT * FROM time_entries WHERE user_id = ? AND clock_out IS NULL ORDER BY id DESC LIMIT 1').get(req.user.id);
    const sec = ctx.twoFactor ? ctx.twoFactor.settings() : { shopNetworks: [] };
    res.render('timeclock', { title: 'Time clock', atShop: pinClockOn(req), pinOff: locSettings().pinClock === false,
      noNetworks: !(sec.shopNetworks || []).length, meIn: me ? fmtTime(me.clock_in) : null, isOwner: req.user.position === 'owner' });
  });
  app.post('/timeclock', requireLogin, (req, res) => {
    const ip = String(req.ip || '').replace(/^::ffff:/, '');
    if (!pinClockOn(req)) return res.status(403).json({ error: 'The PIN clock only works on a computer at the shop. Sign in with your own username and password to clock in.' });
    const f = pinFails.get(ip);
    if (f && f.until > Date.now()) return res.status(429).json({ error: `Too many wrong PINs. Try again in ${Math.ceil((f.until - Date.now()) / 60000)} minute(s).` });
    const pin = String(req.body.pin || '').replace(/\D/g, '');
    const u = /^\d{6}$/.test(pin) ? db.prepare('SELECT id, name FROM users WHERE clock_pin = ? AND active = 1').get(pinHash(pin)) : null;
    if (!u) {
      const n = (f && f.until <= Date.now() && f.count >= PIN_TRIES ? 0 : (f ? f.count : 0)) + 1;
      pinFails.set(ip, { count: n, until: n >= PIN_TRIES ? Date.now() + PIN_WAIT : 0 });
      if (n >= PIN_TRIES) ctx.logEvent(null, req.user.name, 'Time clock locked after wrong PINs', `${PIN_TRIES} wrong PINs`, ctx.clientIp(req));
      return res.status(400).json({ error: n >= PIN_TRIES ? 'Too many wrong PINs. Try again in 5 minutes.' : 'That PIN didn\'t match. Try again.' });
    }
    pinFails.delete(ip);
    const loc = { lat: null, lng: null, acc: null, status: 'pin', ip };
    const first = u.name.split(' ')[0];
    // Clocked in already? Then this clocks them out, and the other way around.
    const open = db.prepare('SELECT id FROM time_entries WHERE user_id = ? AND clock_out IS NULL').get(u.id);
    if (!open) {
      const r = punchIn(u.id, null, loc);
      return res.json({ ok: true, dir: 'in', name: first, msg: `${first}, you're clocked IN at ${fmtTime(r.at)}.` });
    }
    const r = punchOut(u.id, null, loc);
    return res.json({ ok: true, dir: 'out', name: first, msg: `${first}, you're clocked OUT at ${fmtTime(r.at)}. That shift: ${r.hours.toFixed(2)} hours.` });
  });
  // Your own PIN (My account): needs your password, so nobody can set it on a computer you left signed in.
  app.post('/account/clock-pin', requireLogin, (req, res) => {
    const back = '/account#clockpin';
    if (req.body.remove) {
      db.prepare('UPDATE users SET clock_pin = NULL WHERE id = ?').run(req.user.id);
      flash(req, 'ok', 'Your time clock PIN is turned off.'); return res.redirect(back);
    }
    const u = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.user.id);
    if (!require('bcryptjs').compareSync(String(req.body.password || ''), u.password_hash)) { flash(req, 'err', 'Your password didn\'t match. The PIN wasn\'t saved.'); return res.redirect(back); }
    const pin = String(req.body.pin || '').trim(), pin2 = String(req.body.pin2 || '').trim();
    if (pin !== pin2) { flash(req, 'err', 'The two PINs didn\'t match. Type the same PIN twice.'); return res.redirect(back); }
    if (pickLimited(req.user.id)) { flash(req, 'err', 'Too many tries. Wait an hour and try again.'); return res.redirect(back); }
    const err = setPin(req.user.id, pin);
    if (err) { flash(req, 'err', err); return res.redirect(back); }
    ctx.logEvent(null, req.user.name, 'Set a time clock PIN', req.user.name, ctx.clientIp(req));
    flash(req, 'ok', 'Your time clock PIN is saved. At the shop, click Clock in/out and type it.');
    res.redirect(back);
  });
  // A manager typing in a PIN the employee picked (for someone who doesn't use the app), or turning one off.
  app.post('/team/:id(\\d+)/clock-pin', requireLogin, ctx.requirePerm('manage_team'), (req, res) => {
    const t = db.prepare('SELECT id, name, position, active FROM users WHERE id = ?').get(Number(req.params.id));
    if (!t || !t.active) return res.redirect('/team');
    const back = `/team#user-${t.id}`;
    if (t.position === 'owner' && req.user.position !== 'owner') { flash(req, 'err', 'Only an owner can do that for an owner.'); return res.redirect(back); }
    if (req.body.remove) {
      db.prepare('UPDATE users SET clock_pin = NULL WHERE id = ?').run(t.id);
      ctx.logEvent(null, req.user.name, 'Removed a time clock PIN', t.name, ctx.clientIp(req));
      flash(req, 'ok', `${t.name}'s time clock PIN is turned off.`);
      return res.redirect(back);
    }
    if (pickLimited(req.user.id)) { flash(req, 'err', 'Too many tries. Wait an hour and try again.'); return res.redirect(back); }
    const err = setPin(t.id, String(req.body.pin || '').trim());
    if (err) { flash(req, 'err', err); return res.redirect(back); }
    ctx.logEvent(null, req.user.name, 'Set a time clock PIN', t.name, ctx.clientIp(req));
    flash(req, 'ok', `${t.name}'s time clock PIN is saved.`);
    res.redirect(back);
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
    ctx.setSetting('timeclockLocation', { ask, requireOnPhones: Boolean(b.requireOnPhones) && ask !== 'off', shopLat, shopLng, radiusFt, pinClock: Boolean(b.pinClock) });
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
module.exports.pinProblem = pinProblem;
