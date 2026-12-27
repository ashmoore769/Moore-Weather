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

function thermalCard() {
  const {readFileSync} = require('node:fs');
  const {runInNewContext} = require('node:vm');
  const nodes = {}, listeners = {};
  const element = (ns, tag) => ({
    tag, children:[], dataset:{}, style:{setProperty(){}}, querySelector(){ return this; },
    toggleAttribute(k, on){ this[k] = on; },
    setAttribute(k, v) { this[k] = String(v); },
    append(child) { this.children.push(child); }, replaceChildren() { this.children = []; }
  });
  let resize;
  const document = {
    getElementById: id => nodes[id] ??= element(), createElementNS:element, addEventListener() {}
  };
  runInNewContext(readFileSync(require.resolve('../public/instruments'), 'utf8'), {
    window:{addEventListener(name, listener) { listeners[name] = listener; }},
    WeatherChart: require('../public/history-chart'), document, setTimeout() {}, clearTimeout() {},
    ResizeObserver: class { constructor(fn) { resize = fn; } observe() {} }
  });
  const plot = nodes.twlHistory;
  plot.clientWidth = 144; plot.clientHeight = 32;
  const read = (twl, age=0) => listeners['weather-reading-update']({
    reading:{values:[0,0],observedAt:new Date(Date.now()-age).toISOString()},twl
  });
  const show = thermal => listeners['moore-weather-station-trends']({detail:{thermal}});
  return {nodes, plot, listeners, resize, read, show};
}

test('TWL dial puts green on the left, red on the right and keeps the actual W/m² value', () => {
  const {nodes, read} = thermalCard();
  const arcs = nodes.twlArc.children.filter(n => n.tag === 'path');
  const ticks = nodes.twlArc.children.filter(n => n.tag === 'line');
  assert.equal(arcs.length,4);
  assert.equal(ticks.length,41);
  assert.equal(arcs[0].stroke,'#ee9992');
  assert.equal(arcs.at(-1).stroke,'#67cfa1');
  assert.ok(arcs.every(n=>n.d.includes('A61 61 0 0 0 ')), 'Sweep follows descending values');
  assert.ok(+ticks[0].x1 > 74 && +ticks.at(-1).x1 < 74);
  for (const value of [100,115,140,200,220,300,400,445.9]) {
    read(value);
    assert.equal(nodes.twlValue.textContent,value.toFixed(1));
    const x = +nodes.twlMarker.cx, y = +nodes.twlMarker.cy;
    if (value < 200) assert.ok(x>74);
    if (value > 200) assert.ok(x<74);
    if (value === 200) assert.ok(Math.abs(x-74)<.001 && y===7);
    assert.ok(Math.abs(Math.hypot(x-74,y-68)-61)<.001);
    if(value >= 400) assert.equal(arcs.at(-1).d.endsWith(x+','+y),true);
  }
  for (const [value,age] of [['unavailable',0],[0,0],[300,181000]]) {
    read(value,age);
    assert.equal(nodes.twlMarker.visibility,'hidden');
    assert.equal(nodes.twlValue.textContent,'—');
  }
});

test('TWL history rises as the estimate falls, while time, units and band colours stay true', () => {
  const {plot,show,nodes} = thermalCard();
  const values=Object.freeze([300,185,130,100]);
  show(values);
  const line=plot.children.find(n=>n.tag==='path');
  const coords=line.d.slice(1).split('L').map(p=>p.split(' ').map(Number));
  assert.equal(coords.length,4);
  for(let i=1;i<coords.length;i++) {
    assert.ok(coords[i][0]>coords[i-1][0] && coords[i][1]<coords[i-1][1]);
  }
  assert.equal(+plot.children.at(-1).cy,6);
  assert.equal(plot.children.at(-1).fill,'#ee9992');
  assert.equal(line.stroke,'url(#twlTrace)');
  const gradient=plot.children.find(n=>n.tag==='defs').children[0];
  assert.ok(+gradient.y1 < +gradient.y2);
  assert.deepEqual(gradient.children.map(n=>+n.offset),[0,.075,.075,.2,.2,.6,.6,1]);
  assert.match(nodes.twlRange.textContent,/100.0 to 300.0 W.m²/);
  assert.match(plot['aria-label'],/greater heat stress/);
  show([350,348]);
  const night=plot.children.find(n=>n.tag==='path').d.slice(1).split('L').map(p=>+p.split(' ')[1]);
  assert.ok(night.every(y=>y>24) && Math.abs(night[1]-night[0]) < 1, 'A cool night stays near the bottom');
  show([95,96]);
  assert.ok(+plot.children.at(-1).cy < 7, 'A hot plateau stays near the top');
  show([180.1,180.3]);
  const labels=plot.children.filter(n=>n.tag==='text');
  assert.ok(+labels[1].y - +labels[0].y >= 10, 'Close labels remain legible and upright');
  show([240,240,240]);
  assert.equal(plot.children.filter(n=>n.tag==='text').length,1);
  assert.equal(plot.children.at(-1).fill,'#67cfa1');
});

test('TWL changes width without bridging a gap or restoring old values after a failed refresh', () => {
  const {nodes, plot, listeners, resize} = thermalCard();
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
  assert.equal(nodes.twlDirection.hidden, true);
  assert.doesNotMatch(plot['aria-label'], /191/);
});
