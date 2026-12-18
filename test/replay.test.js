'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { timeline } = require('../public/replay');

const hour = 3600000, step = hour / 6;
const end = Date.parse('2026-12-18T00:30:00+10:00');
function trace(id, points, intervalSeconds = 600) {
  return { metric: { id }, intervalSeconds, points };
}
function sample(intervalsAgo, value, estimated = false) {
  return { t: end - intervalsAgo * step, value, estimated };
}

test('rain sums only the selected window, preserving measured zero and crossing local midnight', () => {
  const rain = trace('rain', [99, 0, 0.5, 0, 1.25, 0, 2].map((v, i) => sample(6 - i, v)));
  const frame = timeline([rain], 1);
  assert.equal(frame.interval, step);
  assert.equal(frame.start, end - hour);
  assert.equal(frame.end, end);
  assert.deepEqual(frame.rows.map(r => r.t), [5, 4, 3, 2, 1, 0].map(i => end - i * step));
  assert.deepEqual(frame.rows.map(r => r.rain), [0, 0.5, 0, 1.25, 0, 2]);
  assert.deepEqual(frame.rows.map(r => r.total), [0, 0.5, 0.5, 1.75, 1.75, 3.75]);
  assert.ok(frame.rows.every(r => r.partial === false));
});

test('estimated, screened, negative and absent rainfall leave gaps and a partial sum', () => {
  const { rows } = timeline([trace('rain', [
    sample(5, 1), sample(4, 8, true), sample(3, null), sample(2, -1), sample(0, 0.5)
  ])], 1);
  assert.deepEqual(rows.map(r => r.rain), [1, undefined, undefined, undefined, undefined, 0.5]);
  assert.deepEqual(rows.map(r => r.total), [1, 1, 1, 1, 1, 1.5]);
  assert.deepEqual(rows.map(r => r.partial), [false, true, true, true, true, true]);
});

test('a cumulative reading stays unknown until the first measured rain interval', () => {
  const { rows } = timeline([trace('rain', [sample(2, 0), sample(1, 2), sample(0, null)])], 1);
  assert.deepEqual(rows.map(r => r.total), [null, null, null, 0, 2, 2]);
  assert.ok(rows.every(r => r.partial));
  assert.equal(rows.at(-1).t, end);
  assert.equal(rows.at(-1).rain, undefined);
});

test('ten-minute measurements never inherit hourly rain, temperatures or the hourly end time', () => {
  const frame = timeline([
    trace('rain', [sample(0, 12), sample(-6, 1)], 3600),
    trace('air', [sample(0, 30)], 3600),
    trace('air', [sample(1, 20), sample(0, 21)])
  ], 24);
  assert.equal(frame.rows.length, 144);
  assert.equal(frame.interval, step);
  assert.equal(frame.end, end);
  assert.equal(frame.rows.at(-1).air, 21);
  assert.ok(frame.rows.every(r => r.rain === undefined && r.total === null && r.partial));
});

test('hourly fallback keeps each total intact when all shorter intervals are unavailable', () => {
  const frame = timeline([
    trace('rain', [sample(0, null), sample(-1, 14, true)]),
    trace('air', [sample(0, NaN)]),
    trace('rain', [sample(12, 2), sample(6, 0), sample(0, 4)], 3600),
    trace('globe', [sample(6, 35)], 3600)
  ], 3);
  assert.equal(frame.interval, hour);
  assert.equal(frame.end, end);
  assert.deepEqual(frame.rows.map(r => r.rain), [2, 0, 4]);
  assert.deepEqual(frame.rows.map(r => r.total), [2, 2, 6]);
  assert.deepEqual(frame.rows.map(r => r.globe), [undefined, 35, undefined]);
});

test('align readings by exact timestamps without interpolating or shifting gaps', () => {
  const { rows } = timeline([
    trace('air', [sample(0, 0), sample(4, -2), sample(2, 9, true), sample(3.5, 99)]),
    trace('globe', [sample(1, 8), sample(4, 3), { t: NaN, value: 30 }]),
    trace('humidity', [sample(0, 0), sample(1, 80)]),
    trace('gust', [sample(4, 0), sample(0, Infinity)]),
    trace('pressure', [sample(-12, 1000)])
  ], 1);
  assert.deepEqual(rows.map(r => r.air), [undefined, -2, undefined, undefined, undefined, 0]);
  assert.deepEqual(rows.map(r => r.globe), [undefined, 3, undefined, undefined, 8, undefined]);
  assert.equal(rows[1].gust, 0);
  assert.equal(rows[5].gust, undefined);
  assert.equal(rows[5].humidity, 0);
  assert.equal(rows[5].t, end);
});

test('each soil depth retains its measured moisture and independent gaps', () => {
  const depths = [10, 20, 30, 40].map(cm => 'soil-moisture-' + cm);
  const data = depths.map((id, i) => trace(id, [sample(i + 1, i * 10), sample(0, 12 + i, i === 2)]));
  const { rows } = timeline([...data, trace('soil-temp-10', [sample(0, 47)])], 6);
  assert.equal(rows.length, 36);
  assert.deepEqual(depths.map(id => rows.at(-1)[id]), [12, 13, undefined, 15]);
  for (const [i, id] of depths.entries()) {
    const row = rows.at(-2 - i);
    assert.equal(row[id], i * 10);
    assert.deepEqual(depths.filter(d => d in row), [id]);
  }
  assert.equal(rows.at(-1)['soil-temp-10'], undefined);
});

test('no replay is created for empty, unsupported or exclusively estimated series', () => {
  for (const input of [undefined, [], [null, {}], [trace('pressure', [sample(0, 1010)])],
    [trace('air', [sample(0, 20)], 86400)], [trace('rain', [sample(0, 2, true)])],
    [trace('air', [sample(0, null), sample(1, '25'), { t: null, value: 5 }])]]) {
    assert.equal(timeline(input, 24), null);
  }
});

test('opens on the last recorded interval when the next scheduled sample is pending', () => {
  const air = { metric: { id: 'air' }, intervalSeconds: 600,
    points: [{ t: 600000, value: 18 }, { t: 1200000, value: null }] };
  const frame = timeline([air], 3);
  assert.equal(frame.rows[frame.latest].t, 600000);
  assert.equal(frame.end, 1200000);
  assert.equal(frame.rows.at(-1).air, undefined);
});

test('a rejected ten-minute rainfall value does not displace measured hourly rain', () => {
  const rain = (intervalSeconds, value) => ({ metric: { id: 'rain' }, intervalSeconds,
    points: [{ t: 3600000, value }] });
  const frame = timeline([rain(600, -1), rain(3600, 2)], 3);
  assert.equal(frame.interval, 3600000);
  assert.equal(frame.rows.at(-1).rain, 2);
});
