// [ADD] 공식 해상·연안 기상특보 수집·매칭 모듈 (미국 NOAA NWS + 한국 기상청 KMA)
//  - 미국(본토·알래스카·하와이·푸에르토리코·괌·사이판·팔라우·미크로네시아·아메리칸사모아):
//    NOAA NWS Alerts API (무료·키 불필요). 바다 좌표 정점도 해변 High Surf / Rip Current 특보를 놓치지 않게
//    point 조회 + 전국 서프/해안 특보 구역(bbox) 매칭을 병행해요.
//  - 한국: 기상청 API허브 특보현황(wrn_now_data.php, KMA_API_KEY). 활용 미신청(403) 시 조용히 폴백.
const { redisPipeline } = require('./_redis');

const UA = 'OceanTemp (otemp.app)';
const NWS_BASE = 'https://api.weather.gov';
const KMA_WRN_URL = 'https://apihub.kma.go.kr/api/typ01/url/wrn_now_data.php';

async function getJSON(url, ms = 9000, headers = {}) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), ms);
  try {
    const r = await fetch(url, { signal: c.signal, headers: { 'User-Agent': UA, ...headers } });
    if (!r.ok) return null;
    return await r.json();
  } catch (_) { return null; }
  finally { clearTimeout(t); }
}

// ── 권역 판정 ──
function inKorea(lat, lon) {
  return lat >= 31.5 && lat <= 39.5 && lon >= 123.5 && lon <= 132.5;
}
function inNwsArea(lat, lon) {
  if (lat >= 17 && lat <= 72 && lon >= -180 && lon <= -64) return true; // 미국 본토·알래스카·하와이·푸에르토리코
  if (lat >= 15 && lat <= 62 && lon >= 165 && lon <= 180) return true;  // 알류샨 서단·미드웨이
  if (lat >= 0 && lat <= 22 && lon >= 130 && lon <= 173) return true;   // 괌·사이판·팔라우·미크로네시아
  if (lat >= -16 && lat <= -10 && lon >= -173 && lon <= -167) return true; // 아메리칸사모아
  return false;
}

