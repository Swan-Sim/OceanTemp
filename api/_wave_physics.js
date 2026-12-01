// [ADD] 연안 파고 물리 보정 모듈 (전 세계 공통, 무료·무인증, ~400ms CDN)
//  1) 36방위 지형 차폐(Sheltering): Esri World_Light_Gray_Base 이중 축척(근거리 ~25m + 원거리 ~215m)
//     수륙 마스크로 각 방위(10° 간격)에서 들어오는 너울·파도가 섬·반도·만에 얼마나 가로막히는지
//     (노출도 0.10~1.00) 25km까지 레이캐스트하여 Redis에 180일 캐시.
//     - 정점이 해변 육지 쪽에 찍힌 경우에도 가장 가까운 바다 쪽 180m 지점으로 옮겨 광선을 쏨.
//     - AWS Terrarium DEM 연안 경사로 해변(완만)/절벽(급경사) 자동 판정.
//  2) 파고 3요소 물리 분리 (공유 공식, js/live-data.js 동일):
//     - 수면 거칠기 (surfaceH): 단주기 풍랑(windWave, T<=8s) + 장주기 너울 경사 체감분 → 배/수면 장판 판정
//     - 유효 너울 (effSwell): 지형 차폐(exposure) 적용된 너울고·주기·방향
//     - 해안 쇄파고 (breakH / setH): 심해 파장 L0=1.56*T^2 (d < L0/2 천수 변형) + Komar-Gaughan 쇄파식
//       Hb = 0.616 * (T * Heff^2)^0.4 및 세트파(1.45*Hb) → 비치 입수 위험 경고
const zlib = require('zlib');
const { redisPipeline } = require('./_redis');

const cl = (x, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, x));

// 순수 Node PNG 디코더 (팔레트 1/2/4/8bit + RGB/RGBA 지원, 의존성 0)
function decodePng(buf) {
  if (!buf || buf.length < 24 || buf[0] !== 0x89 || buf[1] !== 0x50) throw new Error('not png');
  let off = 8, w = 0, h = 0, bd = 8, ct = 0, plte = null;
  const idat = [];
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off), type = buf.toString('ascii', off + 4, off + 8);
    if (type === 'IHDR') {
      w = buf.readUInt32BE(off + 8); h = buf.readUInt32BE(off + 12);
      bd = buf[off + 16]; ct = buf[off + 17];
    } else if (type === 'PLTE') plte = buf.subarray(off + 8, off + 8 + len);
    else if (type === 'IDAT') idat.push(buf.subarray(off + 8, off + 8 + len));
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  const ch = ct === 6 ? 4 : ct === 2 ? 3 : ct === 4 ? 2 : 1;
  const stride = Math.ceil(w * ch * bd / 8), bpp = Math.max(1, Math.ceil(ch * bd / 8));
  const raw = zlib.inflateSync(Buffer.concat(idat)), out = Buffer.alloc(h * stride);
  const paeth = (a, b, c) => {
    const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < h; y++) {
    const ft = raw[y * (stride + 1)], rs = y * (stride + 1) + 1, ds = y * stride;
    for (let x = 0; x < stride; x++) {
      const v = raw[rs + x];
      const a = x >= bpp ? out[ds + x - bpp] : 0;
      const b = y > 0 ? out[ds - stride + x] : 0;
      const c = (x >= bpp && y > 0) ? out[ds - stride + x - bpp] : 0;
      out[ds + x] = (v + (ft === 0 ? 0 : ft === 1 ? a : ft === 2 ? b : ft === 3 ? ((a + b) >> 1) : paeth(a, b, c))) & 255;
    }
  }
  return { w, h, bd, ct, ch, stride, plte, data: out };
}

function rgbAt(tl, px, py) {
  px = Math.max(0, Math.min(tl.w - 1, px));
  py = Math.max(0, Math.min(tl.h - 1, py));
  if (tl.ct === 3 && tl.plte) {
    const bp = px * tl.bd, bi = py * tl.stride + (bp >> 3);
    const idx = ((tl.data[bi] >> (8 - tl.bd - (bp & 7))) & ((1 << tl.bd) - 1)) * 3;
    return [tl.plte[idx], tl.plte[idx + 1], tl.plte[idx + 2]];
  }
  const i = py * tl.stride + px * tl.ch;
  return [tl.data[i], tl.data[i + 1], tl.data[i + 2]];
}

