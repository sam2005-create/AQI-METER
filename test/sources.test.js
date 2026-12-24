// Unit tests for the source rule and helpers. Run: npm test
// Upstream services are replaced by a fake fetch, so these run offline.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  RULE, kmBetween, coord, stationAt, dedupe, pickStation,
  bestForPoint, placeQuery, shapePlaces, places, nonLatin, stationFeed,
} from '../src/sources.js';
import { VERSION } from '../src/version.js';

const env = { WAQI_TOKEN: 'test-token' };
const hoursAgo = (h) => new Date(Date.now() - h * 3600e3).toISOString();

/* ---------------- fake upstreams ---------------- */

// routes: { bounds(span), geo, feed(uid), search, nominatim, model, weather, geocode }
// Each returns the JSON body; throw or return undefined for "not reachable".
function fakeFetch(routes) {
  const log = { calls: [], inFlight: 0, maxInFlight: 0 };
  globalThis.fetch = async (url) => {
    log.calls.push(url);
    log.inFlight++;
    log.maxInFlight = Math.max(log.maxInFlight, log.inFlight);
    await new Promise((r) => setTimeout(r, 15));        // let parallel calls overlap
    log.inFlight--;
    const u = new URL(url);
    let body;
    if (u.hostname === 'api.waqi.info') {
      const p = u.pathname;
      if (p.startsWith('/v2/map/bounds')) {
        const [a, , c] = u.searchParams.get('latlng').split(',').map(Number);
        body = ok(routes.bounds?.((c - a) / 2) ?? []);
      } else if (p.startsWith('/feed/geo:')) body = routes.geo ? ok(routes.geo) : { status: 'error', data: 'Unknown station' };
      else if (p.startsWith('/feed/@')) body = ok(routes.feed?.(Number(p.match(/@(-?\d+)/)[1])));
      else if (p.startsWith('/search/')) body = ok(routes.search ?? []);
    } else if (u.hostname === 'nominatim.openstreetmap.org') body = routes.nominatim ?? { address: {} };
    else if (u.hostname === 'air-quality-api.open-meteo.com') body = routes.model;
    else if (u.hostname === 'api.open-meteo.com') body = routes.weather ?? { current: {} };
    else if (u.hostname === 'geocoding-api.open-meteo.com') body = routes.geocode ?? {};
    if (body === undefined) return new Response('down', { status: 503 });
    return new Response(JSON.stringify(body), { status: 200 });
  };
  return log;
}
const ok = (data) => ({ status: 'ok', data });

const modelBody = (aqi) => ({
  current: { time: Math.floor(Date.now() / 1000), us_aqi: aqi, us_aqi_pm2_5: aqi },
  hourly: { time: [], us_aqi_pm2_5: [] },
  utc_offset_seconds: 19800,
});
// a map-scan entry `km` kilometres north of (lat, lon)
const mapEntry = (uid, lat, lon, km, aqi, ageH) => ({
  uid, lat: lat + km / 111.2, lon, aqi: String(aqi), station: { name: `Station ${uid}`, time: hoursAgo(ageH) },
});
const feedFor = (uid, aqi, ageH) => ({
  idx: uid, aqi, city: { name: `Station ${uid}`, geo: [0, 0] }, time: { iso: hoursAgo(ageH) },
  iaqi: { pm25: { v: aqi } }, attributions: [],
});

/* ---------------- helpers ---------------- */

test('kmBetween: Delhi to Mumbai is about 1150 km', () => {
  const km = kmBetween(28.63, 77.22, 19.08, 72.88);
  assert.ok(km > 1140 && km < 1160, `got ${km}`);
});

test('coord rounds to 2 decimals and rejects bad input', () => {
  assert.equal(coord('20.29612', 90), 20.3);
  assert.equal(coord('-74.0061', 180), -74.01);
  for (const bad of ['', null, 'abc', '91', 'NaN']) assert.throws(() => coord(bad, 90), /Bad coordinates/);
});

