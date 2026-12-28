'use strict';
// Offline browser fixture: never starts server.js, contacts the station, or sends email.
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), http = require('node:http');
const { chromium, webkit } = require('playwright');
const { METRICS: WEATHER, normalizeRequest } = require('../lib/weather-history');
const { METRICS: WATER } = require('../lib/water-data');
const chart = require('../public/history-chart');
const { historyHealth, expectedDaily } = require('../lib/history-alerts');
const quality = require('../public/sensor-quality');
const { expectedReportingDate } = require('../public/daily-summary');
const HOUR = 3600000, now = Date.now(), end = Math.floor(now / HOUR) * HOUR;
const screenshotRoot = path.resolve(__dirname, '../artifacts/dashboard');
const screenshotWidths = new Map([[393, 'phone'], [1440, 'desktop']]);
async function reviewScreenshot(page, engine, width, view, selector) {
  if (!screenshotWidths.has(width) && !(width === 320 && view === 'current-readings-long')) return;
  fs.mkdirSync(screenshotRoot, {recursive:true});
  const file = path.join(screenshotRoot, `${engine.name()}-${screenshotWidths.get(width) || '320'}-${view}.png`);
  if (selector) await page.locator(selector).screenshot({path:file,animations:'disabled'});
  else {
    await page.evaluate(() => scrollTo(0, 0));
    await page.screenshot({path:file,animations:'disabled',fullPage:false});
  }
}
const catalog = [...Object.values(WEATHER), ...Object.values(WATER)].map(m => ({ ...m,
  resolutions: m.resolutions || ['10m', 'hourly', 'daily'],
  coverage: Object.fromEntries((m.resolutions || ['10m', 'hourly', 'daily']).map(r => {
    const step = r === '10m' ? HOUR / 6 : r === 'hourly' ? HOUR : 24 * HOUR;
    return [r, { start: end - 90 * 24 * HOUR, first: end - 90 * 24 * HOUR + step, last: end }];
  }))
}));
function series(id, resolution, hours, finish = end) {
  const metric = catalog.find(m => m.id === id);
  const step = resolution === '10m' ? HOUR / 6 : resolution === 'hourly' ? HOUR : 24 * HOUR;
  const points = Array.from({ length: Math.round(hours * HOUR / step) }, (_, i) => {
    const value = id === 'rain' ? (resolution === '10m' ? .2 : 1.2) :
      ['leslie-storage', 'connolly-storage'].includes(id) ? 78 + i / 50 : id === 'condamine-warwick-level' ? 2 + i / 50 :
      id === 'condamine-level' ? 1 + i / 500 : 20;
    return { t: finish - hours * HOUR + (i + 1) * step, value, min: null, max: null, estimated: false };
  });
  return { metric, resolution, start: finish - hours * HOUR, end: finish, intervalSeconds: step / 1000,
    points, latest: points.at(-1), missing: 0, note: 'Offline fixture', subtitle: 'Saved readings · AEST' };
}
let mode = 'fresh', waterReadingMode = 'fresh', historyMode = 'fresh', requests = [];
let historyResponseGate = null;
let currentMode = 'fresh', weatherOffset = 0, skycamFailNewest = false, skycamAttempts = 0;
let skycamEmptyNewest = false;
let skycamIncomingSequence = 0;
const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGNU8Y5iYGBgYmBgYGBgAAAJYADNjl9iMQAAAABJRU5ErkJggg==', 'base64');
const cameraFrames = [
  {id:'fixture-old', url:'/skycam/fixture-old.jpg', capturedAt:new Date(now - 10 * 60000).toISOString()},
  {id:'fixture-new', url:'/skycam/fixture-new.jpg', capturedAt:new Date(now - 60000).toISOString()}
];
function currentRecord(overrides = {}) {
  const local = new Date(now + weatherOffset + 10 * HOUR).toISOString();
  const values = quality.currentSensors.map(key => key === '7' ? 1000 : key === '6' ? 400 : key === '3' ? 50 : key === '21' ? 13.8 : key === '23' ? 10 : key === '32' ? 0 : 20);
  values[1] = 312.3; // Reserve all three bearing digits plus the degree sign.
  values[3] = currentMode === 'partial' ? 25.7 : 23.4;
  if (currentMode === 'partial') { values[28] = 'NaN'; values[20] = -100; }
  for (const [index, value] of Object.entries(overrides)) values[Number(index)] = value;
  return [local.slice(0,10).replaceAll('-', '/'), local.slice(11,19), ...values].join(',');
}
function dailyRecord() {
  const local = new Date(Date.parse(expectedReportingDate(now) + 'T00:00:00Z') + 24 * HOUR).toISOString();
  const values = Array(41).fill(20); values[34] = values[35] = values[36] = 1000;
  return [local.slice(0,10).replaceAll('-', '/'), '09:00:00', ...values].join(',');
}
function water() {
  const readings = Object.fromEntries(Object.keys(WATER).map(id => [id, { value: id === 'leslie-storage' ? 78.5 :
    id === 'connolly-storage' ? 100 : id === 'connolly-volume' ? 2166 : id === 'leslie-volume' ? 83210 : id === 'condamine-flow' ? 37.2 : id === 'condamine-level' ? 1.668 : 5.34,
    t: now - 60000, capacity: id === 'leslie-volume' ? 106000 : id === 'connolly-volume' ? 2166 : null }]));
  for (const [primary, secondary] of [['leslie-storage','leslie-volume'],['connolly-storage','connolly-volume'],['condamine-level','condamine-flow']]) {
    if (waterReadingMode === 'different-times') readings[secondary].t -= primary.startsWith('connolly-') ? 24 * HOUR : HOUR;
    if (waterReadingMode === 'same-label-different-times') {
      readings[primary].t = Math.floor((now - 60000) / 60000) * 60000 + 1000;
      readings[secondary].t = readings[primary].t + 1;
    }
    if (waterReadingMode === 'different-availability') Object.assign(readings[secondary], {lastAvailable:true, latestValueAvailable:false, latestObservedAt:now});
    if (waterReadingMode === 'missing-secondary') readings[secondary] = null;
  }
  if (waterReadingMode === 'long-values') {
    readings['leslie-storage'].value = 82.54; readings['leslie-volume'].value = 106000;
    readings['condamine-level'].value = 12.345; readings['condamine-flow'].value = 123.456;
  }
  const row = readings['condamine-warwick-level'];
  if (mode === 'watch') row.value = 6;
  if (mode === 'near') row.value = 6.5;
  if (mode === 'above') row.value = 7.21;
  if (mode === 'at') row.value = 7;
  if (mode === 'stale') { row.t = now - HOUR; row.value = 6.8; }
  if (mode === 'missing') readings['condamine-warwick-level'] = null;
  if (mode === 'invalid-latest') { row.value=6.8; row.lastAvailable=true; row.latestValueAvailable=false; row.latestObservedAt=now; }
  const preview = series('condamine-warwick-level', 'hourly', 168);
  if (mode === 'missing') { preview.points.forEach(p => p.value = null); preview.latest = null; preview.missing = 168; }
  return { catalog: catalog.filter(m => m.water), readings, collector: { enabled: true }, imports: Object.fromEntries(
    ['leslie-daily', 'condamine-level-backfill', 'condamine-flow-backfill', 'condamine-warwick-live', 'connolly-current'].map(id => [id, { complete: true, lastSuccess:new Date(now).toISOString() }])),
    series: [series('leslie-storage', 'daily', 720), preview, series('condamine-level', 'hourly', 168), series('connolly-storage', 'daily', 720)] };
}
const publicRoot = path.resolve(__dirname, '../public');
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  // Serve the complete production pages and scripts. Every station/provider
  // response below is local, including camera image bytes; external traffic is blocked.
  if (url.pathname === '/weather') {
    if (currentMode === 'hang') return;
    if (currentMode === 'error') { res.statusCode=503; return res.end('Fixture unavailable'); }
    if (currentMode === 'fresh' && weatherOffset === 0) res.setHeader('X-TWL-Estimate', '182.5');
    return res.end(currentMode === 'malformed' ? 'broken record' : currentRecord());
  }
  if (url.pathname === '/daily') return res.end(dailyRecord());
  if (url.pathname === '/ping') {
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({stationObservedAt:new Date(Math.floor((now + weatherOffset) / 1000) * 1000).toISOString(),lastWeatherPoll:new Date(now).toISOString(),dailyUpToDate:true,dailySummaryDate:expectedReportingDate(now)}));
  }
  if (url.pathname === '/skycam/history') { res.setHeader('Content-Type','application/json'); return res.end(JSON.stringify({images:cameraFrames})); }
  if (url.pathname.startsWith('/skycam/')) {
    res.setHeader('Cache-Control','no-store');
    if (url.pathname.includes('fixture-new')) {
      skycamAttempts++;
      if (skycamEmptyNewest) { res.setHeader('Content-Type','image/jpeg'); return res.end(); }
      if (skycamFailNewest) {res.statusCode=503;return res.end();}
    }
    res.setHeader('Content-Type','image/png'); return res.end(pixel);
  }
  if (url.pathname.startsWith('/api/')) {
    res.setHeader('Content-Type', 'application/json');
    if (url.pathname === '/api/alerts/history') {
      if(historyMode==='error') { res.statusCode=503;return res.end(JSON.stringify({error:'Offline fixture'})); }
      return res.end(JSON.stringify(historyHealth({enabled:true,ready:true,streams:{
        mem3:new Date(now-(historyMode==='stale'?2*HOUR:10*60000)).toISOString(),
        mem2:new Date(now-HOUR).toISOString(),mem1:new Date(expectedDaily(now)).toISOString()
      },completeness:{checked:true,streams:{
        mem3:{checked:true,unresolvedGaps:historyMode==='gaps'?2:0,missingIntervals:historyMode==='gaps'?4:0,firstMissingAt:new Date(now-4*HOUR).toISOString(),lastMissingAt:new Date(now-3*HOUR).toISOString()},
        mem2:{checked:true},mem1:{checked:true}
      }}},now)));
    }
    if (url.pathname === '/api/system-health') return res.end(JSON.stringify({checkedAt:new Date(now).toISOString(),status:'degraded',checks:{
      storage:{status:'ok',freeBytes:4*1024**3,dbBytes:256*1024**2},
      backups:{status:'pending',lastSuccess:new Date(now-6*HOUR).toISOString(),offsiteConfigured:false,offsiteLastSuccess:null},
      retention:{status:'waiting-for-backup',days:15,lastRun:null},
      database:{status:'ok',lastWrite:new Date(now-60000).toISOString()},
      live:{status:'ok',observedAt:new Date(now).toISOString()},
      history:{status:'incomplete',completeness:{checked:true,unresolvedGaps:2}}
    }}));
    if (url.pathname === '/api/radar' || url.pathname === '/api/forecast') {res.statusCode=503;return res.end(JSON.stringify({error:'Offline fixture'}));}
    if (url.pathname === '/api/access-request') return res.end(JSON.stringify({enabled:false}));
    if (url.pathname === '/api/alerts/config') return res.end(JSON.stringify({ enabled: false }));
    if (url.pathname === '/api/water') return res.end(JSON.stringify(water()));
    if (url.pathname === '/api/trends') {
      const daily = url.searchParams.get('view') === 'daily';
      const thermal = daily ? undefined : Array.from({ length:144 }, (_, i) =>
        i === 88 ? null : Math.round((260 - 165 * Math.exp(-((i-71)**2)/490) + 9 * Math.cos(i/4))*10)/10);
      return res.end(JSON.stringify({ catalog, thermal, series: catalog.filter(m => !m.water).map(m => series(m.id, daily ? 'daily' : '10m', daily ? 720 : 24)) }));
    }
    if (url.pathname === '/api/history') {
      try {
        const request = normalizeRequest(Object.fromEntries(url.searchParams));
        const soilQuery = request.resolution === 'daily' && [8760,8784].includes(request.hours) &&
          /^(?:ground|rain|soil-(?:temp|moisture)-(?:10|20|30|40))$/.test(request.metric);
        const rainComparison = request.resolution === '10m' && (
          (request.metric === 'rain' && request.hours === 49) ||
          (request.metric.startsWith('soil-moisture-') && request.hours === 26));
        if (soilQuery || rainComparison) {
          // A dry baseline, rain at 1 pm three days ago, a later rise at
          // 10 and 20 cm, and one missing daily reading. Stay on the real
          // station clock, independent of CI location and daylight saving.
          const daily = Math.floor((now + HOUR)/(24*HOUR)) * 24 * HOUR - HOUR;
          const rainEnd = daily - 48 * HOUR, shower = rainEnd - 20 * HOUR;
          const item = series(request.metric, request.resolution, request.hours, request.end);
          const depth = Number(request.metric.split('-').at(-1));
          for (const point of item.points) {
            if (request.metric === 'rain') {
              point.value = point.t === (request.resolution === 'daily' ? rainEnd : shower) ? 12.4 : 0;
            } else if (request.resolution === '10m') {
              point.value = 20 + (depth <= 20 && point.t >= shower + depth / 10 * HOUR ? 2 : 0);
            } else if (request.metric.startsWith('soil-moisture')) {
              const age = (daily-point.t)/(24*HOUR);
              point.value = depth === 30 && age === 29 ? null : 22 + 4 * Math.sin(age / 6 + depth / 10);
            } else point.value = 21.8;
          }
          return res.end(JSON.stringify({series:[item]}));
        }
        requests.push(request);
        const metric = catalog.find(m => m.id === request.metric);
        const window = chart.navigationWindow(request.end - request.hours * HOUR, request.end, [request.resolution], now, request.resolution, metric);
        const body = JSON.stringify({ catalog, series: [series(metric.id, window.resolution, window.hours, window.end)] });
        const reply = () => { if (!res.destroyed) res.end(body); };
        if (historyResponseGate) { historyResponseGate.then(reply); return; }
        return reply();
      } catch (e) { res.statusCode = 400; return res.end(JSON.stringify({ error: e.message })); }
    }
    res.statusCode = 404; return res.end('{}');
  }
  const file = path.resolve(publicRoot, '.' + decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname));
  if (!file.startsWith(publicRoot + path.sep)) { res.statusCode = 403; return res.end(); }
  try {
    if (file.endsWith('.html')) {
      const html = fs.readFileSync(file, 'utf8');
      res.setHeader('Content-Type', 'text/html'); return res.end(html);
    }
    res.setHeader('Content-Type', file.endsWith('.css') ? 'text/css' : file.endsWith('.js') ? 'text/javascript' : file.endsWith('.svg') ? 'image/svg+xml' : 'application/octet-stream');
    res.end(fs.readFileSync(file));
  } catch { res.statusCode = 404; res.end(); }
});
async function ready(page) {
  await page.waitForFunction(() => document.querySelector('#warwickBridge')?.dataset.state);
  await page.waitForFunction(() => document.querySelectorAll('.water-reference-line').length === 3);
}
async function assertDark(page) {
  assert.deepEqual(await page.evaluate(() => ({
    theme: document.documentElement.dataset.theme,
    scheme: getComputedStyle(document.documentElement).colorScheme,
    toggle: Boolean(document.querySelector('#themeToggleBtn')),
    chrome: document.querySelector('meta[name="theme-color"]').content
  })), { theme:'dark', scheme:'dark', toggle:false, chrome:'#0d1722' });
}
async function historyReady(page, resolution, hours) {
  await page.waitForFunction(({ resolution, hours }) => document.querySelector('.history-body')?.dataset.state === 'ready' &&
    document.querySelector('[data-resolution="' + resolution + '"]')?.getAttribute('aria-pressed') === 'true' &&
    (hours === undefined || document.querySelector('#historyRange').value === String(hours)), { resolution, hours });
}
async function queuedHistoryReopen(page, selector) {
  // Hold the new response until the previous dialog's queued close event has
  // fired, so this checks the cleanup race independently of network timing.
  let release;
  historyResponseGate = new Promise(resolve => { release = resolve; });
  try {
    await page.evaluate(async selector => {
      const dialog = document.querySelector('.history-dialog');
      const closed = new Promise(resolve => dialog.addEventListener('close',resolve,{once:true}));
      dialog.querySelector('.history-close').click();
      const control = document.querySelector(selector); control.focus();
      control.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));
      await closed;
    },selector);
  } finally { historyResponseGate = null; release(); }
}

