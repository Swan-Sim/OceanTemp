// [ADD] 태풍·허리케인 + 공식 해상 기상특보(NOAA NWS·기상청 KMA) 표시
//  - 지구본·상세 지도: 활동 중 태풍 경로/구름 + 주요 해상 폭풍/강풍 특보 권역
//  - 하단 패널 배너: 고른 포인트의 태풍 접근 경고(300km 이내) + 실시간 해상·연안 특보(Gale/High Surf/풍랑 등)
(function () {
  const NEAR_KM = 300, REFRESH = 30 * 60e3, ALERT_TTL = 10 * 60e3;
  let data = { storms: [], marine: [] }, on = (() => { try { return localStorage.getItem('otemp.storms') !== '0'; } catch (_) { return true; } })();
  let gGroup = null, mapLayer = null, moveLayer = null, globeDirty = false, viewMs = null, btn = null, warnEl = null, warnOpen = false;
  const alertCache = new Map(); // key -> { at, alerts }
  let alertSeq = 0;
  const L_ = () => (typeof lang === 'undefined' ? 'en' : lang);
  const TX = {
    ko: { btn: (n) => `🌀 태풍 ${n}`, btnM: (m) => `⚠️ 해상특보 ${m}`, btnBoth: (n, m) => `🌀 ${n} · ⚠️ ${m}`, typhoon: '태풍', hurricane: '허리케인', tc: '열대저기압', warn: (s, km, when) => `${s} 접근 중 · 예보 경로 약 ${km}km${when ? ` (${when}쯤 최접근)` : ''}`, now: '현재', fc: (h) => `+${h}시간`, p: '중심기압', w: '최대풍속', move: '이동', storm: '폭풍 반경', gale: '강풍 반경', num: (n) => `${n}호`, until: (t) => `~${t}`, src: '공식 기상특보', detail: '상세', official: '공식 특보 보기 ›' },
    en: { btn: (n) => `🌀 Storms ${n}`, btnM: (m) => `⚠️ Marine ${m}`, btnBoth: (n, m) => `🌀 ${n} · ⚠️ ${m}`, typhoon: 'Typhoon', hurricane: 'Hurricane', tc: 'Tropical cyclone', warn: (s, km, when) => `${s} approaching · track passes ~${km} km away${when ? ` (closest ~${when})` : ''}`, now: 'Now', fc: (h) => `+${h}h`, p: 'Pressure', w: 'Max wind', move: 'Moving', storm: 'Storm radius', gale: 'Gale radius', num: (n) => `No.${n}`, until: (t) => `until ${t}`, src: 'Marine Advisory', detail: 'Details', official: 'Official notice ›' },
    ja: { btn: (n) => `🌀 台風 ${n}`, btnM: (m) => `⚠️ 海上警報 ${m}`, btnBoth: (n, m) => `🌀 ${n} · ⚠️ ${m}`, typhoon: '台風', hurricane: 'ハリケーン', tc: '熱帯低気圧', warn: (s, km, when) => `${s}が接近中 · 予報進路 約${km}km${when ? `（${when}頃最接近）` : ''}`, now: '現在', fc: (h) => `+${h}時間`, p: '中心気圧', w: '最大風速', move: '進行', storm: '暴風域', gale: '強風域', num: (n) => `${n}号`, until: (t) => `〜${t}`, src: '海上気象警報', detail: '詳細', official: '公式情報 ›' },
    es: { btn: (n) => `🌀 Ciclones ${n}`, btnM: (m) => `⚠️ Avisos ${m}`, btnBoth: (n, m) => `🌀 ${n} · ⚠️ ${m}`, typhoon: 'Tifón', hurricane: 'Huracán', tc: 'Ciclón tropical', warn: (s, km, when) => `${s} se acerca · trayectoria a ~${km} km${when ? ` (más cerca ~${when})` : ''}`, now: 'Ahora', fc: (h) => `+${h} h`, p: 'Presión', w: 'Viento máx.', move: 'Rumbo', storm: 'Radio de tormenta', gale: 'Radio de temporal', num: (n) => `n.º ${n}`, until: (t) => `hasta ${t}`, src: 'Aviso marino', detail: 'Detalles', official: 'Aviso oficial ›' },
    zh: { btn: (n) => `🌀 颱風 ${n}`, btnM: (m) => `⚠️ 海上警報 ${m}`, btnBoth: (n, m) => `🌀 ${n} · ⚠️ ${m}`, typhoon: '颱風', hurricane: '颶風', tc: '熱帶氣旋', warn: (s, km, when) => `${s}接近中 · 預報路徑距此約 ${km} km${when ? `（約 ${when} 最接近）` : ''}`, now: '現在', fc: (h) => `+${h} 小時`, p: '中心氣壓', w: '最大風速', move: '移動', storm: '暴風半徑', gale: '強風半徑', num: (n) => `第 ${n} 號`, until: (t) => `至 ${t}`, src: '海上警報', detail: '詳情', official: '官方資訊 ›' }
  };
  const T = () => TX[L_()] || TX.en;
  const NOTRACK = { ko: '이 해역은 예상 경로 자료가 아직 없어요(현재 위치만 표시) · 현지 기상청 발표를 확인하세요', en: 'No forecast track available for this basin yet (current position only) · check the local met agency', ja: 'この海域の予報進路データはまだありません（現在位置のみ）· 現地気象機関の発表を確認してください', es: 'Aún no hay trayectoria prevista para esta cuenca (solo posición actual) · consulta el servicio meteorológico local', zh: '此海域尚無預報路徑資料（僅顯示目前位置）· 請確認當地氣象機構發布' };
  const MORE = { ko: '기관별 경로 비교·영향 포인트 보기 ›', en: 'Compare agency tracks & spots in the path ›', ja: '機関別進路の比較・影響ポイント ›', es: 'Comparar trayectorias y puntos afectados ›', zh: '比較各機構路徑與受影響潛點 ›' };
  const ENDED = { ko: '공식 예보 종료 · 약해졌거나 온대저기압으로 바뀌어 예상 경로가 없어요', en: 'Official forecasts ended · weakened or became extratropical, no forecast track', ja: '公式予報終了 · 衰弱または温帯低気圧化したため予報進路はありません', es: 'Pronósticos oficiales finalizados · se debilitó o se volvió extratropical, sin trayectoria prevista', zh: '官方預報已結束 · 已減弱或轉為溫帶氣旋，無預報路徑' };
  const AG = { jma: { c: '#ffd27a', hex: 0xffd27a, n: { ko: '일본 기상청', en: 'JMA (Japan)', ja: '気象庁', es: 'JMA (Japón)', zh: '日本氣象廳' } }, kma: { c: '#7dd3fc', hex: 0x7dd3fc, n: { ko: '한국 기상청', en: 'KMA (Korea)', ja: '韓国気象庁', es: 'KMA (Corea)', zh: '韓國氣象廳' } }, nhc: { c: '#fb923c', hex: 0xfb923c, n: { ko: '미국 NHC', en: 'NOAA NHC', ja: '米NHC', es: 'NOAA NHC', zh: '美國 NHC' } },
    jtwc: { c: '#c4b5fd', hex: 0xc4b5fd, n: { ko: '미국 JTWC', en: 'JTWC (US Navy)', ja: '米JTWC', es: 'JTWC (EE. UU.)', zh: '美國 JTWC' } }, cwa: { c: '#86efac', hex: 0x86efac, n: { ko: '대만 기상서', en: 'CWA (Taiwan)', ja: '台湾中央気象署', es: 'CWA (Taiwán)', zh: '中央氣象署' } } };
  const agName = (k) => (AG[k] && (AG[k].n[L_()] || AG[k].n.en)) || k;
  const tracksOf = (s) => Object.entries(s.tracks || {}).filter(([, v]) => v && v.length);
  function spread(s) { const tr = tracksOf(s); if (tr.length < 2) return null; let mx = 0; for (let i = 0; i < tr.length; i++) for (let j = i + 1; j < tr.length; j++) tr[i][1].forEach(a => { const b = tr[j][1].reduce((best, p) => (best == null || Math.abs(p.h - a.h) < Math.abs(best.h - a.h)) ? p : best, null); if (b && Math.abs(b.h - a.h) <= 3) mx = Math.max(mx, km(a.lat, a.lon, b.lat, b.lon)); }); return Math.round(mx); }
  const agree = (s) => { const sp = spread(s); if (sp == null) return ''; const t = { ko: sp <= 150 ? `기관 예보 일치 (차이 ${sp}km) · 신뢰도 높음` : sp <= 400 ? `기관 예보 다소 갈림 (차이 ${sp}km)` : `기관 예보 크게 갈림 (차이 ${sp}km) · 불확실`, en: sp <= 150 ? `Agencies agree (${sp} km apart) · high confidence` : sp <= 400 ? `Agencies differ somewhat (${sp} km)` : `Agencies disagree (${sp} km) · low confidence`, ja: sp <= 150 ? `各機関の予報が一致（差 ${sp}km）・信頼度高` : sp <= 400 ? `予報がやや分かれる（差 ${sp}km）` : `予報が大きく分かれる（差 ${sp}km）・不確実`, es: sp <= 150 ? `Las agencias coinciden (${sp} km) · alta confianza` : sp <= 400 ? `Las agencias difieren algo (${sp} km)` : `Las agencias discrepan (${sp} km) · baja confianza`, zh: sp <= 150 ? `各機構預報一致（差 ${sp}km）・可信度高` : sp <= 400 ? `預報略有分歧（差 ${sp}km）` : `預報分歧大（差 ${sp}km）・不確定` }; return t[L_()] || t.en; };
  const kind = (s) => s.src === 'nhc' ? T().hurricane : (s.cat === 'TY' || s.cat === 'STS' || s.cat === 'TS') ? T().typhoon : T().tc;
  const label = (s) => `${kind(s)}${s.num ? ' ' + T().num(s.num) : ''} ${L_() === 'ko' && s.nameKo ? s.nameKo : s.name}`;
  const km = (a, b, c, d) => { const r = Math.PI / 180, x = Math.sin((c - a) * r / 2) ** 2 + Math.cos(a * r) * Math.cos(c * r) * Math.sin((d - b) * r / 2) ** 2; return 12742 * Math.asin(Math.sqrt(x)); };
  const esc = (s) => String(s || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const alertTitle = (a) => (a && a.name && (a.name[L_()] || a.name.en)) || (a && a.event) || '';
  const fmtExp = (iso) => {
    if (!iso) return '';
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return '';
    try { return new Date(ms).toLocaleString(L_() === 'zh' ? 'zh-TW' : L_(), { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }); }
    catch (_) { return iso.slice(5, 16).replace('T', ' '); }
  };
  const inAlertRegion = (lat, lon) => (
    (lat >= 17 && lat <= 72 && lon >= -180 && lon <= -64) ||
    (lat >= 15 && lat <= 62 && lon >= 165 && lon <= 180) ||
    (lat >= 0 && lat <= 22 && lon >= 130 && lon <= 173) ||
    (lat >= -16 && lat <= -10 && lon >= -173 && lon <= -167) ||
    (lat >= 31.5 && lat <= 39.5 && lon >= 123.5 && lon <= 132.5)
  );
  const alertKey = (st) => st && st.coords ? `${(Math.round(st.coords[1] * 20) / 20).toFixed(2)}_${(Math.round(st.coords[0] * 20) / 20).toFixed(2)}` : '';

  function segKm(lat, lon, a, b) { const cl = Math.cos(lat * Math.PI / 180); const ax = (a[1] - lon) * cl, ay = a[0] - lat, bx = (b[1] - lon) * cl, by = b[0] - lat; const dx = bx - ax, dy = by - ay; const l2 = dx * dx + dy * dy; let t = l2 ? -(ax * dx + ay * dy) / l2 : 0; t = Math.max(0, Math.min(1, t)); return Math.hypot(ax + t * dx, ay + t * dy) * 111.32; }
  window.stormNear = function (st) {
    if (!st || !st.coords || !data.storms.length) return null; const lat = st.coords[1], lon = st.coords[0]; let best = null;
    data.storms.forEach(s => { const trs = tracksOf(s).map(([, v]) => v); if (!trs.length) trs.push(s.forecast || []); trs.forEach(fc => { const pts = [[s.lat, s.lon, 0], ...fc.map(f => [f.lat, f.lon, f.h])]; for (let i = 0; i < pts.length; i++) { let d = km(lat, lon, pts[i][0], pts[i][1]); let h = pts[i][2];
      if (i > 0) { const sd = segKm(lat, lon, pts[i - 1], pts[i]); if (sd < d) { d = sd; h = (pts[i - 1][2] + pts[i][2]) / 2; } }
      const r = (i > 0 && fc[i - 1] && fc[i - 1].storm) || s.radii.storm || 0;
      if (!best || d - r < best.km) best = { s, km: Math.max(0, Math.round(d - r)), h }; } }); });
    return best && best.km <= NEAR_KM ? best : null;
  };
  window.marineAlertsFor = function (st) {
    const k = alertKey(st), c = k && alertCache.get(k);
    return (c && c.alerts) || [];
  };

  // ── 태풍 구름 그림 ──
  const cloudCache = {};
  function stormCloud(south, level, mode) {
    const key = (south ? 's' : 'n') + level + (mode || ''); if (cloudCache[key]) return cloudCache[key]; const G = mode === 'globe', M = mode === 'map';
    const S = 512, c = document.createElement('canvas'); c.width = c.height = S; const x = c.getContext('2d'); const cx = S / 2, cy = S / 2;
    const alpha = [.6, .72, .86, .96][level], arms = [2, 3, 4, 5][level], tight = [.34, .30, .27, .24][level], core = [.12, .16, .21, .26][level] * (G ? 1.25 : 1);
    x.translate(cx, cy); if (!south) x.scale(-1, 1); x.translate(-cx, -cy);
    const rnd = (i) => (Math.sin(i * 12.9898 + level * 78.233) * 43758.5453) % 1;
    let g = x.createRadialGradient(cx, cy, 6, cx, cy, S * core); g.addColorStop(0, `rgba(255,255,255,${G ? 1 : alpha})`); g.addColorStop(.75, `rgba(255,255,255,${alpha * (G ? .95 : .8)})`); g.addColorStop(1, 'rgba(255,255,255,0)'); x.fillStyle = g; x.beginPath(); x.arc(cx, cy, S * core, 0, Math.PI * 2); x.fill(); if (G) { x.fill(); }
    for (let a = 0; a < arms; a++) { const a0 = a / arms * Math.PI * 2 + rnd(a) * .4;
      for (let i = 0; i < 360; i++) { const t = i / 360, th = a0 + t * Math.PI * 2.4, r = (S * core * .45) * Math.exp((th - a0) * tight); if (r > S * .47) break;
        const jit = (Math.abs(rnd(i * 7 + a)) - .5) * 18 * (1 + t), px = cx + (r + jit) * Math.cos(th), py = cy - (r + jit) * Math.sin(th), w = 7 + 18 * t + Math.abs(rnd(i * 3 + a)) * 7;
        const fa = alpha * (1 - t * (M ? .9 : .75)) * (.42 + Math.abs(rnd(i * 5 + a)) * .3) * (M ? 1 - t * .35 : 1); g = x.createRadialGradient(px, py, 0, px, py, w); g.addColorStop(0, `rgba(255,255,255,${fa})`); g.addColorStop(.62, `rgba(255,255,255,${fa * .85})`); g.addColorStop(1, 'rgba(255,255,255,0)'); x.fillStyle = g; x.beginPath(); x.arc(px, py, w, 0, Math.PI * 2); x.fill(); } }
    if (level >= 2) { x.save(); x.globalCompositeOperation = 'destination-out'; const e = 10 + level * 5; g = x.createRadialGradient(cx, cy, 0, cx, cy, e); g.addColorStop(0, 'rgba(0,0,0,1)'); g.addColorStop(.65, 'rgba(0,0,0,.85)'); g.addColorStop(1, 'rgba(0,0,0,0)'); x.fillStyle = g; x.beginPath(); x.arc(cx, cy, e, 0, Math.PI * 2); x.fill(); x.restore(); }
    x.save(); x.globalCompositeOperation = 'destination-in'; g = x.createRadialGradient(cx, cy, S * (M ? .16 : .3), cx, cy, S * .5); g.addColorStop(0, 'rgba(0,0,0,1)'); g.addColorStop(M ? .5 : 1, M ? 'rgba(0,0,0,.45)' : 'rgba(0,0,0,0)'); if (M) g.addColorStop(1, 'rgba(0,0,0,0)'); x.fillStyle = g; x.fillRect(0, 0, S, S); x.restore();
    cloudCache[key] = c; return c;
  }
  const urlCache = {}; const cloudUrl = (south, level) => { const k = (south ? 's' : 'n') + level; return urlCache[k] || (urlCache[k] = stormCloud(south, level, 'map').toDataURL('image/png')); };
  const levelOf = (s) => { const w = s.wind || 0; return w >= 44 ? 3 : w >= 25 ? 2 : w >= 17 ? 1 : 0; };
  const cloudKm = (s) => Math.max(150, Math.min(900, (s.radii.gale || s.radii.storm * 1.8 || (120 + (s.wind || 15) * 8)) * 1.6));
  function posAt(s, ms) {
    const at = Date.parse(s.at) || data.at || Date.now(); if (ms == null || ms <= at) return { lat: s.lat, lon: s.lon, h: 0 };
    const fcs = (s.forecast && s.forecast.length) ? s.forecast : ((tracksOf(s)[0] || [])[1] || []);
    const pts = [{ t: at, lat: s.lat, lon: s.lon }].concat(fcs.map(f => ({ t: (f.t && Date.parse(f.t)) || at + (f.h || 0) * 3600e3, lat: f.lat, lon: f.lon })).filter(p => p.lat != null && p.t > at)).sort((a, b) => a.t - b.t);
    const h = Math.round((ms - at) / 3600e3), last = pts[pts.length - 1]; if (ms >= last.t) return { lat: last.lat, lon: last.lon, h };
    for (let i = 1; i < pts.length; i++) if (ms <= pts[i].t) { const a = pts[i - 1], b = pts[i], k = (ms - a.t) / (b.t - a.t || 1); return { lat: a.lat + (b.lat - a.lat) * k, lon: a.lon + (b.lon - a.lon) * k, h }; }
    return { lat: s.lat, lon: s.lon, h: 0 };
  }
  const hTag = (p) => p.h > 0 ? ` <span class="st-h">+${p.h}h</span>` : '';

  // ── 지구본 ──
  function drawGlobe() {
    if (typeof globeGroup === 'undefined' || !globeGroup || typeof THREE === 'undefined') return;
    if (gGroup) { globeGroup.remove(gGroup); gGroup.traverse(o => { if (o.geometry) o.geometry.dispose(); if (o.material) { if (o.material.map) o.material.map.dispose(); o.material.dispose(); } }); gGroup = null; }
    if (!on || (!data.storms.length && !data.marine.length)) { if (window.requestGlobeRender) requestGlobeRender(); return; }
    gGroup = new THREE.Group(); const R = GLOBE_RADIUS + 0.6;
    const line = (pts, color, dashed) => { if (pts.length < 2) return; const g = new THREE.BufferGeometry().setFromPoints(pts.map(p => latLonToSpherePos(p[0], p[1], R))); const m = dashed ? new THREE.LineDashedMaterial({ color, dashSize: 1.2, gapSize: 0.8, transparent: true, opacity: .9 }) : new THREE.LineBasicMaterial({ color, transparent: true, opacity: .85 }); const l = new THREE.Line(g, m); if (dashed) l.computeLineDistances(); gGroup.add(l); };
    const ring = (lat, lon, rkm, color, op, dashed) => { if (!rkm) return; const n = 40, pts = []; for (let i = 0; i <= n; i++) { const a = i / n * 2 * Math.PI, dl = rkm / 111.32, la = lat + dl * Math.cos(a), lo = lon + dl * Math.sin(a) / Math.cos(lat * Math.PI / 180); pts.push([la, lo]); } const g = new THREE.BufferGeometry().setFromPoints(pts.map(p => latLonToSpherePos(p[0], p[1], R))); const mat = dashed ? new THREE.LineDashedMaterial({ color, dashSize: 1.0, gapSize: 0.8, transparent: true, opacity: op }) : new THREE.LineBasicMaterial({ color, transparent: true, opacity: op }); const l = new THREE.Line(g, mat); if (dashed) l.computeLineDistances(); gGroup.add(l); };
    data.storms.forEach(s => {
      const pv = posAt(s, viewMs);
      line(s.track, 0xffffff, false);
      const trs = tracksOf(s); if (!trs.length && s.forecast && s.forecast.length) trs.push([s.src, s.forecast]);
      trs.forEach(([k, fc]) => { const hex = (AG[k] || AG.jma).hex; line([[s.lat, s.lon], ...fc.map(f => [f.lat, f.lon])], hex, true); fc.forEach(f => ring(f.lat, f.lon, f.r, hex, .4)); });
      ring(pv.lat, pv.lon, s.radii.storm, 0xf87171, .9); ring(pv.lat, pv.lon, s.radii.gale, 0xfbbf24, .7);
      { const tex = new THREE.CanvasTexture(stormCloud(s.lat < 0, levelOf(s), 'globe')); const rk = cloudKm(s), size = rk / 111.32 * (Math.PI / 180) * GLOBE_RADIUS * 2;
        const geo = new THREE.PlaneGeometry(size, size), mat = new THREE.MeshBasicMaterial({ map: tex, transparent: true, opacity: 1, depthWrite: false }); const mesh = new THREE.Mesh(geo, mat);
        const p = latLonToSpherePos(pv.lat, pv.lon, GLOBE_RADIUS + 0.9); mesh.position.copy(p); mesh.lookAt(p.clone().multiplyScalar(2)); mesh.userData.spin = s.lat < 0 ? -1 : 1; gGroup.add(mesh); }
      const c = document.createElement('canvas'); c.width = 256; c.height = 64; const x = c.getContext('2d');
      x.font = 'bold 26px sans-serif'; x.textBaseline = 'middle'; x.fillStyle = 'rgba(0,0,0,.55)'; const txt = `🌀 ${s.num ? s.num + ' ' : ''}${s.name}${pv.h > 0 ? ' +' + pv.h + 'h' : ''}`; const w = x.measureText(txt).width + 16; x.fillRect(0, 10, Math.min(256, w), 44); x.fillStyle = '#fff'; x.fillText(txt, 8, 32);
      const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(c), transparent: true, depthTest: false })); sp.scale.set(14, 3.5, 1); const p = latLonToSpherePos(pv.lat, pv.lon, R + 1.5); sp.position.copy(p); sp.center.set(0, .5); gGroup.add(sp);
    });
    // [ADD] 주요 해상 폭풍·강풍 경보 권역(지구본에서는 겹치지 않게 점선 링만 깔끔하게)
    data.marine.forEach(m => {
      if (!Number.isFinite(m.lat) || !Number.isFinite(m.lon)) return;
      const hex = m.lv >= 3 ? 0xf87171 : 0xfbbf24;
      const rKm = m.bbox ? Math.max(70, Math.min(260, Math.hypot((m.bbox[2] - m.bbox[0]) * 111, (m.bbox[3] - m.bbox[1]) * 111 * Math.cos(m.lat * Math.PI / 180)) * 0.45)) : 120;
      ring(m.lat, m.lon, rKm, hex, 0.72, true);
    });
    globeGroup.add(gGroup); if (window.requestGlobeRender) requestGlobeRender();
    if (!drawGlobe._spin) { drawGlobe._spin = true; let last = 0; const tick = (ts) => { requestAnimationFrame(tick); if (!gGroup || document.hidden || (typeof isDetailMode !== 'undefined' && isDetailMode) || ts - last < 120) return; last = ts; gGroup.children.forEach(m => { if (m.userData && m.userData.spin) m.rotateZ(.025 * m.userData.spin); }); if (window.requestGlobeRender) requestGlobeRender(); }; requestAnimationFrame(tick); }
  }

  // ── 상세 지도 ──
  function drawMap() {
    const map = typeof leafletMap !== 'undefined' ? leafletMap : null; if (!map) return;
    if (!mapLayer) mapLayer = L.layerGroup(); mapLayer.clearLayers();
    if (!moveLayer) { moveLayer = L.layerGroup(); if (!map.getPane('stcloud')) { const pn = map.createPane('stcloud'); pn.style.zIndex = 450; pn.style.pointerEvents = 'none'; } map.on('zoomend', () => { if (map.hasLayer(moveLayer)) drawMoving(); }); }
    if (!on || (!data.storms.length && !data.marine.length)) { if (map.hasLayer(mapLayer)) map.removeLayer(mapLayer); if (map.hasLayer(moveLayer)) map.removeLayer(moveLayer); return; }
    const t = T();
    data.storms.forEach(s => {
      if (s.track.length > 1) L.polyline(s.track, { color: '#fff', weight: 2, opacity: .8, interactive: false }).addTo(mapLayer);
      const trs = tracksOf(s); if (!trs.length && s.forecast && s.forecast.length) trs.push([s.src, s.forecast]);
      trs.forEach(([k, fcs]) => { const col = (AG[k] || AG.jma).c, fc = [[s.lat, s.lon], ...fcs.map(f => [f.lat, f.lon])];
        if (fc.length > 1) L.polyline(fc, { color: col, weight: 2, dashArray: '6 5', opacity: .9, interactive: false }).addTo(mapLayer);
        fcs.forEach(f => { if (f.r) L.circle([f.lat, f.lon], { radius: f.r * 1000, color: col, weight: 1, dashArray: '4 4', fill: false, interactive: false }).addTo(mapLayer);
          L.circleMarker([f.lat, f.lon], { radius: 4, color: col, fillColor: '#0B1120', fillOpacity: 1, weight: 1.5 }).bindTooltip(`${agName(k)} ${t.fc(f.h)}${f.pressure ? ` · ${f.pressure}hPa` : ''}${f.wind ? ` · ${f.wind}m/s` : ''}`, { direction: 'top' }).addTo(mapLayer); }); });
    });
    // [ADD] 주요 해상 폭풍·강풍 특보 영역 (점선 테두리 + 클릭 가능한 작은 배지)
    data.marine.forEach(m => {
      if (!Number.isFinite(m.lat) || !Number.isFinite(m.lon)) return;
      const col = m.lv >= 3 ? '#f87171' : '#fbbf24';
      if (m.bbox && m.bbox.length === 4 && Math.abs(m.bbox[3] - m.bbox[1]) < 40) {
        L.rectangle([[m.bbox[0], m.bbox[1]], [m.bbox[2], m.bbox[3]]], { color: col, weight: 1.2, dashArray: '6 5', fillColor: col, fillOpacity: m.lv >= 3 ? 0.09 : 0.06, interactive: false }).addTo(mapLayer);
      }
      const title = alertTitle(m);
      const exp = fmtExp(m.expires);
      const pop = [
        `<b style="color:${col}">⚠️ ${esc(title)}</b>`,
        m.sender ? `<span style="color:#94a3b8">${esc(m.sender)}</span>` : '',
        m.area ? esc(m.area) : '',
        exp ? `${t.until(exp)}` : '',
        m.url ? `<a href="${esc(m.url)}" target="_blank" rel="noopener" style="color:#ffd27a;font-weight:700">${t.official}</a>` : ''
      ].filter(Boolean).join('<br>');
      L.marker([m.lat, m.lon], {
        icon: L.divIcon({ className: '', html: `<div class="mw-pin ${m.lv >= 3 ? 'lv3' : 'lv2'}">⚠️ ${esc(title)}</div>`, iconSize: [0, 0], iconAnchor: [0, 0] }),
        zIndexOffset: 750
      }).bindPopup(pop).addTo(mapLayer);
    });
    if (!map.hasLayer(mapLayer)) mapLayer.addTo(map);
    drawMoving();
  }

  function drawMoving() {
    const map = typeof leafletMap !== 'undefined' ? leafletMap : null; if (!map || !moveLayer) return; moveLayer.clearLayers(); if (!on || !data.storms.length) return;
    const t = T(), z = map.getZoom();
    data.storms.forEach(s => {
      const p = posAt(s, viewMs), rk = cloudKm(s), south = s.lat < 0;
      const mpp = 40075016.686 * Math.cos(p.lat * Math.PI / 180) / (256 * Math.pow(2, z)), px = Math.max(24, Math.round(rk * 2000 / mpp));
      L.marker([p.lat, p.lon], { pane: 'stcloud', interactive: false, keyboard: false, icon: L.divIcon({ className: 'st-cloud-box', html: `<img class="st-cloud ${south ? 'south' : 'north'}" src="${cloudUrl(south, levelOf(s))}" style="width:${px}px;height:${px}px" alt="">`, iconSize: [px, px], iconAnchor: [px / 2, px / 2] }) }).addTo(moveLayer);
      if (s.radii.gale) L.circle([p.lat, p.lon], { radius: s.radii.gale * 1000, color: '#fbbf24', weight: 1, fillColor: '#fbbf24', fillOpacity: .08, interactive: false }).addTo(moveLayer);
      if (s.radii.storm) L.circle([p.lat, p.lon], { radius: s.radii.storm * 1000, color: '#f87171', weight: 1.5, fillColor: '#f87171', fillOpacity: .15, interactive: false }).addTo(moveLayer);
      const info = [`<b>${label(s)}</b>${p.h > 0 ? ` <span class="st-h">${t.fc(p.h)}</span>` : ''}`, s.pressure ? `${t.p} ${s.pressure}hPa` : '', s.wind ? `${t.w} ${s.wind}m/s${s.gust ? ` (gust ${s.gust})` : ''}` : '', s.move && (s.move.dir || s.move.kmh) ? `${t.move} ${s.move.dir || ''} ${s.move.kmh ? s.move.kmh + 'km/h' : ''}` : '', s.radii.storm ? `${t.storm} ${s.radii.storm}km` : '', s.radii.gale ? `${t.gale} ${s.radii.gale}km` : '', tracksOf(s).map(([k]) => `<span style="color:${(AG[k] || AG.jma).c}">━ ━</span> ${agName(k)}`).join(' · '), agree(s) ? `<b>${agree(s)}</b>` : '', s.ended ? `<span style="color:#94a3b8">${ENDED[L_()] || ENDED.en}</span>` : '', s.noTrack ? `<span style="color:#94a3b8">${NOTRACK[L_()] || NOTRACK.en}</span>` : '', s.slug ? `<a href="/${L_()}/t/${encodeURIComponent(s.slug)}" style="color:#ffd27a;font-weight:700">${(MORE[L_()] || MORE.en)}</a>` : ''].filter(Boolean).join('<br>');
      L.marker([p.lat, p.lon], { icon: L.divIcon({ className: '', html: `<div class="st-eye">🌀</div><div class="st-name">${s.num ? s.num + ' ' : ''}${s.name}${hTag(p)}</div>`, iconSize: [40, 40], iconAnchor: [20, 20] }), zIndexOffset: 900 }).bindPopup(info).addTo(moveLayer);
    });
    if (!map.hasLayer(moveLayer)) moveLayer.addTo(map);
  }

  // ── 버튼·통합 경고 배너(태풍 접근 + 정점 해상특보) ──
  function toggleStorms(forceVal) {
    on = typeof forceVal === 'boolean' ? forceVal : !on;
    try { localStorage.setItem('otemp.storms', on ? '1' : '0'); } catch (_) {}
    drawGlobe(); drawMap(); paintBtn(); paintWarn();
    try { window.dispatchEvent(new Event('otemp:layers')); } catch (_) {}
    return on;
  }
  window.toggleStormLayer = toggleStorms;
  window.stormCounts = () => ({ storms: data.storms.length, marine: data.marine.length });

  function paintBtn() {
    if (!btn) { btn = document.createElement('button'); btn.id = 'btn-storms'; btn.type = 'button'; btn.onclick = () => toggleStorms(); document.body.appendChild(btn); }
    const n = data.storms.length, m = data.marine.length, t = T();
    const detail = typeof isDetailMode !== 'undefined' && isDetailMode;
    btn.style.display = ((n || m) && !(window.__unifiedLayers && detail)) ? '' : 'none';
    btn.textContent = (n && m) ? t.btnBoth(n, m) : n ? t.btn(n) : t.btnM(m);
    btn.classList.toggle('on', on);
    btn.classList.toggle('marine-only', !n && m > 0);
    btn.title = [...data.storms.map(label), ...data.marine.map(alertTitle)].join(', ');
    try { window.dispatchEvent(new Event('otemp:layers')); } catch (_) {}
  }

  function ensureWarnEl() {
    if (warnEl && warnEl.isConnected) return warnEl;
    warnEl = document.createElement('div');
    warnEl.id = 'storm-warn';
    // [FIX] 기존 .meta-row(display:none) 안에 들어가 영구 숨김되던 버그 수정 → .chart-box 바로 위(실제 보이는 위치)에 배치
    const cb = document.querySelector('#bottom-sheet .chart-box') || document.querySelector('.chart-box');
    if (cb && cb.parentElement) cb.parentElement.insertBefore(warnEl, cb);
    else document.body.appendChild(warnEl);
    warnEl.addEventListener('click', (e) => {
      if (e.target && e.target.closest && e.target.closest('a')) return;
      warnOpen = !warnOpen;
      warnEl.classList.toggle('expanded', warnOpen);
    });
    return warnEl;
  }

  function paintWarn() {
    const st = typeof selectedStation !== 'undefined' ? selectedStation : null;
    const near = on && st ? window.stormNear(st) : null;
    const alerts = st ? window.marineAlertsFor(st) : [];
    const el = ensureWarnEl();
    if (!near && !alerts.length) { el.style.display = 'none'; warnOpen = false; el.classList.remove('expanded'); return; }
    const t = T();
    const maxLv = near ? 3 : Math.max(0, ...alerts.map(a => a.lv || 1));
    el.className = `lv${maxLv}${warnOpen ? ' expanded' : ''}`;

    const headParts = [];
    if (near) {
      const when = near.h ? new Date(Date.now() + near.h * 3600e3).toLocaleString(L_(), { month: 'numeric', day: 'numeric', hour: 'numeric' }) : '';
      headParts.push(`🌀 ${esc(t.warn(label(near.s), near.km, when))}`);
    }
    if (alerts.length) {
      const titles = alerts.slice(0, 2).map(a => esc(alertTitle(a))).join(' · ');
      const extra = alerts.length > 2 ? ` +${alerts.length - 2}` : '';
      const exp = fmtExp(alerts[0].expires);
      headParts.push(`⚠️ ${titles}${extra}${exp ? ` <span class="sw-exp">(${esc(t.until(exp))})</span>` : ''}`);
    }

    const bodyRows = [];
    if (near) {
      const ag = agree(near.s);
      const link = near.s.slug ? ` <a href="/${L_()}/t/${encodeURIComponent(near.s.slug)}">${esc(MORE[L_()] || MORE.en)}</a>` : '';
      bodyRows.push(`<div class="sw-item"><b>🌀 ${esc(label(near.s))}</b>${ag ? ` · ${esc(ag)}` : ''}${link}</div>`);
    }
    alerts.forEach(a => {
      const exp = fmtExp(a.expires);
      const meta = [a.sender, a.area, exp ? t.until(exp) : ''].filter(Boolean).map(esc).join(' · ');
      const link = a.url ? ` <a href="${esc(a.url)}" target="_blank" rel="noopener">${esc(t.official)}</a>` : '';
      bodyRows.push(`<div class="sw-item"><b>⚠️ ${esc(alertTitle(a))}</b>${meta ? `<div class="sw-meta">${meta}</div>` : ''}${a.desc ? `<div class="sw-desc">${esc(a.desc)}</div>` : ''}${link}</div>`);
    });

    el.innerHTML = `<div class="sw-head"><span class="sw-txt">${headParts.join(' &nbsp;|&nbsp; ')}</span><span class="sw-car">▾</span></div><div class="sw-body">${bodyRows.join('')}</div>`;
    el.style.display = 'block';
  }

  const alertInFlight = new Map();
  async function fetchSpotAlerts(st) {
    if (!st || !st.coords) { paintWarn(); return; }
    const lat = st.coords[1], lon = st.coords[0];
    if (!inAlertRegion(lat, lon)) { paintWarn(); return; }
    const k = alertKey(st), cached = alertCache.get(k);
    if (cached && Date.now() - cached.at < ALERT_TTL) { paintWarn(); return; }
    const seq = ++alertSeq;
    try {
      let p = alertInFlight.get(k);
      if (!p) {
        p = fetch(`/api/storms?svc=alerts&lat=${lat.toFixed(4)}&lon=${lon.toFixed(4)}`)
          .then(r => r.json())
          .then(j => (j && j.ok && Array.isArray(j.alerts)) ? j.alerts : [])
          .finally(() => alertInFlight.delete(k));
        alertInFlight.set(k, p);
      }
      const alerts = await p;
      alertCache.set(k, { at: Date.now(), alerts });
      if (seq === alertSeq && typeof selectedStation !== 'undefined' && selectedStation === st) {
        warnOpen = false;
        paintWarn();
      }
    } catch (_) {}
  }

  async function load() {
    try {
      const j = await fetch('/api/storms').then(r => r.json());
      data = { storms: (j && j.storms) || [], marine: (j && j.marine) || [], at: j && j.at };
    } catch (_) { data = { storms: [], marine: [] }; }
    drawGlobe(); drawMap(); paintBtn(); paintWarn();
    if (typeof selectedStation !== 'undefined' && selectedStation) fetchSpotAlerts(selectedStation);
    if (typeof window.sportLayerRefresh === 'function') try { window.sportLayerRefresh(); } catch (_) {}
  }

  const css = document.createElement('style');
  css.textContent = `#btn-storms{position:fixed;right:12px;bottom:calc(env(safe-area-inset-bottom,0px) + 88px);z-index:58;height:30px;padding:0 12px;border-radius:999px;border:1px solid rgba(248,113,113,.55);background:rgba(11,17,32,.85);color:#fca5a5;font-size:12.5px;font-weight:700;cursor:pointer;backdrop-filter:blur(6px)}
  #btn-storms.on{background:rgba(127,29,29,.78);color:#fff}
  #btn-storms.marine-only{border-color:rgba(251,191,36,.6);color:#fde68a}
  #btn-storms.marine-only.on{background:rgba(120,53,15,.82);color:#fff}
  body.detail-mode #btn-storms{bottom:calc(env(safe-area-inset-bottom,0px) + 120px)}
  #storm-warn{display:none;margin:0 0 5px;padding:5px 9px;border-radius:8px;font-size:12px;line-height:1.35;cursor:pointer;user-select:none}
  #storm-warn.lv3{background:rgba(127,29,29,.55);border:1px solid rgba(248,113,113,.65);color:#fee2e2}
  #storm-warn.lv2{background:rgba(120,53,15,.55);border:1px solid rgba(251,191,36,.6);color:#fef3c7}
  #storm-warn.lv1{background:rgba(30,58,95,.6);border:1px solid rgba(96,165,250,.55);color:#dbeafe}
  #storm-warn .sw-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
  #storm-warn .sw-txt{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600}
  #storm-warn .sw-exp{opacity:.82;font-weight:400}
  #storm-warn .sw-car{flex:0 0 auto;opacity:.8;transition:transform .15s}
  #storm-warn.expanded .sw-car{transform:rotate(180deg)}
  #storm-warn .sw-body{display:none;margin-top:6px;padding-top:6px;border-top:1px solid rgba(255,255,255,.16);max-height:140px;overflow-y:auto;font-size:11.5px;line-height:1.4}
  #storm-warn.expanded .sw-body{display:block}
  #storm-warn .sw-item + .sw-item{margin-top:6px;padding-top:6px;border-top:1px dashed rgba(255,255,255,.14)}
  #storm-warn .sw-meta{opacity:.82;font-size:11px;margin-top:1px}
  #storm-warn .sw-desc{opacity:.9;margin-top:2px}
  #storm-warn a{color:#ffd27a;font-weight:700;text-decoration:underline}
  .mw-pin{transform:translate(-50%,-50%);white-space:nowrap;font-size:11px;font-weight:700;padding:2px 7px;border-radius:999px;box-shadow:0 2px 6px rgba(0,0,0,.45)}
  .mw-pin.lv3{background:rgba(153,27,27,.88);border:1px solid #f87171;color:#fff}
  .mw-pin.lv2{background:rgba(120,53,15,.88);border:1px solid #fbbf24;color:#fef3c7}
  .st-eye{font-size:20px;line-height:40px;text-align:center;filter:drop-shadow(0 0 4px rgba(0,0,0,.8))}
  .st-cloud{display:block;opacity:.5;animation:st-spin 70s linear infinite;transform-origin:50% 50%;mix-blend-mode:screen;will-change:transform}
  .st-cloud.south{animation-direction:reverse} @keyframes st-spin{from{transform:rotate(0)}to{transform:rotate(-360deg)}} .st-cloud-box{background:none;border:0} .st-h{color:#fde68a;font-weight:600;margin-left:3px} @media (prefers-reduced-motion:reduce){.st-cloud{animation:none}}
  .st-name{position:absolute;left:50%;top:38px;transform:translateX(-50%);white-space:nowrap;font-size:12px;font-weight:700;color:#fff;background:rgba(127,29,29,.8);padding:1px 6px;border-radius:6px}`;
  document.head.appendChild(css);

  const f = window.showDetailMap; if (typeof f === 'function') window.showDetailMap = function () { const r = f.apply(this, arguments); setTimeout(() => { drawMap(); paintBtn(); }, 300); return r; };
  const u = window.updateLeafletSelection; if (typeof u === 'function') window.updateLeafletSelection = function () { const r = u.apply(this, arguments); warnOpen = false; paintWarn(); if (typeof selectedStation !== 'undefined' && selectedStation) fetchSpotAlerts(selectedStation); return r; };
  window.stormSetTime = function (ms) { viewMs = ms; if (window.stormSetTime._raf) return; window.stormSetTime._raf = requestAnimationFrame(() => { window.stormSetTime._raf = 0; if (typeof isDetailMode !== 'undefined' && isDetailMode) { drawMoving(); globeDirty = true; } else drawGlobe(); }); };
  const fd = window.windDialSetTime; if (typeof fd === 'function') window.windDialSetTime = function (x) { try { const st = typeof selectedStation !== 'undefined' ? selectedStation : null, d = st && st._hourlyCache; const real = d && typeof x === 'number' ? x - Math.round((d.nowLocalMs - Date.now()) / 60000) * 60000 : null; const nv = real != null && Math.abs(real - Date.now()) > 20 * 60e3 ? real : null; if (nv !== viewMs) window.stormSetTime(nv); } catch (_) {} return fd.apply(this, arguments); };
  const fs = window.selectStation; if (typeof fs === 'function') window.selectStation = function () { const r = fs.apply(this, arguments); if (viewMs != null) window.stormSetTime(null); warnOpen = false; paintWarn(); if (typeof selectedStation !== 'undefined' && selectedStation) fetchSpotAlerts(selectedStation); return r; };
  const fg = window.switchToGlobe; if (typeof fg === 'function') window.switchToGlobe = function () { const r = fg.apply(this, arguments); if (globeDirty) { globeDirty = false; drawGlobe(); } paintBtn(); return r; };
  document.addEventListener('DOMContentLoaded', () => { setTimeout(load, 2500); setInterval(load, REFRESH); });
  window.stormsData = () => data; window.stormsOn = () => on;
})();
