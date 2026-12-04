// [ADD] 연안 수심 정밀화 모듈 (방안 1 + 방안 2 + 방안 3)
//  - 방안 1: EMODnet 2024 WCS (Float32 GeoTIFF) + NOAA NCEI DEM Mosaic ~30m 고해상도 exportImage (Float32 GeoTIFF)
//  - 방안 2: AWS Terrarium 30m 육지 DEM 경사각 + OSM 해안 지형 태그(cliff/bare_rock vs beach/sand/shoal/mud)로
//            해안 조각별 직벽(steepness=1) ↔ 완만(steepness=0) 자동 판별 및 연안 0~180m / 거친 자료 보간
//  - 방안 3: Allen Coral Atlas(5m 리프 지형 WFS) 기반 열대·아열대 얕은 수심(0~15m) 및 리프 외곽 드롭오프 보완
const zlib = require('zlib');

const cl = (x, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, x));

// ── 순수 Node.js PNG 디코더 (8-bit Gray/GA/RGB/RGBA, 비인터레이스) ──
function parsePng(buf) {
  if (!buf || buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not png');
  let o = 8, w = 0, h = 0, bit = 0, ct = 0;
  const idat = [];
  while (o + 12 <= buf.length) {
    const len = buf.readUInt32BE(o), type = buf.toString('ascii', o + 4, o + 8);
    if (type === 'IHDR') { w = buf.readUInt32BE(o + 8); h = buf.readUInt32BE(o + 12); bit = buf[o + 16]; ct = buf[o + 17]; }
    else if (type === 'IDAT') idat.push(buf.subarray(o + 8, o + 8 + len));
    else if (type === 'IEND') break;
    o += 12 + len;
  }
  const bpp = ct === 6 ? 4 : ct === 2 ? 3 : ct === 0 ? 1 : ct === 4 ? 2 : 0;
  if (!bpp || bit !== 8 || !w || !h) throw new Error(`unsupported png ct=${ct} bit=${bit}`);
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * bpp, out = Buffer.alloc(h * stride);
  const paeth = (a, b, c) => { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); return pa <= pb && pa <= pc ? a : pb <= pc ? b : c; };
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], s0 = y * (stride + 1) + 1, d0 = y * stride;
    for (let x = 0; x < stride; x++) {
      const v = raw[s0 + x];
      const a = x >= bpp ? out[d0 + x - bpp] : 0;
      const b = y > 0 ? out[d0 - stride + x] : 0;
      const c = (x >= bpp && y > 0) ? out[d0 - stride + x - bpp] : 0;
      out[d0 + x] = (v + (f === 1 ? a : f === 2 ? b : f === 3 ? ((a + b) >> 1) : f === 4 ? paeth(a, b, c) : 0)) & 255;
    }
  }
  return { w, h, bpp, data: out };
}

// ── 순수 Node.js Float32 GeoTIFF 디코더 (BE/LE, tiled/stripped, uncompressed/deflate) ──
function parseTiffF32(buf) {
  if (!buf || buf.length < 16) throw new Error('not tiff');
  const be = buf[0] === 0x4d && buf[1] === 0x4d;
  if (!be && !(buf[0] === 0x49 && buf[1] === 0x49)) throw new Error('bad tiff magic');
  const u16 = (o) => be ? buf.readUInt16BE(o) : buf.readUInt16LE(o);
  const u32 = (o) => be ? buf.readUInt32BE(o) : buf.readUInt32LE(o);
  const f64 = (o) => be ? buf.readDoubleBE(o) : buf.readDoubleLE(o);
  const ifd = u32(4), n = u16(ifd), tags = {};
  const readArr = (tp, cnt, valOff) => {
    const sz = tp === 3 ? 2 : tp === 4 ? 4 : tp === 12 ? 8 : 1;
    const off = cnt * sz <= 4 ? valOff : u32(valOff);
    const arr = [];
    for (let i = 0; i < cnt; i++) {
      if (tp === 3) arr.push(u16(off + i * 2));
      else if (tp === 4) arr.push(u32(off + i * 4));
      else if (tp === 12) arr.push(f64(off + i * 8));
      else arr.push(buf[off + i]);
    }
    return arr;
  };
  for (let i = 0; i < n; i++) {
    const o = ifd + 2 + i * 12, id = u16(o), tp = u16(o + 2), cnt = u32(o + 4);
    if (tp === 12 && id !== 33550 && id !== 33922 && id !== 34264) continue;
    tags[id] = readArr(tp, cnt, o + 8);
  }
  const w = tags[256] && tags[256][0], h = tags[257] && tags[257][0];
  const comp = (tags[259] && tags[259][0]) || 1;
  const bps = (tags[258] && tags[258][0]) || 32;
  if (!w || !h || bps !== 32) throw new Error(`unsupported tiff w=${w} h=${h} bps=${bps}`);
  const out = new Float32Array(w * h).fill(NaN);
  const decodeBuf = (off, len) => {
    const sub = buf.subarray(off, off + len);
    if (comp === 1) return sub;
    if (comp === 8 || comp === 32946) return zlib.inflateSync(sub);
    throw new Error('tiff comp ' + comp);
  };
  if (tags[322] && tags[324]) {
    const tw = tags[322][0], th = tags[323][0], offs = tags[324], bcs = tags[325], txN = Math.ceil(w / tw);
    for (let ti = 0; ti < offs.length; ti++) {
      if (!offs[ti] || !bcs[ti]) continue; // sparse GeoTIFF empty tile
      const tb = decodeBuf(offs[ti], bcs[ti]);
      const tx = (ti % txN) * tw, ty = Math.floor(ti / txN) * th;
      for (let r = 0; r < th && ty + r < h; r++) for (let c = 0; c < tw && tx + c < w; c++) {
        const bo = (r * tw + c) * 4;
        if (bo + 4 <= tb.length) out[(ty + r) * w + (tx + c)] = be ? tb.readFloatBE(bo) : tb.readFloatLE(bo);
      }
    }
  } else if (tags[273]) {
    const rps = (tags[278] && tags[278][0]) || h, offs = tags[273], bcs = tags[279];
    for (let si = 0; si < offs.length; si++) {
      if (!offs[si] || !bcs[si]) continue; // sparse GeoTIFF empty strip
      const sb = decodeBuf(offs[si], bcs[si]), y0 = si * rps;
      for (let r = 0; r < rps && y0 + r < h; r++) for (let c = 0; c < w; c++) {
        const bo = (r * w + c) * 4;
        if (bo + 4 <= sb.length) out[(y0 + r) * w + c] = be ? sb.readFloatBE(bo) : sb.readFloatLE(bo);
      }
    }
  } else throw new Error('tiff no data');
  // [FIX] GeoTIFF 좌표 태그(33550+33922 및 GeoServer ModelTransformation 34264) 직접 파싱 → 서버 범위 보정 시에도 0mm 오차 복원
  let geo = null;
  const sc = tags[33550], tp = tags[33922], mt = tags[34264];
  if (sc && sc.length >= 2 && tp && tp.length >= 6 && sc[0] > 0 && sc[1] > 0 && sc[0] < 1 && sc[1] < 1) {
    const loW = tp[3] - tp[0] * sc[0], laN = tp[4] + tp[1] * sc[1];
    if (loW >= -185 && loW <= 185 && laN >= -90 && laN <= 90) {
      geo = { loW, laN, dlo: sc[0], dla: sc[1] };
    }
  } else if (mt && mt.length >= 16 && mt[0] > 0 && mt[5] < 0 && mt[0] < 1 && -mt[5] < 1) {
    const loW = mt[3], laN = mt[7];
    if (loW >= -185 && loW <= 185 && laN >= -90 && laN <= 90) {
      geo = { loW, laN, dlo: mt[0], dla: -mt[5] };
    }
  }
  return { w, h, data: out, geo };
}

