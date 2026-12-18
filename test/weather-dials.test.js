'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { change, daylight, spread } = require('../public/weather-dials');

const hour = 3600000;
const noon = Date.parse('2026-12-18T12:00:00+10:00');
function history(id = 'pressure', seconds = 600) {
  const n = 10800 / seconds;
  return {
    metric: { id }, intervalSeconds: seconds, resolution: seconds === 600 ? '10m' : 'hourly',
    points: Array.from({ length: n + 1 }, (_, i) => ({
      t: noon + (i - n) * seconds * 1000,
      value: id === 'pressure' ? 1008 + i / 10 : 80 - i
    }))
  };
}
test('three-hour changes compare like-for-like averages, including the hourly fallback', () => {
  assert.equal(change(history(), noon), 1.8);
  assert.equal(change(history('humidity'), noon), -18);
  assert.equal(change(history('pressure', 3600), noon), 0.3);
  const data = history();
  data.points.push({ t: noon + 600000, value: null });
  assert.equal(change(data, noon + 610000), 1.8);
  assert.equal(change(data, noon + 1200000), null);
});
test('reject missing, estimated, misaligned, screened and future endpoints', () => {
  for (const invalid of [{ value: null }, { value: 810 }, { estimated: true }, { t: noon - 3 * hour + 1 }]) {
    const data = history();
    Object.assign(data.points[0], invalid);
    assert.equal(change(data, noon), null);
  }
  assert.equal(change(history(), noon - 1), null);
  assert.equal(change(history('air'), noon), null);
  assert.equal(change(undefined, noon), null);
});
test('dew point and air temperature share one scale even at saturation and outside typical conditions', () => {
  assert.equal(spread(18.2, 18.2).air, spread(18.2, 18.2).dew);
  assert.ok(spread(-50, 30).dew < spread(-50, 30).air);
  assert.ok(spread(18, 17).dew > spread(18, 17).air);
  assert.equal(spread(null, 30), null);
  assert.equal(spread(4, 80), null);
});

function forecast(now) {
  return {
    fetchedAt: new Date(now).toISOString(),
    daily: [noon, noon + 24 * hour].map(mid => ({
      time: (mid - 12 * hour) / 1000, sunrise: (mid - 6 * hour) / 1000, sunset: (mid + 6 * hour) / 1000
    }))
  };
}
test('sunrise, midday and sunset are interpreted in Brisbane time, across UTC midnight', () => {
  const state = now => daylight(forecast(now), now);
  assert.deepEqual(state(noon), { fraction: .5, caption: '6h 0m to sunset' });
  assert.equal(state(noon - 6 * hour).fraction, 0);
  assert.equal(state(noon - 7 * hour).caption, '1h 0m to sunrise');
  assert.equal(state(noon + 6 * hour - 1).caption, '1m to sunset');
  assert.deepEqual(state(noon + 6 * hour), { fraction: null, caption: '12h 0m to sunrise' });
  const night = noon + 7 * hour, last = forecast(night);
  last.daily.pop();
  assert.deepEqual(daylight(last, night), { fraction: null, caption: 'After sunset' });
});
test('withhold daylight for old, absent, wrong-day or inverted forecast times', () => {
  assert.equal(daylight(null, noon), null);
  assert.equal(daylight(forecast(noon - 6 * hour), noon), null);
  assert.equal(daylight({ ...forecast(noon), stale: true }, noon), null);
  for (const sunset of [null, noon / 1000 - 7 * 3600, noon / 1000 + 24 * 3600, noon]) {
    const data = forecast(noon);
    data.daily[0].sunset = sunset;
    assert.equal(daylight(data, noon), null);
  }
});

test('mounted dials clear stale markers and distinguish zero readings from unavailable ones', t => {
  const byId = {};
  function element() {
    return {
      children: [], classList: { add() {} },
      append(...nodes) { this.children.push(...nodes); },
      querySelector() { return null; },
      setAttribute() {},
      toggleAttribute(name, on) { this[name] = on; }
    };
  }
  for (const id of ['humidityVal', 'pressureVal', 'solarRadVal', 'dewPointVal']) {
    const body = element();
    byId[id] = { body, closest: () => body };
  }
  global.document = { getElementById: id => byId[id], createElement: element };
  t.after(() => { delete global.document; });
  t.mock.method(Date, 'now', () => noon);
  const dials = require('../public/weather-dials').mount();
  const values = [0, 0, 0, 26, 0, 0, 1011];
  values[19] = 12;
  const series = [history(), history('humidity')];
  dials.update(values, series, noon, true, forecast(noon));
  const [humidity, pressure, solar, dew] = Object.values(byId).map(v => v.body.children[0].children);
  assert.equal(humidity[0].textContent, '−18.0 pts in 3 h');
  assert.equal(humidity[1]['data-muted'], false);
  assert.equal(pressure[0].textContent, '+1.8 hPa in 3 h');
  assert.equal(solar[0].textContent, '6h 0m to sunset');
  assert.match(dew[1].innerHTML, /Air 26.0°/);
  dials.update(values, series, noon, false, forecast(noon));
  for (const [detail, dial] of [humidity, pressure, solar]) {
    assert.equal(detail.textContent, 'Last reading');
    assert.equal(dial['data-muted'], true);
  }
  assert.equal(dew[1].innerHTML, '');
  dials.update([], series, noon, true, null);
  for (const [detail] of [humidity, pressure, solar]) assert.equal(detail.textContent, 'Unavailable');
});
