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

const state = { me: null, circle: null, members: [], groups: [], unread: new Map(), chat: null, view: 'globe', tab: 'map' };
let globe, amap, amapLoading, events, config;
let backTo = null;

function face(user, big) {
  const node = el('span', { className: `face${big ? ' big' : ''}` });
  if (user.avatar) node.style.backgroundImage = `url("${user.avatar}")`;
  else {
    node.textContent = [...user.name][0];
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
  const total = [...state.unread.values()].reduce((a, b) => a + b, 0);
  $('badge').textContent = total;
  $('badge').hidden = !total;
  const cities = new Map();
  for (const m of state.members) {
    if (!cities.has(m.city)) cities.set(m.city, { lng: m.lng, lat: m.lat, people: [] });
    cities.get(m.city).people.push(m);
  }
  // Merge cities that touch, then push the rest apart so every label can be read.
  const groups = [];
  for (const [name, city] of [...cities].sort((a, b) => b[1].people.length - a[1].people.length)) {
    const at = current().project(city);
    if (!at) continue;
    const near = groups.find((g) => Math.hypot(g.at[0] - at[0], g.at[1] - at[1]) < 24);
    if (near) {
      near.names.push(name);
      near.people.push(...city.people);
    } else groups.push({ at: [...at], home: at, city, names: [name], people: [...city.people] });
  }
  if (groups.length < 40) {
    for (let round = 0; round < 60; round++) {
      for (const a of groups) {
        for (const b of groups) {
          if (a === b) continue;
          const dx = (b.at[0] - a.at[0]) / 104 || 0.01;
          const dy = (b.at[1] - a.at[1]) / 76 || 0.01;
          const gap = Math.hypot(dx, dy);
          if (gap >= 1) continue;
          const push = (1 - gap) / gap / 4;
          a.at[0] -= dx * push * 104;
          a.at[1] -= dy * push * 76;
          b.at[0] += dx * push * 104;
          b.at[1] += dy * push * 76;
        }
      }
      for (const g of groups) for (const i of [0, 1]) g.at[i] += (g.home[i] - g.at[i]) * 0.04;
    }
  }
  const focused = document.activeElement?.dataset?.pin;
  $('pins').replaceChildren(...groups.map((g) => {
    const unread = g.people.reduce((n, p) => n + (state.unread.get(`u${p.id}`) ?? 0), 0);
    const label = g.names.length === 1 ? `${g.names[0]} ${g.people.length}人` : `${g.names[0]}等${g.names.length}城 ${g.people.length}人`;
    const faces = [...g.people].sort((a, b) => !!b.avatar - !!a.avatar).slice(0, 2).map((p) => face(p));
    const pin = el('button', { className: 'pin', type: 'button' },
      el('span', { className: 'stack' }, ...faces, g.people.length > 2 ? el('b', { textContent: g.people.length }) : null),
      el('span', { className: 'label', textContent: label }));
    if (unread) {
      pin.classList.add('new');
      pin.setAttribute('aria-label', `${label}，${unread} 条新消息`);
    }
    pin.dataset.pin = g.names[0];
    pin.style.transform = `translate(${g.at[0]}px, ${g.at[1]}px) translate(-50%, -24px)`;
    pin.onclick = () => (g.names.length > 1 && current().crowded() ? current().focus(g.city, 2.2) : g.names.length > 1 ? openPeople(g.people) : openCity(g.names[0]));
    return pin;
  }));
  if (focused) [...$('pins').children].find((p) => p.dataset.pin === focused)?.focus();
}

const showMode = () => {
  $('mode-globe').setAttribute('aria-pressed', state.view === 'globe');
  $('mode-amap').setAttribute('aria-pressed', state.view === 'amap');
};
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
  document.body.classList.add('on-map');
  showMode();
  placePins();
}
function showGlobe() {
  state.view = 'globe';
  document.body.classList.remove('on-map');
  amap?.clear();
  $('amap').hidden = true;
  $('globe').hidden = false;
  showMode();
  globe.redraw();
}

