// A stand-in for North's Embedded Checkout API, for tests only. Start: node test/helpers/mockNorth.js <port>
// POST /api/sessions, GET /api/sessions/status, POST /api/refund (when NORTH_REFUND_PATH points at it).
// Test controls: POST /__pay?amount=12.34&card=C|D|P&type=V&resp=00 approves the newest session (or ?token=…),
// POST /__decline declines it, GET /__sessions, GET /__refunds.
const http = require('http');
const KEY = 'north_private_mock', CHECKOUT = 'chk_mock', PROFILE = 'prof_mock';
const sessions = [], refunds = [];
let n = 0;
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    const u = new URL(req.url, 'http://x'), q = u.searchParams;
    const pick = () => (q.get('token') ? sessions.find(s => s.token === q.get('token')) : sessions[sessions.length - 1]);
    if (u.pathname === '/__pay') {
      const s = pick(); if (!s) return send(404, {});
      s.status = 'Approved';
      s.body = { AUTH_RESP: q.get('resp') || '00', AUTH_AMOUNT: q.get('amount') || s.amount.toFixed(2), AUTH_GUID: 'BRIC' + (100000 + sessions.indexOf(s)),
        AUTH_CODE: 'A1B2C3', AUTH_CARD_TYPE: q.get('type') || 'V', AUTH_CARD_L: q.get('card') || 'C', AUTH_MASKED_ACCOUNT_NBR: 'XXXXXXXXXXXX4242' };
      return send(200, s);
    }
    if (u.pathname === '/__decline') { const s = pick(); if (!s) return send(404, {}); s.status = 'Declined'; s.body = { auth_resp: '05', auth_resp_text: 'DO NOT HONOR' }; return send(200, s); }
    if (u.pathname === '/__sessions') return send(200, sessions);
    if (u.pathname === '/__refunds') return send(200, refunds);
    if (req.headers.authorization !== `Bearer ${KEY}`) return send(401, { message: 'Unauthorized' });
    if (!/Embedded Checkout/.test(req.headers['user-agent'] || '')) return send(400, { message: 'User-Agent must contain Embedded Checkout' });
    if (req.method === 'POST' && u.pathname === '/api/sessions') {
      const b = JSON.parse(body || '{}');
      if (b.checkoutId !== CHECKOUT || b.profileId !== PROFILE) return send(400, { message: 'Unknown checkout' });
      if (b.products) {
        const sum = Math.round(b.products.reduce((a, p) => a + Math.round(p.price * 100) * p.quantity, 0));
        if (sum !== Math.round(b.amount * 100)) return send(400, { message: 'amount must equal products total' });
      }
      const s = { token: 'tok_' + (++n) + '_' + Math.random().toString(36).slice(2), amount: b.amount, products: b.products || null, additionalFields: b.additionalFields || null, status: 'Open', body: {} };
      sessions.push(s);
      return send(200, { token: s.token });
    }
    if (req.method === 'GET' && u.pathname === '/api/sessions/status') {
      if (req.headers.origin) return send(403, { message: 'Origin not allowed' });
      const s = sessions.find(x => x.token === req.headers.sessiontoken);
      if (!s || req.headers.checkoutid !== CHECKOUT) return send(404, { message: 'Session not found' });
      return send(200, { status: s.status, body: s.body });
    }
    if (req.method === 'POST' && u.pathname === '/api/refund') { const b = JSON.parse(body || '{}'); refunds.push(b); return send(200, { auth_resp: '00', auth_guid: 'RFND' + refunds.length }); }
    send(404, { message: 'Not found' });
  });
});
server.listen(Number(process.argv[2] || 4700), '127.0.0.1');
