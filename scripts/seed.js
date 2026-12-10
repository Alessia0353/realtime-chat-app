// Creates demo accounts (password: demo123) that are friends with each other, plus a short conversation.
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/db.js';
import { hashPassword } from '../src/auth.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
mkdirSync(join(root, 'data'), { recursive: true });
const store = new Store(process.env.DB_FILE || join(root, 'data', 'chat.db'));

const people = [
  ['alice', 'Alice Pop'], ['bob', 'Bob Ionescu'], ['carla', 'Carla Marin'], ['dan', 'Dan Rusu'],
];
const hash = await hashPassword('demo123');
const users = {};
for (const [username, name] of people) users[username] = store.userByName(username) ?? store.createUser(username, name, hash);

for (const [a, b] of [['alice', 'bob'], ['alice', 'carla'], ['bob', 'carla']]) {
  if (!store.friendship(users[a].id, users[b].id)) {
    store.requestFriend(users[a].id, users[b].id);
    store.acceptRequest(users[b].id, users[a].id);
  }
}
if (!store.friendship(users.dan.id, users.alice.id)) store.requestFriend(users.dan.id, users.alice.id); // pending request

if (store.history(users.alice.id, users.bob.id).length === 0) {
  const chat = [
    ['bob', 'Hey! Are you coming to the lab tomorrow?'],
    ['alice', 'Yes, at 10. Did you finish the WebSocket part?'],
    ['bob', 'Almost, the typing indicator works now'],
    ['alice', 'Nice, send me the link when it is pushed'],
  ];
  // spread the demo messages over the last hour so the times look natural
  const at = (m, minutesAgo) => store.db.prepare('UPDATE messages SET created_at = ? WHERE id = ?').run(Date.now() - minutesAgo * 60000, m.id);
  const minutes = [52, 49, 21, 18];
  chat.forEach(([from, body], i) => at(store.saveMessage(users[from].id, users[from === 'bob' ? 'alice' : 'bob'].id, body), minutes[i]));
  store.markRead(users.alice.id, users.bob.id);
  at(store.saveMessage(users.carla.id, users.alice.id, 'Can you send me the course notes?'), 34);
}

console.log('Demo users: alice, bob, carla, dan (password demo123)');
store.close();
