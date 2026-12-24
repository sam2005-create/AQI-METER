/**
 * Data sources and the source rule.
 * WAQI ground stations + Open-Meteo model estimates, and the logic that
 * picks the most accurate one for a point.
 */

export const WAQI = 'https://api.waqi.info';

// A WAQI ground station is used only when it is this close and this fresh.
// Otherwise the Open-Meteo model estimate for the exact point is used.
// offerKm: a working station further than this is not offered as "see nearest station";
// at that distance its reading says nothing about the spot.
export const RULE = { maxKm: 25, maxAgeH: 3, offerKm: 150 };

// How long each kind of upstream answer is cached (seconds)
export const TTL = { feed: 600, bounds: 900, search: 86400, model: 900 };

/* ---------------- responses and input checks ---------------- */

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export function json(data, { status = 200, maxAge = 0, private: priv = false } = {}) {
  const cache = priv ? 'private, no-store' : maxAge ? `public, max-age=${maxAge}` : 'no-store';
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': cache },
  });
}

// Coordinates are rounded to 2 decimals (about 1 km): enough for air quality,
// better for privacy, and nearby users share cache entries.
export function coord(v, limit) {
  const n = Number(v);
  if (v === null || v === '' || !Number.isFinite(n) || Math.abs(n) > limit) throw new HttpError(400, 'Bad coordinates.');
  return Math.round(n * 100) / 100;
}

export function uidParam(v) {
  if (!/^-?\d{1,9}$/.test(v || '')) throw new HttpError(400, 'Bad station id.');
  return v;
}

export function textParam(v) {
  const s = (v || '').trim();
  if (s.length < 2 || s.length > 80) throw new HttpError(400, 'Search text must be 2 to 80 characters.');
  return s;
}

/* ---------------- upstream: WAQI ---------------- */

export async function waqi(env, path, ttl) {
  if (!env.WAQI_TOKEN) throw new HttpError(500, 'Server is missing the WAQI token.');
  const sep = path.includes('?') ? '&' : '?';
  const res = await fetch(`${WAQI}/${path}${sep}token=${env.WAQI_TOKEN}`, { cf: { cacheTtl: ttl, cacheEverything: true } });
  if (!res.ok) throw new HttpError(502, `WAQI answered ${res.status}.`);
  const body = await res.json();
  if (body.status !== 'ok') throw new HttpError(502, `WAQI: ${typeof body.data === 'string' ? body.data : 'error'}`);
  return body.data;
}

// WAQI answers an unknown id with status "ok" and an error object as data,
// so check the data really is a station before handing it on.
export async function stationFeed(env, uid) {
  const d = await waqi(env, `feed/@${uid}/`, TTL.feed).catch((e) => {
    throw /unknown|no such/i.test(e.message) ? new HttpError(404, 'No such station.') : e;
  });
  if (!d || typeof d !== 'object' || d.status === 'error' || d.idx === undefined) throw new HttpError(404, 'No such station.');
  return d;
}
export const search = (env, q) => waqi(env, `search/?keyword=${encodeURIComponent(q)}`, TTL.search);

// Best station for a city name: one with a live number, reported in the last day
export async function bestForPlace(env, q) {
  const list = await search(env, q);
  const live = list.filter((s) => Number.isFinite(Number(s.aqi)));
  const dayAgo = Date.now() / 1000 - 86400;
  const pick = live.find((s) => (s.time?.vtime || 0) > dayAgo) || live[0] || list[0];
  if (!pick) throw new HttpError(404, `No stations found for "${q}".`);
  return stationFeed(env, pick.uid);
}