test('stationAt: "-" means no reading; ISO and millisecond times both work', () => {
  const a = stationAt(19.08, 72.88, { uid: '12454', aqi: '-', sLat: 19.09, sLon: 72.88, name: 'Kurla', time: hoursAgo(26.4) });
  assert.equal(a.aqi, null);
  assert.ok(Math.abs(a.ageH - 26.4) < 0.15);
  assert.ok(a.km > 1 && a.km < 1.3);
  const b = stationAt(0, 0, { uid: 1, aqi: 57, sLat: 0, sLon: 0, time: Date.now() - 2 * 3600e3 });
  assert.equal(b.aqi, 57);
  assert.equal(b.ageH, 2);
  assert.equal(stationAt(0, 0, { uid: 1, aqi: null, sLat: 0, sLon: 0 }).ageH, null);
});

test('dedupe: one per station, nearest first, keeps the copy with a reading', () => {
  const list = dedupe([
    { uid: 2, km: 9, aqi: 80, ageH: 1 },
    { uid: 1, km: 3, aqi: null, ageH: 26 },
    { uid: 1, km: 3, aqi: 150, ageH: 26 },
    { uid: NaN, km: 1, aqi: 10, ageH: 1 },
  ]);
  assert.deepEqual(list.map((s) => s.uid), [1, 2]);
  assert.equal(list[0].aqi, 150);
});

/* ---------------- the station rule ---------------- */

test('pickStation: skips a dead nearest station for a fresh one a bit further away', () => {
  const r = pickStation([
    { uid: 1, km: 1.2, aqi: 210, ageH: 26.4 },     // nearest, but silent for a day
    { uid: 2, km: 8, aqi: 180, ageH: 0.5 },
    { uid: 3, km: 14, aqi: 240, ageH: 1 },
    { uid: 4, km: 60, aqi: 90, ageH: 0.5 },        // too far to count
  ]);
  assert.equal(r.pick.uid, 2);
  assert.deepEqual(r.area, { count: 2, min: 180, max: 240, km: 14 });
  assert.equal(r.stale, null);
  assert.equal(r.nearest.uid, 2);
});

test('pickStation: every close station stale -> no pick, explain with the nearest one', () => {
  const r = pickStation([
    { uid: 1, km: 1.2, aqi: null, ageH: 26.4 },
    { uid: 2, km: 3.7, aqi: null, ageH: 26.4 },
    { uid: 9, km: 130, aqi: 120, ageH: 0.5 },
  ]);
  assert.equal(r.pick, null);
  assert.equal(r.area, null);
  assert.equal(r.stale.uid, 1);
  assert.equal(r.nearest.uid, 9);                  // offered as "see nearest station instead"
});

test('pickStation: nothing within range -> no stale reason either', () => {
  const r = pickStation([{ uid: 9, km: 130, aqi: 120, ageH: 0.5 }]);
  assert.equal(r.pick, null);
  assert.equal(r.stale, null);
  assert.equal(r.nearest.km, 130);
});

test('pickStation: a working station 1,133 km away is not offered (Mumbai during the CPCB outage)', () => {
  const r = pickStation([
    { uid: 1, km: 2, aqi: null, ageH: 26.4 },
    { uid: 9, km: 1133, aqi: 95, ageH: 0.5 },
  ]);
  assert.equal(r.stale.uid, 1);
  assert.equal(r.nearest, null);
});

/* ---------------- bestForPoint end to end (fake upstreams) ---------------- */