async function readablePalette(page) {
  const result = await page.evaluate(() => {
    const css = getComputedStyle(document.documentElement);
    const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1;
    const ctx = canvas.getContext('2d');
    const luminance = value => {
      ctx.clearRect(0,0,1,1); ctx.fillStyle = value; ctx.fillRect(0,0,1,1);
      const rgb = Array.from(ctx.getImageData(0,0,1,1).data).slice(0,3).map(v => {
        const c = v / 255; return c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4;
      });
      return rgb[0] * .2126 + rgb[1] * .7152 + rgb[2] * .0722;
    };
    const contrast = (a,b) => (Math.max(a,b)+.05)/(Math.min(a,b)+.05);
    const card = luminance(css.getPropertyValue('--surface'));
    const waterSurface = luminance(css.getPropertyValue('--surface-soft'));
    const muted = luminance(css.getPropertyValue('--muted'));
    const lines = Array.from(document.querySelectorAll('.history-spark .history-series-line'));
    return {
      stylesheet: Array.from(document.styleSheets).some(s => s.href?.includes('/theme-palette.css')),
      text: contrast(card,muted),
      series: lines.map(line => contrast(card,luminance(getComputedStyle(line).stroke))),
      waterAccents: [...document.querySelectorAll('.water-group h2,.water-panel h3,.water-panel footer a')].map(n=>contrast(waterSurface,luminance(getComputedStyle(n).color))),
      surfaces: ['--page','--surface-shell','--surface'].map(v => luminance(css.getPropertyValue(v)))
    };
  });
  assert.equal(result.stylesheet,true,'Shared palette must load');
  assert.ok(result.text >= 4.5,'Small labels must remain readable');
  assert.ok(result.surfaces[0] < result.surfaces[1] && result.surfaces[1] < result.surfaces[2],
    'Cards must be visibly raised above the page and shell');
  assert.ok(result.series.every(value => value >= 3),'Graph lines must remain distinct from their cards');
  assert.ok(result.waterAccents.every(value => value >= 4.5),'Water headings and source links retain readable accent colours');
}

