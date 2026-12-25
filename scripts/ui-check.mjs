// Browser check of the page in headless Chrome (phone-sized window), driven
// over the DevTools protocol with no extra packages. Fakes GPS to time the
// location flow, and runs a place search.
//   node scripts/ui-check.mjs http://127.0.0.1:8787
// Screenshots go to .wrangler/shots/. Set CHROME to point at another Chrome.
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';

const BASE = (process.argv[2] || 'http://127.0.0.1:8787').replace(/\/$/, '');
const CHROME = process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = 9333;
const OUT = new URL('../.wrangler/shots/', import.meta.url);
mkdirSync(OUT, { recursive: true });

const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${PORT}`, '--window-size=390,844',
  `--user-data-dir=${new URL('../.wrangler/cdp-profile', import.meta.url).pathname.replace(/^\/(\w:)/, '$1')}`,
  '--no-first-run', '--no-default-browser-check', 'about:blank',
], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  };
  const send = (method, params = {}) => new Promise((res, rej) => {
    const n = ++id;
    pending.set(n, (msg) => (msg.error ? rej(new Error(`${method}: ${msg.error.message}`)) : res(msg.result)));
    ws.send(JSON.stringify({ id: n, method, params }));
  });
  return { send, close: () => ws.close() };
}

let failed = 0;
const report = (ok, name, note) => { if (!ok) failed++; console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name.padEnd(34)} ${note}`); };