// ---------- pages ----------
// On the map tab content opens as a half-height sheet; on the other tabs it fills the screen.
// Chats always fill the screen, and anything that draws on the map (`map: true`) is always a sheet.
function setTab(tab) {
  state.tab = tab;
  for (const id of ['map', 'friends', 'ask', 'chats', 'mine']) {
    if (id === tab) $(`tab-${id}`).setAttribute('aria-current', 'page');
    else $(`tab-${id}`).removeAttribute('aria-current');
  }
}
function sheet(title, nodes, { back = null, locked = false, chat = null, tab = null, map = false } = {}) {
  if (tab || map) setTab(tab ?? 'map');
  state.chat = chat;
  backTo = back;
  const full = !!chat && chat !== 'ai';
  const page = !locked && (full || state.tab !== 'map');
  document.body.classList.toggle('paged', page && !full);
  $('sheet').className = page ? 'page' : '';
  $('sheet-title').textContent = title;
  $('content').className = chat ? 'chatting' : '';
  $('content').replaceChildren(...nodes.filter((n) => n != null));
  $('content').scrollTop = 0;
  $('back').hidden = !back;
  $('close').hidden = locked || page;
  $('sheet').hidden = false;
  $('sheet-title').focus({ preventScroll: true });
}
function closeSheet() {
  $('sheet').hidden = true;
  document.body.classList.remove('paged');
  state.chat = null;
  setTab('map');
}
$('close').onclick = closeSheet;
$('back').onclick = () => backTo?.();
addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || !state.me || $('sheet').hidden) return;
  if (backTo) backTo(); else closeSheet();
});

const button = (textContent, onclick, className = '') => el('button', { type: 'button', textContent, onclick, className });

function personRow(m, back) {
  const n = state.unread.get(`u${m.id}`);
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
      button('在这里找地点', () => openPlan({ city })),
      people.some((m) => m.id !== state.me.id) ? button('拉个群', () => openNewGroup(people.map((m) => m.id), `${city}同学群`), 'second') : null,
      config.jsKey ? button('看高德地图', async () => { await showAmap(); if (amap) amap.focus(people[0], 2 ** 6); }, 'second') : null) : null,
  ]);
}

function openPeople(people) {
  sheet(`这一带，${people.length} 位同学`, [el('div', {}, ...people.map((m) => personRow(m, () => openPeople(people))))]);
}

function openFriends() {
  const friends = state.members.filter((m) => m.id !== state.me.id);
  const list = el('div', { className: 'list' });
  const search = el('input', { type: 'search', placeholder: '搜索名字、城市或介绍', autocomplete: 'off' });
  search.setAttribute('aria-label', '搜索好友');
  const show = () => {
    const word = search.value.trim().toLowerCase();
    const cities = new Map();
    for (const m of friends) {
      if (`${m.name} ${m.city} ${m.bio}`.toLowerCase().includes(word)) cities.set(m.city, [...(cities.get(m.city) ?? []), m]);
    }
    const mine = (city) => city === state.me.city;
    const order = [...cities].sort((a, b) => mine(b[0]) - mine(a[0]) || b[1].length - a[1].length || a[0].localeCompare(b[0], 'zh'));
    list.replaceChildren(...order.flatMap(([city, people]) => [
      el('h3', { textContent: `${city}${mine(city) ? '（同城）' : ''}，${people.length} 人` }), ...people.map((m) => personRow(m, openFriends))]));
    if (!order.length) list.append(el('p', { className: 'hint', textContent: friends.length ? '没有找到，换个词试试。' : '班里还只有你一个人，把邀请链接发给同学吧。' }));
  };
  search.oninput = show;
  show();
  sheet(`好友，${friends.length} 人`, [
    search,
    el('div', { className: 'actions' }, friends.length ? button('拉个群', () => openNewGroup([], '', openFriends), 'second') : null, state.circle.code ? button('邀请同学', invite, 'second') : null),
    list,
  ], { tab: 'friends' });
}

function openPerson(id, back) {
  const m = state.members.find((x) => x.id === id);
  if (!m) return closeSheet();
  if (id === state.me.id) return openMine();
  sheet(m.name, [
    el('div', { className: 'card' }, face(m, true), el('div', {}, el('strong', { textContent: m.city }), el('p', { textContent: m.bio || '还没有写介绍' }))),
    m.demo ? el('p', { className: 'hint', textContent: '这是虚构的示例同学，会自动回复。' }) : null,
    el('div', { className: 'actions' }, button('发消息', () => openChat(`u${id}`, () => openPerson(id, back))), m.abroad ? null : button('一起找地点', () => openPlan({ city: m.city, chat: `u${id}` }), 'second'),
      button('在地图上看', () => { closeSheet(); amap?.home(); current().focus(m, state.view === 'globe' ? 2.2 : 1); }, 'second')),
  ], { back });
}

