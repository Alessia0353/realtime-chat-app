// HTTP server: REST API + static frontend + WebSocket hub.
import express from 'express';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Store } from './db.js';
import { checkPassword, hashPassword, publicUser, requireAuth, signToken, validateRegistration } from './auth.js';
import { RealtimeHub, messageView } from './realtime.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

// the signing secret comes from JWT_SECRET, or is generated once and kept in data/.jwt-secret
function loadSecret(dataDir) {
  if (process.env.JWT_SECRET) return process.env.JWT_SECRET;
  const file = join(dataDir, '.jwt-secret');
  if (!existsSync(file)) writeFileSync(file, randomBytes(32).toString('hex'));
  return readFileSync(file, 'utf8').trim();
}

export function createChatServer({ dbFile, secret } = {}) {
  const dataDir = join(ROOT, 'data');
  if (!dbFile || !secret) mkdirSync(dataDir, { recursive: true });
  const store = new Store(dbFile ?? process.env.DB_FILE ?? join(dataDir, 'chat.db'));
  secret ??= loadSecret(dataDir);

  const app = express();
  const server = createServer(app);
  const hub = new RealtimeHub(server, store, secret);
  const auth = requireAuth(store, secret);

  app.disable('x-powered-by');
  app.use(express.json({ limit: '32kb' }));
  app.use((req, res, next) => {
    res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' });
    next();
  });
  app.use(express.static(join(ROOT, 'public')));

  const friendView = (row) => ({
    ...publicUser(row),
    online: hub.isOnline(row.id),
    lastSeen: row.last_seen,
    unread: row.unread ?? 0,
    lastMessage: row.last_at ? { body: row.last_body, createdAt: row.last_at, fromMe: row.last_sender !== row.id } : null,
  });

  // ------------------------------------------------------------------ accounts

  app.post('/api/register', async (req, res) => {
    const { username, password } = req.body ?? {};
    const error = validateRegistration(req.body ?? {});
    if (error) return res.status(400).json({ error });
    if (store.userByName(username)) return res.status(409).json({ error: 'This username is taken.' });
    const displayName = (req.body.displayName || '').trim() || username;
    const user = store.createUser(username, displayName, await hashPassword(password));
    res.status(201).json({ token: signToken(user, secret), user: publicUser(user) });
  });

  app.post('/api/login', async (req, res) => {
    const { username, password } = req.body ?? {};
    const user = typeof username === 'string' && store.userByName(username);
    if (!user || typeof password !== 'string' || !(await checkPassword(password, user.password_hash))) {
      return res.status(401).json({ error: 'Wrong username or password.' });
    }
    res.json({ token: signToken(user, secret), user: publicUser(user) });
  });

  app.get('/api/me', auth, (req, res) => res.json({ user: publicUser(req.user) }));

  // ------------------------------------------------------------------ friends

  app.get('/api/friends', auth, (req, res) => {
    res.json({ friends: store.friendsOverview(req.user.id).map(friendView) });
  });

  app.get('/api/friends/requests', auth, (req, res) => {
    const { incoming, outgoing } = store.pendingRequests(req.user.id);
    const view = (r) => ({ ...publicUser(r), createdAt: r.created_at });
    res.json({ incoming: incoming.map(view), outgoing: outgoing.map(view) });
  });

  app.post('/api/friends/requests', auth, (req, res) => {
    const other = typeof req.body?.username === 'string' && store.userByName(req.body.username.trim());
    if (!other) return res.status(404).json({ error: 'No user with this username.' });
    if (other.id === req.user.id) return res.status(400).json({ error: 'You cannot add yourself.' });
    try {
      const status = store.requestFriend(req.user.id, other.id);
      hub.friendsChanged(req.user.id, other.id);
      if (status === 'accepted') announcePresence(req.user.id, other.id);
      res.status(201).json({ status, user: publicUser(other) });
    } catch (e) {
      res.status(409).json({ error: e.message });
    }
  });

  app.post('/api/friends/requests/:id/accept', auth, (req, res) => {
    const otherId = Number(req.params.id);
    if (!store.acceptRequest(req.user.id, otherId)) return res.status(404).json({ error: 'Request not found.' });
    hub.friendsChanged(req.user.id, otherId);
    announcePresence(req.user.id, otherId);
    res.json({ ok: true });
  });

  app.delete('/api/friends/requests/:id', auth, (req, res) => {
    const otherId = Number(req.params.id);
    if (!store.deleteRequest(req.user.id, otherId)) return res.status(404).json({ error: 'Request not found.' });
    hub.friendsChanged(req.user.id, otherId);
    res.json({ ok: true });
  });

  app.delete('/api/friends/:id', auth, (req, res) => {
    const otherId = Number(req.params.id);
    if (!store.removeFriend(req.user.id, otherId)) return res.status(404).json({ error: 'Not your friend.' });
    hub.friendsChanged(req.user.id, otherId);
    res.json({ ok: true });
  });

  // new friends learn right away whether the other one is online
  function announcePresence(a, b) {
    if (hub.isOnline(a)) hub.sendTo(b, { type: 'presence', userId: a, online: true, lastSeen: null });
    if (hub.isOnline(b)) hub.sendTo(a, { type: 'presence', userId: b, online: true, lastSeen: null });
  }

  // ------------------------------------------------------------------ message history

  app.get('/api/messages/:friendId', auth, (req, res) => {
    const friendId = Number(req.params.friendId);
    if (!store.areFriends(req.user.id, friendId)) return res.status(403).json({ error: 'Not your friend.' });
    const before = req.query.before ? Number(req.query.before) : null;
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
    const messages = store.history(req.user.id, friendId, { before, limit }).map(messageView);
    res.json({ messages, hasMore: messages.length === limit });
  });

  app.use('/api', (req, res) => res.status(404).json({ error: 'Not found.' }));

  return {
    app, server, store, hub,
    listen(port = 3000) {
      return new Promise((resolve) => server.listen(port, () => resolve(server.address().port)));
    },
    close() {
      hub.close();
      return new Promise((resolve) => server.close(() => { store.close(); resolve(); }));
    },
  };
}

// started directly: node src/server.js
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const chat = createChatServer();
  const port = await chat.listen(Number(process.env.PORT) || 3000);
  console.log(`Chat server running on http://localhost:${port}`);
}
