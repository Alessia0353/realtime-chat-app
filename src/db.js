// Data access: users, friendships and messages, stored in SQLite (node:sqlite, no native build needed).
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS users (
    id            INTEGER PRIMARY KEY,
    username      TEXT    NOT NULL UNIQUE COLLATE NOCASE,
    display_name  TEXT    NOT NULL,
    password_hash TEXT    NOT NULL,
    created_at    INTEGER NOT NULL,
    last_seen     INTEGER
  );

  -- one row per pair: requester_id sent the request to addressee_id
  CREATE TABLE IF NOT EXISTS friendships (
    requester_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    addressee_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    status       TEXT    NOT NULL CHECK (status IN ('pending', 'accepted')),
    created_at   INTEGER NOT NULL,
    PRIMARY KEY (requester_id, addressee_id)
  );

  CREATE TABLE IF NOT EXISTS messages (
    id           INTEGER PRIMARY KEY,
    sender_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    recipient_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    body         TEXT    NOT NULL,
    created_at   INTEGER NOT NULL,
    read_at      INTEGER
  );

  CREATE INDEX IF NOT EXISTS idx_messages_pair   ON messages (sender_id, recipient_id, id);
  CREATE INDEX IF NOT EXISTS idx_messages_unread ON messages (recipient_id, read_at);
