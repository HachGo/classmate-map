import { createServer } from 'node:http';
import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, extname } from 'node:path';
import { UserError, findCity, planMeetup, findRoute, live } from './amap.js';
import { ask, smart } from './assistant.js';
import { CITIES } from './cities.js';
import * as db from './db.js';

const { AMAP_JS_KEY, AMAP_JS_SECRET, SECURE_COOKIE, TRUST_PROXY, PORT = 5180, HOST = '127.0.0.1' } = process.env;
const PUBLIC = fileURLToPath(new URL('./public/', import.meta.url));
const FILES = new Set(['index.html', 'app.js', 'views.js', 'globe-lib.js', 'style.css', 'icon.png', 'manifest.webmanifest', 'icons.svg',
  ...[1, 2, 3, 4, 5, 6].map((n) => `avatar-${n}.svg`)]);
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' };
const YEAR = 365 * 86400;

const streams = new Map(); // user id -> open event streams
function push(id, type, data) {
  for (const res of streams.get(id) ?? []) res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
}
const announce = (circle) => db.members(circle).forEach((m) => push(m.id, 'members', {}));

const hits = new Map();
function limit(key, max, seconds) {
  const now = Date.now();
  const recent = (hits.get(key) ?? []).filter((t) => now - t < seconds * 1000);
  if (recent.length >= max) throw new UserError('操作太频繁了，请稍后再试。');
  hits.set(key, [...recent, now]);
  if (hits.size > 5000) hits.delete(hits.keys().next().value);
}

const field = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

async function profile(body) {
  const name = field(body.name, 20);
  const city = field(body.city, 30).replace(/市$/, '');
  if (!name) throw new UserError('请填写名字。');
  if (!city) throw new UserError('请填写所在城市。');
  const avatar = typeof body.avatar === 'string' ? body.avatar : '';
  if (avatar && (avatar.length > 80000 || !/^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/.test(avatar))) throw new UserError('这张头像用不了，请换一张。');
  const place = CITIES.get(city) ?? (live ? await findCity(city) : null);
  if (!place) throw new UserError(`没有找到“${city}”，请填写城市名，例如：杭州。`);
  return { name, avatar, bio: field(body.bio, 80), ...place };
}

async function readJson(req) {
  if (!req.headers['content-type']?.startsWith('application/json')) throw new UserError('请求格式不对。');
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 120000) throw new UserError('内容太大了。');
  }
  try {
    const body = JSON.parse(raw);
    if (body && typeof body === 'object') return body;
  } catch {}
  throw new UserError('请求格式不对。');
}

const cookie = (token, age) => `token=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${SECURE_COOKIE ? '; Secure' : ''}`;

