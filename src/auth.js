// Password hashing, tokens and input validation.
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';

const TOKEN_TTL = '7d';

export const hashPassword = (password) => bcrypt.hash(password, 10);
export const checkPassword = (password, hash) => bcrypt.compare(password, hash);

export const signToken = (user, secret) => jwt.sign({ sub: user.id }, secret, { expiresIn: TOKEN_TTL });

// returns the user id, or null when the token is missing, forged or expired
export function verifyToken(token, secret) {
  try {
    return Number(jwt.verify(token, secret).sub) || null;
  } catch {
    return null;
  }
}

export function validateRegistration({ username, displayName, password }) {
  if (typeof username !== 'string' || !/^[a-zA-Z0-9_]{3,20}$/.test(username)) {
    return 'Username must be 3-20 characters: letters, digits or _.';
  }
  if (typeof password !== 'string' || password.length < 6 || password.length > 100) {
    return 'Password must have at least 6 characters.';
  }
  if (displayName != null && (typeof displayName !== 'string' || displayName.trim().length > 40)) {
    return 'Display name can have at most 40 characters.';
  }
  return null;
}

// the public view of a user (never the password hash)
export const publicUser = (u) => ({ id: u.id, username: u.username, displayName: u.display_name });

// Express middleware: Authorization: Bearer <token>
export function requireAuth(store, secret) {
  return (req, res, next) => {
    const header = req.get('authorization') || '';
    const userId = verifyToken(header.replace(/^Bearer\s+/i, ''), secret);
    const user = userId && store.userById(userId);
    if (!user) return res.status(401).json({ error: 'Please log in again.' });
    req.user = user;
    next();
  };
}
