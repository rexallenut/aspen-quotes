// Companies with several people (16.2). A customer is the account (BYU Bookstore); its people are contacts.
// Every quote, job and invoice stays under the company and remembers which person ordered it.
// The main contact is mirrored in the customer's own name/email/phone, so statements and older screens keep working.
module.exports = function (app, ctx) {
  const { db, requireLogin, requirePerm, flash, clientIp } = ctx;
  const clean = (v, n = 120) => String(v || '').trim().replace(/\s+/g, ' ').slice(0, n);
  const contactsOf = id => db.prepare(`SELECT k.*, (SELECT COUNT(*) FROM quotes q WHERE q.contact_id = k.id) AS orders
    FROM customer_contacts k WHERE k.customer_id = ? ORDER BY k.is_primary DESC, k.name COLLATE NOCASE`).all(Number(id));
  ctx.contactsOf = contactsOf;
  ctx.primaryContact = id => db.prepare('SELECT * FROM customer_contacts WHERE customer_id = ? ORDER BY is_primary DESC, id LIMIT 1').get(Number(id)) || null;
  // Who to talk to about a quote: the person who ordered it, else the main contact.
  ctx.contactForQuote = q => (q.contact_id && db.prepare('SELECT * FROM customer_contacts WHERE id = ? AND customer_id = ?').get(q.contact_id, q.customer_id))
    || ctx.primaryContact(q.customer_id);
  // Find a person by email across all companies (website orders, quote requests).
  ctx.contactByEmail = email => {
    const e = String(email || '').trim().toLowerCase();
    if (!e) return null;
    return db.prepare(`SELECT k.* FROM customer_contacts k JOIN customers c ON c.id = k.customer_id
      WHERE lower(k.email) = ? ORDER BY c.archived_at IS NOT NULL, k.is_primary DESC, k.id LIMIT 1`).get(e) || null;
  };
  // For website orders and quote requests: find the person by email (then phone) at any company, or add a new customer.
  // A new person who names a company we already have is NOT joined to it automatically (anyone can type "BYU Bookstore");
  // instead `sameCompany` is returned so staff can merge if it's right.
  const digits = v => String(v || '').replace(/\D/g, '').slice(-10);
  ctx.findOrAddPerson = ({ name, email, phone, company, address, notes }) => {
    const e = String(email || '').trim().toLowerCase();
    let k = ctx.contactByEmail(e);
    if (!k && digits(phone).length >= 7) {
      k = db.prepare("SELECT * FROM customer_contacts WHERE phone IS NOT NULL AND phone != ''").all().find(x => digits(x.phone) === digits(phone)) || null;
    }
    if (!k && e) {   // a customer with this email but no matching person (older data)
      const c = db.prepare('SELECT * FROM customers WHERE lower(email) = ? ORDER BY archived_at IS NOT NULL, id LIMIT 1').get(e);
      if (c) k = ctx.primaryContact(c.id);
    }
    if (k) {
      if (e && !k.email) db.prepare('UPDATE customer_contacts SET email = ? WHERE id = ?').run(e, k.id);
      if (phone && !k.phone) db.prepare('UPDATE customer_contacts SET phone = ? WHERE id = ?').run(String(phone).slice(0, 40), k.id);
      if (k.is_primary) mirror(k.customer_id);
      return { customer: customer(k.customer_id), contact: k, isNew: false, sameCompany: null };
    }
    const comp = String(company || '').trim();
    const sameCompany = comp ? db.prepare("SELECT * FROM customers WHERE lower(TRIM(company)) = lower(?) AND archived_at IS NULL ORDER BY id LIMIT 1").get(comp) || null : null;
    const id = Number(db.prepare('INSERT INTO customers (name, company, email, phone, address, price_type, notes) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(String(name || e || 'Customer').slice(0, 100), comp || null, e || null, phone || null, address || null, 'retail', notes || null).lastInsertRowid);
    return { customer: customer(id), contact: ctx.primaryContact(id), isNew: true, sameCompany };
  };
  ctx.sameCompanyNote = (sc, person) => sc ? `${person} named ${ctx.customerLabel(sc)}, which is already a customer. If they order for them, open this customer and merge it into ${ctx.customerLabel(sc)}.` : null;

  // A company's display name: the company, or the person's name for individuals.
  ctx.customerLabel = c => (c && (String(c.company || '').trim() || c.name)) || '';

  const customer = id => db.prepare('SELECT * FROM customers WHERE id = ?').get(Number(id));
  const back = (res, id) => res.redirect(`/customers/${id}#people`);
  function fields(b) {
    return { name: clean(b.name), title: clean(b.title, 80) || null, email: clean(b.email, 160).toLowerCase() || null,
      phone: clean(b.phone, 40) || null, notes: String(b.notes || '').trim().slice(0, 500) || null };
  }
  // Copy the main contact into the customer row (keeps statements, older lists and emails pointing at them).
  function mirror(customerId) {
    const p = db.prepare('SELECT * FROM customer_contacts WHERE customer_id = ? AND is_primary = 1').get(customerId);
    if (p) db.prepare('UPDATE customers SET name = ?, email = ?, phone = ? WHERE id = ?').run(p.name, p.email || '', p.phone || '', customerId);
  }

  app.post('/customers/:id(\\d+)/contacts', requireLogin, (req, res) => {
    const c = customer(req.params.id);
    if (!c) return res.redirect('/customers');
    const f = fields(req.body);
    if (!f.name) { flash(req, 'err', 'Enter the person\'s name.'); return back(res, c.id); }
    const first = !db.prepare('SELECT 1 FROM customer_contacts WHERE customer_id = ?').get(c.id);
    db.prepare('INSERT INTO customer_contacts (customer_id, name, title, email, phone, notes, is_primary) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(c.id, f.name, f.title, f.email, f.phone, f.notes, first ? 1 : 0);
    if (first) mirror(c.id);
    flash(req, 'ok', `${f.name} added to ${ctx.customerLabel(c)}.`);
    back(res, c.id);
  });
  app.post('/customers/:id(\\d+)/contacts/:kid(\\d+)', requireLogin, (req, res) => {
    const c = customer(req.params.id), k = c && db.prepare('SELECT * FROM customer_contacts WHERE id = ? AND customer_id = ?').get(Number(req.params.kid), c.id);
    if (!k) return res.redirect('/customers');
    const f = fields(req.body);
    if (!f.name) { flash(req, 'err', 'Enter the person\'s name.'); return back(res, c.id); }
    db.prepare('UPDATE customer_contacts SET name = ?, title = ?, email = ?, phone = ?, notes = ? WHERE id = ?').run(f.name, f.title, f.email, f.phone, f.notes, k.id);
    if (k.is_primary) mirror(c.id);
    flash(req, 'ok', `${f.name} saved.`);
    back(res, c.id);
  });
  app.post('/customers/:id(\\d+)/contacts/:kid(\\d+)/primary', requireLogin, (req, res) => {
    const c = customer(req.params.id), k = c && db.prepare('SELECT * FROM customer_contacts WHERE id = ? AND customer_id = ?').get(Number(req.params.kid), c.id);
    if (!k) return res.redirect('/customers');
    db.prepare('UPDATE customer_contacts SET is_primary = CASE WHEN id = ? THEN 1 ELSE 0 END WHERE customer_id = ?').run(k.id, c.id);
    mirror(c.id);
    flash(req, 'ok', `${k.name} is now the main contact.`);
    back(res, c.id);
  });
  app.post('/customers/:id(\\d+)/contacts/:kid(\\d+)/delete', requireLogin, (req, res) => {
    const c = customer(req.params.id), k = c && db.prepare('SELECT * FROM customer_contacts WHERE id = ? AND customer_id = ?').get(Number(req.params.kid), c.id);
    if (!k) return res.redirect('/customers');
    if (k.is_primary) { flash(req, 'err', 'Make someone else the main contact first.'); return back(res, c.id); }
    db.prepare('UPDATE quotes SET contact_id = NULL WHERE contact_id = ?').run(k.id);
    db.prepare('DELETE FROM customer_contacts WHERE id = ?').run(k.id);
    flash(req, 'ok', `${k.name} removed. Their past orders stay with ${ctx.customerLabel(c)}.`);
    back(res, c.id);
  });

  // Merge a duplicate customer into a company: its people, quotes, jobs, invoices, webstores and statements move over.
  // Blank details on the company (company name, email, phone, address) are filled from the duplicate. Returns true if it worked.
  function mergeInto(fromId, toId, userId) {
    const from = customer(fromId), to = customer(toId);
    if (!from || !to || from.id === to.id) return false;
    db.exec('BEGIN');
    try {
      // People: same email (or same name with no email) already there → reuse that person.
      for (const k of db.prepare('SELECT * FROM customer_contacts WHERE customer_id = ?').all(from.id)) {
        const same = k.email ? db.prepare('SELECT id FROM customer_contacts WHERE customer_id = ? AND lower(email) = lower(?)').get(to.id, k.email)
          : db.prepare("SELECT id FROM customer_contacts WHERE customer_id = ? AND lower(name) = lower(?)").get(to.id, k.name);
        if (same) {
          db.prepare('UPDATE quotes SET contact_id = ? WHERE contact_id = ?').run(same.id, k.id);
          db.prepare("UPDATE customer_contacts SET phone = COALESCE(NULLIF(phone, ''), ?), title = COALESCE(NULLIF(title, ''), ?) WHERE id = ?").run(k.phone, k.title, same.id);
          db.prepare('DELETE FROM customer_contacts WHERE id = ?').run(k.id);
        } else db.prepare('UPDATE customer_contacts SET customer_id = ?, is_primary = 0 WHERE id = ?').run(to.id, k.id);
      }
      // Quotes from before contacts existed: file them under the merged customer's main person.
      const fromMain = db.prepare('SELECT id FROM customer_contacts WHERE customer_id = ? AND lower(name) = lower(?) ORDER BY id LIMIT 1').get(to.id, from.name);
      if (fromMain) db.prepare('UPDATE quotes SET contact_id = ? WHERE customer_id = ? AND contact_id IS NULL').run(fromMain.id, from.id);
      for (const t of ['quotes', 'stores', 'finance_charges', 'statements']) db.prepare(`UPDATE ${t} SET customer_id = ? WHERE customer_id = ?`).run(to.id, from.id);
      // Fill in blanks on the company from the duplicate (never overwrite).
      db.prepare(`UPDATE customers SET company = COALESCE(NULLIF(TRIM(company), ''), ?), email = COALESCE(NULLIF(email, ''), ?), phone = COALESCE(NULLIF(phone, ''), ?),
        address = COALESCE(NULLIF(address, ''), ?) WHERE id = ?`).run(from.company || null, from.email || null, from.phone || null, from.address || null, to.id);
      const differs = [from.price_type !== to.price_type && `it was ${from.price_type} pricing`, !!from.tax_exempt !== !!to.tax_exempt && `it was ${from.tax_exempt ? '' : 'not '}tax exempt`].filter(Boolean);
      const note = `Merged from ${ctx.customerLabel(from)}${from.company && from.company !== from.name ? ` (${from.name})` : ''} on ${ctx.localDate()}${differs.length ? ` (${differs.join(', ')})` : ''}.${from.notes ? ` Its notes: ${from.notes}` : ''}`;
      db.prepare("UPDATE customers SET notes = TRIM(COALESCE(notes, '') || char(10) || ?) WHERE id = ?").run(note, to.id);
      db.prepare("UPDATE customers SET archived_at = COALESCE(archived_at, datetime('now')), archived_by = ?, notes = TRIM(COALESCE(notes, '') || char(10) || ?) WHERE id = ?")
        .run(userId || null, `Merged into ${ctx.customerLabel(to)} (#${to.id}).`, from.id);
      db.exec('COMMIT');
      return true;
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch {}
      console.error('[merge]', e);
      return false;
    }
  }
  ctx.mergeCustomers = mergeInto;
  app.post('/customers/:id(\\d+)/merge', requireLogin, requirePerm('archive'), (req, res) => {
    const from = customer(req.params.id), to = customer(req.body.into);
    if (!from || !to || from.id === to.id) { flash(req, 'err', 'Pick the company to merge into.'); return res.redirect(`/customers/${req.params.id}`); }
    if (!mergeInto(from.id, to.id, req.user.id)) { flash(req, 'err', 'The merge didn\'t work. Nothing was changed.'); return res.redirect(`/customers/${from.id}`); }
    flash(req, 'ok', `${ctx.customerLabel(from)} merged into ${ctx.customerLabel(to)}. The old record is archived.`);
    res.redirect(`/customers/${to.id}`);
  });

  // ---------- find duplicates and merge many at once ----------
  // Customers that look like the same company: same company name (ignoring case, punctuation and Inc/LLC),
  // the same email, or the same phone number, on the customer or any of its people.
  const SUFFIX = /\b(inc|llc|l\s?l\s?c|co|corp|corporation|company|ltd|the)\b/g;
  const normCompany = v => String(v || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9 ]+/g, ' ').replace(SUFFIX, ' ').replace(/\s+/g, '');
  const normName = v => String(v || '').toLowerCase().replace(/[^a-z]+/g, '');
  function duplicateGroups(onlyIds) {
    const list = db.prepare(`SELECT c.*, (SELECT COUNT(*) FROM quotes q WHERE q.customer_id = c.id) AS orders,
        (SELECT MAX(q.created_at) FROM quotes q WHERE q.customer_id = c.id) AS last_order
      FROM customers c WHERE c.archived_at IS NULL`).all().filter(c => !onlyIds || onlyIds.includes(c.id));
    const people = db.prepare('SELECT customer_id, name, email, phone FROM customer_contacts').all();
    const parent = new Map(list.map(c => [c.id, c.id]));
    const find = x => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
    const join = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent.set(ra, rb); };
    const why = new Map();                                 // root-independent: reasons per pair key
    const keyed = new Map();
    const add = (key, id, reason) => {
      if (!key) return;
      const seen = keyed.get(key);
      if (seen && seen.id !== id) { join(seen.id, id); why.set(id, reason); why.set(seen.id, reason); }
      else if (!seen) keyed.set(key, { id });
    };
    for (const c of list) {
      if (onlyIds) { join(onlyIds[0], c.id); continue; }   // picked by hand: one group
      const comp = normCompany(c.company);
      if (comp.length >= 3) add(`c:${comp}`, c.id, 'same company name');
      else if (normName(c.name).length >= 5) add(`n:${normName(c.name)}`, c.id, 'same name');
    }
    if (!onlyIds) {
      const ids = new Set(list.map(c => c.id));
      for (const c of list) {
        if (c.email) add(`e:${c.email.trim().toLowerCase()}`, c.id, 'same email');
        const d = String(c.phone || '').replace(/\D/g, '').slice(-10); if (d.length >= 7) add(`p:${d}`, c.id, 'same phone');
      }
      for (const k of people) if (ids.has(k.customer_id)) {
        if (k.email) add(`e:${k.email.trim().toLowerCase()}`, k.customer_id, 'same email');
        const d = String(k.phone || '').replace(/\D/g, '').slice(-10); if (d.length >= 7) add(`p:${d}`, k.customer_id, 'same phone');
      }
    }
    const groups = new Map();
    for (const c of list) { const r = find(c.id); (groups.get(r) || groups.set(r, []).get(r)).push(c); }
    return [...groups.values()].filter(g => g.length > 1).map(g => {
      for (const c of g) { c.people = people.filter(k => k.customer_id === c.id).map(k => k.name); c.why = why.get(c.id) || (onlyIds ? 'picked' : ''); }
      // Keep the one with the most orders, then the oldest.
      g.sort((a, b) => b.orders - a.orders || String(a.created_at).localeCompare(String(b.created_at)) || a.id - b.id);
      return g;
    }).sort((a, b) => ctx.customerLabel(a[0]).localeCompare(ctx.customerLabel(b[0])));
  }
  ctx.duplicateGroups = duplicateGroups;
  app.get('/customers/duplicates', requireLogin, requirePerm('archive'), (req, res) => {
    const picked = [].concat(req.query.ids || []).flatMap(v => String(v).split(',')).map(Number).filter(Boolean);
    const groups = duplicateGroups(picked.length >= 2 ? [...new Set(picked)] : null);
    res.render('customer_duplicates', { title: 'Duplicate customers', groups, picked: picked.length >= 2 });
  });
  app.post('/customers/duplicates/merge', requireLogin, requirePerm('archive'), (req, res) => {
    // One or more groups: keep_<n> = the record to keep, merge_<n> = the ones to merge into it.
    let merged = 0, failed = 0, groups = 0;
    for (const key of Object.keys(req.body).filter(k => /^keep_\d+$/.test(k))) {
      const n = key.slice(5), keep = Number(req.body[key]);
      const from = [].concat(req.body[`merge_${n}`] || []).flatMap(v => String(v).split(',')).map(Number).filter(id => id && id !== keep);
      if (!keep || !from.length || !customer(keep)) continue;
      groups++;
      for (const id of from) (mergeInto(id, keep, req.user.id) ? merged++ : failed++);
    }
    if (!merged && !failed) flash(req, 'err', 'Nothing was picked to merge.');
    else flash(req, failed ? 'err' : 'ok', `Merged ${merged} duplicate${merged === 1 ? '' : 's'} into ${groups} customer${groups === 1 ? '' : 's'}.${failed ? ` ${failed} didn't work and weren't changed.` : ''} The duplicates are archived, and their people and orders moved over.`);
    res.redirect(req.body.back === 'list' ? '/customers' : '/customers/duplicates');
  });

  // Change who ordered a quote.
  app.post('/quotes/:id(\\d+)/contact', requireLogin, (req, res) => {
    const q = db.prepare('SELECT id, customer_id FROM quotes WHERE id = ?').get(Number(req.params.id));
    if (!q) return res.redirect('/quotes');
    const k = db.prepare('SELECT * FROM customer_contacts WHERE id = ? AND customer_id = ?').get(Number(req.body.contact_id), q.customer_id);
    db.prepare('UPDATE quotes SET contact_id = ? WHERE id = ?').run(k ? k.id : null, q.id);
    if (k) ctx.logEvent(q.id, req.user.name, 'Changed who ordered', k.name, clientIp(req));
    flash(req, 'ok', k ? `Ordered by ${k.name}.` : 'Saved.');
    res.redirect(`/quotes/${q.id}`);
  });
};
