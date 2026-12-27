import { globeView, amapView } from '/views.js';

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c != null));
  return node;
};
async function api(path, body, method = body ? 'POST' : 'GET') {
  const res = await fetch(`/api/${path}`, { method, ...(body && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || '网络不通，请重试。'), { status: res.status });
  return data;
}

const COLORS = ['#a8472f', '#2f6f8f', '#5b7a35', '#8a5a9c', '#b07518', '#3b5f9e', '#9b3f63', '#2f7d6b'];
const state = { me: null, circle: null, members: [], unread: new Map(), chat: null, view: 'globe' };
let globe, amap, amapLoading, events, config;
let backTo = null;

function face(user, big) {
  const node = el('span', { className: `face${big ? ' big' : ''}` });
  if (user.avatar) node.style.backgroundImage = `url("${user.avatar}")`;
  else {
    node.textContent = [...user.name].at(-1);
    node.style.backgroundColor = COLORS[user.id % COLORS.length];
  }
  node.setAttribute('aria-hidden', 'true');
  return node;
}

let toastTimer;
function toast(text) {
  $('toast').textContent = text;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 4000);
}

// ---------- pins ----------
const current = () => (state.view === 'amap' && amap ? amap : globe);

function placePins() {
  if (!state.me) return;
  const cities = new Map();
  for (const m of state.members) {
    if (!cities.has(m.city)) cities.set(m.city, { lng: m.lng, lat: m.lat, people: [] });
    cities.get(m.city).people.push(m);
  }
  const groups = [];
  for (const [name, city] of [...cities].sort((a, b) => b[1].people.length - a[1].people.length)) {
    const at = current().project(city);
    if (!at) continue;
    const near = groups.find((g) => Math.abs(g.at[0] - at[0]) < 84 && Math.abs(g.at[1] - at[1]) < 58);
    if (near) {
      near.names.push(name);
      near.people.push(...city.people);
    } else groups.push({ at, city, names: [name], people: [...city.people] });
  }
  const focused = document.activeElement?.dataset?.pin;
  $('pins').replaceChildren(...groups.map((g) => {
    const unread = g.people.reduce((n, p) => n + (state.unread.get(p.id) ?? 0), 0);
    const label = g.names.length === 1 ? `${g.names[0]} ${g.people.length}人` : `${g.names[0]}等${g.names.length}地 ${g.people.length}人`;
    const pin = el('button', { className: 'pin', type: 'button' },
      el('span', { className: 'stack' }, ...g.people.slice(0, 3).map((p) => face(p))),
      el('span', { className: 'label', textContent: unread ? `${label}，${unread} 条新消息` : label }));
    pin.dataset.pin = g.names[0];
    pin.style.transform = `translate(${g.at[0]}px, ${g.at[1]}px) translate(-50%, -20px)`;
    pin.onclick = () => (g.names.length > 1 ? current().focus(g.city, 2.2) : openCity(g.names[0]));
    return pin;
  }));
  if (focused) [...$('pins').children].find((p) => p.dataset.pin === focused)?.focus();
}

async function showAmap() {
  if (!config.jsKey) return toast('还没有配置高德地图 Key，先用地球查看。');
  $('amap').hidden = false;
  try {
    amapLoading ??= amapView('amap', config.jsKey, placePins);
    amap = await amapLoading;
  } catch (err) {
    console.error(err);
    amapLoading = null;
    $('amap').hidden = true;
    toast('高德地图加载失败，请稍后重试。');
    return;
  }
  state.view = 'amap';
  $('globe').hidden = true;
  $('toggle').textContent = '地球';
  placePins();
}
function showGlobe() {
  state.view = 'globe';
  $('amap').hidden = true;
  $('globe').hidden = false;
  $('toggle').textContent = '地图';
  globe.redraw();
}

// ---------- sheet ----------
function sheet(title, nodes, { back = null, locked = false, chat = null } = {}) {
  state.chat = chat;
  backTo = back;
  $('sheet-title').textContent = title;
  $('content').className = chat ? 'chatting' : '';
  $('content').replaceChildren(...nodes.filter((n) => n != null));
  $('content').scrollTop = 0;
  $('back').hidden = !back;
  $('close').hidden = locked;
  $('sheet').hidden = false;
  $('sheet-title').focus({ preventScroll: true });
}
const closeSheet = () => { $('sheet').hidden = true; state.chat = null; };
$('close').onclick = closeSheet;
$('back').onclick = () => backTo?.();
addEventListener('keydown', (e) => { if (e.key === 'Escape' && state.me) closeSheet(); });