// ---------- chat ----------
// A chat key is `u<user id>` for one person or `g<group id>` for a group.
const nameOf = (id) => state.members.find((m) => m.id === id)?.name ?? '已退出的同学';
const keyOf = (msg) => (msg.grp ? `g${msg.grp}` : `u${msg.sender === state.me.id ? msg.receiver : msg.sender}`);
const groupOf = (key) => (key[0] === 'g' ? state.groups.find((g) => g.id === Number(key.slice(1))) : null);
const chatName = (key) => (key[0] === 'g' ? groupOf(key)?.name : nameOf(Number(key.slice(1))));
const target = (key) => (key[0] === 'g' ? { group: Number(key.slice(1)) } : { to: Number(key.slice(1)) });

let log;
const spot = (place, key) => el('div', { className: 'spot' },
  el('strong', { textContent: place.name }),
  el('span', { className: 'hint', textContent: [place.rating && `${place.rating} 分`, place.cost && `人均 ${Math.round(place.cost)} 元`, place.address].filter(Boolean).join('，') }),
  el('div', { className: 'actions' }, button('怎么去', () => openRoute(place, key)),
    key === 'ai' ? button('发给同学', () => share(place), 'second') : null));

function addBubble(msg) {
  if (msg.id && log.querySelector(`[data-id="${msg.id}"]`)) return;
  const mine = msg.sender === state.me.id && !msg.ai;
  const key = msg.id ? keyOf(msg) : 'ai';
  const node = el('div', { className: `msg${mine ? ' me' : ''}${msg.ai ? ' ai' : ''}` },
    msg.ai ? el('small', { textContent: '小图（AI 助手）' }) : msg.grp && !mine ? el('small', { textContent: nameOf(msg.sender) }) : null,
    msg.body, ...(msg.places ?? []).map((p) => spot(p, key)), msg.at ? el('time', { textContent: new Date(msg.at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) }) : null);
  if (msg.id) node.dataset.id = msg.id;
  log.querySelector('.hint.wait')?.remove();
  log.append(node);
  log.scrollTop = msg.ai ? node.offsetTop - 60 : log.scrollHeight; // start of long answers
}
function addWait(text) {
  log.querySelector('.hint.wait')?.remove();
  log.append(el('p', { className: 'hint wait', textContent: text }));
  log.scrollTop = log.scrollHeight;
}

// ---------- assistant ----------
const talk = []; // kept only in this page
const IDEAS = ['周末想打羽毛球，从五角场、徐家汇出发', '静安寺附近适合聊天的咖啡馆', '三个人想唱歌再吃饭'];
function openAsk() {
  log = el('div', { className: 'log', tabIndex: 0 });
  log.setAttribute('aria-live', 'polite');
  const input = el('input', { maxLength: 500, autocomplete: 'off', placeholder: '想去哪里，大家从哪里出发？' });
  input.setAttribute('aria-label', '问小图');
  const send = el('button', { textContent: '发送' });
  const form = el('form', { className: 'send' }, input, send);
  const ideas = el('div', { className: 'chips' }, ...IDEAS.map((t) => button(t, () => { input.value = t; form.requestSubmit(); }, 'second')));
  form.onsubmit = async (e) => {
    e.preventDefault();
    const body = input.value.trim();
    if (!body || send.disabled) return;
    send.disabled = true;
    ideas.hidden = true;
    input.value = '';
    talk.push({ sender: state.me.id, body });
    const here = log;
    addBubble(talk.at(-1));
    addWait('小图正在查地图，可能需要半分钟…');
    let reply;
    try {
      reply = { ai: 1, ...await api('ask', { messages: talk.slice(-12).map((m) => ({ role: m.ai ? 'assistant' : 'user', content: m.body })) }) };
    } catch (err) { reply = { ai: 1, body: err.message, places: [] }; }
    talk.push(reply);
    if (log === here) addBubble(reply);
    send.disabled = false;
  };
  const plan = el('div', { className: 'actions' }, button('填表找地点', () => openPlan({ city: state.me.abroad ? '' : state.me.city, chat: 'ai' }), 'second'));
  sheet('问小图', [plan, log, ideas, form], { chat: 'ai', tab: 'ask' });
  addBubble({ ai: 1, body: `告诉我想做什么、大家从哪里出发，我来找地点、算路程。在群里发 @AI 也可以叫我。${config.ai ? '你发的内容会交给 AI 服务处理。' : '目前是简易模式，只能听懂简单的句子。'}` });
  talk.forEach(addBubble);
  ideas.hidden = !!talk.length;
}