// ── NWS 해상·연안 특보 화이트리스트 (내륙 홍수/산불/폭염 등 제외) ──
// level: 3 = 위험(빨강), 2 = 경보(주황), 1 = 주의보(노랑)
const NWS_META = {
  'Tsunami Warning':             { lv: 3, ko: '쓰나미 경보',       ja: '津波警報',       es: 'Aviso de tsunami',         zh: '海嘯警報' },
  'Hurricane Warning':           { lv: 3, ko: '허리케인 경보',     ja: 'ハリケーン警報', es: 'Aviso de huracán',         zh: '颶風警報' },
  'Tropical Storm Warning':      { lv: 3, ko: '열대폭풍 경보',     ja: '熱帯暴風警報',   es: 'Aviso de tormenta tropical', zh: '熱帶風暴警報' },
  'Storm Surge Warning':         { lv: 3, ko: '폭풍해일 경보',     ja: '高潮警報',       es: 'Aviso de marejada ciclónica', zh: '風暴潮警報' },
  'Hurricane Force Wind Warning':{ lv: 3, ko: '허리케인급 강풍 경보', ja: '海上暴風警報', es: 'Aviso de viento huracanado', zh: '颶風級強風警報' },
  'Storm Warning':               { lv: 3, ko: '해상 폭풍 경보',    ja: '海上暴風警報',   es: 'Aviso de tormenta marina', zh: '海上暴風警報' },
  'Special Marine Warning':      { lv: 3, ko: '긴급 해상 경보',    ja: '特別海上警報',   es: 'Aviso marino especial',    zh: '特別海上警報' },
  'Hazardous Seas Warning':      { lv: 3, ko: '위험 파랑 경보',    ja: '波浪警報',       es: 'Aviso de mar peligrosa',   zh: '危險海況警報' },
  'High Surf Warning':           { lv: 3, ko: '높은 너울 경보',    ja: '高波警報',       es: 'Aviso de oleaje alto',     zh: '巨浪警報' },
  'Gale Warning':                { lv: 2, ko: '해상 강풍 경보',    ja: '海上強風警報',   es: 'Aviso de vendaval marino', zh: '海上強風警報' },
  'Tsunami Advisory':            { lv: 2, ko: '쓰나미 주의보',     ja: '津波注意報',     es: 'Advertencia de tsunami',   zh: '海嘯注意報' },
  'Tsunami Watch':               { lv: 2, ko: '쓰나미 예비특보',   ja: '津波監視',       es: 'Vigilancia de tsunami',    zh: '海嘯警戒' },
  'Hurricane Watch':             { lv: 2, ko: '허리케인 예비특보', ja: 'ハリケーン監視', es: 'Vigilancia de huracán',    zh: '颶風警戒' },
  'Tropical Storm Watch':        { lv: 2, ko: '열대폭풍 예비특보', ja: '熱帯暴風監視',   es: 'Vigilancia de tormenta tropical', zh: '熱帶風暴警戒' },
  'Storm Surge Watch':           { lv: 2, ko: '폭풍해일 예비특보', ja: '高潮監視',       es: 'Vigilancia de marejada',   zh: '風暴潮警戒' },
  'Storm Watch':                 { lv: 2, ko: '해상 폭풍 예비특보', ja: '海上暴風監視',  es: 'Vigilancia de tormenta marina', zh: '海上暴風警戒' },
  'Gale Watch':                  { lv: 2, ko: '해상 강풍 예비특보', ja: '海上強風監視',  es: 'Vigilancia de vendaval',   zh: '海上強風警戒' },
  'Hazardous Seas Watch':        { lv: 2, ko: '위험 파랑 예비특보', ja: '波浪監視',      es: 'Vigilancia de mar peligrosa', zh: '危險海況警戒' },
  'Heavy Freezing Spray Warning':{ lv: 2, ko: '착빙 파랑 경보',    ja: '着氷警報',       es: 'Aviso de rocío helado',    zh: '結冰浪花警報' },
  'Coastal Flood Warning':       { lv: 2, ko: '연안 침수 경보',    ja: '沿岸浸水警報',   es: 'Aviso de inundación costera', zh: '沿海淹水警報' },
  'High Wind Warning':           { lv: 2, ko: '강풍 경보',         ja: '暴風警報',       es: 'Aviso de viento fuerte',   zh: '強風警報' },
  'High Surf Advisory':          { lv: 1, ko: '높은 너울 주의보',  ja: '波浪注意報',     es: 'Advertencia de oleaje alto', zh: '長浪注意報' },
  'Small Craft Advisory':        { lv: 1, ko: '소형선박 주의보',   ja: '小型船舶注意報', es: 'Advertencia para embarcaciones', zh: '小型船隻注意報' },
  'Rip Current Statement':       { lv: 1, ko: '이안류 주의보',     ja: '離岸流注意',     es: 'Alerta de corriente de resaca', zh: '離岸流注意' },
  'Beach Hazards Statement':     { lv: 1, ko: '해변 위험 주의',    ja: '沿岸危険情報',   es: 'Aviso de peligro en playa', zh: '海灘危險注意' },
  'Coastal Flood Advisory':      { lv: 1, ko: '연안 침수 주의보',  ja: '沿岸浸水注意報', es: 'Advertencia de inundación costera', zh: '沿海淹水注意' },
  'Marine Weather Statement':    { lv: 1, ko: '해상 기상 정보',    ja: '海上気象情報',   es: 'Boletín meteorológico marino', zh: '海上氣象資訊' },
  'Wind Advisory':               { lv: 1, ko: '강풍 주의보',       ja: '強風注意報',     es: 'Advertencia de viento',    zh: '強風注意報' }
};

