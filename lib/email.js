// Sending quotes and invoices by email through your Google Workspace account,
// plus a ready-to-paste text message for Podium.
const nodemailer = require('nodemailer');

module.exports = function (app, ctx) {
  const { db, getSetting, setSetting, requireLogin, flash, logEvent, money, fmtDay, shopInfo, loadQuote, clientIp, UPLOAD_DIR, path, fs } = ctx;

  const DEFAULTS = { address: '', appPassword: '', fromName: '', bcc: '', publicUrl: '', host: 'smtp.gmail.com', port: 465 };
  const emailSettings = () => ({ ...DEFAULTS, ...getSetting('email', {}) });
  const configured = () => { const e = emailSettings(); return Boolean(e.address && e.appPassword); };

  // The web address customers use to open links. Until the app is online this is this computer.
  function publicBase(req) {
    const e = emailSettings();
    return (e.publicUrl || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
  }
  const isLocal = base => /\/\/(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(:|\/|$)/.test(base);
  ctx.publicBase = publicBase;
  ctx.emailConfigured = configured;
  // Plain short email (used for sign-in codes).
  ctx.sendPlainEmail = (to, subject, text) => {
    const e = emailSettings();
    return transport().sendMail({ from: { name: e.fromName || shopInfo().name, address: e.address }, to, subject: String(subject).replace(/[\r\n]+/g, ' '), text });
  };

  function transport() {
    const e = emailSettings();
    const port = Number(e.port) || 465;
    return nodemailer.createTransport({
      host: e.host || 'smtp.gmail.com', port, secure: port === 465, requireTLS: port !== 465 && port !== 1025,
      auth: e.address && e.appPassword ? { user: e.address, pass: e.appPassword } : undefined,
      tls: port === 1025 ? { rejectUnauthorized: false } : undefined,          // 1025 = local test mail server only
      disableFileAccess: true, disableUrlAccess: true,
      connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 30000
    });
  }

  function logoAttachment() {
    const logo = shopInfo().logo;
    if (!logo || !/^logo-[a-f0-9]+\.(png|jpg|webp|gif)$/.test(logo)) return null;
    const file = path.join(UPLOAD_DIR, logo);
    if (!fs.existsSync(file)) return null;
    return { filename: logo, content: fs.readFileSync(file), cid: 'shoplogo@quoteapp' };
  }

  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const firstName = n => String(n || '').trim().split(/\s+/)[0] || 'there';

  // What the email/text says, by stage.
  function wording(data) {
    const { q, customer, totals } = data;
    const shop = shopInfo().name;
    const x = ctx.jobExtras(q);
    if (q.stage === 'invoice') {
      return {
        kind: 'invoice', subject: `Invoice #${q.number} from ${shop}`,
        message: `Hi ${firstName(customer.name)},\n\nThank you for your order! Your invoice is ready. You can view it using the button below.${x.balance > 0 ? `\n\nBalance due: ${money(x.balance)}${q.invoice_due ? ` (due ${fmtDay(q.invoice_due)})` : ''}.` : ''}\n\nThanks,\n${shop}`,
        button: 'View your invoice', amountLabel: x.balance > 0 ? 'Balance due' : 'Total', amount: x.balance > 0 ? x.balance : x.amountDue,
        text: `Hi ${firstName(customer.name)}, your invoice #${q.number} from ${shop} is ready${x.balance > 0 ? ` (balance ${money(x.balance)})` : ''}: `
      };
    }
    return {
      kind: 'quote', subject: `Your quote #${q.number} from ${shop}${q.title ? ' – ' + q.title : ''}`,
      message: `Hi ${firstName(customer.name)},\n\nThanks for reaching out! Your quote is ready. Click the button below to review the details and mockups, and approve it when you're ready.\n\nLet us know if you have any questions.\n\nThanks,\n${shop}`,
      button: 'View & approve your quote', amountLabel: 'Quote total', amount: totals.total,
      text: `Hi ${firstName(customer.name)}! Your quote #${q.number} from ${shop} is ready to review and approve: `
    };
  }
  ctx.emailWording = data => wording(data);

  function html({ message, button, link, amountLabel, amount, number, kind, title, heading }) {
    const shop = shopInfo();
    const logo = logoAttachment();
    const paras = esc(message).split(/\n{2,}/).map(p => `<p style="margin:0 0 14px">${p.replace(/\n/g, '<br>')}</p>`).join('');
    return `<!DOCTYPE html><html><body style="margin:0;background:#f3f4f6;font-family:Arial,Helvetica,sans-serif;color:#1d2430">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f4f6;padding:24px 0"><tr><td align="center">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:10px;overflow:hidden">
<tr><td style="padding:28px 32px 8px;text-align:center">${logo ? `<img src="cid:shoplogo@quoteapp" alt="${esc(shop.name)}" style="max-height:70px;max-width:260px">` : `<div style="font-size:22px;font-weight:bold">${esc(shop.name)}</div>`}</td></tr>
<tr><td style="padding:16px 32px 4px;font-size:15px;line-height:1.5">${paras}</td></tr>
<tr><td style="padding:4px 32px 8px"><table role="presentation" width="100%" style="background:#f6f9fe;border:1px solid #d5e2f5;border-radius:8px"><tr>
<td style="padding:14px 16px;font-size:14px;color:#475260">${heading ? esc(heading) : `${kind === 'invoice' ? 'Invoice' : 'Quote'} #${number}`}${title ? `<br><span style="color:#1d2430">${esc(title)}</span>` : ''}</td>
<td style="padding:14px 16px;text-align:right;font-size:13px;color:#475260">${esc(amountLabel)}<br><strong style="font-size:20px;color:#1d2430">${esc(money(amount))}</strong></td></tr></table></td></tr>
<tr><td style="padding:18px 32px 26px;text-align:center"><a href="${esc(link)}" style="display:inline-block;background:#1f5fbf;color:#ffffff;text-decoration:none;font-weight:bold;padding:14px 28px;border-radius:8px;font-size:16px">${esc(button)}</a>
<div style="font-size:12px;color:#6b7480;margin-top:12px">Or copy this link: <a href="${esc(link)}" style="color:#1f5fbf">${esc(link)}</a></div></td></tr>
<tr><td style="padding:16px 32px;background:#fafbfc;border-top:1px solid #e3e6ea;font-size:12px;color:#6b7480;text-align:center">${esc(shop.name)}${shop.phone ? ' · ' + esc(shop.phone) : ''}${shop.email ? ' · ' + esc(shop.email) : ''}${shop.address ? '<br>' + esc(shop.address).replace(/\n/g, ', ') : ''}</td></tr>
</table></td></tr></table></body></html>`;
  }

  async function send({ to, subject, message, link, data, w }) {
    const e = emailSettings();
    const shop = shopInfo();
    const logo = logoAttachment();
    return transport().sendMail({
      from: { name: e.fromName || shop.name, address: e.address },
      to, bcc: e.bcc || undefined, replyTo: shop.email || e.address, subject,
      text: `${message}\n\n${w.button}: ${link}\n`,
      html: html({ message, button: w.button, link, amountLabel: w.amountLabel, amount: w.amount, number: data.q.number, kind: w.kind, title: data.q.title }),
      attachments: logo ? [logo] : []
    });
  }
  // Same look as quote emails, for other things (statements).
  ctx.sendBrandedEmail = ({ to, subject, message, button, link, heading, amountLabel, amount }) => {
    const e = emailSettings(), shop = shopInfo(), logo = logoAttachment();
    return transport().sendMail({
      from: { name: e.fromName || shop.name, address: e.address }, to, bcc: e.bcc || undefined, replyTo: shop.email || e.address,
      subject: String(subject).replace(/[\r\n]+/g, ' '), text: `${message}\n\n${button}: ${link}\n`,
      html: html({ message, button, link, amountLabel, amount, heading, kind: 'other' }), attachments: logo ? [logo] : []
    });
  };
  const friendlyError = err => {
    const m = String(err && (err.response || err.message) || err);
    if (/535|534|Username and Password not accepted|Invalid login|Application-specific password required/i.test(m)) return 'Google rejected the login. Check the email address and app password under Settings → Email.';
    if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|ESOCKET|ECONNECTION/i.test(m)) return 'Couldn\'t reach the email server. Check this computer\'s internet connection.';
    return 'The email didn\'t send: ' + m.slice(0, 160);
  };

  ctx.friendlyEmailError = err => friendlyError(err);
  // ---------- send a quote or invoice ----------
  app.post('/quotes/:id/email', requireLogin, async (req, res) => {
    const data = loadQuote(Number(req.params.id));
    if (!data) return res.redirect('/quotes');
    const back = `/quotes/${data.q.id}#send`;
    if (!configured()) { flash(req, 'err', 'Set up email first under Admin → Settings → Email.'); return res.redirect(back); }
    const to = String(req.body.to || '').split(/[,;]/).map(s => s.trim()).filter(Boolean);
    if (!to.length || to.length > 5 || !to.every(a => /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/.test(a))) { flash(req, 'err', 'Enter a valid email address (up to 5, separated by commas).'); return res.redirect(back); }
    const counts = db.prepare('SELECT (SELECT COUNT(*) FROM quote_items WHERE quote_id = ?) + (SELECT COUNT(*) FROM charges WHERE quote_id = ?) AS n').get(data.q.id, data.q.id).n;
    if (!counts) { flash(req, 'err', 'Add at least one item before sending.'); return res.redirect(back); }
    const w = wording(data);
    const subject = String(req.body.subject || w.subject).replace(/[\r\n]+/g, ' ').trim().slice(0, 200);
    const message = String(req.body.message || w.message).replace(/\r/g, '').trim().slice(0, 5000);
    const link = `${publicBase(req)}/q/${data.q.public_token}`;
    try {
      await send({ to: to.join(', '), subject, message, link, data, w });
    } catch (err) {
      console.error('Email failed:', err && err.message);
      flash(req, 'err', friendlyError(err));
      return res.redirect(back);
    }
    // Emailing a quote counts as sending it.
    if (data.q.stage === 'quote' && ['draft', 'request', 'changes_requested'].includes(data.q.status)) {
      db.prepare("UPDATE quotes SET status = 'sent', sent_at = datetime('now'), updated_at = datetime('now') WHERE id = ?").run(data.q.id);
    } else if (data.q.stage === 'quote' && data.q.status === 'sent') {
      db.prepare("UPDATE quotes SET sent_at = datetime('now'), updated_at = datetime('now') WHERE id = ?").run(data.q.id);
    }
    // Save a new email address on a customer who didn't have one.
    if (!data.customer.email) db.prepare('UPDATE customers SET email = ? WHERE id = ?').run(to[0], data.customer.id);
    logEvent(data.q.id, req.user.name, `Emailed ${w.kind}`, `To ${to.join(', ')}: "${subject}"`, clientIp(req));
    flash(req, 'ok', `${w.kind === 'invoice' ? 'Invoice' : 'Quote'} emailed to ${to.join(', ')}.`);
    res.redirect(`/quotes/${data.q.id}`);
  });

  // Log that a text was sent (staff pasted it into Podium).
  app.post('/quotes/:id/texted', requireLogin, (req, res) => {
    const q = db.prepare('SELECT * FROM quotes WHERE id = ?').get(Number(req.params.id));
    if (!q) return res.redirect('/quotes');
    if (q.stage === 'quote' && ['draft', 'request', 'changes_requested'].includes(q.status)) {
      db.prepare("UPDATE quotes SET status = 'sent', sent_at = datetime('now'), updated_at = datetime('now') WHERE id = ?").run(q.id);
    }
    logEvent(q.id, req.user.name, `Texted ${q.stage === 'invoice' ? 'invoice' : 'quote'} link`, String(req.body.to || '').slice(0, 40) || null, clientIp(req));
    flash(req, 'ok', 'Logged as texted.');
    res.redirect(`/quotes/${q.id}`);
  });

  // ---------- settings ----------
  app.get('/settings/email', ctx.requirePerm('__owner'), (req, res) => {
    const e = emailSettings();
    res.render('settings_email', { title: 'Email settings', e: { ...e, appPassword: e.appPassword ? '••••••••' : '' }, hasPassword: Boolean(e.appPassword),
      base: publicBase(req), local: isLocal(publicBase(req)) });
  });
  app.post('/settings/email', ctx.requirePerm('__owner'), (req, res) => {
    const old = emailSettings();
    const b = req.body;
    const pw = String(b.appPassword || '').replace(/\s+/g, '');
    let publicUrl = String(b.publicUrl || '').trim().replace(/\/+$/, '');
    if (publicUrl && !/^https?:\/\/[^\s/]+(\/[^\s]*)?$/i.test(publicUrl)) { flash(req, 'err', 'The web address should look like https://app.yourshop.com'); return res.redirect('/settings/email'); }
    const address = String(b.address || '').trim().slice(0, 160);
    const host = String(b.host || 'smtp.gmail.com').trim().slice(0, 120) || 'smtp.gmail.com', port = Number(b.port) || 465;
    const newPw = pw && !/^•+$/.test(pw) ? pw : '';
    // The saved password is only kept if it would go to the same mail server and account as before.
    const sameAccount = address === old.address && host === (old.host || 'smtp.gmail.com') && port === (Number(old.port) || 465);
    if (!newPw && !b.clearPassword && old.appPassword && !sameAccount) {
      flash(req, 'err', 'You changed the email address or mail server. Type the app password again so it isn\'t sent somewhere new.');
      return res.redirect('/settings/email');
    }
    setSetting('email', {
      address,
      appPassword: b.clearPassword ? '' : (newPw || old.appPassword),
      fromName: String(b.fromName || '').trim().slice(0, 80),
      bcc: String(b.bcc || '').trim().slice(0, 160),
      publicUrl,
      host, port
    });
    flash(req, 'ok', 'Email settings saved.');
    res.redirect('/settings/email');
  });
  app.post('/settings/email/test', ctx.requirePerm('__owner'), async (req, res) => {
    if (!configured()) { flash(req, 'err', 'Enter the email address and app password, save, then send a test.'); return res.redirect('/settings/email'); }
    const e = emailSettings();
    const to = String(req.body.to || e.address).trim();
    try {
      await transport().sendMail({ from: { name: e.fromName || shopInfo().name, address: e.address }, to, subject: `Test email from ${shopInfo().name}'s quote app`,
        text: 'It works! Quotes and invoices can now be emailed from the app.', html: '<p>It works! Quotes and invoices can now be emailed from the app.</p>' });
      flash(req, 'ok', `Test email sent to ${to}. Check that inbox (and spam, the first time).`);
    } catch (err) {
      console.error('Test email failed:', err && err.message);
      flash(req, 'err', friendlyError(err));
    }
    res.redirect('/settings/email');
  });
};
