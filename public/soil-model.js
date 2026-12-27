/* Native Moore Weather archive only. Times are interval ends, in epoch ms. */
(function (root) {
  'use strict';
  const DEPTHS = Object.freeze([10, 20, 30, 40]);
  const HOUR = 3600000, DAY = 24 * HOUR, STEP = HOUR / 6, AEST = 10 * HOUR;
  const MIN_DAYS = 60, MIN_SPAN_PP = .5, RISE_PP = .5;
  const moisture = depth => 'soil-moisture-' + depth;
  const temperature = depth => 'soil-temp-' + depth;
  const byDepth = fn => Object.fromEntries(DEPTHS.map(depth => [depth, fn(depth)]));
  const dateKey = t => new Date(t + AEST).toISOString().slice(0, 10);
  const finite = Number.isFinite;
  const endOfDay = now => Math.floor((now + HOUR) / DAY) * DAY - HOUR; // 23:00 UTC = 09:00 AEST

  function dailyWindow(now = Date.now()) {
    const end = endOfDay(Number(now));
    const prior = new Date(end + AEST), month = prior.getUTCMonth();
    prior.setUTCFullYear(prior.getUTCFullYear() - 1);
    if (prior.getUTCMonth() !== month) prior.setUTCDate(0); // 29 Feb → 28 Feb
    return { start: prior.getTime() - AEST, end };
  }

  // The history API can clip a query to a different archive boundary for
  // each sensor. Never align by array index or silently reuse older readings.
  function readings(series, id, resolution) {
    const feed = series.find(s => s?.metric?.id === id && s.resolution === resolution);
    const result = new Map();
    if (!Array.isArray(feed?.points)) return result;
    const [min, max] = id === 'rain' ? [0, Infinity] : id === 'ground' ? [-15, 80] :
      id.startsWith('soil-temp-') ? [-15, 65] : [0, 100];
    for (const point of feed.points) {
      if (!finite(point?.t)) continue;
      const { t, value } = point;
      const valid = !point.estimated && !result.has(t) && finite(value) && value >= min && value <= max;
      result.set(t, valid ? value : null);
    }
    return result;
  }

  function buildDaily(series, { now = Date.now(), failed = [] } = {}) {
    const { start, end } = dailyWindow(now);
    const rain = readings(series, 'rain', 'daily');
    const ground = readings(series, 'ground', 'daily');
    const water = byDepth(d => readings(series, moisture(d), 'daily'));
    const heat = byDepth(d => readings(series, temperature(d), 'daily'));
    const days = [];
    for (let t = start + DAY; t <= end; t += DAY) {
      days.push({ t, date: dateKey(t), rain: rain.get(t) ?? null,
        moisture: byDepth(d => water[d].get(t) ?? null),
        temperature: { 0: ground.get(t) ?? null, ...byDepth(d => heat[d].get(t) ?? null) } });
    }
    const profiles = byDepth(depth => {
      const values = days.map(day => day.moisture[depth]).filter(finite).sort((a, b) => a - b);
      const count = values.length;
      // Nearest-rank percentiles are actual measured daily means.
      const percentile = p => values[Math.ceil(count * p / 100) - 1];
      const usable = count >= MIN_DAYS && percentile(95) - percentile(5) >= MIN_SPAN_PP - 1e-9;
      const latest = days.at(-1).moisture[depth], weekAgo = days.at(-8).moisture[depth];
      const delta7 = finite(latest) && finite(weekAgo) ? latest - weekAgo : null;
      return { depth, count, total: days.length, p5: usable ? percentile(5) : null,
        p95: usable ? percentile(95) : null, latest, delta7 };
    });
    // Candidates are rainy weather days. Only MEM3 can locate rain within one.
    const events = days.filter(day => day.rain > 0).map(({ t, date, rain }) => ({ t, date, rain })).reverse();
    return { start, end, days, profiles, events, failed };
  }

  const mean = values => values.every(finite) ? values.reduce((sum, n) => sum + n, 0) / values.length : null;
  const slots = (map, first, count) => Array.from({ length: count }, (_, i) => map.get(first + i * STEP) ?? null);
  function rainWindow(event, series, now) {
    const end = event.t, start = end - DAY;
    if (!finite(end) || end !== endOfDay(end) || end > now || !finite(event.rain) || event.rain <= 0) {
      throw new RangeError('Select a recorded rainy day ending at 9 am AEST.');
    }
    const feed = readings(series, 'rain', '10m');
    const values = slots(feed, start + STEP, 144);
    const rainCount = values.filter(finite).length;
    const result = { start, end, date: dateKey(end), rain: event.rain, rainCount, rainTotal: 144,
      firstRain: null, lastRain: null, complete: false, reason: '' };
    if (rainCount !== 144) return { ...result, reason: 'Incomplete 10-minute rain record' };
    const total = values.reduce((sum, n) => sum + n, 0);
    // Native totals display to 0.1 mm. Withhold timing if the two feeds disagree.
    if (!total || Math.round(total * 10) !== Math.round(event.rain * 10)) {
      return { ...result, reason: 'Daily and 10-minute rain totals differ' };
    }
    const wet = values.flatMap((value, i) => value > 0 ? [start + (i + 1) * STEP] : []);
    const first = result.firstRain = wet[0];
    result.lastRain = wet.at(-1);
    const prior = slots(feed, first - HOUR, 6);
    const following = slots(feed, end + STEP, (first + DAY - end) / STEP);
    if (first + DAY > now) result.reason = 'The 24-hour comparison is still in progress';
    else if (!prior.every(finite) || !following.every(finite)) result.reason = 'Gaps in surrounding rain readings';
    else {
      result.complete = true;
      if (prior.some(n => n > 0)) result.reason = 'Rain in the preceding hour';
      else if (following.some(n => n > 0)) result.reason = 'Further rain on the next weather day';
    }
    return result;
  }

  function buildEvent(event, series, { now = Date.now(), failed = [] } = {}) {
    const rain = rainWindow(event, series, now);
    const rows = DEPTHS.map(depth => {
      const row = { depth, before: null, after: null, delta: null, delayMinutes: null,
        count: 0, total: 151, complete: false, reason: rain.reason };
      if (rain.firstRain === null) return row;
      // Six preceding means, the first wet interval itself, and 144 more.
      const values = readings(series, moisture(depth), '10m');
      const first = rain.firstRain - HOUR;
      const window = slots(values, first, row.total).map((value, i) => first + i * STEP <= now ? value : null);
      const prior = window.slice(0, 6);
      row.count = window.filter(finite).length;
      row.complete = rain.complete && row.count === row.total;
      row.before = mean(prior);
      row.after = mean(window.slice(-6));
      if (finite(row.before) && finite(row.after)) row.delta = row.after - row.before;
      if (row.reason) return row;
      if (!row.complete) return { ...row, reason: 'Incomplete moisture record' };
      // A conservative timing aid only. Do not infer the cause of a rise.
      if (mean(prior.slice(3)) - mean(prior.slice(0, 3)) >= .2 - 1e-9) {
        return { ...row, reason: 'Already rising before rain' };
      }
      const threshold = Math.max(...prior) + RISE_PP;
      for (let i = 6; i <= window.length - 3; i++) {
        if (window.slice(i, i + 3).every(value => value >= threshold - 1e-9)) {
          return { ...row, delayMinutes: (i - 6) * 10 };
        }
      }
      return { ...row, reason: 'No sustained rise' };
    });
    return { ...rain, rows, failed, complete: rows.every(row => row.complete) };
  }

  // Two requests at a time leave the shared read-only worker free for other
  // dashboard charts. A cancelled selection must not enqueue its remaining jobs.
  async function requestSeries(ids, resolution, start, end, options) {
    const { signal, fetch = root.fetch.bind(root) } = options;
    const hours = Math.ceil((end - start) / HOUR);
    const series = [], failed = [];
    const deadline = AbortSignal.timeout(20000);
    const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
    let next = 0;
    async function read() {
      while (next < ids.length) {
        combined.throwIfAborted();
        const metric = ids[next++];
        const params = new URLSearchParams({ metric, resolution, hours: String(hours), end: new Date(end).toISOString() });
        try {
          const response = await fetch('/api/history?' + params, { signal: combined, credentials: 'same-origin', cache: 'no-store',
            headers: { Accept: 'application/json', 'X-Moore-Soil': '1' } });
          if (!response.ok) throw Object.assign(new Error('Soil history unavailable'), { status: response.status });
          const item = (await response.json()).series?.[0];
          if (item?.metric?.id !== metric || item.resolution !== resolution || !Array.isArray(item.points)) throw new Error('Unexpected history data');
          series.push(item);
        } catch (error) {
          combined.throwIfAborted();
          if (error.status === 401) { next = ids.length; throw error; }
          failed.push(metric);
        }
      }
    }
    await Promise.all([read(), read()]);
    combined.throwIfAborted();
    return { series, failed };
  }

  async function loadDaily(options = {}) {
    const now = Number(options.now ?? Date.now()), { start, end } = dailyWindow(now);
    const ids = ['rain', ...DEPTHS.map(moisture)];
    if (options.temperatures) ids.push('ground', ...DEPTHS.map(temperature));
    const { series, failed } = await requestSeries(ids, 'daily', start, end, options);
    return buildDaily(series, { now, failed });
  }

  async function loadEvent(event, options = {}) {
    const now = Number(options.now ?? Date.now()), latest = Math.floor(now / STEP) * STEP;
    const { start, end } = rainWindow(event, [], now);
    const rain = await requestSeries(['rain'], '10m', start - HOUR, Math.min(end + DAY, latest), options);
    const { firstRain } = rainWindow(event, rain.series, now);
    if (!firstRain) return buildEvent(event, rain.series, { now, failed: rain.failed });
    const soil = await requestSeries(DEPTHS.map(moisture), '10m', firstRain - HOUR - STEP, Math.min(firstRain + DAY, latest), options);
    return buildEvent(event, [...rain.series, ...soil.series], { now, failed: soil.failed });
  }

  const api = { DEPTHS, MIN_DAYS, MIN_SPAN_PP, RISE_PP, dailyWindow, buildDaily, buildEvent, loadDaily, loadEvent };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.MooreSoil = api;
})(globalThis);