// 지도 광역 표시에 올릴 주요 해상 폭풍급 특보 (Small Craft Advisory 제외 → 지도 과밀 방지)
const NWS_MAP_EVENTS = [
  'Special Marine Warning', 'Hurricane Force Wind Warning', 'Storm Warning',
  'Hurricane Warning', 'Tropical Storm Warning', 'Storm Surge Warning',
  'Gale Warning', 'Hazardous Seas Warning', 'High Surf Warning',
  'Tsunami Warning', 'Tsunami Advisory'
];

// 바다 정점(PZZ...)에서도 놓치지 않도록 별도 매칭할 해변/연안 특보
const NWS_SURF_EVENTS = [
  'High Surf Warning', 'High Surf Advisory', 'Rip Current Statement',
  'Beach Hazards Statement', 'Coastal Flood Warning', 'Coastal Flood Advisory',
  'Tsunami Warning', 'Tsunami Advisory'
];

function geomBbox(geom) {
  if (!geom || !geom.coordinates) return null;
  let s = 90, n = -90, w = 180, e = -180;
  let hasPos = false, hasNeg = false;
  const walk = (a) => {
    if (typeof a[0] === 'number') {
      const lo = a[0], la = a[1];
      if (!Number.isFinite(la) || !Number.isFinite(lo)) return;
      if (la < s) s = la; if (la > n) n = la;
      if (lo > 150) hasPos = true; if (lo < -150) hasNeg = true;
      if (lo < w) w = lo; if (lo > e) e = lo;
    } else if (Array.isArray(a)) a.forEach(walk);
  };
  walk(geom.coordinates);
  if (!(s <= n && w <= e)) return null;
  // 날짜변경선(알류샨 등 ±180°) 걸치는 경우 방어: 360° 래핑 중심 계산
  let lat = (s + n) / 2, lon = (w + e) / 2;
  if (hasPos && hasNeg && (e - w) > 180) {
    let w2 = 360, e2 = 0;
    const walk2 = (a) => {
      if (typeof a[0] === 'number') {
        const lo = a[0] < 0 ? a[0] + 360 : a[0];
        if (lo < w2) w2 = lo; if (lo > e2) e2 = lo;
      } else if (Array.isArray(a)) a.forEach(walk2);
    };
    walk2(geom.coordinates);
    lon = ((w2 + e2) / 2); if (lon > 180) lon -= 360;
    w = w2 > 180 ? w2 - 360 : w2; e = e2 > 180 ? e2 - 360 : e2;
  }
  return { s: +s.toFixed(3), n: +n.toFixed(3), w: +w.toFixed(3), e: +e.toFixed(3), lat: +lat.toFixed(3), lon: +lon.toFixed(3) };
}

function inBboxPad(lat, lon, bb, padDeg) {
  if (!bb) return false;
  if (lat < bb.s - padDeg || lat > bb.n + padDeg) return false;
  if (bb.w <= bb.e) return lon >= bb.w - padDeg && lon <= bb.e + padDeg;
  // 날짜변경선 래핑 박스
  return lon >= bb.w - padDeg || lon <= bb.e + padDeg;
}

