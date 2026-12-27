import { DatabaseSync } from 'node:sqlite';
import { randomBytes, createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { CITIES } from './cities.js';

const file = process.env.DB_FILE ?? new URL('../data/app.db', import.meta.url).pathname;
if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
const db = new DatabaseSync(file);
db.exec(`PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS circles (id INTEGER PRIMARY KEY, name TEXT NOT NULL, code TEXT UNIQUE NOT NULL, demo INTEGER NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY, circle INTEGER NOT NULL REFERENCES circles ON DELETE CASCADE, token TEXT UNIQUE,
  name TEXT NOT NULL, avatar TEXT NOT NULL, bio TEXT NOT NULL, city TEXT NOT NULL, lng REAL NOT NULL, lat REAL NOT NULL, abroad INTEGER NOT NULL, demo INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY, sender INTEGER NOT NULL REFERENCES users ON DELETE CASCADE,
  receiver INTEGER NOT NULL REFERENCES users ON DELETE CASCADE, body TEXT NOT NULL, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS message_pair ON messages (sender, receiver);`);

const hash = (t) => createHash('sha256').update(t).digest('hex');
const FIELDS = 'id, name, avatar, bio, city, lng, lat, abroad, demo';
const run = (sql, ...args) => db.prepare(sql).run(...args);
const get = (sql, ...args) => db.prepare(sql).get(...args);
const all = (sql, ...args) => db.prepare(sql).all(...args);

run('DELETE FROM circles WHERE demo = 1 AND at < ?', Date.now() - 7 * 86400e3);

export function createCircle(name, demo = 0) {
  const code = randomBytes(5).toString('hex').toUpperCase();
  return { id: Number(run('INSERT INTO circles (name, code, demo, at) VALUES (?, ?, ?, ?)', name, code, demo, Date.now()).lastInsertRowid), code };
}
export const circleByCode = (code) => get('SELECT id, name, code FROM circles WHERE code = ? AND demo = 0', code);

export function addUser(circle, u, demo = 0) {
  const token = demo ? null : randomBytes(32).toString('hex');
  const { lastInsertRowid } = run('INSERT INTO users (circle, token, name, avatar, bio, city, lng, lat, abroad, demo) VALUES (?,?,?,?,?,?,?,?,?,?)',
    circle, token && hash(token), u.name, u.avatar, u.bio, u.city, u.lng, u.lat, u.abroad, demo);
  return { id: Number(lastInsertRowid), token };
}
export const userByToken = (token) => token && get(
  `SELECT u.id, u.circle, u.name, u.avatar, u.bio, u.city, u.lng, u.lat, u.abroad, c.name circleName, c.code, c.demo circleDemo
   FROM users u JOIN circles c ON c.id = u.circle WHERE u.token = ?`, hash(token));
export const updateUser = (id, u) => run('UPDATE users SET name=?, avatar=?, bio=?, city=?, lng=?, lat=?, abroad=? WHERE id=?',
  u.name, u.avatar, u.bio, u.city, u.lng, u.lat, u.abroad, id);
export const deleteUser = (id) => run('DELETE FROM users WHERE id = ?', id);
export const members = (circle) => all(`SELECT ${FIELDS} FROM users WHERE circle = ? ORDER BY id`, circle);
export const member = (circle, id) => get(`SELECT ${FIELDS} FROM users WHERE circle = ? AND id = ?`, circle, id);
export const chat = (a, b) => all(`SELECT * FROM (SELECT id, sender, receiver, body, at FROM messages
  WHERE (sender = ? AND receiver = ?) OR (sender = ? AND receiver = ?) ORDER BY id DESC LIMIT 200) ORDER BY id`, a, b, b, a);
export function addMessage(sender, receiver, body) {
  const at = Date.now();
  const id = Number(run('INSERT INTO messages (sender, receiver, body, at) VALUES (?, ?, ?, ?)', sender, receiver, body, at).lastInsertRowid);
  return { id, sender, receiver, body, at };
}

const DEMO = [
  ['林小满', '杭州', '在做产品，周末常去爬山'], ['周一航', '上海', '建筑设计，最近在学做咖啡'], ['陈果', '上海', '儿科医生，夜班多，约饭要提前'],
  ['许远山', '北京', '写代码，养了两只猫'], ['唐棠', '成都', '开了一家小书店，欢迎来坐'], ['何乐', '广州', '中学老师，教地理'],
  ['沈舟', '深圳', '硬件工程师，喜欢骑车'], ['罗一一', '西安', '在读博士，研究壁画修复'], ['高远', '东京', '动画行业，可以带你逛展'],
  ['叶青', '伦敦', '读书中，想念火锅'], ['江米', '上海', '自由插画师，时间灵活'], ['赵北', '哈尔滨', '回老家创业了，冬天来看冰灯'],
];
export function createDemoCircle() {
  const circle = createCircle('示例班级', 1);
  for (const [name, city, bio] of DEMO) addUser(circle.id, { name, bio, avatar: '', ...CITIES.get(city) }, 1);
  return circle;
}
