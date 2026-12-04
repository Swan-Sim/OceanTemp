// [ADD] 포인트 주변 수심(해저 지형) - 지역별로 가장 촘촘한 공개 자료를 골라 씁니다.
//  한국 연안: 국립해양조사원 자연과학용 수심(150m, 공공데이터포털 KHOA_API_KEY)
//  유럽 바다: EMODnet Bathymetry DTM(약 115m, ERDDAP)
//  미국·미국령(하와이·괌·사이판·푸에르토리코 등): NOAA NCEI DEM 모자이크(수 m~수십 m, 있는 곳만)
//  그 밖(호주·동남아 등): GMRT(Global Multi-Resolution Topography, GEBCO + 다중빔 조사 자료 합본)
//  결과: 포인트 중심 약 ±1.3km 정격자(z = 고도 m, 음수 = 수심) + 요약(300m 안 최대·평균, 1km 안 최대)
//  포인트마다 한 번 받으면 Redis에 오래(180일) 저장 - 지형은 거의 안 바뀌어요.
const { redisPipeline } = require('./_redis');
const C = require('./_depth_coastal');

const HALF_LAT = 0.012; // 약 1.33km
const KEY_VER = 'depth:v1:';
// [ADD] 거친 해외 자료(GEBCO 수준)를 "원래 위치 그대로" 쓰기. true면 해안선(OSM)에 맞춘 평행 이동·가짜 육지 지우기·해안선 0m 잇기·산호초 보정을 모두 건너뛰어요.
//  보정은 칸마다 외부 서버(Overpass)에 의존해서, 일부 칸만 실패하면 이웃 칸과 위치가 어긋나 네모난 이음새가 생겼어요(예: 멕시코 소코로).
//  원본 그대로면 모든 칸이 같은 규칙이라 이음새가 없어요. 대신 해안 가까운 곳은 원본 자료(약 450m 칸) 정확도만큼 위성 사진 해안선과 어긋날 수 있어요.
//  [CHANGE] 수심 지도는 예전 방식(false = 해안선에 맞춰 평행 이동)을 쓰기로 했어요. 소코로처럼 일부 칸이 실패하면 네모난 이음새가 다시 생길 수 있어요.
const RAW_COARSE = false;
const rawStale = (o, raw) => !!o.coarse && (raw ? !o.raw : !!o.raw); // 저장본이 지금 방식과 다르게(원본 그대로 ↔ 위치 옮김) 만들어졌으면 다시 계산
const SRC = {
  khoa: { name: '국립해양조사원 자연과학용 수심', short: 'KHOA', res: 150, license: '공공누리 제1유형' },
  emodnet: { name: 'EMODnet Bathymetry DTM', short: 'EMODnet', res: 115, license: 'CC BY 4.0' },
  noaa: { name: 'NOAA NCEI DEM Global Mosaic', short: 'NOAA', res: 0, license: 'Public domain' },
  gmrt: { name: 'GMRT (Global Multi-Resolution Topography)', short: 'GMRT', res: 0, license: 'CC BY 4.0' }
};

// [ADD] 요청 한 건의 시간 예산. 함수 제한(60초)에 걸려 통째로 끊기면 아무것도 못 보여 주니까,
//  예산이 다 되면 외부 서버(해안선 등) 기다리기를 그만두고 지금까지 만든 것(덜 보정된 그림)이라도 돌려줘요.
//  덜 보정된 그림은 1시간만 저장돼서 나중에 다시 시도돼요. 요청마다 따로 세어야 해서 AsyncLocalStorage를 써요.
const { AsyncLocalStorage } = require('async_hooks');
const BUDGET = new AsyncLocalStorage();
const timeLeft = () => { const s = BUDGET.getStore(); return s ? s.until - Date.now() : Infinity; };
// [ADD] "하루에 한 번만 시도" 표시. 저장본이 없거나 낡았을 때 외부 서버에 새로 받기를 시도하면 표시를 남기고,
//  잘 받아서 저장하면 지워요. 실패하거나 시간 초과로 끊기면 표시가 남아서 그날(UTC 자정까지)은 다시 시도하지 않아요.
const dayLeftSec = () => Math.max(600, 86400 - Math.floor(Date.now() / 1000) % 86400);
const triedKey = (kind, k) => `tried:v1:${kind}:${k}`;
async function triedToday(kind, k) { try { const [r] = await redisPipeline([['EXISTS', triedKey(kind, k)]]); return !!(r && r.result); } catch (_) { return false; } }
async function markTried(kind, k) { try { await redisPipeline([['SET', triedKey(kind, k), '1', 'EX', String(dayLeftSec())]]); } catch (_) {} }
async function clearTried(kind, k) { try { await redisPipeline([['DEL', triedKey(kind, k)]]); } catch (_) {} }
async function getText(url, opt = {}, ms = 15000) {
  const lf = timeLeft(); if (lf < 2500) throw new Error('time budget used up');
  ms = Math.min(ms, lf - 1500);
  const ctl = new AbortController(), tm = setTimeout(() => ctl.abort(), ms);
  try { const r = await fetch(url, { ...opt, signal: ctl.signal }); const t = await r.text(); if (!r.ok) throw new Error(`HTTP ${r.status} ${t.slice(0, 120)}`); return t; }
  finally { clearTimeout(tm); }
}
async function getBuf(url, opt = {}, ms = 15000) {
  const lf = timeLeft(); if (lf < 2500) throw new Error('time budget used up');
  ms = Math.min(ms, lf - 1500);
  const ctl = new AbortController(), tm = setTimeout(() => ctl.abort(), ms);
  try { const r = await fetch(url, { ...opt, signal: ctl.signal }); const b = Buffer.from(await r.arrayBuffer()); if (!r.ok) throw new Error(`HTTP ${r.status}`); return b; }
  finally { clearTimeout(tm); }
}
const box = (lat, lon) => { const hl = HALF_LAT / Math.cos(lat * Math.PI / 180); return { s: lat - HALF_LAT, n: lat + HALF_LAT, w: lon - hl, e: lon + hl }; };
const inKorea = (lat, lon) => lat > 32 && lat < 39 && lon > 124 && lon < 132;
const inEmodnet = (lat, lon) => lat > 11 && lat < 90 && lon > -70.5 && lon < 43 && !(lon < -30 && lat < 55); // 유럽 바다 + 북대서양 일부
const inUsArea = (lat, lon) => (lon < -60 && lat > 15) || (lon < -150 && lat > 15 && lat < 30) || (lon > 144 && lon < 146.5 && lat > 13 && lat < 21) || (lon < -168 && lat < -10 && lat > -16) || (lon > -68 && lon < -64 && lat > 17 && lat < 19);

// 흩어진 점 → 정격자(가장 가까운 점, maxDist m 안)
function gridFromPoints(pts, b, dla, dlo, maxDist) {
  const rows = Math.round((b.n - b.s) / dla) + 1, cols = Math.round((b.e - b.w) / dlo) + 1;
  const kx = 111320 * Math.cos((b.s + b.n) / 2 * Math.PI / 180), H = new Map();
  pts.forEach(p => { const k = Math.floor((p[0] - b.s) / dla) + '_' + Math.floor((p[1] - b.w) / dlo); (H.get(k) || H.set(k, []).get(k)).push(p); });
  const z = [];
  for (let i = 0; i < rows; i++) for (let j = 0; j < cols; j++) {
    const la = b.s + i * dla, lo = b.w + j * dlo; let best = null, bd = 1e9;
    for (let a = i - 1; a <= i + 1; a++) for (let c = j - 1; c <= j + 1; c++) (H.get(a + '_' + c) || []).forEach(p => { const d = Math.hypot((p[0] - la) * 111320, (p[1] - lo) * kx); if (d < bd) { bd = d; best = p; } });
    z.push(best && bd <= maxDist ? Math.round(best[2] * 10) / 10 : null);
  }
  return { la0: b.s, lo0: b.w, dla, dlo, rows, cols, z };
}

// ── 국립해양조사원(150m, 약간 기울어진 격자 → 정격자로) ──
async function fromKhoa(b) {
  const key = process.env.KHOA_API_KEY; if (!key) return null;
  const r4 = v => v.toFixed(4), lat = (b.s + b.n) / 2;
  const page = async (no) => {
    const t = await getText(`https://apis.data.go.kr/1192136/waterDepth/GetWaterDepthApiService?serviceKey=${encodeURIComponent(key)}&type=json&ymin=${r4(b.s)}&ymax=${r4(b.n)}&xmin=${r4(b.w)}&xmax=${r4(b.e)}&pageNo=${no}&numOfRows=300`, {}, 12000);
    const j = JSON.parse(t), body = (j.response && j.response.body) || j.body || {}, head = (j.response && j.response.header) || j.header || {};
    if (head.resultCode && head.resultCode !== '00') { if (head.resultCode === '03') return { total: 0, rows: [] }; throw new Error(`${head.resultCode} ${head.resultMsg || ''}`); }
    let it = body.items && body.items.item; if (it && !Array.isArray(it)) it = [it];
    return { total: +body.totalCount || 0, rows: (it || []).map(x => [+x.lat, +x.lot, -(+x.dpwt)]).filter(r => r.every(Number.isFinite)) };
  };
  const t0 = Date.now(), BUDGET = 30000; // [ADD] 30초 넘으면 포기(서버 60초 한도 안에서 다음 자료로 넘어가게)
  const first = await page(1); if (!first.total) return null;
  // [FIX] 예전엔 나머지 쪽을 한꺼번에(최대 19개) 요청하고 실패한 쪽은 조용히 빼서, 타일 일부가 통째로 비어 "육지"(검은 네모)로 그려졌어요.
  //  → 4개씩 나눠 받고, 실패하면 2번 더 시도, 그래도 실패하면 이 타일은 저장하지 않고 다음에 다시
  const rows = first.rows.slice(), pages = Math.min(40, Math.ceil(first.total / 300)), todo = Array.from({ length: pages - 1 }, (_, i) => i + 2);
  const one = async (no) => { for (let k = 0; ; k++) { try { return await page(no); } catch (e) { if (k >= 2) throw e; await new Promise(r => setTimeout(r, 600 * (k + 1))); } } };
  for (let i = 0; i < todo.length; i += 4) { if (Date.now() - t0 > BUDGET) throw new Error('khoa timeout ' + rows.length + '/' + first.total); (await Promise.all(todo.slice(i, i + 4).map(one))).forEach(m => rows.push(...m.rows)); }
  if (rows.length < Math.min(first.total, pages * 300) * 0.95) throw new Error(`khoa partial ${rows.length}/${first.total}`);
  if (rows.length < 4) return null;
  // 지도 타일끼리 이어 붙도록 격자 시작점을 전 세계 공통 눈금(위도 0.00135°, 경도 0.0016°)에 맞춤
  const dla = 0.00135, dlo = 0.0016, gb = { s: Math.ceil(b.s / dla) * dla, n: b.n, w: Math.ceil(b.w / dlo) * dlo, e: b.e };
  return { src: 'khoa', res: 150, nullLand: true, kp: true, grid: gridFromPoints(rows, gb, dla, dlo, 110) };
}

// ── EMODnet 2024 WCS (Float32 GeoTIFF, 유럽 + 카리브해 ~115m) ──
async function fromEmodnet(b) {
  return await C.fromEmodnetWcs(b, getBuf);
}

// ── NOAA DEM 모자이크 (~30m 고해상도 Float32 GeoTIFF 우선, 실패 시 getSamples 폴백) ──
async function fromNoaa(b) {
  try {
    const hi = await C.fromNoaaHiRes(b, getText, getBuf);
    if (hi && hi.coarse) return null;
    if (hi) return hi;
  } catch (_) {}
  // 폴백: 전 세계 공통 눈금(1/1200° ≈ 90m)의 점들을 1,000개씩 나눠 조회
  const d = 1 / 1200, la0 = Math.ceil(b.s / d) * d, lo0 = Math.ceil(b.w / d) * d;
  const rowsN = Math.floor((b.n - la0) / d) + 1, colsN = Math.floor((b.e - lo0) / d) + 1, pts = [];
  if (rowsN * colsN > 12000) return null;
  for (let i = 0; i < rowsN; i++) for (let j = 0; j < colsN; j++) pts.push([lo0 + j * d, la0 + i * d]);
  const chunks = []; for (let k = 0; k < pts.length; k += 1000) chunks.push(pts.slice(k, k + 1000));
  const res = await Promise.all(chunks.map(async (ch, ci) => {
    const body = new URLSearchParams({ f: 'json', geometryType: 'esriGeometryMultipoint', returnFirstValueOnly: 'true', geometry: JSON.stringify({ points: ch, spatialReference: { wkid: 4326 } }) });
    const j = JSON.parse(await getText('https://gis.ngdc.noaa.gov/arcgis/rest/services/DEM_mosaics/DEM_all/ImageServer/getSamples', { method: 'POST', body }, 20000));
    return (j.samples || []).map(s => ({ ...s, locationId: s.locationId + ci * 1000 }));
  }));
  const S = res.flat(); if (S.length < pts.length * 0.8) return null;
  const resDeg = Math.max(...S.map(s => +s.resolution || 1)); // 가장 거친 칸 기준
  const resM = resDeg * 111320; if (!(resM <= 100)) return null; // GEBCO 수준(460m)이면 GMRT가 나아요
  const z = new Array(rowsN * colsN).fill(null);
  S.forEach(s => { const v = +s.value; if (Number.isFinite(v) && Math.abs(v) < 12000) z[s.locationId] = Math.round(v * 10) / 10; });
  return { src: 'noaa', res: Math.max(3, Math.round(resM)), grid: { la0, lo0, dla: d, dlo: d, rows: rowsN, cols: colsN, z } };
}

// ── GMRT(ESRI ASCII 격자, 위쪽 줄이 북쪽) ──
async function fromGmrt(b, opt = {}) {
  const q = `minlongitude=${b.w.toFixed(5)}&maxlongitude=${b.e.toFixed(5)}&minlatitude=${b.s.toFixed(5)}&maxlatitude=${b.n.toFixed(5)}&format=esriascii&resolution=high`;
  // [ADD] topo-mask = 실제 다중빔 조사(고해상도)가 있는 칸만 값이 있음 → 나머지는 GEBCO(약 450m)를 늘린 거친 값
  const [t, tm] = await Promise.all([getText(`https://www.gmrt.org/services/GridServer?${q}`, {}, 20000), (opt.mask === false ? Promise.resolve(null) : getText(`https://www.gmrt.org/services/GridServer?${q}&layer=topo-mask`, {}, 20000).catch(() => null))]);
  const L = t.trim().split('\n'), hd = {}; let k = 0;
  for (; k < L.length && /^[a-z_]+\s/i.test(L[k]); k++) { const [a, v] = L[k].trim().split(/\s+/); hd[a.toLowerCase()] = +v; }
  const cols = hd.ncols, rows = hd.nrows, cs = hd.cellsize, nod = hd.nodata_value; if (!cols || !rows || !cs) return null;
  const vals = L.slice(k).join(' ').trim().split(/\s+/).map(Number);
  const z = new Array(rows * cols).fill(null);
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) { const v = vals[r * cols + c]; if (Number.isFinite(v) && v !== nod) z[(rows - 1 - r) * cols + c] = Math.round(v * 10) / 10; }
  let hiFrac = null;
  if (tm) { const mv = tm.trim().split('\n').filter(l => !/^[a-z_]+\s/i.test(l)).join(' ').trim().split(/\s+/).map(Number); let sea = 0, hi = 0;
    for (let i = 0; i < vals.length; i++) { if (!(vals[i] < 0) || vals[i] === nod) continue; sea++; if (Number.isFinite(mv[i]) && mv[i] !== nod) hi++; }
    hiFrac = sea ? hi / sea : 0; }
  return { src: 'gmrt', res: Math.round(cs * 111320), hiFrac, grid: { la0: hd.yllcorner + cs / 2, lo0: hd.xllcorner + cs / 2, dla: cs, dlo: cs, rows, cols, z } };
}

