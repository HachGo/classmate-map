// Two map views with one shape: project(place) -> [x, y] or null, focus(place), and an onMove callback.
import { geoOrthographic, geoPath, geoGraticule10, geoDistance, land } from '/globe-lib.js';

export function globeView(canvas, onMove) {
  const ctx = canvas.getContext('2d');
  const projection = geoOrthographic().clipAngle(90).rotate([-108, -30]);
  const path = geoPath(projection, ctx);
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
  let zoom = 1;
  let width, height, frame;

  function draw() {
    frame = null;
    const ratio = devicePixelRatio || 1;
    width = canvas.clientWidth;
    height = canvas.clientHeight;
    if (!width) return;
    if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
    }
    const scale = Math.min(width * 0.43, height * 0.33) * zoom;
    const x = width / 2;
    const y = height * 0.47;
    projection.translate([x, y]).scale(scale);
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, width, height);
    const style = getComputedStyle(document.documentElement);
    const color = (name) => style.getPropertyValue(name).trim();
    const orbit = document.documentElement.dataset.theme === 'orbit';
    const trace = (shape) => { ctx.beginPath(); path(shape); };
    const stroke = (paint, size) => { ctx.strokeStyle = paint; ctx.lineWidth = size; ctx.lineJoin = 'round'; ctx.stroke(); };
    if (orbit) {
      ctx.fillStyle = color('--text');
      for (let i = 0; i < 54; i++) {
        ctx.globalAlpha = 0.16 + (i % 5) * 0.07;
        ctx.fillRect((Math.sin(i * 91.73) / 2 + 0.5) * width, (Math.sin(i * 37.19 + 2.1) / 2 + 0.5) * height, i % 7 ? 1.1 : 2.2, i % 7 ? 1.1 : 2.2);
      }
      ctx.globalAlpha = 1;
    }
    trace({ type: 'Sphere' });
    ctx.fillStyle = color('--ocean');
    if (orbit) {
      const sea = ctx.createRadialGradient(x - scale * 0.35, y - scale * 0.42, scale * 0.06, x, y, scale * 1.12);
      sea.addColorStop(0, '#244a65');
      sea.addColorStop(0.5, color('--ocean'));
      sea.addColorStop(1, '#07111d');
      ctx.fillStyle = sea;
      ctx.shadowColor = '#2a62f0';
      ctx.shadowBlur = 42 * ratio;
    }
    ctx.fill();
    ctx.shadowBlur = 0;
    if (orbit) { trace(geoGraticule10()); stroke('#8fb0d822', 0.6); }
    trace(land);
    ctx.fillStyle = color('--land');
    ctx.fill();
    stroke(color('--coast'), orbit ? 0.8 : 1.8);
    trace({ type: 'Sphere' });
    stroke(color('--coast'), orbit ? 1 : 2);
    onMove();
  }
  const redraw = () => { frame ??= requestAnimationFrame(draw); };
  const setZoom = (z) => { zoom = Math.max(0.8, Math.min(14, z)); };

  const pointers = new Map();
  canvas.onpointerdown = (e) => { canvas.setPointerCapture(e.pointerId); pointers.set(e.pointerId, [e.clientX, e.clientY]); };
  canvas.onpointerup = canvas.onpointercancel = (e) => pointers.delete(e.pointerId);
  canvas.onpointermove = (e) => {
    const last = pointers.get(e.pointerId);
    if (!last) return;
    const now = [e.clientX, e.clientY];
    if (pointers.size === 1) {
      const [l, p] = projection.rotate();
      const k = 57.3 / projection.scale();
      projection.rotate([l + (now[0] - last[0]) * k, Math.max(-80, Math.min(80, p - (now[1] - last[1]) * k))]);
    } else {
      const other = [...pointers].find(([id]) => id !== e.pointerId)[1];
      const gap = (a) => Math.hypot(a[0] - other[0], a[1] - other[1]) || 1;
      setZoom(zoom * gap(now) / gap(last));
    }
    pointers.set(e.pointerId, now);
    redraw();
  };
  canvas.addEventListener('wheel', (e) => { e.preventDefault(); setZoom(zoom * Math.exp(-e.deltaY * 0.0015)); redraw(); }, { passive: false });
  new ResizeObserver(redraw).observe(canvas);

  return {
    redraw,
    project(p) {
      const [l, f] = projection.rotate();
      return geoDistance([p.lng, p.lat], [-l, -f]) > 1.45 ? null : projection([p.lng, p.lat]);
    },
    crowded: () => zoom < 13,
    focus(p, factor = 1) {
      const [l0, p0] = projection.rotate();
      const z0 = zoom;
      const z1 = Math.max(0.8, Math.min(14, zoom * factor));
      const turn = ((-p.lng - l0 + 540) % 360 + 360) % 360 - 180;
      const start = performance.now();
      const step = (now) => {
        const t = still ? 1 : Math.max(0, Math.min(1, (now - start) / 600));
        const k = 1 - (1 - t) ** 3;
        projection.rotate([l0 + turn * k, p0 + (-p.lat - p0) * k]);
        zoom = z0 + (z1 - z0) * k;
        draw();
        if (t < 1) requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    },
  };
}

