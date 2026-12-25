# Live AQI

A small web app that shows the air quality where you are. I made it for my iPhone first; since v1.2 it also works properly on Windows and other desktop browsers. It runs on Cloudflare Workers, with an hourly history stored in Cloudflare D1.

Live: https://samarth-aqi.samarth0205.workers.dev

<img src="docs/screenshot.png" alt="Live AQI showing Bhubaneswar: AQI 100, pollutant tiles, PM2.5 forecast and a 7 day history chart" width="360">

## Why I built it

I'm in Bhubaneswar, and the closest WAQI ground station is about 240 km away in West Bengal. Most AQI apps show that station's number anyway, which says nothing about the air here. I wanted an app that tells me which source it used and why, and falls back to a model estimate when no station is close.

## What it does

- Shows US AQI, the main pollutant, PM2.5/PM10/O3/NO2/SO2/CO sub-indices, temperature, humidity and wind
- Picks between a measured reading (WAQI ground station) and a model estimate (Open-Meteo, based on Copernicus CAMS) and labels which one you're looking at
- Lets you switch to the other source with one tap, so you can compare
- Has a 4 day PM2.5 forecast
- Draws hourly AQI for the last 7 or 30 days, with tap-to-inspect on the chart
- Finds any city or town in the world, including ones with no station of their own (Cuttack, for example), and reads the air at that spot. Names typed in a local script, like दिल्ली or 東京, are looked up on OpenStreetMap. WAQI stations can still be searched by name too
- Says how much the stations around you disagree, like "8 stations within 10 km read 212–360 right now"
- Opens fast. The last reading shows straight away, and if GPS is slow it shows your rough area first and swaps in the exact spot when the fix comes in
- Works as a home-screen app on iPhone, including a fix for iOS blocking location in home-screen apps
- Fits the screen it's on: one column on a phone, two columns on a laptop or desktop. Chrome and Edge on Windows can install it as an app with the Install app button, and search works from the keyboard
- If location is blocked, the page says how to turn it back on for that device: iPhone settings, the Android address bar, or the Windows browser and Windows location settings

## How it picks a source

The rule runs on the server (`bestForPoint` in `src/sources.js`):

1. Collect every WAQI station around the point. A close map scan, a wide map scan and the geo feed all run at once, since each one misses things (the geo feed once matched Bhubaneswar to Lhasa). If none of them has a station within 25 km, the backend reverse geocodes the city with Nominatim and searches WAQI by name.
2. Use the nearest station that is within 25 km and reported in the last 3 hours. A dead station next door doesn't hide a working one a few km further out.
3. Otherwise use the Open-Meteo estimate for the exact point.
4. If Open-Meteo is down, show the nearest live station within 150 km with a warning instead of nothing.

A station further than 150 km is never offered as "the nearest station". During the December outage, Mumbai's link pointed at a working station 1,133 km away, which said nothing about Mumbai.

The page shows the reason in plain words, for example "No working WAQI station within 150 km, so this is a model estimate for the exact spot." (that one is Cuttack).

One thing I found while testing: in November 2026, every WAQI station in Mumbai and Bangalore had been offline since June. The rule handles that on its own. Stale stations get skipped and the model is used. It happened again on 23 December 2026, when the CPCB feed stopped for Mumbai, Bangalore, Chennai and Hyderabad at once. The page then says the stations there aren't reporting and how long they've been silent.

## Architecture

```
iPhone / Windows / any browser
   │  GET /api/...
   ▼
Cloudflare Worker (src/worker.js)
   ├── sources.js   WAQI, Open-Meteo, Nominatim, place search + the source rule
   ├── history.js   hourly history in D1
   └── public/      the page (one HTML file + prebuilt Tailwind CSS), app manifest and icons

Cron, 7 minutes past every hour → history.js records a reading for each tracked place
```

The WAQI token is a Worker secret. The page never sees it, and all API calls go through the Worker. Upstream responses are cached at the Cloudflare edge (station feeds for 10 minutes, model data for 15, searches for a day), which keeps the app fast and well inside WAQI's rate limits.

### API

| Endpoint | Returns |
|---|---|
| `GET /api/aqi?lat=&lon=` | best reading for a point, the reason, and both sources |
| `GET /api/station?uid=` | one WAQI station |
| `GET /api/search?q=` | WAQI station search |
| `GET /api/places?q=` | any city or town: name, region, country, lat, lon (`Cuttack, Odisha` puts Odisha matches first) |
| `GET /api/place?q=` | best live station for a city name |
| `GET /api/history?lat=&lon=&days=7\|30` | hourly AQI points, each marked `waqi` or `model` |
| `GET /api/whereami` | rough city-level location from Cloudflare's IP data |
| `GET /api/health` | liveness check and app version |

Only GET is allowed. Coordinates and text inputs are validated before anything is sent upstream.

### History

