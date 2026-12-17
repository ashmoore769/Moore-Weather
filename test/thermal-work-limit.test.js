'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { estimateTwl } = require('../lib/thermal-work-limit');

// Synthetic coefficients for numerical tests only.
const profile = {
  pressureKpa: 100, clo: 0.45, posture: 0.7, permeability: 0.5,
  skin: [36, -0.005, -0.000015],
  conductance: [84, 72, 1.3, 37.9],
  sweat: [0.5, 0.4, 1.15, 37.4], sweatMin: 0.3, sweatMax: 1,
  vapour: [0.6105, 17.27, 237.3, 0.00066],
};
const base = { air: 30, humidity: 60, globe: 35, wind: 4 };

test('display estimate retains precision through thermal balance and calm conditions', () => {
  for (const [air, humidity, globe, wind, expected] of [
    [25, 50, 25, 0, 207.573682],
    [30, 60, 35, 4, 174.624033],
    [30, 60, 40, 4, 136.414860],
    [30, 60, 40, 12, 140.704019],
    [38, 50, 45, 0, 52.264723],
    [30, 99.9, 30, 3, 134.571736],
  ]) {
    const result = estimateTwl({ air, humidity, globe, wind }, profile);
    assert.ok(Number.isFinite(result) && Math.abs(result - expected) < 0.00001);
  }
  assert.equal(estimateTwl({ ...base, wind: 0 }, profile), estimateTwl({ ...base, wind: 0.72 }, profile));
  const overridden = estimateTwl({ ...base, pressureKpa: 95 }, profile);
  assert.ok(Number.isFinite(overridden));
  assert.equal(overridden, estimateTwl(base, { ...profile, pressureKpa: 95 }));
  assert.notEqual(overridden, estimateTwl(base, profile));
});

test('missing, substituted and invalid observations never yield an estimate', () => {
  for (const key of Object.keys(base)) {
    for (const value of [undefined, null, NaN, Infinity, '', '25', 1000000]) {
      assert.equal(estimateTwl({ ...base, [key]: value }, profile), null);
    }
  }
  for (const sample of [
    { humidity: 0 }, { humidity: 100 }, { wind: -1 }, { pressureKpa: null },
    { pressureKpa: 1013 }, { globe: -20 }, { air: -20 }, { air: 55, globe: -10, wind: 90 },
    { estimated: true }, { interpolated: true }, { air: 40, humidity: 80, globe: 65, wind: 2 },
  ]) assert.equal(estimateTwl({ ...base, ...sample }, profile), null);
  assert.equal(estimateTwl(null, profile), null);
});

test('an absent, malformed or out-of-range profile disables the calculation', () => {
  for (const field of Object.keys(profile)) {
    const partial = { ...profile };
    delete partial[field];
    assert.equal(estimateTwl(base, partial), null);
  }
  for (const invalid of [
    { extra: true }, { skin: [36] }, { sweat: 'x' }, { sweatMax: 0.2 },
    { permeability: 0 }, { pressureKpa: Infinity }, { posture: 2 },
    { conductance: [NaN, 0, 0, 0] }, { vapour: [1, 2, null, 4] },
  ]) assert.equal(estimateTwl(base, { ...profile, ...invalid }), null);

  const original = process.env.TWL_PROFILE;
  try {
    delete process.env.TWL_PROFILE;
    assert.equal(estimateTwl(base), null);
    for (const value of ['{', 'null', '[]', 'false', '{}', '1'.repeat(3000)]) {
      process.env.TWL_PROFILE = value;
      assert.equal(estimateTwl(base), null);
    }
    process.env.TWL_PROFILE = JSON.stringify(profile);
    assert.equal(estimateTwl(base), estimateTwl(base, profile));
  } finally {
    if (original === undefined) delete process.env.TWL_PROFILE;
    else process.env.TWL_PROFILE = original;
  }
});

test('current and archived estimates agree on channel identity and omit unreliable history', () => {
  const { currentEstimate, thermalHistory } = require('../lib/thermal-readings');
  const { currentSensors } = require('../public/sensor-quality');
  const readings = {'1':4, '3':60, '4':30, '9':23, '58':35};
  const raw = ['2026/01/01','12:00:00',...currentSensors.map(k => readings[k] ?? 0),0].join(',');
  assert.equal(currentEstimate(raw,profile),'174.6');
  assert.equal(currentEstimate('invalid',profile),'unavailable');
  const series = Object.entries(base).map(([id,value]) => ({
    metric:{id}, resolution:'10m', intervalSeconds:600,
    points:Array.from({length:4}, (_,i) => ({t:i*600000, value}))
  }));
  series[0].points[1].estimated = true;
  series[1].points[2].t++;
  series[2].points[3].value = null;
  assert.deepEqual(thermalHistory(series,profile),[174.6,null,null,null]);
  series[0].resolution = 'hourly';
  assert.deepEqual(thermalHistory(series,profile),[]);
  assert.deepEqual(thermalHistory([],profile),[]);
});