async function fetchBuf(url, ms = 8000) {
  const c = new AbortController(), tm = setTimeout(() => c.abort(), ms);
  try {
    const r = await fetch(url, { signal: c.signal, headers: { 'User-Agent': 'OceanTemp (otemp.app)' } });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return Buffer.from(await r.arrayBuffer());
  } finally { clearTimeout(tm); }
}

// Esri World_Light_Gray_Base: 전 세계 Z16까지 지원, 바다 = #d0cfd4 (208,207,212), 육지 = #efefef (239,239,239)
async function fetchWaterMask(lat, lon, padLat, padLon) {
  const w = lon - padLon, e = lon + padLon, s = lat - padLat, n = lat + padLat;
  const u = `https://services.arcgisonline.com/arcgis/rest/services/Canvas/World_Light_Gray_Base/MapServer/export?bbox=${w.toFixed(5)},${s.toFixed(5)},${e.toFixed(5)},${n.toFixed(5)}&bboxSR=4326&imageSR=4326&size=256,256&format=png8&f=image`;
  const tl = decodePng(await fetchBuf(u, 9000));
  return { tl, w, e, s, n };
}

function isWaterIn(img, la, lo) {
  const px = Math.floor((lo - img.w) / (img.e - img.w) * img.tl.w);
  const py = Math.floor((img.n - la) / (img.n - img.s) * img.tl.h);
  const [R, , B] = rgbAt(img.tl, px, py);
  // 바다색 #d0cfd4 (±안티앨리어싱): 쿨 그레이(B > R + 2) & 육지(#efefef)보다 어두움
  return (B - R >= 2) && R >= 188 && R <= 224 && B >= 198 && B <= 228;
}

