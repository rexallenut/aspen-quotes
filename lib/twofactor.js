// 2-step sign-in.
// - Signing in from the shop's own internet connection: password only.
// - From anywhere else: password + a 6-digit code (authenticator app, or a code sent by email).
//   Text-message codes can be added here once Podium or Twilio texting is connected.
// - A session started at the shop that later shows up from somewhere else is asked for a code then.
// - Optionally, a device that passed the check is remembered for 30 days.
const crypto = require('crypto');
const net = require('net');

module.exports = function createTwoFactor({ db, getSetting, setSetting }) {
  const DEFAULTS = { enforce: false, mode: 'remember', shopNetworks: [], firstSignin: true };   // firstSignin: new employees' first sign-in skips the code, then they must set one up   // mode: 'remember' | 'every'
  const settings = () => ({ ...DEFAULTS, ...(getSetting('security') || {}) });
  const TRUST_COOKIE = 'shopq.td', TRUST_DAYS = 30;
  const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');

  // ---------- shop internet addresses ----------
  const normIp = ip => String(ip || '').replace(/^::ffff:/, '');
  const isPrivate = ip => /^(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|::1$|f[cd]|fe80)/i.test(normIp(ip));
  // An IPv6 address changes inside the shop's block, so save the block (first 4 groups, a /64).
  function networkFor(ip) {
    ip = normIp(ip);
    if (net.isIPv4(ip)) return ip;
    if (net.isIPv6(ip)) {
      const full = expand6(ip);
      return full.split(':').slice(0, 4).join(':') + '::/64';
    }
    return null;
  }
  function expand6(ip) {
    const [h, t] = ip.split('::');
    const head = h ? h.split(':') : [], tail = t !== undefined && t ? t.split(':') : [];
    const mid = t !== undefined ? Array(8 - head.length - tail.length).fill('0') : [];
    return [...head, ...mid, ...tail].map(x => x.toLowerCase()).join(':');
  }
  function atShop(req) {
    const ip = normIp(req.ip);
    const list = new net.BlockList();
    for (const n of settings().shopNetworks) {
      const [addr, bits] = String(n.net).split('/');
      const type = net.isIPv6(addr) ? 'ipv6' : 'ipv4';
      try { bits ? list.addSubnet(addr, Number(bits), type) : list.addAddress(addr, type); } catch {}
    }
    try { return list.check(ip, net.isIPv6(ip) ? 'ipv6' : 'ipv4'); } catch { return false; }
  }

  // ---------- remembered devices ----------
  function trustedDevice(req, userId) {
    const tok = parseCookie(req.headers.cookie)[TRUST_COOKIE];
    if (!tok || !/^[a-f0-9]{64}$/.test(tok)) return null;
    const d = db.prepare("SELECT * FROM trusted_devices WHERE token_hash = ? AND user_id = ? AND expires_at > datetime('now')").get(sha(tok), userId);
    if (d) db.prepare("UPDATE trusted_devices SET last_used = datetime('now'), ip = ? WHERE id = ?").run(normIp(req.ip), d.id);
    return d || null;
  }
  function rememberDevice(req, res, userId) {
    const tok = crypto.randomBytes(32).toString('hex');
    const ua = String(req.get('user-agent') || '');
    const label = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android phone' : /Macintosh/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows PC' : 'Device';
    const browser = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : '';
    db.prepare(`INSERT INTO trusted_devices (user_id, token_hash, label, ip, last_used, expires_at) VALUES (?, ?, ?, ?, datetime('now'), datetime('now', '+${TRUST_DAYS} days'))`)
      .run(userId, sha(tok), [label, browser].filter(Boolean).join(' · '), normIp(req.ip));
    res.cookie(TRUST_COOKIE, tok, { httpOnly: true, sameSite: 'lax', secure: req.secure, maxAge: TRUST_DAYS * 86400000, path: '/' });
  }
  function parseCookie(h) {
    const out = {};
    for (const part of String(h || '').split(';')) { const i = part.indexOf('='); if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); }
    return out;
  }
  const forgetDevices = userId => db.prepare('DELETE FROM trusted_devices WHERE user_id = ?').run(userId);

  // ---------- authenticator app codes (RFC 6238, the standard Google/Microsoft Authenticator use) ----------
  const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  function b32encode(buf) { let bits = '', out = ''; for (const b of buf) bits += b.toString(2).padStart(8, '0'); for (let i = 0; i < bits.length; i += 5) out += B32[parseInt(bits.slice(i, i + 5).padEnd(5, '0'), 2)]; return out; }
  function b32decode(s) { let bits = ''; for (const c of String(s).replace(/[\s=]/g, '').toUpperCase()) { const v = B32.indexOf(c); if (v < 0) continue; bits += v.toString(2).padStart(5, '0'); } const out = []; for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2)); return Buffer.from(out); }
  function totpAt(secret, step) {
    const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(step));
    const h = crypto.createHmac('sha1', b32decode(secret)).update(msg).digest();
    const o = h[h.length - 1] & 0xf;
    return String(((h.readUInt32BE(o) & 0x7fffffff) % 1000000)).padStart(6, '0');
  }
  // Accepts the current code or one 30 seconds either side; refuses a code that was already used.
  function checkTotp(secret, code, lastStep) {
    code = String(code || '').replace(/\D/g, '');
    if (code.length !== 6) return null;
    const now = Math.floor(Date.now() / 30000);
    for (const s of [now - 1, now, now + 1]) {
      if (lastStep && s <= lastStep) continue;
      const good = totpAt(secret, s);
      if (crypto.timingSafeEqual(Buffer.from(good), Buffer.from(code))) return s;
    }
    return null;
  }
  const newSecret = () => b32encode(crypto.randomBytes(20));

  // ---------- the check ----------
  // Is a code needed for this person right now?
  function needed(req, user) {
    const s = settings();
    if (!s.enforce) return false;
    if (atShop(req)) return false;
    if (s.mode === 'remember' && trustedDevice(req, user.id)) return false;
    return true;
  }

  return { settings, setSettings: v => setSetting('security', { ...settings(), ...v }), needed, atShop, networkFor, normIp, isPrivate,
    rememberDevice, forgetDevices, checkTotp, newSecret, totpAt, sha, TRUST_DAYS };
};
