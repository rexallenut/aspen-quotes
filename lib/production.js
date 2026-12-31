// Production tracking (16.3)
// - Each department on a job (its calendars) has its own status, press date, person and issue reason.
//   The job's overall status follows them: complete when every department is done.
// - Blanks are counted in by size and color; short sizes are flagged ("2XL 4 of 5").
// - Holds: a job whose mockup isn't approved or whose blanks aren't in can't get a press date
//   unless someone allowed to (override_holds) schedules it anyway.
// - The order-by date fills itself in (press date minus the lead time) when it's empty.
// - Shop floor notes and photos, and special instructions shown at the top and on the calendar.
module.exports = function (app, ctx) {
  const { db, requireLogin, flash, logEvent, notify, clientIp, addDays, JOB_STATUSES, multer, UPLOAD_DIR, fs, path, crypto, getSetting } = ctx;

  const DEPT_STATUSES = { waiting: 'Waiting', screens_burned: 'Screens burned', ready: 'Ready to print', in_production: 'In production',
    partial_complete: 'Partially complete', issue: 'Production issue', done: 'Done' };
  const BLANK_STATUSES = ['new', 'ordered', 'partial_received', 'received'];
  ctx.DEPT_STATUSES = DEPT_STATUSES; ctx.BLANK_STATUSES = BLANK_STATUSES;
  const orderLead = () => Math.max(1, Math.min(30, Number((getSetting('production', {}) || {}).orderLeadDays) || 5));
  ctx.orderLead = orderLead;
  // Promo products and stickers (16.8): no production time. They're ordered in, so the job gets an order date
  // (promoLeadDays before the customer's due date), the Promo calendar shows the job on that day, and the
  // Promo department goes to one person (Melody, unless the owner picks someone else on Production times).
  const promoLead = () => Math.max(0, Math.min(60, Number((getSetting('production', {}) || {}).promoLeadDays ?? 7)));
  function promoPerson() {
    const saved = Number((getSetting('production', {}) || {}).promoPerson);
    if (saved === -1) return null;                                                     // "nobody" picked
    const u = saved && db.prepare('SELECT id, name FROM users WHERE id = ? AND active = 1').get(saved);
    return u || db.prepare("SELECT id, name FROM users WHERE active = 1 AND name LIKE 'Melody%' ORDER BY id").get() || null;
  }
  ctx.promoLead = promoLead; ctx.promoPerson = promoPerson;
  app.post('/settings/production/promo', requireLogin, ctx.requirePerm('manage_settings'), (req, res) => {
    const lead = Math.floor(Number(req.body.promoLeadDays));
    const who = Number(req.body.promoPerson);
    const valid = who === -1 || (who > 0 && db.prepare('SELECT 1 FROM users WHERE id = ? AND active = 1').get(who));
    ctx.setSetting('production', { ...(getSetting('production', {}) || {}), promoLeadDays: lead >= 0 && lead <= 60 ? lead : 7, promoPerson: valid ? who : null });
    logEvent(null, req.user.name, 'Promo settings', `Order ${lead} days before due; promo goes to ${who === -1 ? 'nobody' : (db.prepare('SELECT name FROM users WHERE id = ?').get(who) || {}).name || 'Melody'}`, clientIp(req));
    flash(req, 'ok', 'Promo settings saved. They apply to jobs started from now on.');
    res.redirect('/settings/production');
  });
  const promoDeptId = () => Number((ctx.methodCalendarMap ? ctx.methodCalendarMap() : {})['promo-product']) || null;
  ctx.promoDeptId = promoDeptId;
  // Run when a job's calendars are set: date and person for the Promo department.
  ctx.promoSetup = id => {
    const q = get(id), pid = promoDeptId();
    if (!q || !pid) return;
    const row = db.prepare('SELECT * FROM quote_departments WHERE quote_id = ? AND department_id = ?').get(id, pid);
    if (!row) return;
    const person = promoPerson();
    if (person && !row.assigned_to) {
      db.prepare('UPDATE quote_departments SET assigned_to = ? WHERE quote_id = ? AND department_id = ?').run(person.id, id, pid);
      const others = db.prepare('SELECT COUNT(*) AS n FROM quote_departments WHERE quote_id = ? AND department_id != ?').get(id, pid).n;
      if (!others && !q.assigned_to) db.prepare('UPDATE quotes SET assigned_to = ? WHERE id = ?').run(person.id, id);
      logEvent(id, 'System', 'Promo assigned', `${person.name} (promo products and stickers)`, null);
    }
    const hasApparel = db.prepare("SELECT 1 FROM quote_items WHERE quote_id = ? AND COALESCE(kind, 'apparel') = 'apparel' AND customer_supplied = 0 LIMIT 1").get(id);
    let orderDate = q.order_date;
    if (!orderDate && !hasApparel && q.due_date) {
      orderDate = addDays(q.due_date, -promoLead());
      if (orderDate < ctx.localDate()) orderDate = ctx.localDate();
      db.prepare('UPDATE quotes SET order_date = ? WHERE id = ?').run(orderDate, id);
      logEvent(id, 'System', 'Order date set', `${orderDate} (${promoLead()} days before the customer's due date)`, null);
    }
    if (!row.production_date && (orderDate || q.due_date)) {
      db.prepare('UPDATE quote_departments SET production_date = ? WHERE quote_id = ? AND department_id = ?').run(orderDate || q.due_date, id, pid);
    }
  };
  const get = id => db.prepare('SELECT * FROM quotes WHERE id = ?').get(Number(id));
  const isYmd = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
  const parse = (v, d) => { try { return v ? JSON.parse(v) : d; } catch { return d; } };
  const deptRows = id => db.prepare(`SELECT qd.*, d.name, u.name AS assignee_name FROM quote_departments qd JOIN departments d ON d.id = qd.department_id
    LEFT JOIN users u ON u.id = qd.assigned_to WHERE qd.quote_id = ? ORDER BY d.name`).all(Number(id));
  ctx.deptRows = deptRows;
  const managerIds = () => {
    const m = ctx.Perm.matrix();
    return db.prepare('SELECT id, position FROM users WHERE active = 1').all().filter(u => (m[u.position] || []).includes('edit_jobs')).map(u => u.id);
  };

  // ---------- the job's overall status from its departments ----------
  function overallFrom(rows, blank) {
    const st = rows.map(r => r.status);
    if (st.every(s => s === 'done')) return 'complete';
    if (st.includes('issue')) return 'issue';
    if (st.includes('done')) return 'dept_done';
    if (st.includes('partial_complete')) return 'partial_complete';
    if (st.includes('in_production')) return 'in_production';
    if (st.includes('ready')) return 'ready';
    if (st.includes('screens_burned')) return 'screens_burned';
    return blank || 'new';
  }
  function syncJob(id, actorId) {
    const q = get(id);
    if (!q || q.stage !== 'job') return;
    const rows = deptRows(id);
    let status = q.job_status, prod = q.production_date;
    if (rows.length) {
      status = overallFrom(rows, q.blank_status);
      const dates = rows.map(r => r.production_date).filter(Boolean).sort();
      prod = dates[0] || null;
    } else if (BLANK_STATUSES.includes(q.job_status) && q.blank_status && q.blank_status !== q.job_status) {
      status = q.blank_status;
    }
    if (status === q.job_status && prod === q.production_date) return;
    db.prepare(`UPDATE quotes SET job_status = ?, production_date = ?, completed_at = CASE WHEN ? = 'complete' THEN COALESCE(completed_at, datetime('now')) ELSE NULL END,
      updated_at = datetime('now') WHERE id = ?`).run(status, prod, status, q.id);
    if (status === 'complete' && q.job_status !== 'complete') notify(ctx.ownerIds(), `Job #${q.number} is complete and ready to invoice`, `/quotes/${q.id}#workflow`, actorId || null);
  }
  ctx.syncJob = syncJob;

  // ---------- holds ----------
  function holdsFor(q) {
    const out = [];
    const mk = db.prepare('SELECT status FROM mockups WHERE quote_id = ?').all(q.id);
    if (mk.length && mk.some(m => m.status !== 'approved')) out.push('Mockup not approved');
    else if (!mk.length && db.prepare('SELECT 1 FROM designs WHERE quote_id = ? LIMIT 1').get(q.id)) out.push('No mockup yet');
    const items = db.prepare("SELECT customer_supplied FROM quote_items WHERE quote_id = ? AND COALESCE(kind, 'apparel') = 'apparel'").all(q.id);
    if (items.length && (q.blank_status || 'new') !== 'received') {
      out.push(items.every(i => i.customer_supplied) ? 'Customer\'s garments not in' : q.blank_status === 'partial_received' ? 'Blanks partly received' : 'Blanks not received');
    }
    return out;
  }
  ctx.holdsFor = holdsFor;
  // A press date being set on a job that's on hold: allowed only with an override from someone permitted.
  // Returns null when it may go ahead, or the message to show.
  ctx.holdCheck = (req, q, newDate, oldDate) => {
    if (!isYmd(newDate) || newDate === oldDate) return null;
    const holds = holdsFor(q);
    if (!holds.length) return null;
    if (req.body.override && req.can('override_holds')) {
      const note = `${req.user.name} scheduled it on hold (${holds.join(', ')}) on ${ctx.localDate()}`;
      db.prepare('UPDATE quotes SET hold_override = ? WHERE id = ?').run(note, q.id);
      logEvent(q.id, req.user.name, 'Scheduled while on hold', holds.join(', '), clientIp(req));
      return null;
    }
    return `Job #${q.number} is on hold: ${holds.join(', ').toLowerCase()}. ${req.can('override_holds') ? 'Check "Schedule anyway" to set the date.' : 'A manager can schedule it anyway.'}`;
  };
  // Fill in the order-by date from the press date when it's empty and blanks aren't ordered yet.
  ctx.autoOrderDate = (id) => {
    const q = get(id);
    if (!q || q.order_date || !q.production_date || !['new', null, undefined].includes(q.blank_status)) return;
    if (!db.prepare("SELECT 1 FROM quote_items WHERE quote_id = ? AND COALESCE(kind, 'apparel') = 'apparel' AND customer_supplied = 0 LIMIT 1").get(q.id)) return;
    const d = addDays(q.production_date, -orderLead());
    db.prepare('UPDATE quotes SET order_date = ? WHERE id = ?').run(d, q.id);
    logEvent(q.id, 'System', 'Order-by date set', `${d} (${orderLead()} days before production)`, null);
  };

  // ---------- receiving ----------
  function receiving(q) {
    const items = db.prepare("SELECT * FROM quote_items WHERE quote_id = ? AND COALESCE(kind, 'apparel') = 'apparel' ORDER BY position, id").all(q.id);
    return items.map(i => {
      const sizes = parse(i.sizes, {}), got = parse(i.received, {});
      const rows = Object.entries(sizes).filter(([, n]) => Number(n) > 0).map(([size, n]) => ({ size, ordered: Number(n), received: Math.max(0, Math.floor(Number(got[size]) || 0)) }));
      const label = [i.style, i.color].filter(Boolean).join(' · ') || i.description || 'Garment';
      return { id: i.id, label, description: i.description, customer: !!i.customer_supplied, rows,
        short: rows.filter(r => r.received < r.ordered).map(r => `${r.size} ${r.received} of ${r.ordered}`),
        total: rows.reduce((a, r) => a + r.ordered, 0), totalIn: rows.reduce((a, r) => a + Math.min(r.ordered, r.received), 0) };
    });
  }
  ctx.receivingFor = receiving;

  // ---------- design names that don't match the garment color ----------
  const COLOR_WORDS = ['black', 'white', 'navy', 'red', 'royal', 'blue', 'green', 'kelly', 'forest', 'grey', 'gray', 'charcoal', 'heather', 'tan', 'brown',
    'maroon', 'cardinal', 'orange', 'yellow', 'gold', 'purple', 'pink', 'cream', 'natural', 'sand', 'khaki', 'olive', 'teal', 'mint', 'silver', 'burgundy', 'oatmeal'];
  function mismatches(q) {
    const colors = db.prepare('SELECT color FROM quote_items WHERE quote_id = ?').all(q.id).map(i => String(i.color || '').toLowerCase()).filter(Boolean);
    if (!colors.length) return [];
    const all = colors.join(' | '), out = [];
    for (const d of db.prepare('SELECT name FROM designs WHERE quote_id = ?').all(q.id)) {
      const words = String(d.name || '').toLowerCase().match(/[a-z]+/g) || [];
      const bad = words.filter(w => COLOR_WORDS.includes(w) && !all.includes(w) && !((w === 'gray' && all.includes('grey')) || (w === 'grey' && all.includes('gray'))));
      if (bad.length) out.push({ design: d.name, word: bad[0], colors: [...new Set(colors)].join(', ') });
    }
    return out;
  }

  // Everything the job page and work order show about production.
  ctx.productionFor = q => {
    const notes = db.prepare(`SELECT n.*, u.name AS user_name, d.name AS dept_name FROM job_notes n LEFT JOIN users u ON u.id = n.user_id
      LEFT JOIN departments d ON d.id = n.department_id WHERE n.quote_id = ? ORDER BY n.id DESC`).all(q.id);
    const rec = receiving(q);
    return { depts: deptRows(q.id), holds: q.stage === 'job' ? holdsFor(q) : [], receiving: rec, shortages: rec.flatMap(r => r.short.map(s => `${r.label} ${s}`)),
      notes, mismatches: mismatches(q), DEPT_STATUSES, orderLead: orderLead(), promoDept: promoDeptId() };
  };

  const back = (req, res, q) => res.redirect(req.body.back && /^\/(?![\/\\])/.test(String(req.body.back)) ? String(req.body.back) : `/quotes/${q.id}#production`);

  // ---------- one department's status, date and person ----------
  app.post('/jobs/:id(\\d+)/dept/:did(\\d+)', requireLogin, (req, res) => {
    const q = get(req.params.id);
    if (!q || q.stage !== 'job') return res.redirect('/jobs');
    const row = db.prepare('SELECT qd.*, d.name FROM quote_departments qd JOIN departments d ON d.id = qd.department_id WHERE qd.quote_id = ? AND qd.department_id = ?').get(q.id, Number(req.params.did));
    if (!row) return back(req, res, q);
    const b = req.body, changes = [];
    const status = DEPT_STATUSES[b.status] ? b.status : row.status;
    const issue = status === 'issue' ? String(b.issue || '').trim().slice(0, 300) : null;
    if (status === 'issue' && !issue) { flash(req, 'err', 'Say what the production issue is.'); return back(req, res, q); }
    let date = row.production_date, who = row.assigned_to;
    if (req.can('edit_jobs')) {
      if ('production_date' in b) date = isYmd(b.production_date) ? b.production_date : null;
      if ('assigned_to' in b) who = Number(b.assigned_to) || null;
    }
    const blocked = date !== row.production_date ? ctx.holdCheck(req, q, date, row.production_date) : null;
    if (blocked) { flash(req, 'err', blocked); return back(req, res, q); }
    db.prepare(`UPDATE quote_departments SET status = ?, issue = ?, production_date = ?, assigned_to = ?, updated_at = datetime('now'),
      done_at = CASE WHEN ? = 'done' THEN COALESCE(done_at, datetime('now')) ELSE NULL END WHERE quote_id = ? AND department_id = ?`)
      .run(status, issue, date, who, status, q.id, row.department_id);
    if (status !== row.status) changes.push(`${row.name}: ${DEPT_STATUSES[status]}${issue ? ` (${issue})` : ''}`);
    else if (issue && issue !== row.issue) changes.push(`${row.name} issue: ${issue}`);
    if (date !== row.production_date) changes.push(`${row.name} production ${date || 'unscheduled'}`);
    if (who !== row.assigned_to) {
      const u = who ? db.prepare('SELECT name FROM users WHERE id = ?').get(who) : null;
      changes.push(`${row.name}: ${u ? `assigned to ${u.name}` : 'unassigned'}`);
      if (who && who !== req.user.id) notify([who], `You were assigned the ${row.name} part of Job #${q.number}${date ? `, production ${date}` : ''}`, `/quotes/${q.id}`, req.user.id);
    }
    if (status === 'issue' && row.status !== 'issue') notify(managerIds().filter(id => id !== req.user.id), `Production issue on Job #${q.number} (${row.name}): ${issue}`, `/quotes/${q.id}#production`, req.user.id);
    if (changes.length) logEvent(q.id, req.user.name, 'Updated production', changes.join('; '), clientIp(req));
    syncJob(q.id, req.user.id);
    ctx.autoOrderDate(q.id);
    if (!req.session.flash) flash(req, 'ok', changes.length ? changes.join('. ') + '.' : 'Saved.');
    back(req, res, q);
  });

  // ---------- count blanks in ----------
  app.post('/jobs/:id(\\d+)/receive', requireLogin, (req, res) => {
    const q = get(req.params.id);
    if (!q || q.stage !== 'job') return res.redirect('/jobs');
    for (const it of receiving(q)) {
      const got = {};
      for (const r of it.rows) {
        const v = req.body[`r_${it.id}_${r.size}`];
        got[r.size] = Math.max(0, Math.min(100000, Math.floor(Number(v) || 0)));
      }
      db.prepare('UPDATE quote_items SET received = ? WHERE id = ? AND quote_id = ?').run(JSON.stringify(got), it.id, q.id);
    }
    const rec = receiving(q);
    const total = rec.reduce((a, r) => a + r.total, 0), totalIn = rec.reduce((a, r) => a + r.totalIn, 0);
    const shortages = rec.flatMap(r => r.short.map(s => `${r.label} ${s}`));
    const before = q.blank_status;
    const blank = total && totalIn >= total ? 'received' : totalIn > 0 ? 'partial_received' : (['partial_received', 'received'].includes(before) ? 'ordered' : before || 'new');
    db.prepare("UPDATE quotes SET blank_status = ?, updated_at = datetime('now') WHERE id = ?").run(blank, q.id);
    logEvent(q.id, req.user.name, blank === 'received' ? 'All blanks received' : 'Counted blanks in', blank === 'received' ? `${totalIn} pieces` : `${totalIn} of ${total}. Short: ${shortages.join(', ')}`, clientIp(req));
    if (blank === 'received' && before !== 'received') {
      const who = [...new Set([q.assigned_to, ...deptRows(q.id).map(r => r.assigned_to)].filter(id => id && id !== req.user.id))];
      if (who.length) notify(who, `Blanks are all in for Job #${q.number}`, `/quotes/${q.id}#production`, req.user.id);
    }
    syncJob(q.id, req.user.id);
    flash(req, blank === 'received' ? 'ok' : 'err', blank === 'received' ? `All ${totalIn} pieces received.` : `${totalIn} of ${total} received. Short: ${shortages.join(', ')}.`);
    back(req, res, q);
  });

  // ---------- shop floor notes and photos ----------
  const PHOTO_EXT = ['.jpg', '.jpeg', '.png', '.webp', '.heic', '.heif', '.gif'];
  const photoUpload = multer({
    storage: multer.diskStorage({ destination: UPLOAD_DIR, filename: (req, f, cb) => cb(null, `jobnote-${crypto.randomBytes(10).toString('hex')}${path.extname(f.originalname || '').toLowerCase()}`) }),
    limits: { fileSize: 15 * 1024 * 1024, files: 1 },
    fileFilter: (req, f, cb) => cb(null, PHOTO_EXT.includes(path.extname(f.originalname || '').toLowerCase()) && /^image\//.test(f.mimetype || 'image/'))
  }).single('photo');
  app.post('/jobs/:id(\\d+)/notes', requireLogin, (req, res) => {
    photoUpload(req, res, err => {
      const q = get(req.params.id);
      if (!q || q.stage === 'quote') { if (req.file) fs.rm(req.file.path, { force: true }, () => {}); return res.redirect('/jobs'); }
      if (err) { flash(req, 'err', err.code === 'LIMIT_FILE_SIZE' ? 'That photo is over 15 MB.' : 'That photo didn\'t upload.'); return back(req, res, q); }
      const text = String(req.body.text || '').trim().slice(0, 2000);
      if (!text && !req.file) { flash(req, 'err', 'Type a note or add a photo.'); return back(req, res, q); }
      const dept = Number(req.body.department_id) || null;
      db.prepare('INSERT INTO job_notes (quote_id, user_id, department_id, text, photo_file) VALUES (?, ?, ?, ?, ?)')
        .run(q.id, req.user.id, dept && db.prepare('SELECT 1 FROM quote_departments WHERE quote_id = ? AND department_id = ?').get(q.id, dept) ? dept : null, text || null, req.file ? req.file.filename : null);
      logEvent(q.id, req.user.name, req.file ? 'Added a photo' : 'Added a note', text.slice(0, 200) || null, clientIp(req));
      const who = [...new Set([q.assigned_to, ...deptRows(q.id).map(r => r.assigned_to)].filter(id => id && id !== req.user.id))];
      if (who.length) notify(who, `${req.user.name} added a ${req.file ? 'photo' : 'note'} on Job #${q.number}${text ? `: ${text.slice(0, 80)}` : ''}`, `/quotes/${q.id}#production`, req.user.id);
      flash(req, 'ok', req.file ? 'Photo added.' : 'Note added.');
      back(req, res, q);
    });
  });
  app.get('/files/jobnotes/:id(\\d+)', requireLogin, (req, res) => {
    const n = db.prepare('SELECT photo_file FROM job_notes WHERE id = ?').get(Number(req.params.id));
    if (!n || !n.photo_file) return res.sendStatus(404);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.sendFile(path.join(UPLOAD_DIR, path.basename(n.photo_file)));
  });

  // ---------- special instructions ----------
  app.post('/jobs/:id(\\d+)/special', requireLogin, (req, res) => {
    const q = get(req.params.id);
    if (!q) return res.redirect('/jobs');
    const text = String(req.body.special || '').trim().slice(0, 500) || null;
    db.prepare("UPDATE quotes SET special = ?, updated_at = datetime('now') WHERE id = ?").run(text, q.id);
    logEvent(q.id, req.user.name, text ? 'Set special instructions' : 'Cleared special instructions', text, clientIp(req));
    flash(req, 'ok', 'Special instructions saved.');
    back(req, res, q);
  });
};