function tiffToGrid(tiff, b, isNoData, opts = {}) {
  const rows = tiff.h, cols = tiff.w;
  const useGeo = tiff.geo && Math.abs(tiff.geo.loW - b.w) < 0.25 && Math.abs(tiff.geo.laN - b.n) < 0.25;
  const dla = useGeo ? tiff.geo.dla : (b.n - b.s) / rows;
  const dlo = useGeo ? tiff.geo.dlo : (b.e - b.w) / cols;
  const lo0 = (useGeo ? tiff.geo.loW : b.w) + dlo * 0.5;
  const la0 = (useGeo ? (tiff.geo.laN - rows * dla) : b.s) + dla * 0.5;
  const z = new Array(rows * cols).fill(null);
  let sea = 0, land = 0;
  for (let r = 0; r < rows; r++) {
    const dstR = rows - 1 - r; // TIFF 위쪽=북 → grid 아래쪽=남
    for (let c = 0; c < cols; c++) {
      const v = tiff.data[r * cols + c];
      if (!Number.isFinite(v) || Math.abs(v) > 12000 || (isNoData && isNoData(v))) continue;
      const rv = Math.round(v * 10) / 10;
      z[dstR * cols + c] = rv;
      if (rv < 0) sea++;
      else land++;
    }
  }
  if (sea < 4) return opts.allowLand && land >= 16 ? { la0, lo0, dla, dlo, rows, cols, z, sea, land, landOnly: true } : null;
  return { la0, lo0, dla, dlo, rows, cols, z, sea, land };
}

// ── 방안 1A: EMODnet 2024 WCS (Float32 GeoTIFF, 유럽 + 홍해/카리브 ~115m — 고유 1/960° 격자에 정확히 스냅해 인접 타일 0.00m 일치) ──
async function fromEmodnetWcs(b, getBuf) {
  const step = 1 / 960; // 1/16 arc-min ≈ 0.00104167° (~115m)
  const sb = {
    s: Math.floor(b.s / step) * step,
    n: Math.ceil(b.n / step) * step,
    w: Math.floor(b.w / step) * step,
    e: Math.ceil(b.e / step) * step
  };
  const cols = Math.max(8, Math.round((sb.e - sb.w) / step));
  const rows = Math.max(8, Math.round((sb.n - sb.s) / step));
  const f = (v) => v.toFixed(7);
  const url = `https://ows.emodnet-bathymetry.eu/wcs?service=WCS&version=1.0.0&request=GetCoverage&coverage=emodnet:mean&bbox=${f(sb.w)},${f(sb.s)},${f(sb.e)},${f(sb.n)}&crs=EPSG:4326&format=GeoTIFF&width=${cols}&height=${rows}`;
  const buf = await getBuf(url, {}, 16000);
  if (!buf || buf.length < 64 || (buf[0] !== 0x4d && buf[0] !== 0x49)) return null;
  const tiff = parseTiffF32(buf);
  const grid = tiffToGrid(tiff, sb, (v) => v === 0 || v <= -9999);
  if (!grid) return null;
  return { src: 'emodnet', res: 115, ar2: true, ar3: true, grid };
}

