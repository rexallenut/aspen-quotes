// Card payments through North Embedded Checkout ("Fields"), the second processor next to Stripe (16.5).
// Card numbers never reach this app: North's own fields are shown inside our pay page (/pay/n/:id), the customer
// types the card into them, and North charges it. Our server then asks North for the result (session status).
// Render settings: NORTH_PRIVATE_KEY, NORTH_CHECKOUT_ID, NORTH_PROFILE_ID (from North's Embedded Checkout dashboard).
// While the checkout is in Draft Mode in North's Checkout Designer, North runs everything in its sandbox.
// Optional: NORTH_WEBHOOK_SECRET (the webhook signing secret from North's API Keys window), NORTH_REFUND_PATH (the
// refund call, once North confirms it), NORTH_BASE (tests only).
const crypto = require('crypto');

const { PaymentError } = require('./pay_stripe');
const env = () => ({
  key: String(process.env.NORTH_PRIVATE_KEY || '').trim(),
  checkoutId: String(process.env.NORTH_CHECKOUT_ID || '').trim(),
  profileId: String(process.env.NORTH_PROFILE_ID || '').trim(),
  base: String(process.env.NORTH_BASE || 'https://checkout.north.com').replace(/\/+$/, ''),
  refundPath: String(process.env.NORTH_REFUND_PATH || '').trim()
});
const ready = () => Boolean(env().key && env().checkoutId && env().profileId);
const missing = () => ['NORTH_PRIVATE_KEY', 'NORTH_CHECKOUT_ID', 'NORTH_PROFILE_ID'].filter(k => !String(process.env[k] || '').trim());

async function north(method, path, { body, headers = {} } = {}) {
  if (!ready()) throw new PaymentError('Card payments through North aren\'t set up yet.', 'not_configured');
  const e = env();
  const h = { Authorization: `Bearer ${e.key}`, 'Accept-Language': 'en', 'User-Agent': 'AspenQuotes/1.0 (Embedded Checkout; Node.js)', ...headers };
  if (body) h['Content-Type'] = 'application/json';
  let res, text;
  try {
    res = await fetch(e.base + path, { method, headers: h, body: body ? JSON.stringify(body) : undefined, redirect: 'error', signal: AbortSignal.timeout(15000) });
    text = await res.text();
  } catch { throw new PaymentError('Couldn\'t reach the payment service. Please try again in a minute.', 'network'); }
  let data; try { data = JSON.parse(text); } catch { data = { raw: text.slice(0, 300) }; }
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) throw new PaymentError('North didn\'t accept the shop\'s key. (Check NORTH_PRIVATE_KEY, NORTH_CHECKOUT_ID and NORTH_PROFILE_ID in Render.)', 'auth');
    const m = data && (data.message || data.error || data.title);
    console.error('[north]', method, path, res.status, String(text).slice(0, 300));
    throw new PaymentError(m ? `Payment service: ${String(m).slice(0, 200)}` : 'The payment service had a problem. Please try again.', 'north');
  }
  return data;
}

const dollars = c => Math.round(c) / 100;
const sessionTypes = new Map();
const sessionType = token => sessionTypes.get(token) || 'form';
// A new session: one payment attempt, good for 30 minutes. lines: [{ name, amountCents, qty }].
async function createSession({ amountCents, lines, ref }) {
  const products = (lines || []).map(l => ({ name: String(l.name).slice(0, 120), price: dollars(l.amountCents), quantity: l.qty }));
  const sum = products.reduce((a, p) => a + Math.round(p.price * 100) * p.quantity, 0);
  const body = { checkoutId: env().checkoutId, profileId: env().profileId, amount: dollars(amountCents) };
  if (products.length && sum === amountCents) body.products = products;      // must add up exactly, or North refuses
  if (ref) body.additionalFields = { order_nbr: String(ref).slice(0, 25), reference_nbr: String(ref).slice(0, 25) };
  const s = await north('POST', '/api/sessions', { body });
  if (!s || !s.token) throw new PaymentError('The payment service didn\'t start a payment.', 'north');
  // "form" (North's whole checkout: its own summary and Pay button) or "fields" (just the card boxes).
  const t = String((s.session && s.session.type) || '').toLowerCase();
  if (t) sessionTypes.set(s.token, t);
  if (sessionTypes.size > 500) sessionTypes.delete(sessionTypes.keys().next().value);
  return s.token;
}