test('bestForPoint: fresh station wins, and the lookups run in parallel', async () => {
  const [lat, lon] = [28.63, 77.22];
  const log = fakeFetch({
    bounds: () => [mapEntry(11, lat, lon, 2, 223, 0.4), mapEntry(12, lat, lon, 9, 300, 1)],
    geo: feedFor(11, 223, 0.4),
    feed: (uid) => feedFor(uid, 223, 0.4),
    model: modelBody(329),
  });
  const r = await bestForPoint(env, lat, lon);
  assert.equal(r.chosen, 'waqi');
  assert.equal(r.reason, 'station_close');
  assert.equal(r.nearest.uid, 11);
  assert.equal(r.station.aqi, 223);
  assert.equal(r.area.count, 2);
  assert.ok(log.maxInFlight >= 4, `only ${log.maxInFlight} lookups overlapped`);
  assert.ok(!log.calls.some((u) => u.includes('nominatim')), 'name search not needed when a station is close');
});

test('bestForPoint: Mumbai case (all close stations silent) -> model, reason station_stale', async () => {
  const [lat, lon] = [19.08, 72.88];
  fakeFetch({
    bounds: (span) => (span < 1
      ? [{ ...mapEntry(12454, lat, lon, 1.2, 0, 26.4), aqi: '-' }, { ...mapEntry(12455, lat, lon, 3.7, 0, 26.4), aqi: '-' }]
      : [mapEntry(99, lat, lon, 300, 140, 0.5)]),
    geo: { ...feedFor(12454, 160, 26.4), city: { name: 'Kurla', geo: [lat + 1.2 / 111.2, lon] } },
    model: modelBody(207),
  });
  const r = await bestForPoint(env, lat, lon);
  assert.equal(r.chosen, 'model');
  assert.equal(r.reason, 'station_stale');
  assert.equal(r.stale.uid, 12454);
  assert.ok(r.stationAgeH > 26 && r.stationAgeH < 27);
  assert.equal(r.model.aqi, 207);
});

test('bestForPoint: station feed older than the map said -> treated as stale', async () => {
  const [lat, lon] = [12.97, 77.59];
  fakeFetch({
    bounds: () => [mapEntry(5, lat, lon, 3, 99, 0.5)],
    feed: (uid) => feedFor(uid, 99, 30),
    model: modelBody(110),
  });
  const r = await bestForPoint(env, lat, lon);
  assert.equal(r.chosen, 'model');
  assert.equal(r.reason, 'station_stale');
  assert.equal(r.area, null);
  assert.equal(r.stale.ageH, 30);
});

test('bestForPoint: Bhubaneswar case (no station near) -> model, reason no_station_near', async () => {
  const [lat, lon] = [20.3, 85.82];
  const log = fakeFetch({
    bounds: (span) => (span < 1 ? [] : [mapEntry(77, lat, lon, 130, 174, 0.9)]),
    nominatim: { address: { city: 'Bhubaneswar Municipal Corporation' } },
    search: [],
    model: modelBody(206),
  });
  const r = await bestForPoint(env, lat, lon);
  assert.equal(r.chosen, 'model');
  assert.equal(r.reason, 'no_station_near');
  assert.equal(r.nearest.uid, 77);
  assert.ok(log.calls.some((u) => u.includes('keyword=Bhubaneswar&')), 'falls back to a name search for the city');
});

test('bestForPoint: model down and no close station -> the far station, reason model_failed', async () => {
  const [lat, lon] = [20.3, 85.82];
  fakeFetch({
    bounds: (span) => (span < 1 ? [] : [mapEntry(77, lat, lon, 130, 174, 0.9)]),
    feed: (uid) => feedFor(uid, 174, 0.9),
    model: undefined,
  });
  const r = await bestForPoint(env, lat, lon);
  assert.equal(r.chosen, 'waqi');
  assert.equal(r.reason, 'model_failed');
  assert.equal(r.station.aqi, 174);
});

test('bestForPoint: close station whose feed fails -> model, reason station_failed (not "no station near")', async () => {
  const [lat, lon] = [28.63, 77.22];
  fakeFetch({
    bounds: () => [mapEntry(11, lat, lon, 2, 223, 0.4)],
    feed: () => undefined,                         // the station's own feed doesn't load
    model: modelBody(300),
  });
  const r = await bestForPoint(env, lat, lon);
  assert.equal(r.chosen, 'model');
  assert.equal(r.reason, 'station_failed');
  assert.equal(r.nearest.uid, 11);
});