// ── 방안 1B: NOAA NCEI 1~5m 멀티빔(bag_bathymetry) 우선 + DEM_all(~30m) 하이브리드 (Float32 GeoTIFF) ──
async function fromNoaaHiRes(b, getText, getBuf, opts = {}) {
  const latMid = (b.s + b.n) / 2;
  const widthM = (b.e - b.w) * 111320 * Math.cos(latMid * Math.PI / 180);
  const heightM = (b.n - b.s) * 111320;
  const minTargetM = opts.micro ? 6 : 24;
  const maxDim = 160;
  const f = (v) => v.toFixed(6);

  // 1) NOAA bag_bathymetry (1~5m 멀티빔 원시 소나 측량)와 DEM_all 9점 해상도 프로브를 병렬 실행
  // [FIX] adjustAspectRatio=false 필수: 미지정 시 ArcGIS가 위도 범위를 ±500m 늘려 타일 경계 어긋남 + 육지 침범 발생!
  const bagCols = Math.max(64, Math.min(maxDim, Math.round(widthM / minTargetM)));
  const bagRows = Math.max(64, Math.min(maxDim, Math.round(heightM / minTargetM)));
  const bagUrl = `https://gis.ngdc.noaa.gov/arcgis/rest/services/bag_bathymetry/ImageServer/exportImage?bbox=${f(b.w)},${f(b.s)},${f(b.e)},${f(b.n)}&bboxSR=4326&imageSR=4326&size=${bagCols},${bagRows}&format=tiff&pixelType=F32&noData=-99999&adjustAspectRatio=false&f=image`;

  const probe = [];
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) {
    probe.push([b.w + (b.e - b.w) * (0.2 + j * 0.3), b.s + (b.n - b.s) * (0.2 + i * 0.3)]);
  }
  const probeBody = new URLSearchParams({
    f: 'json', geometryType: 'esriGeometryMultipoint', returnFirstValueOnly: 'true',
    geometry: JSON.stringify({ points: probe, spatialReference: { wkid: 4326 } })
  });

  const [bagBuf, probeJson] = await Promise.all([
    getBuf(bagUrl, {}, 14000).catch(() => null),
    getText('https://gis.ngdc.noaa.gov/arcgis/rest/services/DEM_mosaics/DEM_all/ImageServer/getSamples', { method: 'POST', body: probeBody }, 12000)
      .then(t => JSON.parse(t)).catch(() => null)
  ]);

  const sam = ((probeJson && probeJson.samples) || []).filter(s => Number.isFinite(+s.resolution) && +s.resolution > 0);
  const ress = sam.map(s => +s.resolution * 111320).sort((a, z) => a - z);
  const demResM = ress.length >= 5 ? ress[Math.floor(ress.length / 2)] : null;
  const bgHiRes = demResM != null && demResM <= 40;

  // 2) 멀티빔(bag_bathymetry) 유효 바다 픽셀 판별 (타일 경계에 걸쳐 좁게 들어온 측량 띠도 누락하지 않도록 임계치 완화)
  let bagGrid = null, bagSea = 0;
  if (bagBuf && bagBuf.length >= 64 && (bagBuf[0] === 0x4d || bagBuf[0] === 0x49)) {
    try {
      const tiff = parseTiffF32(bagBuf);
      const g = tiffToGrid(tiff, b, (v) => v <= -90000 || v === 0);
      if (g) {
        for (let i = 0; i < g.z.length; i++) if (g.z[i] != null && g.z[i] < 0) bagSea++;
        if (bagSea >= Math.max(25, Math.round(bagCols * bagRows * 0.002))) bagGrid = g;
      }
    } catch (_) {}
  }

  // 3) 멀티빔 실측이 존재하면(카탈리나 5m, 라구나·골든게이트 1~2m 등): DEM_all 배경으로 0~5m 연안·육지까지 단차 없이 합성
  if (bagGrid) {
    let bgFilled = false;
    try {
      const bgUrl = `https://gis.ngdc.noaa.gov/arcgis/rest/services/DEM_mosaics/DEM_all/ImageServer/exportImage?bbox=${f(b.w)},${f(b.s)},${f(b.e)},${f(b.n)}&bboxSR=4326&imageSR=4326&size=${bagGrid.cols},${bagGrid.rows}&format=tiff&pixelType=F32&noData=-99999&adjustAspectRatio=false&f=image`;
      const bgBuf = await getBuf(bgUrl, {}, 12000).catch(() => null);
      if (bgBuf && bgBuf.length >= 64 && (bgBuf[0] === 0x4d || bgBuf[0] === 0x49)) {
        const bgGrid = tiffToGrid(parseTiffF32(bgBuf), b, (v) => v <= -90000, { allowLand: true });
        if (bgGrid && bgGrid.z.length === bagGrid.z.length) {
          const bagMask = new Uint8Array(bagGrid.z.length);
          for (let i = 0; i < bagGrid.z.length; i++) {
            if (bagGrid.z[i] != null && bagGrid.z[i] < 0) bagMask[i] = 1;
            else if (bgGrid.z[i] != null) bagGrid.z[i] = bgGrid.z[i];
          }
          bagGrid._bagMask = bagMask;
          bgFilled = true;
        }
      }
    } catch (_) {}
    const cellM = Math.max(5, Math.round(Math.max(widthM / bagGrid.cols, heightM / bagGrid.rows)));
    return { src: 'noaa', res: cellM, hiRes: true, bag: true, bgFilled, bgHiRes, ar2: true, ar3: true, grid: bagGrid };
  }

  // 4) 멀티빔이 없는 해역은 DEM_all 고해상도(<=100m, CUDEM/LiDAR — 하와이·연안 등) 사용 (고정 targetM으로 인접 타일 해상도 완전 일치)
  if (demResM == null) return { coarse: true };
  if (!(demResM <= (opts.micro ? 35 : 100))) return { coarse: true };

  const targetM = opts.micro ? 10 : 28;
  const cols = Math.max(64, Math.min(maxDim, Math.round(widthM / targetM)));
  const rows = Math.max(64, Math.min(maxDim, Math.round(heightM / targetM)));
  const url = `https://gis.ngdc.noaa.gov/arcgis/rest/services/DEM_mosaics/DEM_all/ImageServer/exportImage?bbox=${f(b.w)},${f(b.s)},${f(b.e)},${f(b.n)}&bboxSR=4326&imageSR=4326&size=${cols},${rows}&format=tiff&pixelType=F32&noData=-99999&adjustAspectRatio=false&f=image`;
  const buf = await getBuf(url, {}, 18000);
  if (!buf || buf.length < 64 || (buf[0] !== 0x4d && buf[0] !== 0x49)) return null;
  const tiff = parseTiffF32(buf);
  const grid = tiffToGrid(tiff, b, (v) => v <= -90000, { allowLand: true });
  if (!grid) return null;
  if (grid.landOnly) return { src: 'noaa', res: Math.max(3, Math.round(Math.max(demResM, targetM))), hiRes: true, landOnly: true, ar2: true, ar3: true, grid };
  return { src: 'noaa', res: Math.max(3, Math.round(Math.max(demResM, targetM))), hiRes: true, ar2: true, ar3: true, grid };
}

// ── 격자 쌍선형 업샘플링 (150m/450m 격자를 ~40m 작업 격자로 세분화 — 위도 무관 고정 배수로 인접 타일 격자 위상 일치) ──
function upsampleGrid(g, targetM = 35, maxDim = 220) {
  const cellM = g.dla * 111320;
  if (!(cellM > targetM * 1.35) || g.rows < 2 || g.cols < 2) return g;
  const factor = Math.min(
    Math.ceil(cellM / targetM),
    Math.max(1, Math.floor((maxDim - 1) / Math.max(g.rows - 1, g.cols - 1)))
  );
  if (factor <= 1) return g;
  const R = (g.rows - 1) * factor + 1, C = (g.cols - 1) * factor + 1;
  const z = new Array(R * C);
  for (let r = 0; r < R; r++) {
    const fi = r / factor, i = Math.min(g.rows - 2, Math.floor(fi)), a = fi - i;
    for (let c = 0; c < C; c++) {
      const fj = c / factor, j = Math.min(g.cols - 2, Math.floor(fj)), b = fj - j;
      const q0 = g.z[i * g.cols + j], q1 = g.z[i * g.cols + j + 1], q2 = g.z[(i + 1) * g.cols + j], q3 = g.z[(i + 1) * g.cols + j + 1];
      if (q0 != null && q1 != null && q2 != null && q3 != null) {
        z[r * C + c] = q0 * (1 - a) * (1 - b) + q1 * (1 - a) * b + q2 * a * (1 - b) + q3 * a * b;
      } else {
        const w = [(1 - a) * (1 - b), (1 - a) * b, a * (1 - b), a * b], q = [q0, q1, q2, q3];
        let s = 0, sw = 0;
        for (let k = 0; k < 4; k++) if (q[k] != null) { s += q[k] * w[k]; sw += w[k]; }
        z[r * C + c] = sw > 0.35 ? s / sw : null;
      }
    }
  }
  return { la0: g.la0, lo0: g.lo0, dla: g.dla / factor, dlo: g.dlo / factor, rows: R, cols: C, z };
}

