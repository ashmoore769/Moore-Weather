'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const model = require('../public/power-balance');
const MINUTE = 60000, HOUR = 60 * MINUTE, END = Date.parse('2026-12-28T11:00:00+10:00');
function sample(minutes, extra = {}) {
  return { observedAt: new Date(END - minutes * MINUTE).toISOString(), batteryVoltageV: 13,
    chargingPowerW: 60, controllerLoadPowerW: 12, pvPowerW: 75, chargeCurrentA: 4.5, ...extra };
}
function trace(id, values, intervalSeconds = 3600) {
  return { metric: { id, unit: id === 'battery' ? 'V' : 'mA',
    aggregation: id === 'battery' ? 'MINIMUM' : 'AVERAGE' }, intervalSeconds, end: END,
    points: values.map((value, i) => ({ t: END - i * intervalSeconds * 1000, value })) };
}

test('Yard uses controller charging watts including zero, and only estimates missing charge from the same sample', () => {
  assert.equal(model.yardPoint(sample(0)).charge, 60);
  assert.equal(model.yardPoint(sample(0, { chargingPowerW: 0 })).charge, 0);
  assert.equal(model.yardPoint(sample(0, { chargingPowerW: -1 })).charge, null);
  assert.equal(model.yardPoint(sample(0, { chargingPowerW: null, chargeCurrentA: null })).charge, null);
  const p = model.yardPoint(sample(0, { chargingPowerW: null }));
  assert.deepEqual(p, { t: END, battery: 13, charge: 58.5, load: 12, estimated: true });
  const day = model.yard([sample(0), sample(1, { chargingPowerW: null })], END);
  assert.equal(day.estimated, true);
  assert.equal(day.in, 0.9875);
  assert.equal(day.out, 0.2);
  assert.equal(day.net, 0.7875);
});

test('Yard uses adjacent one-minute pairs and keeps the simultaneous load at the battery low', () => {
  const day = model.yard([sample(0, { batteryVoltageV: 12.92, chargingPowerW: 0, controllerLoadPowerW: 1.42 }),
    sample(1, { batteryVoltageV: 12.48, chargingPowerW: 0, controllerLoadPowerW: 150.75 }),
    sample(0, { batteryVoltageV: 12.92, chargingPowerW: 0, controllerLoadPowerW: 1.42 }),
    sample(-1), sample(1441)], END);
  assert.equal(day.points.length, 2);
  assert.equal(day.low.battery, 12.48);
  assert.equal(day.low.load, 150.75);
  assert.equal(day.high.battery, 12.92);
  assert.equal(day.coveredHours, 1 / 60);
  assert.equal(day.complete, false);
  assert.equal(day.in, 0);
  assert.equal(day.net, -1.26808333);
});

test('No fake zeros or energy spanning telemetry gaps, missing fields or downsampled history', () => {
  for (const list of [null, [], [null, {}], [sample(0)], [sample(0), sample(15), sample(45)],
    [sample(0), sample(1, { controllerLoadPowerW: null }), sample(2)]]) {
    const day = model.yard(list, END);
    assert.equal(day.in, null);
    assert.equal(day.out, null);
    assert.equal(day.net, null);
    assert.equal(day.coveredHours, 0);
    assert.equal(day.complete, false);
  }
});

test('Yard recognises 1440 samples as complete with unextrapolated edges, but flags missing intervals', () => {
  const list = Array.from({ length: 1440 }, (_, i) => sample(i + 0.25));
  const day = model.yard(list, END);
  assert.equal(day.complete, true);
  assert.equal(day.in, 1439);
  assert.equal(day.out, 287.8);
  list.splice(72, 1);
  const partial = model.yard(list, END);
  assert.equal(partial.complete, false);
  assert.equal(partial.in, 1437);
});

test('24 hourly station means ending 11:00 AEST count as 24 intervals, preserving the sign and units', () => {
  const charge = [260.5,168.9,114.4,76.2,65.2,84.1,.1,0,0,0,0,0,0,0,0,0,28.2,49.1,49.3,49.5,49.9,51.6,337.6,481.3];
  const load = [68.6,68.7,69.1,69,69.1,69.2,67.7,69.8,69.8,69.7,69.7,69.7,69.7,69.8,69.7,69.2,67.8,67.1,67.2,67.2,67.3,67.3,67.5,68.5];
  const day = model.station([trace('charge', [...charge, 900]), trace('load', [...load, 700]),
    trace('battery', [13.2, 13.1, 13.6])], END + 11 * MINUTE);
  assert.equal(day.in, 1865.9);
  assert.equal(day.out, 1648.4);
  assert.equal(day.net, 217.5);
  assert.equal(day.points.length, 24);
  assert.equal(day.end, END);
  assert.equal(day.stepMs, HOUR);
  assert.equal(day.coveredHours, 24);
  assert.equal(day.complete, true);
  assert.equal(day.low.battery, 13.1);
  assert.equal(day.low.t, END - HOUR);
  assert.equal(day.high, null);
});

test('Station excludes estimates, invalid readings, mismatched timestamps, unsupported units and aggregations', () => {
  const c = trace('charge', [0, 100, null, Infinity, 200, 10]);
  const l = trace('load', [70, null, 30, 30, 40, 50]);
  c.points[4].estimated = true;
  l.points[5].t += MINUTE;
  const day = model.station([c, l], END);
  assert.equal(day.coveredHours, 1);
  assert.equal(day.net, -70);
  assert.equal(day.complete, false);
  assert.equal(day.points.find(p => p.t === END - 4 * HOUR).charge, null);
  assert.equal(model.station([l], END).net, null);
  assert.equal(model.station([], END).low, null);
  l.metric.unit = 'A';
  assert.equal(model.station([c, l], END).in, null);
  l.metric.unit = 'mA';
  l.metric.aggregation = 'MAXIMUM';
  assert.equal(model.station([c, l], END).in, null);
});

test('Ten-minute and mixed archives use duration-weighted, fully matched intervals', () => {
  const c = trace('charge', [0, 60, 120, 180, 240, 300], 600);
  const l = trace('load', [60, 60, 60, 60, 60, 60], 600);
  const fine = model.station([c, l], END);
  assert.equal(fine.net, 90);
  assert.equal(fine.coveredHours, 1);
  assert.equal(fine.stepMs, 10 * MINUTE);
  const slow = trace('load', [60]);
  const mixed = model.station([c, slow, trace('battery', [13, 12.5], 600)], END);
  assert.equal(mixed.net, 90);
  assert.equal(mixed.low.t, END - 10 * MINUTE);
  c.points.pop();
  assert.equal(model.station([c, slow], END).net, null);
});