// WAQI lists stations in three different shapes (map scan, geo feed, name
// search). This turns any of them into one:
//   { uid, name, aqi (number or null), km from the point, ageH (hours since last reading, or null) }
export function stationAt(lat, lon, { uid, aqi, sLat, sLon, name, time }) {
  const n = aqi === null || aqi === undefined || aqi === '' ? NaN : Number(aqi);
  const t = typeof time === 'number' ? time : time ? Date.parse(time) : NaN;
  return {
    uid: Number(uid),
    name: name || null,
    aqi: Number.isFinite(n) ? n : null,
    km: Math.round(kmBetween(lat, lon, Number(sLat), Number(sLon)) * 10) / 10,
    ageH: Number.isFinite(t) ? Math.round((Date.now() - t) / 360000) / 10 : null,
  };
}

// One entry per station, nearest first. When the same station shows up in
// several lookups, keep the copy that has a reading.
export function dedupe(list) {
  const byUid = new Map();
  for (const s of list) {
    if (!Number.isFinite(s.uid) || !Number.isFinite(s.km)) continue;
    const had = byUid.get(s.uid);
    if (!had || (had.aqi === null && s.aqi !== null)) byUid.set(s.uid, s);
  }
  return [...byUid.values()].sort((a, b) => a.km - b.km);
}

// Every WAQI station around a point. All lookups run at the same time,
// because each one has a blind spot:
// - the map scan misses some networks entirely (it returns nothing for Mumbai)
// - WAQI's geo lookup can jump very far away (Bhubaneswar gave Lhasa)
// - the wide map scan is only there to name the nearest station when none is close
export async function stationsNear(env, lat, lon) {
  const clampLat = (v) => Math.max(-90, Math.min(90, v));
  const box = (span) => [clampLat(lat - span), lon - span, clampLat(lat + span), lon + span].map((v) => v.toFixed(2)).join(',');
  const [close, wide, geo] = await Promise.allSettled([
    waqi(env, `v2/map/bounds?latlng=${box(0.3)}&networks=all`, TTL.bounds),
    waqi(env, `v2/map/bounds?latlng=${box(4)}&networks=all`, TTL.bounds),
    waqi(env, `feed/geo:${lat};${lon}/`, TTL.feed),
  ]);
  const list = [];
  for (const r of [close, wide]) {
    if (r.status !== 'fulfilled' || !Array.isArray(r.value)) continue;
    for (const s of r.value) {
      list.push(stationAt(lat, lon, { uid: s.uid, aqi: s.aqi, sLat: s.lat, sLon: s.lon, name: s.station?.name, time: s.station?.time }));
    }
  }
  const g = geo.status === 'fulfilled' ? geo.value : null;
  if (g && Array.isArray(g.city?.geo)) {
    list.push(stationAt(lat, lon, { uid: g.idx, aqi: g.aqi, sLat: g.city.geo[0], sLon: g.city.geo[1], name: g.city.name, time: g.time?.iso }));
  }

  // Last try: all of the above skip some cities (Mumbai again), but name
  // search finds them. Only needed when nothing close turned up.
  if (!dedupe(list).some((s) => s.km <= RULE.maxKm)) {
    try {
      const city = await cityName(lat, lon);
      if (city) {
        for (const s of await search(env, city)) {
          if (!Array.isArray(s.station?.geo)) continue;
          list.push(stationAt(lat, lon, {
            uid: s.uid, aqi: s.aqi, sLat: s.station.geo[0], sLon: s.station.geo[1], name: s.station.name,
            time: Number(s.time?.vtime) ? Number(s.time.vtime) * 1000 : null,
          }));
        }
      }
    } catch { /* keep what we have */ }
  }
  return dedupe(list);
}