async function bounds(page, width, compact = false) {
  const boxes = await page.evaluate(() => {
    const rect = selector => { const r = document.querySelector(selector).getBoundingClientRect(); return { x: r.x, y: r.y, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; };
    const refs = [...document.querySelectorAll('.water-reference-label')].map(n => {
      const r = n.getBoundingClientRect(); return { x: r.x, right: r.right, y: r.y, bottom: r.bottom };
    });
    const readings = ['.water-scots','.water-warwick','.water-dam','.water-connolly'].map(selector => ({
      panel: rect(selector), label: rect(selector + ' .water-hero .water-label'),
      value: rect(selector + ' .water-hero strong'), summary:rect(selector + ' .water-summary'),
      observed:rect(selector + ' .water-observed'), plot:rect(selector + ' .water-history'),
      plotSvg:rect(selector + ' .water-history .history-spark > svg'),
      secondary:document.querySelector(selector + ' .water-volume') ? rect(selector + ' .water-volume') : null,
      secondaryLabel:rect(selector + ' .water-volume .water-label'), secondaryValue:rect(selector + ' .water-volume strong'),
      primary:rect(selector + ' .water-hero'),
      valueColour:getComputedStyle(document.querySelector(selector + ' .water-hero strong')).color,
      headingColour:getComputedStyle(document.querySelector(selector + ' h3')).color,
      iconColour:getComputedStyle(document.querySelector(selector + ' .water-hero .water-label > svg')).stroke,
      plotColour:getComputedStyle(document.querySelector(selector + ' .water-history .history-spark')).color,
      lineColour:document.querySelector(selector + ' .history-series-line') ? getComputedStyle(document.querySelector(selector + ' .history-series-line')).stroke : null,
      controls:[...document.querySelectorAll(selector + ' .water-reading,' + selector + ' .water-history')].map(n => ({role:n.getAttribute('role'), tabIndex:n.tabIndex, dialog:n.getAttribute('aria-haspopup')}))
    }));
    const clipped = [...document.querySelectorAll('.water-label,.water-reading strong,.water-bridge-context,.water-time:not([hidden]),.water-panel footer > *,.water-capacity,.water-site')]
      .filter(n => n.scrollWidth > n.clientWidth + 1).map(n => ({text:n.textContent, scroll:n.scrollWidth, width:n.clientWidth}));
    const missingDescriptions = [...document.querySelectorAll('.water-panel [aria-describedby]')]
      .flatMap(n => n.getAttribute('aria-describedby').split(/\s+/)).filter(id => !document.getElementById(id));
    return { readings, clipped, missingDescriptions, bridge: rect('#warwickBridge'), warwickPlot: rect('.water-warwick .water-history'),
      bridgeInSummary:document.getElementById('warwickBridge').parentElement.matches('.water-summary'),
      warwickTimeCount:document.querySelectorAll('.water-warwick .water-observed .water-time').length,
      riverSummaryParagraphs:document.querySelectorAll('.water-river .water-capacity').length,
      warwick: rect('.water-warwick'), dam: rect('.water-dam'), scots: rect('.water-scots'),
      connolly: rect('.water-connolly'), groups:rect('.water-groups'), dams:rect('#damLevels'), rivers:rect('#riverLevels'),
      damGrid:rect('#damLevels .water-grid'), riverGrid:rect('#riverLevels .water-grid'),
      groupLabels:[...document.querySelectorAll('.water-group h2')].map(n=>n.textContent),
      order:[...document.querySelectorAll('.water-panel h3')].map(n=>n.textContent),
      svg: rect('.water-warwick .history-spark > svg'), refs, overflow: document.documentElement.scrollWidth > innerWidth };
  });
  for (const b of [boxes.warwick, boxes.dam, boxes.scots, boxes.connolly]) {
    assert.ok(b.x >= -1 && b.right <= width + 1, JSON.stringify({ width, boxes }));
  }
  assert.equal(boxes.overflow, false, 'Page must not scroll horizontally at ' + width);
  assert.deepEqual(boxes.clipped, [], 'Water readings, timestamps and source details remain fully visible');
  assert.deepEqual(boxes.missingDescriptions, [], 'All water control descriptions reference retained content');
  assert.equal(boxes.bridgeInSummary,true,'Bridge distance belongs beside Warwick river level');
  assert.ok(boxes.bridge.bottom <= boxes.readings[1].observed.y,'Bridge distance shares the river observation time above the plot');
  assert.equal(boxes.warwickTimeCount,1,'The river level and derived bridge distance use one observation timestamp');
  assert.equal(boxes.riverSummaryParagraphs,0,'Detailed gauge explanations belong in expanded history');
  for (const reading of boxes.readings) {
    const {primary, secondary, summary, observed, plot, valueColour, lineColour} = reading;
    if (secondary) assert.ok(primary.right <= secondary.x && Math.abs(primary.y - secondary.y) < 1,
      'Paired measurements share one summary row: ' + JSON.stringify(reading));
    assert.ok(Math.abs(reading.secondaryLabel.y-reading.label.y)<1 && Math.abs(reading.secondaryValue.y-reading.value.y)<1,
      'Both summary labels and values start on matching lines: '+JSON.stringify(reading));
    assert.ok(observed.y >= summary.bottom && plot.y >= observed.bottom, 'All observation times precede the full-width water plot');
    assert.ok(Math.abs(plot.x-summary.x)<1 && Math.abs(plot.width-summary.width)<1, 'Water plots retain the full summary width');
    assert.equal(valueColour,reading.headingColour,'Water readings use their stronger group heading accent');
    assert.equal(valueColour,reading.iconColour,'Water reading icons share the value accent');
    if (lineColour) assert.equal(lineColour,reading.plotColour,'Plot lines retain their independent history colour');
    for (const control of reading.controls) assert.deepEqual(control,{role:'button',tabIndex:0,dialog:'dialog'},'Each metric and plot remains an accessible history control');
  }
  assert.equal(boxes.svg.height,174,'Warwick retains the full-height flood and bridge reference plot');
  const wideDesktop = boxes.groups.width >= 1100;
  const damPlotHeight = wideDesktop ? 174 : boxes.damGrid.width >= 500 ? 108 : 64;
  const scotsPlotHeight = boxes.riverGrid.width >= 500 ? 174 : 64;
  for (const reading of boxes.readings.slice(2))
    assert.equal(reading.plotSvg.height,damPlotHeight,'Dam plot uses compact height on phones and an expanded height on wide desktops');
  assert.equal(boxes.readings[0].plotSvg.height,scotsPlotHeight,
    'Scots College preview fills its paired river row without changing the phone chart');
  if (boxes.damGrid.width >= 500)
    assert.ok(Math.abs(boxes.dam.height - boxes.connolly.height) <= 2,
      'Leslie and Connolly desktop cards share a common baseline');
  if (boxes.riverGrid.width >= 500)
    assert.ok(Math.abs(boxes.scots.height - boxes.warwick.height) <= 2,
      'Scots and Warwick desktop cards share a common baseline');
  if (wideDesktop) {
    const panels = [boxes.dam, boxes.connolly, boxes.scots, boxes.warwick];
    const heights = panels.map(panel => panel.height);
    assert.ok(Math.max(...heights) - Math.min(...heights) <= 2,
      'All four water cards have equal desktop heights: ' + JSON.stringify({width,heights}));
    assert.ok(Math.abs(boxes.dams.height - boxes.rivers.height) <= 2,
      'Dam Levels and River Levels groups have matching outer heights');
    assert.ok(panels.every(panel => Math.abs(panel.y - panels[0].y) <= 1),
      'All four desktop location cards share a top edge');
  }
  if (compact && width <= 393) {
    for (const [name,panel,max] of [['Leslie',boxes.dam,320],['Connolly',boxes.connolly,325],['Scots College',boxes.scots,300],['Warwick',boxes.warwick,410]]) {
      assert.ok(panel.height <= max,name+' card exceeds its compact mobile height budget: '+JSON.stringify({width,panel,max}));
    }
  }
  for(let i=0;i<boxes.readings.length;i++) for(let j=i+1;j<boxes.readings.length;j++) {
    const a=boxes.readings[i], b=boxes.readings[j];
    if(Math.abs(a.panel.y-b.panel.y)<1) {
      assert.ok(Math.abs(a.label.y-b.label.y)<1, 'Neighbouring water labels must align: '+JSON.stringify(boxes.readings));
      assert.ok(Math.abs(a.value.y-b.value.y)<1 && Math.abs(a.value.height-b.value.height)<1,
        'Neighbouring water readings must align: '+JSON.stringify(boxes.readings));
    }
  }
  assert.deepEqual(boxes.groupLabels, ['Dam Levels','River Levels']);
  assert.deepEqual(boxes.order, ['Leslie Dam','Connolly Dam','Scots College','Warwick']);
  for (const [first,second,grid,group] of [[boxes.dam,boxes.connolly,boxes.damGrid,boxes.dams],[boxes.scots,boxes.warwick,boxes.riverGrid,boxes.rivers]]) {
    for(const panel of [first,second]) assert.ok(panel.x >= group.x && panel.right <= group.right && panel.bottom <= group.bottom,
      'Water panels stay inside their named group: '+JSON.stringify({panel,group}));
    if(grid.width >= 500) assert.ok(first.x < second.x && Math.abs(first.y-second.y)<1, 'Paired water cards keep their reading order');
    else assert.ok(first.bottom <= second.y, 'Stacked water cards keep their reading order');
  }
  if(boxes.groups.width >= 1100) assert.ok(boxes.dams.x < boxes.rivers.x && Math.abs(boxes.dams.y-boxes.rivers.y)<1);
  else assert.ok(boxes.dams.bottom <= boxes.rivers.y, 'Dam Levels precedes River Levels');
  for (const r of boxes.refs) assert.ok(r.x >= boxes.svg.x - 1 && r.right <= boxes.svg.right + 1 &&
    r.y >= boxes.svg.y - 1 && r.bottom <= boxes.svg.bottom + 1, 'Reference label clipped: ' + JSON.stringify({ r, svg: boxes.svg }));
  const sorted = boxes.refs.sort((a, b) => a.y - b.y);
  for (let i = 1; i < sorted.length; i++) assert.ok(sorted[i].y >= sorted[i - 1].bottom, 'Reference labels overlap');
}
async function waterTimestampStates(page, width) {
  const states = width === 320 ? ['long-values'] : ['different-times','same-label-different-times','different-availability','missing-secondary'];
  const refresh = async state => {
    waterReadingMode = state;
    const response = page.waitForResponse(r => new URL(r.url()).pathname === '/api/water');
    await page.evaluate(() => window.__refreshCallbacks.forEach(fn => fn()));
    await (await response).finished();
    await page.waitForFunction(state => {
      const groups = [...document.querySelectorAll('[data-water-times]')];
      if (state === 'fresh') return groups.every(group => !group.querySelector('.water-time-shared').hidden);
      if (state === 'long-values') return document.getElementById('leslieStorage').textContent === '82.54' && document.getElementById('condamineFlow').textContent === '123.456';
      return groups.every(group => {
        const times = [...group.querySelectorAll('[data-water-label]')];
        if (!group.querySelector('.water-time-shared').hidden || times.some(time => time.hidden)) return false;
        if (state === 'same-label-different-times') return times[0].dataset.reportText === times[1].dataset.reportText;
        if (state === 'different-availability') return /Last available/i.test(times[1].textContent);
        if (state === 'missing-secondary') return document.getElementById(times[1].id.replace(/Time$/, '')).textContent === '—';
        return times[0].dataset.reportText !== times[1].dataset.reportText;
      });
    }, state);
  };
  try {
    for (const state of states) {
      await refresh(state);
      if (state !== 'long-values') {
        const groups = await page.locator('[data-water-times]').evaluateAll(nodes => nodes.map(group => ({
          shared:getComputedStyle(group.querySelector('.water-time-shared')).display,
          times:[...group.querySelectorAll('[data-water-label]')].map(time => ({label:time.dataset.waterLabel,text:time.textContent,display:getComputedStyle(time).display}))
        })));
        for (const group of groups) {
          assert.equal(group.shared,'none','Distinct or unavailable observations must not share a report timestamp');
          for (const time of group.times) {
            assert.notEqual(time.display,'none','Both observation timestamps remain visible');
            assert.ok(time.text.startsWith(time.label+': '),'Split timestamps identify their measurement');
          }
        }
      }
      await bounds(page,width);
    }
  } finally {
    await refresh('fresh');
  }
}
async function currentReadingsLayout(page, state = 'fresh') {
  try { await assertCurrentReadingsLayout(page, state); }
  catch (error) {
    // Geometry failures must retain the whole ten-card review image, including
    // widths and failure states outside the normal screenshot selection.
    try {
      fs.mkdirSync(screenshotRoot, {recursive:true});
      const engine = page.context().browser().browserType().name(), width = page.viewportSize().width;
      const file = `${engine}-${width}-current-readings-${state.replace(/[^a-z0-9]+/gi, '-')}-failure.png`;
      await page.locator('.layout-primary').screenshot({path:path.join(screenshotRoot, file), animations:'disabled', timeout:5000});
      console.error('Current-reading geometry failure screenshot: ' + file);
    } catch (captureError) { console.error('Could not capture current-reading geometry: ' + captureError.message); }
    throw error;
  }
}
async function assertCurrentReadingsLayout(page, state) {
  await page.waitForFunction(() => document.querySelectorAll('.layout-primary .current-reading-card .history-spark > svg').length === 10);
  if (state === 'fresh') {
    await instrumentLayout(page);
    await replayLayout(page);
  }
  const cards = await page.evaluate(() => {
    const valueIds = ['tempVal', 'blackGlobeTempVal', 'humidityVal', 'rainSince9Val', 'windSpeedVal',
      'windDirDegVal', 'solarRadVal', 'pressureVal', 'dewPointVal', 'evapRateVal'];
    const rect = node => { const r = node.getBoundingClientRect(); return { x:r.x, y:r.y, right:r.right, bottom:r.bottom, width:r.width, height:r.height }; };
    return [...document.querySelectorAll('.layout-primary .current-reading-card')].map(card => {
      const heading = card.querySelector('.current-reading-heading'), label = card.querySelector('.current-reading-label');
      const iconRoot = card.querySelector('.current-reading-icon');
      const icon = iconRoot?.matches('svg') ? iconRoot : iconRoot?.querySelector('svg');
      const value = card.querySelector('.current-reading-value'), detail = card.querySelector('.current-reading-detail');
      const spark = card.querySelector('.history-spark'), css = getComputedStyle(card), titleCss = getComputedStyle(label);
      const text = document.createRange(); text.selectNodeContents(label);
      const valueText = document.createRange(); valueText.selectNodeContents(value);
      const id = valueIds.find(id => card.contains(document.getElementById(id)));
      return { id, title:label.textContent.trim(), box:rect(card), heading:rect(heading), label:rect(label), titleText:rect(text), icon:rect(icon),
        value:rect(value), valueText:rect(valueText), detail:detail && detail.getBoundingClientRect().height > 0 ? rect(detail) : null,
        plot:rect(spark.querySelector(':scope > svg')), caption:rect(spark.querySelector('.history-spark-caption')),
        padding:[css.paddingTop, css.paddingRight, css.paddingBottom, css.paddingLeft],
        titleStyle:[titleCss.fontSize, titleCss.fontWeight, titleCss.lineHeight, titleCss.letterSpacing],
        headingGap:getComputedStyle(heading).columnGap,
        titleLineHeight:parseFloat(titleCss.lineHeight) || parseFloat(titleCss.fontSize) * 1.5,
        sparks:card.querySelectorAll('.history-spark').length, icons:card.querySelectorAll('.current-reading-icon').length,
        role:card.getAttribute('role'), tabIndex:card.tabIndex, popup:card.getAttribute('aria-haspopup'),
        describedBy:(card.getAttribute('aria-describedby') || '').split(/\s+/), unitId:document.getElementById(id + 'Unit')?.id,
        parts:[heading, value, detail, spark].filter(node => node && node.getBoundingClientRect().height > 0)
          .map(node => ({...rect(node), scroll:node.scrollWidth, client:node.clientWidth})) };
    });
  });
  assert.equal(cards.length, 10, 'all current readings retain their cards');
  for (const card of cards) {
    const context = state + ' ' + card.id;
    assert.deepEqual(card.padding, cards[0].padding, context + ': consistent card padding');
    assert.deepEqual(card.titleStyle, cards[0].titleStyle, context + ': consistent title typography');
    assert.equal(card.icons, 1); assert.equal(card.sparks, 1);
    assert.ok(Math.abs(card.icon.width - 16) <= 1 && Math.abs(card.icon.height - 16) <= 1, context + ': consistent visible icons');
    assert.ok(card.label.height <= card.titleLineHeight + 1 && card.titleText.right <= card.heading.right + 1,
      context + ': title stays on one line without clipping: ' + JSON.stringify({title:card.title, box:card.box,
        heading:card.heading, label:card.label, text:card.titleText, icon:card.icon, gap:card.headingGap,
        style:card.titleStyle, lineHeight:card.titleLineHeight}));
    assert.ok(card.titleText.x >= card.icon.right + 1, context + ': icon and title do not overlap');
    for (const part of [...card.parts, card.valueText, card.icon, card.plot, card.caption]) {
      assert.ok(part.x >= card.box.x - 1 && part.right <= card.box.right + 1 && part.y >= card.box.y - 1 && part.bottom <= card.box.bottom + 1,
        context + ': content remains inside its card: ' + JSON.stringify({box:card.box, part}));
      if (part.client) assert.ok(part.scroll <= part.client + 1, context + ': content must not overflow horizontally');
    }
    assert.ok(card.value.y >= card.heading.bottom - 1 && card.plot.y >= Math.max(card.value.bottom, card.detail?.bottom ?? card.value.bottom) - 1,
      context + ': header, value/detail and graph do not overlap');
    assert.ok(Math.abs(card.plot.height - 42) <= 1 && card.caption.y >= card.plot.bottom - 1, context + ': graph and caption keep consistent spacing');
    assert.equal(card.role, 'button'); assert.equal(card.tabIndex, 0); assert.equal(card.popup, 'dialog');
    assert.ok(card.describedBy.includes(card.id), context + ': history description retains its reading');
    if (card.unitId) assert.ok(card.describedBy.includes(card.unitId), context + ': history description retains the separate unit');
  }
  for (let i = 0; i < cards.length; i++) for (let j = i + 1; j < cards.length; j++) {
    const a = cards[i], b = cards[j];
    if (Math.abs(a.box.y - b.box.y) > 1) continue;
    for (const part of ['heading', 'value', 'plot', 'caption']) {
      assert.ok(Math.abs(a[part].y - b[part].y) <= 1, state + ': neighbouring ' + part + ' rows align: ' + a.id + '/' + b.id);
    }
    assert.ok(Math.abs(a.plot.bottom - b.plot.bottom) <= 1 && Math.abs(a.box.bottom - b.box.bottom) <= 1,
      state + ': neighbouring cards and graphs finish together');
  }
}
async function instrumentLayout(page) {
  await page.locator('#twlCard').waitFor({ state: 'visible' });
  assert.equal((await page.locator('#twlValue').textContent()).trim(), '182.5');
  await page.locator('#twlHistory path').waitFor({state:'attached'});
  assert.equal(await page.locator('#windCompass #windNeedle').count(), 1);
  const issues = await page.evaluate(() => {
    const errors = [];
    const check = (node, parent, name) => {
      const r = node.getBoundingClientRect(), box = parent.getBoundingClientRect();
      if (!r.width || !r.height || r.left < box.left - 1 || r.right > box.right + 1 ||
          r.top < box.top - 1 || r.bottom > box.bottom + 1 ||
          (node.clientWidth && node.scrollWidth > node.clientWidth + 1)) errors.push(name + ' clipped or missing');
      return r;
    };
    for (const id of ['airScale', 'globeScale']) {
      const scale = document.getElementById(id), card = scale.closest('.current-reading-card');
      const track = check(scale.querySelector('.temperature-track'), card, id + ' track');
      const marker = check(scale.querySelector('.temperature-marker'), card, id + ' marker');
      const centre = marker.left + marker.width / 2;
      if (centre < track.left - 1 || centre > track.right + 1 ||
          marker.bottom < track.top || marker.top > track.bottom) errors.push(id + ' marker outside track');
      // The fixture history ends on the hour, so the 30-minute change may be unavailable.
      const change = scale.querySelector('.temperature-change');
      if (change.textContent.trim() && change.getClientRects().length) check(change, card, id + ' change');
    }
    for (const id of ['anemometer','rainGauge','evapPan']) {
      const graphic=document.getElementById(id), card=graphic.closest('.current-reading-card');
      const bounds=check(graphic.querySelector('svg'),card,id);
      const number=document.createRange();
      number.selectNodeContents(card.querySelector('.current-reading-value'));
      for(const r of number.getClientRects()){
        if (r.right>bounds.left+1 && r.left<bounds.right-1 && r.bottom>bounds.top+1 && r.top<bounds.bottom-1) errors.push(id+' overlaps its reading');
      }
    }
    const compass = document.getElementById('windCompass');
    const dial = check(compass, compass.closest('.current-reading-card'), 'Wind compass');
    for (const id of ['windDirDegVal', 'windDirDegValUnit']) {
      const text = document.createRange();
      text.selectNodeContents(document.getElementById(id));
      for (const r of text.getClientRects()) {
        if (r.right > dial.left + 1 && r.left < dial.right - 1 &&
            r.bottom > dial.top + 1 && r.top < dial.bottom - 1) errors.push('Wind compass overlaps ' + id);
      }
    }
    const twl = document.getElementById('twlCard');
    check(twl, document.querySelector('.layout-primary'), 'TWL card');
    const marker = document.getElementById('twlMarker');
    if (Number(marker.getAttribute('cx')) <= 74) errors.push('182.5 W/m² should be right of centre');
    const axis = [...twl.querySelectorAll('.thermal-gauge text')];
    if (axis[0].textContent !== '400+' || axis[1].textContent !== '0' ||
        axis[0].getBoundingClientRect().x >= axis[1].getBoundingClientRect().x) errors.push('TWL scale direction');
    const plot = document.getElementById('twlHistory');
    check(plot,twl,'TWL history');
    check(document.getElementById('twlDirection'),twl,'Heat stress key');
    const ticks = [...plot.querySelectorAll('.preview-tick')].sort((a,b)=>Number(a.textContent)-Number(b.textContent));
    if (ticks.length !== 2 || ticks[0].getBoundingClientRect().y >= ticks[1].getBoundingClientRect().y) errors.push('TWL axis should put lower values above higher ones');
    const line = plot.querySelector('path');
    if (!line || line.getAttribute('d').split('M').length !== 3) errors.push('TWL trace must preserve missing observations');
    if (document.documentElement.scrollWidth > innerWidth + 1) errors.push('Page overflows horizontally');
    return errors;
  });
  assert.deepEqual(issues, [], 'Current instruments at ' + page.viewportSize().width + 'px');
}
async function anemometerMotion(page) {
  const rotor = page.locator('#anemometer .anemometer-arms path').first();
  const arm = () => rotor.getAttribute('d');
  await page.locator('#anemometer').scrollIntoViewIfNeeded();
  assert.equal(await page.locator('#anemometer .anemometer-cup').count(),3);
  const initial = await arm();
  await page.waitForFunction(before => document.querySelector('#anemometer .anemometer-arms path').getAttribute('d') !== before,initial);
  await page.evaluate(csv => updateWeatherData(csv),currentRecord({0:0,12:24}));
  // The cups coast to a stop over a few seconds, then stay still.
  await page.waitForFunction(() => document.querySelector('#anemometer .anemometer-wake path').getAttribute('d') === '',null,{timeout:10000});
  const calm = await arm();
  await page.waitForTimeout(130);
  assert.equal(await arm(),calm,'A gust alone must not drive the rotor');
  assert.equal(await page.locator('#anemometer .gust-marker').count(),1);
  try {
    await page.emulateMedia({reducedMotion:'reduce'});
    await page.evaluate(csv => updateWeatherData(csv),currentRecord());
    const reduced = await arm();
    await page.waitForTimeout(130);
    assert.equal(await arm(),reduced,'Reduced motion keeps the three cups still');
    assert.equal(await page.locator('#anemometer .wind-amount').count(),1);
  } finally {
    await page.emulateMedia({reducedMotion:'no-preference'});
    await page.evaluate(csv => updateWeatherData(csv),currentRecord());
  }
}
async function windCompassMotion(page) {
  const compass = page.locator('#windCompass');
  const needle = compass.locator('#windNeedle');
  const vane = compass.locator('#windVane');
  const clear = () => [...document.querySelectorAll('#windDrift path')].every(p => +getComputedStyle(p).opacity === 0);
  const wind = speed => page.evaluate(csv => updateWeatherData(csv), currentRecord({0:speed, 1:90}));
  const dueWest = node => {
    const {a,b} = node.getScreenCTM();
    return Math.abs(a) < .001 && b > 0;
  };
  // Test the rendered arc, including its SVG and CSS transforms. An easterly
  // blows west, so the midpoint belongs on the left edge of the 88-unit face.
  async function checkBearing() {
    const [x,y] = await compass.locator('#windNeedle > path[stroke="url(#windArc)"]').evaluate(arc => {
      const toFace = arc.ownerSVGElement.getScreenCTM().inverse().multiply(arc.getScreenCTM());
      const point = arc.getPointAtLength(arc.getTotalLength() / 2).matrixTransform(toFace);
      return [point.x, point.y];
    });
    assert.ok(Math.hypot(x - 2, y - 44) < .1, 'Downwind arc moved from west: ' + [x,y]);
    assert.equal(await page.locator('#windDirDegVal').textContent(), '90.0');
    assert.equal(await page.locator('#windLong').textContent(), 'From E to W');
  }
  try {
    await compass.scrollIntoViewIfNeeded();
    await wind(0);
    await page.emulateMedia({reducedMotion:'reduce'});
    await page.waitForFunction(() => matchMedia('(prefers-reduced-motion: reduce)').matches);
    await page.waitForFunction(clear);
    await wind(14);
    assert.equal(await needle.getAttribute('visibility'), 'visible');
    // Calm already cleared the streaks. In WebKit that alone can pass
    // before the SVG matrix has been painted for the new observation.
    assert.equal(await needle.evaluate(node => node.getAnimations().length), 0, 'No bearing transition in reduced motion');
    await page.waitForFunction(dueWest, await needle.elementHandle(), {timeout:2000});
    assert.ok(await page.evaluate(clear), 'No wind streaks in reduced motion');
    await checkBearing();
    assert.equal(await compass.locator('#windDrift path').count(), 4);
    assert.ok(await vane.evaluate(dueWest), 'Reduced motion keeps the vane due west');

    await page.emulateMedia({reducedMotion:'no-preference'});
    await page.waitForFunction(() => [...document.querySelectorAll('#windDrift path')].some(p =>
      p.getAttribute('d') && +getComputedStyle(p).opacity > .05));
    const initial = await vane.evaluate(node => getComputedStyle(node).transform);
    await page.waitForFunction(before => getComputedStyle(document.getElementById('windVane')).transform !== before, initial);
    assert.ok(await compass.locator('#windDrift').evaluate(dueWest), 'The streaks travel west');
    await checkBearing();
    await wind(0);
    assert.equal(await needle.getAttribute('visibility'), 'hidden');
    assert.ok(await page.evaluate(clear), 'No streaks in calm air');
  } finally {
    await page.emulateMedia({reducedMotion:'no-preference'});
    await page.evaluate(csv => updateWeatherData(csv), currentRecord());
  }
}
async function weatherDialMotion(page) {
  // The offline forecast is unavailable. Positive irradiance supplies the
  // daylight cue regardless of the hour at which this fixture is run.
  const instruments = [
    ['#humidityVal', '50.0', '.rh-wave'],
    ['#solarRadVal', '820.0', '.sun-ray'],
    ['#evapRateVal', '0.450', '#evapPan .pan-vapour']
  ];
  try {
    await page.evaluate(csv => updateWeatherData(csv), currentRecord({2:50, 5:820, 16:.45}));
    for (const [id, value, selector] of instruments) {
      // Each dial can be paused while outside the phone viewport.
      await page.locator('.current-reading-card').filter({has:page.locator(id)}).scrollIntoViewIfNeeded();
      await page.emulateMedia({reducedMotion:'no-preference'});
      await page.waitForFunction(css => [...document.querySelectorAll(css)].some(node =>
        node.getAnimations().some(a => a.playState === 'running' && a.currentTime > 0 &&
          a.effect.getTiming().iterations === Infinity)), selector, {timeout:5000});
      assert.equal(await page.locator(id).textContent(), value);
      await page.emulateMedia({reducedMotion:'reduce'});
      await page.waitForFunction(css => {
        const nodes = [...document.querySelectorAll(css)];
        return nodes.length > 0 && nodes.every(node => getComputedStyle(node).animationName === 'none');
      }, selector, {timeout:5000});
      assert.equal(await page.locator(id).textContent(), value);
    }
  } finally {
    await page.emulateMedia({reducedMotion:'no-preference'});
    await page.evaluate(csv => updateWeatherData(csv), currentRecord());
  }
}
async function replayLayout(page) {
  await page.locator('#replayCursor').waitFor({ state: 'attached' });
  const issues = await page.evaluate(() => {
    const card = document.querySelector('#stationReplay'), errors = [];
    const find = selector => card.querySelector(selector);
    const slider = find('#replaySlider'), previousFocus = document.activeElement;
    // Exercise the controls without scrolling the dashboard before its screenshots.
    function check(mode, hours) {
      const count = hours * 6; // Fixture rain is 0.2 mm every ten minutes.
      if (!find(`[data-mode="${mode}"][aria-pressed="true"]`) || !find(`[data-hours="${hours}"][aria-pressed="true"]`))
        errors.push('Wrong replay selection');
      if (+slider.max !== count - 1 || +slider.value !== count - 1 || !find('#replayNext').disabled ||
          card.querySelectorAll('#replayGraph > rect').length !== count ||
          find('#replayReadings > :last-child strong').textContent !== (count * .2).toFixed(1) + ' mm')
        errors.push('Incorrect latest interval or rainfall for ' + hours + 'h');
      const box = card.getBoundingClientRect();
      if (box.left < -1 || box.right > innerWidth + 1 || document.documentElement.scrollWidth > innerWidth + 1)
        errors.push(mode + ' replay exceeds viewport');
      for (const node of [card, ...card.querySelectorAll('.replay-head,button,#replayReadings > div,#replayGraph,#replaySlider,.replay-extra')]) {
        const r = node.getBoundingClientRect();
        if (!r.width || !r.height || r.left < box.left - 1 || r.right > box.right + 1 ||
            (node.clientWidth && node.scrollWidth > node.clientWidth + 1))
          errors.push(mode + ' replay clips ' + (node.id || node.className || node.textContent));
      }
    }
    check('air', 24);
    find('[data-hours="3"]').click();
    find('[data-mode="soil"]').click();
    check('soil', 3);
    slider.focus({ preventScroll:true });
    find('#replayPrev').click();
    const text = slider.getAttribute('aria-valuetext') || '';
    if (document.activeElement !== slider || +slider.value !== 16 || ![10,20,30,40].every(cm => text.includes(cm + ' cm 20.0%')))
      errors.push('Stepping back should retain slider focus and announce all four soil depths');
    find('#replayNext').click();
    find('[data-mode="air"]').click();
    find('[data-hours="24"]').click();
    slider.blur();
    previousFocus?.focus({ preventScroll:true });
    check('air', 24);
    return errors;
  });
  assert.deepEqual(issues, [], 'Rain replay at ' + page.viewportSize().width + 'px');
}
async function navigation(page, width) {
  const nav = page.locator('.dashboard-tabs');
  const labels = await nav.locator('.dashboard-tab').allInnerTexts();
  assert.deepEqual(labels.map(s => s.replace(/\s+/g, ' ').trim()), ['Dashboard', 'Forecast', 'Daily Summary', 'Trends']);
  const boxes = await nav.locator('.dashboard-tab').evaluateAll(nodes => nodes.map(n => {
    const r = n.getBoundingClientRect(); return { x:r.x, y:r.y, right:r.right, bottom:r.bottom, width:r.width, scroll:n.scrollWidth, client:n.clientWidth };
  }));
  for (let i=0;i<boxes.length;i++) {
    const b=boxes[i]; assert.ok(b.x >= 0 && b.right <= width && b.scroll <= b.client + 1, 'Navigation clips: '+JSON.stringify(boxes));
    assert.ok(Math.abs(b.y-boxes[0].y)<1, 'Navigation must stay on one line');
    if(i) assert.ok(boxes[i-1].right <= b.x, 'Navigation overlaps');
  }
  assert.equal(await page.locator('.footer-analytics').getAttribute('href'), 'https://cloud.umami.is/');
}
async function cameraLabels(page, focus = false) {
  assert.equal(await page.locator('.skycam-bearing,.skycam-labels').count(), 0);
  assert.equal(await page.locator('.skycam-interval-badge').textContent(), 'UPDATES · EVERY 10 MIN');
  const geometry = await page.evaluate(() => {
    const rect = node => { const r=node.getBoundingClientRect(); return {x:r.x,y:r.y,right:r.right,bottom:r.bottom,scroll:node.scrollWidth,client:node.clientWidth}; };
    return { container:rect(document.querySelector('.skycam-container')),
      live:rect(document.querySelector('#skycamBadge')),
      interval:rect(document.querySelector('.skycam-interval-badge')), width:innerWidth };
  });
  const {container,live,interval,width}=geometry, inset=focus ? 12 : width<=600 ? 7 : 10;
  assert.ok(Math.abs(live.x-container.x-inset)<1, 'Live label must retain its original left inset');
  assert.ok(Math.abs(container.right-interval.right-inset)<1, 'Update label must retain its original right inset');
  for(const b of [live,interval]){
    assert.ok(Math.abs(b.y-container.y-inset)<1, 'Label must retain its original top inset');
    assert.ok(b.scroll<=b.client+1, 'Label text clips');
  }
}
async function visualWindows(page) {
  const boxes = await page.evaluate(() => {
    const rect = selector => {
      const r=document.querySelector(selector).getBoundingClientRect();
      return {x:r.x,y:r.y,width:r.width,height:r.height,right:r.right,bottom:r.bottom};
    };
    return {
      camera:rect('.skycam-image-stage'),
      radar:rect('.radar-map-stage'),
      radarPanel:rect('.layout-radar'),
      radarControls:rect('.radar-controls'),
      soil:rect('#soilProfile'),
      primary:rect('.layout-primary'),
      stretched:innerWidth>=900 && document.body.classList.contains('layout-landscape')
    };
  });
  const {camera,radar,radarPanel,radarControls,stretched}=boxes;
  assert.ok(Math.abs(camera.width-radar.width)<2, 'SkyCam and radar keep matching widths: '+JSON.stringify(boxes));
  assert.ok(Math.abs(camera.width/camera.height-4/3)<.01);
  if(stretched) {
    assert.ok(radar.height>=camera.height+20, 'Desktop radar should use surplus height while SkyCam stays 4:3: '+JSON.stringify(boxes));
    const neighbour=boxes.primary;
    assert.ok(Math.abs(radarPanel.bottom-neighbour.bottom)<=3,
      'Landscape radar controls should finish level with the adjacent column: '+JSON.stringify(boxes));
    assert.ok(radarControls.y>=radar.bottom-1,
      'Radar playback controls remain below the expanded map: '+JSON.stringify(boxes));
  } else {
    assert.ok(Math.abs(camera.height-radar.height)<2,
      'Original equal-sized weather viewfinders remain on phones and portrait layouts: '+JSON.stringify(boxes));
  }
  await cameraLabels(page);
  await page.evaluate(()=>{
    document.querySelector('.skycam-container').classList.add('skycam-focus-mode');
    document.body.classList.add('skycam-focus-open');
  });
  await cameraLabels(page,true);
  await page.evaluate(()=>{
    document.querySelector('.skycam-container').classList.remove('skycam-focus-mode');
    document.body.classList.remove('skycam-focus-open');
    document.querySelector('#skycamBadge').textContent='SKYCAM · LIVE';
  });
  await page.waitForTimeout(60); await cameraLabels(page);
}
async function soilInteractions(page,engine,width) {
  const card = page.locator('#soilProfile');
  await card.scrollIntoViewIfNeeded();
  console.log('Checking soil profile on ' + engine.name() + ' at ' + width);
  try {
    await page.waitForFunction(() => document.querySelectorAll('#soilProfile .moisture[data-rated]').length === 4, null, {timeout:10000});
  } catch (error) {
    const state = await page.evaluate(() => ({
      coverage:document.querySelector('#soilCoverage').textContent,
      faults:[...document.querySelectorAll('#activeAlertList [data-source^=soil]')].map(n=>n.textContent),
      values:[...document.querySelectorAll('.moisture .soil-reading-value-number')].map(n=>n.textContent),
      reads:performance.getEntriesByType('resource').filter(e=>e.name.includes('resolution=daily&hours=87')).length,
      hidden:document.hidden,top:document.querySelector('#soilProfile').getBoundingClientRect().top,
      supported:typeof AbortSignal.prototype.throwIfAborted
    }));
    throw new Error('Soil ratings at ' + engine.name() + ' ' + width + ' ' + JSON.stringify(state),{cause:error});
  }
  assert.equal(await card.locator('.temp .history-spark:visible').count(),5);
  assert.equal(await card.locator('.soil-scale:visible').count(),4);
  assert.equal(await card.locator('.soil-cutaway').evaluate(n => n.complete && n.naturalWidth > 0),true);
  const toggle=page.locator('#soilToggle');
  if (width <= 393) assert.equal(await toggle.isVisible(),true);
  if (width === 1440) assert.equal(await toggle.isVisible(),false);
  const compact = await toggle.isVisible();
  if (compact) await toggle.click();
  const slider = page.locator('#soilDay');
  assert.equal(await slider.getAttribute('max'),'29');
  await slider.press('Home');
  assert.equal(await page.locator('#moisture30ValMean').textContent(),'—','Replay does not invent a missing reading');
  assert.equal(await page.locator('#gardenBedTempValMean').textContent(),'21.8°C');
  assert.equal(await page.locator('#soilProfile .history-spark:visible').count(),0,'Live trends stay out of daily replay');
  const replay = await page.locator('#moisture10ValMean').textContent();
  await page.evaluate(csv=>updateWeatherData(csv),currentRecord({24:43.7}));
  assert.equal(await page.locator('#moisture10ValMean').textContent(),replay);
  assert.equal(await page.locator('#moisture10Val').textContent(),'43.7');
  await slider.press('ArrowRight');
  assert.equal(await slider.inputValue(),'1');
  await page.locator('#soilPlay').click();
  await page.waitForFunction(()=>Number(document.querySelector('#soilDay').value)>1);
  await page.locator('#soilPlay').click();
  await page.locator('.soil-period [data-days="365"]').click();
  assert.ok(Number(await slider.getAttribute('max'))>=364);
  await slider.click({position:{x:10,y:24}});
  assert.ok(Number(await slider.inputValue())<40,'Clicking the chart selects a day');
  await page.locator('.soil-playback .soil-return').click();
  assert.equal(await page.locator('#moisture10Val').isVisible(),true);
  assert.equal(await page.locator('#moisture10Val').textContent(),'43.7');
  await page.evaluate(csv=>updateWeatherData(csv),currentRecord());
  await page.locator('.soil-period [data-days="30"]').click();
  await page.locator('#soilEvents summary').click();
  await page.waitForFunction(()=>document.querySelectorAll('#soilResponses tr').length===4);
  assert.equal(await page.locator('#soilResponses td[data-rise]').count(),2);
  assert.match(await page.locator('#soilResponses tr').first().textContent(),/1 h/);
  assert.match(await page.locator('#soilResponses tr').last().textContent(),/No clear rise/);
  assert.equal(await card.evaluate(n => n.scrollWidth <= n.clientWidth + 1),true,'Soil playback and event table fit at '+width);
  await reviewScreenshot(page,engine,width,'soil-expanded','#soilProfile');
  await page.locator('#soilEvents summary').click();
  if (compact) await toggle.click();
}
async function soilProfileLayout(page) {
  const geometry = await page.evaluate(() => {
    const rect = node => { const r=node.getBoundingClientRect(); return {x:r.x,y:r.y,right:r.right,bottom:r.bottom,width:r.width}; };
    const soil=document.querySelector('#soilProfile');
    return { landscape:innerWidth>=900 && document.body.classList.contains('layout-landscape'),
      nested:document.querySelector('#weatherData').contains(soil),
      count:document.querySelectorAll('#soilProfile').length,
      soil:rect(soil), weather:rect(document.querySelector('#weatherData')),
      primary:rect(document.querySelector('.layout-primary')), radar:rect(document.querySelector('.layout-radar')),
      forecast:rect(document.querySelector('#forecastSummary')),
      rows:[...soil.querySelectorAll('.soil-reading')].map(row => ({box:rect(row),
        metrics:[...row.querySelectorAll('.soil-reading-value')].map(metric => ({box:rect(metric),
          contents:[...metric.querySelectorAll('.soil-reading-value-label,.soil-reading-value-number,.history-spark,.soil-scale,.soil-mean')].filter(n=>n.getClientRects().length).map(rect)}))})) };
  });
  const {soil,weather,primary,forecast,rows}=geometry;
  assert.equal(geometry.count,1,'One soil card serves every layout');
  assert.equal(geometry.nested,false,'Soil stays between live weather and forecast at every width');
  assert.ok(Math.abs(soil.x-forecast.x)<1 && Math.abs(soil.width-forecast.width)<1,'Soil shares the forecast card edges');
  assert.ok(soil.y>=weather.bottom+12 && soil.y<=weather.bottom+25 && forecast.y>=soil.bottom+12 && forecast.y<=soil.bottom+25,
    'Consistent section gaps without an empty row in the live readings');
  if(geometry.landscape) assert.ok(Math.abs(geometry.radar.bottom-primary.bottom)<=3,'The live columns still end together');
  for(const {box,metrics} of rows) {
    assert.ok(box.x>=soil.x && box.right<=soil.right,'Soil depth row stays inside its card');
    for(const {box:metric,contents} of metrics) {
      assert.ok(metric.x>=box.x && metric.right<=box.right,'Soil metrics stay inside their depth row');
      for(const child of contents) assert.ok(child.x>=metric.x-1 && child.right<=metric.right+1 && child.y>=box.y-1 && child.bottom<=box.bottom+1,'Soil reading or trend clips: '+JSON.stringify({metric,child,box}));
    }
  }
}
async function cameraControlLayout(page, engine, width) {
  for(const state of ['live','history']) {
    await page.evaluate(state=>showSkyCamHistory(state==='live'?skycamHistory.length-1:0,{manual:true,followLive:state==='live',transitionMs:0}),state);
    const boxes=await page.evaluate(()=>{
      const rect=node=>{const r=node.getBoundingClientRect();return {x:r.x,y:r.y,right:r.right,bottom:r.bottom,width:r.width,height:r.height,scroll:node.scrollWidth,client:node.clientWidth};};
      return {stage:rect(document.querySelector('.skycam-container')),
        parts:[...document.querySelectorAll('.skycam-caption > span,.skycam-actions')].map(rect),
        buttons:[...document.querySelectorAll('.skycam-action')].filter(n=>getComputedStyle(n).display!=='none').map(rect)};
    });
    for(const item of boxes.parts) assert.ok(item.x>=boxes.stage.x && item.right<=boxes.stage.right && item.y>=boxes.stage.y && item.bottom<=boxes.stage.bottom && item.scroll<=item.client+1,'SkyCam caption clips in '+state+': '+JSON.stringify(boxes));
    for(let i=0;i<boxes.parts.length;i++)for(let j=i+1;j<boxes.parts.length;j++){
      const a=boxes.parts[i],b=boxes.parts[j];
      assert.ok(a.right<=b.x+1 || b.right<=a.x+1 || a.bottom<=b.y+1 || b.bottom<=a.y+1,'SkyCam caption overlaps in '+state);
    }
    for(const button of boxes.buttons) assert.ok(button.width>=40 && button.height>=40,'SkyCam controls retain usable touch targets');
    if([320,393,1440].includes(width)) {
      fs.mkdirSync(screenshotRoot,{recursive:true});
      await page.locator('.layout-skycam').screenshot({path:path.join(screenshotRoot,`${engine.name()}-${width}-skycam-${state}.png`),animations:'disabled'});
    }
  }
  await page.evaluate(()=>showSkyCamHistory(skycamHistory.length-1,{manual:true,followLive:true,transitionMs:0}));
}
async function initialCameraRecovery(page) {
  // A separate context avoids reusing pixels already decoded by the main page,
  // especially WebKit's in-memory resource cache for the exact image URL.
  const context = await page.context().browser().newContext({ viewport: page.viewportSize() });
  const origin = new URL(page.url()).origin;
  await context.route('**/*', route => route.request().url().startsWith(origin) ? route.continue() : route.abort());
  await context.addInitScript(fixtureNow => { Date.now = () => fixtureNow; }, now);
  const startup = await context.newPage(), errors = [], imageRequests = [];
  startup.on('pageerror', error => errors.push(error.message));
  startup.on('request', request => {
    if (new URL(request.url()).pathname === '/skycam/fixture-new.jpg') imageRequests.push(request.url());
  });
  try {
    skycamEmptyNewest = true;
    const emptyResponse = startup.waitForResponse(response => new URL(response.url()).pathname === '/skycam/fixture-new.jpg');
    await startup.goto(page.url());
    const response = await emptyResponse;
    assert.equal(response.status(), 200);
    assert.equal((await response.body()).length, 0, 'Reproduce the HTTP200 zero-byte archive incident');
    await startup.waitForFunction(() => skycamDisplayedEntry?.id === 'fixture-old' && !skycamImageLoading);
    const oldTimestamp = await startup.locator('#skycamTime').textContent();
    assert.equal(oldTimestamp, await startup.evaluate(entry => formatSkyCamTime(entry.capturedAt), cameraFrames[0]));
    assert.equal(await startup.evaluate(() => skycamFollowLive), true);
    assert.equal(await startup.locator('#skycamBadge').getAttribute('data-state'), 'stale');
    assert.equal(await startup.locator('#skycamBadge').evaluate(node => getComputedStyle(node, '::before').backgroundColor), 'rgb(255, 205, 95)');
    assert.doesNotMatch(await startup.locator('#skycamPosition').textContent(), /unavailable|retrying/);
    await startup.evaluate(() => refreshSkyCam());
    assert.equal(await startup.locator('#skycamTime').textContent(), oldTimestamp);
    assert.equal(imageRequests.length, 2);
    assert.equal(new Set(imageRequests).size, 2, 'A failed newest image must be retried at a fresh URL');
    skycamEmptyNewest = false;
    await startup.evaluate(() => refreshSkyCam());
    assert.equal(await startup.evaluate(() => skycamDisplayedEntry.id), 'fixture-new');
    assert.equal(await startup.locator('#skycamTime').textContent(), await startup.evaluate(entry => formatSkyCamTime(entry.capturedAt), cameraFrames[1]));
    assert.equal(await startup.locator('#skycamBadge').getAttribute('data-state'), 'live');
    assert.equal(await startup.locator('#skycamBadge').evaluate(node => getComputedStyle(node, '::before').backgroundColor), 'rgb(70, 212, 126)');
    assert.deepEqual(errors, []);
  } finally {
    skycamEmptyNewest = false;
    await context.close();
  }
}

async function failurePaths(page, browserName) {
  await initialCameraRecovery(page);
  // A healthy ping must not relabel the last displayed observation after failure.
  weatherOffset = -HOUR;
  await page.evaluate(() => fetchWeather());
  const previousTime = await page.locator('#timeVal').textContent();
  const previousObservation = await page.locator('#weatherData').getAttribute('data-observed-at');
  weatherOffset = 0; currentMode = 'error';
  await page.evaluate(() => fetchWeather());
  assert.equal(await page.locator('#timeVal').textContent(), previousTime);
  assert.equal(await page.locator('#weatherData').getAttribute('data-observed-at'), previousObservation);
  assert.equal(await page.locator('#statusBadge').getAttribute('data-state'), 'stale');
  assert.equal(await page.locator('#statusBadge').textContent(), 'RECORDED');
  assert.match(await page.locator('#activeAlertList [data-source=live]').textContent(), /previous observation/);
  await currentReadingsLayout(page, 'stale');
  currentMode = 'partial'; await page.evaluate(() => fetchWeather());
  assert.equal(await page.locator('#tempVal').textContent(), '25.7');
  assert.equal(await page.locator('#blackGlobeTempVal').textContent(), '--');
  assert.equal(await page.locator('#tempValUnit').isVisible(), true);
  assert.equal(await page.locator('#blackGlobeTempValUnit').isVisible(), false);
  assert.equal(await page.locator('#soilTemp10Val').textContent(), '--');
  assert.equal(await page.locator('#radiantDiffVal').textContent(), '--');
  assert.equal(await page.locator('#statusBadge').getAttribute('data-state'), 'partial');
  assert.equal(await page.locator('#statusBadge').textContent(), 'RECORDED');
  await currentReadingsLayout(page, 'partial');
  currentMode = 'hang';
  await page.evaluate(async () => {
    const timeout = AbortSignal.timeout;
    AbortSignal.timeout = ms => timeout.call(AbortSignal, ms === 12000 ? 40 : ms);
    try { await fetchWeather(); } finally { AbortSignal.timeout = timeout; }
  });
  assert.match(await page.locator('#activeAlertList [data-source=live]').textContent(), /timed out/);
  assert.equal(await page.locator('#fetchBtn').isDisabled(), false);
  await currentReadingsLayout(page, 'timeout');
  currentMode = 'fresh'; await page.evaluate(() => fetchWeather());
  assert.match(await page.locator('#statusBadge').textContent(), /LIVE/);
  assert.equal(await page.locator('#currentReadingStatus').isVisible(), false);
  assert.equal(await page.locator('#blackGlobeTempValUnit').isVisible(), true);
  await currentReadingsLayout(page, 'recovered');

  await page.evaluate(() => showSkyCamHistory(0, {manual:false,followLive:true,transitionMs:0}));
  const cameraTime = await page.locator('#skycamTime').textContent();
  // The initial newest frame has already decoded in an image layer. WebKit can
  // legitimately reuse those pixels when its origin later fails. Introduce an
  // unseen capture through the real manifest path so this tests a failed load,
  // rather than requiring every browser to re-fetch a valid cached image.
  const id = 'fixture-new-incoming-' + (++skycamIncomingSequence);
  const incoming = {id,url:'/skycam/'+id+'.jpg',capturedAt:new Date(now).toISOString()};
  const imageRequests = [];
  async function expectImageResponse(status, step) {
    console.log('SkyCam ' + browserName + ' phone: ' + step + ' for ' + id);
    let response;
    try {
      [response] = await Promise.all([
        page.waitForResponse(result => new URL(result.url()).pathname === incoming.url),
        page.evaluate(() => refreshSkyCam())
      ]);
    } catch (error) {
      const state = await page.evaluate(() => ({
        displayed:skycamDisplayedEntry?.id,historyLoading:skycamHistoryLoading,imageLoading:skycamImageLoading,error:skycamImageError,
        layers:getSkyCamImageLayers().map(image=>({src:image.getAttribute('src'),currentSrc:image.currentSrc,complete:image.complete,width:image.naturalWidth}))
      })).catch(()=>({}));
      throw new Error('SkyCam ' + browserName + ' ' + step + ' failed: ' + error.message + '; state=' + JSON.stringify(state));
    }
    assert.equal(response.status(), status, 'SkyCam ' + step + ' must reach the fixture origin');
    imageRequests.push(response.url());
  }
  cameraFrames.push(incoming);
  try {
    skycamFailNewest = true;
    for (let attempt = 0; attempt < 2; attempt++) {
      const attempts = skycamAttempts;
      await expectImageResponse(503, 'failed request ' + (attempt + 1));
      assert.ok(skycamAttempts > attempts, 'The same unseen frame must be requested on each retry');
      assert.equal(await page.locator('#skycamTime').textContent(), cameraTime);
      assert.equal(await page.evaluate(()=>skycamDisplayedEntry?.id), 'fixture-old');
      assert.match(await page.locator('#skycamImageStage .is-active').getAttribute('src'), /fixture-old/);
      assert.match(await page.locator('#skycamBadge').textContent(), /LAST IMAGE/);
    }
    skycamFailNewest = false;
    await expectImageResponse(200, 'recovery request');
    assert.equal(new Set(imageRequests).size, 3, 'Every failed image retry must use a fresh request URL');
    for (const url of imageRequests.slice(1)) assert.equal(new URL(url).searchParams.getAll('_mw_retry').length, 1);
    assert.equal(await page.locator('#skycamTime').textContent(), await page.evaluate(entry => formatSkyCamTime(entry.capturedAt), incoming));
    assert.notEqual(await page.locator('#skycamTime').textContent(), cameraTime);
    assert.equal(new URL(await page.locator('#skycamImageStage .is-active').getAttribute('src'), page.url()).pathname, incoming.url);
    assert.deepEqual(await page.evaluate(()=>({id:skycamDisplayedEntry.id,url:skycamDisplayedEntry.url})), {id:incoming.id,url:incoming.url});
    await page.evaluate(fixtureNow => {Date.now=()=>fixtureNow+3600000;updateSkyCamControls();}, now);
    assert.match(await page.locator('#skycamBadge').textContent(), /LAST IMAGE/);
  } finally {
    skycamFailNewest = false;
    cameraFrames.pop();
    await page.evaluate(fixtureNow => {Date.now=()=>fixtureNow;updateSkyCamControls();}, now);
  }
}

(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  let checked = 0;
  try {
    const engines = (process.env.DASHBOARD_BROWSERS || 'chromium,webkit').split(',').map(name => ({chromium,webkit})[name]);
    assert.ok(engines.every(Boolean), 'DASHBOARD_BROWSERS supports chromium,webkit');
    for (const engine of engines) {
      const browser = await engine.launch(engine === chromium && process.env.CHROMIUM_EXECUTABLE ? {executablePath:process.env.CHROMIUM_EXECUTABLE} : {});
      try {
        for (const width of process.env.DASHBOARD_SKYCAM_ONLY ? [393] : [320, 393, 768, 1024, 1440]) {
          const context = await browser.newContext({ viewport: { width, height: 960 }, colorScheme: 'dark' });
          await context.route('**/*', route => route.request().url().startsWith(origin) ? route.continue() : route.abort());
          await context.addInitScript(fixtureNow => {
            // Keep browser requests on the same clock as the fixed API fixtures, even across an hour boundary.
            Date.now = () => fixtureNow;
            localStorage.setItem('mooreWeatherTheme', 'light');
            localStorage.setItem('mooreWeatherThemeVersion', '4');
            window.__refreshCallbacks = [];
            window.__historyUsage = [];
            const original = window.setInterval;
            window.setInterval = (callback, interval, ...args) => {
              if (interval === 60000) window.__refreshCallbacks.push(callback);
              return original(callback, interval, ...args);
            };
          }, now);
          const page = await context.newPage(), errors = [];
          page.on('pageerror', error => errors.push(error.message));
          for (const pagePath of process.env.DASHBOARD_SKYCAM_ONLY ? ['/index.html'] : ['/index.html', '/daily.html']) {
            mode = 'fresh'; waterReadingMode = 'fresh'; historyMode = 'fresh'; currentMode='fresh'; weatherOffset=0;skycamFailNewest=false;
            await page.goto(origin + pagePath); await ready(page);
            await assertDark(page);
            await page.evaluate(() => {
              const track = window.mooreAnalytics?.track;
              window.mooreAnalytics = {track: (name,data) => {window.__historyUsage.push({name,data});track?.(name,data);}};
            });
            if (pagePath.includes('index')) await page.waitForFunction(() => document.querySelector('[data-current-readings]').dataset.observedAt && document.querySelector('#skycamBadge').textContent.includes('LIVE'));
            else await page.waitForFunction(() => document.querySelector('#dailyStatusBadge').textContent.includes('CURRENT'));
            if (process.env.DASHBOARD_SKYCAM_ONLY) {
              await failurePaths(page, engine.name());
              await reviewScreenshot(page, engine, width, 'skycam-recovery', '.layout-skycam');
              assert.deepEqual(errors, []);
              checked++;
              continue;
            }
            // Current uses the real layout control so responsive card placement runs too.
            if (width >= 900) {
              if (pagePath.includes('index')) await page.evaluate(() => setDesktopLayout('landscape'));
              else await page.evaluate(() => document.body.classList.add('layout-landscape'));
            }
            if (pagePath.includes('index')) {
              await currentReadingsLayout(page);
              await reviewScreenshot(page, engine, width, 'current-readings', '.layout-primary');
              if ([320, 393, 1024].includes(width)) {
                try {
                  await page.evaluate(csv => updateWeatherData(csv), currentRecord({0:199.9, 1:292.5, 2:100,
                    3:-12.3, 4:9.9, 5:1399.9, 6:1099.9, 12:199.9, 15:225, 16:9.99, 19:-24.5, 28:49.9}));
                  await page.waitForFunction(() => document.getElementById('rainSince9Inches').textContent === '(8.86 in)');
                  await currentReadingsLayout(page, 'long values');
                  await reviewScreenshot(page, engine, width, 'current-readings-long', '.layout-primary');
                } finally { await page.evaluate(csv => updateWeatherData(csv), currentRecord()); }
              }
              if (width === 393) {
                await anemometerMotion(page);
                await windCompassMotion(page);
                await weatherDialMotion(page);
                await page.locator('#tempVal').locator('xpath=ancestor::*[contains(@class,"temp-hero")]').press('Enter');
                await historyReady(page, '10m', 24); assert.equal(requests.at(-1).metric, 'air');
                await page.locator('.history-close').click();
                await page.locator('#dewPointVal').locator('xpath=ancestor::*[contains(@class,"quick-stat")]').locator('.current-reading-heading').click();
                await historyReady(page, '10m', 24); assert.equal(requests.at(-1).metric, 'dew');
                await page.locator('.history-close').click();
              }
            }
            // Two representative viewports per browser, with bounded captures
            // instead of images of every long page in the responsive matrix.
            await reviewScreenshot(page, engine, width, pagePath.includes('index') ? 'current' : 'daily');
            if (pagePath.includes('index')) {
              await reviewScreenshot(page, engine, width, 'skycam', '.layout-skycam');
              await reviewScreenshot(page, engine, width, 'soil', '#soilProfile');
            }
            await page.locator('.local-water').scrollIntoViewIfNeeded();
            await page.waitForTimeout(80);
            await bounds(page, width, true);
            if(pagePath.includes('index')) await reviewScreenshot(page,engine,width,'water-levels','#localWater');
            await navigation(page,width);
            await readablePalette(page);
            assert.equal(await page.locator('#waterImportStatus').isVisible(), false);
            assert.match(await page.locator('#connollyStorageTime').textContent(), /Council report/);
            assert.match(await page.locator('#connollySourceCheck').textContent(), /Source checked/);
            assert.equal(await page.locator('#connollyVolume').textContent(), '2,166');
            assert.match(await page.locator('#leslieCapacity').textContent(), /106,000 ML/);
            assert.match(await page.locator('#connollyCapacity').textContent(), /2,166 ML/);
            assert.equal(await page.locator('[data-water-times] .water-time-shared:visible').count(),3,'Matching source timestamps appear once per paired summary');
            assert.equal(await page.locator('[data-water-label]:visible').count(),0,'Duplicate matching timestamps do not add height');
            assert.equal(await page.locator('#connollySourceCheck').isVisible(),true,'Source check time remains separate from the council report date');
            assert.deepEqual(await page.locator('.water-panel footer a').evaluateAll(nodes => nodes.map(n=>n.href)),[
              'https://www.sunwater.com.au/dams/leslie-dam/',
              'https://www.sdrc.qld.gov.au/living-here/environment-water-waste/dam-levels',
              'https://water-monitoring.information.qld.gov.au/',
              'https://www.bom.gov.au/fwo/IDQ65396/IDQ65396.041534.tbl.shtml'
            ]);
            if (width === 320 || width === 393) await waterTimestampStates(page,width);
            await page.locator('#connollyStorage').click(); await historyReady(page, 'daily', 720);
            assert.equal(requests.at(-1).metric, 'connolly-storage');
            assert.equal(await page.locator('[data-resolution="hourly"]').isDisabled(), true);
            await page.locator('.history-close').click();
            if (width === 393) {
              await page.locator('.water-connolly .water-volume').press('Enter'); await historyReady(page,'daily',720);
              assert.equal(requests.at(-1).metric,'connolly-volume','Secondary water measurements keep keyboard history access');
              await page.locator('.history-close').click();
              await page.locator('.water-scots .water-history').press('Enter'); await historyReady(page,'hourly',168);
              assert.equal(requests.at(-1).metric,'condamine-level','The full-width plot retains keyboard history access');
              await queuedHistoryReopen(page,'.water-scots .water-history'); await historyReady(page,'hourly',168);
              assert.equal(requests.at(-1).metric,'condamine-level','A queued close event cannot abort the newly opened history view');
              await page.locator('.history-close').click();
              await page.locator('#warwickBridge').press('Enter'); await historyReady(page,'hourly',168);
              assert.equal(requests.at(-1).metric,'condamine-warwick-level','The bridge reading opens its underlying Warwick history');
              assert.match(await page.locator('#historyNote').textContent(),/Offline fixture/,'Expanded water history retains the source note');
              assert.equal(await page.locator('.history-reference-label').count(),3,'Expanded Warwick history retains all flood references');
              await page.locator('.history-close').click();
            }
            assert.equal(await page.locator('#warwickBridgeValue').textContent(), '1.66');
            assert.equal(await page.locator('#warwickBridgeLabel').textContent(), 'Below bridge');
            assert.equal(await page.locator('#warwickBridgeUnit').textContent(), 'm');
            assert.match(await page.locator('#warwickBridge').getAttribute('title'),/McCahon Bridge · 7\.00m gauge reference/);
            assert.equal(await page.locator('#warwickBridge').getAttribute('data-warning'), 'false');
            if (pagePath.includes('index')) {
              if (width === 393) await failurePaths(page, engine.name());
              await visualWindows(page);
              await cameraControlLayout(page,engine,width);
              await soilInteractions(page,engine,width);
              await soilProfileLayout(page);
              if(width===1440) {
                await page.evaluate(()=>{
                  window.__soilBeforeLayout={card:document.querySelector('#soilProfile'),spark:document.querySelector('#soilProfile .history-spark')};
                  setDesktopLayout('portrait');
                });
                await soilProfileLayout(page);
                await page.evaluate(()=>setDesktopLayout('landscape'));
                await soilProfileLayout(page);
                await page.setViewportSize({width:393,height:960});
                await page.waitForFunction(()=>document.body.classList.contains('layout-portrait') && !document.querySelector('#weatherData').contains(document.querySelector('#soilProfile')));
                await soilProfileLayout(page);
                for (const laptop of [1200,1280,1360]) {
                  await page.setViewportSize({width:laptop,height:960});
                  await page.waitForFunction(()=>document.body.classList.contains('layout-landscape'));
                  const toolbar = await page.locator('.dashboard-tools .dashboard-tool').evaluateAll(tools =>
                    tools.map(tool => {
                      const icon = tool.querySelector('svg').getBoundingClientRect();
                      const label = tool.querySelector('.dashboard-tool-label').getBoundingClientRect();
                      return { iconWidth:icon.width, labelHeight:label.height, overflow:tool.scrollWidth-tool.clientWidth };
                    }));
                  assert.ok(toolbar.length >= 3 && toolbar.every(item => item.iconWidth >= 18 && item.labelHeight <= 20 && item.overflow <= 1),
                    'Dashboard tools must keep their icons and single-line labels at ' + laptop + 'px: ' + JSON.stringify(toolbar));
                }
                await page.setViewportSize({width,height:960});
                await page.waitForFunction(()=>document.body.classList.contains('layout-landscape') && !document.querySelector('#weatherData').contains(document.querySelector('#soilProfile')));
                await soilProfileLayout(page);
                assert.equal(await page.evaluate(()=>window.__soilBeforeLayout.card===document.querySelector('#soilProfile') && window.__soilBeforeLayout.spark===document.querySelector('#soilProfile .history-spark')),true,'Layout changes retain the soil card and its existing sparkline nodes');
              }
              await page.locator('#soilTemp10Val').click(); await historyReady(page,'10m',24);
              assert.equal(requests.at(-1).metric,'soil-temp-10','Soil card retains history navigation in every layout');
              await page.locator('.history-close').click();
              assert.equal(await page.locator('#stationPower .pc-day h3').innerText(), 'Last 24 hours');
              assert.equal(await page.locator('#stationPower .pc-diagnostics').getAttribute('open'), null);
              assert.equal(await page.locator('#stationPower .pc-plot').isVisible(), false);
              assert.deepEqual(await page.locator('.main-container > :is(#weatherData,#soilProfile,#forecastSummary,#stationReplay,#localWater,#homeSolar,.power-pair)').evaluateAll(nodes =>
                nodes.map(n=>n.id || n.className)), ['weatherData','soilProfile','forecastSummary','stationReplay','localWater','homeSolar','power-pair']);
              for (const group of ['damLevels','riverLevels']) {
                const info = page.locator('#' + group + ' .water-site-details');
                await info.locator('summary').click();
                assert.equal(await info.locator('dl').isVisible(), true);
                await info.locator('summary').click();
              }
              await page.locator('.jump-button').click();
              await page.locator('#dashboardSections a[href="#soilProfile"]').click();
              assert.equal(await page.locator('#dashboardSections').isVisible(), false);
              assert.equal(new URL(page.url()).hash, '#soilProfile');
              assert.match(await page.locator('#tempVal').locator('xpath=ancestor::*[contains(@class,"temp-hero")]').locator('.history-spark-caption').textContent(), /24 hours/);
              for (const [mm, inches] of [['25.4', '(1.00 in)'], ['0.0', '(0.00 in)'], ['--', ''], ['225.0', '(8.86 in)']]) {
                await page.evaluate(mm => document.querySelector('#rainSince9Val').textContent = mm, mm);
                await page.waitForFunction(inches => document.querySelector('#rainSince9Inches').textContent === inches, inches);
                assert.equal(await page.locator('#rainSince9Inches').isVisible(), Boolean(inches));
              }
              assert.equal(await page.locator('.rain-primary .unit-suffix').isVisible(), true);
              const sizes = await page.locator('#rainSince9Inches').evaluate(n => ({
                secondary: parseFloat(getComputedStyle(n).fontSize),
                primary: parseFloat(getComputedStyle(document.querySelector('#rainSince9Val')).fontSize)
              }));
              assert.ok(sizes.secondary < sizes.primary);
              const readingSizes = await page.evaluate(() => Object.fromEntries([
                'tempVal', 'blackGlobeTempVal', 'humidityVal', 'rainSince9Val',
                'windSpeedVal', 'windDirDegVal', 'solarRadVal', 'pressureVal', 'dewPointVal', 'evapRateVal'
              ].map(id => [id, parseFloat(getComputedStyle(document.getElementById(id)).fontSize)])));
              assert.equal(new Set(Object.values(readingSizes)).size, 1,
                'all ten current readings match the temperature size: ' + JSON.stringify(readingSizes));
              assert.equal(readingSizes.tempVal, width < 360 ? 26 : width <= 600 ? 30 : 36,
                'uniform readings use the refined responsive size');
              const unitSizes = await page.locator('.layout-primary .current-reading-value .unit-suffix')
                .evaluateAll(nodes => nodes.map(node => parseFloat(getComputedStyle(node).fontSize)));
              assert.equal(unitSizes.length, 10, 'every current reading has a separate unit');
              assert.deepEqual([...new Set(unitSizes)], [width < 360 ? 11 : width <= 600 ? 12 : 13],
                'all current-reading units share one smaller responsive size');
            }
            assert.match(await page.locator('#warwickBridgeContext').textContent(), /McCahon Bridge/);
            assert.equal(await page.locator('.water-scots .water-reference-line').count(), 0);
            await page.locator('#scotsLevel').click(); await historyReady(page, 'hourly', 168);
            assert.equal(requests.at(-1).metric, 'condamine-level');
            assert.match(await page.locator('#historyNote').textContent(),/Offline fixture/,'Scots College source guidance remains in expanded history');
            assert.deepEqual(await page.evaluate(() => window.__historyUsage.at(-1)), { name: 'history-open', data: { measurement: 'condamine-level' } });
            await page.locator('.history-close').click();
            await page.locator('#condamineFlow').click(); await historyReady(page, 'daily', 720);
            assert.equal(requests.at(-1).metric, 'condamine-flow');
            await page.locator('.history-close').click();
            await page.locator(pagePath.includes('daily') ? '#rainTotal' : '#rainSince9Val').click();
            await historyReady(page, pagePath.includes('daily') ? 'daily' : '10m');
            if (pagePath.includes('daily')) { await page.locator('[data-resolution="10m"]').click(); await historyReady(page, '10m', 24); }
            assert.deepEqual(await page.evaluate(() => window.__historyUsage.at(-1)), { name: 'history-open', data: { measurement: 'rain' } });
            await page.selectOption('#historyRange', '720'); await historyReady(page, '10m', 720);
            const first = requests.at(-1), period = await page.locator('#historyPeriod').textContent();
            assert.equal(first.hours, 720); assert.equal(first.end % HOUR, 0);
            assert.match(await page.locator('#historyLegend').textContent(), /4320 readings · 0 missing/);
            assert.match(await page.locator('#historySummary').textContent(), /864.0/);
            assert.equal(await page.locator('.history-rain-total .rain-inches').textContent(), '(34.02 in)');
            assert.equal(await page.locator('#historySummary > div:last-child time').getAttribute('datetime'),
              new Date(first.end - 720 * HOUR + HOUR / 6).toISOString());
            assert.match(await page.locator('#historySummary > div:last-child').textContent(), /10 min ending/);
            await page.locator('[data-resolution="hourly"]').click(); await historyReady(page, 'hourly', 720);
            assert.equal(requests.at(-1).end, first.end);
            assert.equal(await page.locator('#historyPeriod').textContent(), period);
            assert.match(await page.locator('#historyLegend').textContent(), /720 readings · 0 missing/);
            assert.match(await page.locator('#historySummary').textContent(), /864.0/);
            await page.locator('[data-resolution="10m"]').click(); await historyReady(page, '10m', 720);
            assert.equal(requests.at(-1).end, first.end);
            await page.locator('.history-close').click();
            if (width === 1440) {
              if (pagePath.includes('index')) await page.evaluate(() => setDesktopLayout('portrait'));
              else await page.evaluate(() => { document.body.classList.remove('layout-landscape'); document.body.classList.add('layout-portrait'); });
              await page.waitForTimeout(80); await bounds(page, width);
              await page.emulateMedia({ colorScheme: 'light' });
              await page.evaluate(() => {
                // An older open tab can still write its obsolete preference.
                localStorage.setItem('mooreWeatherTheme', 'light');
                window.dispatchEvent(new StorageEvent('storage', {
                  key:'mooreWeatherTheme', oldValue:'dark', newValue:'light', storageArea:localStorage
                }));
              });
              await assertDark(page);
              await bounds(page, width);
            }
            await page.locator('#stationAlertsBtn').click();
            assert.match(await page.locator('#alertTitle').textContent(), /river alerts/);
            assert.match(await page.locator('.alert-dialog').textContent(), /0.50m below McCahon/);
            await page.waitForFunction(() => document.querySelector('#systemHealthChecks').textContent.includes('off-site copy not configured'));
            assert.match(await page.locator('#systemHealthChecks').textContent(), /2 unresolved history gaps/);
            assert.match(await page.locator('#systemHealthChecks').textContent(), /Backups: Pending/);
            assert.match(await page.locator('#systemHealthChecks').textContent(), /Waiting for verified backup/);
            assert.match(await page.locator('#systemHealthChecks').textContent(), /Saved history: Older gaps remain/);
            const alertBox = await page.locator('.alert-dialog').boundingBox();
            assert.ok(alertBox.x >= -1 && alertBox.x + alertBox.width <= width + 1);
            if (pagePath.includes('index') && screenshotWidths.has(width)) {
              await page.locator('#systemHealth summary').click();
              await page.locator('#systemHealth').scrollIntoViewIfNeeded();
              await reviewScreenshot(page, engine, width, 'alerts-health', '#systemHealth');
              await page.locator('#systemHealth summary').click();
            }
            await page.locator('#alertClose').click();
            await page.waitForFunction(()=>document.getElementById('historyAlertSummary').textContent.includes('up to date'));
            assert.equal(await page.locator('#historyStatus').isVisible(),false);
            historyMode='stale';
            await page.evaluate(()=>window.__refreshCallbacks.forEach(fn=>fn()));
            await page.waitForFunction(()=>document.querySelector('#activeAlertList [data-source=history]')?.textContent.includes('10-minute'));
            assert.equal(await page.locator('#historyStatus').count(),0);
            assert.equal(await page.locator('#stationAlertsBtn').evaluate(n=>n.classList.contains('history-warning')),true);
            await page.locator('#stationAlertsBtn').click();
            if (!await page.locator('#historyFeedStatus').isVisible()) await page.locator('#savedHistory summary').click();
            assert.match(await page.locator('#historyFeedStatus').textContent(),/needs attention/);
            assert.match(await page.locator('.alert-dialog').textContent(),/every 15 minutes/);
            await page.locator('#alertClose').click();
            historyMode='gaps';await page.evaluate(()=>window.__refreshCallbacks.forEach(fn=>fn()));
            await page.waitForFunction(()=>document.getElementById('historyFeedStatus').textContent.includes('4 missing intervals'));
            assert.equal(await page.locator('#historyStatus').isVisible(),false,'Older gaps must not leave a dashboard warning when current feeds recover');
            assert.equal(await page.locator('#activeAlertList [data-source=history]').count(),0);
            await page.locator('#stationAlertsBtn').click();
            if (!await page.locator('#historyFeedStatus').isVisible()) await page.locator('#savedHistory summary').click();
            assert.equal(await page.locator('#historyFeedStatus').isVisible(),true);
            assert.match(await page.locator('#historyFeedStatus').textContent(),/2 unresolved gaps/);
            assert.match(await page.locator('#historyAlertSummary').textContent(),/Current history feeds are up to date/);
            assert.match(await page.locator('#historyAlertSummary').textContent(),/unresolved gaps/);
            await page.locator('#alertClose').click();
            if(pagePath.includes('index'))await reviewScreenshot(page,engine,width,'current-archive-gaps');
            historyMode='error';await page.evaluate(()=>window.__refreshCallbacks.forEach(fn=>fn()));
            await page.waitForFunction(()=>document.querySelector('#activeAlertList [data-source=history]')?.textContent.includes('unavailable'));
            assert.equal(await page.locator('#historyStatus').count(),0);
            assert.equal(await page.locator('#stationAlertsBtn').evaluate(n=>n.classList.contains('history-warning')),true);
            historyMode='fresh';await page.evaluate(()=>window.__refreshCallbacks.forEach(fn=>fn()));
            await page.waitForFunction(()=>!document.querySelector('#activeAlertList [data-source=history]'));
            assert.deepEqual(errors, []);
            checked++;
          }
          historyMode='stale';
          await page.goto(origin + '/forecast.html'); await navigation(page,width);
          await readablePalette(page);
          await page.waitForFunction(()=>document.querySelector('#activeAlertList [data-source=history]'));
          assert.match(await page.locator('#activeAlertList [data-source=history]').textContent(),/10-minute/);
          historyMode='fresh';
          await page.locator('.dashboard-history-button').click();
          await historyReady(page,'10m',24);
          await page.locator('.history-close').click();
          if (width === 393) {
            for (const [state, value, label] of [['watch','1.00','Below bridge'],['near','0.50','Below bridge'],['above','0.21','Above bridge'],['at','0.00','At bridge'],['stale','0.20','Below bridge'],['invalid-latest','0.20','Below bridge'],['missing','—','To bridge']]) {
              mode = state; await page.reload(); await ready(page);
              assert.equal(await page.locator('#warwickBridgeValue').textContent(), value);
              assert.equal(await page.locator('#warwickBridgeLabel').textContent(), label);
              const warning = ['watch','near','above','at'].includes(state);
              assert.equal(await page.locator('#warwickBridge').getAttribute('data-warning'), String(warning));
              if (warning) {
                const style = await page.locator('#warwickBridge').getAttribute('style');
                assert.match(style, new RegExp('hsl\\(' + (state === 'watch' ? 42 : state === 'near' ? 21 : 0)));
              }
              if (state === 'stale' || state === 'invalid-latest') {
                assert.match(await page.locator('#warwickBridgeContext').textContent(), /Last available/);
                assert.match(await page.locator('#condamineLevelTime').textContent(), /Last available/,'The shared observation time remains truthful for both readings');
              }
              await bounds(page, width);
            }
            // A failed/stale update must remove warning styling on the existing card.
            mode = 'near'; await page.evaluate(() => window.__refreshCallbacks.forEach(fn => fn()));
            await page.waitForFunction(() => document.querySelector('#warwickBridge').dataset.warning === 'true');
            mode = 'stale'; await page.evaluate(() => window.__refreshCallbacks.forEach(fn => fn()));
            await page.waitForFunction(() => document.querySelector('#warwickBridge').dataset.state === 'stale');
            assert.equal(await page.locator('#warwickBridge').getAttribute('data-warning'), 'false');
            assert.equal(await page.locator('#warwickBridge').evaluate(n => n.style.getPropertyValue('--bridge-warning-colour')), '');
          }
          for (const publicPage of ['/login.html','/help.html']) {
            await page.goto(origin + publicPage);
            await readablePalette(page);
          }
          await context.close();
        }
      } finally { await browser.close(); }
    }
    console.log(process.env.DASHBOARD_SKYCAM_ONLY
      ? 'PASS: zero-byte newest camera fallback, truthful older timestamps, automatic newest recovery, status colours, and existing failure recovery; ' + checked + ' browser/phone combinations.'
      : 'PASS: complete production scripts, failed-reading and failed-image recovery, truthful timestamps, partial sensor faults, bounded requests, health details; ' + checked + ' page/browser/width combinations; four water cards, Connolly history, single-line navigation, matched camera/radar, twenty-four-hour previews, persistent references, bridge states and rainfall inches/peak dates, warning colours, history outage/recovery banners without push permission, and exact 30-day rain comparisons.');
    console.log('Review screenshots: ' + screenshotRoot + ' (Current, SkyCam, Daily and Alerts health at phone and desktop widths).');
  } finally { server.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
