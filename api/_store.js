// [ADD] 다이빙샵·정점 등록 데이터 저장소(Upstash Redis) 공용 도우미.
// 키
//   shops:v1    해시 { 샵id: JSON }        승인된 샵(사이트에 보이는 원본)
//   shopreq:v1  해시 { 요청id: JSON }      승인 대기(새 등록 'n…', 수정 'e{샵id}')
//   shoptok:v1  해시 { 링크해시: 's:샵id' | 'r:요청id' }  수정 전용 링크(원문은 저장 안 하고 해시만)
//   shops:seq   새 샵 번호
//   spots:extra 해시 { 정점번호: JSON }    승인된 사용자 등록 정점(구글 시트 정점에 더해져요)
//   spotreq:v1  해시 { 요청id: JSON }      정점 등록 대기
const crypto = require('crypto');
const { redisPipeline } = require('./_redis');

const K = { reports: 'shoprep:v1', shops: 'shops:v1', req: 'shopreq:v1', tok: 'shoptok:v1', seq: 'shops:seq', spots: 'spots:extra', spotreq: 'spotreq:v1' };
// [ADD] 코드에 넣어 둔 기본 포인트(구글 시트에 없어도 보임). 시트에 같은 번호가 생기면 시트 쪽이 우선.
//   서울시 한강 수질 자동측정소 4곳 - 좌표는 하천 하류 대략 위치
const BUILTIN_SPOTS = [
  { no: 265, country: 'South Korea', name: '한강 선유 관측지점', label: '선유', lat: 37.5438, lon: 126.8975, network: 'River/Seoul' },
  { no: 266, country: 'South Korea', name: '안양천 관측지점', label: '안양천', lat: 37.5360, lon: 126.8830, network: 'River/Seoul' },
  { no: 267, country: 'South Korea', name: '중랑천 관측지점', label: '중랑천', lat: 37.5440, lon: 127.0230, network: 'River/Seoul' },
  { no: 268, country: 'South Korea', name: '탄천 관측지점', label: '탄천', lat: 37.5150, lon: 127.0710, network: 'River/Seoul' }
];
const SEED_CA_KEY = 'spots:seed:ca_dive_v1';
const SEED_CA_SPOTS = [
  { country: 'United States', region: 'Central Coast', name: 'Target Rock (Morro Bay)', label: 'Target Rock', lat: 35.3696, lon: -120.8648, network: 'NOAA/SCCOOS', depth: true,
    names: { en: 'Target Rock (Morro Bay)', ko: '타겟 록 (모로베이)', es: 'Target Rock (Morro Bay)', zh: '塔吉特岩（莫羅灣）', ja: 'ターゲット・ロック（モロベイ）' } },
  { country: 'United States', region: 'Central Coast', name: "Spooner's Cove (Montaña de Oro)", label: "Spooner's Cove", lat: 35.2747, lon: -120.8902, network: 'NOAA/SCCOOS', depth: true,
    names: { en: "Spooner's Cove (Montaña de Oro)", ko: '스푸너스 코브 (몬타냐 데 오로)', es: "Spooner's Cove (Montaña de Oro)", zh: '斯普納灣（蒙塔尼亞德奧羅）', ja: 'スプーナーズ・コーブ（モンターニャ・デ・オロ）' } },
  { country: 'United States', region: 'Central Coast', name: 'Shell Beach (Pismo Beach)', label: 'Shell Beach', lat: 35.1526, lon: -120.6656, network: 'NOAA/SCCOOS', depth: true,
    names: { en: 'Shell Beach (Pismo Beach)', ko: '쉘 비치 (피스모 비치)', es: 'Shell Beach (Pismo Beach)', zh: '貝殼海灘（皮斯莫海灘）', ja: 'シェル・ビーチ（ピズモ・ビーチ）' } },
  { country: 'United States', region: 'Santa Barbara', name: 'Refugio State Beach (Santa Barbara)', label: 'Refugio Beach', lat: 34.4608, lon: -120.0704, network: 'NOAA/SCCOOS', depth: true,
    names: { en: 'Refugio State Beach (Santa Barbara)', ko: '레푸지오 비치 (산타바바라)', es: 'Playa Estatal Refugio (Santa Bárbara)', zh: '雷富希奧州立海灘（聖巴巴拉）', ja: 'レフヒオ・ステートビーチ（サンタバーバラ）' } },
  { country: 'United States', region: 'Santa Barbara', name: 'Tajiguas Beach (Santa Barbara)', label: 'Tajiguas', lat: 34.4616, lon: -120.1000, network: 'NOAA/SCCOOS', depth: true,
    names: { en: 'Tajiguas Beach (Santa Barbara)', ko: '타히구아스 비치 (산타바바라)', es: 'Playa Tajiguas (Santa Bárbara)', zh: '塔希瓜斯海灘（聖巴巴拉）', ja: 'タヒグアス・ビーチ（サンタバーバラ）' } },
  { country: 'United States', region: 'Channel Islands', name: 'Santa Cruz Island (Channel Islands)', label: 'Santa Cruz Is.', lat: 34.0496, lon: -119.5535, network: 'NOAA/SCCOOS', depth: true,
    names: { en: 'Santa Cruz Island (Channel Islands)', ko: '산타크루즈 섬 (채널 아일랜즈)', es: 'Isla Santa Cruz (Islas del Canal)', zh: '聖克魯斯島（海峽群島）', ja: 'サンタクルーズ島（チャネル・アイランズ）' } },
  { country: 'United States', region: 'Channel Islands', name: 'Santa Rosa Island (Channel Islands)', label: 'Santa Rosa Is.', lat: 33.9985, lon: -120.0320, network: 'NOAA/SCCOOS', depth: true,
    names: { en: 'Santa Rosa Island (Channel Islands)', ko: '산타로사 섬 (채널 아일랜즈)', es: 'Isla Santa Rosa (Islas del Canal)', zh: '聖羅莎島（海峽群島）', ja: 'サンタローザ島（チャネル・アイランズ）' } },
  { country: 'United States', region: 'Channel Islands', name: 'San Miguel Island (Channel Islands)', label: 'San Miguel Is.', lat: 34.0510, lon: -120.3525, network: 'NOAA/SCCOOS', depth: true,
    names: { en: 'San Miguel Island (Channel Islands)', ko: '산미겔 섬 (채널 아일랜즈)', es: 'Isla San Miguel (Islas del Canal)', zh: '聖米格爾島（海峽群島）', ja: 'サンミゲル島（チャネル・アイランズ）' } },
  { country: 'United States', region: 'Malibu', name: 'Leo Carrillo State Beach (Malibu)', label: 'Leo Carrillo', lat: 34.0432, lon: -118.9388, network: 'NOAA/SCCOOS', depth: true,
    names: { en: 'Leo Carrillo State Beach (Malibu)', ko: '레오 카리요 비치 (말리부)', es: 'Playa Estatal Leo Carrillo (Malibú)', zh: '利奧·卡里略州立海灘（馬里布）', ja: 'レオ・カリーリョ・ステートビーチ（マリブ）' } },
  { country: 'United States', region: 'Malibu', name: 'Point Dume (Malibu)', label: 'Point Dume', lat: 34.0005, lon: -118.8058, network: 'NOAA/SCCOOS', depth: true,
    names: { en: 'Point Dume (Malibu)', ko: '포인트 듐 (말리부)', es: 'Point Dume (Malibú)', zh: '杜姆岬（馬里布）', ja: 'ポイント・デューム（マリブ）' } },
  { country: 'United States', region: 'San Diego', name: 'Point Loma Kelp Forest (San Diego)', label: 'Point Loma', lat: 32.7140, lon: -117.2630, network: 'NOAA/SCCOOS', depth: true,
    names: { en: 'Point Loma Kelp Forest (San Diego)', ko: '포인트 로마 켈프 숲 (샌디에이고)', es: 'Bosque de Kelp Point Loma (San Diego)', zh: '洛馬角巨藻林（聖地牙哥）', ja: 'ポイント・ロマ・ケルプフォレスト（サンディエゴ）' } },
  { country: 'Mexico', region: 'Baja California', name: 'Coronado Islands (Baja California)', label: 'Coronado Is.', lat: 32.4090, lon: -117.2450, network: 'Beach/local', depth: true,
    names: { en: 'Coronado Islands (Baja California)', ko: '코로나도 제도 (바하 캘리포니아)', es: 'Islas Coronado (Baja California)', zh: '科羅納多群島（下加利福尼亞）', ja: 'コロナド諸島（バハ・カリフォルニア）' } },
  { country: 'Mexico', region: 'Baja California', name: 'Punta Banda / La Bufadora (Ensenada)', label: 'Punta Banda', lat: 31.7245, lon: -116.7175, network: 'Beach/local', depth: true,
    names: { en: 'Punta Banda / La Bufadora (Ensenada)', ko: '푼타 반다 · 라 부파도라 (엔세나다)', es: 'Punta Banda / La Bufadora (Ensenada)', zh: '蓬塔班達 / 噴水岩（恩塞納達）', ja: 'プンタ・バンダ／ラ・ブファドーラ（エンセナダ）' } }
];
// (아래 STATION_SHEET는 관리 페이지로 옮기기 전까지만 읽어요)
const STATION_SHEET = 'https://docs.google.com/spreadsheets/d/e/2PACX-1vSN3HofGgc9HEUOIag-2EQpPnpJ9gZi2DTXLvu1t9LP3WAeAe-IYIFmJ6H_buloREnhfLsbWWRN9S9j/pub?output=csv';