// The station part of the source rule, kept free of network calls so it can be tested.
// - pick:    nearest station that is close AND fresh (the one to show), or null
// - area:    spread of all close, fresh stations: { count, min, max, km }
// - stale:   nearest close station when none of them is fresh (explains why the model is used)
// - nearest: the station to offer as "see nearest station instead" (within rule.offerKm), or null
export function pickStation(list, rule = RULE) {
  const close = list.filter((s) => s.km <= rule.maxKm);
  const fresh = close.filter((s) => s.aqi !== null && s.ageH !== null && s.ageH <= rule.maxAgeH);
  const live = list.filter((s) => s.aqi !== null && s.km <= rule.offerKm);
  let area = null;
  if (fresh.length) {
    const top = fresh.slice(0, 8);
    const v = top.map((s) => s.aqi);
    area = { count: top.length, min: Math.min(...v), max: Math.max(...v), km: Math.max(...top.map((s) => s.km)) };
  }
  return {
    pick: fresh[0] || null,
    area,
    stale: !fresh.length && close.length ? close[0] : null,
    nearest: fresh[0] || live[0] || null,
  };
}

// City name for a point, from OpenStreetMap's free reverse geocoder.
// Cached for 30 days at the edge so the same area is asked about rarely,
// as Nominatim's usage policy asks.
export async function cityName(lat, lon) {
  const res = await fetch(
    `https://nominatim.openstreetmap.org/reverse?lat=${lat}&lon=${lon}&format=jsonv2&zoom=10&accept-language=en`,
    {
      headers: { 'user-agent': 'samarth-aqi/1.0 (+https://samarth-aqi.samarth0205.workers.dev)' },
      cf: { cacheTtl: 30 * 86400, cacheEverything: true },
    },
  );
  if (!res.ok) return null;
  const a = (await res.json()).address || {};
  const raw = a.city || a.town || a.village || a.state_district || '';
  // "Bhubaneswar Municipal Corporation" -> "Bhubaneswar"
  return raw.replace(/\b(municipal corporation|municipality|metropolitan region|district|city)\b/gi, '').trim() || null;
}

/* ---------------- upstream: Open-Meteo (free, no key) ----------------
   Model estimate (Copernicus CAMS) for an exact point. The us_aqi_* fields
   are US AQI sub-indices, the same scale WAQI uses. The result is reshaped
   to look like a WAQI feed so the page renders both the same way. */

const OM_FIELDS = {
  pm25: 'us_aqi_pm2_5', pm10: 'us_aqi_pm10', o3: 'us_aqi_ozone',
  no2: 'us_aqi_nitrogen_dioxide', so2: 'us_aqi_sulphur_dioxide', co: 'us_aqi_carbon_monoxide',
};

export async function openMeteo(lat, lon) {
  const ll = `latitude=${lat}&longitude=${lon}`;
  const aqUrl = `https://air-quality-api.open-meteo.com/v1/air-quality?${ll}&current=us_aqi,${Object.values(OM_FIELDS).join(',')}&hourly=us_aqi_pm2_5&forecast_days=4&timezone=auto&timeformat=unixtime`;
  const wxUrl = `https://api.open-meteo.com/v1/forecast?${ll}&current=temperature_2m,relative_humidity_2m,wind_speed_10m&wind_speed_unit=ms`;
  const opts = { cf: { cacheTtl: TTL.model, cacheEverything: true } };
  const [aqRes, wxRes] = await Promise.allSettled([
    fetch(aqUrl, opts).then((r) => r.json()),
    fetch(wxUrl, opts).then((r) => r.json()),
  ]);
  if (aqRes.status !== 'fulfilled' || aqRes.value.error || !aqRes.value.current) throw new HttpError(502, 'Open-Meteo did not answer.');
  const aq = aqRes.value;
  const cur = aq.current;

  const iaqi = {};
  let dominant = null;
  let top = -1;
  for (const [k, f] of Object.entries(OM_FIELDS)) {
    if (Number.isFinite(cur[f])) {
      iaqi[k] = { v: cur[f] };
      if (cur[f] > top) { top = cur[f]; dominant = k; }
    }
  }
  const wx = wxRes.status === 'fulfilled' ? wxRes.value.current : null;
  if (wx) {
    if (Number.isFinite(wx.temperature_2m)) iaqi.t = { v: wx.temperature_2m };
    if (Number.isFinite(wx.relative_humidity_2m)) iaqi.h = { v: wx.relative_humidity_2m };
    if (Number.isFinite(wx.wind_speed_10m)) iaqi.w = { v: wx.wind_speed_10m };
  }

  // daily PM2.5 avg/min/max from the hourly forecast, grouped by local date
  const byDay = {};
  const off = aq.utc_offset_seconds || 0;
  (aq.hourly?.time || []).forEach((t, i) => {
    const v = aq.hourly.us_aqi_pm2_5[i];
    if (!Number.isFinite(v)) return;
    const day = new Date((t + off) * 1000).toISOString().slice(0, 10);
    (byDay[day] ||= []).push(v);
  });
  const pm25 = Object.entries(byDay).map(([day, vs]) => ({
    day,
    avg: Math.round(vs.reduce((a, b) => a + b, 0) / vs.length),
    min: Math.min(...vs),
    max: Math.max(...vs),
  }));

  return {
    aqi: cur.us_aqi,
    city: { name: null, geo: [lat, lon] },
    dominentpol: dominant,
    iaqi,
    time: { iso: new Date(cur.time * 1000).toISOString() },
    forecast: { daily: { pm25 } },
    attributions: [],
    isModel: true,
  };
}

