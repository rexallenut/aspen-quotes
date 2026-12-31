// Price sheet fixes (Dec 31, 2026): cells that broke the pattern of the 2026 price sheets, checked with Rex.
// Each fix changes a saved price only if it still has the old value, so prices edited by hand are left alone.
// [sheet, method, level (column option), quantity break, old price, new price]
const FIXES = [
  ['retail', 'screen', '6', 50, 6.70, 5.70],
  ['retail', 'dtf', '10x10', 25, 5.75, 7.75],
  ['retail', 'dtf', '14x14', 25, 9.55, 9.75],
  ['retail', 'dtf', '14x14', 50, 8.80, 9.00],
  ['retail', 'vinyl', '12x6', 25, 9.25, 8.00],
  ['retail', 'vinyl', '12x12', 25, 11.25, 10.00],
  ['retail', 'vinyl', '12x12', 250, 7.00, 8.00],
  ['retail', 'vinyl', '12x12', 500, 6.75, 7.75],
  ['retail', 'vinyl', '12x12', 1000, 6.25, 7.25],
  ['retail', 'patch', 'Up to 1.0"', 500, 2.55, 1.55],
  ['retail', 'patch', '3.51-4.0"', 50, 12.35, 10.35],
  ['wholesale', 'screen', '6', 6, 14.00, 13.90],
  ['wholesale', 'vinyl', '12x12', 1, 13.20, 11.50],
  ['byu', 'vinyl', '12x12', 1, 13.20, 11.50],
  ['byu', 'screen', '1', 76, 1.30, 1.28],
  ['byu', 'screen', '1', 100, 1.15, 1.11]
];

// Apply to one price sheet object (in place). Returns the fixes made.
function apply(sheetName, cfg) {
  const done = [];
  for (const [s, mid, level, qty, from, to] of FIXES) {
    if (s !== sheetName) continue;
    const m = (cfg.methods || []).find(x => x.id === mid);
    if (!m) continue;
    const l = m.levels.indexOf(level), q = m.qtyBreaks.indexOf(qty);
    if (l < 0 || q < 0 || !m.prices[q]) continue;
    if (Math.abs(Number(m.prices[q][l]) - from) < 0.001) { m.prices[q][l] = to; done.push(`${m.name}, ${level} at ${qty}+: $${from.toFixed(2)} → $${to.toFixed(2)}`); }
  }
  return done;
}
module.exports = { FIXES, apply };
