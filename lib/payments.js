// Card payments for webstores, through Stripe Checkout (Stripe's own payment page).
// Card numbers never reach this app: parents pay on Stripe's page, then come back here.
// Render settings: STRIPE_SECRET_KEY (sk_test_… for test mode, sk_live_… for real money),
//                  STRIPE_WEBHOOK_SECRET (whsec_…, optional but recommended).
// Kept in one file so another processor (e.g. Square) could replace it later.
const crypto = require('crypto');

class PaymentError extends Error { constructor(msg, code) { super(msg); this.code = code; } }

const env = () => ({
  key: String(process.env.STRIPE_SECRET_KEY || '').trim(),
  hook: String(process.env.STRIPE_WEBHOOK_SECRET || '').trim(),
  base: String(process.env.STRIPE_BASE || 'https://api.stripe.com').replace(/\/+$/, '')
});
const ready = () => /^(sk|rk)_(test|live)_/.test(env().key);
const testMode = () => /^(sk|rk)_test_/.test(env().key);

// Stripe wants form-encoded bodies with bracketed keys: line_items[0][price_data][currency]=usd
function formEncode(obj, prefix, out = []) {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === 'object') formEncode(v, key, out);
    else out.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(v))}`);
  }
  return out.join('&');
}

async function stripe(method, path, body, idempotencyKey) {
  if (!ready()) throw new PaymentError('Card payments aren\'t set up yet.', 'not_configured');
  const headers = { Authorization: `Bearer ${env().key}`, 'Stripe-Version': '2024-06-20' };
  if (body) headers['Content-Type'] = 'application/x-www-form-urlencoded';
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  let res;
  try { res = await fetch(env().base + path, { method, headers, body: body ? formEncode(body) : undefined, redirect: 'error', signal: AbortSignal.timeout(20000) }); }
  catch { throw new PaymentError('Couldn\'t reach the payment service. Please try again in a minute.', 'network'); }
  let data; try { data = await res.json(); } catch { data = {}; }
  if (!res.ok) {
    const m = data && data.error && data.error.message;
    if (res.status === 401) throw new PaymentError('The payment service didn\'t accept the shop\'s key. (Check STRIPE_SECRET_KEY in Render.)', 'auth');
    throw new PaymentError(m ? `Payment service: ${String(m).slice(0, 200)}` : 'The payment service had a problem. Please try again.', 'stripe');
  }
  return data;
}

// lines: [{ name, amountCents, qty }] — the app has already worked out every price.
async function createCheckout({ orderId, orderNumber, lines, email, successUrl, cancelUrl, description }) {
  const body = {
    mode: 'payment', success_url: successUrl, cancel_url: cancelUrl, client_reference_id: String(orderId),
    customer_email: email || undefined,
    metadata: { order_id: String(orderId), order_number: String(orderNumber) },
    payment_intent_data: { description: description ? String(description).slice(0, 300) : undefined, metadata: { order_id: String(orderId) } },
    line_items: lines.map(l => ({ quantity: l.qty, price_data: { currency: 'usd', unit_amount: l.amountCents, product_data: { name: String(l.name).slice(0, 250) } } }))
  };
  const s = await stripe('POST', '/v1/checkout/sessions', body, `order-${orderId}`);
  if (!s.id || !s.url) throw new PaymentError('The payment service didn\'t return a payment page.', 'stripe');
  return { id: s.id, url: s.url };
}

async function getCheckout(id) {
  if (!/^cs_[A-Za-z0-9_]{6,200}$/.test(String(id || ''))) throw new PaymentError('Not a payment session.', 'bad_id');
  const s = await stripe('GET', `/v1/checkout/sessions/${encodeURIComponent(id)}`);
  return { id: s.id, paid: s.payment_status === 'paid', status: s.status, orderId: Number(s.metadata && s.metadata.order_id),
    amountCents: s.amount_total, paymentRef: s.payment_intent || null, email: s.customer_details && s.customer_details.email };
}

// Stripe signs each notification: header "t=TIMESTAMP,v1=HMAC_SHA256(secret, `${t}.${body}`)".
// Was this a credit, debit or prepaid card? (Card fees may only be added to credit cards.)
async function cardFunding(paymentIntentId) {
  if (!/^pi_[A-Za-z0-9_]{6,200}$/.test(String(paymentIntentId || ''))) return null;
  const pi = await stripe('GET', `/v1/payment_intents/${encodeURIComponent(paymentIntentId)}?expand[]=latest_charge`);
  const ch = pi && typeof pi.latest_charge === 'object' ? pi.latest_charge : null;
  return (ch && ch.payment_method_details && ch.payment_method_details.card && ch.payment_method_details.card.funding) || null;
}
// Give back part of a payment (once: the key stops a second refund).
async function refund(paymentIntentId, amountCents, key) {
  return stripe('POST', '/v1/refunds', { payment_intent: paymentIntentId, amount: amountCents, reason: 'requested_by_customer' }, key);
}

function verifyWebhook(rawBody, header) {
  const secret = env().hook;
  if (!secret) throw new PaymentError('Webhook secret not set.', 'not_configured');
  const parts = Object.fromEntries(String(header || '').split(',').map(p => p.split('=')).filter(p => p.length === 2 && p[0] !== 'v1'));
  const sigs = String(header || '').split(',').filter(p => p.startsWith('v1=')).map(p => p.slice(3));
  const t = Number(parts.t);
  if (!t || !sigs.length) throw new PaymentError('Missing signature.', 'bad_signature');
  if (Math.abs(Date.now() / 1000 - t) > 300) throw new PaymentError('Signature too old.', 'bad_signature');
  const expected = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  const ok = sigs.some(s => s.length === expected.length && crypto.timingSafeEqual(Buffer.from(s), Buffer.from(expected)));
  if (!ok) throw new PaymentError('Bad signature.', 'bad_signature');
  return JSON.parse(rawBody);
}

module.exports = { ready, testMode, createCheckout, getCheckout, cardFunding, refund, verifyWebhook, PaymentError, webhookReady: () => !!env().hook };
