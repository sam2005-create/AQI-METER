// Smoke test against a running copy of the app (real upstream data).
//   npm run smoke                          -> the live site
//   npm run smoke -- http://localhost:8787 -> wrangler dev
// Prints one line per check and exits 1 if any check fails.
import { readFileSync } from 'node:fs';

const BASE = (process.argv[2] || 'https://samarth-aqi.samarth0205.workers.dev').replace(/\/$/, '');
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
let failed = 0;

async function check(name, path, verify) {
  const t0 = Date.now();
  try {
    const res = await fetch(BASE + path);
    const body = res.headers.get('content-type')?.includes('json') ? await res.json() : await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status} ${JSON.stringify(body).slice(0, 120)}`);
    const note = verify(body) || '';
    console.log(`ok    ${name.padEnd(26)} ${String(Date.now() - t0).padStart(5)} ms  ${note}`);
  } catch (e) {
    failed++;
    console.log(`FAIL  ${name.padEnd(26)} ${String(Date.now() - t0).padStart(5)} ms  ${e.message}`);
  }
}
const must = (cond, msg) => { if (!cond) throw new Error(msg); };

const reading = (r) => {
  must(['waqi', 'model'].includes(r.chosen), `chosen=${r.chosen}`);
  const shown = r.chosen === 'waqi' ? r.station : r.model;
  must(Number.isFinite(Number(shown?.aqi)), 'no AQI number');
  must(r.chosen !== 'waqi' || r.stationAgeH <= r.rule.maxAgeH || r.reason === 'model_failed', 'stale station shown');
  const area = r.area ? `, ${r.area.count} stations ${r.area.min}-${r.area.max}` : '';
  return `${r.chosen}/${r.reason} AQI ${shown.aqi}${r.nearest ? `, nearest ${Math.round(r.nearest.km)} km` : ''}${area}`;
};

await check('page', '/', (html) => {
  must(html.includes('<title>Live AQI</title>'), 'page title missing');
  must(html.includes(`id="appVersion">${version}<`), `page is not v${version}`);
  return `v${version}`;
});
await check('health', '/api/health', (b) => { must(b.ok && b.version === version, `version ${b.version}`); return `v${b.version}`; });
for (const [city, lat, lon] of [
  ['Bhubaneswar', 20.3, 85.82], ['Delhi', 28.63, 77.22], ['Mumbai', 19.08, 72.88],
  ['Kolkata', 22.57, 88.36], ['London', 51.51, -0.13], ['Sao Paulo', -23.55, -46.63],
]) await check(`aqi ${city}`, `/api/aqi?lat=${lat}&lon=${lon}`, reading);
await check('places Cuttack, Odisha', '/api/places?q=Cuttack%2C%20Odisha', (l) => {
  must(l.length && l[0].region === 'Odisha', `first: ${JSON.stringify(l[0])}`);
  return `${l.length} places, first ${l[0].name}, ${l[0].region} (${l[0].lat}, ${l[0].lon})`;
});
await check('places Reykjavik', '/api/places?q=Reykjavik', (l) => { must(l[0]?.country === 'Iceland', 'not found'); return `${l[0].name}, ${l[0].country}`; });
await check('places दिल्ली (Hindi)', `/api/places?q=${encodeURIComponent('दिल्ली')}`, (l) => { must(l[0]?.country === 'India', `first: ${JSON.stringify(l[0])}`); return `${l[0].name}, ${l[0].region}`; });
await check('stations Paris', '/api/search?q=Paris', (l) => { must(l.length > 0, 'no stations'); return `${l.length} stations`; });
await check('history Bhubaneswar', '/api/history?lat=20.3&lon=85.82&days=7', (h) => { must(h.points.length > 24, `${h.points.length} points`); return `${h.points.length} hourly points`; });
await check('app manifest + icons', '/manifest.webmanifest', (m) => {
  const man = typeof m === 'string' ? JSON.parse(m) : m;
  must(man.display === 'standalone' && man.icons?.length >= 2, 'manifest incomplete');
  return `${man.icons.length} icons`;
});
for (const icon of ['/icons/icon-192.png', '/icons/icon-512.png', '/icons/maskable-512.png', '/icons/icon-32.png']) {
  const res = await fetch(BASE + icon);
  const ok = res.ok && res.headers.get('content-type')?.includes('png');
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${icon.padEnd(26)}           HTTP ${res.status}`);
}
// wrong input must give a clear error, not a server error
for (const [name, path, want] of [
  ['bad input -> 400', '/api/aqi?lat=999&lon=0', 400],
  ['unknown station -> 404', '/api/station?uid=999999999', 404],
]) {
  const res = await fetch(BASE + path);
  if (res.status === want) console.log(`ok    ${name.padEnd(26)}           ${(await res.json()).error}`);
  else { failed++; console.log(`FAIL  ${name}: got HTTP ${res.status}`); }
}

console.log(failed ? `\n${failed} check(s) failed against ${BASE}` : `\nall checks passed against ${BASE}`);
process.exit(failed ? 1 : 0);
