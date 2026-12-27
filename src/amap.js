import { createHash } from 'node:crypto';

export class UserError extends Error {}
const { AMAP_WEB_KEY, AMAP_BASE = 'https://restapi.amap.com' } = process.env;
export const live = !!AMAP_WEB_KEY;

const cache = new Map();
const HOUR = 3600e3;

// Personal keys allow only a few requests per second, so calls run one at a time.
let queue = Promise.resolve();
function throttled(fn) {
  const run = queue.then(fn);
  queue = run.catch(() => {}).then(() => new Promise((r) => setTimeout(r, 350)));
  return run;
}

async function call(path, params) {
  if (!live) throw new UserError('还没有配置高德 Key，暂时不能查询地点。');
  const query = new URLSearchParams(params);
  const id = createHash('sha256').update(`${path}?${query}`).digest('hex');
  const hit = cache.get(id);
  if (hit && Date.now() - hit.at < HOUR) return hit.body;
  query.set('key', AMAP_WEB_KEY);
  const body = await throttled(async () => {
    const res = await fetch(`${AMAP_BASE}${path}?${query}`, { signal: AbortSignal.timeout(10000) });
    return res.json();
  });
  if (body.status !== '1') throw new UserError(`高德接口返回错误：${body.info}（${body.infocode}）`);
  if (cache.size > 500) cache.delete(cache.keys().next().value);
  cache.set(id, { at: Date.now(), body });
  return body;
}

const point = (s) => {
  const [lng, lat] = s.split(',').map(Number);
  return { lng, lat };
};
const str = (p) => `${p.lng.toFixed(6)},${p.lat.toFixed(6)}`;
const text = (v) => (typeof v === 'string' ? v : '');

export function metres(a, b) {
  const rad = Math.PI / 180;
  const x = (b.lng - a.lng) * rad * Math.cos(((a.lat + b.lat) / 2) * rad);
  return Math.hypot(x, (b.lat - a.lat) * rad) * 6371000;
}

export async function findCity(name) {
  const hit = (await call('/v3/geocode/geo', { address: name })).geocodes?.[0];
  if (!hit) return null;
  const city = text(hit.city) || text(hit.province);
  if (!city) return null;
  // Use the city centre, never the exact address someone typed.
  const centre = (await call('/v3/geocode/geo', { address: city })).geocodes?.[0];
  return centre && { city: city.replace(/市$/, ''), ...point(centre.location), abroad: 0 };
}

// The fairest option keeps the longest trip short; the total breaks ties.
export function fairest(options) {
  return [...options].sort((a, b) =>
    Math.max(...a.minutes) - Math.max(...b.minutes) ||
    a.minutes.reduce((x, y) => x + y) - b.minutes.reduce((x, y) => x + y))[0];
}

export async function planMeetup({ city, starts, keyword }) {
  const from = [];
  for (const name of starts) {
    const hit = (await call('/v5/place/text', { keywords: name, region: city, city_limit: true, page_size: 1 })).pois?.[0];
    if (!hit) throw new UserError(`在${city}没有找到“${name}”，请换个写法。`);
    from.push({ name: hit.name, ...point(hit.location) });
  }
  const middle = {
    lng: from.reduce((s, p) => s + p.lng, 0) / from.length,
    lat: from.reduce((s, p) => s + p.lat, 0) / from.length,
  };
  const spread = Math.max(...from.map((p) => metres(p, middle)));
  const found = await call('/v5/place/around', {
    location: str(middle), radius: Math.round(Math.min(15000, Math.max(3000, spread))),
    types: '150500', sortrule: 'distance', page_size: 15,
  });
  const stations = new Map();
  for (const p of found.pois ?? []) {
    const name = p.name.replace(/[（(].*$/, '');
    if (!stations.has(name)) stations.set(name, { name, ...point(p.location) });
  }
  const hubs = stations.size ? [...stations.values()].slice(0, 5) : [{ name: '中间位置', ...middle }];
  const options = [];
  for (const hub of hubs) {
    const { results } = await call('/v3/distance', { origins: from.map(str).join('|'), destination: str(hub), type: 1 });
    const minutes = results.map((r) => Math.round(Number(r.duration) / 60));
    if (minutes.length === from.length && minutes.every(Number.isFinite)) options.push({ ...hub, minutes });
  }
  if (!options.length) throw new UserError('没有算出合适的路线，请换几个出发地。');
  const hub = fairest(options);
  const food = await call('/v5/place/around', {
    location: str(hub), radius: 800, types: '050000', sortrule: 'weight', page_size: 25,
    show_fields: 'business', ...(keyword && { keywords: keyword }),
  });
  const places = (food.pois ?? []).map((p) => ({
    name: p.name, address: text(p.address), ...point(p.location), distance: Number(p.distance),
    rating: Number(text(p.business?.rating)) || null, cost: Number(text(p.business?.cost)) || null,
  })).sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0)).slice(0, 6);
  return { hub, from, places };
}
