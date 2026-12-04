// Same-origin cached Open-Meteo Marine + Weather fallback proxy for prototype/client resilience
// Avoids browser CORS blocks, adblocker interference, and per-user-IP Open-Meteo 429 limits.
const CACHE = new Map();
const TTL_MS = 15 * 60 * 1000;

async function fetchWithRetry(url, timeoutMs = 9500) {
  let lastErr;
  for (let i = 0; i < 2; i++) {
    const ac = new AbortController();
    const tm = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const r = await fetch(url, { signal: ac.signal, headers: { 'User-Agent': 'otemp.app/1.0' } });
      clearTimeout(tm);
      if (r.status === 429 || r.status >= 500) {
        lastErr = new Error('HTTP ' + r.status);
        if (i === 0) { await new Promise(w => setTimeout(w, 600)); continue; }
        throw lastErr;
      }
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      if (j && j.error) throw new Error(j.reason || 'api error');
      return j;
    } catch (e) {
      clearTimeout(tm);
      lastErr = e;
      if (i === 0) await new Promise(w => setTimeout(w, 400));
    }
  }
  throw lastErr || new Error('fetch failed');
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  const lat = parseFloat(req.query && req.query.lat);
  const lon = parseFloat(req.query && req.query.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
    return res.status(400).json({ ok: false, error: 'bad coords' });
  }

  // Snap to 0.02° (~2 km) so nearby points & repeat visits share CDN/memory cache
  const la = (Math.round(lat * 50) / 50).toFixed(2);
  const lo = (Math.round(lon * 50) / 50).toFixed(2);
  const key = `${la}_${lo}`;
  const hit = CACHE.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) {
    res.setHeader('Cache-Control', 'public, s-maxage=900, stale-while-revalidate=1800');
    return res.status(200).json(hit.data);
  }

  const marineUrl = `https://marine-api.open-meteo.com/v1/marine?latitude=${la}&longitude=${lo}&hourly=wave_height,wave_period,swell_wave_height,swell_wave_period,wind_wave_height,wind_wave_period,sea_surface_temperature,ocean_current_velocity,ocean_current_direction,sea_level_height_msl&past_days=1&forecast_days=3&timezone=auto`;
  const weatherUrl = `https://api.open-meteo.com/v1/forecast?latitude=${la}&longitude=${lo}&hourly=wind_speed_10m,wind_direction_10m,wind_gusts_10m&wind_speed_unit=ms&past_days=1&forecast_days=3&timezone=auto`;

  const [ms, ws] = await Promise.allSettled([fetchWithRetry(marineUrl), fetchWithRetry(weatherUrl)]);
  const marine = ms.status === 'fulfilled' ? ms.value : null;
  const weather = ws.status === 'fulfilled' ? ws.value : null;
  if (!marine && !weather) {
    return res.status(502).json({
      ok: false,
      error: 'upstream_unavailable',
      mErr: ms.reason ? String(ms.reason.message || ms.reason) : null,
      wErr: ws.reason ? String(ws.reason.message || ws.reason) : null
    });
  }

  const payload = { ok: true, lat: +la, lon: +lo, marine, weather };
  if (CACHE.size > 400) CACHE.clear();
  CACHE.set(key, { at: Date.now(), data: payload });
  res.setHeader('Cache-Control', 'public, s-maxage=900, stale-while-revalidate=1800');
  return res.status(200).json(payload);
};
