(function (root, factory) {
  'use strict';
  const navigation = typeof module === 'object' && module.exports ? require('./solar-chart') : root.SolarChart;
  const api = factory(navigation);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root.document) {
    const controller = api.createController({ document: root.document, fetch: root.fetch.bind(root), location: root.location });
    if (controller) controller.start();
  }
})(typeof globalThis === 'object' ? globalThis : this, function (SolarChart) {
  'use strict';
  const POLL_MS = 60000, HISTORY_MS = 300000, PAINT_MS = 15000, REQUEST_TIMEOUT_MS = 10000;
  const DAY_MS = 86400000, OFFSET_MS = 36000000, EMPTY = '–';
  const SOLAR_IDLE_W = 25, GRID_IMPORT_W = 50, GRID_EXPORT_W = 75, HEAVY_IMPORT_W = 2000;
  const statuses = new Set(['disabled', 'waiting', 'fresh', 'stale', 'unavailable']);
  const qualities = { complete: 'From midnight', partial: 'Partial day', unavailable: 'Unavailable', reset: 'Counter reset' };
  const observationTime = new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Brisbane', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  const clockTime = new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Brisbane', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const shortDate = new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Brisbane', day: 'numeric', month: 'short' });
  const numeric = value => typeof value === 'number' && Number.isFinite(value) ? value : null;
  const timestamp = value => typeof value === 'string' ? Date.parse(value) : NaN;
  const number = (value, digits = 2) => value.toLocaleString('en-AU', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
  const escape = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
  const clean = value => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 220) : '';
  const dayKey = now => new Date(now + OFFSET_MS).toISOString().slice(0, 10);
  const dateTime = date => /^\d{4}-\d{2}-\d{2}$/.test(date || '') ? Date.parse(date + 'T02:00:00Z') : NaN;
  const dateLabel = date => Number.isFinite(dateTime(date)) ? shortDate.format(dateTime(date)) : EMPTY;
  const energyText = value => numeric(value) === null || value < 0 ? EMPTY : number(value / 1000) + ' kWh';
  const recordedPercent = (value, quality) => numeric(value) === null ? '' : (quality === 'partial' && value >= 99.5 ? '>99' : number(clamp(value, 0, 100), 0)) + '%';
  const money = value => numeric(value) === null ? EMPTY : (value < -0.0049 ? '−$' : '$') + number(Math.abs(value) < .005 ? 0 : Math.abs(value));
  const hourly = value => numeric(value) === null ? EMPTY : value > 0 && value < .005 ? '<$0.01/hr' : money(value) + '/hr';
  function costSplit(day) {
    if ([day?.importCost, day?.exportCredit, day?.supplyCost].some(value => numeric(value) === null)) return EMPTY;
    return 'Net grid ' + money(day.importCost - day.exportCredit) + '\nSupply ' + money(day.supplyCost);
  }
  // Price calculations rely on signed grid power only. The all-channel
  // percentage above the daily totals can be lower if another sensor stopped.
  function gridTimeline(day) {
    const elapsed = numeric(day?.expectedSeconds), recorded = numeric(day?.coverageSeconds?.grid);
    const spans = day?.gridIntervals;
    if (!(elapsed > 0 && elapsed <= 86400) || recorded === null || !Array.isArray(spans) || !spans.length) return '';
    let last = 0, total = 0, marks = '';
    for (const span of spans) {
      if (!Array.isArray(span) || span.length !== 2 || !span.every(Number.isFinite)) return '';
      const [from, to] = span;
      if (from < last || to <= from || to > elapsed) return '';
      total += to - from;
      last = to;
      marks += '<rect x="' + from + '" width="' + (to - from) + '" height="1"/>';
    }
    if (Math.abs(total - recorded) > .001) return '';
    const percent = recordedPercent(100 * recorded / elapsed, recorded < elapsed ? 'partial' : 'complete');
    const end = elapsed === 86400 ? '24:00' : clockTime.format(Date.parse(day.date + 'T00:00:00+10:00') + elapsed * 1000);
    return '<div class="solar-grid-caption"><strong>Grid readings</strong><span>00:00–' + end + ' AEST</span></div>' +
      '<svg viewBox="0 0 ' + elapsed + ' 1" preserveAspectRatio="none" aria-hidden="true">' + marks + '</svg>' +
      '<div class="solar-grid-caption"><span><i class="solar-dot solar-dot-generation"></i>' + escape(percent) +
      ' recorded</span><span><i class="solar-dot solar-dot-grid"></i>Unrecorded</span></div>';
  }
  // The visible labels and exact readings remain in the original grid.
  // Install this decorative layer only once so age paints don't reset motion.
  const flowDiagram = `<div class="solar-diagram" aria-hidden="true">
    <svg class="solar-source" viewBox="0 0 24 24"><path d="M6 8a4 4 0 0 1 8 0M10 1v1M3 4l1 1m13-1-1 1M5 10h14l2 8H3zM9.5 10l-1 8m6-8 1 8M4 14h16M12 18v3m-4 0h8"/></svg>
    <span class="solar-link solar-supply"></span>
    <svg class="solar-house" viewBox="0 0 24 24"><path d="M2 11 12 3l10 8m-17-1v11h14V10M13 9l-4 5h5l-3 4"/></svg>
    <span class="solar-link solar-exchange"></span>
    <svg class="solar-grid" viewBox="0 0 24 24"><path d="M6 22 11 2h2l5 20M4 7h16M2 12h20M4 7v2m16-2v2M2 12v2m20-2v2M8 13l9 7H7l9-7"/></svg>
  </div>`;
  function power(value) {
    const reading = numeric(value);
    if (reading === null) return EMPTY;
    if (reading !== 0 && Math.abs(reading) < 100) return number(reading, reading % 1 ? 1 : 0) + ' W';
    return number(reading / 1000) + ' kW';
  }
  function ageText(milliseconds) {
    const seconds = Math.max(0, Math.floor(milliseconds / 1000));
    if (seconds < 5) return 'just now';
    if (seconds < 60) return seconds + 's ago';
    if (seconds < 3600) return Math.floor(seconds / 60) + 'm ago';
    if (seconds < 86400) return Math.floor(seconds / 3600) + 'h ago';
    return Math.floor(seconds / 86400) + 'd ago';
  }

  // A fresh grid meter is the authority for spare power. DC panel output is
  // deliberately excluded, and active batteries prevent attribution to solar.
  function liveView(current, rates, fresh) {
    const result = { tone: 'neutral', title: 'No data', label: 'Spare solar', value: null,
      money: EMPTY, coverage: null, homeSource: 'Unavailable', flow: null,
      readingTones: { solar: 'neutral', house: 'neutral', grid: 'neutral' } };
    if (!fresh) return { ...result, title: current ? 'Last reading' : 'Solar power', label: 'Spare solar' };
    const ac = numeric(current?.inverterPowerW), grid = numeric(current?.gridPowerW), load = numeric(current?.loadPowerW);
    const battery = numeric(current?.batteryPowerW);
    const batterySoc = numeric(current?.batterySocPercent);
    const batteryFlowUnknown = battery === null && ((batterySoc !== null && batterySoc >= 0 && batterySoc <= 100) ||
      (current?.batteryPowerW !== null && current?.batteryPowerW !== undefined));
    const bought = grid === null ? null : Math.max(0, grid), sold = grid === null ? null : Math.max(0, -grid);
    const importTone = bought >= HEAVY_IMPORT_W ? 'high' : 'caution';
    // A known grid exchange remains meaningful even when a different reading
    // is missing. Solar/house attribution below needs the complete flow model.
    if (grid !== null && current?.meterLocation === 'grid') {
      result.readingTones.grid = bought > GRID_IMPORT_W ? importTone : sold > GRID_EXPORT_W ? 'good' : 'cool';
    }
    const buyRate = numeric(rates?.importPerKwh), sellRate = numeric(rates?.exportPerKwh);
    const charge = buyRate === null || bought === null ? null : bought / 1000 * buyRate;
    const credit = sellRate === null || sold === null ? null : sold / 1000 * sellRate;
    const flowMoney = bought > 0 ? (charge === null ? EMPTY : 'Grid cost ' + hourly(charge)) : sold > 0
      ? (credit === null ? EMPTY : 'Export credit ' + hourly(credit)) : grid === 0 ? 'No grid exchange' : EMPTY;
    if (ac === null || grid === null || load === null || load < 0 || current?.meterLocation !== 'grid' || batteryFlowUnknown) {
      return { ...result, title: 'Solar power', money: flowMoney };
    }
    const generation = Math.max(0, ac);
    if (battery !== null && battery !== 0) {
      return { ...result, title: 'Battery active', label: grid >= 0 ? 'Grid draw' : 'Grid export', value: Math.abs(grid),
        money: flowMoney, homeSource: 'Solar / grid / battery' };
    }
    // Keep the same quiet zones as the headline. Suppress arrows where the
    // measured grid exchange cannot be explained by this three-node diagram.
    if (sold <= generation + GRID_EXPORT_W && bought <= load + GRID_IMPORT_W) {
      result.flow = {
        solar: generation > SOLAR_IDLE_W ? 'producing' : 'idle',
        grid: bought > GRID_IMPORT_W ? 'import' : sold > GRID_EXPORT_W ? 'export' : 'balanced'
      };
    }
    const selfUse = Math.min(Math.max(load - bought, 0), load, generation);
    const coverage = load > 10 ? clamp(selfUse / load * 100, 0, 100) : null;
    // Use the same import deadband for near-balanced readings. A positive
    // generation value alone must not imply that it covers the household.
    const coversHouse = generation > SOLAR_IDLE_W && generation + GRID_IMPORT_W >= load && bought <= GRID_IMPORT_W;
    result.readingTones.solar = generation <= SOLAR_IDLE_W ? 'neutral' : coversHouse ? 'good' : 'caution';
    result.readingTones.house = bought > GRID_IMPORT_W ? importTone : coversHouse ? 'cool' : 'neutral';
    result.coverage = coverage;
    result.money = flowMoney;
    result.homeSource = generation <= SOLAR_IDLE_W ? 'Solar inactive' : coverage === null ? 'Low house load' : number(coverage, 0) + '% house solar coverage';
    if (generation <= SOLAR_IDLE_W) return { ...result, tone: bought > GRID_IMPORT_W ? 'import' : 'neutral', title: 'Solar inactive', label: 'Grid draw', value: bought, coverage: null };
    if (bought > GRID_IMPORT_W) return { ...result, tone: 'import', title: 'Grid import', label: 'Grid draw', value: bought };
    if (sold > GRID_EXPORT_W) return { ...result, tone: 'surplus', title: 'Solar surplus', label: 'Spare solar', value: sold };
    return { ...result, title: 'Balanced', label: bought > 0 ? 'Grid draw' : 'Spare solar', value: bought > 0 ? bought : sold };
  }

  function createController(options) {
    const doc = options.document, card = doc.getElementById('homeSolar');
    if (!card) return null;
    const request = options.fetch, location = options.location;
    const view = options.window || doc.defaultView;
    const now = options.now || Date.now;
    const schedule = options.setTimeout || globalThis.setTimeout.bind(globalThis);
    const cancel = options.clearTimeout || globalThis.clearTimeout.bind(globalThis);
    const timeoutSignal = options.timeoutSignal || (milliseconds => AbortSignal.timeout(milliseconds));
    const node = id => doc.getElementById(id);
    const text = (id, value) => { const element = node(id); if (element && element.textContent !== value) element.textContent = value; };
    const hide = (id, hidden) => { if (node(id)) node(id).hidden = hidden; };
    const attr = (id, name, value) => node(id)?.setAttribute?.(name, String(value));
    let started = false, inFlight = false, failed = false, enabled = null;
    let current = null, today = null, energy = null, rates = null, history = null, historyDate = null;
    let serverStatus = 'waiting', staleAfterMs = 180000, historyAt = -Infinity;
    let pollTimer = null, paintTimer = null, range = 'today', metric = 'cost', selected = null, selectionPinned = false;
    let chartItems = [], chartPositions = [], visibleIndices = [], chartEmpty = true, renderedDay = null;
    let chartWindow = null, chartBounds = null, chartDomainKey = null, minChartSpan = 3600000;
    let gesture = null;
    const pointers = new Map();
    let panel = 'chart', targetPending = false;
    node('solarFlows')?.insertAdjacentHTML?.('afterbegin', flowDiagram);
    node('solarPanelDetails')?.insertAdjacentHTML?.('afterbegin', '<div id="solarGridTimeline" class="solar-grid-timeline" hidden></div>');
    let renderedGridDay, lastFault;
    function report(message) {
      if (lastFault === message) return;
      lastFault = message;
      view?.dispatchEvent?.(new CustomEvent('mw-fault', { detail: { id: 'solar', message } }));
    }
    const panels = [['chart', 'solarTabChart', 'solarPanelChart'], ['log', 'solarTabLog', 'solarPanelLog'], ['details', 'solarTabDetails', 'solarPanelDetails']];
    const bindings = [];

    function on(id, name, handler, options) {
      const element = node(id);
      if (element?.addEventListener) { element.addEventListener(name, handler, options); bindings.push([element, name, handler, options]); }
    }
    function clearTimers() { cancel(pollTimer); cancel(paintTimer); pollTimer = null; paintTimer = null; }
    function revealTarget() {
      if (!started || !targetPending || doc.hidden || card.hidden || enabled !== true) return;
      targetPending = false;
      if (location?.hash === '#homeSolar') {
        // The card begins hidden, so native fragment navigation may run before
        // it has a layout box. Complete that navigation once data reveals it.
        // An instant scroll respects reduced motion and never moves focus.
        card.scrollIntoView?.({ block: 'start', behavior: 'instant' });
      }
    }
    function hashChanged() {
      targetPending = location?.hash === '#homeSolar';
      revealTarget();
    }
    function showToday(time) {
      const sameDay = today && today.date === dayKey(time);
      const quality = sameDay && Object.hasOwn(qualities, today.quality) ? today.quality : 'unavailable';
      const total = sameDay ? numeric(today.energyAcWh) : null;
      const usable = ['complete', 'partial'].includes(quality) && total !== null && total >= 0;
      text('solarTodayEnergy', usable ? energyText(total) : EMPTY);
      text('solarTodayQuality', { complete: 'From 00:00', partial: 'Partial', unavailable: EMPTY, reset: 'Reset' }[quality]);
      attr('solarTodayQuality', 'title', qualities[quality]);
      const through = sameDay ? timestamp(today.through) : NaN;
      hide('solarEnergyThrough', !usable || !Number.isFinite(through));
      text('solarEnergyThrough', usable && Number.isFinite(through) ? 'Counter through ' + observationTime.format(through) + ' AEST' : '');
      text('solarTodayNote', (sameDay ? clean(today.label) : '') || (sameDay ? 'Daily AC energy is unavailable.' : "Waiting for today's readings."));
      const day = energy?.today?.date === dayKey(time) ? energy.today : null;
      const coverage = numeric(day?.coveragePercent);
      const dayQuality = ['complete', 'partial'].includes(day?.quality) ? day.quality : 'unavailable';
      const complete = dayQuality === 'complete';
      // Both counters can start at different times. Drop the duplicate only
      // when the energy counter and integrated intervals both cover midnight.
      hide('solarTodayQuality', complete && quality === 'complete');
      text('solarDayCoverage', dayQuality === 'unavailable' ? EMPTY : (complete ? 'From midnight' : 'Partial') +
        (coverage === null ? '' : ' · ' + recordedPercent(coverage, dayQuality) + ' recorded'));
      if (node('solarDayCoverage')) node('solarDayCoverage').dataset.quality = dayQuality;
      text('solarTodayImport', energyText(day?.gridImportWh));
      text('solarTodayExport', energyText(day?.gridExportWh));
      text('solarTodayImportCost', numeric(day?.importCost) === null ? EMPTY : money(day.importCost));
      text('solarTodayCredit', numeric(day?.exportCredit) === null ? EMPTY : money(day.exportCredit));
      text('solarTodayNet', money(day?.netCost));
      text('solarTodaySupply', costSplit(day));
      attr('solarTodaySupply', 'title', 'Net grid is the import cost less export credits. Supply covers the whole day. Figures are rounded separately.');
      if (day !== renderedGridDay && node('solarGridTimeline')) {
        const timeline = gridTimeline(day);
        node('solarGridTimeline').innerHTML = timeline;
        hide('solarGridTimeline', !timeline);
        renderedGridDay = day;
      }
      const first = timestamp(day?.since), last = timestamp(day?.through);
      let note = 'Totals will build as readings arrive.';
      if (dayQuality !== 'unavailable') {
        note = complete ? 'Estimated from recorded power readings.' : 'For this partial estimate, missing usage and export are not included.';
        if (Number.isFinite(first) && Number.isFinite(last)) note += ' First interval ' + clockTime.format(first) + ', last ' + clockTime.format(last) + ' AEST.';
        if (!complete) note += ' Full daily supply is included.';
        const home = numeric(day.loadWh), self = numeric(day.solarToHomeWh), homeSeconds = numeric(day.coverageSeconds?.load), selfSeconds = numeric(day.coverageSeconds?.solarToHome);
        if (home !== null && home > 0 && self !== null && homeSeconds > 0 && selfSeconds > 0 && Math.abs(homeSeconds - selfSeconds) < 1) {
          note += ' Solar covered ' + number(clamp(self / home * 100, 0, 100), 0) + '% of recorded house use.';
        }
      }
      text('solarDayDetail', note);
      let compact = dayQuality === 'unavailable' ? EMPTY : Number.isFinite(last)
        ? 'Through ' + clockTime.format(last) + ' AEST' : 'Recorded intervals only';
      const home = numeric(day?.loadWh), self = numeric(day?.solarToHomeWh), homeSeconds = numeric(day?.coverageSeconds?.load), selfSeconds = numeric(day?.coverageSeconds?.solarToHome);
      if (home !== null && home > 0 && self !== null && homeSeconds > 0 && selfSeconds > 0 && Math.abs(homeSeconds - selfSeconds) < 1) {
        compact += ' · solar ' + number(clamp(self / home * 100, 0, 100), 0) + '%';
      }
      text('solarDayNote', compact); attr('solarDayNote', 'title', note);
    }
    function showReadings(fresh) {
      text('solarPvPower', power(current?.pvPowerW));
      text('solarAcPower', power(current?.inverterPowerW));
      const grid = numeric(current?.gridPowerW), load = numeric(current?.loadPowerW);
      const battery = numeric(current?.batteryPowerW), rawSoc = numeric(current?.batterySocPercent);
      const soc = rawSoc !== null && rawSoc >= 0 && rawSoc <= 100 ? rawSoc : null;
      hide('solarBatteryMetric', battery === null && soc === null);
      text('solarGridLabel', grid > 0 ? 'Grid import' : grid < 0 ? 'Grid export' : 'Grid');
      text('solarGridPower', power(grid === null ? null : Math.abs(grid)));
      text('solarLoadPower', load !== null && load >= 0 ? power(load) : EMPTY);
      text('solarBatteryLabel', battery > 0 ? 'Battery discharge' : battery < 0 ? 'Battery charging' : battery === 0 ? 'Battery idle' : 'Battery charge');
      text('solarBatteryPower', battery === null ? (soc === null ? EMPTY : number(soc, 1) + '%') : power(Math.abs(battery)));
      text('solarBatterySoc', battery !== null && soc !== null ? number(soc, 1) + '% state of charge' : '');
      const view = liveView(current, rates, fresh);
      attr('solarFlows', 'data-solar', view.flow?.solar ?? 'unknown');
      attr('solarFlows', 'data-grid', view.flow?.grid ?? 'unknown');
      for (const [id, reading] of [['solarAcPower', 'solar'], ['solarLoadPower', 'house'], ['solarGridPower', 'grid']]) {
        attr(id, 'data-reading-tone', view.readingTones[reading]);
      }
      card.dataset.tone = view.tone;
      if (node('solarHero')) node('solarHero').dataset.tone = view.tone;
      text('solarHeadline', view.title);
      text('solarHeadroomLabel', view.label); text('solarHeadroom', power(view.value));
      text('solarLiveMoney', !fresh && current ? observationTime.format(timestamp(current.observedAt)) + ' AEST' : view.money);
      text('solarHomeSource', fresh ? view.homeSource : current ? 'Last recorded use' : EMPTY);
      hide('solarCoverageBlock', view.coverage === null);
      text('solarCoverageText', view.coverage === null ? EMPTY : number(view.coverage, 0) + '%');
      if (node('solarCoverageFill')?.style) node('solarCoverageFill').style.width = (view.coverage ?? 0) + '%';
      attr('solarCoverageTrack', 'aria-valuenow', view.coverage ?? 0);
      let gridMoney = fresh ? 'Rate unavailable' : 'Last recorded exchange';
      if (fresh && grid !== null) {
        const rate = numeric(grid > 0 ? rates?.importPerKwh : rates?.exportPerKwh);
        if (grid === 0) gridMoney = '$0.00/hr';
        else if (rate !== null) gridMoney = (grid > 0 ? 'Cost ' : 'Credit ') + hourly(Math.abs(grid) / 1000 * rate);
      }
      text('solarGridMoney', current ? gridMoney : EMPTY);
    }
    function paint() {
      card.hidden = enabled === false;
      if (card.hidden) { report(''); return; }
      const time = now(), observed = timestamp(current?.observedAt);
      const times = current ? [observed, timestamp(current.collectedAt), timestamp(current.receivedAt)] : [];
      const age = times.length ? time - Math.min(...times) : NaN;
      let state = enabled === null ? 'connecting' : 'waiting', message = '';
      if (current) {
        if (times.some(value => value > time + 90000)) {
          state = 'check'; message = 'The solar source clock is ahead of the current time.';
        } else if (failed || serverStatus === 'stale' || serverStatus === 'waiting' || serverStatus === 'disabled' || age > staleAfterMs) {
          state = 'stale';
          message = failed ? 'Home Solar could not refresh.' : 'Home Solar has no fresh readings.';
        } else if (serverStatus === 'unavailable') {
          state = 'unavailable'; message = 'Home Solar readings are unavailable.';
        } else if (numeric(current.inverterPowerW) === null || numeric(current.gridPowerW) === null || numeric(current.loadPowerW) === null || current.loadPowerW < 0) {
          state = 'partial'; message = 'Some Home Solar measurements are missing.';
        } else state = 'fresh';
      } else if (failed || serverStatus === 'unavailable') {
        state = 'unavailable'; message = 'Home Solar could not refresh.';
      }
      card.dataset.state = state;
      if (current && ['stale', 'unavailable', 'check'].includes(state)) {
        message += ' Last reading ' + observationTime.format(observed) + ' AEST.';
      }
      report(message);
      const badge = { fresh: 'LIVE', partial: 'PARTIAL', stale: 'STALE', check: 'CHECK CLOCK', unavailable: 'OFFLINE' }[state];
      text('solarStatus', badge || '');
      hide('solarStatus', !badge);
      node('solarStatus').className = 'solar-badge solar-badge-' + state;
      const ageSuffix = state === 'check' ? '' : ' · ' + ageText(time - observed);
      const fullObserved = current ? 'Observed ' + observationTime.format(observed) + ' AEST' + ageSuffix : EMPTY;
      // The retained observation is dated in the hero when stale. Show its
      // age in the header, keeping the exact time available in Details.
      const showAge = (state === 'stale' || state === 'unavailable') && time - observed >= 5000;
      text('solarObserved', current ? (showAge ? ageText(time - observed) : clockTime.format(observed) + ' AEST') : EMPTY);
      attr('solarObserved', 'title', fullObserved); text('solarObservedDetail', fullObserved);
      text('solarMessage', ''); hide('solarMessage', true);
      showReadings(state === 'fresh' || state === 'partial'); showToday(time);
      // Once at midnight, expire the old chart instead of displaying yesterday
      // under Today's label. Routine age paints never redraw the history graph.
      if (renderedDay && renderedDay !== dayKey(time)) renderData();
      revealTarget();
    }
    function showRates() {
      const imported = numeric(rates?.importPerKwh), exported = numeric(rates?.exportPerKwh), supply = numeric(rates?.supplyPerDay);
      text('solarRateImport', imported === null ? EMPTY : number(imported * 100, 4) + 'c/kWh');
      text('solarRateExport', exported === null ? EMPTY : number(exported * 100, 3) + 'c/kWh');
      text('solarRateSupply', supply === null ? EMPTY : money(supply) + '/day');
      const effective = dateTime(rates?.effectiveFrom);
      text('solarRatesNote', Number.isFinite(effective)
        ? 'AUD · bill-verified rates from ' + shortDate.format(effective) + ' ' + rates.effectiveFrom.slice(0, 4) + '. Import and supply include GST; export credit as billed.'
        : 'Tariff unavailable; financial estimates paused.');
    }
    function dailyItems() {
      const date = dayKey(now());
      return (Array.isArray(energy?.days) ? energy.days : []).filter(day => day && Number.isFinite(dateTime(day.date)) && day.date <= date)
        .slice(-30).map(day => day.date === energy?.today?.date && day.date === date ? energy.today : day);
    }
    function inspect(index, pin = false) {
      if (!chartItems.length || chartEmpty || !visibleIndices.length) return;
      const candidate = clamp(Math.round(Number.isFinite(index) ? index : 0), 0, chartItems.length - 1);
      selected = visibleIndices.reduce((best, value) => Math.abs(value - candidate) < Math.abs(best - candidate) ? value : best, visibleIndices[0]);
      if (pin) selectionPinned = true;
      if (node('solarChartScrubber')) node('solarChartScrubber').value = String(visibleIndices.indexOf(selected));
      const item = chartItems[selected];
      let description;
      if (range === 'today') {
        const at = timestamp(item?.observedAt), title = Number.isFinite(at) ? clockTime.format(at) + ' AEST' : 'Reading';
        description = '<strong>' + escape(title) + '</strong>' +
          (item && [item.inverterPowerW, item.loadPowerW, item.gridImportPowerW].some(value => numeric(value) !== null)
            ? '<span>Solar ' + escape(power(item.inverterPowerW)) + '</span><span>House ' + escape(power(item.loadPowerW)) + '</span><span>Bought ' + escape(power(item.gridImportPowerW)) + '</span><span>Export ' + escape(power(item.gridExportPowerW)) + '</span>'
            : '<span>No recorded reading</span>');
      } else {
        description = '<strong>' + escape(dateLabel(item.date)) + '</strong>' +
          (item.quality === 'unavailable' ? '<span>No recorded readings</span>'
            : '<span>Bought ' + escape(energyText(item.gridImportWh)) + '</span><span>Sold ' + escape(energyText(item.gridExportWh)) + '</span><span>Net ' + escape(money(item.netCost)) + '</span><span>' + escape(item.quality === 'complete' ? 'Complete' : 'Partial') +
              (numeric(item.coveragePercent) === null ? '' : ' · ' + escape(recordedPercent(item.coveragePercent, item.quality)) + ' recorded') + '</span>');
      }
      if (node('solarChartInspect')) node('solarChartInspect').innerHTML = description;
      const selectedLine = doc.getElementById('solarChartCursor');
      if (selectedLine?.setAttribute) {
        selectedLine.setAttribute('x1', chartPositions[selected]); selectedLine.setAttribute('x2', chartPositions[selected]);
        selectedLine.setAttribute('visibility', 'visible');
      }
      attr('solarChartScrubber', 'aria-valuetext', range === 'today' ? (Number.isFinite(timestamp(item?.observedAt)) ? clockTime.format(timestamp(item.observedAt)) + ' AEST' : 'No reading') : dateLabel(item.date));
    }
    function renderChart() {
      const date = dayKey(now()), dayStart = Date.parse(date + 'T00:00:00Z') - OFFSET_MS;
      const chart = node('solarChart');
      if (!chart) return;
      for (const [id, value] of [['solarRangeToday', 'today'], ['solarRange7', '7'], ['solarRange30', '30']]) attr(id, 'aria-pressed', range === value);
      hide('solarChartMetricLabel', range === 'today');
      hide('solarChartQuarter', range !== 'today');
      hide('solarChartThreeQuarter', range !== 'today');
      // The toolbar already shows the interval for today's power readings.
      if (node('solarHistoryNote')) node('solarHistoryNote').className = range === 'today' ? 'solar-note solar-visually-hidden' : 'solar-note';
      const domainKey = date + ':' + range;
      chartBounds = { start: range === 'today' ? dayStart : dayStart - (Number(range) - 1) * DAY_MS, end: dayStart + DAY_MS };
      minChartSpan = range === 'today' ? 3600000 : Math.min(Number(range), 3) * DAY_MS;
      if (chartDomainKey !== domainKey) { chartWindow = { ...chartBounds }; chartDomainKey = domainKey; selected = null; selectionPinned = false; cancelGesture(); }
      chartWindow = SolarChart.navigationWindow(chartWindow?.start, chartWindow?.end, chartBounds, minChartSpan);
      const span = chartWindow.end - chartWindow.start;
      const itemTime = item => range === 'today' ? timestamp(item.observedAt) : dateTime(item.date);
      chartItems = range === 'today' ? (historyDate === date && Array.isArray(history?.points) ? history.points.slice(0, 288).filter(p => Number.isFinite(timestamp(p?.observedAt)) && timestamp(p.observedAt) >= dayStart && timestamp(p.observedAt) < dayStart + DAY_MS) : []) : dailyItems().filter(item => itemTime(item) >= chartBounds.start && itemTime(item) < chartBounds.end);
      chartPositions = chartItems.map(item => (itemTime(item) - chartWindow.start) / span * 720);
      visibleIndices = chartPositions.flatMap((x, index) => x >= -1e-6 && x <= 720 + 1e-6 ? [index] : []);
      let max = 1, min = 0, content = '', available = [];
      if (range === 'today') {
        available = chartItems.flatMap(p => [numeric(p.inverterPowerW), numeric(p.loadPowerW), numeric(p.gridImportPowerW)]).filter(v => v !== null && v >= 0);
        max = Math.max(1000, Math.ceil(Math.max(0, ...available) / 1000) * 1000);
      } else if (metric === 'energy') {
        available = chartItems.flatMap(p => [numeric(p.gridImportWh), numeric(p.gridExportWh)]).filter(v => v !== null && v >= 0);
        max = Math.max(1000, Math.ceil(Math.max(0, ...available) / 10000) * 10000);
      } else {
        available = chartItems.map(p => numeric(p.netCost)).filter(v => v !== null);
        max = Math.max(1, Math.ceil(Math.max(0, ...available)));
        min = Math.min(0, Math.floor(Math.min(0, ...available)));
      }
      const y = value => 182 - (value - min) / (max - min) * 174;
      for (const value of [min, (max + min) / 2, max]) content += '<line x1="0" x2="720" y1="' + y(value) + '" y2="' + y(value) + '" class="solar-chart-grid"/>';
      if (range === 'today') {
        content += '<defs><linearGradient id="solarOutputFade" x1="0" y1="0" x2="0" y2="1"><stop stop-color="var(--green)" stop-opacity=".18"/><stop offset="1" stop-color="var(--green)" stop-opacity=".015"/></linearGradient></defs>';
        for (const x of [180, 360, 540]) content += '<line x1="' + x + '" x2="' + x + '" y1="8" y2="182" class="solar-chart-time-guide"/>';
        for (const [key, name] of [['inverterPowerW', 'generation'], ['loadPowerW', 'home'], ['gridImportPowerW', 'import']]) {
          let path = '', runLength = 0, runStart = null, last = null, area = '';
          const markers = new Map();
          const endRun = () => {
            // A one-point SVG subpath has no visible line. Keep its measured
            // value visible even when missing intervals isolate it on both sides.
            if (runLength === 1) markers.set(runStart.index, runStart);
            // Close each continuous solar run at zero. Never paint over a gap.
            if (name === 'generation' && runLength > 1) {
              area += path.slice(runStart.offset) + 'L' + last.x.toFixed(2) + ' 182L' + runStart.x.toFixed(2) + ' 182Z';
            }
            runLength = 0; runStart = null;
          };
          chartItems.forEach((item, index) => {
            const value = numeric(item[key]);
            if (value === null || value < 0) { endRun(); return; }
            // Older cached responses have only a combined gap flag. A newer
            // response must not hide healthy series when another meter is missing.
            const hasGap = typeof item.seriesGaps?.[key] === 'boolean' ? item.seriesGaps[key] : item.hasGap;
            if (item.breakBefore || hasGap) endRun();
            const x = chartPositions[index], py = y(value);
            last = { index, x, y: py };
            if (!runLength) runStart = { ...last, offset: path.length };
            path += (runLength ? 'L' : 'M') + x.toFixed(2) + ' ' + py.toFixed(2);
            runLength++;
            if (hasGap) endRun();
          });
          endRun();
          if (last) markers.set(last.index, last);
          if (area) content += '<path class="solar-chart-output" d="' + area + '" fill="url(#solarOutputFade)" aria-hidden="true"/>';
          content += '<path d="' + path + '" class="solar-chart-series solar-chart-series-' + name + '"/>';
          for (const point of markers.values()) content += '<circle cx="' + point.x + '" cy="' + point.y + '" r="2.5" class="solar-chart-series solar-chart-series-' + name + '"/>';
        }
        text('solarChartSubtitle', '5-min mean');
        node('solarChartLegend').innerHTML = '<span><i class="solar-dot-generation"></i>Solar</span><span><i class="solar-dot-home"></i>House</span><span><i class="solar-dot-grid"></i>Grid bought</span>';
        const clockLabel = value => Math.abs(value - chartBounds.end) < 1 ? '24:00' : clockTime.format(value);
        text('solarChartStart', clockLabel(chartWindow.start));
        text('solarChartQuarter', clockLabel(chartWindow.start + span / 4));
        text('solarChartMiddle', clockLabel(chartWindow.start + span / 2));
        text('solarChartThreeQuarter', clockLabel(chartWindow.start + span * 3 / 4));
        text('solarChartEnd', clockLabel(chartWindow.end));
        text('solarHistoryNote', 'AEST · 5-minute averages · gaps unfilled');
      } else {
        const step = 720 / (span / DAY_MS), half = Math.min(42, step * .33);
        chartItems.forEach((item, index) => {
          const alpha = item.quality === 'complete' ? 1 : .55;
          const bar = (value, x, width, cls) => {
            if (numeric(value) === null) return;
            const top = Math.min(y(value), y(0)), height = Math.max(1, Math.abs(y(value) - y(0)));
            content += '<rect x="' + x.toFixed(2) + '" y="' + top.toFixed(2) + '" width="' + width.toFixed(2) + '" height="' + height.toFixed(2) + '" rx="2" opacity="' + alpha + '" class="solar-chart-bar ' + cls + '"/>';
          };
          if (metric === 'cost') bar(item.netCost, chartPositions[index] - half, half * 2, item.netCost < 0 ? 'solar-chart-bar-credit' : '');
          else {
            bar(item.gridImportWh, chartPositions[index] - half, half - 1, '');
            bar(item.gridExportWh, chartPositions[index] + 1, half - 1, 'solar-chart-bar-export');
          }
        });
        text('solarChartSubtitle', metric === 'cost' ? 'incl. supply' : 'kWh/day');
        node('solarChartLegend').innerHTML = metric === 'cost' ? '<span><i class="solar-dot-grid"></i>Net cost</span><span><i class="solar-dot-generation"></i>Net credit</span>' : '<span><i class="solar-dot-grid"></i>Bought</span><span><i class="solar-dot-export"></i>Sold</span>';
        text('solarChartStart', dateLabel(dayKey(chartWindow.start)));
        text('solarChartMiddle', dateLabel(dayKey(chartWindow.start + span / 2)));
        text('solarChartEnd', dateLabel(dayKey(chartWindow.end - 1)));
        text('solarHistoryNote', 'Lighter = partial · blank = no data');
      }
      const isPower = range === 'today' || metric === 'energy';
      const axis = value => isPower ? number(value / 1000, value / 1000 % 1 ? 1 : 0) : money(value);
      text('solarChartMax', axis(max) + (isPower ? range === 'today' ? ' kW' : ' kWh' : ''));
      text('solarChartMid', axis((max + min) / 2)); text('solarChartMin', axis(min));
      content += '<line id="solarChartCursor" x1="0" x2="0" y1="5" y2="185" class="solar-chart-selection" visibility="hidden"/>';
      chart.innerHTML = content;
      chartEmpty = available.length === 0;
      const hasVisibleData = visibleIndices.some(index => range === 'today'
        ? [chartItems[index].inverterPowerW, chartItems[index].loadPowerW, chartItems[index].gridImportPowerW].some(value => numeric(value) !== null && value >= 0)
        : (metric === 'cost' ? numeric(chartItems[index].netCost) !== null : [chartItems[index].gridImportWh, chartItems[index].gridExportWh].some(value => numeric(value) !== null && value >= 0)));
      hide('solarChartEmpty', hasVisibleData); hide('solarChartScrubber', !hasVisibleData);
      text('solarChartEmpty', chartEmpty ? (range === 'today' ? 'No chart readings yet.' : 'No daily readings for this period.') : 'No recorded readings in this view.');
      attr('solarChart', 'aria-label', range === 'today' ? "Today's solar output, house use and grid draw in kilowatts" : 'Last ' + range + ' days of ' + (metric === 'cost' ? 'net cost in Australian dollars' : 'electricity bought and sold in kilowatt-hours'));
      if (node('solarChartScrubber')) node('solarChartScrubber').max = String(Math.max(0, visibleIndices.length - 1));
      attr('solarChartScrubber', 'aria-label', range === 'today' ? 'Inspect a time on the solar chart' : 'Inspect a day on the solar chart');
      updateNavigation();
      if (!hasVisibleData) text('solarChartInspect', chartEmpty ? 'No recorded readings.' : 'No recorded readings in this view.');
      else {
        const lastAvailable = visibleIndices.findLast(index => {
          const item = chartItems[index];
          return range === 'today' ? [item.inverterPowerW, item.loadPowerW, item.gridImportPowerW].some(value => numeric(value) !== null && value >= 0)
            : metric === 'cost' ? numeric(item.netCost) !== null : [item.gridImportWh, item.gridExportWh].some(value => numeric(value) !== null && value >= 0);
        }) ?? 0;
        inspect(!selectionPinned || selected === null ? Math.max(0, lastAvailable) : selected);
      }
    }
    function renderLog() {
      const days = dailyItems().filter(day => day.quality !== 'unavailable');
      if (node('solarDownload')) node('solarDownload').disabled = !days.length;
      if (!node('solarLogBody')) return;
      node('solarLogBody').innerHTML = days.length ? [...days].reverse().map(day => '<tr data-quality="' + (day.quality === 'complete' ? 'complete' : 'partial') + '">' +
        ['<th scope="row">' + escape(dateLabel(day.date)) + '</th>', ...[numeric(day.gridImportWh) === null ? EMPTY : number(day.gridImportWh / 1000), numeric(day.gridExportWh) === null ? EMPTY : number(day.gridExportWh / 1000), money(day.importCost), money(day.exportCredit), money(day.supplyCost), money(day.netCost), (day.quality === 'complete' ? 'Complete' : 'Partial') + (numeric(day.coveragePercent) === null ? '' : ' · ' + recordedPercent(day.coveragePercent, day.quality))].map(value => '<td>' + escape(value) + '</td>')].join('') + '</tr>').join('') : '<tr><td colspan="8">No daily readings yet.</td></tr>';
    }
    function renderData() { renderedDay = dayKey(now()); showRates(); renderChart(); renderLog(); }
    function setPanel(value, focus = false) {
      if (!panels.some(([name]) => name === value)) return;
      panel = value;
      hide('solarPeriodControls', panel !== 'chart');
      if (panel !== 'chart') cancelGesture();
      for (const [name, tabId, panelId] of panels) {
        const active = name === panel;
        attr(tabId, 'aria-selected', active); attr(tabId, 'tabindex', active ? 0 : -1);
        hide(panelId, !active);
        if (active && focus) node(tabId)?.focus?.();
      }
    }
    function panelKey(event) {
      const index = panels.findIndex(([name]) => name === panel);
      const next = event.key === 'ArrowRight' ? (index + 1) % panels.length : event.key === 'ArrowLeft' ? (index + panels.length - 1) % panels.length
        : event.key === 'Home' ? 0 : event.key === 'End' ? panels.length - 1 : -1;
      if (next >= 0) { event.preventDefault(); setPanel(panels[next][0], true); }
    }
    function updateNavigation() {
      if (!chartBounds || !chartWindow) return;
      const span = chartWindow.end - chartWindow.start, fullSpan = chartBounds.end - chartBounds.start;
      const zoomed = span < fullSpan - 1;
      attr('solarChartPlot', 'data-window-start', chartWindow.start);
      attr('solarChartPlot', 'data-window-end', chartWindow.end);
      attr('solarChartPlot', 'data-window-span', span);
      attr('solarChartPlot', 'data-zoomed', zoomed);
      const duration = range === 'today' ? span / 3600000 : span / DAY_MS;
      text('solarChartWindow', number(duration, duration % 1 ? 1 : 0) + (range === 'today' ? 'h' : ' days'));
      const disabled = {
        solarZoomIn: chartEmpty || span <= minChartSpan + 1,
        solarZoomOut: chartEmpty || !zoomed,
        solarZoomReset: !zoomed,
        solarPanEarlier: chartEmpty || chartWindow.start <= chartBounds.start + 1,
        solarPanLater: chartEmpty || chartWindow.end >= chartBounds.end - 1,
      };
      for (const [id, value] of Object.entries(disabled)) if (node(id)) node(id).disabled = value;
    }
    function navigateChart(next) {
      if (!next || !chartWindow) return;
      if (Math.abs(next.start - chartWindow.start) < .01 && Math.abs(next.end - chartWindow.end) < .01) return;
      chartWindow = next;
      renderChart();
    }
    function zoomChart(factor, fraction = .5) {
      if (chartEmpty || !chartWindow) return;
      navigateChart(SolarChart.zoomWindow(chartWindow, factor, fraction, chartBounds, minChartSpan));
    }
    function panChart(fraction) {
      if (chartEmpty || !chartWindow) return;
      navigateChart(SolarChart.panWindow(chartWindow, (chartWindow.end - chartWindow.start) * fraction, chartBounds, minChartSpan));
    }
    function resetChart() {
      cancelGesture();
      if (chartBounds) navigateChart({ ...chartBounds });
    }
    function setRange(value) {
      if (!['today', '7', '30'].includes(value)) return;
      cancelGesture(); range = value; chartDomainKey = null; selected = null; selectionPinned = false; renderChart();
    }
    function plotFraction(clientX) {
      const rect = node('solarChartPlot')?.getBoundingClientRect?.();
      return rect?.width > 0 ? clamp((clientX - rect.left) / rect.width, 0, 1) : .5;
    }
    function chartPointer(event) {
      if (chartEmpty || !visibleIndices.length) return;
      const rect = node('solarChartPlot')?.getBoundingClientRect?.();
      if (!rect || !rect.width) return;
      const x = plotFraction(event.clientX) * 720;
      const nearest = visibleIndices.reduce((best, index) => Math.abs(chartPositions[index] - x) < Math.abs(chartPositions[best] - x) ? index : best, visibleIndices[0]);
      if (nearest !== selected || !selectionPinned) inspect(nearest, true);
    }
    function startGesture(moved = false) {
      const contacts = [...pointers.values()].slice(0, 2), rect = node('solarChartPlot')?.getBoundingClientRect?.();
      if (!chartWindow || !contacts.length || !rect?.width) { gesture = null; return; }
      gesture = { window: { ...chartWindow }, x: contacts[0].x, y: contacts[0].y, width: rect.width, moved, axis: null,
        distance: contacts.length > 1 ? Math.hypot(contacts[1].x - contacts[0].x, contacts[1].y - contacts[0].y) : null,
        fraction: plotFraction(contacts.length > 1 ? (contacts[0].x + contacts[1].x) / 2 : contacts[0].x) };
    }
    function pointerDown(event) {
      if (chartEmpty || !chartWindow || (event.button !== undefined && event.button !== 0)) return;
      const plot = node('solarChartPlot');
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY, type: event.pointerType });
      try { plot?.setPointerCapture?.(event.pointerId); } catch { /* A cancelled contact cannot be captured. */ }
      if (event.pointerType === 'mouse') plot?.focus?.({ preventScroll: true });
      startGesture(pointers.size > 1);
    }
    function pointerMove(event) {
      if (!pointers.has(event.pointerId) || !gesture) {
        if (!pointers.size && event.pointerType === 'mouse') chartPointer(event);
        return;
      }
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY, type: event.pointerType });
      const contacts = [...pointers.values()].slice(0, 2);
      if (contacts.length > 1 && gesture.distance > 0) {
        const distance = Math.hypot(contacts[1].x - contacts[0].x, contacts[1].y - contacts[0].y);
        gesture.moved = true;
        navigateChart(SolarChart.pinchWindow(gesture.window, {
          initialDistance: gesture.distance, distance,
          initialMidpointFraction: gesture.fraction,
          midpointFraction: plotFraction((contacts[0].x + contacts[1].x) / 2),
        }, chartBounds, minChartSpan));
      } else {
        const dx = event.clientX - gesture.x, dy = event.clientY - gesture.y;
        if (!gesture.axis && Math.max(Math.abs(dx), Math.abs(dy)) < 6) return;
        if (!gesture.axis) gesture.axis = event.pointerType === 'touch' && Math.abs(dy) > Math.abs(dx) ? 'y' : 'x';
        if (gesture.axis === 'y') return; // Let a one-finger vertical swipe scroll the page.
        gesture.moved = true;
        navigateChart(SolarChart.panWindow(gesture.window, -dx / gesture.width * (gesture.window.end - gesture.window.start), chartBounds, minChartSpan));
      }
      attr('solarChartPlot', 'data-dragging', true);
    }
    function finishPointer(event) {
      if (!pointers.has(event.pointerId)) return;
      const moved = gesture?.moved;
      pointers.delete(event.pointerId);
      try { node('solarChartPlot')?.releasePointerCapture?.(event.pointerId); } catch { /* Native scroll can already release it. */ }
      if (pointers.size) { startGesture(true); return; }
      gesture = null; attr('solarChartPlot', 'data-dragging', false);
      if (!moved && event.type !== 'pointercancel' && event.type !== 'lostpointercapture') chartPointer(event);
    }
    function cancelGesture() {
      const contacts = [...pointers.keys()]; pointers.clear(); gesture = null;
      for (const pointerId of contacts) { try { node('solarChartPlot')?.releasePointerCapture?.(pointerId); } catch { /* Already released. */ } }
      attr('solarChartPlot', 'data-dragging', false);
    }
    function touchPinch(event) {
      // Native vertical scrolling remains available for one finger. Preventing
      // default only for two contacts lets Pointer Events handle pinch without
      // the browser taking over the page gesture. The listener is non-passive.
      if (!chartEmpty && event.touches?.length > 1 && event.cancelable !== false) event.preventDefault();
    }
    function chartKey(event) {
      if (event.altKey || event.metaKey || event.ctrlKey) return;
      if (event.key === '0') { event.preventDefault(); resetChart(); return; }
      if (['+', '=', '-'].includes(event.key)) { event.preventDefault(); zoomChart(event.key === '-' ? 2 : .5); return; }
      if (event.shiftKey && ['ArrowLeft', 'ArrowRight'].includes(event.key)) {
        event.preventDefault(); panChart(event.key === 'ArrowLeft' ? -.5 : .5); return;
      }
      if (!visibleIndices.length || chartEmpty || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const currentPosition = Math.max(0, visibleIndices.indexOf(selected)), last = visibleIndices.length - 1;
      const position = event.key === 'Home' ? 0 : event.key === 'End' ? last : clamp(currentPosition + (event.key === 'ArrowLeft' ? -1 : 1), 0, last);
      inspect(visibleIndices[position], true);
    }
    function downloadCsv() {
      const days = dailyItems().filter(day => day.quality !== 'unavailable');
      if (!days.length || !doc.createElement || !globalThis.URL?.createObjectURL) return;
      const columns = ['date', 'quality', 'coveragePercent', 'coveredSeconds', 'gridImportWh', 'gridExportWh', 'loadWh', 'solarToHomeWh', 'generatedAcWh', 'importCost', 'exportCredit', 'supplyCost', 'netCost', 'since', 'through'];
      const headers = columns.map(key => ['importCost', 'exportCredit', 'supplyCost', 'netCost'].includes(key) ? key + 'AUD' : key);
      const csv = ['currency,method,' + headers.join(','), ...days.map(day => 'AUD,power-integration,' + columns.map(key => {
        const value = day[key];
        return numeric(value) !== null ? String(value) : typeof value === 'string' && (/^\d{4}-\d{2}-\d{2}/.test(value) || ['complete', 'partial', 'unavailable'].includes(value)) ? value : '';
      }).join(','))].join('\r\n') + '\r\n';
      const url = globalThis.URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
      const link = doc.createElement('a'); link.href = url; link.download = 'moore-solar-' + dayKey(now()) + '.csv';
      doc.body.appendChild(link); link.click(); link.remove();
      schedule(() => globalThis.URL.revokeObjectURL(url), 1000);
    }
    function schedulePaint() { cancel(paintTimer); if (started && !doc.hidden) paintTimer = schedule(() => { paint(); schedulePaint(); }, PAINT_MS); }
    async function refresh() {
      if (!started || doc.hidden || inFlight) return;
      inFlight = true; cancel(pollTimer); pollTimer = null;
      const wantsHistory = now() - historyAt >= HISTORY_MS || historyDate !== dayKey(now());
      try {
        const response = await request('/api/solar' + (wantsHistory ? '?history=today' : ''), { cache: 'no-store', headers: { Accept: 'application/json' }, signal: timeoutSignal(REQUEST_TIMEOUT_MS) });
        if (!started) return;
        if (response.status === 401) {
          stop(); card.hidden = true; current = null; today = null; energy = null; history = null;
          location.assign('/login'); return;
        }
        if (!response.ok) throw new Error('Solar response unavailable');
        const body = await response.json();
        if (!started) return;
        if (!body || typeof body.enabled !== 'boolean' || !statuses.has(body.status) || !Object.hasOwn(body, 'current')) throw new Error('Invalid solar response');
        if (body.current !== null && body.current !== undefined &&
            (!body.current || ['observedAt', 'collectedAt', 'receivedAt'].some(key => !Number.isFinite(timestamp(body.current[key]))))) throw new Error('Invalid solar observation time');
        enabled = body.enabled; serverStatus = !body.current && body.status === 'fresh' ? 'waiting' : body.status; failed = false;
        staleAfterMs = typeof body.staleAfterSeconds === 'number' && body.staleAfterSeconds > 0 && body.staleAfterSeconds <= 3600 ? body.staleAfterSeconds * 1000 : 180000;
        if (!enabled) { current = null; today = null; energy = null; history = null; rates = null; }
        else {
          if (body.current) current = body.current;
          today = body.today && typeof body.today === 'object' ? body.today : null;
          rates = body.rates && typeof body.rates === 'object' ? body.rates : null;
          if (body.energy && typeof body.energy === 'object') energy = { ...body.energy, days: Array.isArray(body.energy.days) ? body.energy.days : energy?.days || [] };
          else energy = null;
          if (wantsHistory) {
            history = body.history && typeof body.history === 'object' ? body.history : null;
            historyAt = now(); historyDate = body.today?.date === dayKey(now()) ? body.today.date : dayKey(now());
          }
        }
        paint(); renderData();
      } catch { if (started) { failed = true; paint(); } }
      finally { inFlight = false; if (started && !doc.hidden) pollTimer = schedule(refresh, POLL_MS); }
    }
    function visibilityChanged() { clearTimers(); if (doc.hidden) cancelGesture(); if (!doc.hidden && started) { paint(); schedulePaint(); refresh(); } }
    function start() {
      if (started) return;
      started = true; doc.addEventListener('visibilitychange', visibilityChanged);
      targetPending = location?.hash === '#homeSolar';
      view?.addEventListener?.('hashchange', hashChanged);
      for (const [name, tabId] of panels) { on(tabId, 'click', () => setPanel(name)); on(tabId, 'keydown', panelKey); }
      setPanel(panel);
      on('solarRangeToday', 'click', () => setRange('today')); on('solarRange7', 'click', () => setRange('7')); on('solarRange30', 'click', () => setRange('30'));
      on('solarChartMetric', 'change', event => { metric = event.target.value === 'energy' ? 'energy' : 'cost'; selected = null; selectionPinned = false; renderChart(); });
      on('solarChartScrubber', 'input', event => inspect(visibleIndices[Number(event.target.value)], true));
      on('solarZoomIn', 'click', () => zoomChart(.5)); on('solarZoomOut', 'click', () => zoomChart(2));
      on('solarZoomReset', 'click', resetChart);
      on('solarPanEarlier', 'click', () => panChart(-.5)); on('solarPanLater', 'click', () => panChart(.5));
      on('solarChartPlot', 'pointerdown', pointerDown); on('solarChartPlot', 'pointermove', pointerMove);
      for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) on('solarChartPlot', name, finishPointer);
      on('solarChartPlot', 'touchstart', touchPinch, { passive: false }); on('solarChartPlot', 'touchmove', touchPinch, { passive: false });
      on('solarChartPlot', 'keydown', chartKey);
      on('solarDownload', 'click', downloadCsv);
      paint(); renderData(); schedulePaint(); refresh();
    }
    function stop() {
      started = false; clearTimers(); cancelGesture(); doc.removeEventListener('visibilitychange', visibilityChanged);
      targetPending = false; view?.removeEventListener?.('hashchange', hashChanged);
      for (const [element, name, handler, options] of bindings.splice(0)) element.removeEventListener(name, handler, options);
    }
    return { start, stop, refresh, paint, setRange, setPanel };
  }
  return { createController, liveView, costSplit, gridTimeline };
});