// ── 방안 2A: AWS Terrarium 육지 DEM (Z=12 모자이크, 타일 경계 밖 ±1.65km까지 위도 보정 포함 → 고위도 동서 경사도 완전 일치) ──
async function fetchTerrariumDem(x, y, tileBox, getBuf) {
  try {
    const t = tileBox(x, y), latMid = (t.s + t.n) / 2;
    const cosLat = Math.max(0.3, Math.cos(latMid * Math.PI / 180));
    const pLat = 0.015, pLon = pLat / cosLat;
    const b = { s: t.s - pLat, n: t.n + pLat, w: t.w - pLon, e: t.e + pLon };
    const z = 12, n = 2 ** z;
    const toX = (lo) => Math.floor(((lo + 180) % 360 + 360) % 360 / 360 * n);
    const toY = (la) => { const r = Math.max(-85, Math.min(85, la)) * Math.PI / 180; return Math.floor((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * n); };
    const x0 = toX(b.w), x1 = toX(b.e), y0 = toY(b.n), y1 = toY(b.s);
    const xs = x0 <= x1 ? Array.from({ length: x1 - x0 + 1 }, (_, i) => x0 + i) : [x0, x1];
    const jobs = [];
    for (let ty = y0; ty <= y1; ty++) for (const tx of xs) {
      if (ty < 0 || ty >= n) continue;
      jobs.push((async () => {
        const buf = await getBuf(`https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${tx}/${ty}.png`, {}, 9000);
        const png = parsePng(buf);
        if (png.bpp < 3) return null;
        const elev = new Float32Array(png.w * png.h);
        for (let i = 0; i < png.w * png.h; i++) {
          const o = i * png.bpp;
          elev[i] = png.data[o] * 256 + png.data[o + 1] + png.data[o + 2] / 256 - 32768;
        }
        return { w: png.w, h: png.h, box: tileBox(tx, ty, z), elev };
      })().catch(() => null));
    }
    const res = await Promise.all(jobs);
    const tiles = res.filter(Boolean);
    return tiles.length ? { tiles, partial: tiles.length < jobs.length } : null;
  } catch (_) { return null; }
}

function demAt(dem, lat, lon) {
  if (!dem) return null;
  const list = dem.tiles || [dem];
  for (let ti = 0; ti < list.length; ti++) {
    const t = list[ti], b = t.box;
    if (lat < b.s || lat > b.n || lon < b.w || lon > b.e) continue;
    const fx = (lon - b.w) / (b.e - b.w) * (t.w - 1);
    const fy = (b.n - lat) / (b.n - b.s) * (t.h - 1);
    const c = Math.max(0, Math.min(t.w - 2, Math.floor(fx)));
    const r = Math.max(0, Math.min(t.h - 2, Math.floor(fy)));
    const a = fx - c, d = fy - r, e = t.elev, W = t.w;
    return e[r * W + c] * (1 - a) * (1 - d) + e[r * W + c + 1] * a * (1 - d) + e[(r + 1) * W + c] * (1 - a) * d + e[(r + 1) * W + c + 1] * a * d;
  }
  return null;
}

// ── 방안 2B: OSM 해안 지형 태그 (절벽/바위 vs 해변/모래/갯벌 — 타일 밖 ±1.65km 위도 보정 포함) ──
async function fetchCoastTags(x, y, tileBox, redisPipeline, overpass) {
  const ck = `ctag:v3:${x}_${y}`;
  try { const [{ result }] = await redisPipeline([['GET', ck]]); if (result) return JSON.parse(result); } catch (_) {}
  const t = tileBox(x, y), latMid = (t.s + t.n) / 2;
  const cosLat = Math.max(0.3, Math.cos(latMid * Math.PI / 180));
  const pLat = 0.015, pLon = pLat / cosLat;
  const b = { s: t.s - pLat, n: t.n + pLat, w: t.w - pLon, e: t.e + pLon };
  const bb = `${b.s.toFixed(4)},${b.w.toFixed(4)},${b.n.toFixed(4)},${b.e.toFixed(4)}`;
  const q = `[out:json][timeout:10];(way["natural"~"^(cliff|bare_rock|beach|sand|shoal|mud)$"](${bb});rel["natural"~"^(beach|sand|shoal|mud)$"](${bb}););out geom qt 300;`;
  const steep = [], gentle = [];
  const q4 = (v) => Math.round(v * 1e4) / 1e4;
  try {
    const j = await overpass(q, 9000);
    const pushGeom = (geom, arr) => {
      if (!geom || !geom.length) return;
      const step = Math.max(1, Math.floor(geom.length / 20));
      for (let i = 0; i < geom.length; i += step) if (geom[i]) arr.push(q4(geom[i].lat), q4(geom[i].lon));
    };
    (j.elements || []).forEach(el => {
      const nat = el.tags && el.tags.natural;
      const dst = (nat === 'cliff' || nat === 'bare_rock') ? steep : gentle;
      if (el.geometry) pushGeom(el.geometry, dst);
      else if (el.members) el.members.forEach(m => m.geometry && pushGeom(m.geometry, dst));
    });
    const out = { s: steep.slice(0, 600), g: gentle.slice(0, 600) };
    try { await redisPipeline([['SET', ck, JSON.stringify(out), 'EX', String(180 * 86400)]]); } catch (_) {}
    return out;
  } catch (_) {
    return { s: [], g: [], _err: true }; // 실패 시 DEM 경사만으로 동작하되 단기 캐시 처리 가능하도록 표시
  }
}

// 각 해안선 조각별 직벽도 steepness ∈ [0, 1] 계산 (0 = 완만한 백사장, 1 = 수직 절벽)
function computeSegmentSteepness(segs, dem, tags, lat0) {
  const out = new Float32Array(segs.length).fill(0.45);
  if (!segs.length) return out;
  const kx = Math.cos(lat0 * Math.PI / 180) * 111320, ky = 111320;
  const stPts = (tags && tags.s) || [], gnPts = (tags && tags.g) || [];
  const nearTag = (arr, la, lo, maxM) => {
    for (let i = 0; i + 1 < arr.length; i += 2) {
      if (Math.hypot((arr[i + 1] - lo) * kx, (arr[i] - la) * ky) <= maxM) return true;
    }
    return false;
  };
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    const mla = (s[0] + s[2]) * 0.5, mlo = (s[1] + s[3]) * 0.5;
    const dx = (s[3] - s[1]) * kx, dy = (s[2] - s[0]) * ky, L = Math.hypot(dx, dy);
    let st = 0.45;
    if (dem && L > 0.5) {
      // OSM 해안선: 진행 방향 왼쪽(-dy, +dx)이 육지, 오른쪽(+dy, -dx)이 바다
      const nx = -dy / L, ny = dx / L;
      const e0 = demAt(dem, mla, mlo);
      if (e0 != null) {
        const eSea = demAt(dem, mla - (ny * 35) / ky, mlo - (nx * 35) / kx);
        const seaRef = eSea != null ? Math.max(0, Math.min(3, eSea)) : 0;
        let maxDeg = 0;
        // 30m DEM에서 직벽(문섬·섶섬·울릉도 등)은 해안선 픽셀 자체(dist=0)가 이미 수십 m로 솟아 있음 → dist+35m 기준 해수면 경사 계산
        for (const dist of [0, 35, 75, 130]) {
          const ed = dist === 0 ? e0 : demAt(dem, mla + (ny * dist) / ky, mlo + (nx * dist) / kx);
          if (ed != null && ed > seaRef) {
            const deg = Math.atan2(ed - seaRef, dist + 35) * 180 / Math.PI;
            if (deg > maxDeg) maxDeg = deg;
          }
        }
        // 4° 이하(완만한 백사장·평지) → 0.0 / 24° 이상(직벽·화산섬 급경사) → 1.0
        st = cl((maxDeg - 4) / 20);
      }
    }
    if (stPts.length && nearTag(stPts, mla, mlo, 130)) st = Math.max(st, 0.85);
    if (gnPts.length && nearTag(gnPts, mla, mlo, 150)) st = Math.min(st, 0.15);
    out[i] = st;
  }
  return out;
}

