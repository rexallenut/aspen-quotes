// Pages for 2-step sign-in: the code page after the password, "My account" setup, owner settings.
const QRCode = require('qrcode');

module.exports = function (app, ctx) {
  const { db, flash, requireLogin, requirePerm, clientIp, logEvent, twoFactor: tf, shopInfo, sessionStore, bcrypt } = ctx;
  const PENDING_MINUTES = 15, EMAIL_CODE_MINUTES = 10, MAX_TRIES = 5, MAX_SENDS = 3;
  const safeReturn = r => (typeof r === 'string' && /^\/(?![\/\\])/.test(r) ? r : '/dashboard');

  function pending(req) {
    const p = req.session.pending2fa;
    if (!p || Date.now() - p.created > PENDING_MINUTES * 60000) { delete req.session.pending2fa; return null; }
    const u = db.prepare('SELECT id, name, email, active, position, totp_secret, totp_last_step FROM users WHERE id = ?').get(p.userId);
    if (!u || !u.active) { delete req.session.pending2fa; return null; }
    return { p, u };
  }
  const methodsFor = u => ({ app: Boolean(u.totp_secret), email: Boolean(ctx.emailConfigured && ctx.emailConfigured() && u.email) });

  // Called by the sign-in page once the password is right but a code is needed.
  ctx.startTwoFactor = (req, res, u, returnTo) => {
    req.session.regenerate(() => {
      req.session.pending2fa = { userId: u.id, returnTo: safeReturn(returnTo), created: Date.now(), tries: 0, sends: 0 };
      res.redirect('/login/verify');
    });
  };

  // A session that's signed in but hasn't passed the check from where it is now (e.g. started at the shop,
  // now on home Wi-Fi) is sent to the code page.
  ctx.roamingCheck = (req, res, next) => {
    if (!req.user || ['2fa', 'device'].includes(req.session.via)) return next();
    if (/^\/(login|logout|static|healthz|logo)(\/|$)/.test(req.path)) return next();
    if (!tf.needed(req, req.user)) {
      if (!tf.atShop(req) && tf.settings().enforce) req.session.via = 'device';     // passed with a remembered device
      return next();
    }
    const userId = req.user.id, back = req.method === 'GET' ? req.originalUrl : '/dashboard';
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

  function renderVerify(req, res, extra = {}) {
    const st = pending(req);
    if (!st) { flash(req, 'err', 'Sign in again.'); return res.redirect('/login'); }
    const m = methodsFor(st.u);
    const method = extra.method || req.query.method || (m.app ? 'app' : 'email');
    res.render('login_verify', { title: 'Enter your code', name: st.u.name, methods: m, method, emailSent: Boolean(st.p.emailHash),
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

  app.post('/login/verify', (req, res) => {
    const st = pending(req);
    if (!st) { flash(req, 'err', 'That took too long. Sign in again.'); return res.redirect('/login'); }
    const { p, u } = st;
    const method = req.body.method === 'email' ? 'email' : 'app';
    const code = String(req.body.code || '').replace(/\D/g, '');
    let ok = false;
    if (method === 'app' && u.totp_secret) {
      const step = tf.checkTotp(u.totp_secret, code, u.totp_last_step);
      if (step !== null) { ok = true; db.prepare('UPDATE users SET totp_last_step = ? WHERE id = ?').run(step, u.id); }
    } else if (method === 'email' && p.emailHash && Date.now() < p.emailExpires) {
      ok = code.length === 6 && tf.sha(code + '|' + u.id) === p.emailHash;
    }
    if (!ok) {
      p.tries = (p.tries || 0) + 1;
      if (p.tries >= MAX_TRIES) {
        delete req.session.pending2fa;
        logEvent(null, u.name, 'Sign-in code failed 5 times', '', clientIp(req));
        flash(req, 'err', 'Too many wrong codes. Sign in again.');
        return req.session.save(() => res.redirect('/login'));
      }
      return renderVerify(req, res, { method, error: method === 'email' && !p.emailHash ? 'Send yourself a code first.' : 'That code isn\'t right. Check it and try again.' });
    }
    const returnTo = p.returnTo, remember = req.body.remember && tf.settings().mode === 'remember';
    req.session.regenerate(() => {
      req.session.userId = u.id; req.session.via = '2fa';
      if (remember) tf.rememberDevice(req, res, u.id);
      res.redirect(safeReturn(returnTo));
    });
  });

  app.post('/login/verify/cancel', (req, res) => req.session.destroy(() => res.redirect('/login')));

  // ---------- My account: authenticator app and remembered devices ----------
  ctx.accountExtras = req => {
    const u = db.prepare('SELECT totp_secret FROM users WHERE id = ?').get(req.user.id);
    return { hasApp: Boolean(u.totp_secret), sec: tf.settings(), atShop: tf.atShop(req),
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
    db.prepare('UPDATE users SET totp_secret = NULL, totp_last_step = NULL WHERE id = ?').run(t.id);
    tf.forgetDevices(t.id);
    sessionStore.destroyForUser(t.id);
    flash(req, 'ok', `${t.name}'s authenticator app and remembered devices were cleared, and they were signed out.`);
    res.redirect('/team');
  });

  // ---------- Owner: sign-in security settings ----------
  const page = (req, res, error = null) => {
    const ip = tf.normIp(req.ip);
    res.render('settings_security', { title: 'Sign-in security', sec: tf.settings(), ip, ipNet: tf.networkFor(ip), privateIp: tf.isPrivate(ip),
      atShop: tf.atShop(req), emailReady: Boolean(ctx.emailConfigured && ctx.emailConfigured()),
      ownerHasApp: Boolean(db.prepare('SELECT totp_secret FROM users WHERE id = ?').get(req.user.id).totp_secret), error });
  };
  app.get('/settings/security', requireLogin, requirePerm('__owner'), (req, res) => page(req, res));
  app.post('/settings/security', requireLogin, requirePerm('__owner'), (req, res) => {
    const enforce = Boolean(req.body.enforce), mode = req.body.mode === 'every' ? 'every' : 'remember';
    if (enforce) {
      const hasApp = Boolean(db.prepare('SELECT totp_secret FROM users WHERE id = ?').get(req.user.id).totp_secret);
      if (!hasApp && !(ctx.emailConfigured && ctx.emailConfigured())) return page(req, res, 'Before turning this on, set up email (Admin → Email) or an authenticator app for yourself (My account), so you can sign in away from the shop.');
    }
    const was = tf.settings();
    tf.setSettings({ enforce, mode });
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