// NWS 구역 URL → bbox 캐시 (Redis 90일, 10개씩 병렬 배치 조회)
async function getZoneBboxes(zoneUrls) {
  const urls = [...new Set((zoneUrls || []).filter(Boolean))];
  const out = {};
  if (!urls.length) return out;
  const idOf = (u) => { const m = String(u).match(/\/zones\/([^/]+\/[^/?#]+)/); return m ? m[1] : null; };
  const keyed = urls.map(u => ({ u, id: idOf(u) })).filter(x => x.id);
  if (!keyed.length) return out;
  try {
    const res = await redisPipeline(keyed.map(x => ['GET', 'nws:zbox:v1:' + x.id]));
    res.forEach((r, i) => {
      if (r && r.result) { try { out[keyed[i].u] = JSON.parse(r.result); } catch (_) {} }
    });
  } catch (_) {}
  const miss = keyed.filter(x => !(x.u in out)).slice(0, 60);
  if (miss.length) {
    const cmds = [];
    for (let i = 0; i < miss.length; i += 10) {
      const batch = miss.slice(i, i + 10);
      const fetched = await Promise.all(batch.map(async (x) => {
        const j = await getJSON(x.u, 6000, { Accept: 'application/geo+json' });
        const bb = j && j.geometry ? geomBbox(j.geometry) : null;
        return { ...x, bb };
      }));
      fetched.forEach(x => {
        out[x.u] = x.bb;
        if (x.bb) cmds.push(['SET', 'nws:zbox:v1:' + x.id, JSON.stringify(x.bb), 'EX', String(90 * 86400)]);
      });
    }
    if (cmds.length) await redisPipeline(cmds).catch(() => {});
  }
  return out;
}

function normNwsFeature(f) {
  const p = f && f.properties;
  if (!p || !p.event || !NWS_META[p.event]) return null;
  if (p.expires && Date.parse(p.expires) < Date.now() - 60e3) return null;
  const meta = NWS_META[p.event];
  const desc = String(p.description || '').replace(/\s+/g, ' ').trim().slice(0, 260);
  return {
    src: 'nws',
    event: p.event,
    lv: meta.lv,
    name: { en: p.event, ko: meta.ko, ja: meta.ja, es: meta.es, zh: meta.zh },
    sender: p.senderName || 'NOAA NWS',
    area: String(p.areaDesc || '').slice(0, 160),
    headline: String(p.headline || '').slice(0, 200),
    desc,
    onset: p.onset || p.effective || null,
    expires: p.expires || p.ends || null,
    url: 'https://www.weather.gov/marine'
  };
}

// 전 미국 서프/해변 특보 캐시 (10분) — 바다 위 좌표에서도 High Surf Advisory 매칭용
async function nwsSurfFeed() {
  const ck = 'malert:nws:surf:v2';
  try {
    const [{ result }] = await redisPipeline([['GET', ck]]);
    if (result) return JSON.parse(result);
  } catch (_) {}
  const u = `${NWS_BASE}/alerts/active?status=actual&event=${encodeURIComponent(NWS_SURF_EVENTS.join(','))}`;
  const j = await getJSON(u, 9000, { Accept: 'application/geo+json' });
  const feats = (j && j.features) || [];
  const allZones = [];
  feats.forEach(f => ((f.properties && f.properties.affectedZones) || []).slice(0, 6).forEach(z => allZones.push(z)));
  const zmap = await getZoneBboxes(allZones);
  const items = [];
  for (const f of feats) {
    const a = normNwsFeature(f);
    if (!a) continue;
    const bbs = [];
    if (f.geometry) { const bb = geomBbox(f.geometry); if (bb) bbs.push(bb); }
    ((f.properties && f.properties.affectedZones) || []).slice(0, 6).forEach(z => { if (zmap[z]) bbs.push(zmap[z]); });
    if (bbs.length) items.push({ alert: a, bbs });
  }
  try { await redisPipeline([['SET', ck, JSON.stringify(items), 'EX', '600']]); } catch (_) {}
  return items;
}

async function nwsAlertsAt(lat, lon) {
  const ptUrl = `${NWS_BASE}/alerts/active?point=${lat.toFixed(4)},${lon.toFixed(4)}`;
  const [ptRes, surfList, marineList] = await Promise.all([
    getJSON(ptUrl, 8000, { Accept: 'application/geo+json' }),
    nwsSurfFeed().catch(() => []),
    nwsMarineSummary().catch(() => [])
  ]);
  const out = [];
  ((ptRes && ptRes.features) || []).forEach(f => { const a = normNwsFeature(f); if (a) out.push(a); });
  (surfList || []).forEach(it => {
    if (it.bbs && it.bbs.some(bb => inBboxPad(lat, lon, bb, 0.08))) out.push(it.alert);
  });
  (marineList || []).forEach(m => {
    const bbs = m.zoneBoxes || (m.bbox ? [{ s: m.bbox[0], w: m.bbox[1], n: m.bbox[2], e: m.bbox[3] }] : []);
    if (bbs.some(bb => inBboxPad(lat, lon, bb, 0.08))) out.push(m);
  });
  return dedupeAlerts(out);
}

// 지도/지구본용 미국 주요 해상 폭풍 요약 (senderName + event 그룹핑 → ~10건)
async function nwsMarineSummary() {
  const ck = 'malert:nws:map:v2';
  try {
    const [{ result }] = await redisPipeline([['GET', ck]]);
    if (result) return JSON.parse(result);
  } catch (_) {}
  const u = `${NWS_BASE}/alerts/active?status=actual&event=${encodeURIComponent(NWS_MAP_EVENTS.join(','))}`;
  const j = await getJSON(u, 10000, { Accept: 'application/geo+json' });
  const feats = (j && j.features) || [];
  const groups = new Map();
  for (const f of feats) {
    const a = normNwsFeature(f);
    if (!a) continue;
    const k = a.sender + '|' + a.event;
    if (!groups.has(k)) groups.set(k, { alert: a, zones: new Set(), directBb: f.geometry ? geomBbox(f.geometry) : null });
    const g = groups.get(k);
    ((f.properties && f.properties.affectedZones) || []).forEach(z => g.zones.add(z));
    if (a.expires && (!g.alert.expires || a.expires > g.alert.expires)) g.alert.expires = a.expires;
  }
  const repZones = [];
  for (const g of groups.values()) {
    if (!g.directBb) [...g.zones].slice(0, 6).forEach(z => repZones.push(z));
  }
  const zmap = await getZoneBboxes(repZones);
  const items = [];
  for (const g of groups.values()) {
    let bb = g.directBb;
    const zoneBoxes = [];
    if (bb) zoneBoxes.push(bb);
    else {
      const bbs = [...g.zones].slice(0, 6).map(z => zmap[z]).filter(Boolean);
      bbs.forEach(b => zoneBoxes.push(b));
      if (bbs.length) {
        const s = Math.min(...bbs.map(b => b.s)), n = Math.max(...bbs.map(b => b.n));
        const w = Math.min(...bbs.map(b => b.w)), e = Math.max(...bbs.map(b => b.e));
        const cross = (e - w) > 180;
        bb = cross ? bbs[0] : { s: +s.toFixed(3), n: +n.toFixed(3), w: +w.toFixed(3), e: +e.toFixed(3), lat: +((s + n) / 2).toFixed(3), lon: +((w + e) / 2).toFixed(3) };
      }
    }
    if (!bb) continue;
    items.push({
      id: 'nws:' + Buffer.from(g.alert.sender + '|' + g.alert.event).toString('base64').replace(/[^a-zA-Z0-9]/g, '').slice(0, 14),
      ...g.alert,
      lat: bb.lat, lon: bb.lon,
      bbox: [bb.s, bb.w, bb.n, bb.e],
      zoneBoxes: zoneBoxes.map(b => ({ s: b.s, w: b.w, n: b.n, e: b.e })),
      zones: g.zones.size
    });
  }
  items.sort((a, b) => b.lv - a.lv);
  try { await redisPipeline([['SET', ck, JSON.stringify(items), 'EX', '600']]); } catch (_) {}
  return items;
}

// ── 한국 기상청(KMA API허브) 해상·연안 특보 (wrn_now_data.php) ──
// 주요 해상 특보구역 명칭 키워드 → 대략적 해역 경계 박스 [s, w, n, e]
const KMA_SEA_ZONES = [
  { re: /서해북부.*앞바다/,        b: [37.4, 124.5, 38.2, 126.7] },
  { re: /서해북부.*먼바다/,        b: [37.2, 123.5, 38.5, 125.3] },
  { re: /서해중부.*앞바다/,        b: [36.0, 125.6, 37.6, 126.9] },
  { re: /서해중부.*먼바다/,        b: [35.9, 124.0, 37.5, 126.0] },
  { re: /서해남부.*앞바다/,        b: [34.2, 125.6, 36.1, 126.8] },
  { re: /서해남부.*먼바다/,        b: [33.8, 124.0, 36.1, 126.0] },
  { re: /남해서부.*앞바다/,        b: [34.1, 126.0, 35.0, 127.9] },
  { re: /남해서부.*먼바다/,        b: [33.5, 125.5, 34.5, 127.9] },
  { re: /남해동부.*앞바다/,        b: [34.5, 127.7, 35.4, 129.3] },
  { re: /남해동부.*먼바다/,        b: [33.6, 127.6, 34.8, 129.8] },
  { re: /제주도북부앞바다/,        b: [33.4, 126.1, 33.9, 127.0] },
  { re: /제주도남부앞바다/,        b: [32.9, 126.1, 33.4, 127.0] },
  { re: /제주도동부앞바다/,        b: [33.1, 126.8, 33.7, 127.4] },
  { re: /제주도서부앞바다/,        b: [33.1, 125.8, 33.7, 126.3] },
  { re: /제주도앞바다/,            b: [32.9, 125.9, 33.8, 127.3] },
  { re: /제주도남쪽.*먼바다|제주도남서|제주도남동/, b: [31.5, 125.2, 33.2, 128.0] },
  { re: /동해남부.*앞바다/,        b: [35.0, 129.0, 37.1, 129.8] },
  { re: /동해남부.*먼바다/,        b: [35.0, 129.6, 37.2, 131.8] },
  { re: /동해중부.*앞바다/,        b: [37.0, 128.7, 38.7, 129.7] },
  { re: /동해중부.*먼바다/,        b: [37.0, 129.5, 38.8, 132.2] },
  { re: /울릉도|독도/,             b: [37.1, 130.5, 37.8, 132.1] },
  { re: /제주도/,                  b: [33.1, 126.1, 33.6, 127.0] },
  { re: /부산|거제|통영|여수|남해/, b: [34.4, 127.4, 35.3, 129.3] },
  { re: /강릉|속초|동해|삼척|양양|고성|포항|영덕|울진|경주/, b: [35.7, 128.4, 38.6, 129.7] },
  { re: /태안|보령|서산|인천|옹진|군산|부안|신안|목포|완도|진도/, b: [34.1, 125.6, 37.8, 126.8] }
];

const KMA_WRN_MAP = {
  '풍랑': { en: 'High Seas / Rough Wave', ja: '波浪', es: 'Oleaje fuerte', zh: '風浪', baseLv: 2 },
  'W':    { en: 'High Seas / Rough Wave', ja: '波浪', es: 'Oleaje fuerte', zh: '風浪', baseLv: 2, ko: '풍랑' },
  '태풍': { en: 'Typhoon', ja: '台風', es: 'Tifón', zh: '颱風', baseLv: 3 },
  'T':    { en: 'Typhoon', ja: '台風', es: 'Tifón', zh: '颱風', baseLv: 3, ko: '태풍' },
  '폭풍해일': { en: 'Storm Surge', ja: '高潮', es: 'Marejada ciclónica', zh: '風暴潮', baseLv: 3 },
  'S':    { en: 'Storm Surge', ja: '高潮', es: 'Marejada ciclónica', zh: '風暴潮', baseLv: 3, ko: '폭풍해일' },
  '지진해일': { en: 'Tsunami', ja: '津波', es: 'Tsunami', zh: '海嘯', baseLv: 3 },
  '강풍': { en: 'Strong Wind', ja: '強風', es: 'Viento fuerte', zh: '強風', baseLv: 2 },
  'V':    { en: 'Strong Wind', ja: '強風', es: 'Viento fuerte', zh: '強風', baseLv: 2, ko: '강풍' }
};

function kmaZoneBox(name) {
  const s = String(name || '');
  for (const z of KMA_SEA_ZONES) if (z.re.test(s)) return z.b;
  return null;
}

async function fetchKmaWarningsRaw() {
  const key = process.env.KMA_API_KEY;
  if (!key) return { ok: false, status: 'no_key', items: [] };
  const ck = 'malert:kma:v1';
  try {
    const [{ result }] = await redisPipeline([['GET', ck]]);
    if (result) return JSON.parse(result);
  } catch (_) {}
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), 9000);
  try {
    const r = await fetch(`${KMA_WRN_URL}?fe=f&tm=&disp=0&help=1&authKey=${encodeURIComponent(key)}`, { signal: c.signal });
    const buf = await r.arrayBuffer();
    let txt;
    try { txt = new TextDecoder('euc-kr').decode(buf); } catch (_) { txt = new TextDecoder().decode(buf); }
    if (!r.ok || /"status"\s*:\s*4\d\d/.test(txt)) {
      const out = { ok: false, status: r.status, msg: txt.slice(0, 120), items: [] };
      try { await redisPipeline([['SET', ck, JSON.stringify(out), 'EX', '1800']]); } catch (_) {}
      return out;
    }
    const lines = txt.split(/\r?\n/);
    let cols = null;
    const items = [];
    for (const ln of lines) {
      const s = ln.trim();
      if (!s) continue;
      if (s.startsWith('#')) {
        const hdr = s.replace(/^#\s*/, '').split(/[\s,]+/).filter(Boolean);
        if (hdr.includes('REG_ID') && hdr.includes('WRN')) cols = hdr;
        continue;
      }
      const parts = s.replace(/,\s*=\s*$/, '').split(',').map(x => x.trim());
      if (parts.length < 8) continue;
      const get = (k, idx) => { const ci = cols ? cols.indexOf(k) : idx; return ci >= 0 ? (parts[ci] || '') : ''; };
      const regUp = get('REG_UP_KO', 1), regKo = get('REG_KO', 3);
      const tmFc = get('TM_FC', 4), tmEf = get('TM_EF', 5);
      const wrn = get('WRN', 6), lvl = get('LVL', 7), cmd = get('CMD', 8), edTm = get('ED_TM', 9);
      if (/해제/.test(cmd)) continue;
      const meta = KMA_WRN_MAP[wrn];
      if (!meta) continue;
      // 강풍은 해상 또는 해안 구역 매칭될 때만
      const areaName = regKo || regUp;
      const box = kmaZoneBox(areaName) || kmaZoneBox(regUp);
      if (!box) continue;
      const isWarn = /경보|^3$/.test(lvl), isPre = /예비|^1$/.test(lvl);
      const lv = isPre ? 1 : isWarn ? 3 : Math.min(2, meta.baseLv);
      const koBase = meta.ko || wrn;
      const koLbl = `${koBase}${isPre ? '예비특보' : isWarn ? '경보' : '주의보'}`;
      const enLbl = `${meta.en} ${isPre ? 'Watch' : isWarn ? 'Warning' : 'Advisory'}`;
      const jaLbl = `${meta.ja}${isPre ? '予備' : isWarn ? '警報' : '注意報'}`;
      const esLbl = `${meta.es} (${isPre ? 'vigilancia' : isWarn ? 'aviso' : 'advertencia'})`;
      const zhLbl = `${meta.zh}${isPre ? '預報' : isWarn ? '警報' : '注意報'}`;
      const kstIso = (v) => { const m = String(v || '').match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})/); return m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:00+09:00` : null; };
      items.push({
        id: 'kma:' + get('REG_ID', 2) + ':' + wrn,
        src: 'kma',
        event: enLbl,
        lv,
        name: { ko: koLbl, en: enLbl, ja: jaLbl, es: esLbl, zh: zhLbl },
        sender: '기상청 (KMA)',
        area: areaName,
        headline: `${areaName} ${koLbl}${edTm ? ` (해제예고 ${edTm})` : ''}`,
        desc: `${areaName} ${koLbl} 발효${cmd ? ' · ' + cmd : ''}`,
        onset: kstIso(tmEf) || kstIso(tmFc),
        expires: null,
        bbox: box,
        lat: +((box[0] + box[2]) / 2).toFixed(3),
        lon: +((box[1] + box[3]) / 2).toFixed(3),
        url: 'https://www.weather.go.kr/w/weather/warning/status.do'
      });
    }
    const out = { ok: true, status: 200, items };
    try { await redisPipeline([['SET', ck, JSON.stringify(out), 'EX', '600']]); } catch (_) {}
    return out;
  } catch (e) {
    return { ok: false, status: 'err', msg: String(e && e.message || e).slice(0, 100), items: [] };
  } finally { clearTimeout(t); }
}

async function kmaAlertsAt(lat, lon) {
  const res = await fetchKmaWarningsRaw();
  const matched = (res.items || []).filter(it => {
    const [s, w, n, e] = it.bbox;
    return lat >= s - 0.1 && lat <= n + 0.1 && lon >= w - 0.1 && lon <= e + 0.1;
  });
  return dedupeAlerts(matched);
}

async function kmaMarineSummary() {
  const res = await fetchKmaWarningsRaw();
  // 해상 특보(풍랑·태풍·폭풍해일) 또는 경보(lv>=2)만 지도 요약에 포함
  return (res.items || []).filter(it => it.lv >= 2 || /풍랑|태풍|해일/.test(it.name.ko));
}

function dedupeAlerts(list) {
  const by = new Map();
  for (const a of list) {
    const k = a.src + '|' + a.event;
    const prev = by.get(k);
    if (!prev || a.lv > prev.lv || (a.expires && (!prev.expires || a.expires > prev.expires))) by.set(k, a);
  }
  const rank = (a) => (a.lv || 1) * 10 + (/High Surf|Rip Current|Tsunami|Storm|Gale|Hazardous|풍랑|태풍|해일/i.test(a.event + ' ' + ((a.name && a.name.ko) || '')) ? 5 : /Marine Weather Statement/i.test(a.event) ? 0 : 2);
  return [...by.values()].sort((a, b) => rank(b) - rank(a));
}

// 정점 좌표 기준 실시간 해상·연안 특보 조회
async function alertsAt(lat, lon) {
  lat = +(+lat).toFixed(3); lon = +(+lon).toFixed(3);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return { ok: true, alerts: [], supported: false };
  const us = inNwsArea(lat, lon), kr = inKorea(lat, lon);
  if (!us && !kr) return { ok: true, alerts: [], supported: false };
  const ck = `malert:pt:v1:${(Math.round(lat * 20) / 20).toFixed(2)}_${(Math.round(lon * 20) / 20).toFixed(2)}`;
  try {
    const [{ result }] = await redisPipeline([['GET', ck]]);
    if (result) return JSON.parse(result);
  } catch (_) {}
  const tasks = [];
  if (us) tasks.push(nwsAlertsAt(lat, lon).catch(() => []));
  if (kr) tasks.push(kmaAlertsAt(lat, lon).catch(() => []));
  const alerts = dedupeAlerts((await Promise.all(tasks)).flat());
  const out = { ok: true, at: Date.now(), supported: true, alerts };
  try { await redisPipeline([['SET', ck, JSON.stringify(out), 'EX', '600']]); } catch (_) {}
  return out;
}

// 전 세계(현재 미국·태평양 미령 + 한국) 광역 해상 폭풍 요약 (/api/storms 에 합류)
async function marineSummary() {
  const [us, kr] = await Promise.all([
    nwsMarineSummary().catch(() => []),
    kmaMarineSummary().catch(() => [])
  ]);
  return [...us, ...kr];
}

module.exports = { alertsAt, marineSummary, fetchKmaWarningsRaw, inNwsArea, inKorea };
