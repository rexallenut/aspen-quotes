// Backups: a complete copy of the database and every uploaded file (mockups, artwork, receipts, logo),
// saved as one .zip. One is made automatically each night (the last 7 are kept), and owners can
// download a fresh one any time to keep a copy somewhere else (a computer, Google Drive, etc.).
const yazl = require('yazl');

module.exports = function (app, ctx) {
  const { db, requireLogin, flash, logEvent, UPLOAD_DIR, path, fs, DATA_DIR } = ctx;
  const BACKUP_DIR = process.env.BACKUP_DIR || path.join(DATA_DIR, 'backups');
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const KEEP = 7;
  const NAME_RE = /^backup-\d{4}-\d{2}-\d{2}-\d{4}\.zip$/;
  const stamp = (d = new Date()) => {
    const z = new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString();
    return `${z.slice(0, 10)}-${z.slice(11, 13)}${z.slice(14, 16)}`;
  };

  // A consistent copy of the live database (safe while the app is running).
  function snapshotDb() {
    const tmp = path.join(BACKUP_DIR, `.snapshot-${process.pid}-${Date.now()}.db`);
    db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
    return tmp;
  }
  function listUploads() {
    if (!fs.existsSync(UPLOAD_DIR)) return [];
    return fs.readdirSync(UPLOAD_DIR, { withFileTypes: true }).filter(e => e.isFile()).map(e => e.name);
  }
  // Builds the zip; resolves when it's fully written to `outStream`.
  function writeZip(outStream) {
    return new Promise((resolve, reject) => {
      const snap = snapshotDb();
      const zip = new yazl.ZipFile();
      zip.addFile(snap, 'data/app.db');
      for (const f of listUploads()) zip.addFile(path.join(UPLOAD_DIR, f), `uploads/${f}`);
      zip.addBuffer(Buffer.from(RESTORE_TEXT), 'HOW-TO-RESTORE.txt');
      zip.end();
      const done = err => { fs.rm(snap, { force: true }, () => {}); err ? reject(err) : resolve(); };
      zip.outputStream.on('error', done);
      outStream.on('error', done);
      outStream.on('finish', () => done());
      zip.outputStream.pipe(outStream);
    });
  }
  const RESTORE_TEXT = `How to restore this backup
==========================
1. Stop the app.
2. Replace the app's data/app.db with data/app.db from this zip.
3. Replace the contents of the app's uploads folder with the uploads folder from this zip.
4. Start the app again.
When the app is online, ask for help restoring. It's the same idea, done on the hosting service's disk.
`;

  async function makeBackup(reason) {
    const name = `backup-${stamp()}.zip`;
    const tmp = path.join(BACKUP_DIR, '.' + name + '.part');
    await writeZip(fs.createWriteStream(tmp));
    fs.renameSync(tmp, path.join(BACKUP_DIR, name));
    const old = list().slice(KEEP);
    for (const b of old) fs.rmSync(path.join(BACKUP_DIR, b.name), { force: true });
    console.log(`Backup saved: ${name} (${reason})`);
    return name;
  }
  function list() {
    return fs.readdirSync(BACKUP_DIR).filter(n => NAME_RE.test(n))
      .map(n => { const st = fs.statSync(path.join(BACKUP_DIR, n)); return { name: n, size: st.size, time: st.mtime }; })
      .sort((a, b) => b.time - a.time);
  }
  ctx.makeBackup = makeBackup;

  // ---------- nightly ----------
  let running = false;
  async function maybeNightly() {
    if (running) return;
    const last = list()[0];
    const hour = new Date().getHours();
    const due = !last || (Date.now() - last.time.getTime() > 20 * 3600 * 1000 && (hour >= 1 && hour <= 5)) || (Date.now() - last.time.getTime() > 30 * 3600 * 1000);
    if (!due) return;
    running = true;
    try { await makeBackup('nightly'); } catch (e) { console.error('Nightly backup failed:', e.message); } finally { running = false; }
  }
  if (process.env.BACKUPS !== 'off') {
    setTimeout(maybeNightly, 60 * 1000).unref();
    setInterval(maybeNightly, 30 * 60 * 1000).unref();
  }

  // ---------- owner pages ----------
  app.get('/backups', ctx.requirePerm('__owner'), (req, res) => {
    const used = list().reduce((s, b) => s + b.size, 0);
    res.render('backups', { title: 'Backups', backups: list(), used, keep: KEEP });
  });
  app.post('/backups/now', ctx.requirePerm('__owner'), async (req, res) => {
    try { const n = await makeBackup(`made by ${req.user.name}`); flash(req, 'ok', `Backup ${n} saved.`); }
    catch (e) { console.error(e); flash(req, 'err', 'The backup failed: ' + e.message); }
    res.redirect('/backups');
  });
  app.get('/backups/file/:name', ctx.requirePerm('__owner'), (req, res) => {
    const name = String(req.params.name);
    if (!NAME_RE.test(name) || !fs.existsSync(path.join(BACKUP_DIR, name))) return res.sendStatus(404);
    res.download(path.join(BACKUP_DIR, name), name);
  });
  // Stream a brand-new backup straight to the browser.
  app.get('/backups/download-now', ctx.requirePerm('__owner'), async (req, res) => {
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="aspen-backup-${stamp()}.zip"`);
    try { await writeZip(res); } catch (e) { console.error('Download backup failed:', e.message); if (!res.headersSent) res.status(500).end(); else res.destroy(); }
  });
};
