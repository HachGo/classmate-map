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

async function findPlace(name, city) {
  const pois = (await call('/v5/place/text', { keywords: name, region: city, city_limit: true, page_size: 10 })).pois ?? [];
  // "徐家汇" should mean the station or area of that name, not the first shop that contains it.
  const plain = (s) => s.replace(/[（(].*$/, '').replace(/地铁站$/, '');
  const same = pois.filter((p) => plain(p.name) === plain(name));
  const hit = same.find((p) => p.typecode?.startsWith('1505')) ?? same[0] ?? pois[0];
  if (!hit) throw new UserError(`在${city}没有找到“${name}”，请换个写法。`);
  return { name: hit.name, ...point(hit.location) };
}

async function placesNear(centre, keyword) {
  for (const radius of [800, 3000]) {
    const body = await call('/v5/place/around', {
      location: str(centre), radius, sortrule: 'weight', page_size: 25, show_fields: 'business',
      ...(keyword ? { keywords: keyword } : { types: '050100|050200' }),
    });
    const places = (body.pois ?? []).map((p) => ({
      name: p.name, address: text(p.address), ...point(p.location), distance: Number(p.distance),
      rating: Number(text(p.business?.rating)) || null, cost: Number(text(p.business?.cost)) || null,
    })).sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0)).slice(0, 6);
    if (places.length) return places; // look farther out only when nothing is close
  }
  return [];
}

export async function searchPlaces({ city, near, keyword }) {
  if (!city || !near) throw new UserError('需要城市和参考地点。');
  return placesNear(await findPlace(near, city), keyword);
}

const line = (polyline) => text(polyline).split(';').filter(Boolean).map((p) => p.split(',').map(Number));
const minutes = (seconds) => Math.max(1, Math.round(Number(seconds) / 60));
const short = (name) => name.replace(/[（(].*$/, '');

async function fastestTransit(from, to, city) {
  const { route } = await call('/v3/direction/transit/integrated', { origin: str(from), destination: str(to), city, strategy: 0 });
  return [...(route?.transits ?? [])].sort((a, b) => a.duration - b.duration)[0];
}

// Minutes from each start to one place. Someone already there needs none.
async function tripTimes(from, to, city, mode, limit) {
  if (mode === 'driving') {
    const { results } = await call('/v3/distance', { origins: from.map(str).join('|'), destination: str(to), type: 1 });
    return results.map((r) => Math.round(Number(r.duration) / 60));
  }
  const times = Array(from.length).fill(NaN);
  // Ask for the farthest person first, and drop the place once it is worse than the best one so far.
  const order = from.map((p, i) => ({ p, i, d: metres(p, to) })).sort((x, y) => y.d - x.d);
  for (const { p, i, d } of order) {
    const best = d < 300 ? null : await fastestTransit(p, to, city);
    times[i] = best ? minutes(best.duration) : d < 1500 ? Math.round(d / 70) : NaN;
    if (!(times[i] <= limit)) break;
  }
  return times;
}

// Returns parts to draw on the map, plus a one-line summary to read or send.
export async function findRoute({ city, from, to: goal, mode }) {
  const to = typeof goal === 'string' ? await findPlace(goal, city) : goal;
  const start = typeof from === 'string' ? await findPlace(from, city) : from;
  const ends = { origin: str(start), destination: str(to) };
  if (mode !== 'transit') {
    const body = await call(`/v3/direction/${mode}`, ends);
    const path = body.route?.paths?.[0];
    if (!path) throw new UserError('没有查到路线，请换一种方式。');
    const kind = mode === 'walking' ? 'walk' : 'drive';
    const label = `${mode === 'walking' ? '步行' : '驾车'}，${(Number(path.distance) / 1000).toFixed(1)} 公里`;
    return { from: start, minutes: minutes(path.duration), summary: label, parts: [{ kind, path: path.steps.flatMap((s) => line(s.polyline)) }], steps: [label] };
  }
  const best = await fastestTransit(start, to, city);
  if (!best && metres(start, to) < 1500) return findRoute({ city, from: start, to, mode: 'walking' });
  if (!best) throw new UserError('没有查到公共交通路线，试试驾车或步行。');
  const parts = [];
  const steps = [];
  const lines = [];
  for (const segment of best.segments) {
    const walk = segment.walking;
    if (walk?.steps?.length) {
      parts.push({ kind: 'walk', path: walk.steps.flatMap((s) => line(s.polyline)) });
      steps.push(`步行 ${walk.distance} 米`);
    }
    const ride = segment.bus?.buslines?.[0];
    if (ride) {
      const metro = /地铁|轨道/.test(`${ride.type}${ride.name}`);
      parts.push({ kind: metro ? 'metro' : 'bus', path: line(ride.polyline) });
      lines.push(short(ride.name));
      steps.push(`${short(ride.name)}，${ride.departure_stop.name}上车，${ride.arrival_stop.name}下车`);
    }
  }
  return { from: start, minutes: minutes(best.duration), summary: lines.length ? `乘${lines.join('，换乘')}` : '步行', parts, steps };
}

export async function planMeetup({ city, starts, keyword, mode = 'transit' }) {
  const from = [];
  for (const name of starts) from.push(await findPlace(name, city));
  const middle = {
    lng: from.reduce((s, p) => s + p.lng, 0) / from.length,
    lat: from.reduce((s, p) => s + p.lat, 0) / from.length,
  };
  const spread = Math.max(...from.map((p) => metres(p, middle)));
  const options = [];
  const tried = [];
  async function tryStations(centre, count, apart) {
    const found = await call('/v5/place/around', {
      location: str(centre), radius: Math.round(Math.min(15000, Math.max(3000, spread))),
      types: '150500', sortrule: 'distance', page_size: 25,
    });
    const hubs = [];
    for (const p of found.pois ?? []) {
      const hub = { name: p.name.replace(/[（(].*$/, '').replace(/地铁站.*$/, ''), ...point(p.location) };
      // Stations next to each other give the same trip times, so keep the candidates apart.
      if (hubs.length < count && tried.every((t) => metres(t, hub) > apart)) {
        hubs.push(hub);
        tried.push(hub);
      }
    }
    if (!tried.length) hubs.push({ name: '中间位置', ...centre });
    for (const hub of hubs) {
      const minutes = await tripTimes(from, hub, city, mode, options.length ? Math.max(...fairest(options).minutes) : Infinity);
      if (minutes.length === from.length && minutes.every(Number.isFinite)) options.push({ ...hub, minutes });
    }
  }
  await tryStations(middle, 4, spread / 6);
  // The midpoint ignores roads and rail lines. While one trip is much longer, look again closer to that person.
  for (const count of [3, 3]) {
    const best = fairest(options);
    if (!best) break;
    const longest = Math.max(...best.minutes);
    const gap = longest - Math.min(...best.minutes);
    if (gap <= 5) break;
    const far = from[best.minutes.indexOf(longest)];
    const k = gap / (3 * longest);
    await tryStations({ lng: best.lng + (far.lng - best.lng) * k, lat: best.lat + (far.lat - best.lat) * k }, count, spread / 15);
  }
  if (!options.length) throw new UserError('没有算出合适的路线，请换几个出发地。');
  const hub = fairest(options);
  const places = await placesNear(hub, keyword);
  return { city, mode, hub, from, places };
}
