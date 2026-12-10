// Relay Chat client: REST for accounts, friends and history; one WebSocket for everything live.
const $ = (id) => document.getElementById(id);

const state = {
  token: localStorage.getItem('token'),
  me: null,
  friends: new Map(),        // id -> { id, username, displayName, online, lastSeen, unread, lastMessage, typing }
  requests: { incoming: [], outgoing: [] },
  conversations: new Map(),  // friendId -> { messages: [], loaded, hasMore }
  activeId: null,
  ws: null,
  retry: 0,
};

// ------------------------------------------------------------------ helpers

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) el.setAttribute(k, v);
  }
  for (const c of children.flat()) if (c != null && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}

function avatar(user, extraClass = '') {
  let hash = 0;
  for (const ch of user.username) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  const el = h('div', { class: `avatar ${extraClass}` }, initials(user.displayName));
  el.style.background = `hsl(${hash % 360} 55% 55%)`;
  return el;
}

const initials = (name) => name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('') || '?';
const clock = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const sameDay = (a, b) => new Date(a).toDateString() === new Date(b).toDateString();

function dayLabel(t) {
  const d = new Date(t), today = new Date();
  const yesterday = new Date(); yesterday.setDate(today.getDate() - 1);
  if (sameDay(d, today)) return 'Today';
  if (sameDay(d, yesterday)) return 'Yesterday';
  return d.toLocaleDateString([], { day: 'numeric', month: 'long', year: d.getFullYear() === today.getFullYear() ? undefined : 'numeric' });
}

function shortTime(t) {
  if (sameDay(t, Date.now())) return clock(t);
  const days = (Date.now() - t) / 86400000;
  return days < 7 ? new Date(t).toLocaleDateString([], { weekday: 'short' }) : new Date(t).toLocaleDateString([], { day: 'numeric', month: 'short' });
}

function lastSeenText(t) {
  if (!t) return 'offline';
  const min = Math.round((Date.now() - t) / 60000);
  if (min < 1) return 'last seen just now';
  if (min < 60) return `last seen ${min} min ago`;
  if (sameDay(t, Date.now())) return `last seen today at ${clock(t)}`;
  return `last seen ${dayLabel(t).toLowerCase()} at ${clock(t)}`;
}