const button = (textContent, onclick, className = '') => el('button', { type: 'button', textContent, onclick, className });

function personRow(m, back) {
  const n = state.unread.get(m.id);
  const row = el('button', { type: 'button', className: 'person' }, face(m),
    el('div', {}, m.id === state.me.id ? `${m.name}（我）` : m.name, el('small', { textContent: [m.city, m.bio].filter(Boolean).join('，') })),
    n ? el('span', { className: 'unread', textContent: n }) : null);
  row.onclick = () => openPerson(m.id, back);
  return row;
}

function openCity(city) {
  const people = state.members.filter((m) => m.city === city);
  if (!people.length) return closeSheet();
  const inChina = !people[0].abroad;
  sheet(`${city}，${people.length} 位同学`, [
    el('div', {}, ...people.map((m) => personRow(m, () => openCity(city)))),
    inChina ? el('div', { className: 'actions' },
      button('在这里约饭', () => openPlan(city)),
      config.jsKey ? button('看高德地图', async () => { await showAmap(); if (amap) amap.focus(people[0], 2 ** 6); }, 'second') : null) : null,
  ]);
}

function openEveryone() {
  const list = [...state.members].sort((a, b) => (state.unread.get(b.id) ?? 0) - (state.unread.get(a.id) ?? 0) || a.city.localeCompare(b.city, 'zh'));
  sheet(`全部同学，${list.length} 人`, [el('div', {}, ...list.map((m) => personRow(m, openEveryone)))]);
}

function openPerson(id, back) {
  const m = state.members.find((x) => x.id === id);
  if (!m) return closeSheet();
  if (id === state.me.id) return openMine();
  sheet(m.name, [
    el('div', { className: 'card' }, face(m, true), el('div', {}, el('strong', { textContent: m.city }), el('p', { textContent: m.bio || '还没有写介绍' }))),
    m.demo ? el('p', { className: 'hint', textContent: '这是虚构的示例同学，会自动回复。' }) : null,
    el('div', { className: 'actions' }, button('发消息', () => openChat(id, () => openPerson(id, back))), m.abroad ? null : button('约饭', () => openPlan(m.city, id), 'second')),
  ], { back });
}

// ---------- chat ----------
const bubble = (msg) => el('div', { className: `msg${msg.sender === state.me.id ? ' me' : ''}`, textContent: msg.body });
let log;
function addBubble(msg) {
  if (log.querySelector(`[data-id="${msg.id}"]`)) return;
  const node = bubble(msg);
  node.dataset.id = msg.id;
  log.querySelector('.hint')?.remove();
  log.append(node);
  log.scrollTop = log.scrollHeight;
}
async function openChat(id, back, draft = '') {
  const m = state.members.find((x) => x.id === id);
  if (!m) return;
  log = el('div', { className: 'log', tabIndex: 0 });
  log.setAttribute('aria-live', 'polite');
  const input = el('input', { maxLength: 1000, autocomplete: 'off', value: draft, placeholder: `给${m.name}发消息` });
  input.setAttribute('aria-label', '消息');
  const send = el('button', { textContent: '发送' });
  const form = el('form', { className: 'send' }, input, send);
  form.onsubmit = async (e) => {
    e.preventDefault();
    const body = input.value.trim();
    if (!body) return;
    send.disabled = true;
    try {
      const msg = await api('messages', { to: id, body });
      input.value = '';
      if (state.chat === id) addBubble(msg);
    } catch (err) { toast(err.message); }
    send.disabled = false;
    input.focus();
  };
  sheet(m.name, [log, form], { back, chat: id });
  state.unread.delete(id);
  placePins();
  try {
    const list = await api(`messages?with=${id}`);
    if (state.chat !== id) return;
    if (!list.length) log.append(el('p', { className: 'hint', textContent: `还没有消息，跟${m.name}打个招呼吧。` }));
    list.forEach(addBubble);
  } catch (err) { toast(err.message); }
  input.focus();
}

