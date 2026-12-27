'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { normalizeRequest } = require('../lib/weather-history');
const { DEPTHS, buildDaily, buildEvent, dailyWindow, loadDaily, loadEvent } = require('../public/soil-model');

const HOUR = 3600000, DAY = 24 * HOUR, STEP = HOUR / 6;
const nine = date => Date.parse(date + 'T09:00:00+10:00');
const end = nine('2026-12-25'), now = end + DAY;
const event = { t: end, date: '2026-12-25', rain: 2.4 };
const series = (id, resolution, points) => ({ metric: { id }, resolution, points });
const days = (id, values) => series(id, 'daily', values.map((value, i) => ({
  t: end - (values.length - 1 - i) * DAY, value, estimated: false
})));
const points = (start, count, reading) => Array.from({ length: count }, (_, i) => {
  const t = start + (i + 1) * STEP;
  return { t, value: reading(t), estimated: false };
});
const first = end - 12 * HOUR;
function tenMinute(wet = first) {
  const rain = series('rain', '10m', points(end - DAY - HOUR, 49 * 6, t => t === wet ? 2.4 : 0));
  const channels = DEPTHS.map(depth => series('soil-moisture-' + depth, '10m',
    points(wet - HOUR - STEP, 151, t => t < wet ? 20 : 20.5)));
  return [rain, ...channels];
}

test('completed reporting days end at 09:00 AEST, including leap years, regardless of the browser timezone', () => {
  assert.equal(dailyWindow(end - 1).end, end - DAY);
  assert.equal(dailyWindow(end).end, end);
  assert.equal(dailyWindow(end + 15 * HOUR).end, end, 'local midnight is not a reporting boundary');
  assert.equal(dailyWindow(nine('2024-02-29')).start, nine('2023-02-28'));
  assert.equal(buildDaily([], { now: nine('2024-03-01') }).days.length, 366);
  const { days: window } = buildDaily([], { now: end });
  assert.equal(window.length, 365);
  assert.equal(window[0].date, '2025-12-26');
  assert.equal(window.at(-1).date, '2026-12-25');
});

test('ranges use independent nearest-rank measurements, 60 valid days and a useful spread', () => {
  const values = Array.from({ length: 60 }, (_, i) => i);
  const raw = days('soil-moisture-20', values);
  raw.points[4].estimated = true;
  const feed = [days('soil-moisture-10', values), raw, days('soil-moisture-30', values.map(i => 35 + i % 2 * .4)),
    days('soil-moisture-40', values.map(i => 30 + i % 2 * .5))];
  const { days: window, profiles } = buildDaily(feed, { now: end });
  assert.deepEqual(profiles[10], { depth: 10, count: 60, total: 365, p5: 2, p95: 56, latest: 59, delta7: 7 });
  assert.equal(profiles[20].count, 59);
  assert.equal(profiles[20].p5, null);
  assert.equal(profiles[30].p95, null);
  assert.equal(profiles[40].p95, 30.5);
  assert.equal(window.at(-60).moisture[10], 0);
  assert.equal(window.at(-56).moisture[20], null);
});

test('daily slots, channel limits, rainy day candidates and exact 7-day differences preserve gaps', () => {
  const rain = days('rain', [0, 4, 8, -1, 2.4]);
  rain.points[2].estimated = true;
  const wet = days('soil-moisture-10', [11, 12, 13, 14, 15, 16, 17, 18, 19]);
  wet.points.splice(1, 1);
  const duplicate = days('soil-moisture-40', [31]);
  duplicate.points.push({ t: end, value: 30 });
  const data = buildDaily([rain, wet, duplicate, days('soil-moisture-20', [21, 101]),
    days('ground', [67]), days('soil-temp-10', [67]), days('soil-temp-30', [22])], { now: end });
  assert.equal(data.profiles[10].delta7, null, 'seven valid observations are not the same as seven days');
  assert.equal(data.profiles[20].latest, null, 'no fallback to last known');
  assert.equal(data.profiles[40].count, 0);
  assert.equal(data.days.at(-1).temperature[0], 67);
  assert.equal(data.days.at(-1).temperature[10], null);
  assert.equal(data.days.at(-1).temperature[30], 22);
  assert.deepEqual(data.events, [event, { t: end - 3 * DAY, date: '2026-12-22', rain: 4 }]);
});

test('rain comparison uses interval ends, complete hourly means and three consecutive increases', () => {
  const feeds = tenMinute();
  feeds[2].points[6].value = 20;
  feeds[3].points.forEach((p, i) => { p.value = i === 7 || i === 8 ? 22 : 20; });
  feeds[4].points.slice(0, 3).forEach(p => { p.value = 19.8; });
  const result = buildEvent(event, feeds, { now });
  assert.equal(result.complete, true);
  assert.equal(result.firstRain, first);
  assert.equal(result.lastRain, first);
  assert.deepEqual(result.rows[0], { depth: 10, before: 20, after: 20.5, delta: .5, delayMinutes: 0,
    count: 151, total: 151, complete: true, reason: '' });
  assert.equal(result.rows[1].delayMinutes, 10);
  assert.equal(result.rows[2].delayMinutes, null);
  assert.match(result.rows[2].reason, /No sustained rise/);
  assert.equal(result.rows[3].delayMinutes, null);
  assert.match(result.rows[3].reason, /Already rising/);
});

