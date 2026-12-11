// Keeps sign-ins in the database, so people stay signed in when the app restarts or updates.
module.exports = function (session, db) {
  db.exec(`CREATE TABLE IF NOT EXISTS sessions (
    sid TEXT PRIMARY KEY,
    sess TEXT NOT NULL,
    expires INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires);`);

  const DAY = 24 * 60 * 60 * 1000;
  class SqliteStore extends session.Store {
    constructor() {
      super();
      this.cleanup = setInterval(() => {
        try { db.prepare('DELETE FROM sessions WHERE expires < ?').run(Date.now()); } catch {}
      }, 60 * 60 * 1000);
      this.cleanup.unref();
    }
    expiry(sess) {
      const e = sess && sess.cookie && sess.cookie.expires;
      return e ? new Date(e).getTime() : Date.now() + DAY;
    }
    get(sid, cb) {
      try {
        const row = db.prepare('SELECT sess, expires FROM sessions WHERE sid = ?').get(sid);
        if (!row) return cb(null, null);
        if (row.expires < Date.now()) { db.prepare('DELETE FROM sessions WHERE sid = ?').run(sid); return cb(null, null); }
        cb(null, JSON.parse(row.sess));
      } catch (e) { cb(e); }
    }
    set(sid, sess, cb) {
      try {
        db.prepare('INSERT INTO sessions (sid, sess, expires) VALUES (?, ?, ?) ON CONFLICT(sid) DO UPDATE SET sess = excluded.sess, expires = excluded.expires')
          .run(sid, JSON.stringify(sess), this.expiry(sess));
        cb && cb(null);
      } catch (e) { cb && cb(e); }
    }
    touch(sid, sess, cb) {
      try { db.prepare('UPDATE sessions SET expires = ? WHERE sid = ?').run(this.expiry(sess), sid); cb && cb(null); } catch (e) { cb && cb(e); }
    }
    destroy(sid, cb) {
      try { db.prepare('DELETE FROM sessions WHERE sid = ?').run(sid); cb && cb(null); } catch (e) { cb && cb(e); }
    }
    // Sign a person out everywhere (used when their account is turned off or their password changes).
    destroyForUser(userId) {
      for (const r of db.prepare('SELECT sid, sess FROM sessions').all()) {
        try { if (JSON.parse(r.sess).userId === userId) db.prepare('DELETE FROM sessions WHERE sid = ?').run(r.sid); } catch {}
      }
    }
  }
  return new SqliteStore();
};
