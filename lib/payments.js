// The one place the app asks for card payments. It sends each payment to the processor the owner picked
// (Admin → Payments & deposits): Stripe (lib/pay_stripe.js) or North Embedded Checkout (lib/pay_north.js + lib/northpay.js).
// Payments already started finish with the processor they started on (Stripe ids start cs_/pi_, North ones ns_).
const S = require('./pay_stripe');
const N = require('./pay_north');
let ctx = null, northImpl = null;

const provider = () => {
  const p = ctx ? (ctx.getSetting('payments', {}) || {}).provider : null;
  return p === 'north' ? 'north' : 'stripe';
};
const isNorthId = id => /^ns_/.test(String(id || ''));
const isStripeRef = ref => /^(pi|ch|cs)_/.test(String(ref || ''));

module.exports = {
  init(c) { ctx = c; },
  useNorth(impl) { northImpl = impl; },
  provider,
  name: () => (provider() === 'north' ? 'North' : 'Stripe'),
  ready: () => (provider() === 'north' ? N.ready() && Boolean(northImpl) : S.ready()),
  // North: test mode while the checkout is in Draft Mode in North's Checkout Designer (the owner ticks it).
  testMode: () => (provider() === 'north' ? (ctx.getSetting('payments', {}) || {}).northLive !== true : S.testMode()),
  createCheckout: args => (provider() === 'north' ? northImpl.createCheckout(args) : S.createCheckout(args)),
  getCheckout: id => (isNorthId(id) ? northImpl.getCheckout(id) : S.getCheckout(id)),
  cardFunding: ref => (isStripeRef(ref) ? S.cardFunding(ref) : northImpl ? northImpl.cardFunding(ref) : null),
  refund: (ref, cents, key) => (isStripeRef(ref) ? S.refund(ref, cents, key) : N.refund(ref, cents)),
  verifyWebhook: S.verifyWebhook,
  webhookReady: () => (provider() === 'north' ? true : S.webhookReady()),
  // "Card (Stripe)", "Card (North TEST)" …: which processor took this payment.
  methodLabel: (sessionId, test) => `Card (${isNorthId(sessionId) ? 'North' : 'Stripe'}${test ? ' TEST' : ''})`,
  stripeReady: S.ready, stripeTest: S.testMode, stripeHook: S.webhookReady, northReady: N.ready, northMissing: N.missing,
  PaymentError: S.PaymentError
};
