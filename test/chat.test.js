// Integration tests: a real server on a random port, real HTTP calls and real WebSocket clients.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { createChatServer } from '../src/server.js';

let chat, base, wsUrl;

before(async () => {
  chat = createChatServer({ dbFile: ':memory:', secret: 'test-secret' });
  const port = await chat.listen(0);
  base = `http://localhost:${port}`;
  wsUrl = `ws://localhost:${port}/ws`;
});
after(() => chat.close());

async function api(path, { method = 'GET', body, token } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json() };
}

const register = async (username) =>
  (await api('/api/register', { method: 'POST', body: { username, password: 'secret1', displayName: username.toUpperCase() } })).data;

async function befriend(a, b) {
  await api('/api/friends/requests', { method: 'POST', token: a.token, body: { username: b.user.username } });
  await api(`/api/friends/requests/${a.user.id}/accept`, { method: 'POST', token: b.token });
}

// a WebSocket client that records events and can wait for one
async function connect(token) {
  const ws = new WebSocket(wsUrl);
  const events = [];
  const waiters = [];
  ws.on('message', (raw) => {
    const e = JSON.parse(raw);
    events.push(e);
    for (const w of [...waiters]) if (w.match(e)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(e); }
  });
  const next = (type, pred = () => true, ms = 2000) => {
    const found = events.find((e) => e.type === type && pred(e) && !e.seen);
    if (found) { found.seen = true; return Promise.resolve(found); }
    return new Promise((resolve, reject) => {
      const w = { match: (e) => e.type === type && pred(e) && (e.seen = true), resolve };
      waiters.push(w);
      setTimeout(() => reject(new Error(`timeout waiting for ${type}`)), ms);
    });
  };
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'auth', token }));
  const ready = await next('ready');
  return { ws, events, next, ready, send: (p) => ws.send(JSON.stringify(p)) };
}

const closed = (ws) => new Promise((r) => ws.on('close', (code) => r(code)));

test('register, login and validation', async () => {
  const r = await register('ana');
  assert.ok(r.token);
  assert.equal(r.user.displayName, 'ANA');
  assert.equal(r.user.password_hash, undefined);
  assert.equal((await api('/api/register', { method: 'POST', body: { username: 'ANA', password: 'secret1' } })).status, 409);
  assert.equal((await api('/api/register', { method: 'POST', body: { username: 'x', password: 'secret1' } })).status, 400);
  assert.equal((await api('/api/register', { method: 'POST', body: { username: 'okname', password: '123' } })).status, 400);
  assert.equal((await api('/api/login', { method: 'POST', body: { username: 'ana', password: 'wrong!' } })).status, 401);
  const login = await api('/api/login', { method: 'POST', body: { username: 'ana', password: 'secret1' } });
  assert.equal(login.status, 200);
  assert.equal((await api('/api/me', { token: login.data.token })).data.user.username, 'ana');
  assert.equal((await api('/api/me', { token: 'forged' })).status, 401);
});

test('friend requests: send, list, accept, decline, remove', async () => {
  const a = await register('fa_user'), b = await register('fb_user'), c = await register('fc_user');
  assert.equal((await api('/api/friends/requests', { method: 'POST', token: a.token, body: { username: 'fa_user' } })).status, 400);
  assert.equal((await api('/api/friends/requests', { method: 'POST', token: a.token, body: { username: 'nobody' } })).status, 404);
  assert.equal((await api('/api/friends/requests', { method: 'POST', token: a.token, body: { username: 'fb_user' } })).data.status, 'sent');
  assert.equal((await api('/api/friends/requests', { method: 'POST', token: a.token, body: { username: 'fb_user' } })).status, 409);

  const reqs = (await api('/api/friends/requests', { token: b.token })).data;
  assert.deepEqual(reqs.incoming.map((u) => u.username), ['fa_user']);
  assert.deepEqual((await api('/api/friends/requests', { token: a.token })).data.outgoing.map((u) => u.username), ['fb_user']);

  await api(`/api/friends/requests/${a.user.id}/accept`, { method: 'POST', token: b.token });
  assert.deepEqual((await api('/api/friends', { token: a.token })).data.friends.map((f) => f.username), ['fb_user']);

  // mutual requests become a friendship right away
  await api('/api/friends/requests', { method: 'POST', token: c.token, body: { username: 'fb_user' } });
  assert.equal((await api('/api/friends/requests', { method: 'POST', token: b.token, body: { username: 'fc_user' } })).data.status, 'accepted');

  // decline
  await api('/api/friends/requests', { method: 'POST', token: c.token, body: { username: 'fa_user' } });
  assert.equal((await api(`/api/friends/requests/${c.user.id}`, { method: 'DELETE', token: a.token })).status, 200);
  assert.equal((await api('/api/friends/requests', { token: a.token })).data.incoming.length, 0);

  // remove
  assert.equal((await api(`/api/friends/${b.user.id}`, { method: 'DELETE', token: a.token })).status, 200);
  assert.equal((await api('/api/friends', { token: a.token })).data.friends.length, 0);
});

