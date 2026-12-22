// A stand-in for Stripe's Checkout API, for tests only. Start: node test/helpers/mockStripe.js <port>
// POST /v1/checkout/sessions, GET /v1/checkout/sessions/:id, and POST /__pay/:id to pretend the buyer paid.
const http = require('http');
const sessions = new Map();
let n = 0;
const KEY = 'sk_test_mock123';
function parseForm(body) {
  const out = {};
  for (const pair of body.split('&').filter(Boolean)) {
    const [k, v] = pair.split('=').map(decodeURIComponent);
    out[k] = v;
  }
  return out;
}
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.url.startsWith('/__pay/')) { const s = sessions.get(req.url.slice(7)); if (!s) return send(404, {}); s.payment_status = 'paid'; s.status = 'complete'; s.payment_intent = 'pi_' + s.id.slice(3); return send(200, s); }
    if (req.url === '/__sessions') return send(200, [...sessions.values()]);
    if (req.headers.authorization !== `Bearer ${KEY}`) return send(401, { error: { message: 'Invalid API Key provided' } });
    if (req.method === 'POST' && req.url === '/v1/checkout/sessions') {
      const f = parseForm(body);
      let total = 0;
      for (let i = 0; f[`line_items[${i}][quantity]`] !== undefined; i++) total += Number(f[`line_items[${i}][quantity]`]) * Number(f[`line_items[${i}][price_data][unit_amount]`]);
      const id = 'cs_test_' + (++n).toString().padStart(6, '0') + 'abcdef';
      const s = { id, object: 'checkout.session', url: `https://checkout.stripe.test/pay/${id}`, amount_total: total, payment_status: 'unpaid', status: 'open',
        metadata: { order_id: f['metadata[order_id]'], order_number: f['metadata[order_number]'] }, success_url: f.success_url, cancel_url: f.cancel_url,
        customer_email: f.customer_email, idempotency: req.headers['idempotency-key'], form: f };
      sessions.set(id, s);
      return send(200, s);
    }
    const m = req.url.match(/^\/v1\/checkout\/sessions\/(cs_[\w]+)$/);
    if (req.method === 'GET' && m) { const s = sessions.get(m[1]); return s ? send(200, s) : send(404, { error: { message: 'No such checkout.session' } }); }
    send(404, { error: { message: 'unknown' } });
  });
});
server.listen(Number(process.argv[2] || 4700), '127.0.0.1');