// 거리 변환(Chamfer)
function chamfer(D, R, C, ax, ay, V) {
  const ad = Math.hypot(ax, ay);
  for (let r = 0; r < R; r++) for (let c = 0; c < C; c++) {
    const i = r * C + c; let v = D[i];
    const tk = (j, w) => { if (D[j] + w < v) { v = D[j] + w; if (V) V[i] = V[j]; } };
    if (c > 0) tk(i - 1, ax);
    if (r > 0) { tk(i - C, ay); if (c > 0) tk(i - C - 1, ad); if (c < C - 1) tk(i - C + 1, ad); }
    D[i] = v;
  }
  for (let r = R - 1; r >= 0; r--) for (let c = C - 1; c >= 0; c--) {
    const i = r * C + c; let v = D[i];
    const tk = (j, w) => { if (D[j] + w < v) { v = D[j] + w; if (V) V[i] = V[j]; } };
    if (c < C - 1) tk(i + 1, ax);
    if (r < R - 1) { tk(i + C, ay); if (c < C - 1) tk(i + C + 1, ad); if (c > 0) tk(i + C - 1, ad); }
    D[i] = v;
  }
  return D;
}

// ── 방안 2C: 동적 연안 경사 보정 (거친 GMRT + 중해상도 KHOA 150m / EMODnet 115m 연안 0~180m) ──
function applyCoastalSlope(g, segs, steepArr, opts = {}) {
  if (!segs || !segs.length) return 0;
  const coarse = !!opts.coarse;
  const refineZone = opts.refineZone || 180; // KHOA/EMODnet 연안 보간 폭(m)
  const searchMax = coarse ? 1500 : (refineZone + 120);
  const lat0 = g.la0 + (g.rows - 1) * g.dla / 2;
  const kx = Math.cos(lat0 * Math.PI / 180) * 111320, ky = 111320;
  const S = segs.map(s => [(s[1] - g.lo0) * kx, (s[0] - g.la0) * ky, (s[3] - g.lo0) * kx, (s[2] - g.la0) * ky]);
  const B = coarse ? 250 : 120, NB = Math.ceil(searchMax / B);
  const bins = new Map(), key = (a, b) => a * 65536 + b;
  S.forEach((s, i) => {
    const n = Math.max(1, Math.ceil(Math.hypot(s[2] - s[0], s[3] - s[1]) / (B / 2)));
    for (let k = 0; k <= n; k++) {
      const kk = key(Math.floor((s[0] + (s[2] - s[0]) * k / n) / B), Math.floor((s[1] + (s[3] - s[1]) * k / n) / B));
      const L = bins.get(kk) || bins.set(kk, []).get(kk);
      if (L[L.length - 1] !== i) L.push(i);
    }
  });

  const R = g.rows, C = g.cols, N = R * C, ax = g.dlo * kx, ay = g.dla * ky;
  const D = new Float32Array(N).fill(Infinity);
  const SD = new Int8Array(N);
  const ST = new Float32Array(N).fill(0.45);
  for (let r = 0; r < R; r++) for (let c = 0; c < C; c++) {
    const px = c * ax, py = r * ay, bx = Math.floor(px / B), by = Math.floor(py / B);
    let best = Infinity, side = 0, perp = 0, bestIdx = -1;
    for (let ix = bx - NB; ix <= bx + NB; ix++) for (let iy = by - NB; iy <= by + NB; iy++) {
      const L = bins.get(key(ix, iy)); if (!L) continue;
      for (const i of L) {
        const s = S[i], dx = s[2] - s[0], dy = s[3] - s[1], L2 = dx * dx + dy * dy || 1;
        const tt = Math.max(0, Math.min(1, ((px - s[0]) * dx + (py - s[1]) * dy) / L2));
        const d = Math.hypot(px - s[0] - dx * tt, py - s[1] - dy * tt);
        const sd = dx * (py - s[1]) - dy * (px - s[0]), pp = Math.abs(sd) / Math.sqrt(L2);
        // [FIX] 꼭짓점에서 거리가 같으면 더 수직인 조각으로 판단(곶·방파제 뾰족한 꼭짓점에서 바다 쪽으로 가짜 육지 스파이크 방지)
        if (d < best - 0.5) { best = d; side = sd; perp = pp; bestIdx = i; }
        else if (Math.abs(d - best) <= 0.5 && pp > perp) { if (d < best) best = d; side = sd; perp = pp; bestIdx = i; }
      }
    }
    const idx = r * C + c;
    D[idx] = best; SD[idx] = side > 0 ? 1 : 0;
    if (bestIdx >= 0 && steepArr) ST[idx] = steepArr[bestIdx];
  }

  let changed = 0;
  if (!coarse) {
    // ── 중해상도(KHOA 150m / EMODnet 115m) 및 멀티빔(NOAA bag): 연안 0~refineZone(m)만 보간, 실측 멀티빔 픽셀(_bagMask)은 100% 보존 ──
    const band = Math.max(ax, ay) * 1.4;
    const bagMask = g._bagMask || null;
    const ZREF = new Float32Array(N).fill(NaN), DREF = new Float32Array(N).fill(Infinity);
    for (let i = 0; i < N; i++) {
      const v = g.z[i];
      if (bagMask) {
        // 멀티빔 모드: 실측 멀티빔 픽셀 자체를 기준 수심으로 삼아 안쪽 빈틈(0~10m)까지 매끄럽게 보간
        if (bagMask[i] && v != null && v < 0) { DREF[i] = 0; ZREF[i] = -v; }
      } else if (!SD[i] && v != null && v < 0 && D[i] >= refineZone && D[i] <= refineZone + band) {
        DREF[i] = 0; ZREF[i] = -v;
      }
    }
    chamfer(DREF, R, C, ax, ay, ZREF);
    for (let i = 0; i < N; i++) {
      if (bagMask && bagMask[i]) continue; // 실측 멀티빔 픽셀은 절대 건드리지 않음
      const d = D[i]; if (!(d < refineZone)) continue;
      const v = g.z[i];
      if (SD[i]) continue; // 육지 쪽은 기존 값 유지
      const zRef = ZREF[i];
      if (!Number.isFinite(zRef) || !(zRef > 0.5)) continue;
      const effZone = bagMask ? Math.max(25, Math.min(refineZone, d + (DREF[i] || 0))) : refineZone;
      const t = cl(d / effZone), s = ST[i];
      const curve = s >= 0.5 ? 1 - Math.pow(1 - t, 1 + (s - 0.5) * 3.6) : Math.pow(t, 1 + (0.5 - s) * 0.9);
      if (v == null || (v >= 0 && v < 0.8)) {
        g.z[i] = -Math.max(0.5, zRef * curve); changed++; continue;
      }
      if (v >= 0.8) continue; // 실제 지형 고도(+0.8m 이상 육지)는 절대 바다로 덮어쓰지 않음
      const orig = -v;
      const shaped = Math.max(0.5, zRef * curve);
      const blend = bagMask ? 1 : cl((1 - t) / 0.35);
      const nv = -(orig + (shaped - orig) * blend);
      if (Math.abs(nv - v) > 0.05) { g.z[i] = nv; changed++; }
    }
    return changed;
  }

  // ── 거친 자료(GMRT ~450m): 육지 경사 + OSM cliff/beach 태그 + 1km 내 깊은 바다 유무로 직벽/완만 동적 결정 ──
  chamfer(D, R, C, ax, ay, ST);
  const SHORE_W = 500, SHORE_W2 = 1400, NEAR_D = 10, WALL_D = 50, DEEP_D = 100, FAR0 = 1800, FAR1 = 2800;
  const taperW = (o) => SHORE_W + (SHORE_W2 - SHORE_W) * cl((o - 30) / 30);

  // 주변 1km 안 최대 수심 (깊은 바다가 있어야 직벽 형성 가능)
  const rc = Math.max(1, Math.round(1000 / ax)), rr = Math.max(1, Math.round(1000 / ay));
  const M0 = new Float32Array(N), M1 = new Float32Array(N), M = new Float32Array(N);
  for (let i = 0; i < N; i++) { const v = g.z[i]; M0[i] = v != null && v < 0 ? -v : 0; }
  for (let r = 0; r < R; r++) for (let c = 0; c < C; c++) { let m = 0; for (let k = Math.max(0, c - rc); k <= Math.min(C - 1, c + rc); k++) m = Math.max(m, M0[r * C + k]); M1[r * C + c] = m; }
  for (let c = 0; c < C; c++) for (let r = 0; r < R; r++) { let m = 0; for (let k = Math.max(0, r - rr); k <= Math.min(R - 1, r + rr); k++) m = Math.max(m, M1[k * C + c]); M[r * C + c] = m; }

  const OF = new Float32Array(N).fill(NaN), DF = new Float32Array(N).fill(Infinity), band = Math.max(ax, ay) * 1.3;
  for (let i = 0; i < N; i++) {
    const v = g.z[i]; if (SD[i] || v == null || v >= 0) continue;
    const o = -v, s = ST[i];
    const d10 = 25 + (1 - s) * 135; // 직벽 25m ~ 완만 160m
    const run = 40 + (1 - s) * 140; // 벽 경사 폭: 직벽 40m ~ 완만 180m
    const dw = d10 + run;
    if (D[i] >= dw && D[i] <= dw + band) { DF[i] = 0; OF[i] = o; }
  }
  chamfer(DF, R, C, ax, ay, OF);

  const dem = opts.dem || null;
  for (let i = 0; i < N; i++) {
    const v = g.z[i];
    let ev = null;
    // 육지 고도(Terrarium DEM >= +4m)가 확실한 내륙에서 거친 GMRT 오차로 음수(바다)가 남은 가짜 내륙 등고선 제거
    if (dem && v != null && v < 0) {
      const r = Math.floor(i / C), c = i - r * C;
      ev = demAt(dem, g.la0 + r * g.dla, g.lo0 + c * g.dlo);
      if (ev != null && ev >= 4) { g.z[i] = Math.max(2, Math.round(ev * 10) / 10); changed++; continue; }
    }
    const d = D[i]; if (!(d < FAR1)) continue;
    if (SD[i] && d < searchMax) {
      // 깊은 외해(-15m 이심·해안 120m 밖·육지 DEM 1.5m 미만)는 잘못된 OSM 해안선 조각이 있어도 절대 육지로 덮어쓰지 않음
      if (v == null || (v < 0 && (v >= -15 || d < 120 || (ev != null && ev >= 1.5)))) { g.z[i] = 2; changed++; }
      continue;
    }
    if (v == null || v >= 0) { if (d < SHORE_W) { g.z[i] = -Math.max(0.5, 10 * d / SHORE_W); changed++; } continue; }
    const o = -v, s = ST[i];
    // 완만(비치) 곡선: 모래 해변은 벽 없이 부드럽게 깊어짐
    const f0 = Math.min(1, d / taperW(o));
    const fBeach = Math.pow(f0, 1 + (1 - s) * 0.25);
    const zBeach = Math.max(0.5, o * (fBeach + (1 - fBeach) * cl((o - 70) / 50)));

    // 직벽/급경사 곡선: 육지 경사(s)가 클수록 해안선 바로 앞에서 10m → 50m로 급락
    const d10 = 25 + (1 - s) * 135;
    const run = 40 + (1 - s) * 140;
    const dw = d10 + run;
    let zWall;
    if (d <= d10) zWall = NEAR_D * Math.pow(d / d10, 0.85);
    else if (d <= dw) zWall = NEAR_D + (WALL_D - NEAR_D) * (d - d10) / run;
    else {
      const of = OF[i];
      zWall = o >= DEEP_D ? o : !(of < WALL_D) ? Math.max(WALL_D, o) : Math.max(WALL_D, WALL_D + (DEEP_D - WALL_D) * (o - of) / (DEEP_D - of));
      zWall = o + (zWall - o) * (1 - cl((d - FAR0) / (FAR1 - FAR0)));
    }
    // 실제 직벽 가중치 = (주변에 깊은 바다 존재) × (육지 경사·OSM 태그 직벽도)
    const deepW = cl((M[i] - 30) / 35);
    const wallW = deepW * cl((s - 0.22) / 0.58);
    const nv = -Math.max(0.5, zBeach + (zWall - zBeach) * wallW);
    if (Math.abs(nv - v) > 0.05) { g.z[i] = nv; changed++; }
  }
  return changed;
}