// 요약: 포인트에서 300m·1km 안 물(z<0) 칸의 최대·평균 수심, 포인트 지점 수심
function summarize(g, lat, lon) {
  const kx = 111320 * Math.cos(lat * Math.PI / 180);
  const ring = (rm) => { let mx = 0, s = 0, n = 0; for (let i = 0; i < g.rows; i++) for (let j = 0; j < g.cols; j++) {
    const v = g.z[i * g.cols + j]; if (v == null || v >= 0) continue;
    const d = Math.hypot((g.la0 + i * g.dla - lat) * 111320, (g.lo0 + j * g.dlo - lon) * kx); if (d > rm) continue;
    mx = Math.max(mx, -v); s += -v; n++; } return n ? { max: Math.round(mx), avg: Math.round(s / n), n } : null; };
  let near = ring(300), wide = 300; if (!near) { near = ring(500); wide = 500; } // 좌표가 육지에 찍힌 포인트
  const far = ring(1000);
  // 포인트 지점(쌍선형, 네 칸 다 있을 때만)
  const fi = (lat - g.la0) / g.dla, fj = (lon - g.lo0) / g.dlo, i = Math.floor(fi), j = Math.floor(fj);
  let at = null;
  if (i >= 0 && j >= 0 && i < g.rows - 1 && j < g.cols - 1) { const q = [g.z[i * g.cols + j], g.z[i * g.cols + j + 1], g.z[(i + 1) * g.cols + j], g.z[(i + 1) * g.cols + j + 1]];
    if (q.every(v => v != null)) { const a = fi - i, c = fj - j; const v = q[0] * (1 - a) * (1 - c) + q[1] * (1 - a) * c + q[2] * a * (1 - c) + q[3] * a * c; at = v < 0 ? Math.round(-v) : 0; } }
  return near || far ? { max300: near && near.max, avg300: near && near.avg, radius: wide, max1k: far && far.max, at } : null;
}

// 격자에서 b(남북동서) 범위만 잘라내기
function cropGrid(g, b) {
  const i0 = Math.max(0, Math.floor((b.s - g.la0) / g.dla)), i1 = Math.min(g.rows - 1, Math.ceil((b.n - g.la0) / g.dla));
  const j0 = Math.max(0, Math.floor((b.w - g.lo0) / g.dlo)), j1 = Math.min(g.cols - 1, Math.ceil((b.e - g.lo0) / g.dlo));
  const rows = i1 - i0 + 1, cols = j1 - j0 + 1, z = new Array(rows * cols);
  for (let i = 0; i < rows; i++) for (let j = 0; j < cols; j++) z[i * cols + j] = g.z[(i0 + i) * g.cols + j0 + j];
  return { la0: g.la0 + i0 * g.dla, lo0: g.lo0 + j0 * g.dlo, dla: g.dla, dlo: g.dlo, rows, cols, z };
}
// 지역별 순서대로 시도 → 첫 성공
async function depthAt(lat, lon, opt = {}) {
  lat = +(+lat).toFixed(4); lon = +(+lon).toFixed(4);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  const ck = KEY_VER + lat + '_' + lon;
  const SF = await sigFor(box(lat, lon)), profs = SF.profs; let pf = SF.sig; // [ADD] 포인트 현지 지형 + 최소 수심 구역(바뀌면 다시 계산)
  if (!opt.fresh) { try { const [{ result }] = await redisPipeline([['GET', ck]]); if (result) { const o = JSON.parse(result); if (o.cs2 && !((o.src === 'noaa' || o.src === 'emodnet') && !o.ar2) && !(o.src === 'gmrt' && !o.sf12) && !rawStale(o, RAW_COARSE) && (o.pf || '') === pf) return o; } } catch (_) {} }
  const order = inKorea(lat, lon) ? [fromKhoa, fromGmrt] : inEmodnet(lat, lon) ? [fromEmodnet, fromGmrt] : inUsArea(lat, lon) ? [fromNoaa, fromGmrt] : [fromNoaa, fromGmrt];
  const errors = [];
  const nZ = 2 ** DTILE_Z, tx = Math.floor((lon + 180) / 360 * nZ), rr = lat * Math.PI / 180, ty = Math.floor((1 - Math.log(Math.tan(rr) + 1 / Math.cos(rr)) / Math.PI) / 2 * nZ);
  for (const fn of order) {
    try {
      const bx = box(lat, lon);
      let r, fix = { cs2: true };
      if (fn === fromGmrt) { // [FIX] 지도 수심 타일과 똑같이: 해안선 기준 위치 보정 + 육지 DEM 경사 기반 연안 보간 + ACA 리프
        const P = 0.02; r = await fn({ s: bx.s - P, n: bx.n + P, w: bx.w - P, e: bx.e + P });
        if (!r) continue;
        fix.coarse = !(r.hiFrac >= 0.5); fix.sf4 = true; fix.sf5 = true; fix.sf6 = true; fix.sf7 = true; fix.sf12 = true;
        if (fix.coarse && RAW_COARSE) { fix.raw = true; fix.coastFixed = true; }
        else if (fix.coarse) {
          try {
            await warpByShiftField(r.grid, tx, ty); shiftSouth(r.grid);
            const A = await areaControls(tx, ty); landFix(r.grid, A.segsAll);
            r.grid = cropGrid(r.grid, { s: bx.s - 0.006, n: bx.n + 0.006, w: bx.w - 0.006, e: bx.e + 0.006 });
            r.grid = C.upsampleGrid(r.grid, 35, 160);
            const [dem, tags, aca] = await Promise.all([
              C.fetchTerrariumDem(tx, ty, tileBox, getBuf),
              C.fetchCoastTags(tx, ty, tileBox, redisPipeline, overpass),
              C.fetchAcaGeomorphic(tx, ty, tileBox, redisPipeline, getText)
            ]);
            const steep = C.computeSegmentSteepness(A.segsAll, dem, tags, lat);
            C.applyCoastalSlope(r.grid, A.segsAll, steep, { coarse: true, dem });
            if (aca && aca.length) C.applyAcaShallow(r.grid, aca, { dem, coast: r.grid._coast });
            else try { reefFix(r.grid, await reefSegs(tx, ty)); } catch (_) {}
            C.removeVirtualPonds(r.grid, dem, r.grid._coast);
            fix.coastFixed = true;
          } catch (e) { fix.coastFixed = false; }
          delete r.grid._segs; delete r.grid._segsAll; delete r.grid._coast;
        }
        r.grid = cropGrid(r.grid, bx);
      } else {
        r = await fn(bx);
        if (r && (r.src === 'khoa' || r.src === 'emodnet')) {
          try {
            r.grid = C.upsampleGrid(r.grid, 35, 140);
            const [segs, dem, tags, aca] = await Promise.all([
              coastSegsTile(tx, ty),
              C.fetchTerrariumDem(tx, ty, tileBox, getBuf),
              C.fetchCoastTags(tx, ty, tileBox, redisPipeline, overpass),
              C.fetchAcaGeomorphic(tx, ty, tileBox, redisPipeline, getText)
            ]);
            if (segs && segs.length) {
              const steep = C.computeSegmentSteepness(segs, dem, tags, lat);
              C.applyCoastalSlope(r.grid, segs, steep, { coarse: false, refineZone: r.src === 'khoa' ? 180 : 140, withEnc: !!(aca && aca.length) });
            }
            if (aca && aca.length) C.applyAcaShallow(r.grid, aca, { dem, coast: r.grid._coast });
            delete r.grid._coast;
          } catch (_) {}
        }
      }
      if (!r) continue;
      if (profs.length) { try { applyProfiles(r.grid, profs, await coastSegsTile(tx, ty)); fix.pf = pf; } catch (_) { fix.pf = ''; } } // 포인트 현지 지형
      if (SF.fixes.length) applyFixes(r.grid, SF.fixes); if (fix.pf === undefined) fix.pf = pf; // [ADD] 최소 수심 구역
      const sum = summarize(r.grid, lat, lon);
      if (!sum) continue;
      const out = { ok: true, lat, lon, src: r.src, srcName: SRC[r.src].name, srcShort: SRC[r.src].short, license: SRC[r.src].license, res: r.res, ar2: !!r.ar2 || undefined, ...sum, ...fix, grid: r.grid, saved: Date.now() };
      try { await redisPipeline([['SET', ck, JSON.stringify(out), 'EX', String(fix.coarse && !fix.coastFixed ? 3600 : 180 * 86400)]]); } catch (_) {}
      return out;
    } catch (e) { errors.push(fn.name + ': ' + String(e && e.message || e).replace(/serviceKey=[^&\s]+/g, 'serviceKey=***').slice(0, 160)); }
  }
  return { ok: false, lat, lon, errors };
}

// [FIX] OSM 해안선 서버(Overpass): 동시 타일 요청이 한 서버에 몰려 429·경계 불일치가 생기지 않도록 시작 미러를 분산하고 미러별 제한시간 단축
const OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://maps.mail.ru/osm/tools/overpass/api/interpreter', 'https://overpass.private.coffee/api/interpreter', 'https://overpass.kumi.systems/api/interpreter'];
async function overpass(q, ms = 14000) {
  let last = null;
  const start = Math.floor(Math.random() * OVERPASS.length);
  for (let round = 0; round < 2; round++) {
    if (round) { if (timeLeft() < 10000) break; await new Promise(r => setTimeout(r, 900 + Math.floor(Math.random() * 600))); }
    const stepMs = round === 0 ? Math.min(ms, 8000) : Math.min(ms, 10000);
    for (let k = 0; k < OVERPASS.length; k++) {
      const u = OVERPASS[(start + k) % OVERPASS.length];
      if (timeLeft() < 3000) { last = last || new Error('time budget used up'); break; }
      try { const t = await getText(u, { method: 'POST', body: 'data=' + encodeURIComponent(q), headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'otemp.app depth layer' } }, stepMs);
        if (!/^\s*\{/.test(t)) throw new Error('overpass not json'); const r = JSON.parse(t);
        if (r.remark && /error|timed out|runtime/i.test(r.remark)) throw new Error('overpass ' + r.remark.slice(0, 80)); return r; }
      catch (e) { last = e; }
    }
  }
  throw last || new Error('overpass');
}
// [ADD] 거친 수심(GMRT 중 GEBCO 수준) "영점 맞추기" - OpenStreetMap 해안선 기준으로 격자 위치만 바로잡기(아래 coastShift)
//  해안선: Overpass API(OSM, ODbL) way["natural"="coastline"]. OSM 규칙상 선의 진행 방향 왼쪽이 육지예요.
async function coastSegments(b) {
  const q = `[out:json][timeout:25];way["natural"="coastline"](${b.s.toFixed(4)},${b.w.toFixed(4)},${b.n.toFixed(4)},${b.e.toFixed(4)});out geom;`;
  const j = await overpass(q, 25000), segs = [];
  (j.elements || []).forEach(w => { const g = w.geometry || []; for (let i = 1; i < g.length; i++) if (g[i - 1] && g[i]) segs.push([g[i - 1].lat, g[i - 1].lon, g[i].lat, g[i].lon]); });
  return segs;
}
// [CHANGE] 거친 수심 "영점 맞추기" = 값을 고치지 않고 격자 전체를 옮기기(평행 이동)만 해요.
//  OpenStreetMap 해안선(선의 왼쪽이 육지)을 기준으로, 격자를 동서남북 ±1.5km 안에서 50m씩 옮겨 보며
//  "해안선 위는 얕고, 해안에서 바다 쪽 300m는 깊은" 위치를 찾아 그만큼 옮겨요. 수심 값 자체는 원래 자료 그대로예요.
function coastShift(g, segs) {
  if (!segs.length) return null;
  const lat0 = g.la0 + (g.rows - 1) * g.dla / 2, kx = Math.cos(lat0 * Math.PI / 180) * 111320, ky = 111320;
  // 해안선 위 점(약 60m 간격)과, 그 점에서 바다 쪽(선의 오른쪽)으로 300m 떨어진 점
  const coast = [], sea = [];
  segs.forEach(s => {
    const x1 = s[1] * kx, y1 = s[0] * ky, x2 = s[3] * kx, y2 = s[2] * ky, L = Math.hypot(x2 - x1, y2 - y1); if (!L) return;
    const nx = (y2 - y1) / L, ny = -(x2 - x1) / L; // 오른쪽(바다) 방향
    for (let d = 0; d < L; d += 60) { const x = x1 + (x2 - x1) * d / L, y = y1 + (y2 - y1) * d / L; coast.push([x, y]); sea.push([x + nx * 300, y + ny * 300]); }
  });
  if (coast.length < 5) return null;
  const step = Math.max(1, Math.floor(coast.length / 600)); // 점이 너무 많으면 골고루 줄이기
  const C = coast.filter((_, i) => i % step === 0), Sx = sea.filter((_, i) => i % step === 0);
  const z = (x, y) => { // 미터 좌표 → 격자 값(쌍선형, 밖이면 NaN, 빈 칸=육지 +2)
    const fi = (y / ky - g.la0) / g.dla, fj = (x / kx - g.lo0) / g.dlo; if (fi < 0 || fj < 0 || fi > g.rows - 1 || fj > g.cols - 1) return NaN;
    const i = Math.min(g.rows - 2, Math.floor(fi)), j = Math.min(g.cols - 2, Math.floor(fj)), a = fi - i, b = fj - j, G = (r, c) => { const v = g.z[r * g.cols + c]; return v == null ? 2 : v; };
    return G(i, j) * (1 - a) * (1 - b) + G(i, j + 1) * (1 - a) * b + G(i + 1, j) * a * (1 - b) + G(i + 1, j + 1) * a * b; };
  const score = (dx, dy) => { // 작을수록 좋음: 해안선 위 수심(얕을수록) - 0.5 × 바다 쪽 300m 수심(깊을수록)
    let a = 0, n = 0, w = 0, m = 0;
    for (let k = 0; k < C.length; k++) { const v = z(C[k][0] - dx, C[k][1] - dy), u = z(Sx[k][0] - dx, Sx[k][1] - dy);
      if (!isNaN(v)) { a += Math.max(0, -v); n++; } if (!isNaN(u)) { w += Math.max(0, -u); m++; } }
    return n < 5 || m < 5 ? Infinity : a / n - 0.5 * w / m; };
  const base = score(0, 0); let best = { dx: 0, dy: 0, s: base };
  for (let dx = -1500; dx <= 1500; dx += 100) for (let dy = -1500; dy <= 1500; dy += 100) { const s = score(dx, dy); if (s < best.s) best = { dx, dy, s }; }
  for (let dx = best.dx - 100; dx <= best.dx + 100; dx += 25) for (let dy = best.dy - 100; dy <= best.dy + 100; dy += 25) { const s = score(dx, dy); if (s < best.s) best = { dx, dy, s }; }
  // 확실히 나아질 때만 옮김(점수 차 1.5m 이상)
  if (!(base - best.s >= 1.5) || (!best.dx && !best.dy)) return { dx: 0, dy: 0, moved: false };
  g.la0 += best.dy / ky; g.lo0 += best.dx / kx;
  return { dx: best.dx, dy: best.dy, moved: true };
}

