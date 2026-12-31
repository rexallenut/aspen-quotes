// Price sheet fixes (16.11): the defaults are fixed, and saved (edited) sheets get the same fixes once,
// only where a cell still has the old value. Run with: npm test
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { FIXES, apply } = require('../lib/pricefixes');
const SHEETS = require('../price_sheets');

const cell = (cfg, mid, level, qty) => { const m = cfg.methods.find(x => x.id === mid); return m.prices[m.qtyBreaks.indexOf(qty)][m.levels.indexOf(level)]; };

test('the default sheets have every fix, and no cell breaks the pattern', () => {
  for (const [s, mid, level, qty, , to] of FIXES) assert.strictEqual(cell(SHEETS[s], mid, level, qty), to, `${s} ${mid} ${level} ${qty}`);
  assert.strictEqual(cell(SHEETS.retail, 'screen', '6', 50), 5.70);
  assert.strictEqual(cell(SHEETS.retail, 'dtf', '14x14', 25), 9.75);
  assert.strictEqual(cell(SHEETS.retail, 'screen', '3', 50), 4.20, 'left as it was');
  assert.strictEqual(cell(SHEETS.retail, 'screen', '5', 76), 4.60, 'left as it was');
  for (const [name, cfg] of Object.entries(SHEETS)) for (const m of cfg.methods) {
    for (let l = 0; l < m.levels.length; l++) for (let q = 1; q < m.qtyBreaks.length; q++)
      assert.ok(m.prices[q][l] <= m.prices[q - 1][l], `${name} ${m.id} ${m.levels[l]}: more pieces cost more at ${m.qtyBreaks[q]}`);
    for (let q = 0; q < m.qtyBreaks.length; q++) for (let l = 1; l < m.levels.length; l++)
      assert.ok(m.prices[q][l] >= m.prices[q][l - 1], `${name} ${m.id} at ${m.qtyBreaks[q]}: ${m.levels[l]} costs less than ${m.levels[l - 1]}`);
  }
});

test('a saved sheet gets the fixes once; a cell edited by hand is left alone', async () => {
  const PORT = 8100 + Math.floor(Math.random() * 80), tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'quote-pricefix-test-'));
  const env = { ...process.env, PORT: String(PORT), DATA_DIR: path.join(tmp, 'db'), UPLOAD_DIR: path.join(tmp, 'up'), BACKUPS: 'off', NODE_ENV: 'test' };
  const start = async () => {
    const p = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], { cwd: path.join(__dirname, '..'), env, stdio: 'ignore' });
    for (let i = 0; i < 50; i++) { try { if ((await fetch(`http://127.0.0.1:${PORT}/healthz`)).ok) return p; } catch {} await new Promise(r => setTimeout(r, 100)); }
    throw new Error('did not start');
  };
  const stop = p => new Promise(r => { p.on('exit', r); p.kill('SIGTERM'); });
  const sql = (q, ...a) => { const d = new DatabaseSync(path.join(tmp, 'db', 'app.db')); try { return d.prepare(q).all(...a); } finally { d.close(); } };
  try {
    await stop(await start());
    // A retail sheet saved before the fixes (old values), with DTF 14x14 25+ edited by hand to $10.00.
    const old = JSON.parse(JSON.stringify(SHEETS.retail));
    for (const [s, mid, level, qty, from] of FIXES) if (s === 'retail') { const m = old.methods.find(x => x.id === mid); m.prices[m.qtyBreaks.indexOf(qty)][m.levels.indexOf(level)] = from; }
    const dtf = old.methods.find(x => x.id === 'dtf'); dtf.prices[dtf.qtyBreaks.indexOf(25)][dtf.levels.indexOf('14x14')] = 10;
    sql("INSERT OR REPLACE INTO settings (key, value) VALUES ('pricing_retail', ?)", JSON.stringify(old));
    sql("DELETE FROM settings WHERE key = 'priceFixes20261231'");
    await stop(await start());
    const saved = JSON.parse(sql("SELECT value FROM settings WHERE key = 'pricing_retail'")[0].value);
    assert.strictEqual(cell(saved, 'screen', '6', 50), 5.70);
    assert.strictEqual(cell(saved, 'vinyl', '12x12', 25), 10.00);
    assert.strictEqual(cell(saved, 'patch', 'Up to 1.0"', 500), 1.55);
    assert.strictEqual(cell(saved, 'dtf', '14x14', 25), 10, 'edited by hand: kept');
    assert.strictEqual(cell(saved, 'dtf', '14x14', 50), 9.00);
    const ev = sql("SELECT detail FROM events WHERE action = 'Price sheet fixes'");
    assert.strictEqual(ev.length, 1);
    assert.match(ev[0].detail, /retail: Screen print, 6 at 50\+: \$6\.70 → \$5\.70/);
    assert.doesNotMatch(ev[0].detail, /14x14 at 25\+/);
    // Runs once: putting an old value back by hand isn't undone on the next start.
    const m = saved.methods.find(x => x.id === 'screen'); m.prices[m.qtyBreaks.indexOf(50)][m.levels.indexOf('6')] = 6.70;
    sql("UPDATE settings SET value = ? WHERE key = 'pricing_retail'", JSON.stringify(saved));
    await stop(await start());
    assert.strictEqual(cell(JSON.parse(sql("SELECT value FROM settings WHERE key = 'pricing_retail'")[0].value), 'screen', '6', 50), 6.70);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
