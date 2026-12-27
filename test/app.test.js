import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

// A stand-in for Amap: station B is fairer than station A, although A has the smaller total.
const calls = [];
const fake = createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const q = url.searchParams;
  calls.push(url.pathname);
  let body = { status: '1' };
  if (url.pathname === '/v5/place/text') body.pois = q.get('keywords') === '不存在' ? [] : [{ name: q.get('keywords'), location: q.get('keywords') === '甲' ? '121.40,31.20' : '121.50,31.20' }];
  else if (url.pathname === '/v3/geocode/geo') body.geocodes = q.get('address').startsWith('绍兴') ? [{ city: '绍兴市', province: '浙江省', location: q.get('address') === '绍兴市' ? '120.58,30.03' : '120.99,30.99' }] : [];
  else if (url.pathname === '/v3/distance') body.results = (q.get('destination').startsWith('121.440') ? [300, 1800] : [1200, 1200]).map((duration) => ({ duration: String(duration) }));
  else if (q.get('types') === '150500') body.pois = [{ name: 'A(地铁站)', location: '121.44,31.20' }, { name: 'A(地铁站)1口', location: '121.44,31.20' }, { name: 'B(地铁站)', location: '121.45,31.20' }];
  else body.pois = [{ name: '低分', location: '121.45,31.20', distance: '10', address: [], business: { rating: '3.9', cost: [] } }, { name: '高分', location: '121.45,31.20', distance: '90', address: '路', business: { rating: '4.8', cost: '88' } }];
  res.end(JSON.stringify(body));
});
let server, base;
const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${s.address().port}`)));
before(async () => {
  process.env.AMAP_BASE = await listen(fake);
  process.env.AMAP_WEB_KEY = 'test';
  process.env.DB_FILE = ':memory:';
  ({ server } = await import('../src/server.js'));
  base = await listen(server);
});
after(() => { for (const s of [server, fake]) { s.close(); s.closeAllConnections(); } });

async function call(cookie, path, body, method = body ? 'POST' : 'GET') {
  const res = await fetch(`${base}/api/${path}`, { method, headers: { ...(cookie && { cookie }), ...(body && { 'content-type': 'application/json' }) }, body: body && JSON.stringify(body) });
  return { status: res.status, data: await res.json(), cookie: res.headers.get('set-cookie')?.split(';')[0] };
}
const join = async (body) => (await call(null, 'join', { name: '小明', city: '上海', ...body })).cookie;

test('classmates in one circle can chat, outsiders cannot', async () => {
  const a = await join({ mode: 'create', circle: '一班' });
  const { code } = (await call(a, 'me')).data.circle;
  const b = await join({ mode: 'code', code: code.toLowerCase(), name: '小红', city: '杭州市' });
  const c = await join({ mode: 'create', circle: '二班' });
  const list = (await call(a, 'me')).data.members;
  assert.deepEqual(list.map((m) => m.city), ['上海', '杭州']);
  assert.ok(!('token' in list[0]));
  const [idA, idB] = list.map((m) => m.id);
  assert.equal((await call(a, 'messages', { to: idB, body: '你好' })).status, 200);
  assert.equal((await call(b, `messages?with=${idA}`)).data[0].body, '你好');
  assert.equal((await call(c, 'messages', { to: idB, body: 'x' })).status, 400);
  assert.equal((await call(c, `messages?with=${idA}`)).status, 400);
  assert.equal((await call(b, 'me', null, 'DELETE')).status, 200);
  assert.equal((await call(b, 'me')).status, 401);
  assert.equal((await call(a, 'me')).data.members.length, 1);
});

test('messages arrive over the event stream', async () => {
  const a = await join({ mode: 'demo' });
  const friend = (await call(a, 'me')).data.members[0];
  const stream = await fetch(`${base}/api/events`, { headers: { cookie: a } });
  const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
  await call(a, 'messages', { to: friend.id, body: '一起吃饭' });
  let seen = '';
  while (!seen.includes('自动回复')) seen += (await reader.read()).value;
  await reader.cancel();
});

test('requests without a login and bad input are refused', async () => {
  for (const path of ['me', 'messages?with=1', 'events']) assert.equal((await call(null, path)).status, 401);
  assert.equal((await call(null, 'join', { mode: 'code', code: 'NOPE', name: 'x', city: '上海' })).status, 400);
  assert.equal((await call(null, 'join', { mode: 'demo', name: 'x', city: '上海', avatar: 'data:image/svg+xml;base64,AAAA' })).status, 400);
  assert.equal((await call(null, 'join', { mode: 'demo', name: 'x', city: '火星' })).status, 400);
  assert.equal((await fetch(`${base}/..%2f.env`)).status, 404);
  assert.equal((await fetch(`${base}/server.js`)).status, 404);
});

test('an address is stored only as its city centre', async () => {
  const a = await join({ mode: 'demo', city: '绍兴某小区3号' });
  const { me } = (await call(a, 'me')).data;
  assert.deepEqual([me.city, me.lng, me.lat], ['绍兴', 120.58, 30.03]);
});

test('meet-up picks the fairest station and sorts restaurants by rating', async () => {
  const a = await join({ mode: 'demo' });
  const { status, data } = await call(a, 'meet', { city: '上海', starts: ['甲', '乙'] });
  assert.equal(status, 200);
  assert.equal(data.hub.name, 'B');
  assert.deepEqual(data.hub.minutes, [20, 20]);
  assert.deepEqual(data.places.map((p) => p.name), ['高分', '低分']);
  assert.equal(calls.filter((c) => c === '/v3/distance').length, 2);
  assert.equal((await call(a, 'meet', { city: '上海', starts: ['甲'] })).status, 400);
  assert.match((await call(a, 'meet', { city: '上海', starts: ['甲', '不存在'] })).data.error, /不存在/);
});