// [ADD] 옮길 거리는 칸(약 4km)마다 따로 정하면 이웃 칸과 어긋나서, 더 큰 구역(웹 메르카토르 줌 11, 한 변 약 18km) 하나에
//  한 번만 정하고 그 안의 모든 칸이 같은 거리만큼 옮겨요. 구역 전체의 해안선을 다 써서 더 안정적이에요. 결과는 180일 저장.
async function blockShift(lat, lon) {
  const Z = 11, n = 2 ** Z, bx = Math.floor((lon + 180) / 360 * n), r = lat * Math.PI / 180, by = Math.floor((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * n);
  const ck = `dshift:v1:${bx}_${by}`;
  try { const [{ result }] = await redisPipeline([['GET', ck]]); if (result) return JSON.parse(result); } catch (_) {}
  const LON = (v) => v / n * 360 - 180, LAT = (v) => Math.atan(Math.sinh(Math.PI * (1 - 2 * v / n))) * 180 / Math.PI;
  const bb = { s: LAT(by + 1) - 0.015, n: LAT(by) + 0.015, w: LON(bx) - 0.015, e: LON(bx + 1) + 0.015 };
  const q = `minlongitude=${bb.w.toFixed(5)}&maxlongitude=${bb.e.toFixed(5)}&minlatitude=${bb.s.toFixed(5)}&maxlatitude=${bb.n.toFixed(5)}&format=esriascii&resolution=med`;
  const [t, segs] = await Promise.all([getText(`https://www.gmrt.org/services/GridServer?${q}`, {}, 25000), coastSegments(bb)]);
  const L = t.trim().split('\n'), hd = {}; let k = 0;
  for (; k < L.length && /^[a-z_]+\s/i.test(L[k]); k++) { const [a, v] = L[k].trim().split(/\s+/); hd[a.toLowerCase()] = +v; }
  const cols = hd.ncols, rows = hd.nrows, cs = hd.cellsize, nod = hd.nodata_value; if (!cols || !rows || !cs) throw new Error('gmrt block');
  const vals = L.slice(k).join(' ').trim().split(/\s+/).map(Number), z = new Array(rows * cols).fill(null);
  for (let rr = 0; rr < rows; rr++) for (let c = 0; c < cols; c++) { const v = vals[rr * cols + c]; if (Number.isFinite(v) && v !== nod) z[(rows - 1 - rr) * cols + c] = v; }
  const g = { la0: hd.yllcorner + cs / 2, lo0: hd.xllcorner + cs / 2, dla: cs, dlo: cs, rows, cols, z };
  const res = coastShift(g, segs) || { dx: 0, dy: 0, moved: false };
  const out = { dx: res.dx || 0, dy: res.dy || 0, moved: !!res.moved, segs: segs.length };
  try { await redisPipeline([['SET', ck, JSON.stringify(out), 'EX', String(180 * 86400)]]); } catch (_) {}
  return out;
}

// [CHANGE] 이동량은 "해안선 덩어리"마다 따로 재요(작은 섬 하나, 긴 해안은 약 3km씩 나눔).
//  각 덩어리 가운데에 "이만큼 옮기면 맞는다"는 점(기준점)을 두고, 지도 위 어느 곳이든 반경 2.4km 안 기준점들의 값을
//  가까울수록 크게 섞어서 옮겨요. 기준점에서 멀어지면(먼바다) 점점 0으로. 같은 기준점을 모든 칸이 같이 쓰니 칸 경계에서 이어져요.
//  수심 값은 원본 그대로, 위치만 옮김.
const CTL_R = 2400;
async function coastLines(b) {
  const q = `[out:json][timeout:25];way["natural"="coastline"](${b.s.toFixed(4)},${b.w.toFixed(4)},${b.n.toFixed(4)},${b.e.toFixed(4)});out geom;`;
  const j = await overpass(q); // 실패하면 오류(해안선 없음으로 저장하지 않음)
  const ways = (j.elements || []).map(w => (w.geometry || []).filter(Boolean).map(p => [p.lat, p.lon])).filter(l => l.length >= 2);
  // 끝점이 이어진 길끼리 합치기(섬 하나 = 한 덩어리)
  const K = (p) => p[0].toFixed(6) + ',' + p[1].toFixed(6), lines = ways.slice();
  for (let merged = true; merged;) {
    merged = false;
    for (let i = 0; i < lines.length && !merged; i++) for (let j = 0; j < lines.length && !merged; j++) {
      if (i === j) continue; const a = lines[i], c = lines[j];
      if (K(a[a.length - 1]) === K(c[0])) { lines[i] = a.concat(c.slice(1)); lines.splice(j, 1); merged = true; }
    }
  }
  return lines;
}
// [FIX] 주변 3×3칸의 기준점을 한 번에: 저장 안 된 칸들만 모아서 해안선 1번 + 수심 1번 받아 계산(예전엔 칸마다 따로 받아 느리고 자주 실패,
//  실패해도 조용히 넘어가서 기준점 없이 저장되는 문제가 있었어요). 하나라도 실패하면 오류 → 보정 안 된 그림은 짧게만 보관
async function areaControls(x, y) {
  const keys = []; for (const j of [-1, 0, 1]) for (const i of [-1, 0, 1]) keys.push([x + i, y + j]);
  const ck = (k) => `tctl:v3:${k[0]}_${k[1]}`, got = {}; // v3 = { c: 기준점, s: 이 칸 근처 해안선 조각 }
  try { const rs = await redisPipeline(keys.map(k => ['GET', ck(k)])); rs.forEach((r, i) => { if (r && r.result) got[i] = JSON.parse(r.result); }); } catch (_) {}
  const miss = keys.map((k, i) => i).filter(i => !got[i]);
  if (miss.length) {
    const boxes = miss.map(i => tileBox(keys[i][0], keys[i][1])), P = 0.03;
    const b = { s: Math.min(...boxes.map(t => t.s)) - P, n: Math.max(...boxes.map(t => t.n)) + P, w: Math.min(...boxes.map(t => t.w)) - P, e: Math.max(...boxes.map(t => t.e)) + P };
    let lines;
    try { lines = await coastLines(b); }
    catch (e) { // [FIX] 해안선 서버 실패: 가운데 칸이 저장돼 있으면 저장된 칸들만으로 계속(위치 보정이 통째로 빠지는 것보다 나음), 아니면 실패
      if (!got[4]) throw e;
      const seg4p = (a) => { const o = []; for (let k = 0; k + 3 < (a || []).length; k += 4) o.push([a[k], a[k + 1], a[k + 2], a[k + 3]]); return o; };
      return { partial: true, ctl: keys.map((k, i) => (got[i] && got[i].c) || []).flat(), segs: seg4p(got[4].s), segsAll: keys.map((k, i) => seg4p(got[i] && got[i].s)).flat() };
    }
    const kx = Math.cos((b.s + b.n) / 2 * Math.PI / 180) * 111320, ky = 111320;
    // 덩어리 나누기: 둘레 6km 이하는 통째로(섬 하나), 긴 해안은 3km씩
    const chunks = [];
    lines.forEach(l => {
      let len = 0; for (let i = 1; i < l.length; i++) len += Math.hypot((l[i][1] - l[i - 1][1]) * kx, (l[i][0] - l[i - 1][0]) * ky);
      if (len <= 6000) { chunks.push(l); return; }
      let cur = [l[0]], acc = 0;
      for (let i = 1; i < l.length; i++) { const d = Math.hypot((l[i][1] - l[i - 1][1]) * kx, (l[i][0] - l[i - 1][0]) * ky); cur.push(l[i]); acc += d;
        if (acc >= 3000) { chunks.push(cur); cur = [l[i]]; acc = 0; } }
      if (cur.length >= 2) chunks.push(cur);
    });
    const cs = chunks.map(c => ({ c, la: c.reduce((a, p) => a + p[0], 0) / c.length, lo: c.reduce((a, p) => a + p[1], 0) / c.length }));
    let r = null; const need = miss.some((i, n) => cs.some(o => { const t = boxes[n]; return o.la >= t.s && o.la < t.n && o.lo >= t.w && o.lo < t.e; }));
    if (need) { r = await fromGmrt(b, { mask: false }); if (!r) throw new Error('gmrt'); }
    const sets = [];
    miss.forEach((i, n) => {
      const t = boxes[n], ctl = [];
      cs.filter(o => o.la >= t.s && o.la < t.n && o.lo >= t.w && o.lo < t.e).forEach(o => { // 가운데가 이 칸 안인 덩어리만 이 칸이 맡음
        const segs = []; for (let k = 1; k < o.c.length; k++) segs.push([o.c[k - 1][0], o.c[k - 1][1], o.c[k][0], o.c[k][1]]);
        const m = coastShift(Object.assign({}, r.grid), segs);
        if (m) ctl.push({ la: +o.la.toFixed(5), lo: +o.lo.toFixed(5), dx: m.dx, dy: m.dy, n: segs.length });
      });
      // 이 칸 근처(약 650m 여유) 해안선 조각도 같이 저장 → 해안선 = 0m 기준으로 쓰기
      const E = 0.006, inb = (la, lo) => la >= t.s - E && la <= t.n + E && lo >= t.w - E && lo <= t.e + E, sg = [];
      lines.forEach(l => { for (let k = 1; k < l.length; k++) if (inb(l[k - 1][0], l[k - 1][1]) || inb(l[k][0], l[k][1])) sg.push(q5(l[k - 1][0]), q5(l[k - 1][1]), q5(l[k][0]), q5(l[k][1])); });
      got[i] = { c: ctl, s: sg }; sets.push(['SET', ck(keys[i]), JSON.stringify(got[i]), 'EX', String(180 * 86400)]);
    });
    try { await redisPipeline(sets); } catch (_) {}
  }
  const seg4 = (a) => { const o = []; for (let k = 0; k + 3 < (a || []).length; k += 4) o.push([a[k], a[k + 1], a[k + 2], a[k + 3]]); return o; };
  return { ctl: keys.map((k, i) => (got[i] && got[i].c) || []).flat(), segs: seg4(got[4] && got[4].s), segsAll: keys.map((k, i) => seg4(got[i] && got[i].s)).flat() };
}
// [ADD] 해안선 = 수심 0m. 거친 자료(약 450m 간격)는 작은 섬 바로 옆이 50m로 뭉개져 있어서, 해안선에서 500m 안쪽만
//  "해안선 0m ↔ 500m 지점의 원래 수심" 사이를 거리에 비례해 이어 줘요(그 바깥은 원래 값 그대로). 해안선 안쪽(선의 왼쪽)은 육지로.
const SHORE_W = 500, SHORE_W2 = 1400;
// [CHANGE] 해안선에서 멀어질수록 깊어지는 정도를 "원래 수심"에 따라 달리 해요: 30m 이하는 예전처럼 500m 안에서, 60m 가까운 곳은 1400m까지 천천히,
//  70m부터 서서히 원래 자료로, 120m 이상은 원래 자료 그대로. → 5·10m뿐 아니라 20~50m 등심선도 섬 모양을 따라 점진적으로 내려가고, 50~100m는 원래 자료로 이어져요(거친 자료의 계단 모양이 안 보임).
const taperW = (o) => SHORE_W + (SHORE_W2 - SHORE_W) * Math.max(0, Math.min(1, (o - 30) / 30));
// [CHANGE] 섬 급경사 모양(거리 기준, 칸마다 원래 수심에 흔들리지 않게):
//  ① 해안선 0m → 10m: 예전과 같은 자리(d10 = 10×500/원래수심, 80~300m 사이로 제한)
//  ② 10m → 50m: d10 바로 바깥 STEEP_RUN(60m) 안에서 급경사(벽)
//  ③ 50m → 100m: 원래 자료의 기울기 모양을 그대로 늘려서, 벽 바닥에서 50m로 시작해 원래 자료의 100m 선에서 100m로 끝나요(턱·평평한 곳 없이 완만히).
//     100m보다 깊은 곳은 원래 값 그대로. 해안에서 2~3km 사이에서 원래 자료로 이어 붙여요.
//  주변 1km 안에 깊은 바다(70m+)가 없으면(넓은 얕은 대지) 벽을 만들지 않고 이전 방식 그대로.
const STEEP_RUN = 60, NEAR_D = 10, WALL_D = 50, DEEP_D = 100, DEEP_REF_M = 1000, D10_MIN = 80, D10_MAX = 300, FAR0 = 2000, FAR1 = 3000;
function chamfer(D, R, C, ax, ay, V) { // V(선택): 가장 가까운 출발점의 값을 함께 이어 받음 // 격자 거리 변환(앞·뒤 두 번 훑기): D = 0(출발점) / Infinity → 가장 가까운 출발점까지 거리(m, 근사)
  const ad = Math.hypot(ax, ay);
  for (let r = 0; r < R; r++) for (let c = 0; c < C; c++) { const i = r * C + c; let v = D[i];
    const tk = (j, w) => { if (D[j] + w < v) { v = D[j] + w; if (V) V[i] = V[j]; } }; if (c > 0) tk(i - 1, ax); if (r > 0) { tk(i - C, ay); if (c > 0) tk(i - C - 1, ad); if (c < C - 1) tk(i - C + 1, ad); } D[i] = v; }
  for (let r = R - 1; r >= 0; r--) for (let c = C - 1; c >= 0; c--) { const i = r * C + c; let v = D[i];
    const tk = (j, w) => { if (D[j] + w < v) { v = D[j] + w; if (V) V[i] = V[j]; } }; if (c < C - 1) tk(i + 1, ax); if (r < R - 1) { tk(i + C, ay); if (c < C - 1) tk(i + C + 1, ad); if (c > 0) tk(i + C - 1, ad); } D[i] = v; }
  return D;
}
function shoreTaper(g, segs) {
  if (!segs.length) return 0;
  const lat0 = g.la0 + (g.rows - 1) * g.dla / 2, kx = Math.cos(lat0 * Math.PI / 180) * 111320, ky = 111320;
  const S = segs.map(s => [(s[1] - g.lo0) * kx, (s[0] - g.la0) * ky, (s[3] - g.lo0) * kx, (s[2] - g.la0) * ky]);
  const B = 250, bins = new Map(), key = (a, b) => a * 65536 + b;
  S.forEach((s, i) => { const n = Math.max(1, Math.ceil(Math.hypot(s[2] - s[0], s[3] - s[1]) / (B / 2)));
    for (let k = 0; k <= n; k++) { const kk = key(Math.floor((s[0] + (s[2] - s[0]) * k / n) / B), Math.floor((s[1] + (s[3] - s[1]) * k / n) / B)); (bins.get(kk) || bins.set(kk, []).get(kk)).push(i); } });
  const R = g.rows, C = g.cols, N = R * C, D = new Float32Array(N).fill(Infinity), SD = new Int8Array(N), ax = g.dlo * kx, ay = g.dla * ky;
  for (let r = 0; r < R; r++) for (let c = 0; c < C; c++) { // 해안선까지 정확한 거리(1.5km 안)
    const px = c * ax, py = r * ay, bx = Math.floor(px / B), by = Math.floor(py / B);
    let best = Infinity, side = 0, perp = 0;
    for (let ix = bx - 6; ix <= bx + 6; ix++) for (let iy = by - 6; iy <= by + 6; iy++) { const L = bins.get(key(ix, iy)); if (!L) continue;
      for (const i of L) { const s = S[i], dx = s[2] - s[0], dy = s[3] - s[1], L2 = dx * dx + dy * dy || 1, tt = Math.max(0, Math.min(1, ((px - s[0]) * dx + (py - s[1]) * dy) / L2));
        const d = Math.hypot(px - s[0] - dx * tt, py - s[1] - dy * tt), sd = dx * (py - s[1]) - dy * (px - s[0]), pp = Math.abs(sd) / Math.sqrt(L2);
        if (d < best - 0.5) { best = d; side = sd; perp = pp; }
        else if (Math.abs(d - best) <= 0.5 && pp > perp) { if (d < best) best = d; side = sd; perp = pp; } } }
    D[r * C + c] = best; SD[r * C + c] = side > 0 ? 1 : 0;
  }
  chamfer(D, R, C, ax, ay); // 1.5km 밖은 이어서 근사 거리
  // 벽 아래(50m 지점)의 원래 수심 = 가장 가까운 "벽 바닥" 칸의 원래 값을 주변으로 이어 받음 → 방향마다 다르게
  const OF = new Float32Array(N).fill(NaN), DF = new Float32Array(N).fill(Infinity), band = Math.max(ax, ay);
  for (let i = 0; i < N; i++) { const v = g.z[i]; if (SD[i] || v == null || v >= 0) continue; const o = -v, dw = Math.max(D10_MIN, Math.min(D10_MAX, NEAR_D * SHORE_W / o)) + STEEP_RUN;
    if (D[i] >= dw && D[i] <= dw + band) { DF[i] = 0; OF[i] = o; } }
  chamfer(DF, R, C, ax, ay, OF);
  // 주변 1km 안 가장 깊은 값(깊은 바다가 가까운지)
  const rc = Math.max(1, Math.round(DEEP_REF_M / ax)), rr = Math.max(1, Math.round(DEEP_REF_M / ay));
  const M0 = new Float32Array(N), M1 = new Float32Array(N);
  for (let i = 0; i < N; i++) { const v = g.z[i]; M0[i] = v != null && v < 0 ? -v : 0; }
  for (let r = 0; r < R; r++) for (let c = 0; c < C; c++) { let m = 0; for (let k = Math.max(0, c - rc); k <= Math.min(C - 1, c + rc); k++) m = Math.max(m, M0[r * C + k]); M1[r * C + c] = m; }
  const M = new Float32Array(N);
  for (let c = 0; c < C; c++) for (let r = 0; r < R; r++) { let m = 0; for (let k = Math.max(0, r - rr); k <= Math.min(R - 1, r + rr); k++) m = Math.max(m, M1[k * C + c]); M[r * C + c] = m; }
  const cl = (x) => Math.max(0, Math.min(1, x));
  let changed = 0;
  for (let i = 0; i < N; i++) {
    const d = D[i]; if (!(d < FAR1)) continue; const v = g.z[i];
    if (SD[i] && d < SHORE_W2) { if (d < SHORE_W && (v == null || v < 0)) { g.z[i] = 2; changed++; } continue; } // 육지
    if (v == null || v >= 0) { if (d < SHORE_W) { g.z[i] = -Math.max(0.5, 10 * d / SHORE_W); changed++; } continue; } // 물인데 자료가 육지 값
    const o = -v, f0 = Math.min(1, d / taperW(o)), zOld = Math.max(0.5, o * (f0 + (1 - f0) * cl((o - 70) / 50))); // 이전 방식(점진)
    const d10 = Math.max(D10_MIN, Math.min(D10_MAX, NEAR_D * SHORE_W / o)), dw = d10 + STEEP_RUN; let zs;
    if (d <= d10) zs = NEAR_D * d / d10; // ① 0→10m
    else if (d <= dw) zs = NEAR_D + (WALL_D - NEAR_D) * (d - d10) / STEEP_RUN; // ② 10→50m 벽
    else { const of = OF[i]; // ③ 50→100m: 원래 자료 모양 그대로 늘려서 "벽 바닥(원래 of m) = 50m, 원래 100m = 100m"에 맞춤
      zs = o >= DEEP_D ? o : !(of < WALL_D) ? Math.max(WALL_D, o) : Math.max(WALL_D, WALL_D + (DEEP_D - WALL_D) * (o - of) / (DEEP_D - of));
      zs = o + (zs - o) * (1 - cl((d - FAR0) / (FAR1 - FAR0))); }
    const ws = cl((M[i] - 40) / 30), nv = -Math.max(0.5, zOld + (zs - zOld) * ws); // 주변에 깊은 바다가 없으면 벽 없음
    if (nv !== v) { g.z[i] = nv; changed++; }
  }
  return changed;
}
// [ADD] 가짜 육지 지우기: 거친 자료(GMRT)는 섬 위치가 어긋나 있어서, 옮긴 뒤에도 옆 칸에 섬 조각(육지 값)이 남아
//  "없는 섬"처럼 보였어요(예: 멕시코 San Benedicto 동쪽). 육지 값인 칸마다 가장 가까운 OSM 해안선(4km 안)을 찾아
//  그 선의 바다 쪽이면 가짜 육지 → 둘레 바다 수심으로 채워요. 해안선을 못 찾으면(내륙 깊숙한 곳) 그대로 둬요.
function landFix(g, segs) {
  if (!segs || !segs.length) return 0;
  const lat0 = g.la0 + (g.rows - 1) * g.dla / 2, kx = Math.cos(lat0 * Math.PI / 180) * 111320, ky = 111320;
  const S = segs.map(s => [(s[1] - g.lo0) * kx, (s[0] - g.la0) * ky, (s[3] - g.lo0) * kx, (s[2] - g.la0) * ky]);
  const B = 400, R = 4000, NB = Math.ceil(R / B), bins = new Map(), key = (a, b) => a + '_' + b;
  S.forEach((s, i) => { const n = Math.max(1, Math.ceil(Math.hypot(s[2] - s[0], s[3] - s[1]) / (B / 2)));
    for (let k = 0; k <= n; k++) { const kk = key(Math.floor((s[0] + (s[2] - s[0]) * k / n) / B), Math.floor((s[1] + (s[3] - s[1]) * k / n) / B)); const L = bins.get(kk) || bins.set(kk, []).get(kk); if (L[L.length - 1] !== i) L.push(i); } });
  const fake = new Uint8Array(g.rows * g.cols); let nFake = 0, nLandFix = 0;
  for (let r = 0; r < g.rows; r++) for (let c = 0; c < g.cols; c++) {
    const i = r * g.cols + c, v = g.z[i];
    const isWater = !(v == null || v >= 0);
    const px = c * g.dlo * kx, py = r * g.dla * ky, bx = Math.floor(px / B), by = Math.floor(py / B);
    let best = Infinity, side = 0, perp = 0;
    for (let ix = bx - NB; ix <= bx + NB; ix++) for (let iy = by - NB; iy <= by + NB; iy++) { const L = bins.get(key(ix, iy)); if (!L) continue;
      for (const k of L) { const q = S[k], dx = q[2] - q[0], dy = q[3] - q[1], L2 = dx * dx + dy * dy || 1, tt = Math.max(0, Math.min(1, ((px - q[0]) * dx + (py - q[1]) * dy) / L2));
        const d = Math.hypot(px - q[0] - dx * tt, py - q[1] - dy * tt), sd = dx * (py - q[1]) - dy * (px - q[0]), pp = Math.abs(sd) / Math.sqrt(L2);
        // 꼭짓점에서 거리가 같으면 더 수직인 조각으로 판단(뾰족한 곳 오판 방지)
        if (d < best - 0.5) { best = d; side = sd; perp = pp; }
        else if (Math.abs(d - best) <= 0.5 && pp > perp) { if (d < best) best = d; side = sd; perp = pp; } } }
    if (!isWater) { if (best <= R && side < 0 && best > 30) { fake[i] = 1; nFake++; } continue; } // 해안선 오른쪽(바다 쪽)인데 육지 값 → 가짜 육지
    // [ADD] 반대 경우: 해안선 왼쪽(육지 쪽)으로 60m 넘게 들어간 곳인데 바다 값 → 가짜 바다(육지 안 "호수 등고선", 예: 모알보알 Basdio 뒤 숲)
    if (best <= R && side > 0 && best > 60) { g.z[i] = 2; nLandFix++; }
  }
  if (!nFake) return nLandFix;
  // 둘레 바다 값 평균으로 채우기(안쪽으로 번져 가며)
  for (let pass = 0; pass < 80 && nFake; pass++) {
    const upd = [];
    for (let r = 0; r < g.rows; r++) for (let c = 0; c < g.cols; c++) { const i = r * g.cols + c; if (!fake[i]) continue;
      let sum = 0, n = 0; for (const [dr, dc] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]) { const rr = r + dr, cc = c + dc; if (rr < 0 || cc < 0 || rr >= g.rows || cc >= g.cols) continue;
        const j = rr * g.cols + cc, w = g.z[j]; if (!fake[j] && w != null && w < 0) { sum += w; n++; } }
      if (n) upd.push([i, sum / n]); }
    if (!upd.length) break;
    upd.forEach(([i, v]) => { g.z[i] = Math.min(-1, v); fake[i] = 0; nFake--; });
  }
  for (let i = 0; i < fake.length; i++) if (fake[i]) g.z[i] = -20; // 남은 곳(둘레가 모두 가짜) - 드묾
  return 1;
}
// [ADD] 산호초(OSM natural=reef) 반영: 거친 자료는 섬 둘레 얕은 곳이 수백 m 넓게 뭉개져 있어서(발리카삭 등)
//  에메랄드색 리프 밖도 10m 안쪽으로 그려졌어요. OSM 리프 다각형 안쪽 = 리프 위(약 2m), 리프 끝에서 바깥으로는
//  150m 안에 6m → 20m로 빠르게 깊어지게(리프 벽) 바닥값을 두고, 600m까지 20m, 1.5km에서 10m까지 바닥값을 유지해요. 원래 자료가 더 깊으면 그대로.
async function reefSegs(x, y) {
  const ck = `reef:v1:${x}_${y}`;
  try { const [{ result }] = await redisPipeline([['GET', ck]]); if (result) return JSON.parse(result); } catch (_) {}
  const t = tileBox(x, y), P = 0.012, b = { s: t.s - P, n: t.n + P, w: t.w - P, e: t.e + P };
  const q = `[out:json][timeout:25];(way["natural"="reef"](${b.s.toFixed(4)},${b.w.toFixed(4)},${b.n.toFixed(4)},${b.e.toFixed(4)});rel["natural"="reef"](${b.s.toFixed(4)},${b.w.toFixed(4)},${b.n.toFixed(4)},${b.e.toFixed(4)}););out geom;`;
  const j = await overpass(q);
  const segs = [], seen = new Set();
  const addLine = (geom, id) => { if (!geom || geom.length < 2 || (id && seen.has(id))) return; if (id) seen.add(id);
    for (let k = 1; k < geom.length; k++) { const a = geom[k - 1], c = geom[k]; if (!a || !c) continue; segs.push(q5(a.lat), q5(a.lon), q5(c.lat), q5(c.lon)); } };
  (j.elements || []).forEach(e => {
    if (e.type === 'way') addLine(e.geometry, 'w' + e.id);
    else if (e.type === 'relation') (e.members || []).forEach(m => { if (m.type === 'way' && (m.role === 'outer' || m.role === 'inner' || !m.role)) addLine(m.geometry, 'w' + m.ref); });
  });
  try { await redisPipeline([['SET', ck, JSON.stringify(segs), 'EX', String(180 * 86400)]]); } catch (_) {}
  return segs;
}
function reefFix(g, flat) {
  if (!flat || flat.length < 4) return 0;
  const lat0 = g.la0 + (g.rows - 1) * g.dla / 2, kx = Math.cos(lat0 * Math.PI / 180) * 111320, ky = 111320;
  const S = []; for (let k = 0; k + 3 < flat.length; k += 4) S.push([(flat[k + 1] - g.lo0) * kx, (flat[k] - g.la0) * ky, (flat[k + 3] - g.lo0) * kx, (flat[k + 2] - g.la0) * ky]);
  const W0 = 150, W2 = 600, W1 = 1500, B = 200, NB = Math.ceil(W1 / B), bins = new Map(), key = (a, b) => a + '_' + b;
  S.forEach((q, i) => { const n = Math.max(1, Math.ceil(Math.hypot(q[2] - q[0], q[3] - q[1]) / (B / 2)));
    for (let k = 0; k <= n; k++) { const kk = key(Math.floor((q[0] + (q[2] - q[0]) * k / n) / B), Math.floor((q[1] + (q[3] - q[1]) * k / n) / B)); const L = bins.get(kk) || bins.set(kk, []).get(kk); if (L[L.length - 1] !== i) L.push(i); } });
  let changed = 0;
  for (let r = 0; r < g.rows; r++) {
    const py = r * g.dla * ky;
    const xs = []; S.forEach(q => { if ((q[1] > py) !== (q[3] > py)) xs.push(q[0] + (py - q[1]) / (q[3] - q[1]) * (q[2] - q[0])); }); // 이 줄을 가로지르는 리프 선(안쪽 판정용)
    for (let c = 0; c < g.cols; c++) {
      const i = r * g.cols + c, v = g.z[i]; if (v == null || v >= 0) continue; // 육지는 그대로
      const px = c * g.dlo * kx;
      let inside = false; for (const x0 of xs) if (x0 > px) inside = !inside;
      if (inside) { if (v < -2) { g.z[i] = -2; changed++; } continue; }
      const bx = Math.floor(px / B), by = Math.floor(py / B); let best = Infinity;
      for (let ix = bx - NB; ix <= bx + NB; ix++) for (let iy = by - NB; iy <= by + NB; iy++) { const L = bins.get(key(ix, iy)); if (!L) continue;
        for (const k of L) { const q = S[k], dx = q[2] - q[0], dy = q[3] - q[1], L2 = dx * dx + dy * dy || 1, tt = Math.max(0, Math.min(1, ((px - q[0]) * dx + (py - q[1]) * dy) / L2));
          const d = Math.hypot(px - q[0] - dx * tt, py - q[1] - dy * tt); if (d < best) best = d; } }
      if (!(best < W1)) continue;
      // 리프 끝 6m → 150m에서 20m → 600m까지 20m → 1.5km에서 10m(그 바깥은 바닥값 없음)
      //  [FIX] 500m에서 바로 풀었더니 거친 자료가 섬을 뭉개 만든 얕은 테(약 1km)가 섬과 떨어진 "10m 안쪽 구역"으로 남았어요(발리카삭 북동쪽)
      const floor = best <= W0 ? 6 + 14 * best / W0 : best <= W2 ? 20 : 20 - 10 * (best - W2) / (W1 - W2);
      if (-v < floor) { g.z[i] = -floor; changed++; }
    }
  }
  return changed;
}
// [ADD] 포인트별 현지 지형(관리자 입력): 상단 수심(pTop) → 바닥 수심(pMax)까지 해안(리프 끝)에서 수평 pRun m 안에 떨어짐.
//  적용 범위: 포인트에서 pR m(기본 250m)까지는 그대로, 2배 거리까지 서서히 원래 자료로. 바닥 바깥 600m까지는 바닥 수심보다 얕아지지 않게.
//  공개 자료로는 직벽(예: 페스카도르 Skull Cave)이 표현되지 않아서, 다이버가 아는 지형으로 보완하는 용도예요.
let profMemo = null;
async function profSpots() {
  if (profMemo && Date.now() - profMemo.at < 60e3) return profMemo.list;
  let list = [];
  try { const [{ result }] = await redisPipeline([['HGETALL', 'spots:extra']]); const a = result || [];
    for (let i = 1; i < a.length; i += 2) { try { const o = JSON.parse(a[i]); const la = +o.lat, lo = +o.lon; const pf = require('./_store').normProf(o);
      if (!pf || o.pOff || !Number.isFinite(la) || !Number.isFinite(lo) || o.show === false) continue;
      list.push({ no: +o.no, lat: la, lon: lo, top: pf.top, r: pf.r, secs: pf.secs, els: pf.els }); } catch (_) {} } } catch (_) { return profMemo ? profMemo.list : []; }
  profMemo = { at: Date.now(), list }; return list;
}
// 이 영역(위도·경도 상자)에 영향을 주는 포인트 지형 목록의 짧은 표시(앱 js/depth-layer.js와 같은 계산) - 바뀌면 다시 그림
function profIn(list, b) { const E = 0.02; return list.filter(p => p.lat >= b.s - E && p.lat <= b.n + E && p.lon >= b.w - E && p.lon <= b.e + E); }
function profSig(ps) { const str = ps.map(p => `${p.no}:${p.top}/${p.r}/${p.secs.map(x => [x.a0, x.a1, x.deg, x.max].join(',')).join(';')}/${p.els ? [p.els.deg, p.els.max].join(',') : ''}`).sort().join('|'); if (!str) return ''; let h = 5381; for (let i = 0; i < str.length; i++) h = ((h * 33) ^ str.charCodeAt(i)) >>> 0; return h.toString(36); }
// [ADD] 최소 수심 구역(관리자 입력, Redis site:cfg의 depthFix): 원 안 바다는 min m보다 얕지 않게(바깥 25%는 서서히). 육지·해안 칸은 그대로.
let fixMemo = null; // 사이트 설정(site:cfg): 최소 수심 구역 목록 + 보정 끄기 스위치
async function siteDepthCfg() {
  if (fixMemo && Date.now() - fixMemo.at < 60e3) return fixMemo;
  let list = [], off = { prof: false, fix: false, land: false };
  try { const [{ result }] = await redisPipeline([['GET', 'site:cfg']]); const c = result ? JSON.parse(result) : {}; list = (Array.isArray(c.depthFix) ? c.depthFix : []).filter(f => f && Number.isFinite(+f.la) && Number.isFinite(+f.lo) && +f.r > 0 && +f.min > 0).map(f => ({ la: +f.la, lo: +f.lo, r: +f.r, min: +f.min }));
    off = { prof: !!(c.depthOff && c.depthOff.prof), fix: !!(c.depthOff && c.depthOff.fix), land: !!(c.depthOff && c.depthOff.land) }; }
  catch (_) { return fixMemo || { list, off }; }
  fixMemo = { at: Date.now(), list, off }; return fixMemo;
}
async function fixSpots() { const c = await siteDepthCfg(); return c.off.fix ? [] : c.list; }
const offSig = (o) => (o.prof ? 'p' : '') + (o.fix ? 'f' : '') + (o.land ? 'l' : '');
function fixIn(list, b) { const E = 0.05; return list.filter(f => f.la >= b.s - E && f.la <= b.n + E && f.lo >= b.w - E && f.lo <= b.e + E); }
function fixSig(fs) { const str = fs.map(f => `${f.la}/${f.lo}/${f.r}/${f.min}`).sort().join(','); if (!str) return ''; let h = 5381; for (let i = 0; i < str.length; i++) h = ((h * 33) ^ str.charCodeAt(i)) >>> 0; return 'f' + h.toString(36); }
// 포인트 지형 + 최소 수심 구역의 합친 표시와 목록
async function sigFor(b) { const c = await siteDepthCfg(), profs = c.off.prof ? [] : profIn(await profSpots(), b), fixes = c.off.fix ? [] : fixIn(c.list, b); return { profs, fixes, sig: profSig(profs) + fixSig(fixes) + (offSig(c.off) ? 'o' + offSig(c.off) : ''), off: c.off }; }
function applyFixes(g, fixes) {
  if (!fixes || !fixes.length) return 0;
  const kx = Math.cos((g.la0 + (g.rows - 1) * g.dla / 2) * Math.PI / 180) * 111320, ky = 111320; let n = 0;
  for (let r = 0; r < g.rows; r++) for (let c = 0; c < g.cols; c++) {
    const i = r * g.cols + c, v = g.z[i]; if (v == null || v >= 0) continue; // 바다 칸만
    const la = g.la0 + r * g.dla, lo = g.lo0 + c * g.dlo;
    for (const f of fixes) { const d = Math.hypot((lo - f.lo) * kx, (la - f.la) * ky); if (d >= f.r) continue;
      const w = d <= f.r * 0.75 ? 1 : (f.r - d) / (f.r * 0.25), want = -f.min * w; if (want < g.z[i]) { g.z[i] = want; n++; } } }
  return n;
}
function applyProfiles(g, ps, segs) {
  if (!ps.length || !segs || !segs.length) return 0;
  const lat0 = g.la0 + (g.rows - 1) * g.dla / 2, kx = Math.cos(lat0 * Math.PI / 180) * 111320, ky = 111320;
  const S = segs.map(q => [(q[1] - g.lo0) * kx, (q[0] - g.la0) * ky, (q[3] - g.lo0) * kx, (q[2] - g.la0) * ky]);
  const near = (px, py, R) => { let best = Infinity, bb = 0; for (const q of S) { const dx = q[2] - q[0], dy = q[3] - q[1];
    if (Math.min(q[0], q[2]) - R > px || Math.max(q[0], q[2]) + R < px || Math.min(q[1], q[3]) - R > py || Math.max(q[1], q[3]) + R < py) continue;
    const L2 = dx * dx + dy * dy || 1, t = Math.max(0, Math.min(1, ((px - q[0]) * dx + (py - q[1]) * dy) / L2)), d = Math.hypot(px - q[0] - dx * t, py - q[1] - dy * t); if (d < best) { best = d; bb = (Math.atan2(dy, -dx) * 180 / Math.PI + 360) % 360; } } return best < Infinity ? { d: best, bear: bb } : null; }; // bear = 바다 쪽(선의 오른쪽) 법선 방향, 북=0 시계방향
  let n = 0; const F = 15; // 구간 가장자리 15°는 이웃 구간과 부드럽게 섞기
  const run = (par, top) => Math.max(1, (par.max - top) / Math.tan(par.deg * Math.PI / 180)); // 경사각 → 수평 거리
  const angOut = (b, a0, a1) => { const w = ((a1 - a0 + 360) % 360) || 360, d = ((b - a0 + 360) % 360); return d <= w ? 0 : Math.min(d - w, 360 - d); }; // 구간 밖이면 가장 가까운 끝까지의 각도
  for (const p of ps) {
    const sx = (p.lon - g.lo0) * kx, sy = (p.lat - g.la0) * ky, reach = 2 * p.r, maxRun = Math.max(...p.secs.map(x => run(x, p.top)), p.els ? run(p.els, p.top) : 0), maxDepth = Math.max(...p.secs.map(x => x.max), p.els ? p.els.max : 0);
    for (let r = 0; r < g.rows; r++) for (let c = 0; c < g.cols; c++) {
      const px = c * g.dlo * kx, py = r * g.dla * ky, ds = Math.hypot(px - sx, py - sy); if (ds >= reach) continue;
      const i = r * g.cols + c, v = g.z[i]; if (v == null || v >= 0) continue; // 육지는 그대로
      const w = ds <= p.r ? 1 : 0.5 * (1 + Math.cos(Math.PI * (ds - p.r) / p.r));
      const nr = near(px, py, maxRun + 650); if (!nr) continue; const dc = nr.d, orig = -v;
      // 해안선에서 바다를 바라보는 방향(nr.bear)이 어느 구간에 드는지 → 구간별 가중치(가장자리 부드럽게). 모자란 몫은 "그 밖 방향"
      const ws = p.secs.map(x => { const a = angOut(nr.bear, x.a0, x.a1); return a <= 0 ? 1 : a >= F ? 0 : 0.5 * (1 + Math.cos(Math.PI * a / F)); });
      let sum = ws.reduce((m, x) => m + x, 0); const we = Math.max(0, 1 - sum); if (sum > 1) { for (let k = 0; k < ws.length; k++) ws[k] /= sum; sum = 1; }
      const tgt = (par) => { const rn = run(par, p.top); if (!(dc <= rn + 600)) return orig; return dc <= rn ? p.top + (par.max - p.top) * dc / rn : Math.max(orig, par.max * Math.max(0, Math.min(1, 1 - (dc - rn - 150) / 450))); }; // 바닥 뒤 150m 유지 → 600m에서 원래 자료
      let target = 0; p.secs.forEach((x, k) => { if (ws[k] > 0) target += ws[k] * tgt(x); }); target += (we > 0 ? we * (p.els ? tgt(p.els) : orig) : 0);
      g.z[i] = -(w * target + (1 - w) * orig); n++;
    }
  }
  return n;
}
// [CHANGE] 수심 자료를 남쪽으로 먼저 내리는 곳(지역별): 발리카삭만. 반지름 r 안은 전부, 1.5r까지 서서히 0 → 그 다음에 OSM 해안선에 0m·10m를 다시 맞춤
//  (예전엔 모든 거친 자료에 200m를 적용해서 페스카도르·산 베네딕토 같은 다른 곳이 틀어졌어요)
const SHIFT_ZONES = [{ name: 'Balicasag', la: 9.5160, lo: 123.6830, r: 4000, south: 200 }];
function shiftSouth(g) {
  const R = g.rows, C = g.cols, kx = Math.cos((g.la0 + R * g.dla / 2) * Math.PI / 180) * 111320, ky = 111320;
  const amt = (la, lo) => { let m = 0; for (const z of SHIFT_ZONES) { const d = Math.hypot((lo - z.lo) * kx, (la - z.la) * ky); if (d < z.r) m += z.south; else if (d < 1.5 * z.r) m += z.south * 0.5 * (1 + Math.cos(Math.PI * (d - z.r) / (0.5 * z.r))); } return m; };
  if (!SHIFT_ZONES.some(z => { const la = Math.max(g.la0, Math.min(g.la0 + (R - 1) * g.dla, z.la)), lo = Math.max(g.lo0, Math.min(g.lo0 + (C - 1) * g.dlo, z.lo)); return Math.hypot((lo - z.lo) * kx, (la - z.la) * ky) < 1.5 * z.r; })) return 0;
  const z0 = g.z.slice();
  for (let r = 0; r < R; r++) for (let c = 0; c < C; c++) { const m = amt(g.la0 + r * g.dla, g.lo0 + c * g.dlo); if (!m) continue;
    const f = Math.min(R - 1, r + m / ky / g.dla), i = Math.min(R - 2, Math.floor(f)), a = f - i, p = z0[i * C + c], q = z0[(i + 1) * C + c];
    g.z[r * C + c] = p == null || q == null ? (a < 0.5 ? p : q) ?? p ?? q : p * (1 - a) + q * a; }
  return 1;
}
async function warpByShiftField(g, x, y) {
  const A = await areaControls(x, y), ctl = A.ctl; // 실패하면 오류가 위로 전달됨(조용히 넘어가지 않음)
  g._segs = A.segs; g._segsAll = A.segsAll; g._part = !!A.partial; // 해안선 0m 맞추기·가짜 육지 지우기에 사용
  if (!ctl.length) return null;
  const latMid = g.la0 + g.rows * g.dla / 2;
  const cosLat = Math.max(0.25, Math.cos(latMid * Math.PI / 180));
  const kx = cosLat * 111320, ky = 111320;
  // 고위도(55°+)에서 타일 폭이 2.4km보다 좁아지면 3×3 밖 제어점을 참조하지 않도록 반경 제한
  const tileM = (360 / (2 ** DTILE_Z)) * kx;
  const ctlR = Math.min(CTL_R, tileM * 0.85);
  const field = (la, lo) => { let sw = 0, sx = 0, sy = 0;
    for (const c of ctl) { const d = Math.hypot((lo - c.lo) * kx, (la - c.la) * ky); if (d >= ctlR) continue;
      const w = (1 - d / ctlR) ** 2 * Math.min(1, c.n / 15); sw += w; sx += w * c.dx; sy += w * c.dy; }
    const den = sw + 0.15; return [sx / den, sy / den]; };
  const z0 = g.z.slice();
  const at = (la, lo) => { const fi = (la - g.la0) / g.dla, fj = (lo - g.lo0) / g.dlo; if (fi < 0 || fj < 0 || fi > g.rows - 1 || fj > g.cols - 1) return null;
    const i = Math.min(g.rows - 2, Math.floor(fi)), j = Math.min(g.cols - 2, Math.floor(fj)), a = fi - i, b = fj - j, q = [z0[i * g.cols + j], z0[i * g.cols + j + 1], z0[(i + 1) * g.cols + j], z0[(i + 1) * g.cols + j + 1]];
    if (q.some(v => v == null)) return q[Math.round(a) * 2 + Math.round(b)] ?? q.find(v => v != null) ?? null;
    return q[0] * (1 - a) * (1 - b) + q[1] * (1 - a) * b + q[2] * a * (1 - b) + q[3] * a * b; };
  for (let r = 0; r < g.rows; r++) for (let c = 0; c < g.cols; c++) {
    const la = g.la0 + r * g.dla, lo = g.lo0 + c * g.dlo, [dx, dy] = field(la, lo);
    g.z[r * g.cols + c] = at(la - dy / ky, lo - dx / kx);
  }
  const ctr = field(g.la0 + g.rows * g.dla / 2, g.lo0 + g.cols * g.dlo / 2);
  return [Math.round(ctr[0]), Math.round(ctr[1])];
}