// ── 방안 3: Allen Coral Atlas 5m 리프 지형 WFS (열대·아열대 |lat|<=32°, 얕은 수심 0~15m + 드롭오프) ──
const ACA_CODE = {
  'Reef Crest': 1,
  'Inner Reef Flat': 2, 'Outer Reef Flat': 2, 'Terrestrial Reef Flat': 2,
  'Shallow Lagoon': 3,
  'Deep Lagoon': 4,
  'Back Reef Slope': 5,
  'Plateau': 6,
  'Sheltered Reef Slope': 7,
  'Reef Slope': 8
};

async function fetchAcaGeomorphic(x, y, tileBox, redisPipeline, getText) {
  const t = tileBox(x, y), latMid = (t.s + t.n) / 2;
  if (Math.abs(latMid) > 32) return []; // 산호초 위도대 밖은 생략
  const ck = `aca:v3:${x}_${y}`;
  try { const [{ result }] = await redisPipeline([['GET', ck]]); if (result) return JSON.parse(result); } catch (_) {}
  const cosLat = Math.max(0.5, Math.cos(latMid * Math.PI / 180));
  const pLat = 0.013, pLon = pLat / cosLat;
  const b = { s: t.s - pLat, n: t.n + pLat, w: t.w - pLon, e: t.e + pLon };
  const url = `https://allencoralatlas.org/geoserver/wfs?service=WFS&version=1.1.0&request=GetFeature&typeName=coral-atlas:geomorphic_data_verbose&outputFormat=application/json&srsName=EPSG:4326&bbox=${b.w.toFixed(4)},${b.s.toFixed(4)},${b.e.toFixed(4)},${b.n.toFixed(4)},EPSG:4326&maxFeatures=900`;
  try {
    const txt = await getText(url, {}, 14000);
    const j = JSON.parse(txt);
    const q5 = (v) => Math.round(v * 1e5) / 1e5;
    const simp = (ring) => {
      const out = [];
      for (let i = 0; i < ring.length; i++) {
        const p = ring[i], la = q5(p[1]), lo = q5(p[0]);
        const prev = out.length >= 2 ? [out[out.length - 2], out[out.length - 1]] : null;
        if (!prev || Math.abs(prev[0] - la) > 6e-5 || Math.abs(prev[1] - lo) > 6e-5) out.push(la, lo);
      }
      return out.length >= 6 ? out : null;
    };
    const polys = [];
    (j.features || []).forEach(f => {
      const code = ACA_CODE[f.properties && f.properties.class_name];
      if (!code || !f.geometry) return;
      const g = f.geometry;
      const mp = g.type === 'MultiPolygon' ? g.coordinates : g.type === 'Polygon' ? [g.coordinates] : [];
      mp.forEach(poly => {
        if (!poly || !poly[0]) return;
        const outer = simp(poly[0]);
        if (outer) polys.push([code, outer]);
      });
    });
    const out = polys.slice(0, 900);
    try { await redisPipeline([['SET', ck, JSON.stringify(out), 'EX', String(180 * 86400)]]); } catch (_) {}
    return out;
  } catch (_) {
    const errOut = []; errOut._err = true;
    return errOut;
  }
}

