/* otemp.app — Interactive Redesign Prototype Engine (Live Data + Bathymetry + Currents + HYCOM) */
(function () {
  'use strict';

  // ── App State ──
  const S = {
    lang: (navigator.language || '').toLowerCase().startsWith('ko') ? 'ko' : 'ko',
    unit: 'C',
    act: 'dive',         // dive | free | snork | surf
    tab: 'forecast',     // forecast | depth | season | shops
    stepH: 3,            // 3 | 1
    viewMode: 'flat',    // flat (z>=6) | globe (z<=5)
    layers: { depth: true, current: true, shops: false, storms: true, sst: true },
    spots: [],
    shops: [],
    storms: { storms: [], marine: [] },
    spot: null,
    hourly: null,        // merged 72h forecast
    selIdx: 0,           // selected hour index (default = now)
    nowIdx: 0,
    hycom: null,
    alerts: [],
    visM: null,
    favs: new Set(JSON.parse(localStorage.getItem('otemp.favs.v2') || '[]')),
    tide: null,          // { val, lat, lon }
    depthMeta: null,
    snap: 'half'         // mobile sheet: peek | half | full
  };

  // ── Localization Strings ──
  const I18N = {
    ko: {
      searchPh: '포인트·해변·섬 검색 (예: 모알보알, 제주, 라구나)',
      quickSpots: '인기 다이빙 · 서핑 지역',
      acts: { dive: '다이빙', free: '프리다이빙', snork: '스노클', surf: '서핑' },
      tabs: { forecast: '예보', depth: '수심·수온', season: '연간', shops: '샵·정보' },
      layers: { depth: '수심도', cur: '조류', shops: '샵', storms: '특보', sst: '수온 지도' },
      viewGlobe: '지구본', viewFlat: '평면 지도',
      legacy: '기존 화면',
      kTemp: '표층 수온', kWave: '수면 · 해안 쇄파', kWind: '바람 · 시야', kTide: '조석 · 조류',
      fcHint: '시간 칸을 누르면 지도 <strong>조석 보정 수심</strong>이 연동됩니다',
      tideCurve: '48시간 조석 곡선 (수심 라벨 연동)',
      profTitle: '수심별 수온 (표층 보정)',
      seasonTitle: '월별 평균 수온 · 추천 시즌',
      nearbyShops: '가까운 다이브샵 · 풀장',
      verdicts: { good: '입수 쾌적', warn: '주의 필요', bad: '입수 비권장' },
      rising: '밀물 ↗', falling: '썰물 ↘',
      now: '지금', copied: '링크 복사됨'
    },
    en: {
      searchPh: 'Search 2,000+ dive & surf spots (Moalboal, Jeju, Laguna)',
      quickSpots: 'Popular Dive & Surf Regions',
      acts: { dive: 'Scuba', free: 'Freedive', snork: 'Snorkel', surf: 'Surf' },
      tabs: { forecast: 'Forecast', depth: 'Depth', season: 'Seasonal', shops: 'Shops' },
      layers: { depth: 'Bathymetry', cur: 'Currents', shops: 'Shops', storms: 'Alerts', sst: 'SST Map' },
      viewGlobe: '3D Globe', viewFlat: 'Flat Map',
      legacy: 'Classic UI',
      kTemp: 'Surface Temp', kWave: 'Surface · Surf Break', kWind: 'Wind · Visibility', kTide: 'Tide · Current',
      fcHint: 'Tap any hour to preview <strong>tide-adjusted depth</strong> on the chart',
      tideCurve: '48h Tide Curve (synced to depth labels)',
      profTitle: 'Temp by Depth (Calibrated)',
      seasonTitle: 'Monthly Avg Sea Temp & Best Season',
      nearbyShops: 'Nearby Dive Shops & Pools',
      verdicts: { good: 'Great Conditions', warn: 'Use Caution', bad: 'Not Recommended' },
      rising: 'Rising ↗', falling: 'Falling ↘',
      now: 'Now', copied: 'Link copied'
    }
  };
  const T = () => I18N[S.lang] || I18N.ko;

  const $ = (id) => document.getElementById(id);
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const fmtTemp = (c) => c == null || !Number.isFinite(c) ? '--' : (S.unit === 'F' ? ((c * 9 / 5) + 32).toFixed(1) : c.toFixed(1));
  const tempUnit = () => S.unit === 'F' ? '°F' : '°C';
  const spotName = (sp) => (sp.names && sp.names[S.lang]) || (sp.names && sp.names.en) || sp.name || sp.label || 'Spot';
  const distKm = (la1, lo1, la2, lo2) => {
    const r = Math.PI / 180, dLa = (la2 - la1) * r, dLo = (lo2 - lo1) * r;
    const a = Math.sin(dLa / 2) ** 2 + Math.cos(la1 * r) * Math.cos(la2 * r) * Math.sin(dLo / 2) ** 2;
    return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  };
  const degArrow = (deg) => {
    const arrows = ['↓', '↙', '←', '↖', '↑', '↗', '→', '↘'];
    return arrows[Math.round((((deg || 0) % 360) + 360) % 360 / 45) % 8];
  };
  const suitRec = (c) => {
    if (c == null) return '—';
    if (S.lang === 'en') return c >= 27 ? 'Rashguard' : c >= 24 ? '3mm' : c >= 20 ? '5mm' : c >= 15 ? '7mm' : 'Drysuit';
    return c >= 27 ? '래시가드·2mm' : c >= 24 ? '3mm 슈트' : c >= 20 ? '5mm 슈트' : c >= 15 ? '7mm 슈트' : '드라이슈트';
  };

  // ── 1. Leaflet Map Initialization (Instant, Zero BIOS Delay; hands off to 3D Globe at z<=5) ──
  const map = L.map('map', {
    center: [9.961, 123.366],
    zoom: 14,
    zoomControl: false,
    minZoom: 5,
    maxZoom: 18,
    preferCanvas: true
  });

  L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
    maxZoom: 18,
    maxNativeZoom: 17,
    attribution: 'Esri Satellite · otemp Bathymetry'
  }).addTo(map);

  L.control.scale({ position: 'bottomright', imperial: false, maxWidth: 110 }).addTo(map);

  // Custom panes for crisp visual layering
  map.createPane('depthPane').style.zIndex = 310;
  map.createPane('curPane').style.zIndex = 360;
  map.createPane('stormPane').style.zIndex = 380;
  map.createPane('spotPane').style.zIndex = 430;

  // ── 2. Live Bathymetry Layer (v=34 Vector Tiles + Interactive Tide-Offset Labels) ──
  const DFILL = {
    1: ['#67e8f9', 0.17], 5: ['#7dd3fc', 0.12], 10: ['#38bdf8', 0.09],
    20: ['#0ea5e9', 0.09], 30: ['#0284c7', 0.09], 40: ['#0369a1', 0.09],
    50: ['#075985', 0.09], 60: ['#0c4a6e', 0.10], 80: ['#082f49', 0.10],
    100: ['#041e33', 0.12], 120: ['#03182b', 0.12], 150: ['#021224', 0.14]
  };
  const dCache = new Map();
  const dInflight = new Map();
  const dLabelLayer = L.layerGroup().addTo(map);
  let labelTimer = null;

  const tileX = (lon, z = 13) => Math.floor((lon + 180) / 360 * (1 << z));
  const tileY = (lat, z = 13) => {
    const r = lat * Math.PI / 180;
    return Math.floor((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * (1 << z));
  };
  const inUsZone = (la, lo) => (lo < -60 && la > 15) || (lo < -150 && la > 15 && la < 30) || (lo > 144 && lo < 146.5 && la > 13 && la < 21);

  function extractDepthLabels(d) {
    const t = d && d.tile; if (!t || !d.Ln) return [];
    const out = [];
    const toLat = (qy) => t.n - qy / 4096 * (t.n - t.s);
    const toLon = (qx) => t.w + qx / 4096 * (t.e - t.w);
    Object.keys(d.Ln).forEach(k => {
      const depth = +k; if (!depth || depth < 2) return;
      const minSpan = depth < 5 ? 180 : 90;
      (d.Ln[k] || []).forEach(arr => {
        if (!arr || arr.length < 8) return;
        let x = 0, y = 0, mnx = Infinity, mxx = -Infinity, mny = Infinity, mxy = -Infinity;
        const pts = [];
        for (let i = 0; i < arr.length; i += 2) {
          x += arr[i]; y += arr[i + 1];
          if (x < mnx) mnx = x; if (x > mxx) mxx = x;
          if (y < mny) mny = y; if (y > mxy) mxy = y;
          pts.push([x, y]);
        }
        if (Math.max(mxx - mnx, mxy - mny) < minSpan && pts.length < 10) return;
        for (let pt = 0; pt < pts.length; pt++) {
          if (pt % 6 === 3) out.push([toLat(pts[pt][1]), toLon(pts[pt][0]), depth]);
        }
      });
    });
    return out;
  }

  function fetchDepthTile(key) {
    if (dCache.has(key)) return Promise.resolve(dCache.get(key));
    if (dInflight.has(key)) return dInflight.get(key);
    const is15 = key.startsWith('15_');
    const parts = key.split('_');
    const x = is15 ? parts[1] : parts[0], y = is15 ? parts[2] : parts[1];
    const url = is15
      ? `/api/spotobs?svc=dvec&z=15&x=${x}&y=${y}&v=34`
      : `/api/spotobs?svc=dvec&x=${x}&y=${y}&v=34`;
    const p = fetch(url).then(r => r.json()).then(d => {
      const ent = (d && d.ok && d.v === 2 && !d.empty)
        ? { ok: true, raw: d, lbl: extractDepthLabels(d) }
        : { ok: false, landOnly: !!(d && d.landOnly) };
      dCache.set(key, ent);
      dInflight.delete(key);
      scheduleLabels();
      updateDepthSourceHint();
      return ent;
    }).catch(() => {
      dInflight.delete(key);
      return { ok: false };
    });
    dInflight.set(key, p);
    return p;
  }

  function drawVecTile(ctx, d, z, dpr, u0, v0, span, ox, oy, sw, sh) {
    if (!d || d.v !== 2) return;
    const kx = sw / span, ky = sh / span;
    ctx.save();
    ctx.beginPath();
    ctx.rect(ox, oy, sw, sh);
    ctx.clip();

    if (Array.isArray(d.F)) {
      for (const [depth, polys] of d.F) {
        const c = DFILL[depth] || ['#0c4a6e', 0.1];
        ctx.fillStyle = c[0];
        ctx.globalAlpha = c[1];
        ctx.beginPath();
        for (const poly of polys) {
          for (const arr of poly) {
            if (arr.length < 6) continue;
            let x = arr[0], y = arr[1];
            ctx.moveTo((x - u0) * kx + ox, (y - v0) * ky + oy);
            for (let i = 2; i < arr.length; i += 2) {
              x += arr[i]; y += arr[i + 1];
              ctx.lineTo((x - u0) * kx + ox, (y - v0) * ky + oy);
            }
            ctx.closePath();
          }
        }
        ctx.fill('evenodd');
      }
    }

    if (d.Ln) {
      const allow12 = { '10': 1, '20': 1, '30': 1, '40': 1 };
      const allow13 = { '10': 1, '20': 1, '30': 1, '40': 1, '60': 1, '80': 1, '100': 1 };
      ctx.strokeStyle = '#ffffff';
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      for (const k of Object.keys(d.Ln)) {
        if (z <= 12 && !allow12[k]) continue;
        if (z === 13 && !allow13[k]) continue;
        const lines = d.Ln[k];
        if (!lines || !lines.length) continue;
        const depth = +k;
        const strong = k === '10' || k === '20' || k === '30' || k === '40';
        const shallow = depth < 10;
        ctx.lineWidth = (strong ? 1.45 : shallow ? 0.9 : 0.78) * dpr;
        ctx.globalAlpha = strong ? 0.84 : shallow ? 0.58 : 0.40;
        ctx.setLineDash(shallow ? [3 * dpr, 4 * dpr] : []);
        ctx.beginPath();
        for (const arr of lines) {
          if (arr.length < 4) continue;
          let x = arr[0], y = arr[1];
          ctx.moveTo((x - u0) * kx + ox, (y - v0) * ky + oy);
          for (let i = 2; i < arr.length; i += 2) {
            x += arr[i]; y += arr[i + 1];
            ctx.lineTo((x - u0) * kx + ox, (y - v0) * ky + oy);
          }
        }
        ctx.stroke();
      }
      ctx.setLineDash([]);
    }

    if (Array.isArray(d.Ld) && d.Ld.length) {
      ctx.strokeStyle = '#ffffff';
      ctx.globalAlpha = 0.85;
      ctx.lineWidth = 1.0 * dpr;
      ctx.beginPath();
      const onCut = (a, b, c, e) => (a <= 1 && c <= 1) || (a >= 4095 && c >= 4095) || (b <= 1 && e <= 1) || (b >= 4095 && e >= 4095);
      for (const arr of d.Ld) {
        if (arr.length < 6) continue;
        let x = arr[0], y = arr[1], x0 = x, y0 = y;
        for (let i = 2; i < arr.length; i += 2) {
          const nx = x + arr[i], ny = y + arr[i + 1];
          if (!onCut(x, y, nx, ny)) {
            ctx.moveTo((x - u0) * kx + ox, (y - v0) * ky + oy);
            ctx.lineTo((nx - u0) * kx + ox, (ny - v0) * ky + oy);
          }
          x = nx; y = ny;
        }
        if (!onCut(x, y, x0, y0)) {
          ctx.moveTo((x - u0) * kx + ox, (y - v0) * ky + oy);
          ctx.lineTo((x0 - u0) * kx + ox, (y0 - v0) * ky + oy);
        }
      }
      ctx.stroke();
    }
    ctx.restore();
  }

  const DepthGrid = L.GridLayer.extend({
    createTile(coords, done) {
      const tile = document.createElement('canvas');
      const z = coords.z;
      const dpr = z >= 14 ? Math.min(window.devicePixelRatio || 1, 2) : 1;
      const sz = 256 * dpr;
      tile.width = sz; tile.height = sz;
      tile.style.width = '256px'; tile.style.height = '256px';
      const ctx = tile.getContext('2d');
      if (!ctx || z < 12 || !S.layers.depth) { setTimeout(() => done(null, tile), 0); return tile; }

      if (z >= 13) {
        const s13 = 1 << (z - 13);
        const x13 = Math.floor(coords.x / s13), y13 = Math.floor(coords.y / s13);
        const rx = ((coords.x % s13) + s13) % s13, ry = ((coords.y % s13) + s13) % s13;
        const span = 4096 / s13, u0 = rx * span, v0 = ry * span;
        const draw13 = () => fetchDepthTile(`${x13}_${y13}`).then(e => {
          if (e.ok) drawVecTile(ctx, e.raw, z, dpr, u0, v0, span, 0, 0, sz, sz);
          done(null, tile);
        });
        if (z >= 15) {
          const s15 = 1 << (z - 15);
          const x15 = Math.floor(coords.x / s15), y15 = Math.floor(coords.y / s15);
          const n = 1 << 15;
          const cLon = (x15 + 0.5) / n * 360 - 180;
          const cLat = Math.atan(Math.sinh(Math.PI * (1 - 2 * (y15 + 0.5) / n))) * 180 / Math.PI;
          if (inUsZone(cLat, cLon)) {
            const rx15 = ((coords.x % s15) + s15) % s15, ry15 = ((coords.y % s15) + s15) % s15;
            const sp15 = 4096 / s15;
            fetchDepthTile(`15_${x15}_${y15}`).then(e => {
              if (e.ok) { drawVecTile(ctx, e.raw, z, dpr, rx15 * sp15, ry15 * sp15, sp15, 0, 0, sz, sz); done(null, tile); }
              else if (e.landOnly) done(null, tile);
              else draw13();
            });
          } else draw13();
        } else draw13();
      } else {
        const half = sz / 2;
        let left = 4;
        for (let oy = 0; oy < 2; oy++) for (let ox = 0; ox < 2; ox++) {
          fetchDepthTile(`${coords.x * 2 + ox}_${coords.y * 2 + oy}`).then(e => {
            if (e.ok) drawVecTile(ctx, e.raw, z, dpr, 0, 0, 4096, ox * half, oy * half, half, half);
            if (--left === 0) done(null, tile);
          });
        }
      }
      return tile;
    }
  });
  const depthLayer = new DepthGrid({ pane: 'depthPane', updateWhenIdle: true, updateWhenZooming: false }).addTo(map);

  function scheduleLabels() {
    clearTimeout(labelTimer);
    labelTimer = setTimeout(renderDepthLabels, 110);
  }

  function activeTideInfo() {
    if (!S.tide || !Number.isFinite(S.tide.val)) return null;
    const c = map.getCenter();
    if (distKm(c.lat, c.lng, S.tide.lat, S.tide.lon) > 150) return null;
    const v = Math.round(S.tide.val * 10) / 10;
    if (Math.abs(v) < 0.05) return null;
    return { str: (v > 0 ? '+' : '') + v.toFixed(1), cls: v > 0 ? ' hi' : ' lo' };
  }

  function renderDepthLabels() {
    dLabelLayer.clearLayers();
    const z = map.getZoom();
    if (!S.layers.depth || z < 12) return;
    const b = map.getBounds().pad(-0.05), c = map.getCenter();
    const x0 = tileX(b.getWest()), x1 = tileX(b.getEast()), y0 = tileY(b.getNorth()), y1 = tileY(b.getSouth());
    if ((x1 - x0 + 1) * (y1 - y0 + 1) > 48) return;

    const cand = {};
    const collect = (e) => {
      if (!e || !e.ok || !e.lbl) return;
      for (const p of e.lbl) {
        if (z <= 12 && p[2] > 40) continue;
        if (z < 14 && p[2] < 5) continue;
        if (!b.contains([p[0], p[1]])) continue;
        (cand[p[2]] = cand[p[2]] || []).push([c.distanceTo([p[0], p[1]]), p]);
      }
    };
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) collect(dCache.get(`${x}_${y}`));

    const tide = activeTideInfo();
    const placed = [], maxLbl = window.innerWidth < 600 ? 15 : 28;
    const KEY = [5, 10, 20, 30, 40];
    const levels = Object.keys(cand).map(Number).sort((a, b2) => a - b2);
    levels.forEach(k => cand[k].sort((a, b2) => a[0] - b2[0]));

    const put = (k, gap) => {
      if (placed.length >= maxLbl || !cand[k]) return;
      const showTide = !!(tide && k <= 40);
      const effGap = showTide ? Math.max(gap, 60) : gap;
      const html = showTide ? `${k}<span class="dl-t${tide.cls}">(${tide.str})</span>m` : `${k}m`;
      const w = showTide ? 74 : 30;
      for (const [, p] of cand[k]) {
        const px = map.latLngToContainerPoint([p[0], p[1]]);
        if (placed.every(q => q.distanceTo(px) > effGap)) {
          placed.push(px);
          dLabelLayer.addLayer(L.marker([p[0], p[1]], {
            interactive: false, keyboard: false,
            icon: L.divIcon({ className: 'depth-lbl' + (KEY.includes(k) ? '' : ' sm'), html, iconSize: [w, 15], iconAnchor: [w / 2, 7] })
          }));
          return;
        }
      }
    };
    KEY.forEach(k => put(k, 44));
    levels.filter(k => !KEY.includes(k)).forEach(k => put(k, 66));
    levels.forEach(k => put(k, 165));
  }

  function updateDepthSourceHint() {
    const z = map.getZoom();
    const el = $('ly-depth-src');
    if (z < 12) { el.textContent = 'Z12+'; return; }
    const la = S.spot ? S.spot.lat : map.getCenter().lat;
    const lo = S.spot ? S.spot.lon : map.getCenter().lng;
    const e = dCache.get(`${tileX(lo)}_${tileY(la)}`);
    if (!e || !e.ok) { el.textContent = `Z${z}`; return; }
    const r = e.raw;
    const txt = r.bag ? `NOAA ${r.res || 8}m` : r.src === 'khoa' ? 'KHOA 150m' : r.src === 'emodnet' ? 'EMODnet' : r.src === 'noaa' ? `NOAA ${r.res || 30}m` : 'GMRT+ACA';
    el.textContent = txt;
    S.depthMeta = txt;
    renderSpotMetaCard();
  }

  // ── 3. Terrain-Aware Coastal Current Arrows (exact current-terrain.js land/sea mask) ──
  const curLayer = L.layerGroup().addTo(map);
  const coastCache = new Map();

  function buildWallSegs(walls, lat0) {
    const kx = 111320 * Math.cos(lat0 * Math.PI / 180), ky = 111320, segs = [];
    for (const l of (walls || [])) {
      const n0 = segs.length;
      for (let i = 0; i < l.length - 1; i++) {
        const ax = l[i][1] * kx, ay = l[i][0] * ky, bx = l[i + 1][1] * kx, by = l[i + 1][0] * ky;
        const dx = bx - ax, dy = by - ay, L2 = Math.hypot(dx, dy);
        if (!(L2 > 0)) continue;
        segs.push({ ax, ay, bx, by, dx, dy, L: L2, sx: dy / L2, sy: -dx / L2, first: segs.length === n0, last: false,
          x0: Math.min(ax, bx), x1: Math.max(ax, bx), y0: Math.min(ay, by), y1: Math.max(ay, by) });
      }
      if (segs.length > n0) segs[segs.length - 1].last = true;
    }
    return { kx, ky, segs };
  }

  function nearWall(x, y, W, R) {
    let best = null;
    for (let i = 0; i < W.segs.length; i++) {
      const g = W.segs[i];
      if (x < g.x0 - R || x > g.x1 + R || y < g.y0 - R || y > g.y1 + R) continue;
      let t = ((x - g.ax) * g.dx + (y - g.ay) * g.dy) / (g.L * g.L);
      t = clamp(t, 0, 1);
      const px = g.ax + t * g.dx, py = g.ay + t * g.dy, d = Math.hypot(x - px, y - py);
      if (!best || d < best.d - 1e-6) best = { d, i, t, px, py };
    }
    if (!best) return null;
    const g = W.segs[best.i]; let nx = g.sx, ny = g.sy;
    if (best.t <= 0 && !g.first) { const h = W.segs[best.i - 1]; nx += h.sx; ny += h.sy; }
    else if (best.t >= 1 && !g.last) { const h = W.segs[best.i + 1]; nx += h.sx; ny += h.sy; }
    const nl = Math.hypot(nx, ny) || 1; nx /= nl; ny /= nl;
    const side = (x - best.px) * nx + (y - best.py) * ny;
    return { d: best.d, nx, ny, land: side < -0.5 };
  }

  function inPoly(la, lo, poly) {
    let c = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const a = poly[i], b = poly[j];
      if (((a[0] > la) !== (b[0] > la)) && (lo < (b[1] - a[1]) * (la - a[0]) / (b[0] - a[0]) + a[1])) c = !c;
    }
    return c;
  }

  function renderCurrentArrows() {
    curLayer.clearLayers();
    if (!S.layers.current || !S.spot || !S.hourly || map.getZoom() < 13) return;
    const h = S.hourly[S.selIdx];
    if (!h || !(h.curSpeed > 0.03)) return;
    const key = `${S.spot.lat.toFixed(2)}_${S.spot.lon.toFixed(2)}`;
    const coast = coastCache.get(key);
    if (!coast) {
      coastCache.set(key, { loading: true });
      fetch(`/api/spotobs?svc=coast&lat=${S.spot.lat.toFixed(2)}&lon=${S.spot.lon.toFixed(2)}&v=2`)
        .then(r => r.json())
        .then(j => {
          coastCache.set(key, j && j.ok ? { W: buildWallSegs(j.walls, S.spot.lat), isl: j.islands || [] } : { empty: true });
          renderCurrentArrows();
        }).catch(() => {});
      return;
    }
    if (coast.loading || coast.empty || !coast.W || !coast.W.segs.length) return;

    const W = coast.W, isl = coast.isl;
    const sz = map.getSize(), step = 50;
    const U = h.curSpeed, toRad = (h.curDir || 0) * Math.PI / 180;
    const ux0 = Math.sin(toRad), uy0 = Math.cos(toRad);

    for (let py = step / 2; py < sz.y; py += step) {
      for (let px = step / 2; px < sz.x; px += step) {
        const ll = map.containerPointToLatLng([px, py]);
        if (isl.some(p => inPoly(ll.lat, ll.lng, p))) continue;
        const nw = nearWall(ll.lng * W.kx, ll.lat * W.ky, W, 1100);
        if (!nw || nw.land) continue;

        // Deflect flow tangent to shoreline near wall
        let vx = ux0, vy = uy0;
        const e = Math.exp(-nw.d / 160);
        const vn = vx * nw.nx + vy * nw.ny;
        if (vn < 0) { vx -= vn * nw.nx * e; vy -= vn * nw.ny * e; }
        const sp = Math.hypot(vx, vy) || 1;
        const ang = Math.atan2(vx, vy);
        const len = clamp(10 + U * 22, 10, 26);
        const op = clamp(0.55 - 0.32 * (nw.d / 1100), 0.22, 0.56);
        const col = U >= 0.65 ? '#fbbf24' : '#34d399';
        const x2 = px + Math.sin(ang) * len, y2 = py - Math.cos(ang) * len;
        const hx = Math.sin(ang), hy = -Math.cos(ang);
        const P = (x, y) => map.containerPointToLatLng([x, y]);
        L.polyline([P(px, py), P(x2, y2)], { color: col, weight: 1.5, opacity: op, interactive: false, pane: 'curPane' }).addTo(curLayer);
        L.polyline([P(x2 - hx * 5.5 - hy * 3.5, y2 - hy * 5.5 + hx * 3.5), P(x2, y2), P(x2 - hx * 5.5 + hy * 3.5, y2 - hy * 5.5 - hx * 3.5)], { color: col, weight: 1.5, opacity: op, interactive: false, pane: 'curPane' }).addTo(curLayer);
      }
    }
  }

  // ── 4. Spot Markers (Smart Screen-Space Culling — Zero Label Overlap) ──
  const spotLayer = L.layerGroup().addTo(map);
  const shopLayer = L.layerGroup().addTo(map);
  const stormLayer = L.layerGroup().addTo(map);

  function renderSpotMarkers() {
    spotLayer.clearLayers();
    if (!S.spots.length) return;
    const b = map.getBounds().pad(0.08);
    const z = map.getZoom();
    const minGap = z >= 14 ? 44 : z >= 11 ? 58 : 74;
    const placed = [];

    // Always place active spot first
    const ordered = S.spots.filter(sp => b.contains([sp.lat, sp.lon]));
    if (S.spot) {
      ordered.sort((a, b2) => (a.no === S.spot.no ? -1 : b2.no === S.spot.no ? 1 : 0));
    }

    let count = 0;
    for (const sp of ordered) {
      if (count >= 38) break;
      const isAct = S.spot && sp.no === S.spot.no;
      const pt = map.latLngToContainerPoint([sp.lat, sp.lon]);
      if (!isAct && placed.some(p => Math.abs(p.x - pt.x) < (z >= 13 ? 118 : 96) && Math.abs(p.y - pt.y) < 28)) continue;
      placed.push(pt);
      count++;
      const label = z >= 10 || isAct ? `<span class="ot-spot-tag">${spotName(sp)}</span>` : '';
      const icon = L.divIcon({
        className: 'ot-spot-wrap',
        html: `<div class="ot-spot-pin${isAct ? ' active' : ''}"><span class="ot-spot-dot"></span>${label}</div>`,
        iconSize: [0, 0],
        iconAnchor: [0, 0]
      });
      const m = L.marker([sp.lat, sp.lon], { icon, pane: 'spotPane', zIndexOffset: isAct ? 1000 : 0 });
      m.on('click', () => selectSpot(sp, { fly: false }));
      spotLayer.addLayer(m);
    }
  }

  function renderShopPins() {
    shopLayer.clearLayers();
    if (!S.layers.shops || !S.shops.length) return;
    const b = map.getBounds().pad(0.1);
    let n = 0;
    for (const sh of S.shops) {
      if (n >= 50 || !b.contains([sh.lat, sh.lon])) continue;
      n++;
      const m = L.marker([sh.lat, sh.lon], {
        pane: 'spotPane',
        icon: L.divIcon({ className: '', html: '<div class="ot-shop-pin" title="' + sh.name + '">🤿</div>', iconSize: [24, 24], iconAnchor: [12, 12] })
      });
      m.bindTooltip(sh.name, { direction: 'top', offset: [0, -10] });
      shopLayer.addLayer(m);
    }
  }

  function renderStormsOnMap() {
    stormLayer.clearLayers();
    const stList = S.storms.storms || [];
    const marList = S.storms.marine || [];
    const tot = stList.length + marList.length;
    $('ly-storm-cnt').textContent = tot > 0 ? String(tot) : '';
    if (!S.layers.storms) return;
    for (const st of stList) {
      if (Array.isArray(st.track) && st.track.length > 1) {
        L.polyline(st.track.map(p => [p.lat, p.lon]), { color: '#f87171', weight: 2, dashArray: '5 5', pane: 'stormPane' }).addTo(stormLayer);
      }
      if (Number.isFinite(st.lat) && Number.isFinite(st.lon)) {
        L.marker([st.lat, st.lon], {
          pane: 'stormPane',
          icon: L.divIcon({ className: '', html: `<div style="font-size:20px;filter:drop-shadow(0 2px 6px #000)" title="${st.name || 'Storm'}">🌀</div>`, iconSize: [24, 24], iconAnchor: [12, 12] })
        }).addTo(stormLayer);
      }
    }
  }

  // ── 5. Wave Physics (Komar-Gaughan Coastal Shoaling) & Go/No-Go Activity Engine ──
  function evalWaves(w) {
    const swH = w.swH || 0, swP = w.swP || 8, chop = w.chop || 0, wvH = w.wvH || 0;
    const slopeFeel = Math.min(0.45, Math.pow(8.5 / Math.max(5.5, swP), 2.2) * 0.35);
    const surfaceH = Math.max(0.05, Math.hypot(chop, swH * slopeFeel));
    const hEff = Math.hypot(swH, chop * 0.85) || wvH;
    const tEff = swH >= chop ? swP : Math.max(5, w.chopP || swP);
    const hbRaw = hEff > 0.05 ? 0.616 * Math.pow(Math.max(4, tEff) * hEff * hEff, 0.4) : 0;
    const breakH = Math.max(surfaceH, hbRaw);
    return { surfaceH: +surfaceH.toFixed(2), breakH: +breakH.toFixed(2), swH: +swH.toFixed(1), swP: Math.round(swP) };
  }

  function evaluateVerdict(h) {
    const act = S.act;
    const sf = h.surfaceH, br = h.breakH, wd = h.wind || 0, cur = h.curSpeed || 0;
    let level = 'good', reason = '';
    if (act === 'surf') {
      if (br >= 0.8 && br <= 2.6 && wd <= 9) { level = 'good'; reason = S.lang === 'ko' ? `서핑 적합 쇄파 ${br.toFixed(1)}m · 너울 ${h.swP}초` : `Clean ${br.toFixed(1)}m surf · ${h.swP}s swell`; }
      else if (br < 0.5) { level = 'warn'; reason = S.lang === 'ko' ? `파도가 작음 (${br.toFixed(1)}m · 장판)` : `Small surf (${br.toFixed(1)}m flat)`; }
      else if (br > 3.2 || wd > 13) { level = 'bad'; reason = S.lang === 'ko' ? `대형 쇄파(${br.toFixed(1)}m) · 강풍 주의` : `Heavy surf (${br.toFixed(1)}m) · strong wind`; }
      else { level = 'warn'; reason = S.lang === 'ko' ? `보통 파도 ${br.toFixed(1)}m · 바람 ${wd.toFixed(0)}m/s` : `Moderate ${br.toFixed(1)}m · wind ${wd.toFixed(0)}m/s`; }
    } else {
      const limBad = act === 'snork' ? [0.9, 1.6, 10] : act === 'free' ? [1.1, 2.0, 11] : [1.3, 2.5, 13];
      const limWarn = act === 'snork' ? [0.45, 0.9, 6] : act === 'free' ? [0.55, 1.2, 7] : [0.7, 1.5, 8.5];
      if (sf >= limBad[0] || br >= limBad[1] || wd >= limBad[2] || cur >= 1.1) {
        level = 'bad';
        reason = S.lang === 'ko'
          ? `수면 ${sf.toFixed(1)}m · 해안 쇄파 ${br.toFixed(1)}m로 거침`
          : `Rough sea (${sf.toFixed(1)}m) · ${br.toFixed(1)}m shore break`;
      } else if (sf >= limWarn[0] || br >= limWarn[1] || wd >= limWarn[2] || cur >= 0.6) {
        level = 'warn';
        reason = S.lang === 'ko'
          ? `해안 쇄파 ${br.toFixed(1)}m · 입출수 시 주의 · ${suitRec(h.temp)}`
          : `Shore break ${br.toFixed(1)}m · careful entry · ${suitRec(h.temp)}`;
      } else {
        level = 'good';
        reason = S.lang === 'ko'
          ? `수면 잔잔(${sf.toFixed(1)}m) · 해안 쇄파 약함 · 권장 ${suitRec(h.temp)}`
          : `Calm surface (${sf.toFixed(1)}m) · mild entry · ${suitRec(h.temp)}`;
      }
    }
    return { level, reason };
  }

  // ── 6. Fetch Live Spot Telemetry (Same-Origin Cached Proxy + Direct Open-Meteo Fallback + HYCOM) ──
  const fcCache = new Map();
  const FC_TTL = 15 * 60 * 1000;

  async function fetchJsonSafe(url, timeoutMs = 10000, retries = 1) {
    let lastErr;
    for (let i = 0; i <= retries; i++) {
      const ac = new AbortController();
      const tm = setTimeout(() => ac.abort(), timeoutMs);
      try {
        const r = await fetch(url, { signal: ac.signal });
        clearTimeout(tm);
        if (r.status === 429 || r.status >= 500) {
          lastErr = new Error('HTTP ' + r.status);
          if (i < retries) { await new Promise(w => setTimeout(w, 650 * (i + 1))); continue; }
          throw lastErr;
        }
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const j = await r.json();
        if (j && j.error) throw new Error(j.reason || 'api error');
        return j;
      } catch (e) {
        clearTimeout(tm);
        lastErr = e;
        if (i < retries) await new Promise(w => setTimeout(w, 450 * (i + 1)));
      }
    }
    throw lastErr || new Error('fetch failed');
  }

  function readSessionFc(key) {
    const mem = fcCache.get(key);
    if (mem && Date.now() - mem.at < FC_TTL) return mem.data;
    try {
      const raw = sessionStorage.getItem('otemp.fc.' + key);
      if (raw) {
        const obj = JSON.parse(raw);
        if (obj && Date.now() - obj.at < FC_TTL && (obj.data?.marine || obj.data?.weather)) {
          fcCache.set(key, obj);
          return obj.data;
        }
      }
    } catch (_) {}
    return null;
  }

  function saveSessionFc(key, data) {
    const ent = { at: Date.now(), data };
    fcCache.set(key, ent);
    try { sessionStorage.setItem('otemp.fc.' + key, JSON.stringify(ent)); } catch (_) {}
  }

  async function loadSpotForecast(lat, lon) {
    const cLa = (Math.round(lat * 50) / 50).toFixed(2);
    const cLo = (Math.round(lon * 50) / 50).toFixed(2);
    const key = `${cLa}_${cLo}`;
    const cached = readSessionFc(key);
    if (cached) return cached;

    // 1) Primary: Same-origin CDN-cached proxy (immune to CORS, adblockers, and user-IP Open-Meteo 429)
    try {
      const j = await fetchJsonSafe(`/api/world?_h=forecast&lat=${cLa}&lon=${cLo}`, 11000, 1);
      if (j && j.ok && (j.marine?.hourly?.time?.length || j.weather?.hourly?.time?.length)) {
        const out = { marine: j.marine || null, weather: j.weather || null };
        saveSessionFc(key, out);
        return out;
      }
    } catch (_) {}

    // 2) Fallback: Direct Open-Meteo Marine + Weather (Promise.allSettled so partial data still renders)
    const la = lat.toFixed(4), lo = lon.toFixed(4);
    const marineUrl = `https://marine-api.open-meteo.com/v1/marine?latitude=${la}&longitude=${lo}&hourly=wave_height,wave_period,swell_wave_height,swell_wave_period,wind_wave_height,wind_wave_period,sea_surface_temperature,ocean_current_velocity,ocean_current_direction,sea_level_height_msl&past_days=1&forecast_days=3&timezone=auto`;
    const weatherUrl = `https://api.open-meteo.com/v1/forecast?latitude=${la}&longitude=${lo}&hourly=wind_speed_10m,wind_direction_10m,wind_gusts_10m&wind_speed_unit=ms&past_days=1&forecast_days=3&timezone=auto`;
    const [ms, ws] = await Promise.allSettled([fetchJsonSafe(marineUrl, 10000, 1), fetchJsonSafe(weatherUrl, 10000, 1)]);
    const marine = ms.status === 'fulfilled' ? ms.value : null;
    const weather = ws.status === 'fulfilled' ? ws.value : null;
    if (!marine?.hourly?.time?.length && !weather?.hourly?.time?.length) {
      throw new Error('forecast unavailable');
    }
    const out = { marine, weather };
    saveSessionFc(key, out);
    return out;
  }

  function parseIsoLocalUtc(ts) {
    if (!ts) return NaN;
    return Date.parse(ts.length === 16 ? ts + ':00Z' : (ts.endsWith('Z') ? ts : ts + 'Z'));
  }

  async function selectSpot(sp, opts = {}) {
    S.spot = sp;
    S.hourly = null;
    S.hycom = null;
    S.alerts = [];
    S.visM = null;
    $('spot-title').textContent = spotName(sp);
    $('reopen-spot-name').textContent = spotName(sp);
    $('spot-region').textContent = [sp.country, `${sp.lat.toFixed(3)}°, ${sp.lon.toFixed(3)}°`].filter(Boolean).join(' · ');
    $('spot-src-txt').textContent = sp.network || 'Marine Model';
    $('verdict-label').textContent = S.lang === 'ko' ? '분석 중' : 'Loading';
    $('verdict-summary').textContent = S.lang === 'ko' ? '실시간 해양·기상 데이터를 불러오고 있습니다.' : 'Fetching live marine & weather telemetry...';
    updateFavBtn();

    if (opts.fly !== false) {
      if (S.viewMode === 'globe') exitGlobeMode(sp.lat, sp.lon, 14);
      else map.flyTo([sp.lat, sp.lon], Math.max(map.getZoom(), 14), { duration: 0.65 });
    }
    renderSpotMarkers();
    renderNearbyShops();
    renderSpotMetaCard();
    renderSeasonChart();

    // Update URL cleanly without reload
    try {
      const u = new URL(location.href);
      u.searchParams.set('no', sp.no);
      history.replaceState(null, '', u);
    } catch (_) {}

    const la = sp.lat.toFixed(4), lo = sp.lon.toFixed(4);

    // Secondary background fetches: HYCOM 3D depth profile + marine alerts + visibility
    fetch(`/api/hycom?lat=${la}&lon=${lo}`).then(r => r.json()).then(j => {
      if (S.spot !== sp) return;
      S.hycom = j && j.ok ? j : null;
      renderDepthProfile();
      // If primary forecast failed or is still empty, surface HYCOM temp so user never sees blank --°C
      if (!S.hourly && S.hycom && Array.isArray(S.hycom.temps) && Number.isFinite(S.hycom.temps[0])) {
        const t0 = S.hycom.temps[0];
        $('kpi-temp').innerHTML = `${fmtTemp(t0)}<span class="kpi-unit">${tempUnit()}</span>`;
        $('kpi-suit-tag').textContent = suitRec(t0);
        $('peek-temp').textContent = fmtTemp(t0) + tempUnit();
      }
    }).catch(() => {});

    fetch(`/api/storms?svc=alerts&lat=${la}&lon=${lo}`).then(r => r.json()).then(j => {
      if (S.spot !== sp) return;
      S.alerts = (j && j.ok && Array.isArray(j.alerts)) ? j.alerts : [];
      renderAlertsBanner();
    }).catch(() => {});

    fetch(`/api/visibility?lat=${la}&lon=${lo}`).then(r => r.json()).then(j => {
      if (S.spot !== sp) return;
      if (j && j.ok && Number.isFinite(j.vis)) {
        S.visM = j.vis;
        renderHeroKPIs();
      }
    }).catch(() => {});

    try {
      const { marine: m, weather: w } = await loadSpotForecast(sp.lat, sp.lon);
      if (S.spot !== sp) return;
      const mh = (m && m.hourly) || {};
      const wh = (w && w.hourly) || {};
      const times = (Array.isArray(mh.time) && mh.time.length) ? mh.time : (Array.isArray(wh.time) ? wh.time : []);
      if (!times.length) throw new Error('empty forecast');

      // Align weather rows by timestamp if marine & weather time arrays differ
      const wIdxMap = new Map();
      if (Array.isArray(wh.time)) wh.time.forEach((t, idx) => wIdxMap.set(t, idx));

      // Compute mean sea level baseline for relative tide offset
      const slVals = (mh.sea_level_height_msl || []).filter(v => Number.isFinite(v));
      const slMean = slVals.length ? slVals.reduce((a, b) => a + b, 0) / slVals.length : 0;

      // Convert Open-Meteo ocean_current_velocity (usually km/h) cleanly to m/s
      const curUnit = String((m && m.hourly_units && m.hourly_units.ocean_current_velocity) || 'km/h');
      const curK = /m\/s/i.test(curUnit) ? 1 : /kn/i.test(curUnit) ? 0.514444 : 1 / 3.6;

      // Determine current hour index in spot's local time using Open-Meteo utc_offset_seconds
      const offSec = Number((m && m.utc_offset_seconds) || (w && w.utc_offset_seconds) || 0);
      const localNowMs = Date.now() + offSec * 1000;
      let nowIdx = 0, bestDiff = Infinity;
      const rows = times.map((ts, i) => {
        const ms = parseIsoLocalUtc(ts);
        if (Number.isFinite(ms)) {
          const df = Math.abs(ms - localNowMs);
          if (df < bestDiff) { bestDiff = df; nowIdx = i; }
        }
        const wi = wIdxMap.has(ts) ? wIdxMap.get(ts) : i;
        const phys = evalWaves({
          wvH: mh.wave_height?.[i],
          swH: mh.swell_wave_height?.[i],
          swP: mh.swell_wave_period?.[i] || mh.wave_period?.[i] || 8,
          chop: mh.wind_wave_height?.[i],
          chopP: mh.wind_wave_period?.[i]
        });
        const sl = mh.sea_level_height_msl?.[i];
        const rawCur = mh.ocean_current_velocity?.[i];
        return {
          ts,
          date: ts.slice(5, 10).replace('-', '/'),
          hh: ts.slice(11, 13),
          temp: mh.sea_surface_temperature?.[i],
          wind: wh.wind_speed_10m?.[wi],
          gust: wh.wind_gusts_10m?.[wi],
          wdir: wh.wind_direction_10m?.[wi],
          curSpeed: Number.isFinite(rawCur) ? +(rawCur * curK).toFixed(3) : null,
          curDir: mh.ocean_current_direction?.[i],
          tide: Number.isFinite(sl) ? +(sl - slMean).toFixed(2) : null,
          ...phys
        };
      });

      S.hourly = rows;
      S.nowIdx = nowIdx;
      S.selIdx = nowIdx;
      renderAllTelemetry();
    } catch (e) {
      if (S.spot !== sp) return;
      $('verdict-label').textContent = S.lang === 'ko' ? '연결 지연' : 'Delayed';
      $('verdict-summary').innerHTML = (S.lang === 'ko'
        ? '실시간 모델 응답 지연 — '
        : 'Forecast temporarily delayed — ')
        + `<button type="button" id="btn-retry-fc" style="color:var(--accent-ocean);font-weight:700;text-decoration:underline">${S.lang === 'ko' ? '다시 시도' : 'Retry'}</button>`;
      const rb = $('btn-retry-fc');
      if (rb) rb.onclick = () => selectSpot(sp, { fly: false });
    }
  }

  function renderAlertsBanner() {
    const el = $('alert-banner');
    if (!S.alerts.length) { el.classList.remove('visible', 'severe'); return; }
    const top = S.alerts[0];
    $('alert-text').textContent = top.title || top.event || 'Marine Advisory';
    $('alert-count').textContent = S.alerts.length > 1 ? `+${S.alerts.length - 1}` : '';
    el.classList.add('visible');
    el.classList.toggle('severe', /warning|gale|storm|typhoon|경보/i.test(top.title || top.event || ''));
  }

  function renderAllTelemetry() {
    renderHeroKPIs();
    renderForecastTable();
    renderTideCurve();
    syncMapTideAndCurrents();
    if (S.hycom) renderDepthProfile();
  }

  function syncMapTideAndCurrents() {
    if (!S.hourly || !S.spot) return;
    const h = S.hourly[S.selIdx];
    if (h && Number.isFinite(h.tide)) {
      S.tide = { val: h.tide, lat: S.spot.lat, lon: S.spot.lon };
      renderDepthLabels();
    }
    renderCurrentArrows();
  }

  function renderHeroKPIs() {
    if (!S.hourly || !S.hourly[S.selIdx]) return;
    const h = S.hourly[S.selIdx];
    const next = S.hourly[Math.min(S.hourly.length - 1, S.selIdx + 1)];
    const v = evaluateVerdict(h);

    const strip = $('verdict-strip');
    strip.className = 'verdict-strip' + (v.level === 'good' ? '' : ' ' + v.level);
    $('verdict-label').textContent = T().verdicts[v.level];
    $('verdict-summary').textContent = v.reason;

    // Peek summary (mobile collapsed state)
    const pv = $('peek-verdict');
    pv.textContent = T().verdicts[v.level];
    pv.style.color = v.level === 'good' ? 'var(--sig-good)' : v.level === 'warn' ? 'var(--sig-warn)' : 'var(--sig-bad)';
    $('peek-temp').textContent = fmtTemp(h.temp) + tempUnit();
    $('peek-wave').textContent = `${h.surfaceH.toFixed(1)}m`;
    $('peek-tide').textContent = h.tide != null ? `${h.tide >= 0 ? '+' : ''}${h.tide.toFixed(1)}m` : '--';

    // 4 KPI Cards
    $('kpi-temp').innerHTML = `${fmtTemp(h.temp)}<span class="kpi-unit">${tempUnit()}</span>`;
    $('kpi-suit-tag').textContent = suitRec(h.temp);
    $('kpi-temp-note').textContent = S.selIdx === S.nowIdx
      ? (S.lang === 'ko' ? '현재 표층 · 수심별 탭에서 약층 확인' : 'Surface now · see Depth tab')
      : `${h.date} ${h.hh}:00 ${S.lang === 'ko' ? '예보 기준' : 'forecast'}`;

    $('kpi-wave').innerHTML = `${h.surfaceH.toFixed(1)}<span class="kpi-unit">m</span> <span style="font-size:12px;color:var(--ink-muted)">/</span> ${h.breakH.toFixed(1)}<span class="kpi-unit">m</span>`;
    $('kpi-swell-tag').textContent = `${h.swH}m·${h.swP}s`;
    const wn = $('kpi-wave-note');
    wn.textContent = S.lang === 'ko' ? `수면 ${h.surfaceH.toFixed(1)}m · 해안 쇄파 ${h.breakH.toFixed(1)}m` : `Surface ${h.surfaceH.toFixed(1)}m · Break ${h.breakH.toFixed(1)}m`;
    wn.className = 'kpi-note ' + (h.breakH >= 2.2 ? 'bad' : h.breakH >= 1.2 ? 'warn' : 'good');

    $('kpi-wind').innerHTML = `${h.wind != null ? h.wind.toFixed(1) : '--'}<span class="kpi-unit">m/s</span>`;
    $('kpi-wind-dir').textContent = h.wdir != null ? `${degArrow(h.wdir)} ${Math.round(h.wdir)}°` : '—';
    const visTxt = S.visM != null ? (S.lang === 'ko' ? ` · 시야 ~${Math.round(S.visM)}m` : ` · Vis ~${Math.round(S.visM)}m`) : '';
    $('kpi-wind-note').textContent = (h.gust != null ? (S.lang === 'ko' ? `돌풍 ${h.gust.toFixed(0)}m/s` : `Gust ${h.gust.toFixed(0)}m/s`) : '') + visTxt;

    const tideStr = h.tide != null ? `${h.tide >= 0 ? '+' : ''}${h.tide.toFixed(1)}` : '--';
    const rising = next && h.tide != null && next.tide != null ? next.tide >= h.tide : true;
    const kt = h.curSpeed != null ? (h.curSpeed * 1.944).toFixed(1) + 'kt' : '—';
    $('kpi-tide').innerHTML = `${tideStr}<span class="kpi-unit">m</span>`;
    $('kpi-cur-tag').textContent = `${kt} ${h.curDir != null ? degArrow(h.curDir + 180) : ''}`;
    $('kpi-tide-note').textContent = `${rising ? T().rising : T().falling} · ${S.lang === 'ko' ? '수심 라벨 반영 중' : 'synced on chart'}`;
  }

  function renderForecastTable() {
    if (!S.hourly || !S.hourly.length) return;
    const start = Math.max(0, S.nowIdx - 6);
    const end = Math.min(S.hourly.length - 1, S.nowIdx + 54);
    const cols = [];
    for (let i = start; i <= end; i += S.stepH) cols.push(i);
    if (!cols.includes(S.selIdx) && S.selIdx >= start && S.selIdx <= end) {
      cols.push(S.selIdx);
      cols.sort((a, b) => a - b);
    }

    const rowCls = (v, w, b) => v >= b ? 'fc-val-bad' : v >= w ? 'fc-val-warn' : 'fc-val-good';
    const dayGroups = [];
    cols.forEach(idx => {
      const d = S.hourly[idx].date;
      if (!dayGroups.length || dayGroups[dayGroups.length - 1].d !== d) dayGroups.push({ d, n: 1 });
      else dayGroups[dayGroups.length - 1].n++;
    });

    const trDays = `<tr><th class="row-hdr"></th>${dayGroups.map(g => `<th class="day-hdr num" colspan="${g.n}">${g.d}</th>`).join('')}</tr>`;
    const trTime = `<tr><th class="row-hdr">${S.lang === 'ko' ? '시간' : 'Hour'}</th>${cols.map(i => {
      const isNow = Math.abs(i - S.nowIdx) < S.stepH / 2;
      const sel = i === S.selIdx ? ' is-selected' : '';
      return `<td class="fc-col num${sel}${isNow ? ' is-now-hd' : ''}" data-idx="${i}">${isNow ? T().now : S.hourly[i].hh}</td>`;
    }).join('')}</tr>`;

    const mkRow = (label, fn) => `<tr><th class="row-hdr">${label}</th>${cols.map(i => {
      const sel = i === S.selIdx ? ' is-selected' : '';
      return `<td class="fc-col num${sel}" data-idx="${i}">${fn(S.hourly[i])}</td>`;
    }).join('')}</tr>`;

    const html = `<thead>${trDays}${trTime}</thead><tbody>
      ${mkRow(S.lang === 'ko' ? `수온 ${tempUnit()}` : `Temp ${tempUnit()}`, h => fmtTemp(h.temp))}
      ${mkRow(S.lang === 'ko' ? '수면 m' : 'Surf m', h => `<span class="${rowCls(h.surfaceH, 0.7, 1.3)}">${h.surfaceH.toFixed(1)}</span>`)}
      ${mkRow(S.lang === 'ko' ? '쇄파 m' : 'Break m', h => `<span class="${rowCls(h.breakH, 1.3, 2.3)}">${h.breakH.toFixed(1)}</span>`)}
      ${mkRow(S.lang === 'ko' ? '바람 m/s' : 'Wind', h => `${h.wind != null ? Math.round(h.wind) : '-'} ${degArrow(h.wdir)}`)}
      ${mkRow(S.lang === 'ko' ? '조석 m' : 'Tide m', h => h.tide != null ? `<span style="color:${h.tide >= 0 ? '#7dd3fc' : '#fcd34d'}">${h.tide >= 0 ? '+' : ''}${h.tide.toFixed(1)}</span>` : '—')}
    </tbody>`;

    const tbl = $('fc-table');
    tbl.innerHTML = html;
    tbl.querySelectorAll('td.fc-col').forEach(td => {
      td.onclick = () => {
        S.selIdx = +td.dataset.idx;
        renderAllTelemetry();
      };
    });

    // Center "Now" column on initial load
    const activeCell = tbl.querySelector('.is-selected');
    if (activeCell && S.selIdx === S.nowIdx) {
      const sc = $('fc-scroll');
      sc.scrollLeft = Math.max(0, activeCell.offsetLeft - sc.clientWidth * 0.42);
    }
  }

  function renderTideCurve() {
    const svg = $('tide-svg');
    if (!S.hourly || !S.hourly.length) return;
    const s = Math.max(0, S.nowIdx - 6);
    const e = Math.min(S.hourly.length - 1, s + 47);
    const slice = S.hourly.slice(s, e + 1);
    const vals = slice.map(h => h.tide ?? 0);
    const mn = Math.min(...vals, -0.3), mx = Math.max(...vals, 0.3), span = (mx - mn) || 1;
    const W = 360, H = 76, padY = 12;
    const pts = vals.map((v, i) => [i / Math.max(1, vals.length - 1) * W, H - padY - ((v - mn) / span) * (H - padY * 2)]);
    const dPath = pts.map((p, i) => `${i ? 'L' : 'M'}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ');
    const areaPath = `${dPath} L${W},${H} L0,${H} Z`;
    const zeroY = H - padY - ((0 - mn) / span) * (H - padY * 2);
    const selPos = clamp(S.selIdx - s, 0, pts.length - 1);
    const sp = pts[selPos];
    const selH = slice[selPos];

    svg.innerHTML = `
      <defs>
        <linearGradient id="tg" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#38bdf8" stop-opacity="0.34"/>
          <stop offset="100%" stop-color="#38bdf8" stop-opacity="0.02"/>
        </linearGradient>
      </defs>
      <line x1="0" y1="${zeroY.toFixed(1)}" x2="${W}" y2="${zeroY.toFixed(1)}" stroke="rgba(148,173,199,0.22)" stroke-dasharray="3 3"/>
      <path d="${areaPath}" fill="url(#tg)"/>
      <path d="${dPath}" fill="none" stroke="#38bdf8" stroke-width="2" stroke-linecap="round"/>
      <line x1="${sp[0].toFixed(1)}" y1="4" x2="${sp[0].toFixed(1)}" y2="${H - 4}" stroke="#f0f6fc" stroke-width="1" stroke-dasharray="2 2" opacity="0.5"/>
      <circle cx="${sp[0].toFixed(1)}" cy="${sp[1].toFixed(1)}" r="4.5" fill="#38bdf8" stroke="#fff" stroke-width="2"/>
    `;

    $('tide-live-readout').textContent = selH && selH.tide != null
      ? `${selH.hh}:00 · ${selH.tide >= 0 ? '+' : ''}${selH.tide.toFixed(2)}m`
      : '—';

    // Find high/low extrema
    const ex = [];
    for (let i = 1; i < slice.length - 1 && ex.length < 4; i++) {
      const a = vals[i - 1], b = vals[i], c = vals[i + 1];
      if (b > a && b >= c) ex.push(`▲ ${slice[i].hh}:00 +${b.toFixed(1)}m`);
      else if (b < a && b <= c) ex.push(`▼ ${slice[i].hh}:00 ${b.toFixed(1)}m`);
    }
    $('tide-extrema').innerHTML = ex.map(x => `<span class="num">${x}</span>`).join('');
  }

  // ── 7. HYCOM 3D Depth-Temperature Profile Chart ──
  let depthChartObj = null;
  function renderDepthProfile() {
    const callout = $('thermo-callout');
    const suits = $('depth-suit-rows');
    if (!S.hycom || !Array.isArray(S.hycom.depths)) {
      callout.textContent = S.lang === 'ko' ? '이 지점의 3D 심층 수온 데이터를 불러오는 중입니다.' : 'Loading 3D depth temperature profile...';
      suits.innerHTML = '';
      return;
    }
    const surfObs = S.hourly && S.hourly[S.selIdx] ? S.hourly[S.selIdx].temp : null;
    const rawT0 = S.hycom.temps[0];
    const delta = (surfObs != null && rawT0 != null) ? (surfObs - rawT0) : 0;

    // Show dive-relevant 0..45m depths
    const pts = [];
    for (let i = 0; i < S.hycom.depths.length; i++) {
      const d = S.hycom.depths[i], t = S.hycom.temps[i];
      if (d <= 50 && Number.isFinite(t)) {
        const w = Math.exp(-d / 20);
        pts.push({ d, t: +(t + delta * w).toFixed(2) });
      }
    }
    $('hycom-src').textContent = `HYCOM 3D · ${S.hycom.time || ''}`;

    const tc = S.hycom.tc;
    if (tc && tc.drop >= 1.0 && tc.top <= 45) {
      callout.innerHTML = S.lang === 'ko'
        ? `<strong>수온약층 감지 (${tc.top}~${tc.base}m)</strong> — 구간 내 약 ${tc.drop.toFixed(1)}°C 하강. 심수 다이빙 시 보온을 한 단계 높이세요.`
        : `<strong>Thermocline (${tc.top}–${tc.base}m)</strong> — ~${tc.drop.toFixed(1)}°C drop in diving range.`;
    } else if (tc && tc.drop >= 1.0) {
      callout.innerHTML = S.lang === 'ko'
        ? `<strong>다이빙 수심(0~40m) 균일</strong> — 수온약층은 심층(${tc.top}~${tc.base}m)에 위치해 레저 다이빙 구간은 안정적입니다.`
        : `<strong>Uniform 0–40m zone</strong> — Thermocline starts deeper (${tc.top}–${tc.base}m).`;
    } else {
      callout.textContent = S.lang === 'ko'
        ? '0~40m 구간 수온이 균일해 뚜렷한 수온약층이 없습니다.'
        : 'Well-mixed water column (no strong thermocline in 0–40m).';
    }

    const tempAt = (targetD) => {
      for (let i = 0; i < pts.length; i++) {
        if (pts[i].d >= targetD) return pts[i].t;
      }
      return pts.length ? pts[pts.length - 1].t : null;
    };
    suits.innerHTML = [5, 18, 30].map(dm => {
      const t = tempAt(dm);
      return `<div class="depth-suit-item"><div class="ds-d num">${dm}m</div><div class="ds-t num">${fmtTemp(t)}${tempUnit()}</div><div class="ds-s">${suitRec(t)}</div></div>`;
    }).join('');

    const ctx = $('depthChart').getContext('2d');
    if (depthChartObj) depthChartObj.destroy();
    depthChartObj = new Chart(ctx, {
      type: 'line',
      data: {
        labels: pts.map(p => `${p.d}m`),
        datasets: [{
          data: pts.map(p => S.unit === 'F' ? +(p.t * 9 / 5 + 32).toFixed(1) : p.t),
          borderColor: '#38bdf8',
          backgroundColor: 'rgba(56, 189, 248, 0.14)',
          borderWidth: 2.2,
          fill: true,
          tension: 0.35,
          pointRadius: 3,
          pointBackgroundColor: '#38bdf8'
        }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { display: false } },
        scales: {
          x: { grid: { color: 'rgba(148,173,199,0.08)' }, ticks: { color: '#94adc7', font: { family: 'JetBrains Mono', size: 10 } } },
          y: { grid: { color: 'rgba(148,173,199,0.1)' }, ticks: { color: '#94adc7', font: { family: 'JetBrains Mono', size: 10 }, callback: v => v + tempUnit() } }
        }
      }
    });
  }

  // ── 8. Seasonal Monthly Chart ──
  let seasonChartObj = null;
  function renderSeasonChart() {
    if (!S.spot) return;
    const lat = S.spot.lat;
    const absLat = Math.abs(lat);
    const baseT = clamp(29.2 - absLat * 0.38, 8, 29);
    const amp = clamp(absLat * 0.17, 1.0, 7.5);
    const peakM = lat >= 0 ? 7 : 1; // Aug (0-indexed 7) N-hemi, Feb S-hemi
    const curT = S.hourly && S.hourly[S.nowIdx] ? S.hourly[S.nowIdx].temp : null;
    const nowM = new Date().getMonth();
    const rawMonths = Array.from({ length: 12 }, (_, m) => baseT + amp * Math.cos((m - peakM) * Math.PI / 6));
    const shift = curT != null ? clamp(curT - rawMonths[nowM], -4, 4) : 0;
    const months = rawMonths.map(v => +(v + shift).toFixed(1));
    const bestM = months.indexOf(Math.max(...months)) + 1;
    $('season-best-tag').textContent = S.lang === 'ko' ? `최고 수온 ${bestM}월` : `Warmest: M${bestM}`;
    $('season-note').textContent = S.lang === 'ko'
      ? `위도(${lat.toFixed(1)}°) 계절 주기와 현재 관측 수온을 반영한 월별 추이입니다. ${bestM}월 전후가 가장 따뜻하며, 비수기에도 ${suitRec(Math.min(...months))} 준비로 입수할 수 있습니다.`
      : `Estimated seasonal sea temperature curve anchored to current observations. Warmest around month ${bestM}.`;

    const ctx = $('seasonChart').getContext('2d');
    if (seasonChartObj) seasonChartObj.destroy();
    seasonChartObj = new Chart(ctx, {
      type: 'bar',
      data: {
        labels: ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12'].map(m => S.lang === 'ko' ? `${m}월` : `M${m}`),
        datasets: [{
          data: months.map(c => S.unit === 'F' ? +(c * 9 / 5 + 32).toFixed(1) : c),
          backgroundColor: months.map((_, i) => i === nowM ? '#38bdf8' : 'rgba(56, 189, 248, 0.32)'),
          borderRadius: 5
        }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { display: false } },
        scales: {
          x: { grid: { display: false }, ticks: { color: '#94adc7', font: { size: 10 } } },
          y: { grid: { color: 'rgba(148,173,199,0.1)' }, ticks: { color: '#94adc7', font: { family: 'JetBrains Mono', size: 10 }, callback: v => v + tempUnit() } }
        }
      }
    });
  }

  // ── 9. Nearby Shops & Provenance Card ──
  function renderNearbyShops() {
    const list = $('shop-list');
    if (!S.spot || !S.shops.length) {
      list.innerHTML = `<div style="font-size:12px;color:var(--ink-muted);padding:8px 0">${S.lang === 'ko' ? '주변 등록 샵 정보를 불러오는 중...' : 'Loading nearby shops...'}</div>`;
      return;
    }
    const near = S.shops
      .map(sh => ({ ...sh, d: distKm(S.spot.lat, S.spot.lon, sh.lat, sh.lon) }))
      .filter(sh => sh.d <= 80)
      .sort((a, b) => a.d - b.d)
      .slice(0, 6);

    if (!near.length) {
      list.innerHTML = `<div style="font-size:12px;color:var(--ink-muted);padding:8px 0">${S.lang === 'ko' ? '반경 80km 내 등록된 다이브샵이 없습니다.' : 'No registered dive shops within 80km.'}</div>`;
      return;
    }
    list.innerHTML = near.map(sh => {
      const links = [
        sh.kakao ? `<a class="shop-act" href="${sh.kakao}" target="_blank" rel="noopener">카톡</a>` : '',
        sh.web ? `<a class="shop-act" href="${sh.web}" target="_blank" rel="noopener">웹</a>` : '',
        sh.phone ? `<a class="shop-act" href="tel:${sh.phone}">전화</a>` : ''
      ].filter(Boolean).join('');
      return `<div class="shop-card" data-lat="${sh.lat}" data-lon="${sh.lon}">
        <div class="shop-info"><div class="shop-name">${sh.name}</div><div class="shop-dist num">${sh.d.toFixed(1)} km</div></div>
        <div class="shop-links">${links}</div>
      </div>`;
    }).join('');
    list.querySelectorAll('.shop-card').forEach(c => {
      c.onclick = (e) => { if (e.target.tagName !== 'A') map.flyTo([+c.dataset.lat, +c.dataset.lon], 15, { duration: 0.5 }); };
    });
  }

  function renderSpotMetaCard() {
    if (!S.spot) return;
    $('spot-meta-card').innerHTML = `
      <div class="meta-kv"><span>${S.lang === 'ko' ? '좌표' : 'Coordinates'}</span><span class="num">${S.spot.lat.toFixed(5)}°, ${S.spot.lon.toFixed(5)}°</span></div>
      <div class="meta-kv"><span>${S.lang === 'ko' ? '수심도 데이터' : 'Bathymetry'}</span><span class="num">${S.depthMeta || 'Z12+ Live'}</span></div>
      <div class="meta-kv"><span>${S.lang === 'ko' ? '관측망' : 'Network'}</span><span>${S.spot.network || 'Open-Meteo / HYCOM'}</span></div>
      <div class="meta-kv"><span>${S.lang === 'ko' ? '정적 포인트 페이지' : 'Spot Page'}</span><a href="/${S.lang}/s/${S.spot.no}" style="color:var(--accent-ocean);text-decoration:none;font-weight:600">/${S.lang}/s/${S.spot.no} ↗</a></div>
    `;
  }

  // ── 10. Instant Fuzzy Search (2,012 Spots) ──
  const searchIn = $('search-input'), searchDrop = $('search-dropdown'), searchRes = $('search-results'), searchClr = $('search-clear');

  function runSearch(q) {
    const term = (q || '').trim().toLowerCase();
    searchClr.classList.toggle('visible', term.length > 0);
    if (!term) { searchRes.innerHTML = ''; return; }
    const hits = [];
    for (const sp of S.spots) {
      const hay = [sp.name, sp.label, sp.country, sp.names?.ko, sp.names?.en, sp.names?.ja].filter(Boolean).join(' ').toLowerCase();
      if (hay.includes(term)) hits.push(sp);
      if (hits.length >= 12) break;
    }
    if (!hits.length) {
      searchRes.innerHTML = `<div style="padding:12px 14px;font-size:12px;color:var(--ink-muted)">${S.lang === 'ko' ? '일치하는 포인트가 없습니다.' : 'No matching spots.'}</div>`;
      return;
    }
    searchRes.innerHTML = hits.map(sp => `
      <button type="button" class="search-item" data-no="${sp.no}">
        <div class="search-item-main">
          <span class="search-item-name">${spotName(sp)}</span>
          <span class="search-item-sub">${sp.country || ''}</span>
        </div>
        <span class="search-item-coord num">${sp.lat.toFixed(2)}°, ${sp.lon.toFixed(2)}°</span>
      </button>
    `).join('');
    searchRes.querySelectorAll('.search-item').forEach(btn => {
      btn.onclick = () => {
        const sp = S.spots.find(x => String(x.no) === btn.dataset.no);
        if (sp) { selectSpot(sp, { fly: true }); closeSearch(); }
      };
    });
  }

  function closeSearch() { searchDrop.classList.remove('open'); }
  searchIn.addEventListener('focus', () => { searchDrop.classList.add('open'); runSearch(searchIn.value); });
  searchIn.addEventListener('input', () => { searchDrop.classList.add('open'); runSearch(searchIn.value); });
  searchClr.addEventListener('click', () => { searchIn.value = ''; runSearch(''); searchIn.focus(); });
  document.querySelectorAll('.region-chip').forEach(ch => {
    ch.onclick = () => { searchIn.value = ch.dataset.q; runSearch(ch.dataset.q); };
  });
  document.addEventListener('click', (e) => {
    if (!$('top-command').contains(e.target)) closeSearch();
    if (!$('info-popover').contains(e.target) && e.target !== $('ly-info')) $('info-popover').classList.remove('open');
  });

  // ── 11. Interactive Controls & Mobile 3-Snap Draggable Bottom Sheet ──
  document.querySelectorAll('.act-btn').forEach(btn => {
    btn.onclick = () => {
      S.act = btn.dataset.act;
      document.querySelectorAll('.act-btn').forEach(b => b.classList.toggle('active', b === btn));
      renderHeroKPIs();
    };
  });

  document.querySelectorAll('.dock-tab').forEach(btn => {
    btn.onclick = () => {
      S.tab = btn.dataset.tab;
      document.querySelectorAll('.dock-tab').forEach(b => {
        const on = b === btn;
        b.classList.toggle('active', on);
        b.setAttribute('aria-selected', on);
      });
      document.querySelectorAll('.tab-pane').forEach(p => p.classList.toggle('active', p.id === 'pane-' + S.tab));
      if (S.tab === 'depth') renderDepthProfile();
      if (S.tab === 'season') renderSeasonChart();
      if (window.innerWidth < 960 && S.snap === 'peek') setSheetSnap('half');
    };
  });

  document.querySelectorAll('.step-pill').forEach(btn => {
    btn.onclick = () => {
      S.stepH = +btn.dataset.step;
      document.querySelectorAll('.step-pill').forEach(b => b.classList.toggle('active', b === btn));
      renderForecastTable();
    };
  });

  // ── 11B. 3D Globe Controller (Eliminates High-Latitude / Polar Mercator Distortion on Zoom-Out) ──
  const GlobeCtrl = (() => {
    const R = 100, DEG = Math.PI / 180;
    const BASE_MIN_D = 152, BASE_EXIT_D = 166, BASE_ENTER_D = 278, BASE_FULL_D = 308, BASE_MAX_D = 430;
    let inited = false, rafId = 0, running = false, lastTs = 0;
    let renderer, scene, camera, globeGroup, sstMesh, sstLoaded = false;
    let ovCanvas, ovCtx, cssW = 0, cssH = 0, pScale = 1;
    let rx = 0.25, ry = -3.7, targetRx = 0.25, targetRy = -3.7;
    let velX = 0, velY = 0, dist = BASE_ENTER_D, targetDist = BASE_ENTER_D;
    let isDragging = false, dragMoved = false, px0 = 0, py0 = 0, pinch0 = 0, pinchD0 = BASE_ENTER_D;
    let hitDots = [], exitGuardUntil = 0;

    const lim = () => ({
      min: BASE_MIN_D * pScale,
      exit: BASE_EXIT_D * pScale,
      enter: BASE_ENTER_D * pScale,
      full: BASE_FULL_D * pScale,
      max: BASE_MAX_D * pScale
    });

    function latLon2Vec(lat, lon, r) {
      const phi = (90 - lat) * DEG, theta = (lon + 180) * DEG;
      return new THREE.Vector3(-r * Math.sin(phi) * Math.cos(theta), r * Math.cos(phi), r * Math.sin(phi) * Math.sin(theta));
    }

    function sstRgb(c) {
      const stops = [
        [0, 147, 197, 253], [6, 37, 99, 235], [13, 13, 148, 136],
        [19, 34, 197, 94], [24, 250, 204, 21], [28, 249, 115, 22], [32, 220, 38, 38]
      ];
      if (c <= stops[0][0]) return stops[0].slice(1);
      for (let i = 1; i < stops.length; i++) {
        if (c <= stops[i][0]) {
          const a = stops[i - 1], b = stops[i], t = (c - a[0]) / (b[0] - a[0]);
          return [
            Math.round(a[1] + (b[1] - a[1]) * t),
            Math.round(a[2] + (b[2] - a[2]) * t),
            Math.round(a[3] + (b[3] - a[3]) * t)
          ];
        }
      }
      return stops[stops.length - 1].slice(1);
    }

    function loadSstOverlay() {
      if (sstLoaded || !globeGroup) return;
      sstLoaded = true;
      fetch('/api/sst').then(r => r.json()).then(g => {
        if (!g || !Array.isArray(g.v) || !g.w || !g.h) return;
        const cv = document.createElement('canvas');
        cv.width = g.w; cv.height = g.h;
        const ctx = cv.getContext('2d');
        const img = ctx.createImageData(g.w, g.h);
        const d = img.data, sc = g.scale || 1;
        for (let i = 0; i < g.v.length; i++) {
          const raw = g.v[i];
          if (raw == null || !Number.isFinite(raw)) continue;
          const [r2, g2, b2] = sstRgb(raw * sc);
          d[i * 4] = r2; d[i * 4 + 1] = g2; d[i * 4 + 2] = b2; d[i * 4 + 3] = 152;
        }
        ctx.putImageData(img, 0, 0);
        const tex = new THREE.CanvasTexture(cv);
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.generateMipmaps = false;
        tex.minFilter = THREE.LinearFilter;
        tex.magFilter = THREE.LinearFilter;
        tex.needsUpdate = true;
        sstMesh = new THREE.Mesh(
          new THREE.SphereGeometry(R + 0.4, 64, 64),
          new THREE.MeshBasicMaterial({ map: tex, transparent: true, opacity: 0.72, depthWrite: false })
        );
        sstMesh.visible = !!S.layers.sst;
        globeGroup.add(sstMesh);
      }).catch(() => {});
    }

    function buildGraticule() {
      const pts = [];
      for (let lat = -60; lat <= 60; lat += 30) {
        for (let lon = -180; lon < 180; lon += 4) {
          pts.push(latLon2Vec(lat, lon, R + 0.25), latLon2Vec(lat, lon + 4, R + 0.25));
        }
      }
      for (let lon = -180; lon < 180; lon += 30) {
        for (let lat = -84; lat < 84; lat += 4) {
          pts.push(latLon2Vec(lat, lon, R + 0.25), latLon2Vec(lat + 4, lon, R + 0.25));
        }
      }
      const geom = new THREE.BufferGeometry().setFromPoints(pts);
      return new THREE.LineSegments(geom, new THREE.LineBasicMaterial({ color: 0x94adc7, transparent: true, opacity: 0.14 }));
    }

    function buildAtmosphere() {
      return new THREE.Mesh(
        new THREE.SphereGeometry(R + 5.2, 64, 64),
        new THREE.ShaderMaterial({
          side: THREE.BackSide,
          transparent: true,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
          vertexShader: `varying vec3 vN; void main(){ vN = normalize(normalMatrix * normal); gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }`,
          fragmentShader: `varying vec3 vN; void main(){ float i = pow(0.66 - dot(vN, vec3(0.0, 0.0, 1.0)), 3.2); gl_FragColor = vec4(0.22, 0.74, 0.97, clamp(i * 0.78, 0.0, 0.78)); }`
        })
      );
    }

    function buildStars() {
      const pos = new Float32Array(700 * 3);
      for (let i = 0; i < 700; i++) {
        const u = Math.random(), v = Math.random();
        const th = u * Math.PI * 2, ph = Math.acos(2 * v - 1), rr = 960 + Math.random() * 340;
        pos[i * 3] = rr * Math.sin(ph) * Math.cos(th);
        pos[i * 3 + 1] = rr * Math.cos(ph);
        pos[i * 3 + 2] = rr * Math.sin(ph) * Math.sin(th);
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      return new THREE.Points(g, new THREE.PointsMaterial({ color: 0xdbeafe, size: 1.6, transparent: true, opacity: 0.50 }));
    }

    function updateCameraOffset() {
      if (!camera || !cssW || !cssH) return;
      const isDesk = window.innerWidth >= 960;
      const dockOpen = isDesk && !$('briefing-dock').classList.contains('collapsed');
      const freeW = dockOpen ? Math.max(320, cssW - 416) : cssW;
      const effAspect = freeW / Math.max(1, cssH);
      const prevScale = pScale;
      pScale = effAspect < 0.98 ? clamp(1.06 / effAspect, 1.0, 2.25) : 1.0;
      if (prevScale > 0 && Math.abs(pScale - prevScale) > 0.01) {
        const ratio = pScale / prevScale;
        dist *= ratio; targetDist *= ratio;
      }
      if (dockOpen) {
        camera.setViewOffset(cssW, cssH, -208, 0, cssW, cssH);
      } else if (!isDesk && S.snap === 'half') {
        camera.setViewOffset(cssW, cssH, 0, Math.round(cssH * 0.14), cssW, cssH);
      } else {
        camera.clearViewOffset();
      }
      camera.aspect = cssW / Math.max(1, cssH);
      camera.updateProjectionMatrix();
    }

    function resize() {
      if (!inited) return;
      const stage = $('globe-stage');
      cssW = stage.clientWidth || window.innerWidth;
      cssH = stage.clientHeight || window.innerHeight;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      renderer.setPixelRatio(dpr);
      renderer.setSize(cssW, cssH, true);
      ovCanvas.width = Math.round(cssW * dpr);
      ovCanvas.height = Math.round(cssH * dpr);
      ovCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
      updateCameraOffset();
    }

    function init() {
      if (inited || typeof THREE === 'undefined') return;
      inited = true;
      const host = $('globe-webgl');
      ovCanvas = $('globe-overlay');
      ovCtx = ovCanvas.getContext('2d');

      scene = new THREE.Scene();
      camera = new THREE.PerspectiveCamera(42, 1, 1, 2800);
      camera.position.set(0, 0, dist);

      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
      renderer.outputColorSpace = THREE.SRGBColorSpace;
      host.appendChild(renderer.domElement);

      scene.add(new THREE.AmbientLight(0xffffff, 1.12));
      const sun = new THREE.DirectionalLight(0xe0f2fe, 0.65);
      sun.position.set(220, 140, 260);
      scene.add(sun);
      scene.add(buildStars());

      globeGroup = new THREE.Group();
      globeGroup.rotation.order = 'XYZ';
      scene.add(globeGroup);

      const earthTex = new THREE.TextureLoader().load('https://unpkg.com/three-globe/example/img/earth-blue-marble.jpg');
      earthTex.colorSpace = THREE.SRGBColorSpace;
      const earth = new THREE.Mesh(
        new THREE.SphereGeometry(R, 64, 64),
        new THREE.MeshPhongMaterial({ map: earthTex, shininess: 14, specular: new THREE.Color(0x1e3a5f) })
      );
      globeGroup.add(earth);
      globeGroup.add(buildGraticule());
      scene.add(buildAtmosphere());

      loadSstOverlay();
      resize();
      bindEvents();
    }

    function setCenter(lat, lon, startBaseDist) {
      rx = targetRx = clamp(lat, -82, 82) * DEG;
      ry = targetRy = -(lon + 90) * DEG;
      velX = velY = 0;
      const L = lim();
      const d = startBaseDist ? startBaseDist * pScale : L.enter;
      dist = targetDist = clamp(d, L.min, L.max);
      exitGuardUntil = Date.now() + 360;
    }

    function getCenter() {
      const lat = clamp(rx / DEG, -82, 82);
      const lon = (((-(ry / DEG) - 90) % 360) + 540) % 360 - 180;
      return { lat, lon };
    }

    function drawOverlay() {
      if (!ovCtx || !globeGroup) return;
      ovCtx.clearRect(0, 0, cssW, cssH);
      hitDots = [];
      globeGroup.updateMatrixWorld(true);
      const mw = globeGroup.matrixWorld;
      const tmp = new THREE.Vector3(), nrm = new THREE.Vector3(), camDir = new THREE.Vector3();
      const boxes = [];
      const activeNo = S.spot ? S.spot.no : null;
      const isDesk = window.innerWidth >= 960;
      const dockOpen = isDesk && !$('briefing-dock').classList.contains('collapsed');

      // UI safe bounds so floating globe labels never collide with dock, top pills, zoom rail, or legend
      const safeL = dockOpen ? 430 : 14;
      const safeR = cssW - (isDesk ? 74 : 62);
      const safeT = isDesk ? 72 : 126;
      const safeB = cssH - (isDesk ? 116 : (S.snap === 'half' ? Math.round(cssH * 0.50) : 134));
      const topRightGuard = isDesk ? { x0: cssW - 350, y1: 68 } : { x0: cssW - 165, y1: 235 };

      const list = S.spots.length ? S.spots : [];
      const proj = (lat, lon, alt = 0.6) => {
        tmp.copy(latLon2Vec(lat, lon, R + alt)).applyMatrix4(mw);
        nrm.copy(tmp).normalize();
        camDir.copy(camera.position).sub(tmp).normalize();
        const front = nrm.dot(camDir);
        if (front <= 0.16) return null;
        tmp.project(camera);
        if (tmp.z > 1) return null;
        return { x: (tmp.x * 0.5 + 0.5) * cssW, y: (-tmp.y * 0.5 + 0.5) * cssH, front };
      };

      // 1) Draw active typhoon tracks & cyclone badges if storms layer ON
      if (S.layers.storms && Array.isArray(S.storms.storms)) {
        for (const st of S.storms.storms) {
          if (Array.isArray(st.track) && st.track.length > 1) {
            ovCtx.beginPath();
            let started = false;
            for (const tp of st.track) {
              const p = proj(tp.lat, tp.lon, 1.0);
              if (!p) { started = false; continue; }
              if (!started) { ovCtx.moveTo(p.x, p.y); started = true; } else ovCtx.lineTo(p.x, p.y);
            }
            ovCtx.strokeStyle = 'rgba(248, 113, 113, 0.85)';
            ovCtx.lineWidth = 2;
            ovCtx.setLineDash([4, 4]);
            ovCtx.stroke();
            ovCtx.setLineDash([]);
          }
          if (Number.isFinite(st.lat) && Number.isFinite(st.lon)) {
            const p = proj(st.lat, st.lon, 1.2);
            if (p) {
              ovCtx.font = '18px sans-serif';
              ovCtx.textAlign = 'center'; ovCtx.textBaseline = 'middle';
              ovCtx.fillText('🌀', p.x, p.y);
            }
          }
        }
      }

      // 2) Draw all visible front-hemisphere dive/surf spot dots + prioritize center-facing labels
      const labelCands = [];
      const dotR = (dist / pScale) < 235 ? 3.0 : 2.2;
      for (let i = 0; i < list.length; i++) {
        const sp = list[i];
        const p = proj(sp.lat, sp.lon, 0.6);
        if (!p) continue;
        const isAct = sp.no === activeNo;
        hitDots.push({ sp, x: p.x, y: p.y, isAct });
        if (isAct) {
          labelCands.unshift({ sp, x: p.x, y: p.y, front: 2, isAct: true });
        } else {
          ovCtx.beginPath();
          ovCtx.arc(p.x, p.y, dotR, 0, Math.PI * 2);
          ovCtx.fillStyle = 'rgba(56, 189, 248, 0.88)';
          ovCtx.fill();
          ovCtx.strokeStyle = 'rgba(6, 13, 24, 0.85)';
          ovCtx.lineWidth = 1;
          ovCtx.stroke();
          if (p.front > 0.45) labelCands.push({ sp, x: p.x, y: p.y, front: p.front, isAct: false });
        }
      }

      // Active spot halo + strict AABB non-overlapping floating labels within UI safe margins
      const maxLbl = isDesk ? 14 : 7;
      ovCtx.font = isDesk ? '600 11.5px Pretendard, Inter, sans-serif' : '600 11px Pretendard, Inter, sans-serif';
      ovCtx.textAlign = 'left'; ovCtx.textBaseline = 'middle';
      let shown = 0;
      for (const c of labelCands) {
        if (!c.isAct && shown >= maxLbl) break;
        const raw = spotName(c.sp);
        const txt = raw.length > 13 ? raw.slice(0, 12).trim() + '…' : raw;
        const tw = ovCtx.measureText(txt).width;
        const bw = tw + 12, bh = 20;
        let bx = c.x + 9, by = c.y - 10;
        // Flip label to left of dot if placing right would clip near right edge
        if (bx + bw > safeR) bx = c.x - bw - 9;

        if (!c.isAct) {
          if (bx < safeL || bx + bw > safeR || by < safeT || by + bh > safeB) continue;
          if (bx + bw > topRightGuard.x0 && by < topRightGuard.y1) continue;
          if (!isDesk && bx < 126 && by < 252) continue; // mobile left layer pills
          const overlaps = boxes.some(b => bx < b.x + b.w + 10 && bx + bw + 10 > b.x && by < b.y + b.h + 8 && by + bh + 8 > b.y);
          if (overlaps) continue;
          shown++;
        }
        boxes.push({ x: bx, y: by, w: bw, h: bh });

        if (c.isAct) {
          ovCtx.beginPath();
          ovCtx.arc(c.x, c.y, 11, 0, Math.PI * 2);
          ovCtx.fillStyle = 'rgba(52, 211, 153, 0.28)';
          ovCtx.fill();
          ovCtx.beginPath();
          ovCtx.arc(c.x, c.y, 5.2, 0, Math.PI * 2);
          ovCtx.fillStyle = '#34d399';
          ovCtx.fill();
          ovCtx.strokeStyle = '#ffffff';
          ovCtx.lineWidth = 1.8;
          ovCtx.stroke();
        }
        ovCtx.fillStyle = c.isAct ? 'rgba(12, 45, 68, 0.94)' : 'rgba(9, 18, 32, 0.86)';
        ovCtx.strokeStyle = c.isAct ? 'rgba(56, 189, 248, 0.65)' : 'rgba(148, 173, 199, 0.25)';
        ovCtx.lineWidth = 1;
        ovCtx.beginPath();
        ovCtx.roundRect(bx, by, bw, bh, 6);
        ovCtx.fill(); ovCtx.stroke();
        ovCtx.fillStyle = c.isAct ? '#ffffff' : '#e2edf8';
        ovCtx.fillText(txt, bx + 6, c.y + 0.5);
      }
    }

    function tick(ts) {
      if (!running) return;
      rafId = requestAnimationFrame(tick);
      const now = ts || performance.now();
      const dt = lastTs ? clamp((now - lastTs) / 1000, 0.008, 0.08) : 0.016;
      lastTs = now;
      const L = lim();

      if (!isDragging) {
        const damp = Math.pow(0.90, dt * 60);
        targetRx = clamp(targetRx + velX * dt * 60, -82 * DEG, 82 * DEG);
        targetRy += velY * dt * 60;
        velX *= damp; velY *= damp;
        if (Math.abs(velX) < 1e-5) velX = 0;
        if (Math.abs(velY) < 1e-5) velY = 0;
      }
      const rotK = 1 - Math.exp(-dt * 14);
      const zoomK = 1 - Math.exp(-dt * 12);
      rx += (targetRx - rx) * rotK;
      ry += (targetRy - ry) * rotK;
      dist += (targetDist - dist) * zoomK;
      globeGroup.rotation.set(rx, ry, 0);
      camera.position.z = dist;
      renderer.render(scene, camera);
      drawOverlay();

      // Seamless automatic transition back to Flat Satellite/Bathymetry map when zooming in!
      if (targetDist <= L.exit && dist <= L.exit + 8 * pScale && Date.now() > exitGuardUntil) {
        const ctr = getCenter();
        exitGlobeMode(ctr.lat, ctr.lon, 7);
      }
    }

    function bindEvents() {
      const stage = $('globe-stage');
      stage.addEventListener('pointerdown', (e) => {
        if (S.viewMode !== 'globe') return;
        isDragging = true; dragMoved = false;
        px0 = e.clientX; py0 = e.clientY;
        velX = velY = 0;
        stage.setPointerCapture(e.pointerId);
      });
      stage.addEventListener('pointermove', (e) => {
        if (S.viewMode !== 'globe') return;
        if (!isDragging) {
          const hit = hitDots.some(h => Math.hypot(h.x - e.clientX, h.y - e.clientY) <= 13);
          stage.style.cursor = hit ? 'pointer' : 'grab';
          return;
        }
        const dx = e.clientX - px0, dy = e.clientY - py0;
        if (Math.hypot(dx, dy) > 4) dragMoved = true;
        const sens = (dist / (260 * pScale)) * 0.0052;
        velY = dx * sens; velX = dy * sens;
        targetRy += velY;
        targetRx = clamp(targetRx + velX, -82 * DEG, 82 * DEG);
        px0 = e.clientX; py0 = e.clientY;
      });
      stage.addEventListener('pointerup', (e) => {
        if (!isDragging) return;
        isDragging = false;
        if (!dragMoved) {
          let best = null, bd = 16;
          for (const h of hitDots) {
            const d = Math.hypot(h.x - e.clientX, h.y - e.clientY);
            if (d < bd) { bd = d; best = h.sp; }
          }
          if (best) selectSpot(best, { fly: true });
        }
      });
      stage.addEventListener('wheel', (e) => {
        if (S.viewMode !== 'globe') return;
        e.preventDefault();
        const L = lim();
        const factor = e.deltaY > 0 ? 1.12 : 0.88;
        targetDist = clamp(targetDist * factor, L.min, L.max);
      }, { passive: false });
      // Touch 2-finger pinch zoom on mobile
      stage.addEventListener('touchstart', (e) => {
        if (S.viewMode === 'globe' && e.touches.length === 2) {
          isDragging = false;
          pinch0 = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
          pinchD0 = targetDist;
        }
      }, { passive: true });
      stage.addEventListener('touchmove', (e) => {
        if (S.viewMode === 'globe' && e.touches.length === 2 && pinch0 > 0) {
          const L = lim();
          const cur = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
          targetDist = clamp(pinchD0 * (pinch0 / Math.max(20, cur)), L.min, L.max);
        }
      }, { passive: true });
    }

    return {
      show(lat, lon, startBaseDist = BASE_ENTER_D) {
        init();
        if (!inited) return;
        resize();
        setCenter(lat, lon, startBaseDist);
        if (sstMesh) sstMesh.visible = !!S.layers.sst;
        if (!running) { running = true; lastTs = 0; tick(performance.now()); }
      },
      hide() {
        running = false;
        if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
      },
      zoomBy(mult) {
        const L = lim();
        targetDist = clamp(targetDist * mult, L.min, L.max);
      },
      setSstVisible(on) { if (sstMesh) sstMesh.visible = !!on; },
      resize,
      updateCameraOffset,
      getCenter
    };
  })();

  let flatTargetZ = null;

  function updateViewModeUI() {
    const isGlobe = S.viewMode === 'globe';
    document.body.classList.toggle('mode-globe', isGlobe);
    document.body.classList.toggle('sst-on', !!S.layers.sst);
    $('globe-stage').setAttribute('aria-hidden', String(!isGlobe));
    $('lbl-view-mode').textContent = isGlobe ? T().viewFlat : T().viewGlobe;
  }

  function enterGlobeMode(lat, lon, startBaseDist) {
    if (S.viewMode === 'globe') return;
    S.viewMode = 'globe';
    flatTargetZ = null;
    const c = map.getCenter();
    const la = Number.isFinite(lat) ? lat : c.lat;
    const lo = Number.isFinite(lon) ? lon : c.lng;
    updateViewModeUI();
    GlobeCtrl.show(la, lo, startBaseDist || 278);
  }

  function exitGlobeMode(lat, lon, zoom = 7) {
    if (S.viewMode === 'flat') return;
    const ctr = GlobeCtrl.getCenter();
    const la = Number.isFinite(lat) ? lat : ctr.lat;
    const lo = Number.isFinite(lon) ? lon : ctr.lon;
    S.viewMode = 'flat';
    flatTargetZ = null;
    GlobeCtrl.hide();
    updateViewModeUI();
    map.setView([la, lo], Math.max(6, zoom), { animate: false });
    setTimeout(() => {
      map.invalidateSize();
      renderSpotMarkers();
      scheduleLabels();
      renderCurrentArrows();
      updateDepthSourceHint();
    }, 60);
  }

  const toggleViewMode = () => {
    if (S.viewMode === 'globe') exitGlobeMode(undefined, undefined, 7);
    else enterGlobeMode(undefined, undefined, 308);
  };
  $('btn-view-mode').onclick = toggleViewMode;
  $('btn-view-mobile').onclick = toggleViewMode;

  // Layer toggles
  const syncLayers = () => {
    $('ly-sst').classList.toggle('on', S.layers.sst);
    $('ly-depth').classList.toggle('on', S.layers.depth);
    $('ly-current').classList.toggle('on', S.layers.current);
    $('ly-shops').classList.toggle('on', S.layers.shops);
    $('ly-storms').classList.toggle('on', S.layers.storms);
    document.body.classList.toggle('sst-on', !!S.layers.sst);
    GlobeCtrl.setSstVisible(S.layers.sst);
    depthLayer.redraw();
    renderDepthLabels();
    renderCurrentArrows();
    renderShopPins();
    renderStormsOnMap();
  };
  $('ly-sst').onclick = () => { S.layers.sst = !S.layers.sst; syncLayers(); };
  $('ly-depth').onclick = () => { S.layers.depth = !S.layers.depth; syncLayers(); };
  $('ly-current').onclick = () => { S.layers.current = !S.layers.current; syncLayers(); };
  $('ly-shops').onclick = () => { S.layers.shops = !S.layers.shops; syncLayers(); };
  $('ly-storms').onclick = () => { S.layers.storms = !S.layers.storms; syncLayers(); };
  $('ly-info').onclick = (e) => { e.stopPropagation(); $('info-popover').classList.toggle('open'); };

  // Desktop dock collapse / reopen (re-centers 3D Globe smoothly too)
  $('btn-dock-collapse').onclick = () => {
    $('briefing-dock').classList.add('collapsed');
    $('dock-reopen-btn').classList.add('visible');
    GlobeCtrl.updateCameraOffset();
  };
  $('dock-reopen-btn').onclick = () => {
    $('briefing-dock').classList.remove('collapsed');
    $('dock-reopen-btn').classList.remove('visible');
    GlobeCtrl.updateCameraOffset();
  };

  // Zoom (+ / - works seamlessly across BOTH Flat Map and 3D Globe, even on rapid clicks)
  let flatZTimer = null;
  const resetFlatZSoon = () => { clearTimeout(flatZTimer); flatZTimer = setTimeout(() => { flatTargetZ = null; }, 480); };
  $('btn-zoom-in').onclick = () => {
    if (S.viewMode === 'globe') { GlobeCtrl.zoomBy(0.74); return; }
    const cur = flatTargetZ != null ? flatTargetZ : Math.round(map.getZoom());
    flatTargetZ = Math.min(18, cur + 1);
    map.setZoom(flatTargetZ);
    resetFlatZSoon();
  };
  $('btn-zoom-out').onclick = () => {
    if (S.viewMode === 'globe') { GlobeCtrl.zoomBy(1.25); return; }
    const cur = flatTargetZ != null ? flatTargetZ : Math.round(map.getZoom());
    if (cur <= 6) { clearTimeout(flatZTimer); enterGlobeMode(); return; }
    flatTargetZ = Math.max(5, cur - 1);
    map.setZoom(flatTargetZ);
    resetFlatZSoon();
  };
  $('map').addEventListener('wheel', (e) => {
    if (S.viewMode === 'flat' && e.deltaY > 0 && map.getZoom() <= 5) {
      e.preventDefault();
      enterGlobeMode();
    }
  }, { passive: false });

  const toggleUnit = () => {
    S.unit = S.unit === 'C' ? 'F' : 'C';
    $('btn-unit').textContent = tempUnit();
    $('btn-unit-mobile').textContent = tempUnit();
    $('g-sst-min').textContent = S.unit === 'F' ? '32°F' : '0°C';
    $('g-sst-max').textContent = S.unit === 'F' ? '90°F+' : '32°C+';
    renderAllTelemetry();
    renderSeasonChart();
  };
  $('btn-unit').onclick = toggleUnit;
  $('btn-unit-mobile').onclick = toggleUnit;

  const locateMe = () => {
    if (!navigator.geolocation) return;
    navigator.geolocation.getCurrentPosition(pos => {
      const { latitude: la, longitude: lo } = pos.coords;
      let best = null, bd = Infinity;
      for (const sp of S.spots) { const d = distKm(la, lo, sp.lat, sp.lon); if (d < bd) { bd = d; best = sp; } }
      if (best) selectSpot(best, { fly: true });
      else if (S.viewMode === 'globe') exitGlobeMode(la, lo, 13);
      else map.flyTo([la, lo], 13);
    });
  };
  $('btn-gps').onclick = locateMe;
  $('btn-gps-mobile').onclick = locateMe;

  function applyLang() {
    const t = T();
    $('btn-lang').textContent = S.lang.toUpperCase();
    $('search-input').placeholder = t.searchPh;
    $('lbl-quick-spots').textContent = t.quickSpots;
    $('act-dive').textContent = t.acts.dive;
    $('act-free').textContent = t.acts.free;
    $('act-snork').textContent = t.acts.snork;
    $('act-surf').textContent = t.acts.surf;
    $('tab-forecast').textContent = t.tabs.forecast;
    $('tab-depth').textContent = t.tabs.depth;
    $('tab-season').textContent = t.tabs.season;
    $('tab-shops').textContent = t.tabs.shops;
    $('lbl-ly-sst').textContent = t.layers.sst;
    $('lbl-ly-depth').textContent = t.layers.depth;
    $('lbl-ly-cur').textContent = t.layers.cur;
    $('lbl-ly-shops').textContent = t.layers.shops;
    $('lbl-ly-storms').textContent = t.layers.storms;
    $('lbl-view-mode').textContent = S.viewMode === 'globe' ? t.viewFlat : t.viewGlobe;
    $('btn-legacy').textContent = t.legacy;
    $('lbl-k-temp').textContent = t.kTemp;
    $('lbl-k-wave').textContent = t.kWave;
    $('lbl-k-wind').textContent = t.kWind;
    $('lbl-k-tide').textContent = t.kTide;
    $('fc-hint').innerHTML = t.fcHint;
    $('lbl-tide-curve').textContent = t.tideCurve;
    $('lbl-prof-title').textContent = t.profTitle;
    $('lbl-season-title').textContent = t.seasonTitle;
    $('lbl-nearby-shops').textContent = t.nearbyShops;
    if (S.spot) {
      $('spot-title').textContent = spotName(S.spot);
      $('reopen-spot-name').textContent = spotName(S.spot);
      renderAllTelemetry();
      renderSpotMarkers();
      renderSeasonChart();
      renderSpotMetaCard();
    }
  }
  $('btn-lang').onclick = () => { S.lang = S.lang === 'ko' ? 'en' : 'ko'; applyLang(); };

  function updateFavBtn() {
    const on = S.spot && S.favs.has(String(S.spot.no));
    const b = $('btn-fav');
    b.classList.toggle('fav-on', !!on);
    b.querySelector('polygon').setAttribute('fill', on ? 'currentColor' : 'none');
  }
  $('btn-fav').onclick = () => {
    if (!S.spot) return;
    const k = String(S.spot.no);
    if (S.favs.has(k)) S.favs.delete(k); else S.favs.add(k);
    localStorage.setItem('otemp.favs.v2', JSON.stringify([...S.favs]));
    updateFavBtn();
  };
  $('btn-share').onclick = () => {
    if (navigator.clipboard) navigator.clipboard.writeText(location.href).catch(() => {});
    const b = $('btn-share');
    b.title = T().copied;
    b.style.color = 'var(--sig-good)';
    setTimeout(() => { b.style.color = ''; }, 1400);
  };

  // Mobile 3-snap draggable bottom sheet (peek 16% / half 48% / full 86%)
  const dock = $('briefing-dock'), handle = $('sheet-handle');
  const snapOffsets = () => {
    const vh = window.innerHeight, h = vh * 0.86;
    return { full: 0, half: Math.round(h - vh * 0.48), peek: Math.round(h - 118) };
  };
  function setSheetSnap(mode) {
    S.snap = mode;
    if (window.innerWidth >= 960) return;
    const off = snapOffsets()[mode];
    dock.style.setProperty('--sheet-y', off + 'px');
    dock.classList.toggle('snap-peek', mode === 'peek');
    dock.classList.toggle('snap-half', mode === 'half');
    dock.classList.toggle('snap-full', mode === 'full');
    GlobeCtrl.updateCameraOffset();
  }

  let dragStartY = 0, dragBaseY = 0, dragging = false;
  handle.addEventListener('pointerdown', (e) => {
    if (window.innerWidth >= 960) return;
    dragging = true;
    dragStartY = e.clientY;
    dragBaseY = snapOffsets()[S.snap];
    dock.classList.add('dragging');
    handle.setPointerCapture(e.pointerId);
  });
  handle.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const off = snapOffsets();
    const nextY = clamp(dragBaseY + (e.clientY - dragStartY), 0, off.peek);
    dock.style.setProperty('--sheet-y', nextY + 'px');
  });
  handle.addEventListener('pointerup', (e) => {
    if (!dragging) return;
    dragging = false;
    dock.classList.remove('dragging');
    const dy = e.clientY - dragStartY;
    const curY = dragBaseY + dy;
    const off = snapOffsets();
    if (Math.abs(dy) < 10) {
      setSheetSnap(S.snap === 'peek' ? 'half' : S.snap === 'half' ? 'full' : 'peek');
      return;
    }
    const nearest = Object.entries(off).sort((a, b) => Math.abs(a[1] - curY) - Math.abs(b[1] - curY))[0][0];
    setSheetSnap(nearest);
  });
  window.addEventListener('resize', () => {
    if (window.innerWidth < 960) setSheetSnap(S.snap);
    else dock.classList.remove('snap-peek', 'snap-half', 'snap-full');
    GlobeCtrl.resize();
  });

  // Map move/zoom hooks — auto-switch to 3D Globe when zoomed out to z<=5!
  map.on('zoomend', () => { if (flatTargetZ != null && Math.round(map.getZoom()) === flatTargetZ) flatTargetZ = null; });
  map.on('moveend zoomend', () => {
    if (S.viewMode === 'flat' && map.getZoom() <= 5) {
      enterGlobeMode(map.getCenter().lat, map.getCenter().lng, 278);
      return;
    }
    renderSpotMarkers();
    renderShopPins();
    scheduleLabels();
    renderCurrentArrows();
    updateDepthSourceHint();
  });

  // ── 12. Bootstrap All Live Data Immediately ──
  applyLang();
  updateViewModeUI();
  if (window.innerWidth < 960) setSheetSnap('half');

  Promise.all([
    fetch('/api/shops?svc=spots').then(r => r.json()).catch(() => ({ spots: [] })),
    fetch('/api/shops').then(r => r.json()).catch(() => ({ shops: [] })),
    fetch('/api/storms').then(r => r.json()).catch(() => ({ storms: [], marine: [] }))
  ]).then(([spRes, shRes, stRes]) => {
    S.spots = Array.isArray(spRes.spots) ? spRes.spots : [];
    S.shops = Array.isArray(shRes.shops) ? shRes.shops : [];
    S.storms = { storms: stRes.storms || [], marine: stRes.marine || [] };
    renderStormsOnMap();

    const params = new URLSearchParams(location.search);
    const reqNo = params.get('no');
    let initial = reqNo ? S.spots.find(x => String(x.no) === reqNo) : null;
    if (!initial) {
      // Showcase Kasai Point (Moalboal) by default so live bathymetry + tide labels + currents shine on load
      initial = S.spots.find(x => /kasai|카사이/i.test(x.name || '') || /카사이/.test(x.names?.ko || ''))
        || S.spots[0];
    }
    if (initial) selectSpot(initial, { fly: false });
    if (initial) map.setView([initial.lat, initial.lon], 14, { animate: false });
    renderSpotMarkers();
  });
})();