// [ADD] 지도 타일(웹 메르카토르 줌 13, 한 장 약 4~5km) 단위 수심 격자 - 지도에 이어 붙여 깔기용
//  타일 경계 밖으로 약 330m 더 받아서(겹침) 앱이 경계에서 잘라 그리면 이음새가 안 보여요. 180일 저장.
const DTILE_Z = 13, DTILE_PAD = 0.003;
function tileBox(x, y, z = DTILE_Z) {
  const n = 2 ** z, lon = (v) => v / n * 360 - 180, lat = (v) => Math.atan(Math.sinh(Math.PI * (1 - 2 * v / n))) * 180 / Math.PI;
  return { s: lat(y + 1), n: lat(y), w: lon(x), e: lon(x + 1) };
}
// [ADD] 원본 수심 격자 저장: 0.1m 정수 → 앞 칸과의 차이 → deflate 압축 → base64. 180일 보관
//  (거친 해외 자료는 매끈해서 수 KB, 정밀 자료도 수십 KB 안팎)
const zlib = require('zlib');
const RAW_KEY = (x, y) => `draw:v1:${x}_${y}`, NUL = -2147483648;
function encGrid(g) {
  const n = g.rows * g.cols, a = new Int32Array(n); let prev = 0;
  for (let i = 0; i < n; i++) { const v = g.z[i] == null ? NUL : Math.round(g.z[i] * 10); a[i] = v === NUL ? NUL : v - prev; if (v !== NUL) prev = v; }
  return zlib.deflateRawSync(Buffer.from(a.buffer), { level: 9 }).toString('base64');
}
function decGrid(m, b64) {
  const buf = zlib.inflateRawSync(Buffer.from(b64, 'base64')), a = new Int32Array(buf.buffer, buf.byteOffset, buf.length / 4), z = new Array(a.length); let prev = 0;
  for (let i = 0; i < a.length; i++) { if (a[i] === NUL) { z[i] = null; continue; } prev += a[i]; z[i] = prev / 10; }
  return { la0: m.la0, lo0: m.lo0, dla: m.dla, dlo: m.dlo, rows: m.rows, cols: m.cols, z };
}
// [ADD] 타일 단위 OSM 해안선 세그먼트 캐시 (KHOA/EMODnet/NOAA 연안 경사 보정·프로필용 — 같은 요청으로 landFor 섬 고리도 함께 캐시해 Overpass 호출 절반 절감)
async function coastSegsTile(x, y) {
  const ck = `cseg:v2:${x}_${y}`;
  const unpack = (a) => { const o = []; for (let k = 0; k + 3 < (a || []).length; k += 4) o.push([a[k], a[k + 1], a[k + 2], a[k + 3]]); return o; };
  try { const [{ result }] = await redisPipeline([['GET', ck]]); if (result) return unpack(JSON.parse(result)); } catch (_) {}
  const t = tileBox(x, y), cosLat = Math.max(0.3, Math.cos(((t.s + t.n) / 2) * Math.PI / 180));
  const pLat = DTILE_PAD + 0.005, pLon = pLat / cosLat;
  const lines = await coastLines({ s: t.s - pLat, n: t.n + pLat, w: t.w - pLon, e: t.e + pLon });
  const flat = [];
  for (const l of lines) for (let i = 1; i < l.length; i++) flat.push(+l[i - 1][0].toFixed(5), +l[i - 1][1].toFixed(5), +l[i][0].toFixed(5), +l[i][1].toFixed(5));
  // 같은 coastLines 결과로 섬·바위 닫힌 고리(land:v2)도 함께 저장 → landFor 중복 Overpass 호출 제거
  const pb = { s: t.s - DTILE_PAD, n: t.n + DTILE_PAD, w: t.w - DTILE_PAD, e: t.e + DTILE_PAD };
  const kx = cosLat * 111320, ky = 111320, rings = [];
  for (const l of lines) {
    if (l.length < 4 || l[0][0] !== l[l.length - 1][0] || l[0][1] !== l[l.length - 1][1]) continue;
    let a2 = 0; for (let i = 1; i < l.length; i++) a2 += (l[i - 1][1] * kx) * (l[i][0] * ky) - (l[i][1] * kx) * (l[i - 1][0] * ky);
    if (!(a2 > 0) || a2 / 2 < LAND_MIN_AREA) continue;
    const c = clipRing(l.slice(0, -1), pb); if (c.length < 3) continue;
    const th = thin(c, 1.5e-5); if (th.length >= 3) rings.push(th);
  }
  try {
    await redisPipeline([
      ['SET', ck, JSON.stringify(flat), 'EX', String(180 * 86400)],
      ['SET', `land:v2:${x}_${y}`, JSON.stringify({ r: rings }), 'EX', String(180 * 86400)]
    ]);
  } catch (_) {}
  return unpack(flat);
}
async function rawSet(x, y, r) {
  try { const g = r.grid, o = { v: 1, src: r.src, res: r.res, hiFrac: r.hiFrac, nullLand: !!r.nullLand, kp: !!r.kp, hiRes: !!r.hiRes, bag: !!r.bag, bgFilled: !!r.bgFilled, bgHiRes: !!r.bgHiRes, ar2: !!r.ar2, ar3: !!r.ar3, la0: g.la0, lo0: g.lo0, dla: g.dla, dlo: g.dlo, rows: g.rows, cols: g.cols, z: encGrid(g), at: Date.now() };
    await redisPipeline([['SET', RAW_KEY(x, y), JSON.stringify(o), 'EX', String(180 * 86400)]]); } catch (_) {}
}
async function rawGet(x, y) {
  try { const [{ result }] = await redisPipeline([['GET', RAW_KEY(x, y)]]); if (!result) return null; const o = JSON.parse(result); if (o.src === 'khoa' && !o.kp) return null; // 쪽이 빠졌을 수 있는 옛 국립해양조사원 원본은 다시 받기
    return { src: o.src, res: o.res, hiFrac: o.hiFrac, nullLand: o.nullLand, kp: o.kp, hiRes: !!o.hiRes, bag: !!o.bag, bgFilled: !!o.bgFilled, bgHiRes: !!o.bgHiRes, ar2: !!o.ar2, ar3: !!o.ar3, grid: decGrid(o, o.z), fromRaw: true }; } catch (_) { return null; }
}
async function depthTile(x, y, opt = {}) {
  x = parseInt(x, 10); y = parseInt(y, 10); const n = 2 ** DTILE_Z;
  if (!(x >= 0 && x < n && y >= 0 && y < n)) return null;
  const ck = 'dtile:v1:' + x + '_' + y;
  if (!opt.fresh) { try { const [{ result }] = await redisPipeline([['GET', ck]]); if (result) return JSON.parse(result); } catch (_) {} }
  const t = tileBox(x, y), lat = (t.s + t.n) / 2, lon = (t.w + t.e) / 2;
  const cosLat = Math.max(0.3, Math.cos(lat * Math.PI / 180));
  const padBox = (pLat) => { const pLon = pLat / cosLat; return { s: t.s - pLat, n: t.n + pLat, w: t.w - pLon, e: t.e + pLon }; };
  const b = { s: t.s - DTILE_PAD, n: t.n + DTILE_PAD, w: t.w - DTILE_PAD, e: t.e + DTILE_PAD };
  const bEmod = padBox(0.005); // 유럽 EMODnet: ~550m 위도보정 여유 → 동서 경계 연안 보간(140m) 단차 0m
  const bKhoa = padBox(0.004); // 한국 KHOA 신규 수신: ~440m 위도보정 여유
  const bigB = padBox(0.018);  // GMRT: ~2.0km 위도보정 여유 → 고위도에서도 평행 이동 시 경계 잘림 방지
  const order = inKorea(lat, lon) ? [fromKhoa, fromGmrt] : inEmodnet(lat, lon) ? [fromEmodnet, fromGmrt] : [fromNoaa, fromGmrt];
  let out = null, tmpSrc = false; const errors = [];
  // [ADD] 원본 격자 저장본(raw)이 있으면 외부 서버에 다시 묻지 않고 그걸로 그려요(그리는 방식만 바꿀 때 몇 분이면 전체 다시 그리기)
  // [ADD] 시안 보기(opt.mode): 1 = 섬 육지·방향 경사·최소 수심 구역 넣기 전 / 2 = 거친 수심 원래 위치 방식 넣기 전 / 3 = 현지 지형 입력 생기기 전. 0(기본)은 지금 방식.
  const MODE = opt.mode | 0, rawC = MODE ? MODE === 1 : RAW_COARSE;
  const SF = await sigFor(t), uni = (p) => ({ ...p, secs: [], els: p.els || (p.secs[0] ? { deg: p.secs[0].deg, max: p.secs[0].max } : null) }); // 옛 방식 = 한 가지 경사만
  const profs = MODE === 3 ? [] : MODE ? SF.profs.map(uni).filter(p => p.els) : SF.profs; let pf = (MODE ? 'm' + MODE : '') + (MODE === 3 ? '' : SF.sig); // [ADD] 포인트 현지 지형 + 최소 수심 구역
  const finish = async (r) => {
    let g = r.grid; if (!g.z.some(v => v != null && v < 0)) return { ok: true, x, y, tile: t, src: r.src, empty: true, landOnly: !!r.landOnly || undefined, ar2: !!r.ar2 || undefined, ar3: !!r.ar3 || undefined, pf }; // 바다 없음
    const coarse = r.src === 'gmrt' && !(r.hiFrac >= 0.5);
    let coastFixed, shift = null, fixErr, part = false, usedSegs = null;
    if (coarse && rawC) { coastFixed = true; } // 원래 위치 그대로(위 RAW_COARSE 설명)
    else if (coarse) { // 거친 자료(GMRT ~450m): 해안선 기준 위치 보정 + 육지 DEM 경사 기반 연안 보간 + ACA 5m 리프
      try {
        const sh = await warpByShiftField(g, x, y); shiftSouth(g); coastFixed = true;
        if (g._part) part = true;
        shift = sh ? { dx: Math.round(sh[0]), dy: Math.round(sh[1]), moved: !!(sh[0] || sh[1]) } : null;
        const segsAll = g._segsAll || []; usedSegs = segsAll;
        landFix(g, segsAll); delete g._segs; delete g._segsAll; delete g._part;
        // bigB → 위도 보정 여유 ±1.45km로 자른 뒤 ~42m 작업 격자로 세분화 (1km M[i] 창·ACA 드롭오프가 동서·남북 경계 모두에서 일치)
        g = cropGrid(g, padBox(0.013));
        g = C.upsampleGrid(g, 42, 220);
        const [dem, tags, aca] = await Promise.all([
          C.fetchTerrariumDem(x, y, tileBox, getBuf).catch(() => null),
          C.fetchCoastTags(x, y, tileBox, redisPipeline, overpass).catch(() => ({ s: [], g: [], _err: true })),
          C.fetchAcaGeomorphic(x, y, tileBox, redisPipeline, getText).catch(() => { const a = []; a._err = true; return a; })
        ]);
        // 필수 보조자료(DEM 또는 열대 ACA) 실패 시에만 단기 캐시(tmp) — 선택적 OSM beach/cliff 태그는 DEM 경사가 대체하므로 제외
        if (segsAll.length && (!dem || dem.partial || (aca && aca._err))) part = true;
        const steep = C.computeSegmentSteepness(segsAll, dem, tags, lat);
        C.applyCoastalSlope(g, segsAll, steep, { coarse: true, dem });
        if (aca && aca.length) C.applyAcaShallow(g, aca, { dem, coast: g._coast });
        else if (!(aca && aca._err)) try { reefFix(g, await reefSegs(x, y)); } catch (_) {}
        C.removeVirtualPonds(g, dem, g._coast);
        delete g._coast;
        g = cropGrid(g, b);
      } catch (e) { coastFixed = false; fixErr = String(e && e.message || e).slice(0, 100); }
    } else if ((r.src === 'khoa' || r.src === 'emodnet' || (r.bag && !(r.bgFilled && r.bgHiRes))) && !MODE) {
      // [ADD] 중해상도(KHOA 150m / EMODnet 115m) + 고해상도 DEM 배경이 없는 NOAA 멀티빔: 0~180/240m 연안 보간
      //       (DEM_all LiDAR 고해상도 배경이 이미 합성된 NOAA 타일은 실측 연안·육지가 완벽하므로 Overpass 합성 보간을 건너뛰어 타일 경계 단차 0m 유지)
      try {
        if (!r.bag) g = C.upsampleGrid(g, 35, 160);
        let auxErr = false;
        const capMs = r.bag ? 6000 : 14000;
        const fast = (p, fb, markErr) => Promise.race([
          p.catch(() => { if (markErr) auxErr = true; return fb; }),
          new Promise(res => setTimeout(() => { if (markErr) auxErr = true; res(fb); }, capMs))
        ]);
        const [segs, dem, tags, aca] = await Promise.all([
          fast(coastSegsTile(x, y), [], !r.bag),
          fast(C.fetchTerrariumDem(x, y, tileBox, getBuf), null, false),
          fast(C.fetchCoastTags(x, y, tileBox, redisPipeline, overpass), { s: [], g: [], _err: true }, false),
          r.bag ? Promise.resolve([]) : fast(C.fetchAcaGeomorphic(x, y, tileBox, redisPipeline, getText), [], false)
        ]);
        if (!r.bag && (auxErr || (segs && segs.length && (!dem || dem.partial || (aca && aca._err))))) part = true;
        if (segs && segs.length) {
          usedSegs = segs;
          const steep = C.computeSegmentSteepness(segs, dem, tags, lat);
          C.applyCoastalSlope(g, segs, steep, { coarse: false, refineZone: r.bag ? 240 : r.src === 'khoa' ? 180 : 140, withEnc: !!(aca && aca.length && !r.bag) });
        }
        if (aca && aca.length && !r.bag) C.applyAcaShallow(g, aca, { dem, coast: g._coast });
        delete g._coast;
        if (r.src === 'emodnet' || r.src === 'khoa') g = cropGrid(g, b);
      } catch (_) { part = true; }
    }
    if (profs.length) { try { const segs = usedSegs || await coastSegsTile(x, y); applyProfiles(g, profs, segs); } catch (_) { pf = ''; } } // 해안선 실패 → 표시 비워서 다음에 다시
    if (SF.fixes.length && !MODE) applyFixes(g, SF.fixes); // [ADD] 최소 수심 구역(관리자)
    return { ok: true, x, y, tile: t, pf, src: r.src, srcShort: SRC[r.src].short, res: r.res, nullLand: !!r.nullLand, kp: !!r.kp, hiRes: !!r.hiRes, bag: !!r.bag, ar2: !!r.ar2, ar3: !!r.ar3, coarse, raw: coarse && rawC, coastFixed, fixErr, part: part || undefined, shift: shift && shift.moved ? [shift.dx, shift.dy] : null, fromRaw: !!r.fromRaw,
      grid: { la0: g.la0, lo0: g.lo0, dla: g.dla, dlo: g.dlo, rows: g.rows, cols: g.cols, z: g.z.map(v => v == null ? null : Math.round(v * 10) / 10) } };
  };
  let raw = opt.noRaw ? null : await rawGet(x, y);
  // [ADD] 구 EMODnet(스냅 미적용 ar3)·구 NOAA(종횡비 미고정 ar2)·구 미국 GMRT 폴백·구 NOAA 90m 원본은 신형 고해상도로 자동 업그레이드
  if (raw && ((raw.src === 'gmrt' && (inEmodnet(lat, lon) || inUsArea(lat, lon))) || (raw.src === 'emodnet' && !raw.ar3) || (raw.src === 'noaa' && !raw.ar2) || (raw.src === 'noaa' && !raw.hiRes && raw.grid.dla > 0.00055))) raw = null;
  if (raw) out = await finish(raw);
  else for (const fn of order) {
    try {
      const boxReq = fn === fromGmrt ? bigB : fn === fromEmodnet ? bEmod : fn === fromKhoa ? bKhoa : b;
      const r = await fn(boxReq); if (!r) continue;
      await rawSet(x, y, r); // 보정(위치 옮기기) 전에 원본 그대로 저장
      out = await finish(r);
      break;
    } catch (e) {
      errors.push(fn.name + ': ' + String(e && e.message || e).replace(/serviceKey=[^&\s]+/g, 'serviceKey=***').slice(0, 120));
      // 국립해양조사원이 실패(하루 한도 초과·일시 오류)하면 거친 GMRT로 저장해 버리지 않고 다음에 다시 시도
      if (fn === fromKhoa && !opt.fallback) return { ok: false, x, y, retry: true, errors };
      if (fn === fromKhoa) tmpSrc = true; // [ADD] 임시로 GMRT(저장 안 함, 짧게만 캐시)
    }
  }
  if (!out) return { ok: false, x, y, errors };
  if (tmpSrc) { out.tmp = true; out.errors = errors; return out; }
  if (!opt.noStore) { try { await redisPipeline([['SET', ck, JSON.stringify(out), 'EX', String(180 * 86400)]]); } catch (_) {} }
  return out;
}

