'use strict';

const session = require('express-session');

/**
 * Persistent SQLite-backed express-session Store using node:sqlite.
 * Survives server restarts and process recycles (resolves MemoryStore data loss).
 */
class SQLiteSessionStore extends session.Store {
  constructor(dbModule, options = {}) {
    super(options);
    this.db = dbModule;
    this.ttlMs = Number(options.ttl) || 1800000;
    const cleanupIntervalMs = Number(options.cleanupIntervalMs) || 300000;

    this._cleanupTimer = setInterval(() => {
      try {
        this.pruneExpired();
      } catch (_) {}
    }, cleanupIntervalMs);

    if (typeof this._cleanupTimer.unref === 'function') {
      this._cleanupTimer.unref();
    }
  }

  _computeExpiration(sess) {
    if (sess && sess.cookie && sess.cookie.expires) {
      const ts = new Date(sess.cookie.expires).getTime();
      if (Number.isFinite(ts)) return ts;
    }
    const maxAge = sess && sess.cookie && Number(sess.cookie.maxAge);
    return Date.now() + (Number.isFinite(maxAge) && maxAge > 0 ? maxAge : this.ttlMs);
  }

  pruneExpired() {
    this.db.run('DELETE FROM sessions WHERE expired <= ?', Date.now());
  }

  get(sid, callback) {
    try {
      const row = this.db.get('SELECT sess, expired FROM sessions WHERE sid = ?', sid);
      if (!row) return callback(null, null);
      if (Number(row.expired) <= Date.now()) {
        this.destroy(sid, () => callback(null, null));
        return;
      }
      const parsed = JSON.parse(row.sess);
      callback(null, parsed);
    } catch (err) {
      callback(err);
    }
  }

  set(sid, sess, callback) {
    try {
      const expired = this._computeExpiration(sess);
      const serialized = JSON.stringify(sess);
      this.db.run(
        `INSERT INTO sessions (sid, sess, expired)
         VALUES (?, ?, ?)
         ON CONFLICT(sid) DO UPDATE SET sess = excluded.sess, expired = excluded.expired`,
        sid,
        serialized,
        expired
      );
      if (callback) callback(null);
    } catch (err) {
      if (callback) callback(err);
    }
  }

  destroy(sid, callback) {
    try {
      this.db.run('DELETE FROM sessions WHERE sid = ?', sid);
      if (callback) callback(null);
    } catch (err) {
      if (callback) callback(err);
    }
  }

  touch(sid, sess, callback) {
    try {
      const expired = this._computeExpiration(sess);
      this.db.run('UPDATE sessions SET expired = ? WHERE sid = ?', expired, sid);
      if (callback) callback(null);
    } catch (err) {
      if (callback) callback(err);
    }
  }

  length(callback) {
    try {
      const row = this.db.get('SELECT COUNT(*) as cnt FROM sessions WHERE expired > ?', Date.now());
      callback(null, row ? row.cnt : 0);
    } catch (err) {
      callback(err);
    }
  }

  clear(callback) {
    try {
      this.db.run('DELETE FROM sessions');
      if (callback) callback(null);
    } catch (err) {
      if (callback) callback(err);
    }
  }

  close() {
    if (this._cleanupTimer) {
      clearInterval(this._cleanupTimer);
      this._cleanupTimer = null;
    }
  }
}

module.exports = SQLiteSessionStore;