// The demo account is public on purpose.
const DEMO = { login: 'demo', password: 'demo1234' };
const scrypt = promisify(scryptCallback);
async function seal(password) {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${(await scrypt(password, salt, 32)).toString('hex')}`;
}
const NOBODY = await seal(randomBytes(16).toString('hex')); // keeps unknown accounts as slow as known ones
async function matches(password, sealed) {
  const [salt, key] = (sealed ?? NOBODY).split(':').map((h) => Buffer.from(h, 'hex'));
  return timingSafeEqual(await scrypt(password, salt, 32), key) && !!sealed;
}
function newPassword(v) {
  if (typeof v !== 'string' || v.length < 8 || v.length > 100) throw new UserError('密码至少 8 位。');
  return v;
}
const signIn = (res, user) => res.setHeader('set-cookie', cookie(db.openSession(user), YEAR));

const ids = (v) => (Array.isArray(v) ? [...new Set(v.map(Number).filter(Number.isInteger))].slice(0, 100) : []);
const isPoint = (p) => p && Number.isFinite(p.lng) && Number.isFinite(p.lat) && Math.abs(p.lng) <= 180 && Math.abs(p.lat) <= 90;

function deliver(message) {
  const people = message.grp ? db.groupMembers(message.grp) : [message.sender, message.receiver];
  for (const id of people) push(id, 'message', message);
  return message;
}

function demoReply(me, friend, message) {
  setTimeout(() => {
    const text = message.places.length ? `${message.places[0].name}可以，我看看怎么过去。`
      : /饭|聚|吃|见/.test(message.body) ? `好呀，我在${friend.city}，时间你定！` : `收到！我现在在${friend.city}，有空来找我。`;
    try {
      deliver(db.addMessage({ sender: friend.id, ...(message.grp ? { grp: message.grp } : { receiver: me.id }), body: `${text}（示例自动回复）` }));
    } catch {} // the visitor may have left in the meantime
  }, 900).unref();
}

const MISSED = '抱歉，刚才没有查到，请稍后再试。';
const failed = (err) => {
  if (err instanceof UserError) return err.message;
  console.error('assistant', err.name, err.message);
  return MISSED;
};

// Answers in the group. Only the last few messages are sent to the model.
async function answerGroup(me, grp) {
  const people = db.groupMembers(grp).map((id) => db.member(me.circle, id)).filter(Boolean);
  const name = (id) => people.find((p) => p.id === id)?.name ?? '同学';
  const messages = db.groupChat(grp).slice(-12).map((m) => (m.ai
    ? { role: 'assistant', content: m.body } : { role: 'user', content: `${name(m.sender)}：${m.body}` }));
  people.forEach((p) => push(p.id, 'thinking', { grp }));
  let answer;
  try {
    limit(`ai:${me.id}`, 10, 300);
    limit('ai:all', 300, 86400);
    answer = await ask({ messages, city: me.abroad ? null : me.city, context: `这是一个群聊，成员：${people.map((p) => `${p.name}（${p.city}）`).join('、')}。最后一条消息在问你。` });
  } catch (err) { answer = { body: failed(err), places: [] }; }
  try {
    deliver(db.addMessage({ sender: me.id, grp, ai: 1, ...answer }));
  } catch {} // the person or the group may be gone by now
}

const routes = {
  'GET /api/config': () => ({ live, ai: smart, jsKey: AMAP_JS_KEY || null }),
  'GET /api/circle': ({ url, ip }) => {
    limit(`code:${ip}`, 20, 60);
    const circle = db.circleByCode(field(url.searchParams.get('code'), 20).toUpperCase());
    if (!circle) throw new UserError('邀请码不对，请向同学确认。');
    return { name: circle.name };
  },
  'POST /api/join': async ({ req, res, ip }) => {
    limit(`join:${ip}`, 20, 600);
    const body = await readJson(req);
    const login = field(body.login, 20).toLowerCase();
    if (!/^[a-z0-9_]{3,20}$/.test(login)) throw new UserError('账号用 3 到 20 位字母、数字或下划线。');
    if (login === DEMO.login || db.account(login)) throw new UserError('这个账号已经有人用了，请换一个。');
    const password = await seal(newPassword(body.password));
    const user = { ...await profile(body), login, password };
    const className = field(body.circle, 30);
    if (body.mode === 'create' && !className) throw new UserError('请填写班级名称。');
    const existing = body.mode === 'create' ? null : db.circleByCode(field(body.code, 20).toUpperCase());
    if (body.mode !== 'create' && !existing) throw new UserError('邀请码不对，请向同学确认。');
    if (db.account(login)) throw new UserError('这个账号已经有人用了，请换一个。'); // taken while we were looking up the city
    const circle = existing ?? db.createCircle(className);
    signIn(res, db.addUser(circle.id, user));
    announce(circle.id);
    return {};
  },
  'POST /api/login': async ({ req, res, ip }) => {
    limit(`login:${ip}`, 30, 600);
    const body = await readJson(req);
    const login = field(body.login, 20).toLowerCase();
    const password = typeof body.password === 'string' ? body.password.slice(0, 100) : '';
    if (login === DEMO.login) {
      if (password !== DEMO.password) throw new UserError('账号或密码不对。');
      signIn(res, db.createDemo()); // each visitor gets their own copy
      return {};
    }
    limit(`login:${login}`, 10, 600);
    const user = db.account(login);
    if (!await matches(password, user?.password)) throw new UserError('账号或密码不对。');
    signIn(res, user.id);
    return {};
  },
  'POST /api/logout': ({ token, res }) => {
    db.closeSession(token);
    res.setHeader('set-cookie', cookie('', 0));
    return {};
  },
  'POST /api/password': async ({ me, req, token }) => {
    limit(`password:${me.id}`, 10, 600);
    if (!me.login) throw new UserError('演示账号不能改密码。');
    const body = await readJson(req);
    const next = newPassword(body.next);
    if (!await matches(typeof body.password === 'string' ? body.password.slice(0, 100) : '', db.passwordOf(me.id))) throw new UserError('当前密码不对。');
    db.setPassword(me.id, await seal(next), token);
    return {};
  },
  'GET /api/me': ({ me }) => {
    const { circle, circleName, code, circleDemo, ...self } = me;
    const unread = db.unread(me.id);
    return { me: self, circle: { name: circleName, code: circleDemo ? null : code, demo: !!circleDemo }, members: db.members(circle), groups: db.groupsOf(me.id), unread };
  },
  'POST /api/me': async ({ me, req }) => {
    db.updateUser(me.id, await profile(await readJson(req)));
    announce(me.circle);
    return {};
  },
  'DELETE /api/me': ({ me, res }) => {
    db.deleteUser(me.id);
    res.setHeader('set-cookie', cookie('', 0));
    announce(me.circle);
    return {};
  },
  'GET /api/chats': ({ me }) => db.latest(me.id),
  'POST /api/read': async ({ me, req }) => {
    const { chat, message } = await readJson(req);
    if (!/^[ug]\d{1,12}$/.test(chat) || !Number.isInteger(message)) throw new UserError('请求格式不对。');
    if (chat[0] === 'g' ? !db.inGroup(Number(chat.slice(1)), me.id) : !db.member(me.circle, Number(chat.slice(1)))) throw new UserError('没有找到这个聊天。');
    db.markRead(me.id, chat, message);
    return {};
  },
  'GET /api/messages': ({ me, url }) => {
    const group = Number(url.searchParams.get('group'));
    if (group) {
      if (!db.inGroup(group, me.id)) throw new UserError('你不在这个群里。');
      return db.groupChat(group);
    }
    const friend = db.member(me.circle, Number(url.searchParams.get('with')));
    if (!friend) throw new UserError('没有找到这位同学。');
    return db.chat(me.id, friend.id);
  },
  'POST /api/messages': async ({ me, req }) => {
    limit(`msg:${me.id}`, 30, 60);
    const body = await readJson(req);
    const message = { sender: me.id, body: field(body.body, 1000) };
    if (!message.body) throw new UserError('消息不能为空。');
    if (body.place) {
      if (!isPoint(body.place)) throw new UserError('这个地点用不了。');
      const { lng, lat } = body.place;
      message.places = [{ name: field(body.place.name, 60), address: field(body.place.address, 120), city: field(body.place.city, 30), lng, lat }];
    }
    let bot;
    if (body.group) {
      message.grp = Number(body.group);
      if (!db.inGroup(message.grp, me.id)) throw new UserError('你不在这个群里。');
      const bots = db.groupMembers(message.grp).map((id) => db.member(me.circle, id)).filter((m) => m?.demo);
      bot = bots[Math.floor(Math.random() * bots.length)];
    } else {
      const friend = db.member(me.circle, Number(body.to));
      if (!friend || friend.id === me.id) throw new UserError('没有找到这位同学。');
      message.receiver = friend.id;
      if (friend.demo) bot = friend;
    }
    const saved = deliver(db.addMessage(message));
    if (saved.grp && /@(AI|小图)/i.test(saved.body)) answerGroup(me, saved.grp);
    else if (bot) demoReply(me, bot, saved);
    return saved;
  },
  'POST /api/groups': async ({ me, req }) => {
    limit(`group:${me.id}`, 20, 600);
    const body = await readJson(req);
    const name = field(body.name, 30);
    const others = ids(body.members).filter((id) => id !== me.id && db.member(me.circle, id));
    if (!name) throw new UserError('请填写群名称。');
    if (!others.length) throw new UserError('请至少选一位同学。');
    const id = db.createGroup(me.circle, name, [me.id, ...others]);
    others.forEach((other) => push(other, 'members', {}));
    return { id };
  },
  'POST /api/groups/add': async ({ me, req }) => {
    const body = await readJson(req);
    const group = Number(body.group);
    if (!db.inGroup(group, me.id)) throw new UserError('你不在这个群里。');
    db.addToGroup(group, me.circle, ids(body.members));
    db.groupMembers(group).forEach((id) => push(id, 'members', {}));
    return {};
  },
  'POST /api/groups/leave': async ({ me, req }) => {
    const group = Number((await readJson(req)).group);
    db.leaveGroup(group, me.id);
    db.groupMembers(group).forEach((id) => push(id, 'members', {}));
    return {};
  },
  'POST /api/ask': async ({ me, req }) => {
    const body = await readJson(req);
    const messages = (Array.isArray(body.messages) ? body.messages : []).slice(-12)
      .map((m) => ({ role: m?.role === 'assistant' ? 'assistant' : 'user', content: field(m?.content, 1500) })).filter((m) => m.content);
    if (messages.at(-1)?.role !== 'user') throw new UserError('请先输入问题。');
    limit(`ai:${me.id}`, 10, 300);
    limit('ai:all', 300, 86400);
    try {
      return await ask({ messages, city: me.abroad ? null : me.city, context: `正在和你说话的同学在${me.city}。` });
    } catch (err) { return { body: failed(err), places: [] }; }
  },
  'POST /api/route': async ({ me, req }) => {
    const body = await readJson(req);
    const city = field(body.city, 30);
    const from = isPoint(body.from) ? { name: field(body.from.name, 40), lng: body.from.lng, lat: body.from.lat } : field(body.from, 40);
    if (!city || !from) throw new UserError('请填写出发地。');
    if (!isPoint(body.to)) throw new UserError('这个地点用不了。');
    if (!['transit', 'driving', 'walking'].includes(body.mode)) throw new UserError('不支持这种出行方式。');
    limit(`route:${me.id}`, 20, 60);
    limit('route:all', 1000, 86400);
    return findRoute({ city, from, to: body.to, mode: body.mode });
  },
  'POST /api/meet': async ({ me, req }) => {
    const body = await readJson(req);
    const starts = (Array.isArray(body.starts) ? body.starts : []).map((s) => field(s, 40)).filter(Boolean);
    const city = field(body.city, 30);
    if (!city) throw new UserError('请填写城市。');
    if (starts.length < 2 || starts.length > 5) throw new UserError('请填写 2 到 5 个出发地。');
    limit(`meet:${me.id}`, 5, 60);
    limit('meet:all', 200, 86400);
    return planMeetup({ city, starts, keyword: field(body.keyword, 20), mode: body.mode === 'driving' ? 'driving' : 'transit' });
  },
};
const OPEN = new Set(['GET /api/config', 'GET /api/circle', 'POST /api/join', 'POST /api/login']);

// The JS API sends its calls here so the security code never reaches the browser.
async function mapProxy(url, res) {
  const path = url.pathname.replace('/_AMapService', '');
  const host = path.startsWith('/v4/map/styles') ? 'webapi.amap.com'
    : path.startsWith('/v3/vectormap') ? 'fmap01.amap.com' : 'restapi.amap.com';
  const query = new URLSearchParams(url.search);
  query.set('jscode', AMAP_JS_SECRET);
  const up = await fetch(`https://${host}${path}?${query}`, { signal: AbortSignal.timeout(10000) });
  res.writeHead(up.status, { 'content-type': up.headers.get('content-type') ?? 'application/json' });
  res.end(Buffer.from(await up.arrayBuffer()));
}