// [ADD] 수심 타일을 서버에서 미리 "그림(벡터)"으로 만들어 두기 - 앱은 받은 다각형·선을 그대로 그리기만 해요(계산·로딩 거의 없음)
//  fills: 수심 0·10·20·30·40·50·60·80·100m 이상 구역 다각형(아래에서부터 겹쳐 칠하면 깊을수록 진해짐, 일러스트처럼 단색 띠)
//  lines: 10m 간격 등심선, lbl: 30·40·60m 선 위 숫자 후보. 좌표는 [위도, 경도] 소수 5자리. 180일 저장 + CDN 30일
const FILL_T = [1, 5, 10, 20, 30, 40, 50, 60, 80, 100, 120, 150]; // [ADD] 5m: 얕은 만(예: 샌프란시스코만 동쪽 1~4m)을 10m 안에서도 구분
function clipRing(ring, t) { // Sutherland–Hodgman: 타일 네모 안쪽만
  const edges = [[p => p[0] >= t.s, (a, b) => ix(a, b, 0, t.s)], [p => p[0] <= t.n, (a, b) => ix(a, b, 0, t.n)], [p => p[1] >= t.w, (a, b) => ix(a, b, 1, t.w)], [p => p[1] <= t.e, (a, b) => ix(a, b, 1, t.e)]];
  function ix(a, b, k, v) { const r = (v - a[k]) / (b[k] - a[k]); return k === 0 ? [v, a[1] + (b[1] - a[1]) * r] : [a[0] + (b[0] - a[0]) * r, v]; }
  let out = ring;
  for (const [inside, cut] of edges) {
    const inp = out; out = []; if (!inp.length) break;
    for (let i = 0; i < inp.length; i++) { const cur = inp[i], prev = inp[(i + inp.length - 1) % inp.length];
      if (inside(cur)) { if (!inside(prev)) out.push(cut(prev, cur)); out.push(cur); } else if (inside(prev)) out.push(cut(prev, cur)); }
  }
  return out;
}
const q5 = (v) => Math.round(v * 1e5) / 1e5;
function thin(pts, tol) { // 가까운 점 빼기(약 2m)
  const out = []; for (const p of pts) { const r = [q5(p[0]), q5(p[1])], l = out[out.length - 1]; if (!l || Math.abs(l[0] - r[0]) > tol || Math.abs(l[1] - r[1]) > tol) out.push(r); }
  return out;
}
// [ADD] 섬·바위 육지 다각형(OSM 해안선의 닫힌 고리 = 섬, 선의 왼쪽이 육지). 반지름 약 15m(면적 700㎡) 이상만.
//  수심 자료가 거칠어 섬이 물속에 잠긴 것처럼 나오던 곳(페스카도르, 울릉도 대풍감 등)에서, 수심 위에 육지를 확실히 덮어 그리려고 타일별로 저장(180일).
//  본토처럼 타일 밖으로 이어지는 열린 선은 건드리지 않아요(그쪽은 수심 자료의 육지 값을 그대로 씀). 실패하면 던져서 짧게만 저장.
const LAND_MIN_AREA = 700;
async function landFor(x, y, t) {
  const ck = `land:v2:${x}_${y}`, pb = { s: t.s - DTILE_PAD, n: t.n + DTILE_PAD, w: t.w - DTILE_PAD, e: t.e + DTILE_PAD }; // 격자 범위(타일+여유)까지 저장
  try { const [{ result }] = await redisPipeline([['GET', ck]]); if (result) return JSON.parse(result); } catch (_) {}
  const P = DTILE_PAD + 0.002, lines = await coastLines({ s: t.s - P, n: t.n + P, w: t.w - P, e: t.e + P });
  const kx = Math.cos((t.s + t.n) / 2 * Math.PI / 180) * 111320, ky = 111320, rings = [];
  for (const l of lines) {
    if (l.length < 4 || l[0][0] !== l[l.length - 1][0] || l[0][1] !== l[l.length - 1][1]) continue; // 닫힌 고리만
    let a2 = 0; for (let i = 1; i < l.length; i++) a2 += (l[i - 1][1] * kx) * (l[i][0] * ky) - (l[i][1] * kx) * (l[i - 1][0] * ky);
    if (!(a2 > 0)) continue; // 시계방향 = 안쪽이 바다(호수·만) → 육지 아님
    if (a2 / 2 < LAND_MIN_AREA) continue;
    const c = clipRing(l.slice(0, -1), pb); if (c.length < 3) continue;
    const th = thin(c, 1.5e-5); if (th.length >= 3) rings.push(th);
  }
  const out = { r: rings };
  try { await redisPipeline([['SET', ck, JSON.stringify(out), 'EX', String(180 * 86400)]]); } catch (_) {}
  return out;
}
// [ADD] 고배율 Z=15(~1.1km, 격자 ~7m) 초정밀 수심 타일: NOAA 1~5m 멀티빔/초고해상도 해역 전용
async function depthVecMicro15(x, y, opt = {}) {
  x = parseInt(x, 10); y = parseInt(y, 10);
  const n = 2 ** 15;
  if (!(x >= 0 && x < n && y >= 0 && y < n)) return null;
  const ck = `dvec:z15:v3:${x}_${y}`;
  if (!opt.refresh) {
    try { const [{ result }] = await redisPipeline([['GET', ck]]); if (result) return JSON.parse(result); } catch (_) {}
  }
  const t = tileBox(x, y, 15), lat = (t.s + t.n) / 2, lon = (t.w + t.e) / 2;
  if (!inUsArea(lat, lon)) return { ok: true, z: 15, x, y, tile: t, empty: true, fallbackZ13: true };
  const pad = 0.0009, b = { s: t.s - pad, n: t.n + pad, w: t.w - pad, e: t.e + pad };
  const px = x >> 2, py = y >> 2;
  let r = null;
  try { r = await C.fromNoaaHiRes(b, getText, getBuf, { micro: true }); } catch (_) {}
  if (r && r.landOnly) {
    const landOut = { ok: true, z: 15, x, y, tile: t, empty: true, landOnly: true, at: Date.now() };
    try { await redisPipeline([['SET', ck, JSON.stringify(landOut), 'EX', String(90 * 86400)]]); } catch (_) {}
    return landOut;
  }
  if (!r || r.coarse || !r.grid || !r.grid.z.some(v => v != null && v < 0)) {
    const emptyOut = { ok: true, z: 15, x, y, tile: t, empty: true, fallbackZ13: true, at: Date.now() };
    try { await redisPipeline([['SET', ck, JSON.stringify(emptyOut), 'EX', String(30 * 86400)]]); } catch (_) {}
    return emptyOut;
  }
  const g = r.grid;
  // 고해상도 DEM_all LiDAR 배경이 없는 멀티빔 타일만 0~10m 연안 사각지대 보간(DEM_all 고해상도 합성 완료 타일은 단차 0m 유지)
  const fast5 = (p, fb) => Promise.race([p.catch(() => fb), new Promise(res => setTimeout(() => res(fb), 5000))]);
  if (r.bag && !(r.bgFilled && r.bgHiRes)) {
    try {
      const [segs, dem, tags] = await Promise.all([
        fast5(coastSegsTile(px, py), []),
        fast5(C.fetchTerrariumDem(px, py, tileBox, getBuf), null),
        fast5(C.fetchCoastTags(px, py, tileBox, redisPipeline, overpass), [])
      ]);
      if (segs && segs.length) {
        const steep = C.computeSegmentSteepness(segs, dem, tags, lat);
        C.applyCoastalSlope(g, segs, steep, { coarse: false, refineZone: 200 });
      }
    } catch (_) {}
  }
  const R = g.rows, Col = g.cols, laN = g.la0 + (R - 1) * g.dla, dla = g.dla, dlo = g.dlo;
  const V = new Float64Array(R * Col);
  for (let rr = 0; rr < R; rr++) for (let cc = 0; cc < Col; cc++) {
    const v = g.z[(R - 1 - rr) * Col + cc];
    V[rr * Col + cc] = -(v == null ? 1 : v);
  }
  let landRings = null;
  try { const lr = await fast5(landFor(px, py, tileBox(px, py)), null); landRings = lr && lr.r; } catch (_) {}
  if (landRings && landRings.length) {
    const inRing = (ring, la, lo) => { let c = false; for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) { const a = ring[i], b = ring[j]; if ((a[1] > lo) !== (b[1] > lo) && la < (b[0] - a[0]) * (lo - a[1]) / (b[1] - a[1]) + a[0]) c = !c; } return c; };
    landRings.forEach(ring => {
      let s0 = 90, n0 = -90, w0 = 180, e0 = -180;
      ring.forEach(p => { s0 = Math.min(s0, p[0]); n0 = Math.max(n0, p[0]); w0 = Math.min(w0, p[1]); e0 = Math.max(e0, p[1]); });
      if (n0 < t.s - pad || s0 > t.n + pad || e0 < t.w - pad || w0 > t.e + pad) return;
      const r0 = Math.max(0, Math.floor((laN - n0) / dla) - 1), r1 = Math.min(R - 1, Math.ceil((laN - s0) / dla) + 1);
      const c0 = Math.max(0, Math.floor((w0 - g.lo0) / dlo) - 1), c1 = Math.min(Col - 1, Math.ceil((e0 - g.lo0) / dlo) + 1);
      for (let rr = r0; rr <= r1; rr++) for (let cc = c0; cc <= c1; cc++) if (inRing(ring, laN - rr * dla, g.lo0 + cc * dlo)) V[rr * Col + cc] = -3;
    });
  }
  const toLL = (p) => [laN - (p[1] - 0.5) * dla, g.lo0 + (p[0] - 0.5) * dlo];
  const { contours } = require('./_contours');
  const maxD = Math.max(...V);
  const fills = contours().size([Col, R]).thresholds(FILL_T.filter(v => v <= maxD))(Array.from(V)).map(mp => ({
    d: mp.value,
    p: mp.coordinates.map(poly => poly.map(ring => thin(clipRing(ring.map(toLL), t), 5e-6)).filter(rg => rg.length >= 3)).filter(poly => poly.length && poly[0].length >= 3)
  })).filter(f => f.p.length);
  const lines = {}, lbl = [];
  const P = (rr, cc) => [laN - rr * dla, g.lo0 + cc * dlo];
  // [FIX] 타일 경계를 걸치는 선분도 양쪽 타일 모두 유지(캔버스가 0..4096에서 깔끔히 클리핑 → 경계 미세 끊김 0px)
  const keep = (s) => !(Math.max(s[0][0], s[1][0]) < t.s || Math.min(s[0][0], s[1][0]) > t.n || Math.max(s[0][1], s[1][1]) < t.w || Math.min(s[0][1], s[1][1]) > t.e);
  for (const L of [2, 5, 10, 15, 20, 30, 40, 50, 60, 70, 80, 90, 100, 120, 150].filter(v => v <= maxD)) {
    const lv = L + 0.013, segs = [];
    for (let rr = 0; rr < R - 1; rr++) for (let cc = 0; cc < Col - 1; cc++) {
      const v = [V[rr * Col + cc], V[rr * Col + cc + 1], V[(rr + 1) * Col + cc + 1], V[(rr + 1) * Col + cc]];
      const cn = [[rr, cc], [rr, cc + 1], [rr + 1, cc + 1], [rr + 1, cc]], pts = [];
      for (let e = 0; e < 4; e++) { const a = v[e], b2 = v[(e + 1) % 4]; if ((a - lv) * (b2 - lv) < 0) { const k = (lv - a) / (b2 - a), p = cn[e], q = cn[(e + 1) % 4]; pts.push(P(p[0] + (q[0] - p[0]) * k, p[1] + (q[1] - p[1]) * k)); } }
      if (pts.length === 2) { if (keep(pts)) segs.push(pts); } else if (pts.length === 4) [[pts[0], pts[1]], [pts[2], pts[3]]].forEach(s => { if (keep(s)) segs.push(s); });
    }
    if (!segs.length) continue;
    const ln = joinSegs(segs).map(l => thin(l, 5e-6)).filter(l => l.length >= 2);
    lines[L] = ln;
    if (L === 10 || L === 20 || L === 30 || L === 40 || L === 60) {
      let cnt = 0; ln.forEach(l => l.forEach((p, i) => { if (i % 10 === 5 && cnt < 24) { lbl.push([p[0], p[1], L]); cnt++; } }));
    }
  }
  const QX = (lo) => Math.round((lo - t.w) / (t.e - t.w) * 4096), QY = (la) => Math.round((t.n - la) / (t.n - t.s) * 4096);
  const enc = (pts) => { const o = []; let px0 = 0, py0 = 0; pts.forEach((p, i) => { const x1 = QX(p[1]), y1 = QY(p[0]); if (i && x1 === px0 && y1 === py0) return; o.push(x1 - px0, y1 - py0); px0 = x1; py0 = y1; }); return o; };
  const out = {
    ok: true, v: 2, z: 15, x, y, tile: t, src: r.src, srcShort: SRC[r.src].short, res: r.res, hiRes: true, bag: !!r.bag || undefined, cs2: true, cs4: true, bag2: true, ar2: true, ar3: true,
    F: fills.map(f => [f.d, f.p.map(poly => poly.map(enc))]),
    Ln: Object.fromEntries(Object.entries(lines).map(([k, ls]) => [k, ls.map(enc).filter(a => a.length >= 4)])),
    lb: lbl.map(p => [QX(p[1]), QY(p[0]), p[2]]),
    at: Date.now()
  };
  if (landRings && landRings.length) {
    const ld = landRings.map(rg => thin(clipRing(rg, t), 5e-6)).filter(rg => rg.length >= 3).map(enc).filter(a => a.length >= 6);
    if (ld.length) out.Ld = ld;
  }
  try { await redisPipeline([['SET', ck, JSON.stringify(out), 'EX', String(180 * 86400)]]); } catch (_) {}
  return out;
}