/* ---------------- the source rule ---------------- */

export function hoursOld(feed) {
  const t = feed?.time?.iso ? Date.parse(feed.time.iso) : NaN;
  return Number.isFinite(t) ? (Date.now() - t) / 3600000 : Infinity;
}

/**
 * Best reading for a point.
 * chosen: 'waqi' | 'model'
 * reason: station_close | station_stale | station_failed | no_station_near | model_failed
 * nearest: station used, or the nearest live one (for "see station instead")
 * area:    spread of all fresh stations within RULE.maxKm, or null
 * stale:   the close station that was skipped for being old, or null
 */
export async function bestForPoint(env, lat, lon) {
  const [listR, modelR] = await Promise.allSettled([stationsNear(env, lat, lon), openMeteo(lat, lon)]);
  const list = listR.status === 'fulfilled' ? listR.value : [];
  const model = modelR.status === 'fulfilled' ? modelR.value : null;
  const { pick, area, stale, nearest } = pickStation(list);
  const out = { lat, lon, rule: RULE, nearest, area, stale, model, station: null, chosen: null, reason: null, stationAgeH: null };
  const ageOf = (feed) => Math.round(hoursOld(feed) * 10) / 10;

  // 1. the nearest close, fresh ground station wins
  let failed = false;
  if (pick) {
    try {
      out.station = await stationFeed(env, pick.uid);
      out.stationAgeH = ageOf(out.station);
      if (out.stationAgeH <= RULE.maxAgeH || !model) return { ...out, chosen: 'waqi', reason: 'station_close' };
      // the station's own feed is older than the map said: treat it as stale
      return { ...out, chosen: 'model', reason: 'station_stale', area: null, stale: { ...pick, ageH: out.stationAgeH } };
    } catch (e) {
      if (!model) throw e;
      failed = true;                 // the station is close, but its feed didn't load
    }
  }
  // 2. otherwise the model estimate for the exact point
  if (model) {
    const reason = failed ? 'station_failed' : stale ? 'station_stale' : 'no_station_near';
    return { ...out, chosen: 'model', reason, stationAgeH: stale?.ageH ?? null };
  }
  // 3. model failed: the far station is better than nothing
  if (nearest) {
    out.station = await stationFeed(env, nearest.uid);
    out.stationAgeH = ageOf(out.station);
    return { ...out, chosen: 'waqi', reason: 'model_failed' };
  }
  throw new HttpError(503, 'No air-quality data for this location right now. Try again in a minute.');
}

