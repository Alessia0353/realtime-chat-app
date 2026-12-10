// WebSocket hub: live message delivery, online/offline presence and typing indicators.
//
// Client -> server                                Server -> client
//   { type: 'auth', token }                         { type: 'ready', onlineFriendIds }
//   { type: 'message', to, body, clientId }         { type: 'message', message, clientId? }
//   { type: 'typing', to, isTyping }                { type: 'typing', from, isTyping }
//   { type: 'read', with }                          { type: 'read', by, with, upTo, readAt }
//                                                   { type: 'presence', userId, online, lastSeen }
//                                                   { type: 'friends_changed' }   (requests, accepts, removals)
//                                                   { type: 'error', error, clientId? }
import { WebSocketServer } from 'ws';
import { verifyToken } from './auth.js';

export const MAX_MESSAGE_LENGTH = 2000;

export function messageView(m) {
  return { id: m.id, from: m.sender_id, to: m.recipient_id, body: m.body, createdAt: m.created_at, readAt: m.read_at };
}

export class RealtimeHub {
  constructor(server, store, secret) {
    this.store = store;
    this.secret = secret;
    this.sockets = new Map(); // userId -> Set<WebSocket> (a user can have several tabs open)
    this.wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024 });
    this.wss.on('connection', (ws) => this.#onConnection(ws));

    // drop connections that stopped answering pings (closed laptop lid, lost Wi-Fi...)
    this.heartbeat = setInterval(() => {
      for (const ws of this.wss.clients) {
        if (ws.isAlive === false) { ws.terminate(); continue; }
        ws.isAlive = false;
        ws.ping();
      }
    }, 30000);
  }

  close() {
    clearInterval(this.heartbeat);
    // record "last seen" now, while the database is still open; the close events below then do nothing
    const now = Date.now();
    for (const userId of this.sockets.keys()) this.store.setLastSeen(userId, now);
    this.sockets.clear();
    for (const ws of this.wss.clients) ws.terminate();
    this.wss.close();
  }

  isOnline(userId) {
    return this.sockets.has(userId);
  }

  // sends a payload to every open connection of a user
  sendTo(userId, payload) {
    const data = JSON.stringify(payload);
    for (const ws of this.sockets.get(userId) ?? []) {
      if (ws.readyState === ws.OPEN) ws.send(data);
    }
  }

  // tells both users that their friend lists changed, and refreshes presence between them
  friendsChanged(a, b) {
    this.sendTo(a, { type: 'friends_changed' });
    this.sendTo(b, { type: 'friends_changed' });
  }

  #onConnection(ws) {
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    // the first message must authenticate the connection (keeps the token out of the URL)
    const authTimer = setTimeout(() => ws.close(4001, 'Authentication timeout'), 5000);

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        return ws.send(JSON.stringify({ type: 'error', error: 'Invalid JSON.' }));
      }
      if (!ws.userId) {
        clearTimeout(authTimer);
        const userId = msg.type === 'auth' ? verifyToken(msg.token, this.secret) : null;
        if (!userId || !this.store.userById(userId)) return ws.close(4001, 'Authentication failed');
        return this.#register(ws, userId);
      }
      this.#handle(ws, msg);
    });

    ws.on('close', () => {
      clearTimeout(authTimer);
      if (ws.userId) this.#unregister(ws);
    });
  }

  #register(ws, userId) {
    ws.userId = userId;
    const first = !this.sockets.has(userId);
    if (first) this.sockets.set(userId, new Set());
    this.sockets.get(userId).add(ws);

    const friends = this.store.friendIds(userId);
    ws.send(JSON.stringify({ type: 'ready', onlineFriendIds: friends.filter((id) => this.isOnline(id)) }));
    if (first) {
      for (const f of friends) this.sendTo(f, { type: 'presence', userId, online: true, lastSeen: null });
    }
  }

  #unregister(ws) {
    const set = this.sockets.get(ws.userId);
    if (!set) return;
    set.delete(ws);
    if (set.size > 0) return; // still online in another tab
    this.sockets.delete(ws.userId);
    const lastSeen = Date.now();
    this.store.setLastSeen(ws.userId, lastSeen);
    for (const f of this.store.friendIds(ws.userId)) {
      this.sendTo(f, { type: 'presence', userId: ws.userId, online: false, lastSeen });
      this.sendTo(f, { type: 'typing', from: ws.userId, isTyping: false });
    }
  }

  #handle(ws, msg) {
    const me = ws.userId;
    const to = Number(msg.to ?? msg.with);
    const fail = (error) => ws.send(JSON.stringify({ type: 'error', error, clientId: msg.clientId }));

    switch (msg.type) {
      case 'message': {
        const body = typeof msg.body === 'string' ? msg.body.trim() : '';
        if (!body) return fail('Message is empty.');
        if (body.length > MAX_MESSAGE_LENGTH) return fail(`Messages are limited to ${MAX_MESSAGE_LENGTH} characters.`);
        if (!this.store.areFriends(me, to)) return fail('You can only message your friends.');
        const message = messageView(this.store.saveMessage(me, to, body));
        // the sender's tabs get the stored message (with clientId so the pending bubble is replaced)
        this.sendTo(me, { type: 'message', message, clientId: msg.clientId });
        this.sendTo(to, { type: 'message', message });
        this.sendTo(to, { type: 'typing', from: me, isTyping: false });
        return;
      }
      case 'typing': {
        if (!this.store.areFriends(me, to)) return;
        this.sendTo(to, { type: 'typing', from: me, isTyping: Boolean(msg.isTyping) });
        return;
      }
      case 'read': {
        if (!this.store.areFriends(me, to)) return;
        const r = this.store.markRead(me, to);
        if (r) {
          const event = { type: 'read', by: me, with: to, upTo: r.upTo, readAt: r.readAt };
          this.sendTo(to, event);
          this.sendTo(me, event); // keeps my other tabs in sync
        }
        return;
      }
      default:
        fail('Unknown message type.');
    }
  }
}