`;

export class Store {
  constructor(file) {
    this.db = new DatabaseSync(file);
    if (file !== ':memory:') this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec(SCHEMA);
  }

  close() {
    this.db.close();
  }

  // ------------------------------------------------------------------ users

  createUser(username, displayName, passwordHash) {
    const r = this.db
      .prepare('INSERT INTO users (username, display_name, password_hash, created_at) VALUES (?, ?, ?, ?)')
      .run(username, displayName, passwordHash, Date.now());
    return this.userById(Number(r.lastInsertRowid));
  }

  userByName(username) {
    return this.db.prepare('SELECT * FROM users WHERE username = ?').get(username);
  }

  userById(id) {
    return this.db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  }

  setLastSeen(userId, time = Date.now()) {
    this.db.prepare('UPDATE users SET last_seen = ? WHERE id = ?').run(time, userId);
  }

  // ------------------------------------------------------------------ friendships

  friendship(a, b) {
    return this.db
      .prepare(`SELECT * FROM friendships
                WHERE (requester_id = ? AND addressee_id = ?) OR (requester_id = ? AND addressee_id = ?)`)
      .get(a, b, b, a);
  }

  areFriends(a, b) {
    return this.friendship(a, b)?.status === 'accepted';
  }

  // returns 'sent', or 'accepted' when the other user had already asked us
  requestFriend(fromId, toId) {
    const existing = this.friendship(fromId, toId);
    if (existing?.status === 'accepted') throw new Error('You are already friends.');
    if (existing && existing.requester_id === fromId) throw new Error('Friend request already sent.');
    if (existing) {
      this.acceptRequest(fromId, toId);
      return 'accepted';
    }
    this.db
      .prepare("INSERT INTO friendships (requester_id, addressee_id, status, created_at) VALUES (?, ?, 'pending', ?)")
      .run(fromId, toId, Date.now());
    return 'sent';
  }

  // the addressee accepts the request sent by requesterId
  acceptRequest(addresseeId, requesterId) {
    const r = this.db
      .prepare(`UPDATE friendships SET status = 'accepted'
                WHERE requester_id = ? AND addressee_id = ? AND status = 'pending'`)
      .run(requesterId, addresseeId);
    return r.changes > 0;
  }

  // declines an incoming request or cancels an outgoing one
  deleteRequest(userId, otherId) {
    const r = this.db
      .prepare(`DELETE FROM friendships WHERE status = 'pending' AND
                ((requester_id = ? AND addressee_id = ?) OR (requester_id = ? AND addressee_id = ?))`)
      .run(userId, otherId, otherId, userId);
    return r.changes > 0;
  }

  removeFriend(a, b) {
    const r = this.db
      .prepare(`DELETE FROM friendships WHERE status = 'accepted' AND
                ((requester_id = ? AND addressee_id = ?) OR (requester_id = ? AND addressee_id = ?))`)
      .run(a, b, b, a);
    return r.changes > 0;
  }

  friendIds(userId) {
    return this.db
      .prepare(`SELECT CASE WHEN requester_id = ? THEN addressee_id ELSE requester_id END AS id
                FROM friendships WHERE status = 'accepted' AND (requester_id = ? OR addressee_id = ?)`)
      .all(userId, userId, userId)
      .map((r) => r.id);
  }

  // friends with the last message of each conversation and the number of unread messages
  friendsOverview(userId) {
    return this.db
      .prepare(`
        SELECT u.id, u.username, u.display_name, u.last_seen,
               (SELECT COUNT(*) FROM messages m
                 WHERE m.sender_id = u.id AND m.recipient_id = :me AND m.read_at IS NULL) AS unread,
               lm.body AS last_body, lm.created_at AS last_at, lm.sender_id AS last_sender
        FROM friendships f
        JOIN users u ON u.id = CASE WHEN f.requester_id = :me THEN f.addressee_id ELSE f.requester_id END
        LEFT JOIN messages lm ON lm.id = (
          SELECT id FROM messages
          WHERE (sender_id = :me AND recipient_id = u.id) OR (sender_id = u.id AND recipient_id = :me)
          ORDER BY id DESC LIMIT 1)
        WHERE f.status = 'accepted' AND (f.requester_id = :me OR f.addressee_id = :me)
        ORDER BY COALESCE(lm.created_at, 0) DESC, u.display_name`)
      .all({ me: userId });
  }

  pendingRequests(userId) {
    const incoming = this.db
      .prepare(`SELECT u.id, u.username, u.display_name, f.created_at FROM friendships f
                JOIN users u ON u.id = f.requester_id
                WHERE f.addressee_id = ? AND f.status = 'pending' ORDER BY f.created_at DESC`)
      .all(userId);
    const outgoing = this.db
      .prepare(`SELECT u.id, u.username, u.display_name, f.created_at FROM friendships f
                JOIN users u ON u.id = f.addressee_id
                WHERE f.requester_id = ? AND f.status = 'pending' ORDER BY f.created_at DESC`)
      .all(userId);
    return { incoming, outgoing };
  }

  // ------------------------------------------------------------------ messages

  saveMessage(senderId, recipientId, body) {
    const r = this.db
      .prepare('INSERT INTO messages (sender_id, recipient_id, body, created_at) VALUES (?, ?, ?, ?)')
      .run(senderId, recipientId, body, Date.now());
    return this.db.prepare('SELECT * FROM messages WHERE id = ?').get(Number(r.lastInsertRowid));
  }

  // newest first is how SQL pages it; returned oldest first for display
  history(a, b, { before = null, limit = 50 } = {}) {
    const rows = this.db
      .prepare(`SELECT * FROM messages
                WHERE ((sender_id = ? AND recipient_id = ?) OR (sender_id = ? AND recipient_id = ?))
                  AND (? IS NULL OR id < ?)
                ORDER BY id DESC LIMIT ?`)
      .all(a, b, b, a, before, before, limit);
    return rows.reverse();
  }

  // marks everything otherId sent to readerId as read; returns the id of the newest message marked
  markRead(readerId, otherId) {
    const now = Date.now();
    const last = this.db
      .prepare(`SELECT MAX(id) AS id FROM messages WHERE sender_id = ? AND recipient_id = ? AND read_at IS NULL`)
      .get(otherId, readerId).id;
    if (last == null) return null;
    this.db
      .prepare('UPDATE messages SET read_at = ? WHERE sender_id = ? AND recipient_id = ? AND read_at IS NULL')
      .run(now, otherId, readerId);
    return { upTo: last, readAt: now };
  }
}