// ---------- meet up ----------
function openPlan(city = state.me.city, friend = null) {
  const cityInput = el('input', { name: 'city', required: true, maxLength: 30, value: city });
  const starts = el('div', { className: 'log-free' });
  const addStart = (label) => {
    const input = el('input', { name: 'start', maxLength: 40, placeholder: '如：人民广场' });
    starts.append(el('label', {}, label, input));
  };
  starts.style.cssText = 'display:grid;gap:10px';
  addStart('我从哪里出发');
  addStart(friend ? `${state.members.find((m) => m.id === friend)?.name}从哪里出发` : '同学从哪里出发');
  const more = button('再加一位', () => {
    addStart('另一位同学从哪里出发');
    if (starts.children.length >= 5) more.hidden = true;
  }, 'second');
  const go = el('button', { textContent: '找公平的聚会点' });
  const error = el('p', { className: 'error', role: 'alert' });
  const result = el('div');
  const form = el('form', {}, el('label', {}, '城市', cityInput), starts, more,
    el('label', {}, '想吃什么（选填）', el('input', { name: 'keyword', maxLength: 20, placeholder: '如：火锅' })), go, error);
  form.onsubmit = async (e) => {
    e.preventDefault();
    const data = new FormData(form);
    go.disabled = true;
    error.textContent = '';
    go.textContent = '正在比较路程…';
    try {
      const plan = await api('meet', { city: data.get('city'), starts: data.getAll('start'), keyword: data.get('keyword') });
      result.replaceChildren(...planNodes(plan, friend));
      result.scrollIntoView({ block: 'start' });
      if (config.jsKey) { await showAmap(); amap?.showMeetup(plan); }
    } catch (err) { error.textContent = err.message; }
    go.disabled = false;
    go.textContent = '找公平的聚会点';
  };
  sheet('约饭', [el('p', { className: 'hint', textContent: '填写每个人的出发地，会选出让最远的人路程最短的地方。出发地不会被保存。' }), form, result]);
}

function planNodes({ hub, from, places }, friend) {
  return [
    el('h3', { textContent: `在${hub.name}见面` }),
    ...from.map((p, i) => el('p', { textContent: `${p.name}出发，驾车约 ${hub.minutes[i]} 分钟` })),
    places.length ? null : el('p', { className: 'hint', textContent: '附近 800 米没有查到合适的餐厅，换个口味试试。' }),
    ...places.map((p) => el('div', { className: 'place' },
      el('strong', { textContent: p.name }),
      el('span', { className: 'hint', textContent: [p.rating && `${p.rating} 分`, p.cost && `人均 ${Math.round(p.cost)} 元`, `距${hub.name} ${p.distance} 米`].filter(Boolean).join('，') }),
      el('span', { className: 'hint', textContent: p.address }),
      el('div', { className: 'actions' }, button('发给同学', () => share(p, friend), 'second'),
        el('a', { href: `https://uri.amap.com/marker?position=${p.lng},${p.lat}&name=${encodeURIComponent(p.name)}`, target: '_blank', rel: 'noopener', textContent: '在高德打开' })))),
  ].filter(Boolean);
}
function share(place, friend) {
  const draft = `一起去${place.name}吃饭吗？地址：${place.address || '见高德地图'}`;
  if (friend) return openChat(friend, null, draft);
  const others = state.members.filter((m) => m.id !== state.me.id);
  sheet('发给谁', [el('div', {}, ...others.map((m) => {
    const row = personRow(m);
    row.onclick = () => openChat(m.id, null, draft);
    return row;
  }))]);
}

// ---------- profile ----------
async function shrink(file) {
  const image = await createImageBitmap(file);
  const side = Math.min(image.width, image.height);
  const canvas = el('canvas', { width: 160, height: 160 });
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, 160, 160);
  ctx.drawImage(image, (image.width - side) / 2, (image.height - side) / 2, side, side, 0, 0, 160, 160);
  return canvas.toDataURL('image/jpeg', 0.85);
}

function profileForm({ user = {}, submit, extra = [], done }) {
  let avatar = user.avatar ?? '';
  const file = el('input', { type: 'file', accept: 'image/*' });
  file.onchange = async () => {
    try { if (file.files[0]) avatar = await shrink(file.files[0]); } catch { file.value = ''; toast('这张图片打不开，请换一张。'); }
  };
  const go = el('button', { textContent: submit });
  const error = el('p', { className: 'error', role: 'alert' });
  const form = el('form', {}, ...extra,
    el('label', {}, '名字', el('input', { name: 'name', required: true, maxLength: 20, value: user.name ?? '', autocomplete: 'nickname' })),
    el('label', {}, '所在城市', el('input', { name: 'city', required: true, maxLength: 30, value: user.city ?? '', placeholder: '如：杭州' }), el('small', { className: 'hint', textContent: '只显示到城市，不会显示你的具体位置。' })),
    el('label', {}, '一句话介绍（选填）', el('input', { name: 'bio', maxLength: 80, value: user.bio ?? '' })),
    el('label', {}, '头像（选填）', file), error, go);
  form.onsubmit = async (e) => {
    e.preventDefault();
    go.disabled = true;
    error.textContent = '';
    try { await done({ ...Object.fromEntries(new FormData(form)), avatar }); } catch (err) { error.textContent = err.message; }
    go.disabled = false;
  };
  return form;
}

