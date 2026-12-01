    // [ADD] 상세 지도에 샵·리브어보드·풀장·세노테/동굴 표시 - 정점(동그라미)과 같은 크기의 네모, 색만 다르게
    //  다이브샵 = 주황 네모, 리브어보드 = 보라 네모, 풀장 = 파란 네모, 세노테·동굴 = 청록 네모. 위치(GPS)가 저장된 곳만, 확대 11 이상에서(풀장·세노테는 모든 확대)
    //  누르면 연락 버튼·다니는 포인트(풀장·세노테는 수심·수온 등). 이름표는 정점과 같이 js/label-layout.js가 겹치지 않게 배치
    //  오른쪽 아래 "샵 ON/OFF"로 켜고 끄기(이 브라우저에 기억)
    (function () {
      const SHOP_MIN_ZOOM = 11;   // 다이브샵·리브어보드는 확대 11 이상에서
      const POOL_MIN_ZOOM = 0;    // [CHANGE] 풀장·세노테는 정점과 똑같이 어느 확대에서나 보여요(내륙에 있어 바다 정점과 안 겹침)
      const isFixed = (ty) => ty === 'pool' || ty === 'cenote';
      const TYPE_NAME = { shop: () => t.shopTypeShop || '다이브샵', liveaboard: () => t.shopLiveaboard || '리브어보드', pool: () => t.shopTypePool || '다이빙 풀장', cenote: () => t.shopTypeCenote || '세노테·동굴' };
      let on = (() => { try { return localStorage.getItem('otemp.shopLayer') !== '0'; } catch (_) { return true; } })();
      let group = null, poolGroup = null, btn = null, built = false;
      window.__shopMarkers = {}; // label-layout.js가 이름표 배치에 같이 씀

      function popupHtml(s) {
        const esc = shopEsc, nm = (no) => { const st = stations.find(x => +x.no === +no); return st ? (st.label || st.name) : '#' + no; };
        let body = '';
        if (isFixed(s.type)) {
          const f = [];
          if (s.depthMax != null) f.push(`${t.poolDepth || '최대 수심'} ${s.depthMax}m`);
          if (s.waterTemp != null) f.push(`${t.poolTemp || '수온'} ${s.waterTemp}°C`);
          if (s.env) f.push({ in: t.poolIn || '실내', out: t.poolOut || '실외', season: t.poolSeason || '계절 운영' }[s.env] || '');
          body += f.length ? `<div class="sp-pf">${esc(f.filter(Boolean).join(' · '))}</div>` : '';
          if (s.hours) body += `<div class="sp-pf">${esc(s.hours)}</div>`;
          if (s.price) body += `<div class="sp-pf">${esc(s.price)}</div>`;
        }
        const links = shopLinks(s);
        if (links.length) body += `<div class="shop-btns">${links.map(([k, href, label]) => `<a class="shop-btn${k === 'tel' ? ' call' : ''}" ${linkAttrs(s, k, href)}>${SHOP_ICON[k]}<span>${esc(label)}</span></a>`).join('')}</div>`;
        if (!isFixed(s.type) && s.spots && s.spots.length) body += `<div class="sp-spots">${esc(t.shopSpots || '다니는 포인트')}: <b>${esc(s.spots.slice(0, 12).map(nm).join(' · '))}${s.spots.length > 12 ? ' …' : ''}</b></div>`;
        return `<div class="sp-card"><div class="sp-h"><b>${esc(s.name)}</b>${s.paid ? `<span class="shop-badge">${esc(t.shopPartner || '제휴')}</span>` : ''}</div>
          <div class="sp-t">${esc(TYPE_NAME[s.type] ? TYPE_NAME[s.type]() : '')}${s.lang ? ' · ' + esc(langLabel(s.lang)) : ''}</div>
          ${s.note ? `<div class="sp-note">${esc(s.note)}</div>` : ''}${body}
          <a class="shop-report" href="/shop/report/?id=${encodeURIComponent(s.id)}" target="_blank" rel="noopener">${esc(t.shopReport || '이의 제기')}</a>${s.own ? '' : ` <a class="shop-report shop-claim" href="#" data-claim="${esc(s.id)}" data-name="${esc(s.name)}">${esc(lang === 'ko' ? '소유권 주장' : 'Claim ownership')}</a>`}</div>`;
      }

      function build(list) {
        if (built || !leafletMap) return; built = true;
        group = L.layerGroup(); poolGroup = L.layerGroup();
        list.filter(s => s.lat != null && s.lon != null).forEach(s => {
          const ty = ['shop', 'liveaboard', 'pool', 'cenote'].includes(s.type) ? s.type : 'shop';
          const icon = L.divIcon({ className: 'lf-marker-wrap lf-shopmk', html: `<div class="lf-sq ${ty}"></div><span class="lf-label" style="display:none">${shopEsc(s.name)}</span>`, iconSize: [20, 20], iconAnchor: [7, 10] });
          const m = L.marker([s.lat, s.lon], { icon, zIndexOffset: 300 }).bindPopup(() => popupHtml(s), { maxWidth: 270, className: 'sp-pop' });
          window.__shopMarkers['s' + s.id] = m; (isFixed(ty) ? poolGroup : group).addLayer(m);
        });
        sync();
      }
      function sync() {
        if (!leafletMap || !group) return;
        const z = leafletMap.getZoom(), show = on && z >= SHOP_MIN_ZOOM, has = leafletMap.hasLayer(group);
        if (show && !has) group.addTo(leafletMap); else if (!show && has) leafletMap.removeLayer(group);
        if (poolGroup) { const ps = on && z >= POOL_MIN_ZOOM, ph = leafletMap.hasLayer(poolGroup); if (ps && !ph) poolGroup.addTo(leafletMap); else if (!ps && ph) leafletMap.removeLayer(poolGroup); }
        if (btn) { btn.style.display = (!window.__unifiedLayers && (z >= SHOP_MIN_ZOOM || (poolGroup && poolGroup.getLayers().length)) && Object.keys(window.__shopMarkers).length) ? '' : 'none'; btn.classList.toggle('on', on); btn.textContent = (t.shopLayer || '샵') + (on ? ' ON' : ' OFF'); }
        if (window.layoutStationLabels) window.layoutStationLabels();
      }
      window.toggleShopLayer = function (forceVal) {
        on = typeof forceVal === 'boolean' ? forceVal : !on;
        try { localStorage.setItem('otemp.shopLayer', on ? '1' : '0'); } catch (_) {}
        sync();
        try { window.dispatchEvent(new Event('otemp:layers')); } catch (_) {}
        return on;
      };
      window.isShopLayerOn = function () { return !!on; };
      const f = window.showDetailMap;
      if (typeof f === 'function') window.showDetailMap = function () {
        const r = f.apply(this, arguments);
        try {
          if (leafletMap && !btn) {
            const Ctl = L.Control.extend({ onAdd() { const d = L.DomUtil.create('button', 'depth-btn shop-btn-tg'); d.type = 'button'; L.DomEvent.disableClickPropagation(d);
              d.onclick = () => { window.toggleShopLayer(); }; btn = d; return d; } });
            new Ctl({ position: 'bottomright' }).addTo(leafletMap);
            leafletMap.on('zoomend', sync);
            // [ADD] 주인이 없는 샵 팝업의 "소유권 주장" → 로그인 회원이 관리자에게 요청(js/account.js)
            leafletMap.on('popupopen', (ev) => { const el = ev.popup.getElement(); const a = el && el.querySelector('[data-claim]'); if (a) a.onclick = (e) => { e.preventDefault(); if (window.otAccount) window.otAccount.claim(a.dataset.claim, a.dataset.name); }; });
            loadShops().then(build);
          }
          setTimeout(sync, 300);
        } catch (_) {}
        return r;
      };
    })();
