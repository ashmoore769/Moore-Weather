(function (root, factory) {
  'use strict';
  if (typeof module !== 'undefined' && module.exports) module.exports = factory(require('./sensor-quality'));
  else root.MooreWeatherDials = factory(root.WeatherQuality);
})(typeof window !== 'undefined' ? window : globalThis, function (quality) {
  'use strict';
  const minute = 60000, hour = 60 * minute;
  const clamp = (v, low, high) => Math.max(low, Math.min(v, high));
  const valid = (v, key) => quality?.validSensorValue?.(v, key) === true;
  const signed = n => (n < 0 ? '−' : n > 0 ? '+' : '') + Math.abs(n).toFixed(1);

  // Compare two like-for-like station averages. In particular, the display
  // correction on the instantaneous pressure must never enter this calculation.
  function change(series, observed) {
    const metric = series?.metric, points = series?.points;
    const sensor = metric?.id === 'pressure' ? '7' : metric?.id === 'humidity' ? '3' : null;
    const step = series?.resolution === '10m' ? 10 * minute : series?.resolution === 'hourly' ? hour : 0;
    if (!sensor || !step || series.intervalSeconds !== step / 1000 ||
        !Number.isSafeInteger(observed) || !Array.isArray(points)) return null;
    let index = points.length - 1;
    // The one uncollected interval at the right edge can still be pending.
    const tail = points[index];
    if (tail?.value === null && !tail.estimated && tail.t === points[index - 1]?.t + step) index--;
    const end = points[index], start = points[index - 3 * hour / step];
    if (![start, end].every(p => Number.isSafeInteger(p?.t) && !p.estimated && valid(p.value, sensor)) ||
        observed < end.t || observed - end.t >= 2 * step || end.t - start.t !== 3 * hour) return null;
    return Number((end.value - start.value).toFixed(1));
  }

  // Warwick is on AEST year-round. Forecast timestamps are Unix seconds.
  const localDay = ms => Math.floor((ms + 10 * hour) / (24 * hour));
  function daylight(forecast, now) {
    const age = now - Date.parse(forecast?.fetchedAt);
    if (!Number.isFinite(now) || !Number.isFinite(age) || age < -90000 || age >= 6 * hour ||
        forecast.stale || !Array.isArray(forecast.daily) ||
        (forecast.timezone && forecast.timezone !== 'Australia/Brisbane')) return null;
    const today = localDay(now);
    function times(day) {
      const row = forecast.daily.find(d => Number.isSafeInteger(d?.time) && localDay(d.time * 1000) === day);
      if (!row || ![row.sunrise, row.sunset].every(t => Number.isSafeInteger(t) && localDay(t * 1000) === day)
          || row.sunrise >= row.sunset) return null;
      return { rise: row.sunrise * 1000, set: row.sunset * 1000 };
    }
    const todayTimes = times(today);
    if (!todayTimes) return null;
    const { rise, set } = todayTimes;
    const day = now >= rise && now < set;
    const target = day ? set : now < rise ? rise : times(today + 1)?.rise;
    const mins = Math.ceil((target - now) / minute);
    const duration = mins >= 60 ? Math.floor(mins / 60) + 'h ' + mins % 60 + 'm' : mins + 'm';
    return {
      night: !day,
      caption: target ? duration + (day ? ' to sunset' : ' to sunrise') : 'After sunset'
    };
  }

  function spread(dew, air) {
    if (!valid(dew, '34') || !valid(air, '4')) return null;
    // Keep a common, locally useful scale and expand it for extreme dry air.
    const low = Math.min(-10, dew, air);
    const position = v => 7 + 86 * (v - low) / (60 - low);
    return { dew: position(dew), air: position(air) };
  }

  function drop(rh) {
    const outline = 'M48 4 C41 17 21 34 21 49 A27 26 0 1 0 75 49 C75 34 55 17 48 4Z';
    let water = '';
    if (rh === 100) water = '<path d="' + outline + '" fill="url(#rh-water)"/>';
    else if (rh > 0) {
      // The two surfaces pivot at the exact reading. Taper the slosh near
      // empty and full so the meniscus stays inside the ends of the scale.
      const level = (75 - .71 * rh).toFixed(2);
      const strength = Math.min(1, rh / 10, (100 - rh) / 10);
      const bend = (3.6 * strength).toFixed(2);
      water = `<g transform="translate(48 ${level})" style="--rh-tilt:${(9 * strength).toFixed(2)}deg">
        <path class="rh-wave" fill="#75c5fc" opacity=".56" d="M-44 0Q-22 ${bend} 0 0T44 0V85H-44Z"/>
        <path class="rh-wave" fill="url(#rh-water)" stroke="#c8f4ff" stroke-width="1.6" d="M-44 0Q-22 -${bend} 0 0T44 0V85H-44Z"/>
      </g>`;
    }
    return '<defs><clipPath id="rh-mask"><path d="' + outline + '"/></clipPath>' +
      '<linearGradient id="rh-water" x2="0" y2="1"><stop stop-color="#87d9ff"/><stop offset=".48" stop-color="#498cd5"/><stop offset="1" stop-color="#425ba4"/></linearGradient></defs>' +
      '<path d="' + outline + '" fill="#83b5e229"/>' +
      '<g clip-path="url(#rh-mask)">' + water +
      '<path d="M20 57h11 M21 40h14 M20 22h19" stroke="#e5f5ff" stroke-width="2" opacity=".92"/></g>' +
      '<path d="' + outline + '" stroke="#87b5e3" stroke-width="2" fill="none"/>';
  }

  // Fixed display ranges, independent of sensor screening or chart zoom.
  // Warwick MSLP has room either side of the local summer lows and winter highs.
  const pressureScale = { low: 995, high: 1035, unit: 'hPa' };
  const radiationScale = { low: 0, high: 1500, unit: 'W/m²' };
  const fishingMark = 1020;
  const fraction = (value, { low, high }) => clamp((value - low) / (high - low), 0, 1);
  function endpoints({ low, high }) {
    return '<g fill="currentColor" font-size="13" font-weight="650">' +
      '<text x="1" y="76">' + low + '</text><text x="95" y="76" text-anchor="end">' + high + '</text></g>';
  }

  const pressureAngle = hpa => 180 * fraction(hpa, pressureScale) - 90;
  function gauge(hpa) {
    let svg = '<path d="M9 53 A39 39 0 0 1 87 53" stroke="var(--pressure-high)" opacity=".78" stroke-width="5" fill="none" stroke-linecap="round"/>';
    // A long tick every 5 hPa and one shorter division between them.
    for (let i = -8; i <= 8; i++) {
      svg += '<path d="M48 20v' + (i % 2 ? 4 : 8) + '" transform="rotate(' + i * 11.25 +
        ' 48 53)" stroke="var(--pressure-high)" stroke-width="' + (i % 2 ? 1.4 : 2.4) + '"/>';
    }
    // A fixed landmark outside the arc, clear of the live needle at 1020.
    svg += '<g class="pressure-fish" transform="rotate(' + pressureAngle(fishingMark) + ' 48 53)">' +
      '<path d="M38.5 5.5Q40 3 44 2L47 .4 48.5 2Q51 2.5 53.5 4.4L58 1.6 57 5.5 58 9.4 53.5 6.6Q49 10 45 9L43 10 43.4 8.5Q40.4 8 38.5 5.5Z" fill="#cbb5ec"/>' +
      '<circle cx="42.2" cy="5" r="1.05" fill="var(--surface)"/></g>';
    if (hpa !== null) {
      const angle = pressureAngle(hpa);
      svg += '<g class="pressure-needle" transform="rotate(' + angle.toFixed(2) + ' 48 53)">' +
        '<path d="M45 53L48 15 51 53Z" fill="var(--text)" stroke="var(--surface)" stroke-width=".75"/>' +
        '<circle cx="48" cy="53" r="4.3" stroke="var(--pressure-high)" stroke-width="3" fill="var(--surface)"/></g>';
    }
    return svg + endpoints(pressureScale);
  }

  // A fixed horizon under the scale. Brighter sunlight extends the rays
  // and lights up more of the sky, leaving the marker on its measured arc.
  function sunlight(radiation) {
    if (!(radiation > 0)) return '';
    const light = Math.sqrt(fraction(radiation, radiationScale));
    const radius = (5 + 4 * light).toFixed(2);
    const start = (8 + 5 * light).toFixed(2);
    const reach = (11 + 14 * light).toFixed(2);
    let rays = '';
    for (let i = -3; i <= 3; i++) {
      rays += `<g transform="rotate(${i * 23})"><path class="sun-ray" d="M0 -${start}V-${reach}"/></g>`;
    }
    return `<defs><radialGradient id="sun-glow" cx=".5" cy="1" r="1">
      <stop stop-color="#ffb733" stop-opacity=".68"/><stop offset="1" stop-color="#ffa63e" stop-opacity="0"/>
      </radialGradient></defs>
      <g class="sunlight" transform="translate(48 53)" opacity="${(.22 + .78 * light).toFixed(3)}">
        <path d="M-32 0A32 32 0 0 1 32 0Z" fill="url(#sun-glow)"/>
        <path d="M-${radius} 0A${radius} ${radius} 0 0 1 ${radius} 0Z" fill="#ffe49a"/>
        <g fill="none" stroke="#ffcf68" stroke-width="2.9" stroke-linecap="round">${rays}</g>
      </g>`;
  }

  function sun(radiation, night) {
    const [left, crest, right] = night ? ['#739bd9', '#b7dafe', '#8c91d7'] : ['#eba878', '#ffe7ab', '#fa9967'];
    const arch = '<defs><linearGradient id="sun-path"><stop stop-color="' + left + '"/><stop offset=".5" stop-color="' +
      crest + '"/><stop offset="1" stop-color="' + right + '"/></linearGradient></defs>' +
      '<path d="M5 54H91" stroke="currentColor" stroke-width="1.6" opacity=".55"/>' +
      '<path d="M10 54A38 38 0 0 1 86 54" fill="none" stroke="url(#sun-path)" stroke-width="3"/>' +
      '<circle cx="10" cy="54" r="3" fill="' + left + '"/><circle cx="86" cy="54" r="3" fill="' + right + '"/>' +
      endpoints(radiationScale);
    if (radiation === null) return arch;
    // The sensor drives the marker even when forecast times are unavailable.
    // Once sunset is known, park at zero without altering the numeric reading.
    const angle = night ? 0 : Math.PI * fraction(radiation, radiationScale);
    const x = 48 - 38 * Math.cos(angle), y = 54 - 38 * Math.sin(angle);
    const colour = night ? 'var(--solar-night)' : '#ffd58d';
    const moon = night ? '<g class="solar-moon" fill="var(--solar-night)">' +
      '<path d="M47 24A12 12 0 1 0 60 41A14 14 0 0 1 47 24Z"/>' +
      '<path d="M59 24l1.4 4 4 1.4-4 1.4-1.4 4-1.4-4-4-1.4 4-1.4Z"/></g>' : '';
    return arch + (night ? moon : sunlight(radiation)) + '<g class="solar-marker" transform="translate(' + x.toFixed(2) + ' ' + y.toFixed(2) + ')" fill="' + colour + '">' +
      '<circle r="12" opacity=".22"/><circle r="7" stroke="var(--surface)" stroke-width="1.6"/></g>';
  }

  function mount() {
    const scaleNotes = [];
    function instrument(id, description, scale) {
      const body = document.getElementById(id + 'Val').closest('.current-reading-body');
      body.classList.add('instrument-body');
      const row = document.createElement('div'), graphic = document.createElement('div');
      row.className = 'instrument-row';
      graphic.className = 'reading-dial';
      graphic.setAttribute('aria-hidden','true');
      const detail = body.querySelector('.current-reading-detail') || document.createElement('div');
      detail.className = 'current-reading-detail';
      detail.id = detail.id || id + 'Caption';
      row.append(detail, graphic);
      body.append(row);
      if (scale) {
        const note = document.createElement('span');
        note.id = id + 'ScaleNote';
        note.className = 'sr-only';
        description += ' · ' + scale.low + ' to ' + scale.high + ' ' + scale.unit;
        if (scale === pressureScale) description += ' · Fish at ' + fishingMark + ' hPa (“1020 catches plenty”)';
        note.textContent = description;
        scaleNotes.push(note.id);
        row.append(note);
      }
      graphic.title = description;
      return { detail, graphic };
    }
    const humidity = instrument('humidity', 'Relative humidity · 0 to 100%');
    const pressure = instrument('pressure', 'Current pressure', pressureScale);
    const solar = instrument('solarRad', 'Solar radiation', radiationScale);
    const dew = instrument('dewPoint', 'Dew point and air temperature on the same scale');
    dew.graphic.classList.add('dew-track');
    function paint(dial, caption, content, muted) {
      const { detail, graphic } = dial;
      detail.textContent = caption;
      graphic.toggleAttribute('data-muted', muted);
      // Forecast and history updates can change just the caption. Keep
      // the live SVG in place so those refreshes don't restart its motion.
      if (content !== dial.previous) {
        graphic.innerHTML = '<svg viewBox="0 0 96 80" focusable="false">' + content + '</svg>';
        dial.previous = content;
      }
    }
    function update(values, series, observed, fresh, forecast) {
      const [, , rh, air, , radiation, hpa] = values, point = values[19];
      const delta = id => change(series.find(s => s.metric.id === id), observed);
      const moisture = fresh && valid(rh, '3') ? rh : null;
      const humidityDelta = moisture === null ? null : delta('humidity');
      const pressureReading = fresh ? quality.currentPressure(hpa) : null;
      const pressureDelta = pressureReading === null ? null : delta('pressure');
      const pending = available => !fresh ? 'Last reading' : available ? 'Trend pending' : '—';
      paint(humidity, humidityDelta === null ? pending(moisture !== null) : signed(humidityDelta) + ' pts in 3 h',
        drop(moisture), moisture === null);
      paint(pressure, pressureDelta === null ? pending(pressureReading !== null) : signed(pressureDelta) + ' hPa in 3 h',
        gauge(pressureReading), pressureReading === null);
      const irradiance = fresh && valid(radiation, '6') ? radiation : null;
      const state = irradiance === null ? null : daylight(forecast, Date.now());
      paint(solar, !fresh ? 'Last reading' : irradiance === null ? '—' :
        state?.caption || '—', sun(irradiance, state?.night), irradiance === null);
      const pair = fresh ? spread(point, air) : null;
      dew.graphic.toggleAttribute('data-muted', !pair);
      dew.graphic.innerHTML = pair ?
        '<span class="dew-air">Air ' + air.toFixed(1) + '°</span><div style="--dew:' + pair.dew + '%;--air:' + pair.air +
        '%"></div><span class="dew-label">Dew</span>' : '';
    }
    return { update, details: [humidity, pressure, solar, dew].map(d => d.detail.id).concat(scaleNotes) };
  }
  return { change, daylight, spread, mount };
});