function openMine() {
  const { circle, me } = state;
  const invite = `${location.origin}/?code=${circle.code}`;
  sheet('我的资料', [
    circle.code ? el('div', { className: 'actions' }, button('复制邀请链接', async () => {
      try { await navigator.clipboard.writeText(invite); toast('已复制，发给同学就能加入。'); } catch { toast(`邀请码：${circle.code}`); }
    }), el('p', { className: 'hint', textContent: `邀请码 ${circle.code}` })) : el('p', { className: 'hint', textContent: '你在示例班级里，这里的同学都是虚构的。' }),
    profileForm({ user: me, submit: '保存', done: async (body) => { await api('me', body); await refresh(); closeSheet(); toast('已保存。'); } }),
    button(circle.demo ? '退出示例，创建自己的班级' : '退出班级并删除我的资料和消息', async () => {
      if (!circle.demo && !confirm('确定退出吗？你的资料和聊天记录会被删除，不能恢复。')) return;
      try { await api('me', null, 'DELETE'); location.href = '/'; } catch (err) { toast(err.message); }
    }, 'danger'),
  ]);
}

function openWelcome(mode = 'demo') {
  const code = new URLSearchParams(location.search).get('code') ?? '';
  if (code && mode === 'demo') mode = 'code';
  const tab = (id, label) => {
    const b = button(label, () => { history.replaceState(null, '', '/'); openWelcome(id); });
    b.setAttribute('aria-pressed', mode === id);
    return b;
  };
  const extra = {
    demo: [el('p', { className: 'hint', textContent: '进入一个有 12 位虚构同学的班级，看看怎么用。只有你自己能看到。' })],
    create: [el('label', {}, '班级名称', el('input', { name: 'circle', required: true, maxLength: 30, placeholder: '如：高三 2 班' }))],
    code: [el('label', {}, '邀请码', el('input', { name: 'code', required: true, maxLength: 20, value: code, autocapitalize: 'characters' }))],
  }[mode];
  sheet('同学们现在都在哪里？', [
    el('div', { className: 'tabs' }, tab('demo', '先体验'), tab('create', '创建班级'), tab('code', '加入班级')),
    profileForm({ submit: { demo: '进入示例班级', create: '创建班级', code: '加入班级' }[mode], extra, done: async (body) => {
      await api('join', { ...body, mode });
      history.replaceState(null, '', '/');
      await enter();
    } }),
  ], { locked: true });
}

// ---------- start ----------
async function refresh() {
  Object.assign(state, await api('me'));
  $('circle').textContent = state.circle.name;
  $('count').textContent = `${state.members.length} 位同学，${new Set(state.members.map((m) => m.city)).size} 座城市`;
  $('mine').replaceChildren(face(state.me));
  $('bar').hidden = $('tools').hidden = false;
  placePins();
}
async function enter() {
  await refresh();
  closeSheet();
  globe.focus(state.me, innerWidth < 760 ? 3.2 : 1.7);
  events?.close();
  events = new EventSource('/api/events');
  events.addEventListener('members', () => refresh().catch(() => {}));
  events.addEventListener('message', (e) => {
    if (!e.data) return;
    const msg = JSON.parse(e.data);
    const other = msg.sender === state.me.id ? msg.receiver : msg.sender;
    if (state.chat === other) return addBubble(msg);
    if (msg.sender === state.me.id) return;
    state.unread.set(other, (state.unread.get(other) ?? 0) + 1);
    toast(`${state.members.find((m) => m.id === other)?.name ?? '同学'}：${msg.body}`);
    placePins();
  });
}

$('toggle').onclick = () => (state.view === 'globe' ? showAmap() : showGlobe());
$('everyone').onclick = openEveryone;
$('plan').onclick = () => openPlan(state.me.abroad ? '' : state.me.city);
$('mine').onclick = openMine;

globe = globeView($('globe'), placePins);
config = await api('config');
try {
  await enter();
} catch (err) {
  if (err.status !== 401) toast(err.message);
  openWelcome();
}
