/* Recorded intervals only. The existing trends response supplies every trace. */
(() => {
  'use strict';
  const depths = [10, 20, 30, 40].map(cm => 'soil-moisture-' + cm);
  const ids = ['rain', 'air', 'globe', 'gust', 'humidity', ...depths];
  const finite = Number.isFinite;
  const HOUR = 3600000;

  function timeline(series, hours) {
    if (!Array.isArray(series)) return null;
    const relevant = series.filter(s => ids.includes(s?.metric?.id) && Array.isArray(s.points));
    // Only compare readings from the same sampling period. In particular, never
    // spread an hourly rain total across six ten-minute intervals.
    const step = [600, 3600].find(seconds => relevant.some(s =>
      s.intervalSeconds === seconds && s.points.some(p => finite(p?.t) && finite(p.value) && !p.estimated && (s.metric.id !== 'rain' || p.value >= 0))));
    if (!step) return null;
    const data = relevant.filter(s => s.intervalSeconds === step);
    const interval = step * 1000;
    const end = Math.max(...data.flatMap(s => s.points.map(p => p?.t).filter(finite)));
    const start = end - hours * HOUR;
    const rows = Array.from({ length: hours * HOUR / interval }, (_, i) => ({ t: start + (i + 1) * interval }));
    for (const { metric, points } of data) {
      for (const p of points) {
        if (!finite(p?.t) || !finite(p.value) || p.estimated || (metric.id === 'rain' && p.value < 0)) continue;
        const row = rows[(p.t - start) / interval - 1];
        if (row) row[metric.id] = p.value;
      }
    }
    let total = 0, missing = 0, count = 0;
    for (const row of rows) {
      if (finite(row.rain)) { total += row.rain; count++; }
      else missing++;
      row.total = count ? total : null;
      row.partial = missing > 0;
    }
    // A scheduled interval can appear before its first reading has landed.
    // Keep the gap on the graph but open the replay on the last observation.
    const latest = rows.findLastIndex(r => ids.some(id => finite(r[id])));
    return { rows, interval, start, end, latest };
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { timeline };
    return;
  }
  const $ = id => document.getElementById('replay' + id);
  const card = document.getElementById('stationReplay');
  if (!card) return;
  const graph = $('Graph'), slider = $('Slider');
  const clock = new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Brisbane', hour: 'numeric', minute: '2-digit', hour12: true });
  const day = new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Brisbane', day: 'numeric', month: 'short' });
  const number = (v, unit = '') => finite(v) ? v.toFixed(1) + unit : '–';
  const time = t => clock.format(t).replace(/\s+/g, ' ');
  const names = ['10 cm', '20 cm', '30 cm', '40 cm'];
  const modes = { air: ['air', 'globe'], soil: depths };
  let raw, frame, playing, lastWidth, lastFailed = false;
  let mode = 'air', hours = 24, index = -1, geometry;

  function paintPlot() {
    if (!frame || card.hidden) return;
    const { rows, start, end } = frame;
    const keys = modes[mode];
    const width = graph.clientWidth;
    if (!width) return;
    lastWidth = width;
    const left = 38, right = width - 8, n = rows.length, dx = (right - left) / n;
    const x = i => left + (i + 1) * dx;
    const values = rows.flatMap(r => keys.map(k => r[k])).filter(finite);
    const lo = values.length ? Math.floor(Math.min(...values)) : 0;
    const hi = values.length ? Math.max(lo + 1, Math.ceil(Math.max(...values))) : 1;
    const y = v => 20 + 77 * ((hi - v) / (hi - lo));
    const peak = Math.max(.2, ...rows.map(r => r.rain ?? 0));
    const rainHeight = v => v / peak * 42;
    geometry = { x, y, dx };
    const label = (px, py, text, anchor = 'end') => '<text x="' + px + '" y="' + py + '" text-anchor="' + anchor + '">' + text + '</text>';
    const line = (a,b,c,d) => '<path stroke="var(--border)" d="M' + a + ' ' + b + 'L' + c + ' ' + d + '"/>';
    const unit = mode === 'air' ? '°C' : '%';
    let svg = '';
    for (const v of [lo, (hi + lo) / 2, hi]) {
      svg += line(left, y(v), right, y(v));
      if (values.length) svg += label(left - 7, y(v) + 3, v === hi ? v + unit : v);
    }
    if (!values.length) svg += label((left + right) / 2, 63, 'No recorded ' + (mode === 'air' ? 'temperatures' : 'soil moisture'), 'middle');
    svg += line(left, 163, right, 163) + label(left - 7, 138, 'mm');
    if (rows.some(r => finite(r.rain))) svg += label(left - 7, 125, number(peak));
    const ticks = width < 390 ? 2 : width < 610 ? 3 : 6;
    for (let i = 0; i <= ticks; i++) {
      const t = start + (end - start) * i / ticks;
      const px = left + (right - left) * i / ticks;
      svg += label(px, 181, time(t), !i ? 'start' : i === ticks ? 'end' : 'middle');
    }
    rows.forEach((r,i) => {
      if (r.rain === 0) return;
      const h = finite(r.rain) ? Math.max(1, rainHeight(r.rain)) : 4;
      svg += '<rect x="' + (x(i) - dx * .91) + '" y="' + (163 - h) + '" width="' + dx * .82 + '" height="' + h + '" rx="' + Math.min(dx / 3, 2) + '" fill="var(' + (finite(r.rain) ? '--rp-rain' : '--border-strong') + ')"/>';
    });
    keys.forEach((key,k) => {
      let path = '';
      rows.forEach((row,i) => {
        if (!finite(row[key])) return;
        const prev = finite(rows[i - 1]?.[key]);
        path += (prev ? 'L' : 'M') + x(i) + ' ' + y(row[key]);
        if (!prev && !finite(rows[i + 1]?.[key])) path += 'h.01';
      });
      svg += '<path fill="none" stroke="var(--rp-' + k + ')" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" d="' + path + '"/>';
    });
    graph.setAttribute('viewBox', '0 0 ' + width + ' 190');
    graph.innerHTML = svg + '<g id="replayCursor"></g>';
    // Thumb width is 16 CSS pixels. Its centre follows the interval end.
    slider.style.left = (x(0) - 8) + 'px';
    slider.style.width = (right - x(0) + 16) + 'px';
    paintCursor();
  }

  function paintCursor() {
    if (!geometry || !$('Cursor')) return;
    const { x, y, dx } = geometry;
    const px = x(index);
    let svg = '<rect fill="var(--rp-rain)" opacity=".14" x="' + (px - dx) + '" width="' + dx + '" y="9" height="155" rx="2"/>' +
      '<path stroke="var(--muted)" stroke-dasharray="3 3" d="M' + px + ' 6V165"/>';
    modes[mode].forEach((key,k) => {
      const v = frame.rows[index][key];
      if (!finite(v)) return;
      const shape = ['<circle r="4.5"/>','<path d="M0-6 6 0 0 6-6 0Z"/>','<rect x="-4" y="-4" width="8" height="8"/>','<path d="M0-5 5 4-5 4Z"/>'][k];
      svg += '<g transform="translate(' + px + ' ' + y(v) + ')" fill="var(--rp-' + k + ')" stroke="var(--surface)" stroke-width="1.5">' + shape + '</g>';
    });
    $('Cursor').innerHTML = svg;
  }

  function setPlaying(on) {
    clearInterval(playing);
    playing = null;
    $('Play').setAttribute('aria-label', on ? 'Pause replay' : 'Play replay');
    $('Play').querySelector('path').setAttribute('d', on ? 'M6 4h2v12H6ZM12 4h2v12h-2Z' : 'm6 4 10 6-10 6Z');
    if (!on || !frame) return;
    if (index === frame.rows.length - 1) show(0);
    playing = setInterval(() => show(index + 1), hours === 24 ? 320 : 600);
  }

  function show(i) {
    if (!frame) return;
    const { rows, start } = frame;
    index = Math.max(0, Math.min(i, rows.length - 1));
    const row = rows[index];
    slider.value = index;
    $('Prev').disabled = index === 0;
    $('Next').disabled = index === rows.length - 1;
    if ($('Next').disabled && playing) setPlaying(false);
    $('Time').textContent = time(row.t);
    $('Date').textContent = day.format(row.t) + ' · AEST';
    const details = [];
    const cells = $('Readings').children;
    modes[mode].forEach((key,k) => {
      const cell = cells[k], v = row[key];
      const unit = mode === 'air' ? '°C' : '%';
      const delta = v - rows[0][key];
      cell.querySelector('strong').textContent = number(v, unit);
      cell.lastElementChild.textContent = finite(delta) ? (delta > .049 ? '+' : '') + number(delta, mode === 'air' ? '°' : ' pp') : '–';
      details.push(cell.firstElementChild.textContent + ' ' + number(v, unit));
    });
    const rain = cells[cells.length - 1];
    rain.querySelector('strong').textContent = number(row.total, ' mm');
    rain.lastElementChild.textContent = row.partial ? (row.total === null ? 'No data' : 'Partial sum') :
      'Since ' + day.format(start) + ' · ' + time(start);
    rain.lastElementChild.title = 'Rain recorded from ' + day.format(start) + ', ' + time(start) + ' AEST' +
      (row.partial ? ' (some intervals unavailable)' : '');
    $('Rain').textContent = number(row.rain, ' mm');
    $('RH').textContent = number(row.humidity, '%');
    $('Gust').textContent = number(row.gust, ' km/h');
    slider.setAttribute('aria-valuetext', [day.format(row.t), time(row.t) + ' AEST', ...details, 'Rain ' + $('Rain').textContent,
      'Humidity ' + $('RH').textContent, 'Peak gust ' + $('Gust').textContent].join(', '));
    paintCursor();
  }

  function rebuild() {
    const t = frame && index !== frame.latest && index < frame.rows.length - 1 ? frame.rows[index]?.t : null;
    frame = timeline(raw, hours);
    $('Body').hidden = $('Note').hidden = !frame;
    $('Status').hidden = false;
    if (!frame) {
      setPlaying(false);
      $('Status').textContent = 'Recorded weather is currently unavailable.';
      return;
    }
    const { rows, end, interval } = frame;
    const last = rows[frame.latest];
    const delayed = lastFailed || Date.now() - end > interval * 2 || !last || end - last.t > interval;
    $('Status').hidden = !delayed;
    $('Status').textContent = delayed ? last ? 'Last recorded interval ends ' + day.format(last.t) + ', ' + time(last.t) + ' AEST. Updates delayed.' : 'No readings in this time window.' : '';
    const labels = mode === 'air' ? ['Air temp', 'Black globe'] : names;
    $('Readings').innerHTML = [...labels, 'Rainfall'].map((name,k) =>
      '<div style="--accent:var(--rp-' + (k === labels.length ? 'rain' : k) + ')"><span>' + name + '</span><strong></strong><small></small></div>').join('');
    $('Interval').textContent = interval === HOUR ? '1 h rain' : '10 min rain';
    const gaps = rows.some(r => !finite(r.rain));
    $('Note').textContent = 'Drag to inspect · ' + (mode === 'air' ? 'Temperature change' : 'Moisture change in percentage points') +
      ' from ' + day.format(rows[0].t) + ', ' + time(rows[0].t) + ' · Rain bars per ' + (interval === HOUR ? 'hour' : '10 min') + (gaps ? ' · Grey marks show missing rain data' : '');
    slider.max = rows.length - 1;
    const previous = rows.findIndex(r => r.t === t);
    geometry = null;
    show(previous >= 0 ? previous : frame.latest >= 0 ? frame.latest : rows.length - 1);
    paintPlot();
  }

  card.querySelectorAll('[data-mode],[data-hours]').forEach(btn => btn.addEventListener('click', () => {
    setPlaying(false);
    if (btn.dataset.mode) mode = btn.dataset.mode;
    else hours = Number(btn.dataset.hours);
    card.dataset.view = mode;
    for (const b of btn.parentElement.children) b.setAttribute('aria-pressed', String(btn === b));
    if (raw) rebuild();
  }));
  $('Prev').addEventListener('click', () => { setPlaying(false); show(index - 1); });
  $('Next').addEventListener('click', () => { setPlaying(false); show(index + 1); });
  $('Play').addEventListener('click', () => setPlaying(!playing));
  slider.addEventListener('input', () => { setPlaying(false); show(Number(slider.value)); });
  document.addEventListener('visibilitychange', () => { if (document.hidden) setPlaying(false); });
  window.addEventListener('moore-weather-station-trends', event => {
    raw = event.detail.series;
    lastFailed = false;
    rebuild();
  });
  window.addEventListener('moore-weather-trends-unavailable', () => { lastFailed = true; rebuild(); });
  if (typeof ResizeObserver === 'function') new ResizeObserver(() => {
    if (graph.clientWidth !== lastWidth) paintPlot();
  }).observe(graph);
  else window.addEventListener('resize', paintPlot);
})();