function depthVec(x, y, opt = {}) { return BUDGET.run({ until: Date.now() + (opt.budgetMs || 40000) }, () => (opt.z === 15 ? depthVecMicro15(x, y, opt) : depthVec0(x, y, opt))); }
async function depthVec0(x, y, opt = {}) {
  x = parseInt(x, 10); y = parseInt(y, 10);
  const MODE = opt.mode | 0, rawC = MODE ? MODE === 1 : RAW_COARSE;
  const ck = 'dvec:v2:' + x + '_' + y + (MODE ? ':m' + MODE : '');
  // [ADD] fill=1: 그림은 있는데 원본 격자 저장본이 없으면 한 번 다시 받아 원본을 저장(이후엔 외부 서버 없이 다시 그리기)
  const needRaw = opt.fill ? !(await redisPipeline([['EXISTS', RAW_KEY(x, y)]]).then(r => r[0].result).catch(() => 1)) : false;
  let old = null, forceAr2 = false; // 다시 계산이 실패하면(국립해양조사원 하루 한도 등) 예전 그림이라도 보여주기
  const tb = tileBox(x, y), tLat = (tb.s + tb.n) / 2, tLon = (tb.w + tb.e) / 2;
  const curPf = (MODE ? 'm' + MODE : '') + (MODE === 3 ? '' : (await sigFor(tb)).sig) ;
  if (!needRaw) try { const [{ result }] = await redisPipeline([['GET', ck]]); if (result) { const o = JSON.parse(result); const needAr2 = !o.empty && ((o.src === 'emodnet' && !o.ar3) || (o.src === 'noaa' && !o.ar2) || (o.src === 'gmrt' && inUsArea(tLat, tLon) && !o.bag2) || !o.cs4 || ((o.coarse || o.src === 'khoa' || o.src === 'emodnet') && !o.cs7)); const stale = needAr2 || (o.pf || '') !== curPf || (!o.empty && !o.cs2) || (o.src === 'gmrt' && (o.coarse === undefined || (o.coarse && !o.sf12) || rawStale(o, rawC))) || (o.src === 'khoa' && !o.kp) || (!o.d150 && o.Ln && o.Ln['100']) || (!o.empty && !o.ld && !(o.landErr && Date.now() - (o.at || 0) < 600e3)); let stale2 = stale;
    // [ADD] 2·5m 얕은 등심선 추가 전 저장본: 10m보다 얕은 곳이 있고 원본 격자가 저장돼 있을 때만 다시 그림(외부 서버 다시 안 부르게)
    if (!stale2 && !o.sh5 && o.F && o.F.some(f => f[0] === 1)) { try { const [{ result: ex }] = await redisPipeline([['EXISTS', RAW_KEY(x, y)]]); if (ex) stale2 = true; } catch (_) {} }
    if (!stale2 && (o.coarse && !o.coastFixed || o.tmp) && !o.empty) stale2 = true; // [ADD] 덜 보정된 저장본 → 낡은 것으로 취급(하루 한 번 다시 시도)
    if (!stale2) return o;
    old = o; if (needAr2) forceAr2 = true; /* ar3/cs4/cs7/bag2(전 세계 경계 정합·가상 연못·만 지형 수정) 미적용 구 캐시는 즉시 재계산, 실패 시에만 old 폴백 */ } } catch (_) {}
  // [ADD] 설계: ① 저장본이 있으면 그것부터 보여주고(낡았으면 stale 표시 → 화면이 뒤에서 새로고침 요청) ② 새로 받기는 하루 한 번만 시도
  const tk = x + '_' + y + (MODE ? ':m' + MODE : '');
  if (!needRaw && !forceAr2) {
    const tried = await triedToday('dvec', tk);
    if (old && (tried || !opt.refresh)) return Object.assign({}, old, { stale: true, tried: tried || undefined }); // 낡은 저장본 먼저(오늘 이미 시도했으면 그대로 둠)
    if (!old && tried) return { ok: false, x, y, wait: true, reason: 'tried_today' }; // 저장본 없음 + 오늘 이미 시도함 → 오늘은 더 안 받음
    await markTried('dvec', tk); // 먼저 적어 둬야 시간 초과로 끊겨도 남아요
  }
  let d = await depthTile(x, y, { noStore: true, fresh: true, mode: MODE }); // 격자는 따로 저장 안 함(벡터만 저장해서 저장 공간 절약)
  // [ADD] 국립해양조사원이 실패했고 예전 그림도 없으면(화면이 비어 보이는 상황) 거친 GMRT로 임시 그림을 만들어요(저장 안 함, 10분만 캐시 → 다음에 다시 KHOA)
  if (d && !d.ok && d.retry && !old) { try { const f = await depthTile(x, y, { noStore: true, fresh: true, mode: MODE, fallback: true }); if (f && f.ok) d = f; } catch (_) {} }
  if (!d || !d.ok) return old ? Object.assign({}, old, { tmp: true }) : d; // tmp → 짧게만 캐시하고 다음에 다시 시도
  const t = d.tile;
  let out = { ok: true, x, y, tile: t, src: d.src, empty: true, landOnly: !!d.landOnly || undefined, ar2: !!d.ar2 || undefined, ar3: !!d.ar3 || undefined, cs4: true, cs5: true, cs6: true, cs7: true, pf: d.pf || '' };
  if (d.grid) {
    const g = d.grid, U = Math.max(g.rows, g.cols) >= 90 ? 1 : 2, R = (g.rows - 1) * U + 1, C = (g.cols - 1) * U + 1;
    const gz = (i, j) => { const v = g.z[i * g.cols + j]; return v == null ? (d.nullLand ? 3 : 1) : v; };
    const laN = g.la0 + (g.rows - 1) * g.dla, dla = g.dla / U, dlo = g.dlo / U;
    // 수심(양수) 격자, 위쪽 줄 = 북쪽(d3-contour 방향)
    const V = new Float64Array(R * C);
    for (let r = 0; r < R; r++) for (let c = 0; c < C; c++) {
      const fi = (R - 1 - r) / U, fj = c / U, i = Math.min(g.rows - 2, Math.floor(fi)), j = Math.min(g.cols - 2, Math.floor(fj)), a = fi - i, b = fj - j;
      V[r * C + c] = -(gz(i, j) * (1 - a) * (1 - b) + gz(i, j + 1) * (1 - a) * b + gz(i + 1, j) * a * (1 - b) + gz(i + 1, j + 1) * a * b);
    }
    // [ADD] 섬·바위(OSM 해안선 고리) 안쪽 칸은 육지로 표시 → 수심 띠·등심선이 섬 위로 안 올라가요(위성 사진 섬은 그대로 보임, 해안선만 흰 선).
    //  칸보다 작은 바위는 가운데 칸 하나라도 육지로. 해안선 서버가 실패하면 표시 없이 짧게만 저장해 곧 다시 시도.
    let landRings = null, landErr = false;
    try {
      if (!MODE && !(await siteDepthCfg()).off.land) {
        if (d.src === 'noaa' && d.hiRes) {
          const lr = await Promise.race([landFor(x, y, t).catch(() => null), new Promise(res => setTimeout(() => res(null), 4000))]);
          landRings = lr && lr.r;
        } else {
          landRings = (await landFor(x, y, t)).r;
        }
      }
    } catch (_) { landErr = true; }
    if (landRings && landRings.length) {
      const inRing = (ring, la, lo) => { let c = false; for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) { const a = ring[i], b = ring[j]; if ((a[1] > lo) !== (b[1] > lo) && la < (b[0] - a[0]) * (lo - a[1]) / (b[1] - a[1]) + a[0]) c = !c; } return c; };
      landRings.forEach(ring => { let s0 = 90, n0 = -90, w0 = 180, e0 = -180, cl = 0, co = 0; ring.forEach(p => { s0 = Math.min(s0, p[0]); n0 = Math.max(n0, p[0]); w0 = Math.min(w0, p[1]); e0 = Math.max(e0, p[1]); cl += p[0]; co += p[1]; });
        const r0 = Math.max(0, Math.floor((laN - n0) / dla) - 1), r1 = Math.min(R - 1, Math.ceil((laN - s0) / dla) + 1), c0 = Math.max(0, Math.floor((w0 - g.lo0) / dlo) - 1), c1 = Math.min(C - 1, Math.ceil((e0 - g.lo0) / dlo) + 1); let hit = 0;
        for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) if (inRing(ring, laN - r * dla, g.lo0 + c * dlo)) { V[r * C + c] = -3; hit++; }
        if (!hit) { const r = Math.round((laN - cl / ring.length) / dla), c = Math.round((co / ring.length - g.lo0) / dlo); if (r >= 0 && r < R && c >= 0 && c < C) V[r * C + c] = -3; } });
    }
    const toLL = (p) => [laN - (p[1] - 0.5) * dla, g.lo0 + (p[0] - 0.5) * dlo];
    const { contours } = require('./_contours');
    const maxD = Math.max(...V);
    const fills = contours().size([C, R]).thresholds(FILL_T.filter(v => v <= maxD))(Array.from(V)).map(mp => ({
      d: mp.value,
      p: mp.coordinates.map(poly => poly.map(ring => thin(clipRing(ring.map(toLL), t), 1.5e-5)).filter(r => r.length >= 3)).filter(poly => poly.length && poly[0].length >= 3)
    })).filter(f => f.p.length);
    // 등심선: 마칭 스퀘어 조각 → 이어 붙이기 → 타일 경계를 걸치는 선분 포함 양쪽 모두 유지(미세 끊김 0px)
    const lines = {}, lbl = [];
    const P = (r, c) => [laN - r * dla, g.lo0 + c * dlo];
    const keep = (s) => !(Math.max(s[0][0], s[1][0]) < t.s || Math.min(s[0][0], s[1][0]) > t.n || Math.max(s[0][1], s[1][1]) < t.w || Math.min(s[0][1], s[1][1]) > t.e);
    // [CHANGE] 등심선: 10~100m는 10m 간격, 그 아래는 120·150m까지
    for (const L of [2, 5, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 120, 150].filter(v => v <= maxD)) { // [ADD] 2·5m 얕은 등심선(앱에서 가는 점선)
      const lv = L + 0.013, segs = [];
      for (let r = 0; r < R - 1; r++) for (let c = 0; c < C - 1; c++) {
        const v = [V[r * C + c], V[r * C + c + 1], V[(r + 1) * C + c + 1], V[(r + 1) * C + c]], cn = [[r, c], [r, c + 1], [r + 1, c + 1], [r + 1, c]], pts = [];
        for (let e = 0; e < 4; e++) { const a = v[e], b = v[(e + 1) % 4]; if ((a - lv) * (b - lv) < 0) { const k = (lv - a) / (b - a), p = cn[e], q = cn[(e + 1) % 4]; pts.push(P(p[0] + (q[0] - p[0]) * k, p[1] + (q[1] - p[1]) * k)); } }
        if (pts.length === 2) { if (keep(pts)) segs.push(pts); } else if (pts.length === 4) [[pts[0], pts[1]], [pts[2], pts[3]]].forEach(s => { if (keep(s)) segs.push(s); });
      }
      if (!segs.length) continue;
      const ln = joinSegs(segs).map(l => thin(l, 1.5e-5)).filter(l => l.length >= 2);
      lines[L] = ln;
      if (L === 30 || L === 40 || L === 60) { let n = 0; ln.forEach(l => l.forEach((p, i) => { if (i % 8 === 4 && n < 40) { lbl.push([p[0], p[1], L]); n++; } })); }
    }
    // 좌표를 타일 안 0~4096 정수로 바꾸고 앞 점과의 차이만 적어서 크기를 4~5배 줄임(앱에서 되돌림)
    const QX = (lo) => Math.round((lo - t.w) / (t.e - t.w) * 4096), QY = (la) => Math.round((t.n - la) / (t.n - t.s) * 4096);
    const enc = (pts) => { const o = []; let px = 0, py = 0; pts.forEach((p, i) => { const x1 = QX(p[1]), y1 = QY(p[0]); if (i && x1 === px && y1 === py) return; o.push(x1 - px, y1 - py); px = x1; py = y1; }); return o; };
    out = { ok: true, v: 2, x, y, tile: t, pf: d.pf || '', src: d.src, srcShort: d.srcShort, res: d.res, coarse: !!d.coarse, raw: !!d.raw || undefined, coastFixed: d.coastFixed, kp: d.kp, hiRes: !!d.hiRes || undefined, bag: !!d.bag || undefined, ar2: !!d.ar2 || undefined, ar3: !!d.ar3 || undefined, fixErr: d.fixErr, shift: d.shift || null, full: true, sf2: true, sf3: true, sf4: true, sf5: true, sf6: true, sf7: true, sf12: true, sh5: true, d150: true, cs2: true, cs3: true, cs4: true, cs5: true, cs6: true, cs7: true, bag2: true, tmp: !!(d.coarse && !d.coastFixed) || undefined,
      F: fills.map(f => [f.d, f.p.map(poly => poly.map(enc))]), Ln: Object.fromEntries(Object.entries(lines).map(([k, ls]) => [k, ls.map(enc).filter(a => a.length >= 4)])),
      lb: lbl.map(p => [QX(p[1]), QY(p[0]), p[2]]) };
    // 해안선 그리기용(투명, 흰 선만): 타일 안쪽으로 잘라 저장
    out.ld = !landErr || undefined; if (landErr) { out.landErr = true; out.tmp = true; }
    if (landRings && landRings.length) { const ld = landRings.map(rg => thin(clipRing(rg, t), 1.5e-5)).filter(rg => rg.length >= 3).map(enc).filter(a => a.length >= 6); if (ld.length) out.Ld = ld; }
    out.at = Date.now();
  }
  if (d.part) out.tmp = true; // 해안선 일부만으로 보정 → 곧 다시
  if (d.tmp) { out.tmp = true; out.fallback = true; } // [ADD] KHOA 대신 임시 GMRT: 짧게만 저장(아래 bad → 1시간) 뒤 다시 KHOA
  const bad = (o) => !!(o && ((o.coarse && !o.coastFixed) || o.landErr || o.tmp));
  // [FIX] 해안선 서버가 실패해서 새 그림이 덜 보정됐으면, 잘 보정된 예전 그림을 지우지 않고 그대로 보여줘요(단, 경계 정합 수정 forceAr2 업그레이드는 신형 유지)
  if (!forceAr2 && bad(out) && old && !bad(old) && !old.empty) return Object.assign({}, old, { tmp: true, keptOld: true });
  // [CHANGE] 덜 보정된 그림도 이틀은 보관(예전 1시간): 하루 한 번만 다시 시도하니까 그동안 이 그림이라도 보여줘야 해요
  try { await redisPipeline([['SET', ck, JSON.stringify(out), 'EX', String(bad(out) ? 2 * 86400 : 180 * 86400)]]); } catch (_) {}
  if (!bad(out) && !needRaw) await clearTried('dvec', tk); // 잘 받았으면 표시 지움
  return out;
}
function joinSegs(segs) {
  const K = (p) => p[0].toFixed(8) + ',' + p[1].toFixed(8), ends = new Map(), used = new Uint8Array(segs.length), lines = [];
  segs.forEach((s, i) => [0, 1].forEach(e => { const k = K(s[e]); (ends.get(k) || ends.set(k, []).get(k)).push([i, e]); }));
  const nextFrom = (pt) => { const l = ends.get(K(pt)) || []; for (const [i, e] of l) if (!used[i]) { used[i] = 1; return segs[i][1 - e]; } return null; };
  segs.forEach((s, i) => { if (used[i]) return; used[i] = 1; const line = [s[0], s[1]];
    for (let p = nextFrom(line[line.length - 1]); p; p = nextFrom(line[line.length - 1])) line.push(p);
    for (let p = nextFrom(line[0]); p; p = nextFrom(line[0])) line.unshift(p);
    lines.push(line); });
  return lines;
}