// ACA 5m 리프 지형 → 얕은 수심(0~15m) & 리프 외곽 드롭오프 월 보정 (미태깅 외곽 엣지 포함 일관 적용 + 부드러운 전이)
function applyAcaShallow(g, acaPolys) {
  if (!acaPolys || !acaPolys.length) return 0;
  const R = g.rows, C = g.cols, N = R * C;
  const lat0 = g.la0 + (R - 1) * g.dla / 2;
  const kx = Math.cos(lat0 * Math.PI / 180) * 111320, ky = 111320;
  const ax = g.dlo * kx, ay = g.dla * ky;

  // 각 격자 칸에 ACA 지형 코드 래스터화 (스캔라인)
  const cls = new Uint8Array(N);
  // 우선순위: 외곽 경사(7,8) < 플래토(6) < 백리프(5) < 라군(4,3) < 리프플랫(2) < 리프크레스트(1)
  const sorted = acaPolys.slice().sort((a, b) => b[0] - a[0]);
  for (let pi = 0; pi < sorted.length; pi++) {
    const [code, flat] = sorted[pi];
    const m = flat.length >> 1; if (m < 3) continue;
    let s0 = 90, n0 = -90;
    for (let k = 0; k < flat.length; k += 2) { if (flat[k] < s0) s0 = flat[k]; if (flat[k] > n0) n0 = flat[k]; }
    const r0 = Math.max(0, Math.floor((s0 - g.la0) / g.dla));
    const r1 = Math.min(R - 1, Math.ceil((n0 - g.la0) / g.dla));
    for (let r = r0; r <= r1; r++) {
      const la = g.la0 + r * g.dla, xs = [];
      for (let i = 0, j = m - 1; i < m; j = i++) {
        const y1 = flat[i * 2], x1 = flat[i * 2 + 1], y2 = flat[j * 2], x2 = flat[j * 2 + 1];
        if ((y1 > la) !== (y2 > la)) xs.push(x1 + (la - y1) / (y2 - y1) * (x2 - x1));
      }
      if (xs.length < 2) continue;
      xs.sort((a, b) => a - b);
      for (let xi = 0; xi + 1 < xs.length; xi += 2) {
        const c0 = Math.max(0, Math.ceil((xs[xi] - g.lo0) / g.dlo));
        const c1 = Math.min(C - 1, Math.floor((xs[xi + 1] - g.lo0) / g.dlo));
        for (let c = c0; c <= c1; c++) cls[r * C + c] = code;
      }
    }
  }

  // 리프 플랫/크레스트(1,2) 경계 거리(DFlat) + 육지(z>=0) 거리(DLand) → 리프의 '바다 쪽'과 '해변(안쪽) 사이 틈'을 360° 방향 무관하게 정확 구분
  const DLand = new Float32Array(N).fill(Infinity);
  let hasLand = false;
  for (let i = 0; i < N; i++) { const v = g.z[i]; if (v == null || v >= 0) { DLand[i] = 0; hasLand = true; } }
  if (hasLand) chamfer(DLand, R, C, ax, ay);

  const DFlat = new Float32Array(N).fill(Infinity);
  const FlatDLand = new Float32Array(N).fill(0);
  let hasFlat = false;
  for (let i = 0; i < N; i++) {
    if (cls[i] === 1 || cls[i] === 2) { DFlat[i] = 0; FlatDLand[i] = hasLand ? DLand[i] : 0; hasFlat = true; }
  }
  if (hasFlat) chamfer(DFlat, R, C, ax, ay, FlatDLand);

  const rc = Math.max(1, Math.round(900 / ax)), rr = Math.max(1, Math.round(900 / ay));
  const M0 = new Float32Array(N), M1 = new Float32Array(N), M = new Float32Array(N);
  for (let i = 0; i < N; i++) { const v = g.z[i]; M0[i] = v != null && v < 0 ? -v : 0; }
  for (let r = 0; r < R; r++) for (let c = 0; c < C; c++) { let m = 0; for (let k = Math.max(0, c - rc); k <= Math.min(C - 1, c + rc); k++) m = Math.max(m, M0[r * C + k]); M1[r * C + c] = m; }
  for (let c = 0; c < C; c++) for (let r = 0; r < R; r++) { let m = 0; for (let k = Math.max(0, r - rr); k <= Math.min(R - 1, r + rr); k++) m = Math.max(m, M1[k * C + c]); M[r * C + c] = m; }

  let changed = 0;
  for (let i = 0; i < N; i++) {
    const v = g.z[i]; if (v == null || v >= 0) continue; // 육지는 유지
    const code = cls[i], cur = -v;
    const isSeaward = !hasLand || (DLand[i] > FlatDLand[i] + 15);
    let nv = cur;
    if (code === 1) nv = Math.min(Math.max(cur, 1.1), 1.2); // Reef Crest (~1.1m, 1m 채움 누락 구멍 방지)
    else if (code === 2) nv = Math.min(Math.max(cur, 1.2), 1.8); // Reef Flat (~1.2~1.8m, 2m 점선 안쪽 산호 평탄대)
    else if (code === 3) nv = cur > 6 ? 4.0 : Math.min(Math.max(cur, 1.5), 4.5); // Shallow Lagoon (~3~5m)
    else if (code === 4) nv = cur > 16 ? 10.0 : cur; // Deep Lagoon (~8~12m)
    else if (code === 5) nv = cur > 15 ? 7.5 : cur; // Back Reef Slope (~5~12m)
    else if (code === 6) nv = cur > 22 ? 14.0 : cur; // Plateau (~10~18m)
    else if (!code && hasFlat && !isSeaward && DFlat[i] > 0 && DFlat[i] <= 120) {
      // 리프 플랫과 해변 사이의 얕은 조간대 틈: 절대 깊어지지 않고 1.1~1.5m 유지
      nv = Math.min(Math.max(cur, 1.1), 1.5);
    } else if (code === 8 && isSeaward) { // Reef Slope (Outer drop-off): 급경사 리프 월 (2.5m → 34m)
      const d = hasFlat && Number.isFinite(DFlat[i]) ? DFlat[i] : 50;
      const target = 2.5 + 31.5 * cl(d / 95);
      nv = Math.max(cur, target);
    } else if ((code === 7 && isSeaward) || (hasFlat && !code && isSeaward && DFlat[i] > 0 && DFlat[i] <= 240 && M[i] >= 25)) {
      // [FIX] Sheltered Reef Slope(7) 또는 ACA가 슬로프를 누락한 리프 외곽(예: 모알보알 카사이 포인트):
      //       리프 플랫의 '바다 쪽' 경계 바깥에서만 일관된 드롭오프 월을 생성하고 130~240m에서 원래 GMRT와 부드럽게 연결 → 타일 경계 단차 제거!
      const d = hasFlat && Number.isFinite(DFlat[i]) ? DFlat[i] : 60;
      const deepK = cl((M[i] - 20) / 30);
      const wall = 2.2 + 25.8 * cl(d / 115); // 15m→5.5m, 35m→10m, 80m→20m, 115m→28m
      const fade = code === 7 ? 1 : (d <= 130 ? 1 : 1 - cl((d - 130) / 110));
      const target = cur + (Math.max(cur, wall) - cur) * deepK * fade;
      nv = Math.max(cur, target);
    } else continue;
    if (Math.abs(-nv - v) > 0.05) { g.z[i] = -nv; changed++; }
  }

  // 리프 외곽 드롭오프 구간(리프 플랫 바깥 320m 이내) 2회 부드럽게 다듬기 → 각진 다각형 지그재그 제거
  if (hasFlat) {
    for (let pass = 0; pass < 2; pass++) {
      const src = g.z.slice();
      for (let r = 1; r < R - 1; r++) for (let c = 1; c < C - 1; c++) {
        const i = r * C + c;
        if (cls[i] === 1 || cls[i] === 2) continue;
        if (hasLand && DLand[i] <= FlatDLand[i] + 15) continue;
        if (!(DFlat[i] > 0 && DFlat[i] <= 320)) continue;
        const v0 = src[i]; if (v0 == null || v0 >= -2.2) continue;
        let sum = v0 * 4, w = 4;
        for (const [dr, dc, wt] of [[-1, 0, 1], [1, 0, 1], [0, -1, 1], [0, 1, 1]]) {
          const j = (r + dr) * C + (c + dc), vj = src[j];
          if (vj != null && vj < -1.0 && cls[j] !== 1 && cls[j] !== 2) { sum += vj * wt; w += wt; }
        }
        g.z[i] = sum / w;
      }
    }
  }
  return changed;
}

module.exports = {
  parsePng, parseTiffF32, fromEmodnetWcs, fromNoaaHiRes,
  upsampleGrid, fetchTerrariumDem, demAt, fetchCoastTags,
  computeSegmentSteepness, applyCoastalSlope,
  fetchAcaGeomorphic, applyAcaShallow
};
