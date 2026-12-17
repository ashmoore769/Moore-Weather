'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
const { trend } = require('../public/reading-trends');
const end = Date.parse('2026-01-01T12:00:00+10:00');
const step = 600000;
function series(values, id = 'air') {
  const points = values.map((value, i) => ({ t: end - (values.length - i - 1) * step, value, estimated: false }));
  return { metric: { id, kind: 'line' }, resolution: '10m', intervalSeconds: 600, points };
}

test('temperature arrows reuse the history fit for the latest four observations', () => {
  const sample = series([45, 25, 26, 26, 26]);
  const before = structuredClone(sample);
  assert.deepEqual(trend(sample, end), { direction: 'warming', change: 0.9 });
  assert.deepEqual(sample, before);
  assert.deepEqual(trend(series([19.4, 19.2, 19, 18.8], 'globe'), end),
    { direction: 'cooling', change: -0.6 });
  assert.deepEqual(trend(series([32.6, 32.3, 32.2, 32]), end),
    { direction: 'cooling', change: -0.57 });
});

test('the 0.2 degree deadband is symmetric and accepts zero and frost', () => {
  assert.deepEqual(trend(series([0, 0, 0, 0]), end), { direction: 'steady', change: 0 });
  for (const sign of [-1, 1]) {
    const values = [0, 0.1, 0.1, 0.2].map(v => v * sign);
    assert.deepEqual(trend(series(values), end), { direction: 'steady', change: 0.18 * sign });
    values[3] = 0.3 * sign;
    assert.equal(trend(series(values), end).direction, sign === 1 ? 'warming' : 'cooling');
  }
});

test('unavailable readings and estimates cannot become a steady or directional arrow', () => {
  for (const bad of [null, '', '23', NaN, Infinity, undefined, -20, 60]) {
    assert.equal(trend(series([22, bad, 23, 24]), end), null);
  }
  assert.equal(trend(series([59, 60, 61, 62], 'globe'), end).direction, 'warming');
  assert.equal(trend(series([30, 35, 40, 86], 'globe'), end), null);
  const s = series([20, 21, 22, 23, 24]);
  for (let i = 1; i < s.points.length; ++i) {
    s.points[i].estimated = true;
    assert.equal(trend(s, end), null);
    s.points[i].estimated = false;
  }
  s.points[3] = null;
  assert.equal(trend(s, end), null);
});

test('allow one trailing bucket awaiting collection but never bridge gaps or use stale data', () => {
  const s = series([20, 21, 22, 23, null]);
  assert.equal(trend(s, end + step - 1).direction, 'warming');
  assert.equal(trend(s, end + step), null);
  assert.equal(trend(s, end - step - 1), null);
  assert.equal(trend(s, NaN), null);
  assert.equal(trend(series([1, 2, 3, 4, null, null]), end), null);
  assert.equal(trend(series([1, 2, 3, 4, null, 6]), end), null);
  for (const time of [end, end - 3 * step, end - step + 1, NaN]) {
    const shifted = series([1, 2, 3, 4]);
    shifted.points[2].t = time;
    assert.equal(trend(shifted, end), null);
  }
});

test('no hourly fallback, unrelated metrics or short windows', () => {
  const s = series([1, 2, 3, 4]);
  for (const bad of [undefined, {}, series([]), series([1, 2, 3]), series([1, 2, 3, 4], 'wind'),
    { ...s, resolution: 'hourly' }, { ...s, intervalSeconds: 3600 }]) {
    assert.equal(trend(bad, end), null);
  }
});

test('browser entry point works without CommonJS and degrades safely if dependencies are missing', () => {
  const window = {};
  const script = readFileSync(require.resolve('../public/reading-trends'), 'utf8');
  runInNewContext(script, { window });
  assert.equal(window.MooreReadingTrends.trend(series([1, 2, 3, 4]), end), null);
  window.WeatherChart = require('../public/history-chart');
  window.WeatherQuality = require('../public/sensor-quality');
  runInNewContext(script, { window });
  assert.equal(window.MooreReadingTrends.trend(series([1, 2, 3, 4]), end).change, 3);
});
