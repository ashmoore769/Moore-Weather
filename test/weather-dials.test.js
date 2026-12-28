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
  assert.deepEqual(state(noon), { night: false, caption: '6h 0m to sunset' });
  assert.equal(state(noon - 6 * hour).night, false);
  assert.equal(state(noon - 7 * hour).caption, '1h 0m to sunrise');
  assert.equal(state(noon + 6 * hour - 1).caption, '1m to sunset');
  assert.deepEqual(state(noon + 6 * hour), { night: true, caption: '12h 0m to sunrise' });
  const night = noon + 7 * hour, last = forecast(night);
  last.daily.pop();
  assert.deepEqual(daylight(last, night), { night: true, caption: 'After sunset' });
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

function mountDials(t) {
  const byId = {};
  function element() {
    return {
      children: [], classList: { add() {} }, draws: 0,
      get innerHTML() { return this.markup; },
      set innerHTML(content) { this.markup = content; this.draws++; },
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
  const [humidity, pressure, solar, dew] = Object.values(byId).map(v => v.body.children[0].children);
  return { dials, humidity, pressure, solar, dew };
}

test('live pressure follows the corrected number, with or without a three-hour trend', t => {
  const { dials, pressure } = mountDials(t);
  const [detail, dial, scale] = pressure;
  assert.match(scale.textContent, /995 to 1035 hPa/);
  assert.match(scale.textContent, /Fish at 1020 hPa/);
  function read(raw, series = []) {
    dials.update([0, 0, 0, 26, 0, 0, raw], series, noon, true, null);
    assert.match(dial.innerHTML, /class="pressure-fish" transform="rotate\(22\.5 48 53\)"/);
    return dial.innerHTML.match(/class="pressure-needle" transform="rotate\(([-.0-9]+)/)?.[1];
  }
  assert.equal(read(1020.6), '16.65'); // 1018.7 hPa, 59.25% of the arc
  assert.equal(detail.textContent, 'Trend pending');
  assert.equal(dial['data-muted'], false);
  assert.equal(read(1020.6, [history()]), '16.65');
  assert.equal(detail.textContent, '+1.8 hPa in 3 h');
  assert.equal(read(1021.9), '22.50'); // At 1020 displayed the needle meets the fish.
  for (const [raw, angle] of [[996.9, '-90.00'], [1016.9, '0.00'], [1036.9, '90.00'],
    [980, '-90.00'], [1050, '90.00'], [810, undefined], [null, undefined]]) assert.equal(read(raw), angle);
  assert.equal(detail.textContent, '—');
});

test('irradiance, not time of day, sets the daytime position and the same arch stays at night', t => {
  const { dials, solar } = mountDials(t);
  const [detail, dial, scale] = solar;
  assert.match(scale.textContent, /0 to 1500 W\/m²/);
  function read(value, times = forecast(noon)) {
    dials.update([0, 0, 0, 26, 0, value, 1011], [], Date.now(), true, times);
    assert.match(dial.innerHTML, /url\(#sun-path\)/);
    return dial.innerHTML.match(/class="solar-marker" transform="translate\(([^)]+)/)?.[1];
  }
  assert.equal(read(0), '10.00 54.00');
  assert.match(dial.innerHTML, /stop-color="#ffe7ab"/);
  assert.doesNotMatch(dial.innerHTML, /solar-moon/);
  assert.equal(read(750), '48.00 16.00');
  assert.equal(read(1500), '86.00 54.00');
  assert.equal(read(1700), '86.00 54.00');
  assert.equal(read(750, null), '48.00 16.00');
  assert.equal(detail.textContent, '—');
  assert.equal(read(2200), undefined);
  const night = noon + 7 * hour;
  Date.now.mock.mockImplementation(() => night);
  assert.equal(read(3, forecast(night)), '10.00 54.00');
  assert.match(dial.innerHTML, /solar-moon/);
  assert.match(dial.innerHTML, /stop-color="#b7dafe"/);
  assert.doesNotMatch(dial.innerHTML, /#eba878|#ffe7ab|#fa9967/);
  assert.equal(detail.textContent, '11h 0m to sunrise');
  assert.equal(read(null, forecast(night)), undefined);
  assert.doesNotMatch(dial.innerHTML, /solar-moon/);
  const sunrise = noon + 18 * hour;
  Date.now.mock.mockImplementation(() => sunrise);
  assert.equal(read(0, forecast(sunrise)), '10.00 54.00');
  assert.match(dial.innerHTML, /stop-color="#ffe7ab"/);
  assert.doesNotMatch(dial.innerHTML, /solar-moon|#b7dafe/);
});

test('the waves pivot at the measured humidity and settle at both ends of the scale', t => {
  const { dials, humidity: [, dial] } = mountDials(t);
  function read(value, fresh = true) {
    dials.update([0, 0, value], [], noon, fresh, null);
    return dial.innerHTML;
  }
  for (const value of [.1, 5, 23.6, 50, 91, 99.9]) {
    const svg = read(value);
    assert.equal((svg.match(/class="rh-wave"/g) || []).length, 2);
    assert.ok(svg.includes('translate(48 ' + (75 - .71 * value).toFixed(2) + ')'));
    assert.match(svg, /clip-path="url\(#rh-mask\)"/);
    const tilt = Number(svg.match(/--rh-tilt:([\d.]+)deg/)[1]);
    assert.ok(tilt > 0 && tilt <= 9);
    if (value < 10 || value > 90) assert.ok(tilt < 9);
  }
  assert.doesNotMatch(read(100), /rh-wave/);
  assert.match(read(100), /fill="url\(#rh-water\)"/);
  for (const svg of [read(0), read(null), read(101), read(50, false)]) {
    assert.doesNotMatch(svg, /rh-wave|url\(#rh-water\)|NaN/);
  }
});

test('sunlight gets longer and brighter with irradiance and clears at night, zero and expiry', t => {
  const { dials, solar: [, dial] } = mountDials(t);
  function read(value, fresh = true, times = forecast(Date.now())) {
    dials.update([0, 0, 45, 26, 0, value], [], Date.now(), fresh, times);
    return dial.innerHTML;
  }
  let lastOpacity = 0, lastLength = 0;
  for (const value of [1, 80, 400, 820, 1100, 1500]) {
    const svg = read(value);
    const opacity = Number(svg.match(/class="sunlight"[^>]+opacity="([\d.]+)"/)[1]);
    const rays = [...svg.matchAll(/class="sun-ray" d="M0 -([\d.]+)V-([\d.]+)"/g)];
    assert.equal(rays.length, 7);
    const length = rays[0][2] - rays[0][1];
    assert.ok(opacity > lastOpacity && opacity <= 1 && length > lastLength);
    lastOpacity = opacity;
    lastLength = length;
  }
  assert.equal(read(1600), read(1500));
  assert.match(read(820, true, null), /sun-ray/);
  for (const svg of [read(0), read(null), read(2200), read(820, false)]) {
    assert.doesNotMatch(svg, /sun-ray|sunlight|NaN/);
  }
  Date.now.mock.mockImplementation(() => noon + 7 * hour);
  assert.match(read(3), /solar-moon/);
  assert.doesNotMatch(read(3), /sun-ray|sunlight/);
});

test('history and forecast refreshes leave uninterrupted motion on unchanged dials', t => {
  const { dials, humidity, solar } = mountDials(t);
  const values = [0, 0, 50, 26, 0, 820];
  dials.update(values, [], noon, true, null);
  dials.update(values, [history('humidity')], noon, true, forecast(noon));
  assert.equal(humidity[0].textContent, '−18.0 pts in 3 h');
  assert.equal(solar[0].textContent, '6h 0m to sunset');
  assert.equal(humidity[1].draws, 1);
  assert.equal(solar[1].draws, 1);
  values[5] = 120;
  dials.update(values, [], noon, true, null);
  assert.equal(humidity[1].draws, 1);
  assert.equal(solar[1].draws, 2);
});

test('mounted dials clear stale markers and distinguish zero readings from unavailable ones', t => {
  const { dials, humidity, pressure, solar, dew } = mountDials(t);
  const values = [0, 0, 0, 26, 0, 0, 1011];
  values[19] = 12;
  const series = [history(), history('humidity')];
  dials.update(values, series, noon, true, forecast(noon));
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
  assert.doesNotMatch(pressure[1].innerHTML, /pressure-needle/);
  assert.doesNotMatch(solar[1].innerHTML, /solar-marker|solar-moon/);
  assert.equal(dew[1].innerHTML, '');
  dials.update([], series, noon, true, null);
  for (const [detail] of [humidity, pressure, solar]) assert.equal(detail.textContent, '—');
});
