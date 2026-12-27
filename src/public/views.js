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
    projection.translate([width / 2, height / 2]).scale(Math.min(width, height) * 0.43 * zoom);
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, width, height);
    const fill = (shape, color) => { ctx.beginPath(); path(shape); ctx.fillStyle = color; ctx.fill(); };
    const line = (shape, color) => { ctx.beginPath(); path(shape); ctx.strokeStyle = color; ctx.lineWidth = 1; ctx.stroke(); };
    fill({ type: 'Sphere' }, '#bcd6e3');
    line(geoGraticule10(), '#ffffff55');
    fill(land, '#fbf8ef');
    line(land, '#8fb0c1');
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
  const AMap = await window.AMapLoader.load({ key, version: '2.0', plugins: ['AMap.Scale'] });
  const map = new AMap.Map(id, { zoom: 4.6, center: [108, 34], viewMode: '3D', mapStyle: 'amap://styles/whitesmoke' });
  map.addControl(new AMap.Scale());
  for (const event of ['mapmove', 'zoomchange', 'resize', 'complete']) map.on(event, onMove);
  let marks = [];
  return {
    redraw: onMove,
    project(p) {
      const { x, y } = map.lngLatToContainer([p.lng, p.lat]);
      return Number.isFinite(x) ? [x, y] : null;
    },
    focus: (p, factor = 1) => map.setZoomAndCenter(Math.min(16, map.getZoom() + Math.log2(factor)), [p.lng, p.lat]),
    showMeetup({ hub, from, places }) {
      map.remove(marks);
      const mark = (p, color, radius) => new AMap.CircleMarker({ center: [p.lng, p.lat], radius, fillColor: color, fillOpacity: 1, strokeColor: '#fff', strokeWeight: 2, zIndex: 50 });
      const text = (p, label) => new AMap.Text({ position: [p.lng, p.lat], text: label, offset: new AMap.Pixel(0, -20) });
      marks = [...from.map((p) => mark(p, '#17324d', 7)), ...places.map((p) => mark(p, '#d68a1f', 6)), mark(hub, '#c8412b', 11), text(hub, hub.name)];
      map.add(marks);
      map.setFitView(marks, false, [90, 90, 60, innerWidth >= 760 ? 460 : 60]);
    },
  };
}
