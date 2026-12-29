// Pages for 2-step sign-in: the code page after the password, "My account" setup, owner settings.
const QRCode = require('qrcode');
const Sms = require('./sms');

module.exports = function (app, ctx) {
  const { db, flash, requireLogin, requirePerm, clientIp, logEvent, twoFactor: tf, shopInfo, sessionStore, bcrypt } = ctx;
  const PENDING_MINUTES = 15, EMAIL_CODE_MINUTES = 10, MAX_TRIES = 5, MAX_SENDS = 3;
  const safeReturn = r => (typeof r === 'string' && /^\/(?![\/\\])/.test(r) ? r : '/dashboard');

  function pending(req) {
    const p = req.session.pending2fa;
    if (!p || Date.now() - p.created > PENDING_MINUTES * 60000) { delete req.session.pending2fa; return null; }
    const u = db.prepare('SELECT id, name, email, active, position, totp_secret, totp_last_step, sms_phone FROM users WHERE id = ?').get(p.userId);
    if (!u || !u.active) { delete req.session.pending2fa; return null; }
    return { p, u };
  }
  const methodsFor = u => ({ app: Boolean(u.totp_secret), sms: Boolean(Sms.ready() && u.sms_phone), email: Boolean(ctx.emailConfigured && ctx.emailConfigured() && u.email) });
  const newCode = () => String(require('crypto').randomInt(0, 1000000)).padStart(6, '0');
  // Caps texts per person per hour, so a stolen password can't be used to run up the texting bill.
  const smsHits = new Map();
  const smsAllowed = userId => { const now = Date.now(), list = (smsHits.get(userId) || []).filter(t => now - t < 3600000);
    if (list.length >= 6) { smsHits.set(userId, list); return false; } list.push(now); smsHits.set(userId, list); return true; };

  // Remembers sign-ins that were asked for a code (last 60), so the owner can spot a shop computer that wasn't recognized.
  function noteChallenge(req, userId) {
    try {
      const ua = String(req.get('user-agent') || '');
      const device = /iPhone|Android/.test(ua) ? 'Phone' : /iPad/.test(ua) ? 'Tablet' : /Windows/.test(ua) ? 'Windows PC' : /Macintosh/.test(ua) ? 'Mac' : 'Computer';
      db.prepare('INSERT INTO signin_challenges (user_id, ip, net, device) VALUES (?, ?, ?, ?)').run(userId, tf.normIp(req.ip), tf.networkFor(req.ip), device);
      db.prepare('DELETE FROM signin_challenges WHERE id NOT IN (SELECT id FROM signin_challenges ORDER BY id DESC LIMIT 60)').run();
    } catch (e) { console.error('[2fa] note:', e.message); }
  }
  const PASS_HOURS = 24;
  const passFor = userId => db.prepare("SELECT * FROM signin_passes WHERE user_id = ? AND used_at IS NULL AND expires_at > datetime('now') ORDER BY id DESC LIMIT 1").get(userId);

  // ---------- new employees: first sign-in ----------
  const GRACE_DAYS = 14;
  ctx.markSignedIn = userId => db.prepare("UPDATE users SET first_signin_at = datetime('now') WHERE id = ? AND first_signin_at IS NULL").run(userId);
  // The first sign-in may skip the code when: the owner allows it, the account is new (never signed in, made in the
  // last 14 days), and they have no way at all to get a code. Right after, they must set up an app or text codes.
  ctx.firstSigninGrace = u => {
    if (!tf.settings().firstSignin || u.first_signin_at) return false;
    if (!u.created_at || Date.now() - new Date(u.created_at.replace(' ', 'T') + 'Z') > GRACE_DAYS * 86400000) return false;
    const m = methodsFor(u);
    return !m.app && !m.sms && !m.email;
  };
  // Until they've set one up, only My account (and sign out) is open to them.
  ctx.setupGate = (req, res, next) => {
    if (!req.user || !req.session.mustSetup2fa) return next();
    const u = db.prepare('SELECT totp_secret, sms_phone FROM users WHERE id = ?').get(req.user.id);
    if (u.totp_secret || u.sms_phone) { delete req.session.mustSetup2fa; req.session.via = '2fa'; return next(); }
    res.locals.mustSetup2fa = true;
    if (/^\/(account|logout|static|healthz|logo|sw\.js|manifest)(\/|$|\.)/.test(req.path)) return next();
    if (req.method !== 'GET') return res.status(403).send('Set up your sign-in codes first (My account).');
    res.redirect('/account#twostep');
  };

  // Called by the sign-in page once the password is right but a code is needed.
  ctx.startTwoFactor = (req, res, u, returnTo) => {
    noteChallenge(req, u.id);
    req.session.regenerate(() => {
      req.session.pending2fa = { userId: u.id, returnTo: safeReturn(returnTo), created: Date.now(), tries: 0, sends: 0 };
      res.redirect('/login/verify');
    });
  };

  // A session that's signed in but hasn't passed the check from where it is now (e.g. started at the shop,
  // now on home Wi-Fi) is sent to the code page.
  ctx.roamingCheck = (req, res, next) => {
    if (!req.user || ['2fa', 'device'].includes(req.session.via)) return next();
    if (req.session.via === 'first' && req.session.mustSetup2fa) return next();      // first sign-in; the setup gate applies
    if (/^\/(login|logout|static|healthz|logo)(\/|$)/.test(req.path)) return next();
    if (!tf.needed(req, req.user)) {
      if (!tf.atShop(req) && tf.settings().enforce) req.session.via = 'device';     // passed with a remembered device
      return next();
    }
    const userId = req.user.id, back = req.method === 'GET' ? req.originalUrl : '/dashboard';
    noteChallenge(req, userId);
    req.session.regenerate(() => {
      req.session.pending2fa = { userId, returnTo: safeReturn(back), created: Date.now(), tries: 0, sends: 0 };
      res.redirect('/login/verify');
    });
  };

  async function sendEmailCode(req, u, p) {
    const code = String(require('crypto').randomInt(0, 1000000)).padStart(6, '0');
    p.emailHash = tf.sha(code + '|' + u.id); p.emailExpires = Date.now() + EMAIL_CODE_MINUTES * 60000;
    p.sends = (p.sends || 0) + 1; p.lastSend = Date.now();
    await ctx.sendPlainEmail(u.email, `${code} is your ${shopInfo().name} sign-in code`,
      `Your sign-in code is ${code}\n\nIt works for ${EMAIL_CODE_MINUTES} minutes. If you didn't just try to sign in, change your password and tell the owner.\n\nRequested from internet address ${tf.normIp(req.ip)}.`);
  }

  async function sendSmsCode(req, u, p) {
    const code = newCode();
    p.smsHash = tf.sha(code + '|sms|' + u.id); p.smsExpires = Date.now() + EMAIL_CODE_MINUTES * 60000;
    p.sends = (p.sends || 0) + 1; p.lastSend = Date.now();
    await Sms.send(u.sms_phone, `${code} is your ${shopInfo().name} sign-in code. It works for ${EMAIL_CODE_MINUTES} minutes. Don't share it.`);
  }

  function renderVerify(req, res, extra = {}) {
    const st = pending(req);
    if (!st) { flash(req, 'err', 'Sign in again.'); return res.redirect('/login'); }
    const m = methodsFor(st.u);
    let method = extra.method || req.query.method;
    if (method !== 'pass' && !m[method]) method = m.app ? 'app' : m.sms ? 'sms' : m.email ? 'email' : 'pass';
    if (method === 'pass' || extra.method === 'pass') method = 'pass';
    res.render('login_verify', { title: 'Enter your code', name: st.u.name, methods: m, method, myAddress: tf.normIp(req.ip), emailSent: Boolean(st.p.emailHash), smsSent: Boolean(st.p.smsHash), maskedPhone: Sms.mask(st.u.sms_phone),
      maskedEmail: st.u.email.replace(/^(.).*?(@.*)$/, '$1•••$2'), canRemember: tf.settings().mode === 'remember', days: tf.TRUST_DAYS,
      error: null, ...extra });
  }

  app.get('/login/verify', (req, res) => renderVerify(req, res));

  app.post('/login/verify/email', async (req, res) => {
    const st = pending(req);
    if (!st) return res.redirect('/login');
    if (!methodsFor(st.u).email) return renderVerify(req, res, { method: 'email', error: 'Email codes aren\'t set up. Ask the owner.' });
    if (st.p.sends >= MAX_SENDS) return renderVerify(req, res, { method: 'email', error: 'Too many codes sent. Sign in again in a few minutes.' });
    if (st.p.lastSend && Date.now() - st.p.lastSend < 30000) return renderVerify(req, res, { method: 'email', error: 'A code was just sent. Wait 30 seconds before asking for another.' });
    try { await sendEmailCode(req, st.u, st.p); }
    catch (e) { console.error('Sign-in code email failed:', e && e.message); return renderVerify(req, res, { method: 'email', error: 'The email didn\'t send. Try the authenticator app, or sign in from the shop.' }); }
    req.session.save(() => res.redirect('/login/verify?method=email'));
  });

  app.post('/login/verify/sms', async (req, res) => {
    const st = pending(req);
    if (!st) return res.redirect('/login');
    if (!methodsFor(st.u).sms) return renderVerify(req, res, { method: 'sms', error: 'Text codes aren\'t set up for you.' });
    if (st.p.sends >= MAX_SENDS || !smsAllowed(st.u.id)) return renderVerify(req, res, { method: 'sms', error: 'Too many codes sent. Wait a while, or use another way to get a code.' });
    if (st.p.lastSend && Date.now() - st.p.lastSend < 30000) return renderVerify(req, res, { method: 'sms', error: 'A code was just sent. Wait 30 seconds before asking for another.' });
    try { await sendSmsCode(req, st.u, st.p); }
    catch (e) { if (!(e instanceof Sms.SmsError)) console.error('Sign-in code text failed:', e && e.message); return renderVerify(req, res, { method: 'sms', error: 'The text didn\'t send. Try another way to get a code, or sign in from the shop.' }); }
    req.session.save(() => res.redirect('/login/verify?method=sms'));
  });

  app.post('/login/verify', (req, res) => {
    const st = pending(req);
    if (!st) { flash(req, 'err', 'That took too long. Sign in again.'); return res.redirect('/login'); }
    const { p, u } = st;
    const method = ['email', 'sms', 'pass'].includes(req.body.method) ? req.body.method : 'app';
    const code = String(req.body.code || '').replace(/\D/g, '');
    let ok = false;
    if (method === 'app' && u.totp_secret) {
      const step = tf.checkTotp(u.totp_secret, code, u.totp_last_step);
      if (step !== null) { ok = true; db.prepare('UPDATE users SET totp_last_step = ? WHERE id = ?').run(step, u.id); }
    } else if (method === 'email' && p.emailHash && Date.now() < p.emailExpires) {
      ok = code.length === 6 && tf.sha(code + '|' + u.id) === p.emailHash;
    } else if (method === 'sms' && u.sms_phone && p.smsHash && Date.now() < p.smsExpires) {
      ok = code.length === 6 && tf.sha(code + '|sms|' + u.id) === p.smsHash;
    } else if (method === 'pass') {
      // One-time code from the owner or a manager: single use.
      const pass = passFor(u.id);
      if (pass && code.length === 8 && tf.sha(code + '|pass|' + u.id) === pass.code_hash) {
        ok = db.prepare("UPDATE signin_passes SET used_at = datetime('now'), used_ip = ? WHERE id = ? AND used_at IS NULL").run(tf.normIp(req.ip), pass.id).changes === 1;
        if (ok) logEvent(null, u.name, 'Signed in with a one-time code', tf.normIp(req.ip), clientIp(req));
      }
    }
    if (!ok) {
      p.tries = (p.tries || 0) + 1;
      if (p.tries >= MAX_TRIES) {
        delete req.session.pending2fa;
        logEvent(null, u.name, 'Sign-in code failed 5 times', '', clientIp(req));
        flash(req, 'err', 'Too many wrong codes. Sign in again.');
        return req.session.save(() => res.redirect('/login'));
      }
      return renderVerify(req, res, { method, error: (method === 'email' && !p.emailHash) || (method === 'sms' && !p.smsHash) ? 'Send yourself a code first.' : 'That code isn\'t right. Check it and try again.' });
    }
    const returnTo = p.returnTo, remember = req.body.remember && tf.settings().mode === 'remember';
    const noMethod = method === 'pass' && !u.totp_secret && !u.sms_phone;
    req.session.regenerate(() => {
      req.session.userId = u.id; req.session.via = '2fa';
      ctx.markSignedIn(u.id);
      if (noMethod) { flash(req, 'ok', 'Welcome! Set up your own way to get codes now (authenticator app or text), so you can sign in next time without asking.'); return req.session.save(() => res.redirect('/account#twostep')); }
      if (remember) tf.rememberDevice(req, res, u.id);
      res.redirect(safeReturn(returnTo));
    });
  });

  app.post('/login/verify/cancel', (req, res) => req.session.destroy(() => res.redirect('/login')));

  // ---------- My account: authenticator app and remembered devices ----------
  ctx.accountExtras = req => {
    const u = db.prepare('SELECT totp_secret, sms_phone, email FROM users WHERE id = ?').get(req.user.id);
    return { hasApp: Boolean(u.totp_secret), smsReady: Sms.ready(), smsPhone: u.sms_phone ? Sms.mask(u.sms_phone) : null, myEmail: u.email,
      smsSetup: req.session.newSms && Date.now() - req.session.newSms.created < 10 * 60000 ? Sms.mask(req.session.newSms.phone) : null, sec: tf.settings(), atShop: tf.atShop(req),
      devices: db.prepare("SELECT id, label, ip, created_at, last_used FROM trusted_devices WHERE user_id = ? AND expires_at > datetime('now') ORDER BY last_used DESC").all(req.user.id),
      emailReady: Boolean(ctx.emailConfigured && ctx.emailConfigured()) };
  };

  app.post('/account/2fa/app/start', requireLogin, async (req, res) => {
    const secret = tf.newSecret();
    req.session.newTotp = { secret, created: Date.now() };
    const label = encodeURIComponent(`${shopInfo().name}:${req.user.email}`), issuer = encodeURIComponent(shopInfo().name);
    const uri = `otpauth://totp/${label}?secret=${secret}&issuer=${issuer}&algorithm=SHA1&digits=6&period=30`;
    const qr = await QRCode.toDataURL(uri, { margin: 1, width: 220 });
    res.render('account_app_setup', { title: 'Set up authenticator app', qr, secret: secret.replace(/(.{4})/g, '$1 ').trim(), error: null });
  });
  app.post('/account/2fa/app/confirm', requireLogin, async (req, res) => {
    const n = req.session.newTotp;
    if (!n || Date.now() - n.created > 15 * 60000) { flash(req, 'err', 'That setup expired. Start again.'); return res.redirect('/account'); }
    const step = tf.checkTotp(n.secret, req.body.code, null);
    if (step === null) {
      const label = encodeURIComponent(`${shopInfo().name}:${req.user.email}`), issuer = encodeURIComponent(shopInfo().name);
      const qr = await QRCode.toDataURL(`otpauth://totp/${label}?secret=${n.secret}&issuer=${issuer}`, { margin: 1, width: 220 });
      return res.render('account_app_setup', { title: 'Set up authenticator app', qr, secret: n.secret.replace(/(.{4})/g, '$1 ').trim(), error: 'That code didn\'t match. Type the 6 digits the app shows right now.' });
    }
    db.prepare('UPDATE users SET totp_secret = ?, totp_last_step = ? WHERE id = ?').run(n.secret, step, req.user.id);
    delete req.session.newTotp;
    flash(req, 'ok', 'Authenticator app is set up. Use it when you sign in away from the shop.');
    res.redirect('/account');
  });
  app.post('/account/2fa/app/remove', requireLogin, (req, res) => {
    const u = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.user.id);
    if (!bcrypt.compareSync(String(req.body.password || ''), u.password_hash)) { flash(req, 'err', 'Password is wrong; the app was not removed.'); return res.redirect('/account'); }
    db.prepare('UPDATE users SET totp_secret = NULL, totp_last_step = NULL WHERE id = ?').run(req.user.id);
    flash(req, 'ok', 'Authenticator app removed. Away from the shop you\'ll get codes by email.');
    res.redirect('/account');
  });
  // ---------- My account: text-message codes ----------
  app.post('/account/2fa/sms/start', requireLogin, async (req, res) => {
    if (!Sms.ready()) { flash(req, 'err', 'Texting isn\'t set up yet. Ask the owner.'); return res.redirect('/account#twostep'); }
    const phone = Sms.normalize(req.body.phone);
    if (!phone) { flash(req, 'err', 'Enter a 10-digit US or Canada mobile number.'); return res.redirect('/account#twostep'); }
    const n = req.session.newSms && req.session.newSms.phone === phone ? req.session.newSms : { phone, sends: 0, tries: 0 };
    if (n.sends >= 3 || !smsAllowed(req.user.id)) { flash(req, 'err', 'Too many texts sent. Try again in an hour.'); return res.redirect('/account#twostep'); }
    const code = newCode();
    Object.assign(n, { hash: tf.sha(code + '|smssetup|' + req.user.id + '|' + phone), created: Date.now(), sends: n.sends + 1, tries: 0 });
    try { await Sms.send(phone, `${code} is your code to turn on ${shopInfo().name} sign-in code texts. You'll only get texts when you sign in. Msg&data rates may apply. Reply STOP to opt out, HELP for help.`); }
    catch (e) { flash(req, 'err', e instanceof Sms.SmsError ? e.message : 'The text didn\'t send.'); return res.redirect('/account#twostep'); }
    req.session.newSms = n;
    flash(req, 'ok', `We texted a code to ${Sms.mask(phone)}. Type it below.`);
    res.redirect('/account#twostep');
  });
  app.post('/account/2fa/sms/confirm', requireLogin, (req, res) => {
    const n = req.session.newSms;
    if (!n || Date.now() - n.created > 10 * 60000) { delete req.session.newSms; flash(req, 'err', 'That code expired. Start again.'); return res.redirect('/account#twostep'); }
    const code = String(req.body.code || '').replace(/\D/g, '');
    if (tf.sha(code + '|smssetup|' + req.user.id + '|' + n.phone) !== n.hash) {
      n.tries++;
      if (n.tries >= MAX_TRIES) delete req.session.newSms;
      flash(req, 'err', n.tries >= MAX_TRIES ? 'Too many wrong codes. Start again.' : 'That code isn\'t right.');
      return res.redirect('/account#twostep');
    }
    db.prepare('UPDATE users SET sms_phone = ? WHERE id = ?').run(n.phone, req.user.id);
    delete req.session.newSms;
    logEvent(null, req.user.name, 'Turned on text sign-in codes', Sms.mask(n.phone), clientIp(req));
    flash(req, 'ok', `Text codes are on. Away from the shop, you can get your code at ${Sms.mask(n.phone)}.`);
    res.redirect('/account#twostep');
  });
  app.post('/account/2fa/sms/cancel', requireLogin, (req, res) => { delete req.session.newSms; res.redirect('/account#twostep'); });
  app.post('/account/2fa/sms/remove', requireLogin, (req, res) => {
    const u = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.user.id);
    if (!bcrypt.compareSync(String(req.body.password || ''), u.password_hash)) { flash(req, 'err', 'Password is wrong; text codes were not turned off.'); return res.redirect('/account#twostep'); }
    db.prepare('UPDATE users SET sms_phone = NULL WHERE id = ?').run(req.user.id);
    logEvent(null, req.user.name, 'Turned off text sign-in codes', '', clientIp(req));
    flash(req, 'ok', 'Text codes are off.');
    res.redirect('/account#twostep');
  });

  app.post('/account/devices/:id/forget', requireLogin, (req, res) => {
    db.prepare('DELETE FROM trusted_devices WHERE id = ? AND user_id = ?').run(Number(req.params.id), req.user.id);
    flash(req, 'ok', 'That device will be asked for a code next time.');
    res.redirect('/account');
  });
  app.post('/account/devices/forget-all', requireLogin, (req, res) => {
    tf.forgetDevices(req.user.id);
    flash(req, 'ok', 'All your devices will be asked for a code next time.');
    res.redirect('/account');
  });

  // ---------- Team: reset someone's 2-step sign-in ----------
  app.post('/team/:id(\\d+)/reset-2fa', requireLogin, requirePerm('manage_team'), (req, res) => {
    const t = db.prepare('SELECT id, name, position FROM users WHERE id = ?').get(Number(req.params.id));
    if (!t) return res.redirect('/team');
    if (t.position === 'owner' && req.user.position !== 'owner') { flash(req, 'err', 'Only an owner can do that for an owner.'); return res.redirect('/team'); }
    db.prepare('UPDATE users SET totp_secret = NULL, totp_last_step = NULL, sms_phone = NULL WHERE id = ?').run(t.id);
    tf.forgetDevices(t.id);
    sessionStore.destroyForUser(t.id);
    flash(req, 'ok', `${t.name}'s authenticator app, text-code phone number and remembered devices were cleared, and they were signed out.`);
    res.redirect('/team');
  });

  // Owner/Manager sets someone's text-code number (e.g. setting up an employee who isn't in the shop).
  // The person gets a heads-up text, and it's logged.
  // Owner/Manager makes a one-time sign-in code for someone (shown once; tell them in person or by phone).
  app.post('/team/:id(\\d+)/signin-code', requireLogin, requirePerm('manage_team'), (req, res) => {
    const t = db.prepare('SELECT id, name, position, active FROM users WHERE id = ?').get(Number(req.params.id));
    if (!t || !t.active) return res.redirect('/team');
    if (t.position === 'owner' && req.user.position !== 'owner') { flash(req, 'err', 'Only an owner can do that for an owner.'); return res.redirect('/team'); }
    if (t.id === req.user.id) { flash(req, 'err', 'Make a code for someone else; set up your own app or text codes under My account.'); return res.redirect('/team'); }
    const code = String(require('crypto').randomInt(0, 100000000)).padStart(8, '0');
    db.prepare('DELETE FROM signin_passes WHERE user_id = ? AND used_at IS NULL').run(t.id);
    db.prepare(`INSERT INTO signin_passes (user_id, code_hash, created_by, expires_at) VALUES (?, ?, ?, datetime('now', '+${PASS_HOURS} hours'))`).run(t.id, tf.sha(code + '|pass|' + t.id), req.user.id);
    logEvent(null, req.user.name, 'Made a one-time sign-in code', t.name, clientIp(req));
    req.session.passShown = { userId: t.id, name: t.name, code: code.replace(/(\d{4})(\d{4})/, '$1 $2'), at: Date.now() };
    res.redirect(`/team#user-${t.id}`);
  });
  ctx.takePassShown = req => { const p = req.session.passShown; delete req.session.passShown; return p && Date.now() - p.at < 120000 ? p : null; };

  ctx.smsPhoneSet = (req, t, phone) => {
    logEvent(null, req.user.name, phone ? 'Set text sign-in number' : 'Removed text sign-in number', `${t.name}${phone ? ' · ' + Sms.mask(phone) : ''}`, clientIp(req));
    if (phone && Sms.ready()) Sms.send(phone, `${shopInfo().name}: ${req.user.name} added this number for ${t.name}'s sign-in codes. You'll get a code only when you sign in. Msg&data rates may apply. Reply STOP to opt out, HELP for help.`)
      .catch(e => console.error('[sms] heads-up text failed:', e.message));
  };
  app.post('/team/:id(\\d+)/sms-phone', requireLogin, requirePerm('manage_team'), (req, res) => {
    const t = db.prepare('SELECT id, name, position, sms_phone FROM users WHERE id = ?').get(Number(req.params.id));
    if (!t) return res.redirect('/team');
    if (t.position === 'owner' && req.user.position !== 'owner') { flash(req, 'err', 'Only an owner can do that for an owner.'); return res.redirect('/team'); }
    const raw = String(req.body.phone || '').trim(), phone = raw ? Sms.normalize(raw) : null;
    if (raw && !phone) { flash(req, 'err', 'Enter a 10-digit US or Canada mobile number.'); return res.redirect(`/team#user-${t.id}`); }
    if (phone === t.sms_phone) { flash(req, 'ok', 'No change.'); return res.redirect(`/team#user-${t.id}`); }
    db.prepare('UPDATE users SET sms_phone = ? WHERE id = ?').run(phone, t.id);
    ctx.smsPhoneSet(req, t, phone);
    flash(req, 'ok', phone ? `${t.name}'s sign-in codes will be texted to ${Sms.mask(phone)}.${Sms.ready() ? '' : ' (Texting isn\'t connected yet; see Admin → Sign-in security.)'}` : `${t.name} won't get text codes anymore.`);
    res.redirect(`/team#user-${t.id}`);
  });

  // ---------- Owner: sign-in security settings ----------
  const page = (req, res, error = null) => {
    const ip = tf.normIp(req.ip);
    res.render('settings_security', { title: 'Sign-in security', sec: tf.settings(), ip, ipNet: tf.networkFor(ip), privateIp: tf.isPrivate(ip),
      atShop: tf.atShop(req), emailReady: Boolean(ctx.emailConfigured && ctx.emailConfigured()), smsReady: Sms.ready(),
      recent: db.prepare(`SELECT sc.*, u.name FROM signin_challenges sc LEFT JOIN users u ON u.id = sc.user_id ORDER BY sc.id DESC LIMIT 15`).all()
        .map(x => ({ ...x, known: tf.settings().shopNetworks.some(n => n.net === x.net) })),
      counts: db.prepare('SELECT SUM(active) AS people, SUM(active AND totp_secret IS NOT NULL) AS app, SUM(active AND sms_phone IS NOT NULL) AS sms FROM users').get(),
      ownerHasApp: Boolean(db.prepare('SELECT totp_secret FROM users WHERE id = ?').get(req.user.id).totp_secret), error });
  };
  app.get('/settings/security', requireLogin, requirePerm('__owner'), (req, res) => page(req, res));
  app.post('/settings/security', requireLogin, requirePerm('__owner'), (req, res) => {
    const enforce = Boolean(req.body.enforce), mode = req.body.mode === 'every' ? 'every' : 'remember', firstSignin = Boolean(req.body.firstSignin);
    if (enforce) {
      const me = db.prepare('SELECT totp_secret, sms_phone FROM users WHERE id = ?').get(req.user.id);
      if (!me.totp_secret && !(Sms.ready() && me.sms_phone) && !(ctx.emailConfigured && ctx.emailConfigured())) return page(req, res, 'Before turning this on, set up email (Admin → Email), or an authenticator app or text codes for yourself (My account), so you can sign in away from the shop.');
    }
    const was = tf.settings();
    tf.setSettings({ enforce, mode, firstSignin });
    if (was.mode === 'remember' && mode === 'every') db.prepare('DELETE FROM trusted_devices').run();
    logEvent(null, req.user.name, '2-step sign-in settings changed', `${enforce ? 'On' : 'Off'}, ${mode === 'every' ? 'every sign-in away from the shop' : 'remember devices 30 days'}`, clientIp(req));
    flash(req, 'ok', enforce ? '2-step sign-in is on.' : '2-step sign-in is off.');
    if (enforce && !tf.atShop(req)) req.session.via = req.session.via === '2fa' ? '2fa' : 'password';
    res.redirect('/settings/security');
  });
  app.post('/settings/security/networks', requireLogin, requirePerm('__owner'), (req, res) => {
    const s = tf.settings();
    let netw = req.body.current ? tf.networkFor(req.ip) : String(req.body.net || '').trim();
    const label = String(req.body.label || '').trim().slice(0, 60) || 'Shop';
    if (!req.body.current) {
      const [addr, bits] = netw.split('/');
      const okAddr = require('net').isIP(addr);
      const okBits = bits === undefined || (/^\d+$/.test(bits) && Number(bits) >= (okAddr === 6 ? 32 : 16) && Number(bits) <= (okAddr === 6 ? 128 : 32));
      if (!okAddr || !okBits) return page(req, res, 'That doesn\'t look like an internet address (example: 203.0.113.25).');
    }
    if (!netw) return page(req, res, 'Couldn\'t read your current address.');
    if (s.shopNetworks.some(n => n.net === netw)) { flash(req, 'ok', 'That address is already on the list.'); return res.redirect('/settings/security'); }
    if (s.shopNetworks.length >= 10) return page(req, res, 'Up to 10 shop addresses.');
    tf.setSettings({ shopNetworks: [...s.shopNetworks, { net: netw, label, added: new Date().toISOString().slice(0, 10) }] });
    logEvent(null, req.user.name, 'Shop address added', netw, clientIp(req));
    flash(req, 'ok', `Added ${netw}.`);
    res.redirect('/settings/security');
  });
  app.post('/settings/security/networks/remove', requireLogin, requirePerm('__owner'), (req, res) => {
    const s = tf.settings();
    tf.setSettings({ shopNetworks: s.shopNetworks.filter(n => n.net !== String(req.body.net)) });
    logEvent(null, req.user.name, 'Shop address removed', String(req.body.net).slice(0, 60), clientIp(req));
    flash(req, 'ok', 'Removed.');
    res.redirect('/settings/security');
  });
};