async function openChat(key, back = openChats) {
  const name = chatName(key);
  if (!name) return closeSheet();
  const group = groupOf(key);
  log = el('div', { className: 'log', tabIndex: 0 });
  log.setAttribute('aria-live', 'polite');
  const input = el('input', { maxLength: 1000, autocomplete: 'off', placeholder: group ? '发消息，用 @AI 叫小图找地点' : '发消息' });
  input.setAttribute('aria-label', '消息');
  const send = el('button', { textContent: '发送' });
  const form = el('form', { className: 'send' }, input, send);
  form.onsubmit = async (e) => {
    e.preventDefault();
    const body = input.value.trim();
    if (!body) return;
    send.disabled = true;
    try {
      const msg = await api('messages', { ...target(key), body });
      input.value = '';
      if (state.chat === key) addBubble(msg);
    } catch (err) { toast(err.message); }
    send.disabled = false;
    input.focus();
  };
  const friend = group ? null : state.members.find((m) => m.id === Number(key.slice(1)));
  const city = group ? commonCity(group.members) : friend.city;
  const tools = el('div', { className: 'actions' },
    friend?.abroad ? null : button('找地点', () => openPlan({ city, chat: key }), 'second'),
    group ? button(`群成员 ${group.members.length}`, () => openGroup(group.id), 'second') : null);
  sheet(name, [tools, log, form], { back, chat: key });
  state.unread.delete(key);
  let day = '';
  placePins();
  try {
    const list = await api(group ? `messages?group=${group.id}` : `messages?with=${friend.id}`);
    if (state.chat !== key) return;
    // Messages can arrive over the event stream before the history does; put them back at the end.
    const early = [...log.querySelectorAll('.msg')];
    log.replaceChildren();
    if (!list.length && !early.length) addWait('还没有消息，打个招呼吧。');
    for (const msg of list) {
      const date = new Date(msg.at).toLocaleDateString('zh-CN', { month: 'long', day: 'numeric' });
      if (date !== day) log.append(el('p', { className: 'day', textContent: day = date }));
      addBubble(msg);
    }
    log.append(...early.filter((node) => !log.querySelector(`[data-id="${node.dataset.id}"]`)));
    log.scrollTop = log.scrollHeight;
    if (list.length) markRead(key, list.at(-1));
  } catch (err) { toast(err.message); }
  if (matchMedia('(pointer: fine)').matches) input.focus(); // on phones this would open the keyboard
}
const markRead = (chat, msg) => api('read', { chat, message: msg.id }).catch(() => {});
const clock = (at) => {
  const d = new Date(at);
  return d.toDateString() === new Date().toDateString() ? d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : d.toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
};

function commonCity(ids) {
  const count = new Map();
  for (const m of state.members) if (ids.includes(m.id) && !m.abroad) count.set(m.city, (count.get(m.city) ?? 0) + 1);
  return [...count].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '';
}

async function openChats() {
  let recent = [];
  try { recent = await api('chats'); } catch (err) { toast(err.message); }
  const last = new Map(recent.map((m) => [keyOf(m), m]));
  const keys = [...new Set([...last.keys(), ...state.groups.map((g) => `g${g.id}`)])].filter(chatName);
  const rows = keys.map((key) => {
    const group = groupOf(key);
    const msg = last.get(key);
    const people = group ? group.members.map((id) => state.members.find((m) => m.id === id)).filter(Boolean) : [state.members.find((m) => m.id === Number(key.slice(1)))];
    const n = state.unread.get(key);
    const row = el('button', { type: 'button', className: 'person' }, el('span', { className: 'stack' }, ...people.slice(0, 2).map((p) => face(p))),
      el('div', {}, group ? `${group.name}（${group.members.length}）` : people[0].name, el('small', { className: 'clip', textContent: msg ? `${group ? `${msg.ai ? '小图' : nameOf(msg.sender)}：` : ''}${msg.body}` : '还没有消息' })),
      el('span', { className: 'side' }, msg ? el('time', { textContent: clock(msg.at) }) : null, n ? el('span', { className: 'unread', textContent: n }) : null));
    row.onclick = () => openChat(key);
    return row;
  });
  sheet('消息', [
    el('div', { className: 'actions' }, button('拉个群', () => openNewGroup())),
    rows.length ? el('div', {}, ...rows) : el('p', { className: 'hint', textContent: '还没有聊天。到好友里找同学发消息，或者拉个群。' }),
  ], { tab: 'chats' });
}

