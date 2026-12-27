(function (root) {
  'use strict';
  function segments(points, direction = false) {
    const result = [];
    let segment = [];
    for (const point of points) {
      if (point.value === null || (direction && segment.length && Math.abs(point.value - segment.at(-1).value) > 180)) {
        if (segment.length) result.push(segment);
        segment = [];
      }
      if (point.value !== null) segment.push(point);
    }
    if (segment.length) result.push(segment);
    return result;
  }
  // Reported water observations can be days apart. Locate the timestamp
  // actually under the pointer instead of assuming evenly spaced array slots.
  function nearestPointIndex(points, time) {
    if (!points.length || !Number.isFinite(time)) return -1;
    let low = 0, high = points.length - 1;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (points[middle].t < time) low = middle + 1;
      else high = middle;
    }
    if (low > 0 && time - points[low - 1].t <= points[low].t - time) return low - 1;
    return low;
  }
  function domain(series, includeReferences = true) {
    if (series.metric.kind === 'direction') return [0, 360];
    const values = series.points.flatMap(p => Number.isFinite(p.value) ? [p.value, p.min, p.max].filter(Number.isFinite) : []);
    const references = includeReferences ? (series.metric.referenceLines || []).filter(r => Number.isFinite(r.value)) : [];
    if (references.length) values.push(0, ...references.map(r => r.value));
    if (!values.length) return [0, 1];
    let min = Math.min(...values), max = Math.max(...values);
    const pad = Math.max((max - min) * .16, Math.abs(max) * .0005, 10 ** -series.metric.precision);
    min -= pad; max += pad;
    if (series.metric.kind === 'bar') { min = Math.min(0, min); max = Math.max(0, max); }
    if (['rain', 'solar', 'wind', 'gust', 'humidity'].includes(series.metric.id) || series.metric.id.startsWith('soil-moisture')) min = Math.max(0, min);
    if (references.length && values.every(v => v >= 0)) min = 0;
    return [min, max];
  }

  // Only the two storage previews share an absolute scale. Leave room above
  // full supply for a spill, and let the detailed viewer zoom into small changes.
  const damStorage = id => id === 'leslie-storage' || id === 'connolly-storage';
  function storageCeiling(series) {
    let high = 100;
    for (const s of series.filter(s => damStorage(s.metric.id))) {
      for (const p of s.points) {
        if (Number.isFinite(p.value)) high = Math.max(high, p.value, Number.isFinite(p.max) ? p.max : 0);
      }
    }
    return Math.ceil(high / 10) * 10;
  }

  // Labels describe the plotted observations, including bands and gusts.
  // Never label the padding added for line clearance as an observed extreme.
  function previewScale(series, { currentPressure, ceiling, width = 0 } = {}) {
    const { metric, points } = series;
    if (damStorage(metric.id)) {
      const top = ceiling ?? storageCeiling([series]);
      return { min: 0, max: top, ticks: [0, 50, 100].map(value => ({value, text: value + '%'})) };
    }
    if (metric.kind === 'direction') {
      return { min: 0, max: 360, ticks: [0, 180, 360].map(value => ({value, text: value + '°'})) };
    }
    const [min, max] = domain(series, false);
    const measured = points.filter(p => Number.isFinite(p.value) && !p.estimated);
    const values = measured.flatMap(p => [p.value, p.min, p.max].filter(Number.isFinite));
    if (!values.length) return { min, max, ticks: [] };
    const low = Math.min(...values), high = Math.max(...values);
    const bounds = metric.kind === 'bar' ? [Math.min(0, low), Math.max(0, high)] : [low, high];
    // On phones the number above the plot already carries the unit.
    const unit = metric.unit === '°C' ? '°' : metric.unit === '%' ? '%' :
      metric.unit && (metric.unit === 'm' || width >= 160) ? ' ' + metric.unit : '';
    const ticks = [];
    for (const value of bounds) {
      // The fixed offset translates the current card's scale only. The shared
      // series also feeds the three-hour trend and must keep logger values.
      const display = metric.id === 'pressure' && currentPressure ? currentPressure(value) : value;
      if (!Number.isFinite(display)) continue;
      const text = display.toFixed(metric.precision) + unit;
      if (ticks[0]?.text !== text) ticks.push({value, text});
    }
    return { min, max, ticks };
  }

  // Lay out in actual CSS pixels, including for the thermal card. This keeps
  // markers round, type readable and the same line widths after a resize.
  function previewLayout(width, height, {min, max, ticks}) {
    const compact = height <= 25;
    const size = compact ? 8 : 10;
    const inset = height > 50 ? 9 : compact ? 4 : 6;
    const bottom = height - inset;
    const y = value => bottom - (value - min) / (max - min) * (bottom - inset);
    const gutter = Math.ceil(Math.max(0, ...ticks.map(t => t.text.length)) * size * .65) + 7;
    const left = ticks.length && width >= gutter + 29 ? gutter : 4;
    const labels = [];
    if (left === gutter) {
      for (const tick of ticks) {
        const lineY = y(tick.value);
        // Tiny variations can fit within a single text line. Align the pair to
        // the edges in that case, without visually exaggerating the trace.
        let labelY = lineY;
        if (ticks.length === 2 && y(ticks[0].value) - y(ticks[1].value) < size + 1) {
          labelY = tick === ticks[0] ? bottom : inset;
        }
        labels.push({...tick, x: left - 6, y: labelY, lineY, size});
      }
    }
    return { left, right: width - 4, bottom, y, labels };
  }

  // Least squares uses elapsed time, not array position. Estimated/missing
  // observations never influence the fit. No extrapolation beyond observations.
  function fittedTrend(series) {
    const points = series.points.filter(p => Number.isFinite(p.t) && Number.isFinite(p.value) && !p.estimated).sort((a,b)=>a.t-b.t);
    if (points.length < 3 || points[0].t === points.at(-1).t) return [];
    const start=points[0].t, span=points.at(-1).t-start;
    const xs=points.map(p=>(p.t-start)/span), meanX=xs.reduce((a,b)=>a+b,0)/xs.length;
    const variance=xs.reduce((sum,x)=>sum+(x-meanX)**2,0);
    function fit(values) {
      const mean=values.reduce((a,b)=>a+b,0)/values.length;
      const slope=xs.reduce((sum,x,i)=>sum+(x-meanX)*(values[i]-mean),0)/variance;
      return x=>mean+slope*(x-meanX);
    }
    if(series.metric.kind !== 'direction') {
      const line=fit(points.map(p=>p.value));
      return [{t:start,value:line(0)},{t:start+span,value:line(1)}];
    }
    // Regress unit vectors so 359° and 1° remain neighbours. Where opposing
    // winds cancel, the direction is undefined and the fitted curve has a gap.
    const east=fit(points.map(p=>Math.sin(p.value*Math.PI/180)));
    const north=fit(points.map(p=>Math.cos(p.value*Math.PI/180)));
    return Array.from({length:129},(_,i)=>{
      const x=i/128, e=east(x), n=north(x);
      return {t:start+span*x,value:Math.hypot(e,n)<.1 ? null : (Math.atan2(e,n)*180/Math.PI+360)%360};
    });
  }
  const HOUR = 3600000;
  const resolutions = {
    '10m': { step: HOUR / 6, maxHours: 168 },
    hourly: { step: HOUR, maxHours: 744 },
    daily: { step: 24 * HOUR, maxHours: 17520 }
  };
  function maxHoursForResolution(resolution, metric = {}) {
    if (resolution === '10m' && metric.id === 'rain') return 720;
    if (resolution === 'daily' && metric.maxHours) return metric.maxHours;
    return resolutions[resolution]?.maxHours;
  }
  // Compare complete native hours; never divide an hourly total into six
  // invented ten-minute values. Existing coverage still bounds navigation.
  function rainfallComparisonWindow(start, end, resolution, metric, now = Date.now()) {
    const hours = Math.min(720, Math.max(1, Math.round((end - start) / HOUR)));
    const finish = Math.floor(Math.min(end, now) / HOUR) * HOUR;
    return navigationWindow(finish - hours * HOUR, finish, [resolution], now, resolution, metric);
  }
  function rainfallInches(value) {
    return Number.isFinite(value) && value >= 0 ? '(' + (value / 25.4).toFixed(2) + ' in)' : '';
  }
  function bridgeWarning(difference) {
    if (!Number.isFinite(difference) || difference > 1) return null;
    const progress = Math.max(0, Math.min(1, 1 - difference));
    return { hue: Math.round(42 * (1 - progress)), tint: Math.round(12 + 12 * progress) };
  }
  function bridgeDifference(reading, bridge, now = Date.now()) {
    if (!Number.isFinite(reading?.value) || !Number.isFinite(reading?.t) ||
        !Number.isFinite(bridge?.level) || reading.t > now + 300000) return null;
    const difference = Math.round((bridge.level - reading.value) * 100) / 100;
    return { difference, stale: reading.lastAvailable === true || reading.latestValueAvailable === false || now - reading.t > 30 * 60000,
      text: Math.abs(difference).toFixed(2) + 'm (' + (difference > 0 ? 'Below Bridge' : difference < 0 ? 'Above Bridge' : 'At Bridge') + ')' };
  }
  // Keep navigation within the existing API limits. Whole native periods are
  // essential for totals: daily rain cannot be split into invented hourly rain.
  function navigationWindow(start, end, supported, now = Date.now(), preferred, metric = {}) {
    const limits = Object.fromEntries(Object.entries(resolutions).map(([id, spec]) => [id, { ...spec, maxHours: maxHoursForResolution(id, metric) }]));
    const available = Object.keys(resolutions).filter(r => supported.includes(r));
    const requestedHours = Math.max(1, (end - start) / HOUR);
    const resolution = available.includes(preferred) && requestedHours <= limits[preferred].maxHours ? preferred :
      available.find(r => requestedHours <= limits[r].maxHours && (!metric.coverage ||
        (metric.coverage[r] && start >= metric.coverage[r].start && end <= metric.coverage[r].last + limits[r].step))) || available.at(-1);
    const spec = limits[resolution];
    const quantum = resolution === 'daily' ? 24 : 1;
    let hours = Math.min(spec.maxHours, Math.max(quantum, Math.round(requestedHours / quantum) * quantum));
    const offset = resolution === 'daily' ? metric.dailyOffset ?? 23 * HOUR : 0;
    const completed = Math.floor((now - offset) / spec.step) * spec.step + offset;
    const coverage = metric.coverage?.[resolution];
    // Keep recent missing periods visible when a feed stops updating. Only the
    // oldest edge is constrained by the archive; "all history" ends at last.
    const latest = completed;
    // The first interval starts one native period before its ending timestamp.
    // Including it preserves the first recorded rainfall total and daily dam date.
    const beginning = coverage ? coverage.start : metric.coverage ? latest - spec.step : Date.UTC(metric.water ? 1900 : 2000, 0, 1);
    hours = Math.min(hours, (latest - beginning) / HOUR);
    if (coverage && start <= coverage.start && end === coverage.last) {
      // An all-history request can contain a fractional number of hours. Keep
      // its native first/last periods instead of adding padding to round up.
      hours = Math.min(spec.maxHours, (coverage.last - coverage.start) / HOUR);
    }
    const earliest = beginning + hours * HOUR;
    const finish = Math.max(earliest, Math.min(latest, Math.round((end - offset) / spec.step) * spec.step + offset));
    return { resolution, hours, start: finish - hours * HOUR, end: finish };
  }
  function visibleSeries(series, start, end) {
    const points = series.points.filter(p => p.t > start && p.t <= end);
    const valid = points.filter(p => Number.isFinite(p.value));
    return { ...series, start, end, points, extrema: undefined, latest: valid.at(-1) || null,
      missing: Math.max(0, Math.round((end - start) / (series.intervalSeconds * 1000)) - valid.length) };
  }
  function summary(series) {
    const m = series.metric, valid = series.points.filter(p => Number.isFinite(p.value));
    const period = { '10m': '10-minute', hourly: 'hourly', daily: 'daily' }[series.resolution];
    const noun = m.noun || ({ air: 'temperature', globe: 'temperature', ground: 'temperature', dew: 'dew point',
      humidity: 'humidity', pressure: 'pressure', wind: 'wind speed', gust: 'wind gust', solar: 'solar radiation',
      rain: 'rainfall', battery: 'voltage', panel: 'voltage', load: 'load', charge: 'current', evaporation: 'evaporation rate',
      'evaporation-total': 'evaporation' })[m.id] || (m.id.startsWith('soil-temp') ? 'temperature' : 'soil moisture');
    if (m.kind === 'direction') return [['Latest wind direction', series.latest?.value], ['Available readings', valid.length, ''], ['Missing readings', series.missing, '']];
    const extreme = (stat, label) => {
      const candidates = m.id === 'rain' ? valid.filter(p => !p.estimated) : valid;
      const recorded = candidates.some(p => Number.isFinite(p[stat]));
      const key = recorded ? stat : 'value';
      // Keep the timestamp attached to the same native statistic as the value.
      // For ties, show the earliest recording period, not an invented occurrence time.
      const point = candidates.filter(p => Number.isFinite(p[key])).reduce((best, p) =>
        !best || (stat === 'min' ? p[key] < best[key] : p[key] > best[key]) ||
          (p[key] === best[key] && p.t < best.t) ? p : best, null);
      const detail = m.aggregation === 'TOTAL' ? `${period} ${noun}` : recorded ? noun :
        m.aggregation === 'AVERAGE' ? `${period} average` : m.aggregation === 'MINIMUM' ? `${period} minimum voltage` :
          m.aggregation === 'MAXIMUM' ? `${period} peak gust` : noun;
      const item = [`${label} ${detail}`, point ? point[key] : null];
      if (m.water && series.extrema?.[stat]) {
        const reading = series.extrema[stat];
        return [item[0], reading.value, undefined, { t: reading.t, dateOnly: reading.dateOnly, observed: true }];
      }
      if (point && Number.isFinite(point.t) && (['air', 'globe', 'ground', 'dew'].includes(m.id) || m.id.startsWith('soil-temp-') || (m.id === 'rain' && stat === 'max'))) {
        item.push(undefined, { t: point.t, estimated: Boolean(point.estimated) });
      }
      return item;
    };
    const items = [[m.id === 'leslie-storage' && series.resolution === 'daily' ? 'Latest daily storage high' : `Latest ${noun}`, series.latest?.value], extreme('min', 'Lowest'), extreme('max', 'Highest')];
    if (m.id === 'rain') {
      const measured = valid.filter(p => !p.estimated);
      const incomplete = series.missing > 0 || measured.length !== valid.length;
      items.unshift([incomplete ? 'Recorded rainfall (incomplete)' : 'Total rainfall', measured.length ? measured.reduce((sum, p) => sum + p.value, 0) : null]);
    }
    return items;
  }
  const api = { segments, nearestPointIndex, domain, storageCeiling, previewScale, previewLayout, fittedTrend, navigationWindow, maxHoursForResolution, rainfallComparisonWindow, rainfallInches, bridgeWarning, bridgeDifference, visibleSeries, summary };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.WeatherChart = api;
})(typeof window !== 'undefined' ? window : globalThis);