/* ---------------- place search (any city or town in the world) ----------------
   Open-Meteo's free geocoder (GeoNames data, no key). The app then asks
   bestForPoint for the place's coordinates, so a city with no station of its
   own still gets the nearest fresh station or a model estimate for the spot. */

// "Cuttack, Odisha" -> name "Cuttack", hint "odisha" (used to rank matches)
export function placeQuery(q) {
  const [name, ...rest] = q.split(',').map((s) => s.trim());
  return { name, hint: rest.join(' ').toLowerCase() };
}

export function shapePlaces(results, hint = '') {
  const places = (results || [])
    .filter((r) => Number.isFinite(r.latitude) && Number.isFinite(r.longitude))
    .map((r) => ({
      name: r.name,
      region: r.admin1 || null,
      country: r.country || r.country_code || null,
      lat: Math.round(r.latitude * 100) / 100,
      lon: Math.round(r.longitude * 100) / 100,
      population: r.population || null,
    }));
  if (!hint) return places;
  const hits = (p) => [p.region, p.country].some((s) => s && s.toLowerCase().includes(hint));
  return [...places.filter(hits), ...places.filter((p) => !hits(p))];
}

// true for names written in a non-Latin script: दिल्ली, 東京, Москва
export const nonLatin = (s) => /[^\u0000-\u024f\s\d.,'-]/.test(s);

// OpenStreetMap results in the same shape as shapePlaces gives
export function shapeOsm(results) {
  const seen = new Set();
  return (results || [])
    .map((r) => ({
      name: r.name || String(r.display_name || '').split(',')[0],
      region: r.address?.state || null,
      country: r.address?.country || null,
      lat: Math.round(Number(r.lat) * 100) / 100,
      lon: Math.round(Number(r.lon) * 100) / 100,
      population: null,
    }))
    .filter((p) => p.name && Number.isFinite(p.lat) && Number.isFinite(p.lon))
    .filter((p) => { const k = `${p.name}|${p.region}|${p.country}`; return !seen.has(k) && seen.add(k); });
}

export async function places(q) {
  const { name, hint } = placeQuery(q);
  if (name.length < 2) return [];
  const res = await fetch(
    `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(name)}&count=10&language=en&format=json`,
    { cf: { cacheTtl: TTL.search, cacheEverything: true } },
  );
  if (!res.ok) throw new HttpError(502, 'Place search did not answer.');
  const found = shapePlaces((await res.json()).results, hint).slice(0, 8);
  if (found.length || !nonLatin(q)) return found;
  // GeoNames search only knows Latin spellings. OpenStreetMap knows local
  // scripts, so ask it for those (cached a day, inside its usage policy).
  const osm = await fetch(
    `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(q)}&format=jsonv2&limit=8&addressdetails=1&accept-language=en&featureType=settlement`,
    {
      headers: { 'user-agent': 'samarth-aqi/1.0 (+https://samarth-aqi.samarth0205.workers.dev)' },
      cf: { cacheTtl: TTL.search, cacheEverything: true },
    },
  ).catch(() => null);
  return osm?.ok ? shapeOsm(await osm.json()) : [];
}

/* ---------------- helpers ---------------- */

// Rough location of the caller, from Cloudflare's own IP lookup (city level)
export function whereAmI(request) {
  const cf = request.cf || {};
  const lat = Number(cf.latitude);
  const lon = Number(cf.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return { lat: null, lon: null, city: null };
  return { lat: Math.round(lat * 100) / 100, lon: Math.round(lon * 100) / 100, city: cf.city || null, region: cf.region || null, country: cf.country || null };
}

// Great-circle distance in km (Haversine)
export function kmBetween(lat1, lon1, lat2, lon2) {
  const r = (x) => (x * Math.PI) / 180;
  const a = Math.sin(r(lat2 - lat1) / 2) ** 2 + Math.cos(r(lat1)) * Math.cos(r(lat2)) * Math.sin(r(lon2 - lon1) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(a));
}