// { status: 'Open'|'Verified'|'Approved'|'Declined', body: { auth_resp, auth_amount, auth_guid, auth_card_type, auth_card_l, … } }
async function sessionStatus(token) {
  const e = env();
  const d = await north('GET', '/api/sessions/status', { headers: { SessionToken: token, CheckoutId: e.checkoutId, ProfileId: e.profileId } });
  const status = String(d.status || (d.session && d.session.status) || '');
  const body = d.body && typeof d.body === 'object' ? d.body : {};
  return { status, body };
}

// Lower-case keys, and keep only what we need (never the card number).
function receipt(body) {
  const b = {}; for (const [k, v] of Object.entries(body || {})) b[String(k).toLowerCase()] = v;
  return {
    resp: String(b.auth_resp ?? ''), amountCents: Math.round(Number(b.auth_amount) * 100), guid: b.auth_guid ? String(b.auth_guid).slice(0, 40) : null,
    code: b.auth_code ? String(b.auth_code).slice(0, 20) : null, cardType: b.auth_card_type ? String(b.auth_card_type).slice(0, 4) : null,
    cardL: b.auth_card_l != null ? String(b.auth_card_l).slice(0, 10) : null,
    last4: String(b.auth_masked_account_nbr || '').replace(/\D/g, '').slice(-4) || null
  };
}

// Credit, debit or prepaid? North sends auth_card_l. Until North confirms its exact codes, anything we don't
// recognise counts as "not credit", so a card fee is never left on a debit or prepaid card.
function funding(r) {
  if (!r) return null;
  const t = String(r.cardType || '').toUpperCase(), l = String(r.cardL || '').trim().toLowerCase();
  if (['O', '0', 'E'].includes(t)) return 'debit';          // Other debit, Maestro, EBT
  if (t === '6') return 'prepaid';                            // stored value / gift card
  if (/^(c|cr|credit)$/.test(l)) return 'credit';
  if (/^(d|db|debit)$/.test(l)) return 'debit';
  if (/^(p|pp|prepaid)$/.test(l)) return 'prepaid';
  return null;
}

// Refund part of a payment. North's exact refund call for Embedded Checkout isn't in their public guide yet;
// it's only tried once NORTH_REFUND_PATH is set (e.g. /api/payments/refund), otherwise staff are asked to refund in North.
async function refund(guid, amountCents) {
  const e = env();
  if (!e.refundPath) throw new PaymentError('Refunds through North aren\'t set up in the app yet. Refund it in North\'s dashboard.', 'no_refund');
  return north('POST', e.refundPath.startsWith('/') ? e.refundPath : `/${e.refundPath}`,
    { body: { orig_auth_guid: guid, amount: dollars(amountCents) }, headers: { CheckoutId: e.checkoutId, ProfileId: e.profileId } });
}

// North signs each transaction webhook: X-YourApp-Signature-256 = HMAC-SHA256 hex, X-YourApp-Timestamp = Unix milliseconds.
// The signing key is the webhook signing secret shown in North's API Keys window (when a webhook domain is set in the
// Checkout Designer): Render setting NORTH_WEBHOOK_SECRET. Without it, the checkout's private key is used, as the
// first guide described. The guide doesn't say whether the timestamp is part of what's signed, so both are accepted.
function verifyWebhook(raw, sigHeader, tsHeader) {
  const keys = [String(process.env.NORTH_WEBHOOK_SECRET || '').trim(), env().key].filter(Boolean);
  if (!keys.length) throw new PaymentError('North isn\'t set up.', 'not_configured');
  const sig = String(sigHeader || '').trim().replace(/^(v1|sha256)=/i, '').trim().toLowerCase();   // North sends "v1=<hex>"
  const ts = Number(tsHeader);
  if (!sig || !/^[0-9a-f]{64}$/.test(sig)) throw new PaymentError('Missing signature.', 'bad_signature');
  if (!ts || Math.abs(Date.now() - (ts < 1e12 ? ts * 1000 : ts)) > 5 * 60 * 1000) throw new PaymentError('Signature too old.', 'bad_signature');
  const ok = keys.some(key => [raw, `${tsHeader}.${raw}`].some(s => {
    const exp = crypto.createHmac('sha256', key).update(s).digest('hex');
    return crypto.timingSafeEqual(Buffer.from(exp), Buffer.from(sig));
  }));
  if (!ok) throw new PaymentError('Bad signature.', 'bad_signature');
  return JSON.parse(raw);
}

module.exports = { ready, missing, createSession, sessionType, sessionStatus, receipt, funding, refund, verifyWebhook, PaymentError, env };