export async function amapView(id, key, onMove) {
  window._AMapSecurityConfig = { serviceHost: `${location.origin}/_AMapService` };
  await new Promise((resolve, reject) => {
    const script = document.createElement('script');
    Object.assign(script, { src: 'https://webapi.amap.com/loader.js', onload: resolve, onerror: () => reject(new Error('loader failed')) });
    document.head.append(script);
  });
  const AMap = await window.AMapLoader.load({ key, version: '2.0' });
  const home = innerWidth < 940 ? [3.7, [112, 33]] : [4.6, [108, 33]];
  const map = new AMap.Map(id, { zoom: home[0], center: home[1], viewMode: '3D' });
  for (const event of ['mapmove', 'zoomchange', 'resize', 'complete']) map.on(event, onMove);
  const COLORS = { walk: '#5b7a35', metro: '#8a5a9c', bus: '#2f6f8f', drive: '#2f6f8f' };
  let marks = [];
  const dot = (p, color, radius) => new AMap.CircleMarker({ center: [p.lng, p.lat], radius, fillColor: color, fillOpacity: 1, strokeColor: '#fff', strokeWeight: 2, zIndex: 50 });
  const label = (p, content) => {
    const span = document.createElement('span');
    span.className = 'map-label';
    span.textContent = content;
    return new AMap.Marker({ position: [p.lng, p.lat], content: span, anchor: 'bottom-center', offset: new AMap.Pixel(0, -12), zIndex: 60 });
  };
  const lines = (route) => route.parts.filter((p) => p.path.length > 1).map((p) => new AMap.Polyline({
    path: p.path, strokeColor: COLORS[p.kind], strokeWeight: 6, strokeOpacity: 0.9, strokeStyle: p.kind === 'walk' ? 'dashed' : 'solid', lineJoin: 'round', showDir: p.kind !== 'walk',
  }));
  function show(next) {
    map.remove(marks);
    marks = next;
    map.add(marks);
    onMove();
    // Leave room for the sheet: at the side on wide screens, at the bottom on phones.
    map.setFitView(marks, false, innerWidth >= 940 ? [90, 90, 60, 460] : [90, innerHeight * 0.66, 50, 50]);
  }
  return {
    redraw: onMove,
    crowded: () => map.getZoom() < 8,
    project(p) {
      // Up close, avatars would cover the route being shown.
      if (marks.length && map.getZoom() > 9) return null;
      const { x, y } = map.lngLatToContainer([p.lng, p.lat]);
      return Number.isFinite(x) ? [x, y] : null;
    },
    focus: (p, factor = 1) => map.setZoomAndCenter(Math.min(16, map.getZoom() + Math.log2(factor)), [p.lng, p.lat]),
    showMeetup({ hub, from, places }) {
      show([...from.flatMap((p) => [dot(p, '#17324d', 7), label(p, short(p.name))]), ...places.map((p) => dot(p, '#d68a1f', 6)), dot(hub, '#c8412b', 11), label(hub, hub.name)]);
    },
    addRoute(route) {
      const more = lines(route);
      marks.push(...more);
      map.add(more);
    },
    showRoute(route, to) {
      show([...lines(route), dot(route.from, '#17324d', 8), label(route.from, short(route.from.name)), dot(to, '#c8412b', 10), label(to, short(to.name))]);
    },
    clear() {
      map.remove(marks);
      marks = [];
    },
    // Back from a route to where everyone lives.
    home() {
      if (!marks.length) return;
      this.clear();
      map.setZoomAndCenter(...home);
      onMove();
    },
  };
}
const short = (name) => name.replace(/[（(].*$/, '');
