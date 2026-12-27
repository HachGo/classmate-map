import { DatabaseSync } from 'node:sqlite';
import { randomBytes, createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { ME, PEOPLE, GROUPS, CHATS } from './sample.js';
import { CITIES } from './cities.js';

const file = process.env.DB_FILE ?? new URL('../data/app.db', import.meta.url).pathname;
if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
const db = new DatabaseSync(file);
db.exec(`PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS circles (id INTEGER PRIMARY KEY, name TEXT NOT NULL, code TEXT UNIQUE NOT NULL, demo INTEGER NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY, circle INTEGER NOT NULL REFERENCES circles ON DELETE CASCADE, login TEXT UNIQUE, password TEXT,
  name TEXT NOT NULL, avatar TEXT NOT NULL, bio TEXT NOT NULL, city TEXT NOT NULL, lng REAL NOT NULL, lat REAL NOT NULL, abroad INTEGER NOT NULL, demo INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user INTEGER NOT NULL REFERENCES users ON DELETE CASCADE, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS reads (user INTEGER NOT NULL REFERENCES users ON DELETE CASCADE, chat TEXT NOT NULL, message INTEGER NOT NULL, PRIMARY KEY (user, chat));
CREATE TABLE IF NOT EXISTS groups (id INTEGER PRIMARY KEY, circle INTEGER NOT NULL REFERENCES circles ON DELETE CASCADE, name TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS group_members (grp INTEGER NOT NULL REFERENCES groups ON DELETE CASCADE, user INTEGER NOT NULL REFERENCES users ON DELETE CASCADE, PRIMARY KEY (grp, user));
CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY, sender INTEGER NOT NULL REFERENCES users ON DELETE CASCADE,
  receiver INTEGER REFERENCES users ON DELETE CASCADE, grp INTEGER REFERENCES groups ON DELETE CASCADE,
  body TEXT NOT NULL, places TEXT NOT NULL DEFAULT '[]', ai INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL, CHECK ((receiver IS NULL) <> (grp IS NULL)));
CREATE INDEX IF NOT EXISTS message_pair ON messages (sender, receiver);
CREATE INDEX IF NOT EXISTS message_group ON messages (grp);`);

const hash = (t) => createHash('sha256').update(t).digest('hex');
const FIELDS = 'id, name, avatar, bio, city, lng, lat, abroad, demo';
const run = (sql, ...args) => db.prepare(sql).run(...args);
const get = (sql, ...args) => db.prepare(sql).get(...args);
const all = (sql, ...args) => db.prepare(sql).all(...args);

run('DELETE FROM circles WHERE demo = 1 AND at < ?', Date.now() - 7 * 86400e3);
run('DELETE FROM sessions WHERE at < ?', Date.now() - 365 * 86400e3);

export function createCircle(name, demo = 0) {
  const code = randomBytes(5).toString('hex').toUpperCase();
  return { id: Number(run('INSERT INTO circles (name, code, demo, at) VALUES (?, ?, ?, ?)', name, code, demo, Date.now()).lastInsertRowid), code };
}
export const circleByCode = (code) => get('SELECT id, name, code FROM circles WHERE code = ? AND demo = 0', code);

export function addUser(circle, u, demo = 0) {
  return Number(run('INSERT INTO users (circle, login, password, name, avatar, bio, city, lng, lat, abroad, demo) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    circle, u.login ?? null, u.password ?? null, u.name, u.avatar, u.bio, u.city, u.lng, u.lat, u.abroad, demo).lastInsertRowid);
}
export const account = (login) => get('SELECT id, password FROM users WHERE login = ?', login);
export const passwordOf = (id) => get('SELECT password FROM users WHERE id = ?', id)?.password;
export function openSession(user) {
  const token = randomBytes(32).toString('hex');
  run('INSERT INTO sessions (token, user, at) VALUES (?, ?, ?)', hash(token), user, Date.now());
  return token;
}
export const closeSession = (token) => run('DELETE FROM sessions WHERE token = ?', hash(token));
export function setPassword(user, password, keep) { // signs out every other device
  run('UPDATE users SET password = ? WHERE id = ?', password, user);
  run('DELETE FROM sessions WHERE user = ? AND token <> ?', user, hash(keep));
}
export const userByToken = (token) => token && get(
  `SELECT u.id, u.circle, u.login, u.name, u.avatar, u.bio, u.city, u.lng, u.lat, u.abroad, c.name circleName, c.code, c.demo circleDemo
   FROM sessions s JOIN users u ON u.id = s.user JOIN circles c ON c.id = u.circle WHERE s.token = ?`, hash(token));
export const updateUser = (id, u) => run('UPDATE users SET name=?, avatar=?, bio=?, city=?, lng=?, lat=?, abroad=? WHERE id=?',
  u.name, u.avatar, u.bio, u.city, u.lng, u.lat, u.abroad, id);
export const deleteUser = (id) => run('DELETE FROM users WHERE id = ?', id);
export const members = (circle) => all(`SELECT ${FIELDS} FROM users WHERE circle = ? ORDER BY id`, circle);
export const member = (circle, id) => get(`SELECT ${FIELDS} FROM users WHERE circle = ? AND id = ?`, circle, id);

const COLUMNS = 'id, sender, receiver, grp, body, places, ai, at';
const unpack = (m) => ({ ...m, places: JSON.parse(m.places) });
export const chat = (a, b) => all(`SELECT * FROM (SELECT ${COLUMNS} FROM messages
  WHERE (sender = ? AND receiver = ?) OR (sender = ? AND receiver = ?) ORDER BY id DESC LIMIT 200) ORDER BY id`, a, b, b, a).map(unpack);
export const groupChat = (group) => all(`SELECT * FROM (SELECT ${COLUMNS} FROM messages WHERE grp = ? ORDER BY id DESC LIMIT 200) ORDER BY id`, group).map(unpack);
export function addMessage({ sender, receiver = null, grp = null, body, places = [], ai = 0, at = Date.now() }) {
  const id = Number(run('INSERT INTO messages (sender, receiver, grp, body, places, ai, at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    sender, receiver, grp, body, JSON.stringify(places), ai, at).lastInsertRowid);
  return { id, sender, receiver, grp, body, places, ai, at };
}
export const markRead = (user, chat, message) => run(`INSERT INTO reads VALUES (?, ?, ?)
  ON CONFLICT DO UPDATE SET message = MAX(message, excluded.message)`, user, chat, message);
// Unread messages per chat: { u12: 1, g3: 2 }.
export const unread = (user) => Object.fromEntries(all(`SELECT chat, COUNT(*) n FROM (
    SELECT id, 'u' || sender chat FROM messages WHERE receiver = ?1
    UNION ALL SELECT id, 'g' || grp FROM messages WHERE grp IN (SELECT grp FROM group_members WHERE user = ?1) AND (sender <> ?1 OR ai = 1)) m
  WHERE id > COALESCE((SELECT message FROM reads WHERE user = ?1 AND chat = m.chat), 0) GROUP BY chat`, user).map((r) => [r.chat, r.n]));
// The newest message of every conversation this person is in.
export const latest = (user) => all(`SELECT ${COLUMNS} FROM messages WHERE id IN (
  SELECT MAX(id) FROM messages WHERE sender = ?1 AND receiver IS NOT NULL OR receiver = ?1 GROUP BY CASE sender WHEN ?1 THEN receiver ELSE sender END
  UNION SELECT MAX(id) FROM messages WHERE grp IN (SELECT grp FROM group_members WHERE user = ?1) GROUP BY grp) ORDER BY id DESC`, user).map(unpack);

export const groupMembers = (group) => all('SELECT user FROM group_members WHERE grp = ? ORDER BY user', group).map((r) => r.user);
export const groupsOf = (user) => all('SELECT g.id, g.name FROM groups g JOIN group_members m ON m.grp = g.id WHERE m.user = ? ORDER BY g.id', user)
  .map((g) => ({ ...g, members: groupMembers(g.id) }));
export const inGroup = (group, user) => !!get('SELECT 1 FROM group_members WHERE grp = ? AND user = ?', group, user);
// Only people from the same class can be added.
export const addToGroup = (group, circle, ids) => {
  for (const id of ids) run('INSERT OR IGNORE INTO group_members SELECT ?, id FROM users WHERE id = ? AND circle = ?', group, id, circle);
};
export function createGroup(circle, name, ids) {
  const id = Number(run('INSERT INTO groups (circle, name) VALUES (?, ?)', circle, name).lastInsertRowid);
  addToGroup(id, circle, ids);
  return id;
}
export function leaveGroup(group, user) {
  run('DELETE FROM group_members WHERE grp = ? AND user = ?', group, user);
  if (!groupMembers(group).length) run('DELETE FROM groups WHERE id = ?', group);
}

// Builds a private copy of the sample class and returns the visitor's user id.
export function createDemo() {
  db.exec('BEGIN');
  try {
    const circle = createCircle('示例班级', 1).id;
    const people = new Map([['我', addUser(circle, { ...ME, ...CITIES.get(ME.city) })]]);
    for (const [name, city, bio, picture] of PEOPLE) people.set(name, addUser(circle, { name, bio, avatar: picture ? `/avatar-${picture}.svg` : '', ...CITIES.get(city) }, 1));
    const me = people.get('我');
    const chats = [
      ...GROUPS.map((g) => ({ ...g, grp: createGroup(circle, g.name, [me, ...g.members.map((n) => people.get(n))]) })),
      ...CHATS.map((c) => ({ ...c, friend: people.get(c.with) })),
    ];
    const lines = chats.flatMap((c) => c.messages.map((m, i) => ({ c, m, seen: i < c.messages.length - c.unread })));
    for (const { c, m: [ago, from, body, place], seen } of lines.sort((a, b) => b.m[0] - a.m[0])) {
      const sender = people.get(from);
      const { id } = addMessage({ sender, ...(c.grp ? { grp: c.grp } : { receiver: from === '我' ? c.friend : me }), body, places: place ? [place] : [], at: Date.now() - ago * 60e3 });
      if (seen) markRead(me, c.grp ? `g${c.grp}` : `u${c.friend}`, id);
    }
    db.exec('COMMIT');
    return me;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