test('real-time delivery, history in the database and read receipts', async () => {
  const a = await register('ma_user'), b = await register('mb_user'), stranger = await register('mx_user');
  await befriend(a, b);
  const ca = await connect(a.token), cb = await connect(b.token);

  ca.send({ type: 'message', to: b.user.id, body: '  hello there  ', clientId: 'c1' });
  const echo = await ca.next('message');
  assert.equal(echo.clientId, 'c1');
  const got = await cb.next('message');
  assert.equal(got.message.body, 'hello there');
  assert.equal(got.message.from, a.user.id);
  assert.equal(got.clientId, undefined);

  cb.send({ type: 'message', to: a.user.id, body: 'hi!' });
  await ca.next('message', (e) => e.message.body === 'hi!');

  // history is stored and paginated
  const hist = (await api(`/api/messages/${b.user.id}`, { token: a.token })).data;
  assert.deepEqual(hist.messages.map((m) => m.body), ['hello there', 'hi!']);
  const older = (await api(`/api/messages/${b.user.id}?before=${hist.messages[1].id}&limit=1`, { token: a.token })).data;
  assert.deepEqual(older.messages.map((m) => m.body), ['hello there']);
  assert.equal((await api(`/api/messages/${b.user.id}`, { token: stranger.token })).status, 403);

  // unread count, then read receipt
  assert.equal((await api('/api/friends', { token: b.token })).data.friends[0].unread, 1);
  cb.send({ type: 'read', with: a.user.id });
  const receipt = await ca.next('read');
  assert.equal(receipt.by, b.user.id);
  assert.ok(receipt.upTo >= hist.messages[0].id);
  assert.equal((await api('/api/friends', { token: b.token })).data.friends[0].unread, 0);

  // only friends can be messaged; empty and oversized messages are rejected
  const cx = await connect(stranger.token);
  cx.send({ type: 'message', to: a.user.id, body: 'spam', clientId: 'x' });
  assert.match((await cx.next('error')).error, /friends/);
  ca.send({ type: 'message', to: b.user.id, body: '   ' });
  assert.match((await ca.next('error')).error, /empty/);
  ca.send({ type: 'message', to: b.user.id, body: 'x'.repeat(2001) });
  assert.match((await ca.next('error')).error, /limited/);

  for (const c of [ca, cb, cx]) c.ws.close();
});

test('online/offline presence with several tabs', async () => {
  const a = await register('pa_user'), b = await register('pb_user');
  await befriend(a, b);
  const ca = await connect(a.token);
  assert.deepEqual(ca.ready.onlineFriendIds, []);

  const cb1 = await connect(b.token);
  assert.deepEqual(cb1.ready.onlineFriendIds, [a.user.id]);
  assert.equal((await ca.next('presence')).online, true);

  const cb2 = await connect(b.token); // second tab: no new presence event
  cb1.ws.close();
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(ca.events.filter((e) => e.type === 'presence').length, 1, 'still online in the other tab');
  assert.equal((await api('/api/friends', { token: a.token })).data.friends[0].online, true);

  cb2.ws.close();
  const off = await ca.next('presence', (e) => !e.online);
  assert.equal(off.userId, b.user.id);
  assert.ok(off.lastSeen > 0);
  const friend = (await api('/api/friends', { token: a.token })).data.friends[0];
  assert.equal(friend.online, false);
  assert.equal(friend.lastSeen, off.lastSeen);
  ca.ws.close();
});

test('typing indicators', async () => {
  const a = await register('ta_user'), b = await register('tb_user'), c = await register('tc_user');
  await befriend(a, b);
  const ca = await connect(a.token), cb = await connect(b.token), cc = await connect(c.token);

  ca.send({ type: 'typing', to: b.user.id, isTyping: true });
  const t = await cb.next('typing');
  assert.deepEqual([t.from, t.isTyping], [a.user.id, true]);
  ca.send({ type: 'typing', to: b.user.id, isTyping: false });
  assert.equal((await cb.next('typing')).isTyping, false);

  // sending a message clears the indicator
  ca.send({ type: 'typing', to: b.user.id, isTyping: true });
  await cb.next('typing', (e) => e.isTyping);
  ca.send({ type: 'message', to: b.user.id, body: 'done typing' });
  assert.equal((await cb.next('typing', (e) => !e.isTyping)).from, a.user.id);

  // not delivered to non-friends
  cc.send({ type: 'typing', to: a.user.id, isTyping: true });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(ca.events.some((e) => e.type === 'typing'), false);
  for (const x of [ca, cb, cc]) x.ws.close();
});

test('WebSocket rejects bad tokens', async () => {
  const ws = new WebSocket(wsUrl);
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'auth', token: 'nope' }));
  assert.equal(await closed(ws), 4001);
});

test('friends get live notifications about requests', async () => {
  const a = await register('na_user'), b = await register('nb_user');
  const cb = await connect(b.token);
  await api('/api/friends/requests', { method: 'POST', token: a.token, body: { username: 'nb_user' } });
  await cb.next('friends_changed');
  const ca = await connect(a.token);
  await api(`/api/friends/requests/${a.user.id}/accept`, { method: 'POST', token: b.token });
  await ca.next('friends_changed');
  assert.equal((await ca.next('presence')).userId, b.user.id); // new friend is online
  ca.ws.close(); cb.ws.close();
});
