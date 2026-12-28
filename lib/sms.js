// Text messages through Twilio's REST API (no SDK). Used for sign-in codes. To use another provider,
// replace send() here; nothing else changes.
// Render env vars: TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, and TWILIO_FROM (your Twilio number, like +18015551234)
// or TWILIO_MESSAGING_SERVICE_SID.
const env = () => ({ sid: process.env.TWILIO_ACCOUNT_SID || '', token: process.env.TWILIO_AUTH_TOKEN || '',
  from: process.env.TWILIO_FROM || '', service: process.env.TWILIO_MESSAGING_SERVICE_SID || '',
  base: process.env.TWILIO_BASE || 'https://api.twilio.com' });
const ready = () => { const e = env(); return Boolean(/^AC[0-9a-f]{32}$/i.test(e.sid) && e.token && (e.from || e.service)); };

// US and Canada mobile numbers only (stops texts being run up to expensive overseas numbers).
function normalize(raw) {
  let d = String(raw || '').replace(/[^\d+]/g, '');
  if (d.startsWith('+')) d = d.slice(1);
  if (d.length === 10) d = '1' + d;
  if (!/^1[2-9]\d{2}[2-9]\d{6}$/.test(d)) return null;
  return '+' + d;
}
const mask = p => p ? `(•••) •••-${p.slice(-4)}` : '';

class SmsError extends Error {}
async function send(to, body) {
  if (!ready()) throw new SmsError('Texting isn\'t set up.');
  const e = env(), num = normalize(to);
  if (!num) throw new SmsError('That isn\'t a US or Canada phone number.');
  const form = new URLSearchParams({ To: num, Body: body });
  if (e.service) form.set('MessagingServiceSid', e.service); else form.set('From', e.from);
  let r;
  try {
    r = await fetch(`${e.base}/2010-04-01/Accounts/${encodeURIComponent(e.sid)}/Messages.json`, {
      method: 'POST', body: form, signal: AbortSignal.timeout(15000),
      headers: { authorization: 'Basic ' + Buffer.from(`${e.sid}:${e.token}`).toString('base64'), 'content-type': 'application/x-www-form-urlencoded' } });
  } catch { throw new SmsError('Couldn\'t reach the texting service. Try again.'); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    console.error(`[sms] Twilio ${r.status} ${j.code || ''}: ${String(j.message || '').slice(0, 200)}`);
    throw new SmsError(r.status === 401 ? 'The texting service rejected the shop\'s login. Ask the owner to check the Twilio settings.' : 'The text didn\'t send. Check the number and try again.');
  }
  return j.sid;
}
module.exports = { ready, send, normalize, mask, SmsError };
