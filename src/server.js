import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, extname } from 'node:path';
import { UserError, findCity, planMeetup, live } from './amap.js';
import { CITIES } from './cities.js';
import * as db from './db.js';

const { AMAP_JS_KEY, AMAP_JS_SECRET, SECURE_COOKIE, PORT = 5180, HOST = '127.0.0.1' } = process.env;
const PUBLIC = fileURLToPath(new URL('./public/', import.meta.url));
const FILES = new Set(['index.html', 'app.js', 'views.js', 'globe-lib.js', 'style.css', 'icon.png', 'manifest.webmanifest']);
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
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

function demoReply(me, friend, body) {
  setTimeout(() => {
    const text = /饭|聚|吃|见/.test(body) ? `好呀，我在${friend.city}，时间你定！` : `收到！我现在在${friend.city}，有空来找我。`;
    try {
      push(me.id, 'message', db.addMessage(friend.id, me.id, `${text}（示例自动回复）`));
    } catch {} // the visitor may have left in the meantime
  }, 900).unref();
}

const routes = {
  'GET /api/config': () => ({ live, jsKey: AMAP_JS_KEY && AMAP_JS_SECRET ? AMAP_JS_KEY : null }),
  'GET /api/circle': ({ url, ip }) => {
    limit(`code:${ip}`, 20, 60);
    const circle = db.circleByCode(field(url.searchParams.get('code'), 20).toUpperCase());
    if (!circle) throw new UserError('邀请码不对，请向同学确认。');
    return { name: circle.name };
  },
  'POST /api/join': async ({ req, res, ip }) => {
    limit(`join:${ip}`, 20, 600);
    const body = await readJson(req);
    const user = await profile(body);
    let circle;
    if (body.mode === 'demo') circle = db.createDemoCircle();
    else if (body.mode === 'create') {
      const name = field(body.circle, 30);
      if (!name) throw new UserError('请填写班级名称。');
      circle = db.createCircle(name);
    } else circle = db.circleByCode(field(body.code, 20).toUpperCase());
    if (!circle) throw new UserError('邀请码不对，请向同学确认。');
    const { token } = db.addUser(circle.id, user);
    res.setHeader('set-cookie', cookie(token, YEAR));
    announce(circle.id);
    return {};
  },
  'GET /api/me': ({ me }) => {
    const { circle, circleName, code, circleDemo, ...self } = me;
    return { me: self, circle: { name: circleName, code: circleDemo ? null : code, demo: !!circleDemo }, members: db.members(circle) };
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
  'GET /api/messages': ({ me, url }) => {
    const friend = db.member(me.circle, Number(url.searchParams.get('with')));
    if (!friend) throw new UserError('没有找到这位同学。');
    return db.chat(me.id, friend.id);
  },
  'POST /api/messages': async ({ me, req }) => {
    limit(`msg:${me.id}`, 30, 60);
    const body = await readJson(req);
    const friend = db.member(me.circle, Number(body.to));
    const text = field(body.body, 1000);
    if (!friend || friend.id === me.id) throw new UserError('没有找到这位同学。');
    if (!text) throw new UserError('消息不能为空。');
    const message = db.addMessage(me.id, friend.id, text);
    push(me.id, 'message', message);
    push(friend.id, 'message', message);
    if (friend.demo) demoReply(me, friend, text);
    return message;
  },
  'POST /api/meet': async ({ me, req }) => {
    const body = await readJson(req);
    const starts = (Array.isArray(body.starts) ? body.starts : []).map((s) => field(s, 40)).filter(Boolean);
    const city = field(body.city, 30);
    if (!city) throw new UserError('请填写城市。');
    if (starts.length < 2 || starts.length > 5) throw new UserError('请填写 2 到 5 个出发地。');
    limit(`meet:${me.id}`, 5, 60);
    limit('meet:all', 200, 86400);
    return planMeetup({ city, starts, keyword: field(body.keyword, 20) });
  },
};
const OPEN = new Set(['GET /api/config', 'GET /api/circle', 'POST /api/join']);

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
      const me = db.userByToken(/(?:^|;\s*)token=([0-9a-f]{64})/.exec(req.headers.cookie ?? '')?.[1]);
      if (key === 'GET /api/events' && me) return openStream(me, req, res);
      if (!Object.hasOwn(routes, key)) return json(res, me ? 404 : 401, { error: '没有这个接口' });
      if (!me && !OPEN.has(key)) return json(res, 401, { error: '请先加入班级。' });
      return json(res, 200, await routes[key]({ req, res, url, me, ip: req.socket.remoteAddress }));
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