let toastTimer;
function toast(text) {
  $('toast').textContent = text;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 3500);
}

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(state.token ? { Authorization: `Bearer ${state.token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && state.token) logout();
  if (!res.ok) throw new Error(data.error || 'Something went wrong.');
  return data;
}

// ------------------------------------------------------------------ login / sign up

let authMode = 'login';
document.querySelectorAll('.tab').forEach((tab) => tab.addEventListener('click', () => {
  authMode = tab.dataset.mode;
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t === tab));
  document.querySelector('.register-only').hidden = authMode !== 'register';
  $('auth-submit').textContent = authMode === 'login' ? 'Log in' : 'Create account';
  $('auth-error').textContent = '';
}));

$('auth-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = Object.fromEntries(new FormData(e.target));
  try {
    const { token, user } = await api(`/api/${authMode}`, { method: 'POST', body: form });
    state.token = token;
    localStorage.setItem('token', token);
    e.target.reset();
    start(user);
  } catch (err) {
    $('auth-error').textContent = err.message;
  }
});

$('logout').addEventListener('click', logout);

function logout() {
  state.token = null;
  localStorage.removeItem('token');
  state.ws?.close();
  state.ws = null;
  state.friends.clear();
  state.conversations.clear();
  state.activeId = null;
  $('app').hidden = true;
  $('auth').hidden = false;
}

async function start(user) {
  state.me = user;
  $('auth').hidden = true;
  $('app').hidden = false;
  $('me-name').textContent = user.displayName;
  $('me-username').textContent = `@${user.username}`;
  $('me-avatar').replaceWith(Object.assign(avatar(user), { id: 'me-avatar' }));
  await Promise.all([loadFriends(), loadRequests()]);
  connect();
}

// ------------------------------------------------------------------ friends and requests

async function loadFriends() {
  const { friends } = await api('/api/friends');
  const old = state.friends;
  state.friends = new Map(friends.map((f) => [f.id, { ...f, typing: old.get(f.id)?.typing ?? false }]));
  if (state.activeId && !state.friends.has(state.activeId)) closeConversation();
  renderFriends();
  renderHeader();
}

async function loadRequests() {
  state.requests = await api('/api/friends/requests');
  renderRequests();
}

$('add-friend').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = e.target.username;
  const msg = $('add-friend-msg');
  msg.classList.remove('error');
  try {
    const { status, user } = await api('/api/friends/requests', { method: 'POST', body: { username: input.value.trim() } });
    msg.textContent = status === 'accepted' ? `You and ${user.displayName} are now friends.` : `Request sent to ${user.displayName}.`;
    input.value = '';
    await Promise.all([loadFriends(), loadRequests()]);
  } catch (err) {
    msg.textContent = err.message;
    msg.classList.add('error');
  }
});

function renderRequests() {
  const { incoming, outgoing } = state.requests;
  $('requests').hidden = incoming.length + outgoing.length === 0;
  $('incoming').replaceChildren(...incoming.map((u) => h('li', {},
    avatar(u),
    h('div', { class: 'who' }, h('div', { class: 'friend-name' }, u.displayName), h('div', { class: 'muted small' }, 'friend request')),
    h('button', { class: 'btn primary tiny', onclick: () => respond(u.id, true) }, 'Accept'),
    h('button', { class: 'btn plain tiny', onclick: () => respond(u.id, false) }, 'Decline'))));
  $('outgoing').replaceChildren(...outgoing.map((u) => h('li', {},
    avatar(u),
    h('div', { class: 'who' }, h('div', { class: 'friend-name' }, u.displayName), h('div', { class: 'muted small' }, 'request sent')),
    h('button', { class: 'btn plain tiny', onclick: () => respond(u.id, false) }, 'Cancel'))));
}

async function respond(userId, accept) {
  try {
    if (accept) await api(`/api/friends/requests/${userId}/accept`, { method: 'POST' });
    else await api(`/api/friends/requests/${userId}`, { method: 'DELETE' });
    await Promise.all([loadFriends(), loadRequests()]);
  } catch (err) {
    toast(err.message);
  }
}

$('remove-friend').addEventListener('click', async () => {
  const f = state.friends.get(state.activeId);
  if (!f || !confirm(`Remove ${f.displayName} from your friends? You will not be able to message each other.`)) return;
  try {
    await api(`/api/friends/${f.id}`, { method: 'DELETE' });
    await loadFriends();
  } catch (err) {
    toast(err.message);
  }
});

function sortedFriends() {
  return [...state.friends.values()].sort((a, b) =>
    (b.lastMessage?.createdAt ?? 0) - (a.lastMessage?.createdAt ?? 0) || a.displayName.localeCompare(b.displayName));
}

function renderFriends() {
  const list = sortedFriends();
  $('no-friends').hidden = list.length > 0;
  $('friend-list').replaceChildren(...list.map((f) => {
    const preview = f.typing ? 'typing...' : f.lastMessage ? `${f.lastMessage.fromMe ? 'You: ' : ''}${f.lastMessage.body}` : `@${f.username}`;
    return h('li', { class: f.id === state.activeId ? 'active' : '', onclick: () => openConversation(f.id) },
      avatar(f, f.online ? 'online' : ''),
      h('div', { class: 'friend-main' },
        h('div', { class: 'friend-top' },
          h('span', { class: 'friend-name' }, f.displayName),
          f.lastMessage && h('span', { class: 'friend-time' }, shortTime(f.lastMessage.createdAt))),
        h('div', { class: 'friend-bottom' },
          h('span', { class: `friend-preview ${f.typing ? 'typing-now' : ''}` }, preview),
          f.unread > 0 && f.id !== state.activeId && h('span', { class: 'badge' }, f.unread))));
  }));
}

// ------------------------------------------------------------------ conversation

async function openConversation(id) {
  state.activeId = id;
  $('app').classList.add('in-chat');
  $('chat-empty').hidden = true;
  $('chat-view').hidden = false;
  renderHeader();
  renderFriends();
  let conv = state.conversations.get(id);
  if (!conv) {
    conv = { messages: [], loaded: false, hasMore: false };
    state.conversations.set(id, conv);
  }
  renderMessages(true);
  if (!conv.loaded) {
    const { messages, hasMore } = await api(`/api/messages/${id}`);
    Object.assign(conv, { messages, hasMore, loaded: true });
    renderMessages(true);
  }
  markRead();
  $('composer-input').focus();
}

function closeConversation() {
  state.activeId = null;
  $('app').classList.remove('in-chat');
  $('chat-view').hidden = true;
  $('chat-empty').hidden = false;
  renderFriends();
}

$('back').addEventListener('click', closeConversation);

$('load-older').addEventListener('click', async () => {
  const conv = state.conversations.get(state.activeId);
  const box = $('messages');
  const before = conv.messages.find((m) => m.id)?.id;
  const { messages, hasMore } = await api(`/api/messages/${state.activeId}?before=${before}`);
  const oldHeight = box.scrollHeight;
  conv.messages = [...messages, ...conv.messages];
  conv.hasMore = hasMore;
  renderMessages(false);
  box.scrollTop = box.scrollHeight - oldHeight; // keep the view where it was
});

function renderHeader() {
  const f = state.friends.get(state.activeId);
  if (!f) return;
  $('chat-avatar').replaceWith(Object.assign(avatar(f, f.online ? 'online' : ''), { id: 'chat-avatar' }));
  $('chat-name').textContent = f.displayName;
  const status = $('chat-status');
  status.className = 'chat-status';
  if (f.typing) { status.textContent = 'typing...'; status.classList.add('typing-now'); }
  else if (f.online) { status.textContent = 'online'; status.classList.add('online'); }
  else status.textContent = lastSeenText(f.lastSeen);
  $('typing').hidden = !f.typing;
  $('typing-text').textContent = f.typing ? `${f.displayName} is typing` : '';
}

function renderMessages(scrollToEnd) {
  const conv = state.conversations.get(state.activeId);
  const box = $('messages');
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  $('load-older').hidden = !conv?.hasMore;
  const nodes = [];
  const msgs = conv?.messages ?? [];
  // "Seen" goes under my newest message that the friend has read
  const lastReadMine = [...msgs].reverse().find((m) => m.from === state.me.id && m.readAt);
  msgs.forEach((m, i) => {
    const prev = msgs[i - 1];
    if (!prev || !sameDay(prev.createdAt, m.createdAt)) nodes.push(h('div', { class: 'day' }, dayLabel(m.createdAt)));
    const mine = m.from === state.me.id;
    const groupStart = !prev || prev.from !== m.from || m.createdAt - prev.createdAt > 5 * 60000;
    const next = msgs[i + 1];
    const groupEnd = !next || next.from !== m.from || next.createdAt - m.createdAt > 5 * 60000;
    nodes.push(h('div', { class: `msg ${mine ? 'mine' : 'theirs'} ${groupStart ? 'group-start' : ''} ${m.pending ? 'pending' : ''} ${m.failed ? 'failed' : ''}` },
      h('div', { class: 'bubble' }, m.body),
      groupEnd && h('div', { class: 'meta' }, m.failed ? 'Not sent' : m.pending ? 'Sending...' : clock(m.createdAt)),
      m === lastReadMine && h('div', { class: 'seen' }, 'Seen')));
  });
  $('message-list').replaceChildren(...nodes);
  if (scrollToEnd || nearBottom) box.scrollTop = box.scrollHeight;
}

function markRead() {
  const f = state.friends.get(state.activeId);
  if (!f || document.hidden || state.ws?.readyState !== WebSocket.OPEN) return;
  const hasUnread = f.unread > 0 || state.conversations.get(f.id)?.messages.some((m) => m.from === f.id && !m.readAt);
  if (hasUnread) send({ type: 'read', with: f.id });
}

document.addEventListener('visibilitychange', markRead);

// ------------------------------------------------------------------ composer and typing indicator

const input = $('composer-input');
let typingSentAt = 0;
let typingStopTimer;

function stopTyping() {
  clearTimeout(typingStopTimer);
  if (typingSentAt && state.activeId) send({ type: 'typing', to: state.activeId, isTyping: false });
  typingSentAt = 0;
}

input.addEventListener('input', () => {
  input.style.height = 'auto';
  input.style.height = `${input.scrollHeight}px`;
  input.style.overflowY = input.scrollHeight > 140 ? 'auto' : 'hidden';
  if (!state.activeId) return;
  if (!input.value.trim()) return stopTyping();
  if (Date.now() - typingSentAt > 2500) {  // throttle: at most one "typing" event every 2.5 s
    send({ type: 'typing', to: state.activeId, isTyping: true });
    typingSentAt = Date.now();
  }
  clearTimeout(typingStopTimer);
  typingStopTimer = setTimeout(stopTyping, 3000);
});

input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    $('composer').requestSubmit();
  }
});

$('composer').addEventListener('submit', (e) => {
  e.preventDefault();
  const body = input.value.trim();
  if (!body || !state.activeId) return;
  if (state.ws?.readyState !== WebSocket.OPEN) return toast('You are offline. The message was not sent.');
  const clientId = crypto.randomUUID();
  const conv = state.conversations.get(state.activeId);
  conv.messages.push({ clientId, from: state.me.id, to: state.activeId, body, createdAt: Date.now(), pending: true });
  renderMessages(true);
  send({ type: 'message', to: state.activeId, body, clientId });
  stopTyping();
  input.value = '';
  input.style.height = 'auto';
});

// ------------------------------------------------------------------ WebSocket

function send(payload) {
  if (state.ws?.readyState === WebSocket.OPEN) state.ws.send(JSON.stringify(payload));
}

function connect() {
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  state.ws = ws;
  ws.addEventListener('open', () => ws.send(JSON.stringify({ type: 'auth', token: state.token })));
  ws.addEventListener('message', (e) => handle(JSON.parse(e.data)));
  ws.addEventListener('close', (e) => {
    if (state.ws !== ws || !state.token) return;  // logged out or replaced
    if (e.code === 4001) return logout();
    $('banner').hidden = false;
    const delay = Math.min(1000 * 2 ** state.retry++, 15000);  // exponential backoff
    setTimeout(connect, delay);
  });
}

const typingTimers = new Map();

function handle(evt) {
  switch (evt.type) {
    case 'ready': {
      state.retry = 0;
      $('banner').hidden = true;
      const online = new Set(evt.onlineFriendIds);
      for (const f of state.friends.values()) f.online = online.has(f.id);
      // after a reconnect, catch up on anything missed while offline
      for (const [id, conv] of state.conversations) if (id !== state.activeId) conv.loaded = false;
      loadFriends().then(async () => {
        if (state.activeId) {
          const { messages, hasMore } = await api(`/api/messages/${state.activeId}`);
          Object.assign(state.conversations.get(state.activeId), { messages, hasMore, loaded: true });
          renderMessages(true);
          markRead();
        }
      });
      break;
    }
    case 'presence': {
      const f = state.friends.get(evt.userId);
      if (!f) break;
      f.online = evt.online;
      if (evt.lastSeen) f.lastSeen = evt.lastSeen;
      if (!evt.online) f.typing = false;
      renderFriends();
      if (f.id === state.activeId) renderHeader();
      break;
    }
    case 'message': {
      const m = evt.message;
      const friendId = m.from === state.me.id ? m.to : m.from;
      const f = state.friends.get(friendId);
      const conv = state.conversations.get(friendId);
      if (conv?.loaded) {
        const pending = evt.clientId && conv.messages.findIndex((x) => x.clientId === evt.clientId);
        if (pending >= 0 && pending !== false) conv.messages[pending] = m;
        else if (!conv.messages.some((x) => x.id === m.id)) conv.messages.push(m);
      }
      if (f) {
        f.lastMessage = { body: m.body, createdAt: m.createdAt, fromMe: m.from === state.me.id };
        if (m.from === friendId) {
          f.typing = false;
          if (friendId !== state.activeId || document.hidden) f.unread += 1;
        }
      }
      renderFriends();
      if (friendId === state.activeId) {
        renderMessages(m.from === state.me.id);
        renderHeader();
        markRead();
      }
      break;
    }
    case 'typing': {
      const f = state.friends.get(evt.from);
      if (!f) break;
      f.typing = evt.isTyping;
      clearTimeout(typingTimers.get(f.id));
      // safety net: clear the indicator if the "stopped typing" event never arrives
      if (evt.isTyping) typingTimers.set(f.id, setTimeout(() => handle({ type: 'typing', from: f.id, isTyping: false }), 6000));
      renderFriends();
      if (f.id === state.activeId) renderHeader();
      break;
    }
    case 'read': {
      if (evt.by === state.me.id) {
        // I read this conversation in another tab
        const f = state.friends.get(evt.with);
        if (f) f.unread = 0;
        for (const m of state.conversations.get(evt.with)?.messages ?? []) if (m.from === evt.with && m.id <= evt.upTo) m.readAt ??= evt.readAt;
        renderFriends();
      } else {
        // my friend read my messages
        for (const m of state.conversations.get(evt.by)?.messages ?? []) if (m.from === state.me.id && m.id <= evt.upTo) m.readAt ??= evt.readAt;
        if (evt.by === state.activeId) renderMessages(false);
      }
      break;
    }
    case 'friends_changed':
      loadFriends();
      loadRequests();
      break;
    case 'error': {
      if (evt.clientId) {
        const conv = state.conversations.get(state.activeId);
        const m = conv?.messages.find((x) => x.clientId === evt.clientId);
        if (m) { m.pending = false; m.failed = true; renderMessages(false); }
      }
      toast(evt.error);
      break;
    }
  }
}

// keep "last seen 5 min ago" fresh
setInterval(() => { if (state.activeId) renderHeader(); }, 30000);

// ------------------------------------------------------------------ boot

(async () => {
  if (state.token) {
    try {
      const { user } = await api('/api/me');
      return start(user);
    } catch { /* expired token: show the login screen */ }
  }
  $('auth').hidden = false;
})();