// ---------- groups ----------
function picker(people, checked = []) {
  return el('fieldset', {}, el('legend', { textContent: '选同学' }), ...people.map((m) => el('label', { className: 'pick' },
    el('input', { type: 'checkbox', name: 'member', value: m.id, checked: checked.includes(m.id) }), face(m), `${m.name}，${m.city}`)));
}
function memberForm(nodes, submit, done) {
  const error = el('p', { className: 'error', role: 'alert' });
  const go = el('button', { textContent: submit });
  const form = el('form', {}, ...nodes, error, go);
  form.onsubmit = async (e) => {
    e.preventDefault();
    const data = new FormData(form);
    go.disabled = true;
    error.textContent = '';
    try { await done(data.getAll('member').map(Number), data); } catch (err) { error.textContent = err.message; }
    go.disabled = false;
  };
  return form;
}
function openNewGroup(checked = [], name = '', back = openChats) {
  const others = state.members.filter((m) => m.id !== state.me.id);
  sheet('拉个群', [memberForm([
    el('label', {}, '群名称', el('input', { name: 'name', required: true, maxLength: 30, value: name, placeholder: '如：周末聚餐群' })), picker(others, checked),
  ], '创建群', async (members, data) => {
    const { id } = await api('groups', { name: data.get('name'), members });
    await refresh();
    openChat(`g${id}`);
  })], { back });
}
function openGroup(id) {
  const group = state.groups.find((g) => g.id === id);
  if (!group) return openChats();
  const inside = state.members.filter((m) => group.members.includes(m.id));
  const outside = state.members.filter((m) => !group.members.includes(m.id));
  sheet(`${group.name}，${inside.length} 人`, [
    el('div', {}, ...inside.map((m) => personRow(m, () => openGroup(id)))),
    outside.length ? el('details', {}, el('summary', { textContent: '添加同学' }), memberForm([picker(outside)], '加入群聊', async (members) => {
      await api('groups/add', { group: id, members });
      await refresh();
      openGroup(id);
    })) : null,
    button('退出这个群', async () => {
      try { await api('groups/leave', { group: id }); await refresh(); openChats(); } catch (err) { toast(err.message); }
    }, 'danger'),
  ], { back: () => openChat(`g${id}`) });
}

// ---------- meet up ----------
function openPlan({ city = '', chat = null } = {}) {
  const starts = el('div', { className: 'starts' });
  const addStart = (label) => starts.append(el('label', {}, label, el('input', { name: 'start', maxLength: 40, placeholder: '如：人民广场' })));
  addStart('我从哪里出发');
  addStart(chat?.[0] === 'u' ? `${chatName(chat)}从哪里出发` : '同学从哪里出发');
  const more = button('再加一位', () => {
    addStart('另一位同学从哪里出发');
    if (starts.children.length >= 5) more.hidden = true;
  }, 'second');
  const how = el('select', { name: 'mode' }, el('option', { value: 'transit', textContent: '公交地铁' }), el('option', { value: 'driving', textContent: '驾车' }));
  const keyword = el('input', { name: 'keyword', maxLength: 20, placeholder: '不填就找餐厅' });
  const kinds = el('div', { className: 'chips' }, ...['火锅', '咖啡', 'KTV', '桌游', '羽毛球馆', '美术馆', '图书馆', '公园'].map((k) => button(k, () => { keyword.value = k; }, 'second')));
  const go = el('button', { textContent: '找大家都方便的地方' });
  const error = el('p', { className: 'error', role: 'alert' });
  const result = el('div');
  const form = el('form', {}, el('label', {}, '城市', el('input', { name: 'city', required: true, maxLength: 30, value: city })), starts, more,
    el('label', {}, '想做什么', keyword), kinds, el('label', {}, '大家怎么去', how), go, error);
  form.onsubmit = async (e) => {
    e.preventDefault();
    const data = new FormData(form);
    go.disabled = true;
    error.textContent = '';
    go.textContent = '正在比较每个人的路程，约需 20 秒…';
    try {
      const plan = await api('meet', { city: data.get('city'), starts: data.getAll('start'), keyword: data.get('keyword'), mode: data.get('mode') });
      result.replaceChildren(...planNodes(plan, chat));
      result.scrollIntoView({ block: 'start' });
      drawPlan(plan);
    } catch (err) { error.textContent = err.message; }
    go.disabled = false;
    go.textContent = '找大家都方便的地方';
  };
  sheet('找地点', [el('p', { className: 'hint', textContent: '填写每个人的出发地，会选出让最远的人路程最短的地方。出发地不会被保存。' }), form, result],
    { back: chat ? () => openTalk(chat) : null, map: true });
}
async function drawPlan(plan) {
  if (!config.jsKey) return;
  await showAmap();
  if (!amap) return;
  amap.showMeetup(plan);
  for (const from of plan.from) {
    try { amap.addRoute(await api('route', { city: plan.city, from, to: plan.hub, mode: plan.mode })); } catch (err) { console.warn(err.message); }
  }
}

