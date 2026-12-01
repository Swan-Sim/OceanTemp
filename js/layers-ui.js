// [ADD] 지도 플로팅 버튼 통합 메뉴(수심 등심선 · 다이브샵/풀장 · 태풍/해상특보 · 활동 모드)
//  - 기존에 화면 네 귀퉁이에 흩어져 있던 수심/샵/태풍/종목 버튼을 상세 지도 우측 하단 "레이어" 버튼 1개로 통합
//  - 다이버 기본 화면을 깔끔하게 유지하면서, 해상특보/태풍이 활성 상태면 버튼 옆 작은 경고 점으로 즉시 인지 가능
(function () {
  window.__unifiedLayers = true;

  const TX = {
    ko: { btn: '레이어', head: '지도 레이어', depth: '수심 등심선', depthZoom: '확대 12+ 표시', shop: '다이브샵 · 풀장', storm: '태풍 · 해상특보', none: '없음', mode: '활동 모드 (신호등)' },
    en: { btn: 'Layers', head: 'Map Layers', depth: 'Depth contours', depthZoom: 'Zoom 12+', shop: 'Dive shops · Pools', storm: 'Storms · Alerts', none: 'None', mode: 'Activity signal' },
    ja: { btn: 'レイヤー', head: '地図レイヤー', depth: '等深線', depthZoom: 'ズーム 12+', shop: 'ショップ · プール', storm: '台風 · 海上警報', none: 'なし', mode: 'アクティビティ' },
    es: { btn: 'Capas', head: 'Capas del mapa', depth: 'Isobáticas', depthZoom: 'Zoom 12+', shop: 'Tiendas · Piscinas', storm: 'Ciclones · Avisos', none: 'Ninguno', mode: 'Actividad' },
    zh: { btn: '圖層', head: '地圖圖層', depth: '等深線', depthZoom: '縮放 12+', shop: '潛店 · 泳池', storm: '颱風 · 海上警報', none: '無', mode: '活動模式' }
  };
  const T = () => TX[typeof lang !== 'undefined' && TX[lang] ? lang : 'en'];
  const LAYERS_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 12 12 17 22 12"/><polyline points="2 17 12 22 22 17"/></svg>';

  let wrap = null, btn = null, pop = null, open = false, hooked = false;

  function depthHint() {
    if (!leafletMap) return '';
    const z = leafletMap.getZoom();
    if (z < 12) return T().depthZoom;
    const c = (typeof selectedStation !== 'undefined' && selectedStation && selectedStation.coords)
      ? { lat: selectedStation.coords[1], lng: selectedStation.coords[0] }
      : leafletMap.getCenter();
    const dm = typeof window.getDepthMetaAt === 'function' ? window.getDepthMetaAt(c.lat, c.lng) : null;
    if (!dm) return `Z${z}`;
    if (dm.bag) return `NOAA ${dm.res || 8}m`;
    if (dm.src === 'khoa') return 'KHOA 150m';
    if (dm.src === 'emodnet') return 'EMODnet';
    if (dm.src === 'noaa') return `NOAA ${dm.res || 30}m`;
    return dm.coarse ? (typeof lang !== 'undefined' && lang === 'ko' ? '광역 ~450m' : 'Coarse') : `${(dm.src || '').toUpperCase()} ${dm.res || ''}m`.trim();
  }

  function renderBtn() {
    if (!btn) return;
    const cnt = typeof window.stormCounts === 'function' ? window.stormCounts() : { storms: 0, marine: 0 };
    const stOn = typeof window.stormsOn === 'function' ? window.stormsOn() : true;
    const totalWarn = cnt.storms + cnt.marine;
    const badge = totalWarn > 0
      ? `<span class="ly-dot${cnt.storms ? ' storm' : ''}${stOn ? '' : ' off'}">${cnt.storms ? '🌀' + cnt.storms : '⚠️' + cnt.marine}</span>`
      : '';
    btn.innerHTML = `${LAYERS_SVG}<span>${T().btn}</span>${badge}`;
    btn.classList.toggle('open', open);
  }

  function renderPop() {
    if (!pop || !open) return;
    const t0 = T();
    const dOn = typeof window.isDepthLayerOn === 'function' ? window.isDepthLayerOn() : true;
    const sOn = typeof window.isShopLayerOn === 'function' ? window.isShopLayerOn() : true;
    const wOn = typeof window.stormsOn === 'function' ? window.stormsOn() : true;
    const cnt = typeof window.stormCounts === 'function' ? window.stormCounts() : { storms: 0, marine: 0 };
    const stormMeta = (cnt.storms || cnt.marine)
      ? [cnt.storms ? `🌀${cnt.storms}` : '', cnt.marine ? `⚠️${cnt.marine}` : ''].filter(Boolean).join(' ')
      : t0.none;
    const sp = typeof window.getSportMeta === 'function' ? window.getSportMeta() : null;

    let sportHtml = '';
    if (sp) {
      const opts = sp.order.map(k => `<option value="${k}"${k === sp.sport ? ' selected' : ''}>${sp.names[k]}</option>`).join('');
      let subHtml = '';
      if (sp.sport === 'dive') {
        subHtml = `<select class="ly-sel ly-sub" data-ly="dsub">${sp.diveSubs.map(x => `<option value="${x}"${x === sp.diveSub ? ' selected' : ''}>${sp.diveNames[x]}</option>`).join('')}</select>`;
      } else if (sp.sport === 'wind') {
        subHtml = `<select class="ly-sel ly-sub" data-ly="wsub">${sp.windSubs.map(x => `<option value="${x}"${x === sp.windSub ? ' selected' : ''}>${sp.names.ws[x]}</option>`).join('')}</select>`;
      }
      const rateHtml = sp.rating
        ? `<div class="ly-rate ${sp.rating[0]}"><i></i><b>${sp.names[sp.rating[0]]}</b> · ${sp.rating[1]}</div>`
        : '';
      sportHtml = `<div class="ly-div"></div>
        <div class="ly-sec">
          <div class="ly-sec-lbl">${t0.mode}</div>
          <div class="ly-sels"><select class="ly-sel" data-ly="sport">${opts}</select>${subHtml}</div>
          ${rateHtml}
        </div>`;
    }

    pop.innerHTML = `<div class="ly-head">${t0.head}</div>
      <button type="button" class="ly-row" data-ly="depth">
        <span class="ly-nm">${t0.depth}<small>${depthHint()}</small></span>
        <span class="ly-sw${dOn ? ' on' : ''}"></span>
      </button>
      <button type="button" class="ly-row" data-ly="shop">
        <span class="ly-nm">${t0.shop}</span>
        <span class="ly-sw${sOn ? ' on' : ''}"></span>
      </button>
      <button type="button" class="ly-row" data-ly="storm">
        <span class="ly-nm">${t0.storm}<small>${stormMeta}</small></span>
        <span class="ly-sw${wOn ? ' on' : ''}"></span>
      </button>${sportHtml}`;
  }

  function setOpen(next) {
    open = !!next;
    if (pop) pop.style.display = open ? '' : 'none';
    renderBtn();
    if (open) renderPop();
  }

  function mount() {
    if (!leafletMap || wrap) return;
    const Ctl = L.Control.extend({
      onAdd() {
        wrap = L.DomUtil.create('div', 'ly-wrap');
        L.DomEvent.disableClickPropagation(wrap);
        L.DomEvent.disableScrollPropagation(wrap);
        pop = L.DomUtil.create('div', 'ly-pop', wrap);
        pop.style.display = 'none';
        btn = L.DomUtil.create('button', 'ly-btn', wrap);
        btn.id = 'btn-layers';
        btn.type = 'button';
        btn.onclick = (e) => { e.stopPropagation(); setOpen(!open); };
        pop.addEventListener('click', (e) => {
          e.stopPropagation();
          const row = e.target.closest && e.target.closest('[data-ly]');
          if (!row || row.tagName === 'SELECT') return;
          const k = row.dataset.ly;
          if (k === 'depth' && typeof window.toggleDepthLayer === 'function') window.toggleDepthLayer();
          else if (k === 'shop' && typeof window.toggleShopLayer === 'function') window.toggleShopLayer();
          else if (k === 'storm' && typeof window.toggleStormLayer === 'function') window.toggleStormLayer();
          renderBtn(); renderPop();
        });
        pop.addEventListener('change', (e) => {
          const sel = e.target.closest && e.target.closest('select[data-ly]');
          if (!sel) return;
          const k = sel.dataset.ly;
          if (k === 'sport' && typeof window.setSportMode === 'function') window.setSportMode(sel.value);
          else if (k === 'dsub' && typeof window.setDiveSub === 'function') window.setDiveSub(sel.value);
          else if (k === 'wsub' && typeof window.setWindSub === 'function') window.setWindSub(sel.value);
          renderPop();
        });
        renderBtn();
        return wrap;
      }
    });
    new Ctl({ position: 'bottomright' }).addTo(leafletMap);
    leafletMap.on('click', () => { if (open) setOpen(false); });
    leafletMap.on('zoomend moveend', () => { if (open) renderPop(); });
  }

  const f = window.showDetailMap;
  if (typeof f === 'function') {
    window.showDetailMap = function () {
      const r = f.apply(this, arguments);
      try {
        mount();
        renderBtn();
      } catch (_) {}
      return r;
    };
  }
  const fg = window.switchToGlobe;
  if (typeof fg === 'function') {
    window.switchToGlobe = function () {
      if (open) setOpen(false);
      return fg.apply(this, arguments);
    };
  }
  window.addEventListener('otemp:layers', () => { renderBtn(); if (open) renderPop(); });
  document.addEventListener('click', (e) => {
    if (!open || !wrap) return;
    if (e.composedPath && e.composedPath().includes(wrap)) return;
    if (e.target && (!e.target.isConnected || wrap.contains(e.target))) return;
    setOpen(false);
  });
})();