// 저장된 값만(없으면 null) - 페이지가 느려지지 않게
async function depthCached(lat, lon) {
  try { const [{ result }] = await redisPipeline([['GET', KEY_VER + (+(+lat).toFixed(4)) + '_' + (+(+lon).toFixed(4))]]); if (!result) return null; const o = JSON.parse(result); return (o.src === 'gmrt' && !o.sf12) || rawStale(o, RAW_COARSE) ? null : o; } catch (_) { return null; } // 보정 전·옛 방식 저장본은 없는 셈
}

// [ADD] 정점 주변 섬 모양(흐름 지형 반영용): 반경 약 3km 안 해안선 중 닫힌 것(섬)만, 점 수를 줄여서. 180일 저장
async function islandsNear(lat, lon) {
  lat = +(+lat).toFixed(2); lon = +(+lon).toFixed(2); // 약 1km 칸으로 묶어 저장(가까운 정점끼리 같이 씀)
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  const ck = `isl:v2:${lat}_${lon}`; // [CHANGE] v2 = 섬 + 본섬·육지 해안선(방파제 포함) 조각(walls)
  try { const [{ result }] = await redisPipeline([['GET', ck]]); if (result) return JSON.parse(result); } catch (_) {}
  // [ADD] 저장본이 없을 때 해안선 받기는 하루 한 번만 시도(실패·시간 초과면 그날은 다시 안 받음), 한 번에 최대 25초
  const tkc = lat + '_' + lon;
  if (await triedToday('coast', tkc)) return { ok: false, wait: true, reason: 'tried_today' };
  await markTried('coast', tkc);
  return BUDGET.run({ until: Date.now() + 25000 }, () => islandsNear0(lat, lon, ck, tkc));
}
async function islandsNear0(lat, lon, ck, tkc) {
  const P = 0.035, lines = await coastLines({ s: lat - P, n: lat + P, w: lon - P, e: lon + P });
  const kx = Math.cos(lat * Math.PI / 180) * 111320, ky = 111320, K = (p) => p[0].toFixed(6) + ',' + p[1].toFixed(6);
  const isl = [], walls = [];
  // 선 단순화(약 8m 오차까지 점 줄이기) - 방향(왼쪽=육지)은 그대로 유지
  const simp = (l, tol) => { if (l.length < 3) return l; const keep = new Uint8Array(l.length); keep[0] = keep[l.length - 1] = 1; const st = [[0, l.length - 1]];
    while (st.length) { const [a, b] = st.pop(); const ax = l[a][1] * kx, ay = l[a][0] * ky, bx = l[b][1] * kx, by = l[b][0] * ky, dx = bx - ax, dy = by - ay, L = Math.hypot(dx, dy) || 1;
      let m = -1, mi = -1; for (let i = a + 1; i < b; i++) { const d = Math.abs((l[i][1] * kx - ax) * dy - (l[i][0] * ky - ay) * dx) / L; if (d > m) { m = d; mi = i; } }
      if (m > tol) { keep[mi] = 1; st.push([a, mi], [mi, b]); } }
    return l.filter((_, i) => keep[i]); };
  const inBox = (p) => Math.abs(p[0] - lat) <= P && Math.abs(p[1] - lon) <= P;
  lines.filter(l => l.length >= 2).forEach(l => {
    const closed = l.length >= 4 && K(l[0]) === K(l[l.length - 1]);
    if (closed) {
      let A = 0; for (let i = 0; i < l.length - 1; i++) A += l[i][1] * kx * l[i + 1][0] * ky - l[i + 1][1] * kx * l[i][0] * ky;
      const r = Math.sqrt(Math.abs(A / 2) / Math.PI);
      if (r < 15) return; // 아주 작은 바위는 무시
      if (r <= 2500) { // 바위~작은 섬: 원기둥 흐름 모델
        const step = Math.max(1, Math.floor(l.length / 120));
        isl.push(l.filter((_, i) => i % step === 0 || i === l.length - 1).map(p => [+p[0].toFixed(5), +p[1].toFixed(5)]));
        return;
      }
    }
    // [ADD] 본섬·육지 해안(방파제·항구 포함): 상자 안 부분만 잘라 "벽"으로. 흐름이 벽을 뚫지 못하고, 둘러싸인 항구 안은 잔잔
    let run = [];
    const flush = () => { if (run.length >= 2) walls.push(simp(run, 8).map(p => [+p[0].toFixed(5), +p[1].toFixed(5)])); run = []; };
    for (let i = 0; i < l.length; i++) { const p = l[i];
      if (inBox(p)) { if (!run.length && i > 0) run.push(l[i - 1]); run.push(p); }
      else if (run.length) { run.push(p); flush(); } }
    flush();
  });
  const out = { ok: true, lat, lon, islands: isl, walls };
  try { await redisPipeline([['SET', ck, JSON.stringify(out), 'EX', String(180 * 86400)]]); } catch (_) {}
  await clearTried('coast', tkc);
  return out;
}
// [ADD] 예열 스크립트용: 받은 타일 목록 중 아직 저장본(dvec)이 없는 것만 돌려줘요(Redis EXISTS 한 묶음 → 함수 호출 1번으로 끝)
async function dvecMissing(list) {
  const ks = (Array.isArray(list) ? list : []).map(String).filter(k => /^\d{1,5}_\d{1,5}$/.test(k)).slice(0, 1500);
  if (!ks.length) return { missing: [], skipped: [] };
  const r = await redisPipeline(ks.flatMap(k => [['EXISTS', 'dvec:v2:' + k], ['EXISTS', 'dvskip:v1:' + k], ['EXISTS', triedKey('dvec', k)]]));
  const missing = [], skipped = [];
  ks.forEach((k, i) => { if (r[3 * i] && r[3 * i].result) return; ((r[3 * i + 1] && r[3 * i + 1].result) || (r[3 * i + 2] && r[3 * i + 2].result) ? skipped : missing).push(k); });
  return { missing, skipped };
}
// [ADD] 예열이 계산을 시도한 타일 표시(7일). 계산이 60초 제한에 걸려 저장이 안 되는 타일을 매일 다시 시도하지 않게 해요.
//  성공하면 저장본이 생겨서 이 표시는 의미가 없어지고, 실패한 타일만 7일 뒤에 한 번 더 시도돼요.
// [ADD] 예열용: 포인트 주변 해안선(흐름 화살표용) 저장본이 없고 오늘 아직 시도하지 않은 곳만 돌려줘요
async function coastMissing(list) {
  const ks = (Array.isArray(list) ? list : []).map(String).filter(k => /^-?\d{1,2}(\.\d{1,2})?_-?\d{1,3}(\.\d{1,2})?$/.test(k)).slice(0, 1500);
  if (!ks.length) return [];
  const r = await redisPipeline(ks.flatMap(k => [['EXISTS', 'isl:v2:' + k], ['EXISTS', triedKey('coast', k)]]));
  return ks.filter((k, i) => !(r[2 * i] && r[2 * i].result) && !(r[2 * i + 1] && r[2 * i + 1].result));
}
async function dvecMarkTried(x, y) { try { await redisPipeline([['SET', 'dvskip:v1:' + parseInt(x, 10) + '_' + parseInt(y, 10), '1', 'EX', String(7 * 86400)]]); } catch (_) {} }
module.exports = { dvecMissing, dvecMarkTried, coastMissing, islandsNear, depthAt, depthCached, depthTile, depthVec, DTILE_Z, summarize, SRC, _t: { fromKhoa, fromEmodnet, fromNoaa, fromGmrt, gridFromPoints, inKorea, inEmodnet } };
