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
  else if (url.pathname === '/v3/direction/driving') body.route = { paths: [{ distance: '5200', duration: '900', steps: [{ polyline: '121.40,31.20;121.41,31.21' }] }] };
  else if (url.pathname === '/v3/direction/transit/integrated') body.route = { transits: q.get('city') === '无公交' ? [] : [{ duration: '9000', segments: [] }, { duration: '1500', segments: [
    { walking: { distance: '300', steps: [{ polyline: '121.40,31.20;121.41,31.20' }] }, bus: { buslines: [{ name: '地铁10号线(基隆路--虹桥火车站)', type: '地铁线路', polyline: '121.41,31.20;121.45,31.20', departure_stop: { name: '甲站' }, arrival_stop: { name: '乙站' } }] } },
    { walking: [], bus: { buslines: [] } }] }] };
  else if (q.get('types') === '150500') body.pois = [{ name: 'A(地铁站)', location: '121.44,31.20' }, { name: 'A(地铁站)1口', location: '121.44,31.20' }, { name: 'B(地铁站)', location: '121.45,31.20' }];
  else body.pois = [{ name: '低分', location: '121.45,31.20', distance: '10', address: [], business: { rating: '3.9', cost: [] } }, { name: '高分', location: '121.45,31.20', distance: '90', address: '路', business: { rating: '4.8', cost: '88' } }];
  res.end(JSON.stringify(body));
});
// A stand-in model: asks for a meeting place, then names one result.
const prompts = [];
const model = createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const { messages } = JSON.parse(raw);
  prompts.push({ messages, auth: req.headers.authorization });
  const last = messages.at(-1);
  const message = last.role === 'tool' ? { role: 'assistant', content: last.content.includes('error') ? '没有查到。' : '推荐高分，评分最高。' }
    : last.content.includes('坏') ? null
      : { role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'find_meeting_place', arguments: JSON.stringify({ city: '上海', starts: last.content.includes('缺') ? ['甲'] : ['甲', '乙'], keyword: '羽毛球馆' }) } }] };
  res.end(JSON.stringify({ choices: message ? [{ message }] : [] }));
});
let server, base;
const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${s.address().port}`)));
before(async () => {
  process.env.AMAP_BASE = await listen(fake);
  Object.assign(process.env, { LLM_BASE_URL: await listen(model), LLM_API_KEY: 'secret', LLM_MODEL: 'm' });
  process.env.AMAP_WEB_KEY = 'test';
  process.env.DB_FILE = ':memory:';
  ({ server } = await import('../src/server.js'));
  base = await listen(server);
});
after(() => { for (const s of [server, fake, model]) { s.close(); s.closeAllConnections(); } });

async function call(cookie, path, body, method = body ? 'POST' : 'GET') {
  const res = await fetch(`${base}/api/${path}`, { method, headers: { ...(cookie && { cookie }), ...(body && { 'content-type': 'application/json' }) }, body: body && JSON.stringify(body) });
  return { status: res.status, data: await res.json(), cookie: res.headers.get('set-cookie')?.split(';')[0] };
}
let count = 0;
const join = async ({ mode, ...body }) => (mode === 'demo'
  ? (await call(null, 'login', { login: 'demo', password: 'demo1234' })).cookie
  : (await call(null, 'join', { mode, name: '小明', city: '上海', login: `user_${++count}`, password: 'long-enough', ...body })).cookie);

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
  const friend = (await call(a, 'me')).data.members.find((m) => m.demo);
  const stream = await fetch(`${base}/api/events`, { headers: { cookie: a } });
  const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
  await call(a, 'messages', { to: friend.id, body: '一起吃饭' });
  let seen = '';
  while (!seen.includes('自动回复')) seen += (await reader.read()).value;
  await reader.cancel();
});

test('requests without a login and bad input are refused', async () => {
  for (const path of ['me', 'messages?with=1', 'events']) assert.equal((await call(null, path)).status, 401);
  assert.equal((await call(null, 'join', { mode: 'code', code: 'NOPE', name: 'x', city: '上海', login: 'bad_1', password: 'long-enough' })).status, 400);
  assert.equal((await call(null, 'join', { mode: 'create', circle: 'x', login: 'bad_1', password: 'long-enough', name: 'x', city: '上海', avatar: 'data:image/svg+xml;base64,AAAA' })).status, 400);
  assert.equal((await call(null, 'join', { mode: 'create', circle: 'x', login: 'bad_1', password: 'long-enough', name: 'x', city: '火星' })).status, 400);
  assert.equal((await fetch(`${base}/..%2f.env`)).status, 404);
  assert.equal((await fetch(`${base}/server.js`)).status, 404);
});

test('an address is stored only as its city centre', async () => {
  const a = await join({ mode: 'create', circle: '绍兴班', city: '绍兴某小区3号' });
  const { me } = (await call(a, 'me')).data;
  assert.deepEqual([me.city, me.lng, me.lat], ['绍兴', 120.58, 30.03]);
});

test('meet-up picks the fairest station and sorts restaurants by rating', async () => {
  const a = await join({ mode: 'demo' });
  const { status, data } = await call(a, 'meet', { city: '上海', starts: ['甲', '乙'], mode: 'driving' });
  assert.equal(status, 200);
  assert.equal(data.hub.name, 'B');
  assert.deepEqual(data.hub.minutes, [20, 20]);
  assert.deepEqual(data.places.map((p) => p.name), ['高分', '低分']);
  assert.equal(calls.filter((c) => c === '/v3/distance').length, 2); // no second search when trips are equal
  const transit = (await call(a, 'meet', { city: '上海', starts: ['甲', '乙'] })).data;
  assert.equal(transit.mode, 'transit');
  assert.deepEqual(transit.hub.minutes, [25, 25]);
  assert.equal((await call(a, 'meet', { city: '上海', starts: ['甲'] })).status, 400);
  assert.match((await call(a, 'meet', { city: '上海', starts: ['甲', '不存在'] })).data.error, /不存在/);
});

test('groups: members chat and share places, others are kept out', async () => {
  const a = await join({ mode: 'create', circle: '群测试' });
  const { code } = (await call(a, 'me')).data.circle;
  const b = await join({ mode: 'code', code, name: '小红' });
  const c = await join({ mode: 'code', code, name: '小刚' });
  const x = await join({ mode: 'create', circle: '别的班' });
  const outsider = (await call(x, 'me')).data.me.id;
  const [idA, idB, idC] = (await call(a, 'me')).data.members.map((m) => m.id);
  assert.equal((await call(a, 'groups', { name: '空群', members: [outsider, idA] })).status, 400);
  const { id } = (await call(a, 'groups', { name: '聚餐', members: [idB, outsider] })).data;
  assert.deepEqual((await call(b, 'me')).data.groups, [{ id, name: '聚餐', members: [idA, idB] }]);
  const place = { name: '饭店', address: '路 1 号', city: '上海', lng: 121.4, lat: 31.2, extra: 'dropped' };
  assert.equal((await call(a, 'messages', { group: id, body: '这里？', place })).status, 200);
  assert.equal((await call(a, 'messages', { group: id, body: 'x', place: { name: 'x', lng: 999, lat: 0 } })).status, 400);
  const seen = (await call(b, `messages?group=${id}`)).data;
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].places, [{ name: '饭店', address: '路 1 号', city: '上海', lng: 121.4, lat: 31.2 }]);
  for (const other of [c, x]) {
    assert.equal((await call(other, `messages?group=${id}`)).status, 400);
    assert.equal((await call(other, 'messages', { group: id, body: 'x' })).status, 400);
    assert.equal((await call(other, 'groups/add', { group: id, members: [idC] })).status, 400);
  }
  await call(b, 'groups/add', { group: id, members: [idC] });
  await call(c, 'messages', { group: id, body: '来了' });
  await call(b, 'messages', { to: idA, body: '私聊' });
  assert.deepEqual((await call(a, 'chats')).data.map((m) => m.body), ['私聊', '来了']);
  assert.deepEqual((await call(c, 'chats')).data.map((m) => m.body), ['来了']);
  await call(b, 'groups/leave', { group: id });
  assert.equal((await call(b, `messages?group=${id}`)).status, 400);
});

test('routes: transit lists lines and stops, driving and errors work', async () => {
  const a = await join({ mode: 'demo' });
  const to = { lng: 121.45, lat: 31.2 };
  const transit = (await call(a, 'route', { city: '上海', from: '甲', to, mode: 'transit' })).data;
  assert.equal(transit.minutes, 25);
  assert.equal(transit.summary, '乘地铁10号线');
  assert.deepEqual(transit.parts.map((p) => p.kind), ['walk', 'metro']);
  assert.deepEqual(transit.steps, ['步行 300 米', '地铁10号线，甲站上车，乙站下车']);
  const drive = (await call(a, 'route', { city: '上海', from: { name: '甲', lng: 121.4, lat: 31.2 }, to, mode: 'driving' })).data;
  assert.equal(drive.summary, '驾车，5.2 公里');
  assert.equal((await call(a, 'route', { city: '无公交', from: '甲', to, mode: 'transit' })).status, 400);
  assert.equal((await call(a, 'route', { city: '上海', from: '甲', to, mode: '../x' })).status, 400);
  assert.equal((await call(null, 'route', { city: '上海', from: '甲', to, mode: 'driving' })).status, 401);
});

test('assistant: calls Amap, shows only the places it names, and survives failures', async () => {
  const a = await join({ mode: 'demo' });
  const say = async (content) => (await call(a, 'ask', { messages: [{ role: 'system', content: 'ignored role' }, { role: 'user', content }] })).data;
  const good = await say('找羽毛球馆');
  assert.equal(good.body, '推荐高分，评分最高。');
  assert.deepEqual(good.places.map((p) => [p.name, p.city]), [['高分', '上海']]);
  assert.equal(prompts.at(-1).auth, 'Bearer secret');
  assert.equal(prompts.at(-1).messages.filter((m) => m.role === 'system').length, 1);
  assert.deepEqual(await say('缺一个出发地'), { body: '没有查到。', places: [] });
  assert.match((await say('坏')).body, /稍后再试/);
  assert.equal((await call(a, 'ask', { messages: [] })).status, 400);
  assert.equal((await call(null, 'ask', { messages: [{ role: 'user', content: 'x' }] })).status, 401);
});

test('assistant answers in a group when mentioned', async () => {
  const a = await join({ mode: 'demo' });
  const [group] = (await call(a, 'me')).data.groups;
  await call(a, 'messages', { group: group.id, body: '@AI 找个打球的地方' });
  let last;
  for (let i = 0; i < 60 && !last?.ai; i++) {
    await new Promise((r) => setTimeout(r, 100));
    last = (await call(a, `messages?group=${group.id}`)).data.at(-1);
  }
  assert.equal(last.ai, 1);
  assert.equal(last.places[0].name, '高分');
});

test('without a model, simple requests still work', async () => {
  const { simple } = await import('../src/assistant.js');
  const say = (...texts) => simple(texts.map((content) => ({ role: 'user', content })), '上海');
  assert.match((await say('你好')).body, /想找什么/);
  assert.match((await say('想打羽毛球')).body, /从哪里出发/);
  const both = await say('想打羽毛球', '从甲、乙出发');
  assert.match(both.body, /A附近见面/);
  assert.equal(both.places.length, 2);
  assert.equal((await say('五角场附近的桌游')).places.length, 2);
});

test('login: accounts, wrong passwords, sign-out and password change', async () => {
  const mine = { login: 'Anna_1', password: 'first-password' };
  const a = await join({ mode: 'create', circle: '登录班', ...mine });
  const { me } = (await call(a, 'me')).data;
  assert.equal(me.login, 'anna_1');
  assert.ok(!('password' in me));
  assert.ok((await call(a, 'me')).data.members.every((m) => !('login' in m) && !('password' in m)));
  const again = { mode: 'create', circle: 'x', name: 'x', city: '上海' };
  assert.match((await call(null, 'join', { ...again, ...mine })).data.error, /有人用了/);
  assert.match((await call(null, 'join', { ...again, login: 'demo', password: 'long-enough' })).data.error, /有人用了/);
  assert.equal((await call(null, 'join', { ...again, login: 'anna_2', password: 'short' })).status, 400);
  assert.equal((await call(null, 'login', { ...mine, password: 'wrong' })).status, 400);
  assert.equal((await call(null, 'login', { login: 'nobody', password: 'wrong' })).status, 400);
  assert.equal((await call(null, 'login', { login: 'demo', password: 'wrong' })).status, 400);
  const b = (await call(null, 'login', mine)).cookie; // a second device
  assert.equal((await call(b, 'me')).data.me.id, me.id);
  assert.equal((await call(a, 'me')).status, 200);
  assert.equal((await call(b, 'password', { password: 'wrong', next: 'second-password' })).status, 400);
  assert.equal((await call(b, 'password', { password: mine.password, next: 'second-password' })).status, 200);
  assert.equal((await call(a, 'me')).status, 401);
  assert.equal((await call(null, 'login', mine)).status, 400);
  await call(b, 'logout', {});
  assert.equal((await call(b, 'me')).status, 401);
  assert.equal((await call(null, 'login', { ...mine, password: 'second-password' })).status, 200);
});

test('the demo account opens a private, filled-in class with unread messages', async () => {
  const [a, b] = [await join({ mode: 'demo' }), await join({ mode: 'demo' })];
  const { data } = await call(a, 'me');
  assert.equal(data.members.length, 25);
  assert.equal(data.groups.length, 3);
  assert.ok(data.members.every((m) => m.city && m.lng));
  assert.equal(Object.values(data.unread).reduce((x, y) => x + y), 5);
  const chats = (await call(a, 'chats')).data;
  assert.equal(chats.length, 8);
  assert.ok(chats.every((m, i) => !i || m.at <= chats[i - 1].at));
  const group = chats.find((m) => m.grp).grp;
  const last = (await call(a, `messages?group=${group}`)).data.at(-1);
  await call(a, 'read', { chat: `g${group}`, message: last.id });
  assert.ok(!(`g${group}` in (await call(a, 'me')).data.unread));
  assert.equal((await call(b, 'read', { chat: `g${group}`, message: last.id })).status, 400);
  assert.equal(Object.values((await call(b, 'me')).data.unread).reduce((x, y) => x + y), 5);
  assert.equal((await call(a, 'password', { password: 'demo1234', next: 'another-one' })).status, 400);
});
