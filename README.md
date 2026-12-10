# Relay - real-time chat app

A one-on-one chat web app with user accounts, a friend list and live messaging over WebSockets.
Messages are stored in a SQLite database, and you can see when friends are online and when they are typing.

![Chat with a friend who is online and typing](screenshots/chat.png)

| Login / sign up | Friend list (phone) | Conversation (phone) |
|---|---|---|
| ![Login](screenshots/login.png) | ![Friends](screenshots/mobile-list.png) | ![Conversation](screenshots/mobile-chat.png) |

## Features
- **Accounts:** sign up and log in; passwords are hashed with bcrypt, and sessions use signed JWT tokens.
- **Friends:** send friend requests by username, then accept, decline or cancel them, or remove a friend.
  - Requests show up live for the other user.
  - If two people send each other a request, they become friends right away.
- **Real-time messaging:** one-on-one messages are delivered instantly over a WebSocket.
  - A message shows as "Sending..." until the server confirms it.
  - Only friends can message each other.
  - Messages are limited to 2000 characters.
- **Message history:** every message is stored in SQLite and loads when you open a conversation.
  - Older messages load page by page ("Load earlier messages").
  - Each conversation shows its unread count.
  - A "Seen" read receipt appears under your messages.
- **Online/offline status:** a green dot marks friends who are online; offline friends show "last seen ...".
  - Several open tabs count as one presence.
  - Dead connections are dropped by a heartbeat.
- **Typing indicators:** "typing..." appears in the friend list and in the chat header, with an animated bubble.
  - It is throttled on the client.
  - It clears automatically when the message arrives, or if it times out.
- **Phone layout:** on narrow screens, the friend list and the conversation are shown one at a time.
- **Reconnects** automatically with exponential backoff, then catches up on missed messages.

## Tech stack
- **Backend:** Node.js, Express 5, `ws` (WebSocket), the built-in `node:sqlite` module, bcryptjs, jsonwebtoken.
- **Frontend:** plain HTML, CSS and JavaScript (no framework, no build step).
- **Tests:** `node:test` integration tests that start a real server and connect real WebSocket clients.

## Structure
```
src/
  server.js     Express app: REST API, static files, startup
  realtime.js   WebSocket hub: delivery, presence, typing, read receipts
  db.js         SQLite schema and queries (users, friendships, messages)
  auth.js       password hashing, tokens, validation
public/         index.html, styles.css, app.js (the client)
scripts/seed.js demo users and messages
test/           integration tests
```

## Run
Requires Node.js 22.13 or newer.

```powershell
npm install
npm run seed     # optional: demo users alice, bob, carla, dan (password demo123)
npm start        # http://localhost:3000
```

Open the app in two different browsers, or in a normal window and a private one, and log in as two friends to chat between them.

Settings (optional environment variables):
- `PORT`: the port to listen on.
- `DB_FILE`: the database path (default `data/chat.db`).
- `JWT_SECRET`: the token signing secret. If it isn't set, a random secret is generated once and saved in `data/.jwt-secret`.

## Tests
```powershell
npm test
```
The tests cover:
- registration, login and validation;
- the friend request flow;
- live delivery, stored history and pagination;
- read receipts;
- presence with several tabs;
- typing indicators;
- rejected tokens.

## API
| Method | Path | Description |
|---|---|---|
| POST | `/api/register`, `/api/login` | returns `{ token, user }` |
| GET | `/api/me` | the logged-in user |
| GET | `/api/friends` | friends with online status, last message and unread count |
| GET / POST | `/api/friends/requests` | list requests / send one `{ username }` |
| POST | `/api/friends/requests/:id/accept` | accept a request |
| DELETE | `/api/friends/requests/:id` | decline or cancel a request |
| DELETE | `/api/friends/:id` | remove a friend |
| GET | `/api/messages/:friendId?before=&limit=` | message history, newest page first |

WebSocket `/ws`: the first frame is `{ type: "auth", token }`. After that, the client and server exchange:
- `message`
- `typing`
- `read`
- `presence`
- `friends_changed`

These are documented at the top of [src/realtime.js](src/realtime.js).
