/* Live values remain owned by the weather feed. Replay uses separate daily means,
   so a station refresh can never overwrite the selected day (or vice versa). */
(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const card = $('soilProfile'), model = window.MooreSoil;
  if (!card || !model) return;
  const { DEPTHS } = model;
  const { isFinite: valid } = Number;
  const dayName = new Intl.DateTimeFormat('en-AU', { day:'numeric', month:'short', year:'numeric', timeZone:'Australia/Brisbane' });
  const shortDay = new Intl.DateTimeFormat('en-AU', { day:'numeric', month:'short', timeZone:'Australia/Brisbane' });
  const clock = new Intl.DateTimeFormat('en-AU', { hour:'numeric', minute:'2-digit', timeZone:'Australia/Brisbane' });
  const fixed = (n, unit = '') => valid(n) ? n.toFixed(1) + unit : '—';
  const change = n => valid(n) ? (Math.abs(n) < .05 ? '0.0' : (n > 0 ? '+' : '−') + fixed(Math.abs(n))) : '—';
  const fault = (id, message = '') => window.dispatchEvent(new CustomEvent('mw-fault', { detail:{ id, message } }));
  const archive = card.querySelector('.soil-archive'), explorer = $('soilExplorer'), toggle = $('soilToggle');
  const play = $('soilPlay'), slider = $('soilDay'), eventList = $('soilEvent'), events = $('soilEvents');
  const returns = card.querySelectorAll('.soil-return'), ranges = card.querySelectorAll('[data-days]');
  const rows = [0, ...DEPTHS].map(depth => {
    const row = $(depth ? 'soilDepth' + depth : 'groundTempReading');
    const cells = Array.from(row.querySelectorAll('.soil-reading-value'), cell => {
      const wet = cell.classList.contains('moisture');
      const live = cell.querySelector('.soil-reading-value-number span');
      const mean = document.createElement('span');
      mean.id = live.id + 'Mean';
      mean.className = 'soil-mean';
      mean.hidden = true;
      cell.append(mean);
      return { cell, live, mean, wet };
    });
    return { row, depth, cells };
  });
  let history = null, inspected = null, span = 30, visibleDays = [], timer = null;
  let loading = false, nextRead = 0, near = false, wide = false, expanded = false;
  let observation = null, eventRequest = null;
  const eventCache = new Map();

  // One scale per physical sensor. No extrapolation between probes or through missing days.
  function fraction(depth, value) {
    const profile = history?.profiles[depth];
    if (!valid(value) || !valid(profile?.p5) || !valid(profile.p95)) return null;
    return Math.min(1, Math.max(0, (value - profile.p5) / (profile.p95 - profile.p5)));
  }
  function tone(x) {
    const middle = [97,124,144], edge = x < .5 ? [233,160,77] : [57,163,239];
    return 'rgb(' + middle.map((n,i) => Math.round(n + (edge[i]-n) * Math.abs(2*x-1))).join(',') + ')';
  }
  function describe(x) {
    return x < .25 ? 'Relatively dry' : x > .75 ? 'Relatively wet' : 'Typical';
  }
  function waterBar(cell, depth, water, previous) {
    const x = fraction(depth, water), week = fraction(depth, previous);
    const label = cell.querySelector('.soil-reading-value-label'), scale = cell.querySelector('.soil-scale');
    scale.hidden = x === null;
    cell.toggleAttribute('data-rated', !scale.hidden);
    label.textContent = scale.hidden ? 'Moisture' : describe(x);
    if (scale.hidden) {
      cell.removeAttribute('title');
      return null;
    }
    const { p5, p95 } = history.profiles[depth];
    const delta = week === null ? null : water - previous;
    cell.style.setProperty('--soil-tone', tone(x));
    cell.style.setProperty('--soil-ink', x < .25 ? '#ffca84' : x > .75 ? '#8cd5ff' : 'var(--muted)');
    cell.style.setProperty('--fraction', (x * 100) + '%');
    scale.querySelector('b').hidden = week === null;
    if (week !== null) cell.style.setProperty('--week', (week * 100) + '%');
    const key = scale.querySelector('.soil-scale-key');
    key.firstElementChild.textContent = fixed(p5);
    key.lastElementChild.textContent = fixed(p95);
    key.querySelector('strong').textContent = change(delta);
    cell.title = describe(x) + ' · Usual range ' + fixed(p5) + '–' + fixed(p95, '%') +
      (week === null ? '' : ' · Seven days earlier ' + fixed(previous, '%') + ' · ' + change(delta) + ' percentage points');
    return { depth, x, delta };
  }
  function headline(values) {
    const top = values.find(v => v.depth === 10), base = values.find(v => v.depth === 40);
    if (top && base && Math.abs(top.x - base.x) > .45) {
      return top.x > base.x ? 'Wetter near the surface' : 'Drier near the surface';
    }
    if (values.length === 4) {
      if (values.every(v => v.x > .75)) return 'Relatively wet at every depth';
      if (values.every(v => v.x < .25)) return 'Relatively dry at every depth';
      if (values.every(v => valid(v.delta) && v.delta <= -.5)) return 'All four depths are drying';
      if (values.every(v => valid(v.delta) && v.delta >= .5)) return 'All four depths are wetter';
      if (values.every(v => v.x >= .25 && v.x <= .75)) return 'Typical at every depth';
    }
    const driest = values.filter(v => v.x < .25), wettest = values.filter(v => v.x > .75);
    if (driest.length === 1) return 'Relatively dry at ' + driest[0].depth + ' cm';
    if (wettest.length === 1) return 'Relatively wet at ' + wettest[0].depth + ' cm';
    return 'Moisture by depth';
  }
  function paintRows() {
    const back = inspected !== null, day = back ? history.days[inspected] : null;
    const observationTime = Date.parse(observation || $('weatherData')?.dataset.observedAt);
    const dayEnd = valid(observationTime) ? model.dailyWindow(observationTime).end : null;
    const base = back ? inspected : history?.days.findIndex(d => d.t === dayEnd);
    const previous = history?.days[base - 7];
    const values = [];
    card.classList.toggle('is-inspecting', back);
    returns.forEach(b => { b.hidden = !back; });
    for (const { row, depth, cells } of rows) {
      // Live aria labels are built by the station script, never read those over replay.
      row.removeAttribute('aria-label');
      for (const { cell, live, mean, wet } of cells) {
        const number = back ? (wet ? day.moisture : day.temperature)[depth] :
          (live.textContent.trim() ? Number(live.textContent) : null);
        mean.hidden = !back;
        if (back) mean.textContent = fixed(number, wet ? '%' : '°C');
        cell.setAttribute('aria-describedby', back ? mean.id : live.id);
        if (!wet) continue;
        const comparison = waterBar(cell, depth, number, previous?.moisture[depth]);
        if (comparison) values.push(comparison);
        cell.setAttribute('aria-label', 'View moisture history at ' + depth + ' cm' + (comparison ? '. ' + cell.title : ''));
      }
    }
    card.querySelector('.soil-guide').hidden = !values.length;
    const time = observationTime;
    const observed = valid(time) ? (Math.abs(Date.now() - time) > 180000 ? shortDay.format(time) + ' · ' : '') + clock.format(time) + ' AEST' : '';
    const recent = values.filter(v => valid(v.delta) && Math.abs(v.delta) >= .05)
      .sort((a,b) => Math.abs(b.delta) - Math.abs(a.delta))[0];
    const detail = recent ? recent.depth + ' cm ' + (recent.delta < 0 ? 'down ' : 'up ') + fixed(Math.abs(recent.delta)) + ' pts in 7 days' : '';
    $('soilHeadline').textContent = headline(values);
    $('soilContext').textContent = back ? 'Daily means to 9 am · ' + dayName.format(day.t) :
      [observed, detail].filter(Boolean).join(' · ') || 'Temperature and water content at the probe';
  }

  function drawHistory() {
    visibleDays = history.days.slice(span === 30 ? -30 : 0);
    const width = 1000 / visibleDays.length;
    const peak = Math.max(0, ...visibleDays.map(d => d.rain ?? 0));
    const maxAt = visibleDays.findIndex(d => d.rain === peak);
    const parts = ['<defs><pattern id="soilGap" patternUnits="userSpaceOnUse" width="13" height="10"><rect width="13" height="10" fill="#192e41"/><path d="M0 10L13 0" stroke="#41596e" stroke-width="1.3"/></pattern></defs>',
      '<rect y="100" width="1000" height="400" fill="url(#soilGap)"/>'];
    visibleDays.forEach((d,i) => {
      const x = width * i;
      if (d.rain === null) parts.push('<rect x="' + x + '" y="68" width="' + width + '" height="32" fill="url(#soilGap)"/>');
      if (d.rain > 0) {
        const h = Math.max(4, d.rain / peak * 65);
        parts.push('<rect x="' + (x + width*.08) + '" y="' + (100-h) + '" width="' + width*.84 + '" height="' + h + '" rx="' + Math.min(4,h/2) + '" fill="#9cd2ff"/>');
      }
      DEPTHS.forEach((depth,k) => {
        const level = fraction(depth,d.moisture[depth]);
        if (level !== null) parts.push('<rect x="' + x + '" y="' + (100+k*100) + '" width="' + width + '" height="100" fill="' + tone(level) + '" shape-rendering="crispEdges"/>');
      });
    });
    for (const y of [100,200,300,400]) parts.push('<path d="M0 ' + y + 'h1000" stroke="white" stroke-opacity=".23" vector-effect="non-scaling-stroke"/>');
    $('soilMap').innerHTML = parts.join('');
    $('soilPeak').textContent = peak ? fixed(peak,' mm') : '';
    $('soilPeak').style.left = 'clamp(30px,' + (maxAt + .5) * width / 10 + '%,100% - 30px)';
    const ticks = span === 30 ? [0,7,14,21,29] : [0,91,182,273,visibleDays.length-1];
    $('soilTicks').replaceChildren(...ticks.map(i => {
      const tick = document.createElement('span');
      tick.textContent = shortDay.format(visibleDays[i].t);
      return tick;
    }));
    slider.max = visibleDays.length - 1;
    ranges.forEach(b => b.setAttribute('aria-pressed', String(Number(b.dataset.days) === span)));
    selectDay(inspected === null ? null : Math.max(0, inspected - (history.days.length-visibleDays.length)));
  }
  function selectDay(index) {
    inspected = index === null ? null : history.days.length - visibleDays.length + index;
    const selected = index ?? visibleDays.length - 1, day = visibleDays[selected];
    slider.value = selected;
    $('soilCursor').style.left = (selected + .5) * 100 / visibleDays.length + '%';
    $('soilDate').textContent = (index === null ? 'Latest day · ' : '') + dayName.format(day.t);
    $('soilRain').textContent = fixed(day.rain, ' mm') + ' to 9 am';
    slider.setAttribute('aria-valuetext', [dayName.format(day.t), $('soilRain').textContent,
      ...DEPTHS.map(d => d + ' cm ' + fixed(day.moisture[d],'%'))].join(', '));
    paintRows();
  }
  function pause() {
    clearInterval(timer);
    timer = null;
    play.textContent = '▶ Play';
  }
  function showChart() {
    toggle.hidden = wide;
    toggle.setAttribute('aria-expanded', String(wide || expanded));
    explorer.hidden = !(wide || expanded);
    if (explorer.hidden && inspected !== null) { pause(); selectDay(null); }
  }
  toggle.addEventListener('click', () => { expanded = !expanded; showChart(); });
  new ResizeObserver(([entry]) => { wide = entry.contentRect.width >= 840; showChart(); }).observe(card);
  ranges.forEach(b => b.addEventListener('click', () => {
    pause();
    span = Number(b.dataset.days);
    if (inspected !== null && inspected < history.days.length - span) inspected = null;
    drawHistory();
  }));
  slider.addEventListener('input', () => { pause(); selectDay(Number(slider.value)); });
  // Give the entire heatmap an exact day hit target, even at the two ends.
  function scrub(e) {
    const bounds = slider.getBoundingClientRect();
    const i = Math.floor((e.clientX-bounds.left) / bounds.width * visibleDays.length);
    selectDay(Math.max(0, Math.min(i,visibleDays.length-1)));
  }
  slider.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    e.preventDefault();
    pause();
    slider.focus({ preventScroll:true });
    slider.setPointerCapture(e.pointerId);
    scrub(e);
  });
  slider.addEventListener('pointermove', e => { if (slider.hasPointerCapture(e.pointerId)) scrub(e); });
  returns.forEach(b => b.addEventListener('click', () => { pause(); selectDay(null); play.focus({preventScroll:true}); }));
  play.addEventListener('click', () => {
    if (timer) return pause();
    const last = visibleDays.length - 1;
    let i = Number(slider.value);
    if (i >= last) i = 0;
    selectDay(i);
    play.textContent = 'Ⅱ Pause';
    timer = setInterval(() => {
      selectDay(++i);
      if (i === last) pause();
    }, span === 30 ? 620 : 170);
  });
  document.addEventListener('visibilitychange', () => { if (document.hidden) pause(); else refresh(); });

  function timing(row) {
    if (!valid(row.delayMinutes)) return row.reason === 'No sustained rise' ? 'No clear rise' : row.reason || '—';
    if (!row.delayMinutes) return 'Same interval';
    const hours = Math.floor(row.delayMinutes / 60), minutes = row.delayMinutes % 60;
    return [hours && hours + ' h', minutes && minutes + ' min'].filter(Boolean).join(' ');
  }
  function showEvent(result) {
    $('soilFirst').textContent = result.firstRain === null ? 'Timing unconfirmed · ' + result.rainCount + ' of 144 rain intervals' :
      'First wet interval ended ' + shortDay.format(result.firstRain) + ' at ' + clock.format(result.firstRain) + ' AEST';
    $('soilResponses').replaceChildren(...result.rows.map(r => {
      const tr = document.createElement('tr');
      const columns = [r.depth + ' cm', fixed(r.before,'%'), fixed(r.after,'%'), change(r.delta), timing(r)];
      columns.forEach((value,i) => {
        const td = document.createElement(i ? 'td' : 'th');
        td.textContent = value;
        if (i === 4 && valid(r.delayMinutes)) td.dataset.rise = 'true';
        tr.append(td);
      });
      return tr;
    }));
  }
  function cancelEvent() {
    eventRequest?.abort();
    eventRequest = null;
    events.removeAttribute('aria-busy');
  }
  async function compareRain() {
    cancelEvent();
    if (!events.open) return;
    const rainfall = history?.events.find(d => d.date === eventList.value);
    if (!rainfall) return;
    $('soilRecent').textContent = fixed(rainfall.rain,' mm') + ' · ' + shortDay.format(rainfall.t);
    $('soilFirst').textContent = '';
    $('soilResponses').replaceChildren();
    if (eventCache.has(rainfall.date)) {
      fault('soil-rain');
      return showEvent(eventCache.get(rainfall.date));
    }
    const controller = eventRequest = new AbortController();
    events.setAttribute('aria-busy','true');
    try {
      const result = await model.loadEvent(rainfall, { signal:controller.signal });
      if (controller.signal.aborted) return;
      fault('soil-rain', result.failed.length ? 'Some 10-minute soil or rain records could not be loaded.' : '');
      if (result.complete) eventCache.set(rainfall.date, result);
      showEvent(result);
    } catch {
      if (!controller.signal.aborted) fault('soil-rain','The soil response comparison could not be loaded.');
    } finally {
      if (eventRequest === controller) cancelEvent();
    }
  }
  eventList.addEventListener('change', compareRain);
  events.addEventListener('toggle', () => {
    if (events.open && inspected !== null && history.days[inspected].rain > 0) eventList.value = history.days[inspected].date;
    compareRain();
  });

  function setArchive(data) {
    const date = inspected === null ? null : history.days[inspected].t;
    pause();
    history = data;
    inspected = date ? history.days.findIndex(d => d.t === date) : null;
    if (inspected < 0 || (inspected !== null && span === 30 && inspected < data.days.length - span)) inspected = null;
    const usable = DEPTHS.some(d => valid(data.profiles[d].p5));
    archive.hidden = !usable;
    if (usable) { showChart(); drawHistory(); }
    else { inspected = null; paintRows(); }
    $('soilCoverage').textContent = 'Daily moisture records over 12 months · ' + DEPTHS.map(d =>
      d + ' cm ' + data.profiles[d].count + '/' + data.days.length).join(' · ');
    const list = data.events;
    events.hidden = !list.length;
    if (!list.length) { cancelEvent(); events.open = false; return; }
    const prior = events.open ? eventList.value : '';
    eventList.replaceChildren(...list.map(d => new Option(dayName.format(d.t) + ' · ' + fixed(d.rain,' mm'),d.date)));
    if (list.some(d => d.date === prior)) eventList.value = prior;
    $('soilRecent').textContent = fixed(list[0].rain,' mm') + ' · ' + shortDay.format(list[0].t);
    if (events.open) compareRain();
  }
  async function refresh() {
    if (!near || loading || document.hidden || Date.now() < nextRead) return;
    loading = true;
    const now = Date.now();
    nextRead = now + 10 * 60000;
    try {
      const data = await model.loadDaily({ now, temperatures:true });
      fault('soil', data.failed.length ? 'Some archived soil profile readings could not be loaded.' : '');
      // Keep an intact archive through a failed refresh. Never relabel its days.
      if (history && data.failed.length && data.failed.length >= history.failed.length) return;
      if (!data.failed.length && valid(data.days.at(-1).rain) && DEPTHS.every(d => valid(data.profiles[d].latest))) {
        nextRead = data.end + 86400000 + 10 * 60000;
      }
      setArchive(data);
    } catch {
      fault('soil','The soil history could not be loaded.');
    } finally { loading = false; }
  }
  window.addEventListener('weather-reading-update', e => {
    if (e.reading) observation = e.reading.observedAt;
    paintRows();
    refresh();
  });
  paintRows();
  function proximity(value) {
    near = value;
    if (!near) pause();
    else refresh();
  }
  const observer = new IntersectionObserver(entries => {
    // Several crossings may arrive together while the layout reparents the card.
    proximity(entries.at(-1).isIntersecting);
  }, {rootMargin:'500px 0px'});
  observer.observe(card);
  card.addEventListener('focusin', () => proximity(true));
})();
