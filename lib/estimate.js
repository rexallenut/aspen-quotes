// Production time estimates.
// Embroidery: one machine per job. Each design = a changeover, then the machine sews as many pieces
//   as it has heads in the time one piece takes (8 min per 7,000 stitches by default).
// Screen print: setup time per screen, then a few seconds per piece, for each print location.
// Heat press (DTF, vinyl, screen-print transfers): 1.5 min per piece pressed, per print location (16.8).
// Promo items and laser: no production time (promo jobs get an order date instead).
// The owner can change every rate on Admin -> Production times.
const SCREEN_METHODS = new Set(['screen', 'silicone', 'specialty-ink']);
const HEAT_METHODS = new Set(['dtf', 'vinyl', 'sp-transfer']);
const DEFAULT_RATES = { embHeads: 8, embChangeoverMin: 20, embMinPer7000: 8, screenSetupMin: 10, screenSecPerPiece: 8, heatMinPerPress: 1.5 };

// "6,001-7,000" -> 7000 (we estimate with the top of the stitch range).
const topNumber = label => {
  const nums = String(label || '').replace(/,/g, '').match(/\d+/g);
  return nums ? Number(nums[nums.length - 1]) : 0;
};
const r1 = n => Math.round(n * 10) / 10;

function estimate(data, rates) {
  const R = { ...DEFAULT_RATES, ...(rates || {}) };
  const byMethod = {}, lines = [];
  for (const d of data.designs) {
    const pd = data.priced.designs[d.id];
    if (!pd || !pd.qty) continue;
    const qty = pd.qty, name = d.name || pd.method;
    let min = null, text = '';
    if (d.methodId === 'embroidery') {
      const stitches = topNumber(pd.level) || 7000;
      const sew = (stitches / 7000) * R.embMinPer7000;
      const runs = Math.ceil(qty / Math.max(1, R.embHeads));
      min = R.embChangeoverMin + runs * sew;
      text = `${name}: ${qty} pcs, up to ${stitches.toLocaleString()} stitches. ${R.embChangeoverMin} min changeover + ${runs} run${runs === 1 ? '' : 's'} × ${r1(sew)} min on the ${R.embHeads}-head`;
    } else if (SCREEN_METHODS.has(d.methodId)) {
      const screens = pd.screens || d.screens || (Number(d.levelIndex) || 0) + 1;
      const setup = screens * R.screenSetupMin, run = (qty * R.screenSecPerPiece) / 60;
      min = setup + run;
      text = `${name}: ${screens} screen${screens === 1 ? '' : 's'} × ${R.screenSetupMin} min setup + ${qty} pcs × ${R.screenSecPerPiece} sec`;
    }
    else if (HEAT_METHODS.has(d.methodId)) {
      min = qty * R.heatMinPerPress;
      text = `${name}: ${qty} pcs × ${R.heatMinPerPress} min on the heat press`;
    }
    if (min === null) { lines.push({ text: `${name}: no estimate for ${pd.method || d.methodId}`, min: null, method: d.methodId }); continue; }
    min = Math.round(min);
    byMethod[d.methodId] = (byMethod[d.methodId] || 0) + min;
    lines.push({ text: `${text} = ${fmtMin(min)}`, min, method: d.methodId });
  }
  const total = Object.values(byMethod).reduce((a, b) => a + b, 0);
  return { minutes: lines.some(l => l.min !== null) ? total : null, byMethod, lines };
}
function fmtMin(min) {
  if (min === null || min === undefined) return '';
  if (min < 60) return `${Math.round(min)} min`;
  return `${r1(min / 60)} h`;
}
const fmtHours = h => (h === null || h === undefined ? '' : `${r1(h)} h`);