test('bestForPoint: everything down -> a clear 503', async () => {
  fakeFetch({ model: undefined });
  await assert.rejects(bestForPoint(env, 0, 0), (e) => e.status === 503);
});

/* ---------------- place search ---------------- */

test('placeQuery splits "name, region" and lower-cases the hint', () => {
  assert.deepEqual(placeQuery('Cuttack, Odisha'), { name: 'Cuttack', hint: 'odisha' });
  assert.deepEqual(placeQuery('Tokyo'), { name: 'Tokyo', hint: '' });
});

test('shapePlaces: rounds coordinates and ranks the region hint first', () => {
  const raw = [
    { name: 'Springfield', admin1: 'Missouri', country: 'United States', latitude: 37.21533, longitude: -93.29824, population: 166810 },
    { name: 'Springfield', admin1: 'Illinois', country: 'United States', latitude: 39.80172, longitude: -89.64371 },
    { name: 'Broken', latitude: null, longitude: 1 },
  ];
  const out = shapePlaces(raw, 'illinois');
  assert.equal(out.length, 2);
  assert.equal(out[0].region, 'Illinois');
  assert.deepEqual([out[1].lat, out[1].lon], [37.22, -93.3]);
});

test('places: asks the geocoder by name only and returns at most 8', async () => {
  const log = fakeFetch({
    geocode: { results: Array.from({ length: 10 }, (_, i) => ({ name: 'Cuttack', admin1: i === 3 ? 'Odisha' : 'X', country: 'India', latitude: 20.46, longitude: 85.88 })) },
  });
  const out = await places('Cuttack, Odisha');
  assert.equal(out.length, 8);
  assert.equal(out[0].region, 'Odisha');
  assert.ok(log.calls[0].includes('name=Cuttack&'), log.calls[0]);
  assert.deepEqual(await places('x'), []);
});

test('places: a name in a local script falls back to OpenStreetMap', async () => {
  const log = fakeFetch({
    geocode: {},                                   // GeoNames finds nothing for दिल्ली
    nominatim: [
      { name: 'Delhi', lat: '28.6328', lon: '77.2197', address: { state: 'Delhi', country: 'India' } },
      { name: 'Delhi', lat: '28.6664', lon: '77.2169', address: { state: 'Delhi', country: 'India' } },   // same place twice
    ],
  });
  const out = await places('दिल्ली');
  assert.deepEqual(out, [{ name: 'Delhi', region: 'Delhi', country: 'India', lat: 28.63, lon: 77.22, population: null }]);
  assert.ok(log.calls.some((u) => u.includes('nominatim.openstreetmap.org/search')));
});

test('places: a Latin name with no match does not ask OpenStreetMap', async () => {
  const log = fakeFetch({ geocode: {} });
  assert.deepEqual(await places('Zzyzxq'), []);
  assert.ok(!log.calls.some((u) => u.includes('nominatim')));
  assert.equal(nonLatin('São Paulo, Brazil'), false);
  assert.equal(nonLatin('東京'), true);
});

test('stationFeed: an unknown id is a clean 404, not an empty card', async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({ status: 'ok', data: { status: 'error', msg: 'Unknown ID' } }));
  await assert.rejects(stationFeed(env, 999999999), (e) => e.status === 404);
  globalThis.fetch = async () => new Response(JSON.stringify({ status: 'error', data: 'no such station' }));
  await assert.rejects(stationFeed(env, -1), (e) => e.status === 404);
});

/* ---------------- version ---------------- */

test('version matches in package.json, src/version.js and the page footer', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const page = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.equal(pkg.version, VERSION);
  assert.match(page, new RegExp(`id="appVersion">${VERSION.replace(/\./g, '\\.')}<`));
});

test('rule constants are what the README documents', () => {
  assert.deepEqual(RULE, { maxKm: 25, maxAgeH: 3, offerKm: 150 });
});