// AWS Terrarium 단일 타일로 연안 육지 경사 측정 (급경사 절벽 vs 완만 해변 판정용, 실패해도 무관)
async function estimateCoastalType(lat, lon, openDir) {
  try {
    const z = 12, n = 2 ** z, r = lat * Math.PI / 180;
    const xf = (lon + 180) / 360 * n, yf = (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * n;
    const tx = Math.floor(xf), ty = Math.floor(yf);
    const tl = decodePng(await fetchBuf(`https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${tx}/${ty}.png`, 5000));
    const elevAt = (la, lo) => {
      const x1 = (lo + 180) / 360 * n, r1 = la * Math.PI / 180, y1 = (1 - Math.log(Math.tan(r1) + 1 / Math.cos(r1)) / Math.PI) / 2 * n;
      if (Math.floor(x1) !== tx || Math.floor(y1) !== ty) return null;
      const [R, G, B] = rgbAt(tl, Math.floor((x1 - tx) * 256), Math.floor((y1 - ty) * 256));
      return (R * 256 + G + B / 256) - 32768;
    };
    const kx = Math.cos(lat * Math.PI / 180) * 111320, ky = 111320;
    const inlandRad = ((openDir + 180) % 360) * Math.PI / 180;
    const sx = Math.sin(inlandRad), cy = Math.cos(inlandRad);
    let maxE = 0, samples = 0;
    for (const m of [120, 220, 340]) {
      const e = elevAt(lat + m * cy / ky, lon + m * sx / kx);
      if (e != null && e > 0) { maxE = Math.max(maxE, e); samples++; }
    }
    if (!samples) return { isBeach: false, isCliff: false };
    // 300m 내륙 고도가 45m 이상이면 급경사/절벽 지형, 22m 이하면 완만한 비치/사면
    return { isBeach: maxE <= 26, isCliff: maxE >= 45 };
  } catch (_) {
    return { isBeach: false, isCliff: false };
  }
}

// 36방위 지형 차폐(노출도) 계산: 파도가 '오는' 방위(0=북, 90=동, 180=남, 270=서)별 개방도 [0.10 .. 1.00]
async function computeShelterProfile(lat, lon) {
  const cos = Math.max(0.2, Math.cos(lat * Math.PI / 180));
  const kx = cos * 111320, ky = 111320;
  const [nearImg, farImg] = await Promise.all([
    fetchWaterMask(lat, lon, 0.025, 0.025 / cos),
    fetchWaterMask(lat, lon, 0.25, 0.25 / cos)
  ]);
  const isW = (la, lo) => (la > nearImg.s && la < nearImg.n && lo > nearImg.w && lo < nearImg.e)
    ? isWaterIn(nearImg, la, lo)
    : isWaterIn(farImg, la, lo);

  // 1) 정점 주변 200m~2km 바다 방향 벡터(openDir) 추정
  let vx = 0, vy = 0, waterCnt = 0;
  for (const rm of [200, 500, 1000, 2000]) {
    for (let a = 0; a < 36; a++) {
      const rad = a * 10 * Math.PI / 180;
      if (isW(lat + rm * Math.cos(rad) / ky, lon + rm * Math.sin(rad) / kx)) {
        vx += Math.sin(rad); vy += Math.cos(rad); waterCnt++;
      }
    }
  }
  const vL = Math.hypot(vx, vy) || 1;
  vx /= vL; vy /= vL;
  const openDir = waterCnt ? Math.round((Math.atan2(vx, vy) * 180 / Math.PI + 360) % 360) : null;

  // 2) 광선 출발점을 해안선 바다 쪽 최소 160m 지점으로 보정 (해변 육지에 찍힌 포인트 자기차폐 방지)
  let ola = lat, olo = lon, shoreDistM = 0;
  if (!isW(lat, lon)) {
    for (let m = 40; m <= 900; m += 40) {
      const la = lat + m * vy / ky, lo = lon + m * vx / kx;
      if (isW(la, lo)) { shoreDistM = m; ola = la + 180 * vy / ky; olo = lo + 180 * vx / kx; break; }
    }
  } else {
    let closeLand = false;
    for (let a = 0; a < 12; a++) {
      const rad = a * 30 * Math.PI / 180;
      if (!isW(lat + 120 * Math.cos(rad) / ky, lon + 120 * Math.sin(rad) / kx)) { closeLand = true; break; }
    }
    if (closeLand) { ola = lat + 160 * vy / ky; olo = lon + 160 * vx / kx; shoreDistM = 80; }
    else shoreDistM = 200;
  }

  // 3) 36방위 (10° 간격) 25km 레이캐스트 → 방위별 페치 거리(km)
  const rawExp = new Array(36);
  for (let i = 0; i < 36; i++) {
    const rad = i * 10 * Math.PI / 180, sx = Math.sin(rad), cy = Math.cos(rad);
    let hitKm = 26;
    for (let m = 120; m <= 25000; m += (m < 2200 ? 60 : m < 8000 ? 250 : 500)) {
      if (!isW(ola + m * cy / ky, olo + m * sx / kx)) { hitKm = m / 1000; break; }
    }
    if (hitKm <= 1.0) rawExp[i] = 0.10;
    else if (hitKm <= 6.0) rawExp[i] = 0.10 + 0.35 * ((hitKm - 1) / 5);
    else if (hitKm <= 24.0) rawExp[i] = 0.45 + 0.55 * ((hitKm - 6) / 18);
    else rawExp[i] = 1.0;
  }

  // 4) 회절 스무딩 (±10°, ±20° 가우시안 — 긴 너울은 섬 모서리를 약간 돌아 들어옴)
  const exp = new Array(36);
  for (let i = 0; i < 36; i++) {
    const g = (off) => rawExp[(i + off + 36) % 36];
    const v = 0.08 * g(-2) + 0.22 * g(-1) + 0.40 * g(0) + 0.22 * g(1) + 0.08 * g(2);
    exp[i] = +cl(v, 0.10, 1.0).toFixed(2);
  }

  const coast = openDir != null ? await estimateCoastalType(lat, lon, openDir) : { isBeach: false, isCliff: false };
  return { exp, openDir, shoreDistM, isBeach: coast.isBeach, isCliff: coast.isCliff };
}

// 정점별 지형 차폐 프로파일 조회 (Redis 180일 캐시)
async function wavePhysicsAt(lat, lon) {
  lat = +(+lat).toFixed(4); lon = +(+lon).toFixed(4);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return { ok: false };
  const ck = `wphys:v2:${lat.toFixed(3)}_${lon.toFixed(3)}`;
  try {
    const [{ result }] = await redisPipeline([['GET', ck]]);
    if (result) return JSON.parse(result);
  } catch (_) {}
  try {
    const prof = await computeShelterProfile(lat, lon);
    const out = { ok: true, lat, lon, ...prof, src: 'esri_mask', at: Date.now() };
    try { await redisPipeline([['SET', ck, JSON.stringify(out), 'EX', String(180 * 86400)]]); } catch (_) {}
    return out;
  } catch (e) {
    return { ok: false, error: String(e && e.message || e).slice(0, 120) };
  }
}

// ── 공유 파고 물리 분리 + 해안 쇄파고 계산 (테스트·서버 검증용, js/live-data.js 와 동일 수식) ──
function evalWavePhysics(w, windMs, prof) {
  if (!w) return null;
  const hs = Number.isFinite(w.height) ? w.height : 0;
  const swRaw = Number.isFinite(w.swell) ? w.swell : hs;
  const swP = Number.isFinite(w.swellPeriod) ? w.swellPeriod : (Number.isFinite(w.period) ? w.period : 8);
  const swDir = Number.isFinite(w.swellDir) ? w.swellDir : w.waveDir;

  const u = Number.isFinite(windMs) ? Math.max(0, windMs) : null;
  const smbChop = u != null ? Math.min(3.5, 0.018 * u * u) : null;
  let chop = Number.isFinite(w.windWave) ? w.windWave : 0;
  if (Number.isFinite(w.windWavePeriod) && w.windWavePeriod > 8.0 && smbChop != null) {
    chop = Math.min(chop, Math.max(smbChop * 1.4, 0.25));
  } else if (w.windWave == null && smbChop != null) {
    chop = Math.min(hs, smbChop);
  }

  const expAt = (dir) => {
    if (!prof || !Array.isArray(prof.exp) || prof.exp.length !== 36 || !Number.isFinite(dir)) return 1;
    const idx = Math.round((((dir % 360) + 360) % 360) / 10) % 36;
    return prof.exp[idx];
  };
  const swExp = expAt(swDir);
  const wvExp = expAt(w.windWaveDir != null ? w.windWaveDir : w.waveDir);
  const effSwell = swRaw * (0.12 + 0.88 * swExp);
  const effChop = chop * (0.25 + 0.75 * wvExp);

  const slopeFeel = Math.min(0.45, Math.pow(8.5 / Math.max(5.5, swP), 2.2) * 0.35);
  const surfaceH = Math.hypot(effChop, effSwell * slopeFeel);

  const L0 = 1.56 * swP * swP;
  const shoalDepthM = Math.round(L0 / 2);
  const hEff = Math.hypot(effSwell, effChop * 0.85);
  const tEff = effSwell >= effChop ? swP : Math.max(5, w.windWavePeriod || swP);
  const hbRaw = hEff > 0.05 ? 0.616 * Math.pow(Math.max(4, tEff) * hEff * hEff, 0.4) : 0;
  const coastalAmp = (prof && prof.isBeach) ? 1.12 : (prof && prof.isCliff && swExp < 0.45) ? 0.75 : 1.0;
  const breakH = Math.max(surfaceH, hbRaw * coastalAmp);
  const setH = breakH * 1.45;

  const surfaceLv = surfaceH < 0.35 ? 0 : surfaceH < 0.75 ? 1 : surfaceH < 1.3 ? 2 : 3;
  const surfLv = breakH < 0.8 ? 0 : breakH < 1.5 ? 1 : breakH < 2.4 ? 2 : 3;
  return {
    surfaceH: +surfaceH.toFixed(2),
    effSwell: +effSwell.toFixed(2),
    effChop: +effChop.toFixed(2),
    breakH: +breakH.toFixed(2),
    setH: +setH.toFixed(2),
    shoalDepthM,
    exposure: +swExp.toFixed(2),
    sheltered: !!(prof && prof.ok && swExp < 0.45),
    surfaceLv,
    surfLv
  };
}

module.exports = { wavePhysicsAt, evalWavePhysics };
