'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {METRICS: weather} = require('../lib/weather-history');
const {METRICS: water} = require('../lib/water-data');
const {currentPressure} = require('../public/sensor-quality');
const {domain, segments, previewScale, storageCeiling, previewLayout} = require('../public/history-chart');

function series(id, ...samples) {
  const points = samples.map((p, t) => ({t, min:null, max:null, estimated:false,
    ...(p && typeof p === 'object' ? p : {value:p})}));
  return {metric:weather[id] || water[id], points};
}

test('the two dam cards show the same percentage scale but expanded history still zooms', () => {
  const full = series('connolly-storage', 100, 100);
  const smallRise = series('leslie-storage', 72.2, 72.7);
  const scale = previewScale(full);
  assert.deepEqual(scale, previewScale(smallRise));
  assert.deepEqual(scale.ticks.map(t => t.text), ['0%', '50%', '100%']);
  const {y, bottom} = previewLayout(260, 174, scale);
  assert.equal(y(100), 9);
  assert.equal(y(0), bottom);
  assert.ok(y(72.2) - y(72.7) < 1);
  const [low, high] = domain(smallRise);
  assert.ok(low > 70 && high < 75);
});

test('spill conditions expand both dam previews together, without changing full supply', () => {
  const dams = [series('leslie-storage', {value:98, max:103.8}), series('connolly-storage', 100)];
  const ceiling = storageCeiling([...dams, series('leslie-volume', 106000)]);
  assert.equal(ceiling, 110);
  for (const dam of dams) {
    const scale = previewScale(dam, {ceiling});
    const {y, labels} = previewLayout(210, 64, scale);
    assert.equal(labels.at(-1).lineY, y(100));
    assert.ok(y(103.8) > 0 && y(103.8) < y(100));
  }
});

test('Scots College labels use the hourly envelope in metres, separate from Warwick references', () => {
  const upstream = series('condamine-level', {value:1.125, min:1.117, max:1.245}, {value:null, max:7});
  const scale = previewScale(upstream);
  assert.deepEqual(scale.ticks.map(t => t.text), ['1.117 m', '1.245 m']);
  assert.ok(scale.min < 1.117 && scale.max > 1.245 && scale.max < 2);
  const warwick = series('condamine-warwick-level', 2.3);
  assert.ok(domain(warwick)[1] >= 7);
  assert.deepEqual(warwick.metric.referenceLines.map(t => t.value), [5, 6, 7]);
});

test('only live pressure labels apply the station display correction, once', () => {
  const pressure = series('pressure', 1014.2, 1016.5);
  const original = structuredClone(pressure);
  const live = previewScale(pressure, {currentPressure});
  assert.deepEqual(live.ticks.map(t => t.text), ['1012.3', '1014.6']);
  assert.deepEqual(previewScale(pressure, {currentPressure, width:220}).ticks.map(t => t.text), ['1012.3 hPa', '1014.6 hPa']);
  assert.deepEqual(previewScale(pressure).ticks.map(t => t.text), ['1014.2', '1016.5']);
  assert.deepEqual(pressure, original);
  assert.deepEqual([live.min,live.max], domain(pressure));
  assert.deepEqual(previewScale(series('pressure', null, 804.2), {currentPressure}).ticks, []);
});

test('wind bearings use compass endpoints and the north crossing stays split', () => {
  const bearing = series('direction', 358, 359, 1, 2);
  assert.deepEqual(previewScale(bearing).ticks.map(t => t.text), ['0°', '180°', '360°']);
  assert.equal(segments(bearing.points, true).length, 2);
  const wind = series('wind', {value:6, max:18}, 4.5);
  assert.deepEqual(previewScale(wind).ticks.map(t => t.value), [4.5, 18]);
  assert.deepEqual(previewScale(wind, {width:240}).ticks.map(t => t.text), ['4.5 km/h', '18.0 km/h']);
});