try {
  let ver;
  for (let i = 0; i < 40 && !ver; i++) { await sleep(250); ver = await fetch(`http://127.0.0.1:${PORT}/json/version`).then((r) => r.json()).catch(() => null); }
  const browser = await connect(ver.webSocketDebuggerUrl);
  await browser.send('Browser.grantPermissions', { origin: BASE, permissions: ['geolocation'] });

  async function newPage() {
    const t = await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, { method: 'PUT' }).then((r) => r.json());
    const p = await connect(t.webSocketDebuggerUrl);
    await p.send('Page.enable');
    await p.send('Runtime.enable');
    await p.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    p.eval = async (expr) => (await p.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })).result.value;
    p.shot = async (name) => {
      const { data } = await p.send('Page.captureScreenshot', { format: 'png' });
      writeFileSync(new URL(`${name}.png`, OUT), Buffer.from(data, 'base64'));
    };
    // resolves when the hero card shows `text` (or any text if omitted); returns ms since `t0`
    p.waitFor = async (js, t0, limit = 25000) => {
      while (Date.now() - t0 < limit) { if (await p.eval(js).catch(() => false)) return Date.now() - t0; await sleep(100); }
      return null;
    };
    return p;
  }
  const heroShown = `!document.getElementById('hero').classList.contains('hidden') && document.getElementById('loader').classList.contains('hidden')`;
  const state = `({ label: document.getElementById('sourceLabel').textContent, aqi: document.getElementById('aqiValue').textContent,
    live: document.getElementById('liveText').textContent, notice: document.getElementById('notice').textContent,
    area: document.getElementById('areaLine').textContent, reason: document.getElementById('sourceReason').textContent })`;

  // the final GPS view is "Nearest station to you · ..." or "Estimate for Your location"
  const atYou = `/to you \\u00b7|Your location/.test(document.getElementById('sourceLabel').textContent)`;

  /* 1. first visit, GPS answers straight away (phone already has a fix) */
  {
    const p = await newPage();
    await p.send('Storage.clearDataForOrigin', { origin: BASE, storageTypes: 'local_storage' });
    await p.send('Emulation.setGeolocationOverride', { latitude: 28.6139, longitude: 77.209, accuracy: 50 });
    const t0 = Date.now();
    await p.send('Page.navigate', { url: `${BASE}/` });
    const ms = await p.waitFor(`${heroShown} && ${atYou}`, t0);
    const s = await p.eval(state);
    await p.shot('1-gps-ready');
    report(ms !== null, 'first visit, GPS ready', `${ms} ms · ${s.label} · AQI ${s.aqi} · ${s.area || 'no area line'}`);

    /* 1b. coming back: last reading painted at once, then refreshed.
       Timed inside the page, from the moment the HTML has arrived, so the
       network speed of this machine doesn't count. */
    await p.send('Page.addScriptToEvaluateOnNewDocument', { source: `
      new MutationObserver((_, obs) => {
        const h = document.getElementById('hero');
        if (h && !h.classList.contains('hidden')) {
          window.__paint = { at: performance.now() - performance.getEntriesByType('navigation')[0].responseEnd,
                             live: document.getElementById('liveText').textContent };
          obs.disconnect();
        }
      }).observe(document, { subtree: true, attributes: true, attributeFilter: ['class'] });` });
    const t1 = Date.now();
    await p.send('Page.reload', {});
    const shown = await p.waitFor(`!!window.__paint`, t1);
    const paint = await p.eval('window.__paint');
    const fresh = await p.waitFor(`${atYou} && document.getElementById('liveText').textContent !== 'Updating\\u2026'`, t1);
    report(shown !== null && paint.at < 500, 'return visit -> last reading at once',
      `${Math.round(paint?.at)} ms after the page arrived (shows "${paint?.live}") · fresh reading at ${fresh} ms`);
    p.close();
  }

  /* 2. GPS slow (8 s cold fix) on a first visit (nothing saved): approximate spot first, then the exact one */
  {
    const p = await newPage();
    await p.send('Storage.clearDataForOrigin', { origin: BASE, storageTypes: 'local_storage' });
    await p.send('Page.addScriptToEvaluateOnNewDocument', { source: `
      navigator.geolocation.getCurrentPosition = (ok, err, opt) => {
        if (opt && opt.maximumAge > 0) return setTimeout(() => err({ code: 3, message: 'timeout' }), opt.timeout);
        setTimeout(() => ok({ coords: { latitude: 20.2961, longitude: 85.8245, accuracy: 30 } }), 8000);
      };` });
    const t0 = Date.now();
    await p.send('Page.navigate', { url: `${BASE}/` });
    const first = await p.waitFor(heroShown, t0);
    const s1 = await p.eval(state);
    await p.shot('2a-gps-slow-interim');
    const final = await p.waitFor(atYou, t0);
    const s2 = await p.eval(state);
    await p.shot('2b-gps-slow-final');
    report(first !== null && first < 6000 && /precise (GPS|location)/.test(s1.notice), 'slow GPS -> approximate spot first', `${first} ms · ${s1.label} · "${s1.live}" · ${s1.notice.slice(0, 70)}`);
    report(final !== null, 'slow GPS -> exact reading arrives', `${final} ms · ${s2.label} · AQI ${s2.aqi} · notice: "${s2.notice}"`);
    p.close();
  }

  /* 3. worldwide search: Cuttack */
  {
    const p = await newPage();
    await p.send('Emulation.setGeolocationOverride', { latitude: 28.6139, longitude: 77.209, accuracy: 50 });
    await p.send('Page.navigate', { url: `${BASE}/` });
    await p.waitFor(`${heroShown} && ${atYou}`, Date.now());
    await p.eval(`(() => { const i = document.getElementById('searchInput'); i.value = 'Cuttack'; i.dispatchEvent(new Event('input')); })()`);
    const t0 = Date.now();
    const ms = await p.waitFor(`[...document.querySelectorAll('#results li')].some(li => li.textContent.includes('Odisha'))`, t0);
    const rows = await p.eval(`[...document.querySelectorAll('#results li')].slice(0, 6).map(li => li.innerText.replace(/\\n/g, ' / '))`);
    await p.shot('3a-search-results');
    report(ms !== null, 'search "Cuttack" -> places listed', `${ms} ms · ${JSON.stringify(rows)}`);
    await p.eval(`[...document.querySelectorAll('#results li')].find(li => li.textContent.includes('Odisha')).click()`);
    const t1 = Date.now();
    const ms2 = await p.waitFor(`${heroShown} && document.getElementById('sourceLabel').textContent.includes('Cuttack')`, t1);
    const s = await p.eval(state);
    await p.shot('3b-search-opened');
    report(ms2 !== null, 'open Cuttack -> reading for the spot', `${ms2} ms · ${s.label} · AQI ${s.aqi} · ${s.reason.slice(0, 70)}`);
    p.close();
  }

  /* 4. Windows laptop window (1366x768): two columns, installable, no iPhone tips */
  {
    const p = await newPage();
    await p.send('Storage.clearDataForOrigin', { origin: BASE, storageTypes: 'local_storage' });
    await p.send('Emulation.setDeviceMetricsOverride', { width: 1366, height: 768, deviceScaleFactor: 1, mobile: false });
    await p.send('Emulation.setGeolocationOverride', { latitude: 28.6139, longitude: 77.209, accuracy: 50 });
    await p.send('Page.navigate', { url: `${BASE}/` });
    const ms = await p.waitFor(`${heroShown} && ${atYou} && !document.getElementById('forecast').classList.contains('hidden')`, Date.now());
    const lay = await p.eval(`(() => {
      const h = document.getElementById('hero').getBoundingClientRect(), q = document.getElementById('forecast').getBoundingClientRect();
      return { sideBySide: h.right <= q.left, wide: document.querySelector('main').getBoundingClientRect().width,
        manifest: !!document.querySelector('link[rel=manifest]'), notice: document.getElementById('notice').textContent,
        sideways: document.documentElement.scrollWidth > innerWidth };
    })()`);
    const inst = await p.send('Page.getInstallabilityErrors');
    await p.shot('4-desktop');
    report(ms !== null && lay.sideBySide && !lay.sideways, 'desktop: two columns, no sideways scroll', `main ${Math.round(lay.wide)} px wide`);
    report(lay.manifest && !inst.installabilityErrors.length, 'desktop: installable (Chrome/Edge)', inst.installabilityErrors.map((e) => e.errorId).join(', ') || 'no installability errors');
    report(!/Home Screen|iPhone|Safari/.test(lay.notice), 'desktop: no iPhone-only tips', lay.notice || 'no notice');
    // keyboard search: type, Down, Enter
    await p.eval(`document.getElementById('searchInput').focus()`);
    await p.send('Input.insertText', { text: 'Paris' });
    await p.waitFor(`document.querySelectorAll('#results li[tabindex]').length > 0`, Date.now());
    for (const [key, vk] of [['ArrowDown', 40], ['Enter', 13]]) {
      for (const type of ['keyDown', 'keyUp']) await p.send('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
    }
    const kms = await p.waitFor(`${heroShown} && /Paris/.test(document.getElementById('sourceLabel').textContent)`, Date.now());
    report(kms !== null, 'desktop: keyboard search (Down, Enter)', `${kms} ms · ${(await p.eval(state)).label}`);
    p.close();
  }

  /* 5. Windows, location blocked: rough area + how to fix it in the browser */
  {
    await browser.send('Browser.setPermission', { origin: BASE, permission: { name: 'geolocation' }, setting: 'denied' });
    const p = await newPage();
    await p.send('Storage.clearDataForOrigin', { origin: BASE, storageTypes: 'local_storage' });
    await p.send('Emulation.setDeviceMetricsOverride', { width: 1366, height: 768, deviceScaleFactor: 1, mobile: false });
    await p.send('Page.navigate', { url: `${BASE}/` });
    const ms = await p.waitFor(`${heroShown} && document.getElementById('notice').textContent.length > 0`, Date.now());
    const s = await p.eval(state);
    report(ms !== null && /address bar/.test(s.notice) && !/iPhone|Safari/.test(s.notice), 'Windows: location blocked -> fix shown', `${ms} ms · ${s.label} · "${s.notice.slice(0, 90)}..."`);
    await browser.send('Browser.setPermission', { origin: BASE, permission: { name: 'geolocation' }, setting: 'granted' });
    p.close();
  }
  browser.close();
} catch (e) {
  failed++;
  console.log('FAIL  ui-check crashed:', e.message);
} finally {
  chrome.kill();
}
console.log(failed ? `\n${failed} UI check(s) failed` : '\nall UI checks passed');
process.exit(failed ? 1 : 0);