- The first time a place is opened, the backend fills in the past 30 days from Open-Meteo's hourly data, so the chart is useful straight away.
- After that, the cron job stores one reading per hour from whichever source the rule picks.
- Any place you open gets a history: your GPS spot, a city chip, or a station you searched for (Singapore, Tokyo and so on).
- It tracks the 12 most recently opened places. Each place remembers its nearest station, so the hourly job needs at most 2 upstream requests per place and stays within the Workers free plan's limit of 50. If that station goes quiet, the place forgets it and the next run looks for another one. Readings older than 35 days are deleted.
- If the chart window has big holes (an upstream outage, or a place that dropped out of the hourly job for a while), the missing hours are filled from Open-Meteo's archive when the chart is opened.

The schema is in `schema.sql`: a `places` table and a `readings` table keyed by place and hour.

## Location and privacy

- GPS is rounded to 2 decimal places (about 1 km) on the phone before it is sent anywhere. AQI doesn't change at that scale.
- The history database stores those rounded points and AQI numbers. No accounts and no personal data.
- iOS often refuses location to home-screen web apps even when Safari has permission. To get around that, the app saves your last GPS spot in the link (`#home=lat,lon`) when you add it to the home screen. If live GPS is blocked and your IP location is more than 100 km from the saved spot, it assumes you're travelling and uses the IP city.

## Run it yourself

You need Node 22+ and a free Cloudflare account. Get a WAQI token from https://aqicn.org/data-platform/token/.

```bash
npm install
echo "WAQI_TOKEN=your_token_here" > .dev.vars

# create the history database, then put its id in wrangler.jsonc
npx wrangler d1 create aqi-history
npx wrangler d1 execute aqi-history --local --file schema.sql

npm run dev          # builds the CSS, runs on http://127.0.0.1:8787
```

To deploy:

```bash
npx wrangler login
npx wrangler secret bulk .dev.vars
npx wrangler d1 execute aqi-history --remote --file schema.sql
npm run deploy
```

If you change classes in `public/index.html`, run `npm run css` to rebuild `public/app.css`. The deploy script does this for you.

## Tests

```bash
npm test                                         # the source rule, offline, with faked WAQI/Open-Meteo answers
npm run smoke                                    # every endpoint on the live site, with real data
npm run smoke -- http://127.0.0.1:8787           # same, against wrangler dev
node scripts/ui-check.mjs http://127.0.0.1:8787  # the page in headless Chrome, phone and desktop sizes
```

The unit tests cover the cases I actually ran into: a fresh station in Delhi, Mumbai's silent stations, Bhubaneswar with nothing nearby, a station whose feed is older than the map says, and Open-Meteo being down. The UI check fakes GPS twice (a fix the phone already has, and an 8 second cold fix), times how long each takes to show a reading, runs a place search, checks the desktop layout, install support, keyboard search and the blocked-location message on Windows, and saves screenshots to `.wrangler/shots/`.

## Limits

- Numbers use the US EPA AQI scale. India's CPCB scale has different breakpoints, so values on Indian government sites won't match.
- Model estimates can be well off from ground readings. In Delhi I saw the model at 209 while the station measured 344, so treat model numbers as a rough guide.
- The model isn't off by a fixed amount, so there's nothing simple to correct. On 24 December 2026 I compared it with 17 fresh stations across India, Nepal and Tibet: the typical station/model ratio was 1.08, but single stations ran from 0.5x to 4.5x, and Delhi's own stations spread from 285 to 400 at the same hour. Scaling the model would add error, so the app shows it as is.
- I wanted CPCB station data as a third source, but data.gov.in needs Aadhaar verification for an API key, so I left it out.

## Versions

1.2.0 (25 December 2026)
- Works on Windows and other desktop browsers. On a laptop the page splits into two columns and uses the full width, so there are no empty black bands at the sides. The background picks up a faint glow in the current AQI colour.
- Chrome and Edge can install it as an app. Search works with the arrow keys and Enter.
- When location is blocked, the message now explains the fix for the device you're on instead of always giving iPhone steps.
- Search understands local scripts. Type दिल्ली or 東京 and OpenStreetMap finds it.
- History fills its own gaps, and only stores hours that have finished.
- No more spinner flash on auto refresh.
- A station that stops answering is dropped and the app falls back to the model. Asking for a station that doesn't exist returns a proper 404.

1.1.1
- In Mumbai, "see nearest station" pointed to one 1,133 km away. Stations more than 150 km off are no longer offered.

1.1.0
- Faster location: the last reading shows at once, then your rough area, then the exact spot.
- Worldwide search.
- Uses the nearest station that has reported in the last 3 hours, and unit tests for that rule.

## Data sources

- [World Air Quality Index Project](https://waqi.info) for ground station readings
- [Open-Meteo](https://open-meteo.com) air quality and weather APIs (Copernicus CAMS data, CC BY 4.0)
- [Nominatim / OpenStreetMap](https://nominatim.openstreetmap.org) for place names
- [Open-Meteo geocoding](https://open-meteo.com/en/docs/geocoding-api) (GeoNames data) for the city and town search

Built by Samarth Srivastava.