test('the day excludes its starting 09:00, includes its final 09:00 and never borrows adjacent rain', () => {
  for (const t of [end - DAY + STEP, end]) {
    const feeds = tenMinute(t);
    const record = buildEvent(event, feeds, { now });
    assert.equal(record.firstRain, t);
    assert.equal(record.rainCount, 144);
    assert.equal(record.rows[0].delayMinutes, 0);
    feeds[0].points.find(p => p.t === (t === end ? end + STEP : end - DAY)).value = 1;
    const mixed = buildEvent(event, feeds, { now });
    assert.equal(mixed.firstRain, t);
    assert.equal(mixed.rows[0].delayMinutes, null);
    assert.match(mixed.reason, /preceding hour|next weather day/);
  }
});

test('incomplete soil windows cannot certify a rise or convert missing data to zero', () => {
  const feeds = tenMinute();
  feeds[1].points[0].estimated = true;
  feeds[2].points[19].value = null;
  feeds[3].points.pop();
  const result = buildEvent(event, feeds, { now });
  assert.equal(result.complete, false);
  assert.deepEqual(result.rows.map(row => row.count), [150, 150, 150, 151]);
  assert.deepEqual(result.rows.map(row => row.delta), [null, .5, null, .5]);
  assert.deepEqual(result.rows.map(row => row.delayMinutes), [null, null, null, 0]);
  const pending = buildEvent(event, tenMinute(), { now: end });
  assert.match(pending.reason, /still in progress/);
  assert.equal(pending.rows[0].after, null);
  assert.equal(pending.rows[0].delayMinutes, null);
});

test('withhold event timing if rainfall has estimated intervals or totals disagree', () => {
  const feeds = tenMinute();
  feeds[0].points[30].estimated = true;
  const incomplete = buildEvent(event, feeds, { now });
  assert.equal(incomplete.rainCount, 143);
  assert.equal(incomplete.firstRain, null);
  assert.equal(incomplete.rows[0].before, null);
  const mismatch = buildEvent({ ...event, rain: 2.6 }, tenMinute(), { now });
  assert.match(mismatch.reason, /totals differ/);
  assert.equal(mismatch.firstRain, null);
  assert.ok(mismatch.rows.every(row => row.delayMinutes === null));
});

function mockArchive(feeds) {
  const state = { calls: [], outstanding: 0, peak: 0 };
  state.fetch = async (path, options) => {
    assert.match(path, /^\/api\/history\?/);
    assert.equal(options.credentials, 'same-origin');
    assert.equal(options.headers.Accept, 'application/json');
    const request = normalizeRequest(Object.fromEntries(new URLSearchParams(path.split('?')[1])), false, now);
    state.calls.push(request);
    state.peak = Math.max(state.peak, ++state.outstanding);
    await new Promise(setImmediate);
    state.outstanding--;
    const item = feeds.find(s => s.metric.id === request.metric && s.resolution === request.resolution);
    if (!item) return { ok: false, status: 503 };
    const points = item.points.filter(p => p.t > request.end - request.hours * HOUR && p.t <= request.end);
    return { ok: true, json: async () => ({ series: [{ ...item, points }] }) };
  };
  return state;
}

test('daily loading uses the shared API bounds, limits concurrency and preserves working channels', async () => {
  const archive = mockArchive([days('rain', [2.4]), days('ground', [21]), days('soil-moisture-10', [25])]);
  const data = await loadDaily({ now: end, temperatures: true, fetch: archive.fetch });
  assert.equal(archive.peak, 2);
  assert.equal(archive.calls.length, 10);
  assert.ok(archive.calls.every(q => q.end === end && q.hours === 8760 && q.resolution === 'daily'));
  assert.equal(data.days.at(-1).temperature[0], 21);
  assert.equal(data.days.at(-1).moisture[10], 25);
  assert.equal(data.failed.length, 7);
  assert.deepEqual(data.events, [event]);
});

test('only a valid selected rain day loads detailed measurements, with a bounded native window', async () => {
  const archive = mockArchive(tenMinute());
  const data = await loadEvent(event, { now, fetch: archive.fetch });
  assert.equal(archive.calls.length, 5);
  assert.equal(archive.calls[0].metric, 'rain');
  assert.equal(archive.calls[0].hours, 49);
  assert.ok(archive.calls.slice(1).every(q => q.resolution === '10m' && q.hours === 26 && q.end === first + DAY));
  assert.equal(data.complete, true);
  assert.equal(data.rows[0].count, 151);
  const missing = mockArchive([]);
  assert.deepEqual((await loadEvent(event, { now, fetch: missing.fetch })).failed, ['rain']);
  assert.equal(missing.calls.length, 1);
  await assert.rejects(loadEvent({ t: end - STEP, rain: 2 }, { now, fetch: missing.fetch }), RangeError);
  assert.equal(missing.calls.length, 1);
});

test('cancelling a selection stops the request queue and expiry propagates authentication status', async () => {
  const archive = mockArchive([]), controller = new AbortController();
  const pending = loadDaily({ now, signal: controller.signal, fetch: archive.fetch });
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(archive.calls.length, 2);
  await assert.rejects(loadDaily({ now, fetch: async () => ({ ok: false, status: 401 }) }), { status: 401 });
});