async function R(...cmds) {
  const out = await redisPipeline(cmds);
  out.forEach(x => { if (x && x.error) throw new Error('Redis: ' + x.error); });
  return out.map(x => x.result);
}
async function hgetallJSON(key) {
  const [arr] = await R(['HGETALL', key]);
  const o = {};
  if (Array.isArray(arr)) for (let i = 0; i < arr.length; i += 2) { try { o[arr[i]] = JSON.parse(arr[i + 1]); } catch (_) {} }
  return o;
}

// ── 입력 정리(시트·폼·관리자 어디서 와도 같은 규칙) ──
const str = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n);
const httpsUrl = (v) => { v = str(v, 300); return /^https:\/\/[^\s"'<>]+$/i.test(v) ? v : ''; };
const phone = (v) => { const s = str(v, 40).replace(/[^\d+]/g, ''); return /^\+?\d{6,16}$/.test(s) ? s : ''; };
function instagram(v) {
  v = str(v, 300); if (!v) return '';
  if (/^https:\/\//i.test(v)) return httpsUrl(v);
  const h = v.replace(/^@/, ''); return /^[\w.]{1,30}$/.test(h) ? `https://www.instagram.com/${h}` : '';
}
function whatsapp(v) {
  v = str(v, 300); if (!v) return '';
  if (/^https:\/\//i.test(v)) return httpsUrl(v);
  const n = v.replace(/\D/g, ''); return n.length >= 6 ? `https://wa.me/${n}` : '';
}
const email = (v) => { v = str(v, 120).toLowerCase(); return /^[^\s@<>"']+@[^\s@<>"']+\.[a-z]{2,}$/.test(v) ? v : ''; };
// [CHANGE] 샵 하나당 포인트: 다이브샵 20곳, 리브어보드 40곳. 언어는 5개까지
const MAX_SPOTS = 20, MAX_SPOTS_LIVEABOARD = 40, MAX_LANGS = 5;
const shopType = (v) => { v = String(v || '').toLowerCase(); return ['liveaboard', 'pool', 'cenote'].includes(v) ? v : 'shop'; }; // [ADD] pool = 다이빙 풀장, cenote = 세노테·동굴
const isFixedSite = (type) => { const t = shopType(type); return t === 'pool' || t === 'cenote'; }; // 내륙 고정 수심·수온 장소(풀장·세노테/동굴)
const maxSpotsFor = (type) => shopType(type) === 'liveaboard' ? MAX_SPOTS_LIVEABOARD : isFixedSite(type) ? 0 : MAX_SPOTS;
const spotList = (v, max = MAX_SPOTS) => [...new Set((Array.isArray(v) ? v : String(v || '').split(/[;,\s]+/)).map(Number).filter(n => Number.isInteger(n) && n > 0 && n < 100000))].slice(0, max);
// [ADD] 요금제: trial = 무료(제한, 1년 뒤 종료) · friend = 무료(지인, 기간 없음) · paid = 유료. 예전 'free'는 지인으로 봄
const planOf = (v) => { v = String(v || '').toLowerCase(); return /^paid|^유료/.test(v) ? 'paid' : /^trial|제한|체험/.test(v) ? 'trial' : /^friend|^free|지인|^무료/.test(v) ? 'friend' : 'trial'; };
// [ADD] 약관 버전(terms/index.html과 같게). 바꾸면 기존 샵은 다음 수정 때 다시 동의
const TERMS_VERSION = '2026-10-03';
// [ADD] 유료화는 2028-01-01부터. 그 전 무료(제한)는 2027-12-31까지, 이후엔 1년
const PAID_START = '2028-01-01';
const defaultExpires = (plan) => plan === 'friend' ? '' : plan === 'paid' ? plusYear()
  : (new Date().toISOString().slice(0, 10) < PAID_START ? '2027-12-31' : plusYear());
const PLAN_KO = { trial: '무료(제한)', friend: '무료(지인)', paid: '유료' };
const plusYear = (from) => { const d = from ? new Date(from) : new Date(); d.setUTCFullYear(d.getUTCFullYear() + 1); return d.toISOString().slice(0, 10); };
const dateStr = (v) => { v = str(v, 10); return /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : ''; };

// [ADD] 가능한 언어: "ko,en,ja" 코드로 저장(5개까지). 예전 글자 입력("한국어 · English")은 그대로 둠
function langList(v) {
  v = str(v, 60);
  const codes = v.toLowerCase().split(/[,\s]+/).filter(Boolean);
  if (codes.length && codes.every(c => /^[a-z]{2,3}$/.test(c))) return [...new Set(codes)].slice(0, MAX_LANGS).join(',');
  return str(v, 40);
}

// 샵이 직접 고칠 수 있는 칸
function shopFields(b) {
  b = b || {};
  const type = shopType(b.type);
  return {
    name: str(b.name, 60), type, spots: spotList(b.spots, maxSpotsFor(type)),
    phone: phone(b.phone), kakao: httpsUrl(b.kakao), whatsapp: whatsapp(b.whatsapp),
    instagram: instagram(b.instagram), web: httpsUrl(b.web),
    address: str(b.address, 160), lang: langList(b.lang), note: str(b.note, 120),
    ...(isFixedSite(type) ? poolFields(b) : locFields(b)) // [ADD] 샵·리브어보드도 위치(있으면) 저장
  };
}
// [ADD] 풀장·세노테/동굴 칸: 위치(지도 핀) · 최대 수심 · 수온 · 실내/실외/계절 · 용도 · 입장 방식 · 운영시간 · 가격
const POOL_USES = ['scuba', 'free', 'edu', 'photo', 'cave'];
function poolFields(b) {
  const num = (v, lo, hi, d) => { const n = parseFloat(v); return Number.isFinite(n) && n >= lo && n <= hi ? +n.toFixed(d) : null; };
  const lat = num(b.lat, -90, 90, 5), lon = num(b.lon, -180, 180, 5);
  const uses = (Array.isArray(b.uses) ? b.uses : String(b.uses || '').split(/[,\s]+/)).map(x => String(x).toLowerCase()).filter(x => POOL_USES.includes(x));
  return { lat, lon, depthMax: num(b.depthMax, 0.5, 200, 1), waterTemp: num(b.waterTemp, 5, 40, 1),
    env: ['in', 'out', 'season'].includes(b.env) ? b.env : '', uses: [...new Set(uses)].join(','),
    entry: ['open', 'shop'].includes(b.entry) ? b.entry : '', hours: str(b.hours, 120), price: str(b.price, 80) };
}
// 샵·리브어보드 위치(선택)
function locFields(b) { const la = parseFloat(b.lat), lo = parseFloat(b.lon); return Number.isFinite(la) && Number.isFinite(lo) && Math.abs(la) <= 90 && Math.abs(lo) <= 180 ? { lat: +la.toFixed(5), lon: +lo.toFixed(5) } : {}; }
// 등록 가능한지: 이름 + (풀장·세노테는 위치, 샵·리브어보드는 포인트 하나 이상)
const shopValid = (f) => !!(f && f.name && (isFixedSite(f.type) ? f.lat != null && f.lon != null : f.spots && f.spots.length));
const hasContact = (f) => !!(f.phone || f.kakao || f.whatsapp || f.instagram || f.web);

// 사이트에 보내는 칸(이메일·링크해시 등은 절대 안 보냄)
function publicShop(s) {
  return { id: String(s.id), type: shopType(s.type), spots: s.spots || [], name: s.name, phone: s.phone || '', kakao: s.kakao || '', whatsapp: s.whatsapp || '',
    instagram: s.instagram || '', web: s.web || '', address: s.address || '', lang: s.lang || '', note: s.note || '',
    paid: s.plan === 'paid', checked: s.checked || '',
    ...(s.lat != null && s.lon != null ? { lat: s.lat, lon: s.lon } : {}), // [ADD] 샵·리브어보드 위치(있으면)
    ...(isFixedSite(s.type) ? { lat: s.lat, lon: s.lon, depthMax: s.depthMax ?? null, waterTemp: s.waterTemp ?? null, env: s.env || '', uses: s.uses || '', entry: s.entry || '', hours: s.hours || '', price: s.price || '' } : {}) };
}
// 만료일: 그 날짜가 지구 어디선가 아직 그날이면 보임(UTC-12 기준 오늘)
const todayLoose = () => new Date(Date.now() - 12 * 3600e3).toISOString().slice(0, 10);
const isLive = (s) => s && s.show !== false && !(s.expires && s.expires < todayLoose());

// 수정 전용 링크: 원문은 한 번만 보여주고 서버엔 해시만 저장
const sha = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
function newToken() { const token = crypto.randomBytes(24).toString('base64url'); return { token, hash: sha(token) }; }
const editUrl = (base, token) => `${base}/shop/#t=${token}`;

// 정점 칸
// [ADD] 바다 쪽 방향(°, 북=0). 비우면 해안선으로 자동 계산
function faceOf(v) { if (v === '' || v == null) return null; const n = +v; return Number.isFinite(n) ? Math.round(((n % 360) + 360) % 360) : null; }
// [ADD] 포인트 현지 지형(수심 지도 보완): 상단 수심·바닥 수심·수평 거리·적용 반경(m). 바닥 수심이 없으면 안 씀
const numIn = (v, lo, hi) => { if (v === '' || v == null) return null; const n = +v; return Number.isFinite(n) && n >= lo && n <= hi ? +n.toFixed(1) : null; };
// [ADD] 방향별 경사: pDir = 완만한 쪽이 바라보는 방향(°, 북=0, 해안선의 바다 쪽 법선 기준), pSpan = 완만한 범위(°), pRun2 = 나머지(가파른) 쪽 수평 거리 m
// [CHANGE] 현지 지형(수심 보정) = 시작 수심 + 방향 구간 목록 + 그 밖 방향.
//  구간: 시작각°~끝각°(시계방향, 북=0·동=90, "해안에서 바다를 바라보는 방향"), 경사각°(수평 대비, 45°면 1m 나아갈 때 1m 깊어짐), 도달 수심 m
//  그 밖 방향(pElse): 경사각·도달 수심. 비우면 원래 자료 그대로. 예전 형식(pMax·pRun·pDir…)은 읽을 때 같은 모양으로 바꿔요.
const mod360 = (v) => ((Math.round(v) % 360) + 360) % 360;
const slopeDeg = (top, max, run) => +(Math.atan((max - top) / Math.max(1, run)) * 180 / Math.PI).toFixed(1);
function normProf(o) {
  o = o || {}; const top = numIn(o.pTop, 0, 100);
  let secs = [], els = null;
  const sec1 = (x) => { x = x || {}; const a0 = numIn(x.a0, 0, 360), a1 = numIn(x.a1, 0, 360), deg = numIn(x.deg, 5, 89), max = numIn(x.max, 1, 300); return a0 == null || a1 == null || deg == null || max == null ? null : { a0: mod360(a0), a1: a1 === 360 && a0 === 0 ? 360 : mod360(a1), deg, max }; };
  if (o.pSec !== undefined || o.pElse !== undefined) {
    secs = (Array.isArray(o.pSec) ? o.pSec : []).map(sec1).filter(Boolean).slice(0, 8);
    const e = o.pElse && typeof o.pElse === 'object' ? { deg: numIn(o.pElse.deg, 5, 89), max: numIn(o.pElse.max, 1, 300) } : null; els = e && e.deg != null && e.max != null ? e : null;
  } else { // 예전 형식 → 같은 모양
    const mx = numIn(o.pMax, 1, 300); if (mx == null) return null; const t = numIn(o.pTop, 0, 100) ?? 2, run = numIn(o.pRun, 1, 2000) ?? 10, d = numIn(o.pDir, 0, 360);
    if (d == null) els = { deg: Math.min(89, Math.max(5, slopeDeg(t, mx, run))), max: mx };
    else { const sp = numIn(o.pSpan, 20, 340) ?? 90, run2 = numIn(o.pRun2, 1, 2000) ?? 5; secs = [{ a0: mod360(d - sp / 2), a1: mod360(d + sp / 2), deg: Math.min(89, Math.max(5, slopeDeg(t, mx, run))), max: mx }]; els = { deg: Math.min(89, Math.max(5, slopeDeg(t, mx, run2))), max: mx }; }
    return { top: t, r: numIn(o.pR, 50, 3000) ?? 250, secs, els };
  }
  if (!secs.length && !els) return null;
  return { top: top ?? 0, r: numIn(o.pR, 50, 3000) ?? 250, secs, els };
}
function profOf(b) { const n = normProf(b), L = { pOff: (b.pOff === true || /^(y|yes|true|1)$/i.test(String(b.pOff == null ? '' : b.pOff))) ? true : null, pMax: null, pRun: null, pDir: null, pSpan: null, pRun2: null };
  return n ? { ...L, pTop: n.top, pR: n.r, pSec: n.secs, pElse: n.els } : { ...L, pTop: null, pR: null, pSec: null, pElse: null }; }
// [ADD] 언어별 이름 { en, ko, es, zh, ja } (비어 있는 칸은 빼요) · namesAuto: 자동 번역으로 채운 칸(true)
const NAME_LANGS = ['en', 'ko', 'es', 'zh', 'ja'];
function namesOf(o) { const n = {}, a = {}; const src = (o && o.names) || {}, sa = (o && o.namesAuto) || {};
  NAME_LANGS.forEach(l => { const v = str(src[l], 80); if (v) { n[l] = v; a[l] = !!sa[l]; } }); return { names: n, namesAuto: a }; }
function spotFields(b) {
  b = b || {};
  const lat = +b.lat, lon = +b.lon;
  return {
    ...namesOf(b),
    face: faceOf(b.face), // [ADD] 바다 쪽 방향(바람 종목 오프쇼어 판단)
    ...profOf(b),
    name: str(b.name, 80), label: str(b.label, 30) || str(b.name, 30), country: str(b.country, 40), region: str(b.region, 40), // [ADD] region: 지역(도시·섬) 이름 - 지역 페이지 묶음
    lat: Number.isFinite(lat) && Math.abs(lat) <= 90 ? +lat.toFixed(5) : null,
    lon: Number.isFinite(lon) && Math.abs(lon) <= 180 ? +lon.toFixed(5) : null,
    note: str(b.note, 300)
  };
}

function parseCsv(text) {
  const rows = []; let row = [], cur = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; }
    else if (ch === '"') q = true;
    else if (ch === ',') { row.push(cur); cur = ''; }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; row.push(cur); rows.push(row); row = []; cur = ''; }
    else cur += ch;
  }
  if (cur || row.length) { row.push(cur); rows.push(row); }
  return rows.filter(r => r.some(c => c.trim()));
}
function csvObjects(text) {
  const [head, ...rows] = parseCsv(text || '');
  if (!head) return [];
  const keys = head.map(h => h.trim().toLowerCase());
  return rows.map(r => Object.fromEntries(keys.map((k, i) => [k, (r[i] || '').trim()])));
}
async function getText(url, ms) {
  const c = new AbortController(); const tm = setTimeout(() => c.abort(), ms || 10000);
  try { const r = await fetch(url, { signal: c.signal, redirect: 'follow' }); if (!r.ok) return null; return await r.text(); }
  catch (_) { return null; } finally { clearTimeout(tm); }
}
// 구글 시트 정점 중 가장 큰 번호(새 정점 번호를 겹치지 않게)
// ───────── [ADD] 전체 포인트 목록(관리 페이지에서 직접 관리) ─────────
//  spots:migrated 가 있으면 → Redis spots:extra 해시 하나가 전체 목록(구글 시트 안 씀)
//  없으면(옮기기 전) → 예전처럼 구글 시트(+저장소 data/stations.csv 대체) + 사용자 등록 + 기본 포인트
const MIGRATED_KEY = 'spots:migrated';
// 이름 군더더기(이모지, "다이빙포인트" 등) 빼기 - 앱 js/stations.js cleanSpotName과 같은 규칙
function cleanName(n) {
  const out = String(n || '').replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, '').replace(/\s*\((다이빙|다이빙\s*포인트|diving|dive)\)/gi, '')
    .replace(/\s*(다이빙\s*포인트|다이빙\s*스팟|diving\s*(area|site|spot|point)|dive\s*(site|spot|point))(?=\s*(\(|$))/gi, '').replace(/\s{2,}/g, ' ').trim();
  return out || String(n || '').trim();
}
const truthy = (v, def) => v === undefined || v === null || v === '' ? def : !(v === false || /^(n|no|false|0)$/i.test(String(v).trim()));
function normSpot(o) {
  const no = parseInt(o.no, 10), lat = +o.lat, lon = +o.lon;
  if (!(no > 0) || !Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  return { no, country: str(o.country, 40), name: str(o.name, 80), label: str(o.label, 30) || str(o.name, 30), region: str(o.region, 40), lat: +lat.toFixed(5), lon: +lon.toFixed(5),
    network: str(o.network, 40) || 'Beach/local', depth: truthy(o.depth, true), show: truthy(o.show, true),
    face: faceOf(o.face), ...profOf(o), ...namesOf(o) };
}
async function legacySpots(base) {
  let text = await getText(STATION_SHEET, 8000);
  if ((!text || !/(^|,)lat(,|$)/im.test(text.split('\n')[0])) && base) text = await getText(`${base}/data/stations.csv`, 8000);
  const out = new Map();
  csvObjects(text || '').forEach(r => { const s = normSpot(r); if (s && !out.has(s.no)) out.set(s.no, s); });
  try { Object.values(await hgetallJSON(K.spots)).forEach(r => { const s = normSpot({ ...r, network: r.network || 'Beach/user' }); if (s && !out.has(s.no)) out.set(s.no, s); }); } catch (_) {}
  BUILTIN_SPOTS.forEach(b => { if (!out.has(b.no)) out.set(b.no, normSpot(b)); });
  return [...out.values()];
}
let spotsMemo = null;
async function allSpots(base, opts) {
  opts = opts || {};
  if (!opts.fresh && spotsMemo && Date.now() - spotsMemo.at < 60e3) return opts.hidden ? spotsMemo.list : spotsMemo.list.filter(s => s.show);
  let list, migrated = false, seeded = true;
  try { const [m, sd] = await R(['GET', MIGRATED_KEY], ['GET', SEED_CA_KEY]); migrated = !!m; seeded = !!sd; } catch (_) {}
  if (migrated) {
    const rawMap = await hgetallJSON(K.spots);
    if (!seeded) {
      try {
        const [locked] = await R(['SET', SEED_CA_KEY, '1', 'NX']);
        if (locked === 'OK') {
          const existing = Object.values(rawMap);
          let nextNo = Math.max(0, ...Object.keys(rawMap).map(Number).filter(Number.isFinite), ...BUILTIN_SPOTS.map(b => b.no)) + 1;
          const cmds = [];
          for (const sp of SEED_CA_SPOTS) {
            const nmLow = sp.name.toLowerCase();
            const dup = existing.some(e => (e && String(e.name || '').toLowerCase() === nmLow) ||
              (e && Number.isFinite(+e.lat) && Number.isFinite(+e.lon) && Math.abs(+e.lat - sp.lat) < 0.006 && Math.abs(+e.lon - sp.lon) < 0.006));
            if (dup) continue;
            const rec = { ...normSpot({ ...sp, no: nextNo }), src: 'seed', created: Date.now() };
            rawMap[String(nextNo)] = rec;
            existing.push(rec);
            cmds.push(['HSET', K.spots, String(nextNo), JSON.stringify(rec)]);
            nextNo++;
          }
          if (cmds.length) {
            cmds.push(['DEL', 'sp:list']);
            await R(...cmds);
          }
        }
      } catch (e) { console.warn('[spots] CA seed skipped:', e && e.message); }
    }
    list = Object.values(rawMap).map(normSpot).filter(Boolean);
  } else list = await legacySpots(base);
  list.sort((a, b) => a.no - b.no);
  spotsMemo = { at: Date.now(), list, migrated };
  return opts.hidden ? list : list.filter(s => s.show);
}
async function spotsMigrated() { try { const [m] = await R(['GET', MIGRATED_KEY]); return !!m; } catch (_) { return false; } }
async function nextSpotNo(base) { const all = await allSpots(base, { hidden: true, fresh: true }); return Math.max(0, ...all.map(s => s.no), ...BUILTIN_SPOTS.map(b => b.no)) + 1; }
function clearSpotsMemo() { spotsMemo = null; }

async function sheetMaxNo() {
  const text = await getText(STATION_SHEET, 10000);
  return Math.max(0, ...csvObjects(text).map(o => parseInt(o.no, 10) || 0));
}

// 메일(Resend). RESEND_API_KEY 없으면 보내지 않고 false
async function sendMail(to, subject, html) {
  const key = process.env.RESEND_API_KEY;
  if (!key || !to) return false;
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: process.env.RESEND_FROM || 'otemp.app <onboarding@resend.dev>', to: [to], subject, html })
    });
    return r.ok;
  } catch (_) { return false; }
}
// [ADD] 관리자 설정(비밀번호·이메일)을 관리 페이지에서 바꿀 수 있게 Redis에 저장(admin:cfg).
//  - 비밀번호는 원문 대신 scrypt 해시만 저장. 한 번 바꾸면 Vercel의 ADMIN_PASSWORD는 더 이상 안 통해요.
//  - 비밀번호를 잊으면 Upstash 콘솔에서 admin:cfg 키를 지우면 다시 ADMIN_PASSWORD로 들어갈 수 있어요.
//  - 이메일은 여기 값이 있으면 그걸, 없으면 ADMIN_EMAIL 환경변수를 써요.
async function adminCfg() { try { const [v] = await R(['GET', 'admin:cfg']); return v ? JSON.parse(v) : {}; } catch (_) { return {}; } }
function hashPw(pw, salt) { salt = salt || crypto.randomBytes(16).toString('hex'); return salt + ':' + crypto.scryptSync(String(pw), salt, 32).toString('hex'); }
function safeEq(a, b) { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); }
async function checkAdminPw(pw) {
  if (!pw) return false;
  const c = await adminCfg();
  if (c.pwHash) return safeEq(hashPw(pw, c.pwHash.split(':')[0]), c.pwHash);
  return !!process.env.ADMIN_PASSWORD && safeEq(pw, process.env.ADMIN_PASSWORD);
}
async function adminEmail() { const c = await adminCfg(); return c.email || process.env.ADMIN_EMAIL || ''; }

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const baseOf = (req) => `https://${req.headers['x-forwarded-host'] || req.headers.host}`;

module.exports = { NAME_LANGS, namesOf, normProf, adminCfg, hashPw, checkAdminPw, adminEmail, TERMS_VERSION, PAID_START, defaultExpires, MAX_SPOTS, MAX_SPOTS_LIVEABOARD, maxSpotsFor, shopType, isFixedSite, shopValid, POOL_USES, planOf, PLAN_KO, plusYear, K, R, hgetallJSON, shopFields, hasContact, publicShop, isLive, sha, newToken, editUrl, spotFields, email, dateStr, str,
  csvObjects, getText, sheetMaxNo, sendMail, esc, baseOf, STATION_SHEET, BUILTIN_SPOTS,
  allSpots, legacySpots, normSpot, cleanName, spotsMigrated, nextSpotNo, clearSpotsMemo, MIGRATED_KEY };