test('flat, sparse and screened readings do not invent an observed range', () => {
  const sparse = series('air', null, {value:43, estimated:true}, {value:-2.1}, -2.1);
  assert.deepEqual(previewScale(sparse).ticks.map(t => t.text), ['-2.1°']);
  assert.deepEqual(previewScale(series('humidity', null, null)).ticks, []);
  assert.deepEqual(previewScale(series('humidity', 0, 100)).ticks.map(t => t.text), ['0.0%', '100.0%']);
  assert.deepEqual(previewScale(series('rain', 0, 0)).ticks.map(t => t.value), [0]);
  assert.deepEqual(previewScale(series('evaporation-total', -.5, 1)).ticks.map(t => t.value), [-.5, 1]);
});

test('compressed scales fit short plots and leave room for the line at small widths', () => {
  const scale = previewScale(series('soil-temp-10', 19.1, 19.2));
  for (const [width,height] of [[76,18], [110,25], [170,42], [550,36]]) {
    const {left,right,labels} = previewLayout(width, height, scale);
    assert.ok(right - left >= 25);
    assert.equal(labels.length, 2);
    assert.ok(labels[0].y - labels[1].y >= labels[0].size);
    for (const label of labels) {
      assert.ok(label.x > 0 && label.x < left);
      assert.ok(label.y >= label.size / 2 && label.y <= height - label.size / 2);
    }
  }
  assert.equal(previewLayout(32, 18, scale).labels.length, 0);
});

test('temperature and moisture labels remain separated in the smallest soil rows', () => {
  for (const sample of [series('soil-temp-10', -12.3, -12.2), series('soil-moisture-10', 0, 100)]) {
    for (const width of [54, 65, 76, 90, 100, 134]) {
      const {left, right, labels} = previewLayout(width, 18, previewScale(sample, {width}));
      assert.ok(right - left >= 25);
      if (width >= 76) assert.equal(labels.length, 2);
      for (const tick of labels) {
        assert.ok(tick.x + 4 <= left && tick.y + tick.size / 2 <= 18 && tick.y - tick.size / 2 >= 0);
      }
      if (labels.length) assert.ok(labels[0].y - labels[1].y > labels[0].size);
    }
  }
});

test('TWL changes width without bridging a gap or restoring old values after a failed refresh', () => {
  const {readFileSync} = require('node:fs');
  const {runInNewContext} = require('node:vm');
  const nodes = {}, listeners = {};
  const element = (ns, tag) => ({
    tag, children:[], setAttribute(k, v) { this[k] = String(v); },
    append(child) { this.children.push(child); }, replaceChildren() { this.children = []; }
  });
  let resize;
  const document = {
    getElementById: id => nodes[id] ??= element(), createElementNS:element, addEventListener() {}
  };
  runInNewContext(readFileSync(require.resolve('../public/instruments'), 'utf8'), {
    window:{addEventListener(name, listener) { listeners[name] = listener; }},
    WeatherChart: require('../public/history-chart'), document,
    ResizeObserver: class { constructor(fn) { resize = fn; } observe() {} }
  });
  const plot = nodes.twlHistory;
  plot.clientWidth = 144; plot.clientHeight = 32;
  listeners['moore-weather-station-trends']({detail:{thermal:[180.1, null, 185.2, 191.0]}});
  assert.equal(plot.viewBox, '0 0 144 32');
  assert.deepEqual(plot.children.filter(n => n.tag === 'text').map(n => n.textContent), ['180.1','191.0']);
  assert.match(plot.children.find(n => n.tag === 'path').d, /^M[^L]+M.+L/);
  plot.clientWidth = 308; resize();
  assert.equal(plot.viewBox, '0 0 308 32');
  assert.equal(plot.children.at(-1).cx, '304');
  listeners['moore-weather-trends-unavailable']();
  resize();
  assert.equal(plot.children.length, 0);
  assert.equal(nodes.twlHistoryLabel.textContent, '—');
  assert.equal(nodes.twlRange.hidden, true);
  assert.doesNotMatch(plot['aria-label'], /191/);
});