module.exports = function (app, ctx) {
  const { db, getSetting, setSetting, requireLogin, requirePerm, flash, loadQuote, logEvent, clientIp } = ctx;
  const rates = () => ({ ...DEFAULT_RATES, ...(getSetting('productionRates', null) || {}) });
  ctx.productionRates = rates;

  function recomputeEstimate(id, data) {
    data = data || loadQuote(id);
    if (!data) return;
    const e = estimate(data, rates());
    db.prepare('UPDATE quotes SET est_minutes = ?, est_detail = ? WHERE id = ?').run(e.minutes, JSON.stringify(e), id);
  }
  function recomputeAll() {
    for (const { id } of db.prepare("SELECT id FROM quotes WHERE status != 'request'").all()) {
      try { recomputeEstimate(id); } catch (e) { console.error('Estimate failed for quote', id, e.message); }
    }
  }
  ctx.recomputeEstimate = recomputeEstimate;
  ctx.fmtMin = fmtMin;
  app.locals.fmtMin = fmtMin;

  // Hours for a job, on one calendar or all. Typed-in hours win; on a department calendar a typed-in
  // number is shared out in the same proportions as the calculation.
  ctx.jobHours = (job, deptId) => {
    let detail = null; try { detail = job.est_detail ? JSON.parse(job.est_detail) : null; } catch {}
    const calc = job.est_minutes;
    const manual = job.est_hours !== null && job.est_hours !== undefined ? job.est_hours * 60 : null;
    if (!deptId) return manual !== null ? { min: manual, manual: true } : (calc !== null && calc !== undefined ? { min: calc, manual: false } : null);
    const map = ctx.methodCalendarMap ? ctx.methodCalendarMap() : {};
    if (map['promo-product'] && Number(map['promo-product']) === Number(deptId)) return null;   // promo: ordered in, no production time
    if (!detail || !detail.byMethod) return manual !== null ? { min: manual, manual: true } : null;
    const part = Object.entries(detail.byMethod).filter(([m]) => Number(map[m]) === Number(deptId)).reduce((a, [, v]) => a + v, 0);
    const methodsHere = Object.keys(detail.byMethod).filter(m => Number(map[m]) === Number(deptId)).length;
    if (manual !== null) {
      if (!calc) return { min: manual, manual: true };
      return methodsHere ? { min: manual * (part / calc), manual: true } : null;
    }
    return methodsHere ? { min: part, manual: false } : null;
  };

  // First start after this update: work out estimates for existing quotes and jobs.
  if (!getSetting('estimatesSetUp', null)) {
    setImmediate(() => { recomputeAll(); setSetting('estimatesSetUp', true); });
  }

  // ---------- typed-in hours on a job ----------
  app.post('/jobs/:id(\\d+)/estimate', requireLogin, requirePerm('edit_jobs'), (req, res) => {
    const q = db.prepare('SELECT id, est_hours FROM quotes WHERE id = ?').get(Number(req.params.id));
    if (!q) return res.redirect('/jobs');
    let hours = null;
    if (!req.body.clear && String(req.body.hours || '').trim() !== '') {
      hours = Number(req.body.hours);
      if (!Number.isFinite(hours) || hours < 0 || hours > 1000) { flash(req, 'err', 'Enter hours as a number, like 2.5'); return res.redirect(`/quotes/${q.id}#workflow`); }
      hours = Math.round(hours * 100) / 100;
    }
    db.prepare('UPDATE quotes SET est_hours = ? WHERE id = ?').run(hours, q.id);
    logEvent(q.id, req.user.name, 'Time estimate', hours === null ? 'Back to the calculated estimate' : `Set to ${fmtHours(hours)}`, clientIp(req));
    flash(req, 'ok', hours === null ? 'Using the calculated estimate.' : `Estimate set to ${fmtHours(hours)}.`);
    res.redirect(`/quotes/${q.id}#workflow`);
  });

  // ---------- Admin -> Production times ----------
  const FIELDS = [
    ['embHeads', 'Heads on the embroidery machine you use per job', 1, 30, 1],
    ['embChangeoverMin', 'Embroidery changeover per design (minutes)', 0, 240, 1],
    ['embMinPer7000', 'Minutes to sew 7,000 stitches', 1, 60, 0.5],
    ['screenSetupMin', 'Screen print setup per screen (minutes)', 0, 120, 1],
    ['screenSecPerPiece', 'Screen print seconds per piece, per location', 1, 120, 1],
    ['heatMinPerPress', 'Heat press minutes per piece, per location (DTF, vinyl, transfers)', 0.1, 30, 0.1]
  ];
  app.get('/settings/production', requireLogin, requirePerm('manage_settings'), (req, res) =>
    res.render('settings_production', { title: 'Production times', rates: rates(), FIELDS, DEFAULT_RATES,
      promoLead: ctx.promoLead ? ctx.promoLead() : 7, promoPerson: ctx.promoPerson ? ctx.promoPerson() : null,
      promoNobody: Number((getSetting('production', {}) || {}).promoPerson) === -1,
      staff: db.prepare('SELECT id, name FROM users WHERE active = 1 ORDER BY name').all() }));
  app.post('/settings/production', requireLogin, requirePerm('manage_settings'), (req, res) => {
    const out = {};
    for (const [k, , min, max] of FIELDS) {
      const v = Number(req.body[k]);
      out[k] = Number.isFinite(v) && v >= min && v <= max ? v : DEFAULT_RATES[k];
    }
    if (req.body.reset) Object.assign(out, DEFAULT_RATES);
    setSetting('productionRates', out);
    recomputeAll();
    flash(req, 'ok', 'Saved. Every job\'s estimate was recalculated (typed-in hours were kept).');
    res.redirect('/settings/production');
  });
};
module.exports.estimate = estimate;
module.exports.DEFAULT_RATES = DEFAULT_RATES;