function planNodes({ city, mode, hub, from, places }, chat) {
  return [
    el('h3', { textContent: `在${hub.name}见面` }),
    ...from.map((p, i) => el('p', { textContent: `${p.name}出发，${MODES[mode]}约 ${hub.minutes[i]} 分钟` })),
    places.length ? null : el('p', { className: 'hint', textContent: '附近没有查到，换个类型试试。' }),
    ...places.map((p) => el('div', { className: 'place' },
      el('strong', { textContent: p.name }),
      el('span', { className: 'hint', textContent: [p.rating && `${p.rating} 分`, p.cost && `人均 ${Math.round(p.cost)} 元`, `距${hub.name} ${p.distance} 米`].filter(Boolean).join('，') }),
      el('span', { className: 'hint', textContent: p.address }),
      el('div', { className: 'actions' }, button(chat?.[0] === 'g' ? '发到群里' : '发给同学', () => share({ ...p, city }, chat)),
        button('怎么去', () => openRoute({ ...p, city }, chat), 'second')))),
  ].filter(Boolean);
}
const openTalk = (key) => (key === 'ai' ? openAsk() : openChat(key));
async function share(place, chat) {
  if (chat === 'ai') chat = null;
  const send = async (key) => {
    try { await api('messages', { ...target(key), body: `去${place.name}怎么样？`, place }); openChat(key); } catch (err) { toast(err.message); }
  };
  if (chat) return send(chat);
  const row = (key, faces, label) => el('button', { type: 'button', className: 'person', onclick: () => send(key) }, ...faces, label);
  sheet('发给谁', [el('div', {},
    ...state.groups.map((g) => row(`g${g.id}`, [], `${g.name}（群，${g.members.length} 人）`)),
    ...state.members.filter((m) => m.id !== state.me.id).map((m) => row(`u${m.id}`, [face(m)], `${m.name}，${m.city}`)))]);
}