function openStream(me, req, res) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
  res.write(': ok\n\n');
  if (!streams.has(me.id)) streams.set(me.id, new Set());
  streams.get(me.id).add(res);
  const beat = setInterval(() => res.write(': beat\n\n'), 25000);
  req.on('close', () => {
    clearInterval(beat);
    streams.get(me.id)?.delete(res);
    if (!streams.get(me.id)?.size) streams.delete(me.id);
  });
}

const json = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
};

export const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'strict-origin-when-cross-origin');
    if (url.pathname.startsWith('/api/')) {
      const key = `${req.method} ${url.pathname}`;
      const token = /(?:^|;\s*)token=([0-9a-f]{64})/.exec(req.headers.cookie ?? '')?.[1];
      const me = db.userByToken(token);
      if (key === 'GET /api/events' && me) return openStream(me, req, res);
      if (!Object.hasOwn(routes, key)) return json(res, me ? 404 : 401, { error: '没有这个接口' });
      if (!me && !OPEN.has(key)) return json(res, 401, { error: '请先登录。' });
      return json(res, 200, await routes[key]({ req, res, url, me, token, ip: (TRUST_PROXY && req.headers['x-forwarded-for']?.split(',').at(-1).trim()) || req.socket.remoteAddress }));
    }
    if (url.pathname.startsWith('/_AMapService/') && AMAP_JS_SECRET) return await mapProxy(url, res);
    const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    if (!FILES.has(file)) return json(res, 404, { error: '没有这个页面' });
    const body = await readFile(join(PUBLIC, file));
    res.writeHead(200, { 'content-type': MIME[extname(file)], 'cache-control': 'no-cache' });
    res.end(body);
  } catch (err) {
    if (!(err instanceof UserError)) console.error(err.name, err.message);
    if (res.headersSent) return res.end();
    if (err instanceof UserError) json(res, 400, { error: err.message });
    else json(res, 502, { error: '暂时出了点问题，请稍后重试。' });
  }
});

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  server.listen(PORT, HOST, () => console.log(`http://${HOST}:${PORT} (Amap: ${live ? 'on' : 'no key'})`));
}