// ---------- routes ----------
const MODES = { transit: '公交地铁', driving: '驾车', walking: '步行' };
let lastStart = '';
function openRoute(place, chat) {
  let mode = 'transit';
  const input = el('input', { required: true, maxLength: 40, placeholder: '如：人民广场', value: lastStart });
  const go = el('button', { textContent: '查看路线' });
  const error = el('p', { className: 'error', role: 'alert' });
  const result = el('div', { className: 'route' });
  const tabs = Object.entries(MODES).map(([id, name]) => {
    const b = button(name, () => {
      mode = id;
      tabs.forEach((t) => t.setAttribute('aria-pressed', t === b));
      if (input.value.trim()) form.requestSubmit();
    });
    b.setAttribute('aria-pressed', id === mode);
    return b;
  });
  const form = el('form', {}, el('label', {}, '我从哪里出发', input), el('div', { className: 'tabs' }, ...tabs), go, error);
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (go.disabled) return;
    go.disabled = true;
    error.textContent = '';
    lastStart = input.value.trim();
    const used = mode;
    try {
      const route = await api('route', { city: place.city, from: lastStart, to: place, mode: used });
      const from = route.from.name.replace(/[（(].*$/, '');
      const nodes = [
        el('h3', { textContent: `约 ${route.minutes} 分钟` }),
        el('ol', {}, ...route.steps.map((t) => el('li', { textContent: t }))),
        el('div', { className: 'actions' },
          chat && chat !== 'ai' ? button(chat[0] === 'g' ? '告诉群里我怎么去' : '告诉同学我怎么去', async () => {
            try { await api('messages', { ...target(chat), body: `我从${from}出发，${route.summary}，约 ${route.minutes} 分钟到${place.name}。` }); openChat(chat); } catch (err) { toast(err.message); }
          }) : null,
          el('a', { href: `https://uri.amap.com/navigation?to=${place.lng},${place.lat},${encodeURIComponent(place.name)}&mode=${{ transit: 'bus', driving: 'car', walking: 'walk' }[used]}&callnative=1`, target: '_blank', rel: 'noopener', textContent: '用高德导航' })),
      ];
      result.replaceChildren(...nodes);
      if (config.jsKey) { await showAmap(); amap?.showRoute(route, place); }
    } catch (err) { result.replaceChildren(); error.textContent = err.message; }
    go.disabled = false;
  };
  sheet(`去${place.name}`, [form, result], { back: chat ? () => openTalk(chat) : null, map: true });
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

async function invite() {
  const { code } = state.circle;
  try { await navigator.clipboard.writeText(`${location.origin}/?code=${code}`); toast('邀请链接已复制，发给同学就能加入。'); } catch { toast(`邀请码：${code}`); }
}
const label = (text, props, note) => el('label', {}, text, el('input', props), note ? el('small', { className: 'hint', textContent: note }) : null);

function openMine() {
  const { circle, me } = state;
  const link = (text, onclick) => button(text, onclick, 'line');
  sheet('我的', [
    el('div', { className: 'card' }, face(me, true), el('div', {}, el('strong', { textContent: me.name }), el('p', { textContent: [me.city, me.bio].filter(Boolean).join('，') }),
      el('p', { className: 'hint', textContent: `${circle.name}，账号 ${me.login ?? 'demo'}` }))),
    circle.demo ? el('p', { className: 'hint', textContent: '这是演示账号，好友和消息都是虚构的。每次登录都会得到一份新的，只有你能看到。' }) : null,
    el('div', {},
      link('编辑资料', openEdit),
      circle.code ? link(`邀请同学（邀请码 ${circle.code}）`, invite) : null,
      link('切换风格', switchTheme),
      me.login ? link('修改密码', openPassword) : null,
      link('退出登录', async () => { try { await api('logout', {}); location.href = '/'; } catch (err) { toast(err.message); } })),
    circle.demo ? null : button('注销账号并删除我的资料和消息', async () => {
      if (!confirm('确定注销吗？你的账号、资料和聊天记录会被删除，不能恢复。')) return;
      try { await api('me', null, 'DELETE'); location.href = '/'; } catch (err) { toast(err.message); }
    }, 'danger'),
  ].filter(Boolean), { tab: 'mine' });
}
function openEdit() {
  sheet('编辑资料', [profileForm({ user: state.me, submit: '保存', done: async (body) => { await api('me', body); await refresh(); openMine(); toast('已保存。'); } })], { back: openMine });
}
function openPassword() {
  sheet('修改密码', [memberForm([
    label('当前密码', { name: 'password', type: 'password', required: true, autocomplete: 'current-password' }),
    label('新密码', { name: 'next', type: 'password', required: true, minLength: 8, maxLength: 100, autocomplete: 'new-password' }, '至少 8 位。其他设备会退出登录。'),
  ], '保存', async (_, data) => { await api('password', Object.fromEntries(data)); openMine(); toast('密码已修改。'); })], { back: openMine });
}

const DEMO = { login: 'demo', password: 'demo1234' };
function openLogin() {
  const signIn = async (body) => { await api('login', body); await enter(); };
  sheet('满天星 · 同学地图', [
    el('p', { className: 'hint', textContent: '看看朋友都在哪里，点开头像就能聊天。' }),
    memberForm([
      label('账号', { name: 'login', required: true, maxLength: 20, autocomplete: 'username', autocapitalize: 'none', spellcheck: false }),
      label('密码', { name: 'password', type: 'password', required: true, maxLength: 100, autocomplete: 'current-password' }),
    ], '登录', (_, data) => signIn(Object.fromEntries(data))),
    button('用演示账号登录', async (e) => {
      const b = e.currentTarget;
      b.disabled = true;
      try { await signIn(DEMO); } catch (err) { toast(err.message); }
      b.disabled = false;
    }, 'second'),
    el('p', { className: 'hint', textContent: `演示账号 ${DEMO.login}，密码 ${DEMO.password}。里面已有 24 位虚构好友、群聊和消息。` }),
    button('没有账号？注册', () => openRegister(), 'line'),
  ], { locked: true });
}
function openRegister(mode) {
  const code = new URLSearchParams(location.search).get('code') ?? '';
  mode ??= code ? 'code' : 'create';
  const tab = (id, text) => {
    const b = button(text, () => openRegister(id));
    b.setAttribute('aria-pressed', mode === id);
    return b;
  };
  sheet('注册', [
    el('div', { className: 'tabs' }, tab('create', '创建班级'), tab('code', '加入班级')),
    profileForm({ submit: '注册并进入', extra: [
      mode === 'create' ? label('班级名称', { name: 'circle', required: true, maxLength: 30, placeholder: '如：高三 2 班' })
        : label('邀请码', { name: 'code', required: true, maxLength: 20, value: code, autocapitalize: 'characters' }),
      label('账号', { name: 'login', required: true, maxLength: 20, pattern: '[A-Za-z0-9_]{3,20}', title: '3 到 20 位字母、数字或下划线', autocomplete: 'username', autocapitalize: 'none', spellcheck: false }, '3 到 20 位字母、数字或下划线。'),
      label('密码', { name: 'password', type: 'password', required: true, minLength: 8, maxLength: 100, autocomplete: 'new-password' }, '至少 8 位。目前不能找回，请记好。'),
    ], done: async (body) => {
      await api('join', { ...body, mode });
      history.replaceState(null, '', '/');
      await enter();
    } }),
  ], { locked: true, back: openLogin });
}

// ---------- start ----------
async function refresh() {
  const { unread, ...data } = await api('me');
  Object.assign(state, data);
  state.unread = new Map(Object.entries(unread).filter(([key]) => key !== state.chat));
  $('circle').textContent = state.circle.name;
  $('count').textContent = `${state.members.length} 位同学，${new Set(state.members.map((m) => m.city)).size} 座城市`;
  $('my-face').replaceChildren(face(state.me));
  $('bar').hidden = $('tools').hidden = false;
  placePins();
}
async function enter() {
  await refresh();
  closeSheet();
  globe.focus({ lng: state.me.abroad ? state.me.lng : 112, lat: state.me.abroad ? state.me.lat : 31 }, 1.25);
  events?.close();
  events = new EventSource('/api/events');
  events.addEventListener('members', () => refresh().catch(() => {}));
  events.addEventListener('thinking', (e) => {
    if (state.chat === `g${JSON.parse(e.data).grp}`) addWait('小图正在查地图，可能需要半分钟…');
  });
  events.addEventListener('message', (e) => {
    if (!e.data) return;
    const msg = JSON.parse(e.data);
    const key = keyOf(msg);
    if (state.chat === key) {
      markRead(key, msg);
      return addBubble(msg);
    }
    if (msg.sender === state.me.id && !msg.ai) return;
    state.unread.set(key, (state.unread.get(key) ?? 0) + 1);
    toast(`${msg.ai ? '小图' : nameOf(msg.sender)}：${msg.body}`.slice(0, 80));
    placePins();
    if (state.tab === 'chats' && !state.chat && $('sheet-title').textContent === '消息') openChats();
  });
}

function switchTheme() {
  const next = document.documentElement.dataset.theme === 'orbit' ? 'lemon' : 'orbit';
  document.documentElement.dataset.theme = next;
  document.querySelector('meta[name=theme-color]').content = next === 'orbit' ? '#07111d' : '#f6e6da';
  try { localStorage.theme = next; } catch {}
  globe.redraw();
  toast(next === 'orbit' ? '已切换到星轨' : '已切换到柠檬信号');
}
$('theme').onclick = switchTheme;
$('mode-globe').onclick = showGlobe;
$('mode-amap').onclick = showAmap;
$('tab-map').onclick = () => { closeSheet(); amap?.home(); };
$('tab-friends').onclick = openFriends;
$('tab-ask').onclick = openAsk;
$('tab-chats').onclick = openChats;
$('tab-mine').onclick = openMine;

globe = globeView($('globe'), placePins);
config = await api('config');
try {
  await enter();
} catch (err) {
  if (err.status !== 401) toast(err.message);
  if (new URLSearchParams(location.search).has('code')) openRegister(); else openLogin();
}
