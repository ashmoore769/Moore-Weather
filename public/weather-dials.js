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
      fraction: day ? (now - rise) / (set - rise) : null,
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
    const level = 75 - .71 * rh;
    return '<defs><clipPath id="rh-mask"><path d="' + outline + '"/></clipPath>' +
      '<linearGradient id="rh-water" x2="0" y2="1"><stop stop-color="#a3ddff"/><stop offset="1" stop-color="#587cca"/></linearGradient></defs>' +
      '<path d="' + outline + '" stroke="#87b5e3" stroke-width="2" fill="#83b5e229"/>' +
      '<g clip-path="url(#rh-mask)">' +
      (rh === null || rh === 0 ? '' : '<path fill="url(#rh-water)" d="M16 ' + level + 'q14 -4 32 0t32 0v80h-64Z"/>') +
      '<path d="M20 57h11 M21 40h14 M20 22h19" stroke="#d5eaff" stroke-width="2" opacity=".85"/></g>';
  }

  // The dial covers ±4 hPa over 3 hours. Only its needle saturates.
  function gauge(delta) {
    let svg = '<path d="M9 56 A39 39 0 0 1 87 56" stroke="#9883c3" stroke-width="6" fill="none" stroke-linecap="round"/>';
    for (let i = -8; i <= 8; i++) {
      svg += '<path d="M48 23v' + (i % 4 ? 4 : 8) + '" transform="rotate(' + i * 11.25 +
        ' 48 56)" stroke="#c2b1e4" stroke-width="' + (i % 4 ? 1.4 : 2.6) + '"/>';
    }
    svg += '<path d="M6 67h10 M80 67h10 M85 62v10" stroke="#cdbaf6" stroke-width="2.5"/>';
    if (delta !== null) svg += '<path d="M45 56L48 22 51 56Z" fill="#ddcaff" transform="rotate(' +
      clamp(delta, -4, 4) * 22.5 + ' 48 56)"/><circle cx="48" cy="56" r="4" stroke="#ddcaff" stroke-width="3" fill="var(--surface)"/>';
    return svg;
  }

  function sun(state) {
    const base = '<path d="M5 60H91" stroke="currentColor" stroke-width="1.7" opacity=".6"/>';
    if (!state) return base + '<path d="M10 60A38 38 0 0 1 86 60" fill="none" stroke="currentColor" stroke-dasharray="4 4" stroke-width="2"/>';
    if (state.fraction === null) return base +
      '<path d="M45 12A20 20 0 1 0 68 41A23 23 0 0 1 45 12" fill="#b7c9ec"/>' +
      '<path d="M67 13v12M61 19h12M20 33v8M16 37h8" stroke="#d6e4ff" stroke-width="2"/>';
    const angle = state.fraction * Math.PI;
    const x = 48 - 38 * Math.cos(angle), y = 60 - 38 * Math.sin(angle);
    return base + '<defs><linearGradient id="sun-path"><stop stop-color="#eba878"/><stop offset=".5" stop-color="#ffe7ab"/><stop offset="1" stop-color="#fa9967"/></linearGradient></defs>' +
      '<path d="M10 60A38 38 0 0 1 86 60" fill="none" stroke="url(#sun-path)" stroke-width="3"/>' +
      '<circle cx="10" cy="60" r="3" fill="#eca678"/><circle cx="86" cy="60" r="3" fill="#fa9967"/>' +
      '<g transform="translate(' + x + ' ' + y + ')"><circle r="14" fill="#ffcf8138"/><circle r="7.5" fill="#ffd58d"/></g>';
  }

  function mount() {
    function instrument(id, description) {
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
      graphic.title = description;
      return { detail, graphic };
    }
    const humidity = instrument('humidity', 'Relative humidity · 0 to 100%');
    const pressure = instrument('pressure', 'Three-hour pressure change · −4 to +4 hPa');
    const solar = instrument('solarRad', 'Daylight in Warwick · sunrise to sunset');
    const dew = instrument('dewPoint', 'Dew point and air temperature on the same scale');
    dew.graphic.classList.add('dew-track');
    function paint({ detail, graphic }, caption, content, muted) {
      detail.textContent = caption;
      graphic.toggleAttribute('data-muted', muted);
      graphic.innerHTML = '<svg viewBox="0 0 96 80" focusable="false">' + content + '</svg>';
    }
    function update(values, series, observed, fresh, forecast) {
      const [, , rh, air, , radiation, hpa] = values, point = values[19];
      const delta = id => change(series.find(s => s.metric.id === id), observed);
      const moisture = fresh && valid(rh, '3') ? rh : null;
      const humidityDelta = moisture === null ? null : delta('humidity');
      const pressureDelta = fresh && valid(hpa, '7') ? delta('pressure') : null;
      const pending = available => !fresh ? 'Last reading' : available ? 'Trend pending' : 'Unavailable';
      paint(humidity, humidityDelta === null ? pending(moisture !== null) : signed(humidityDelta) + ' pts in 3 h',
        drop(moisture), moisture === null);
      paint(pressure, pressureDelta === null ? pending(valid(hpa, '7')) : signed(pressureDelta) + ' hPa in 3 h',
        gauge(pressureDelta), pressureDelta === null);
      const state = fresh && valid(radiation, '6') ? daylight(forecast, Date.now()) : null;
      paint(solar, !fresh ? 'Last reading' : !valid(radiation, '6') ? 'Unavailable' :
        state?.caption || 'Sun times unavailable', sun(state), !state);
      const pair = fresh ? spread(point, air) : null;
      dew.graphic.toggleAttribute('data-muted', !pair);
      dew.graphic.innerHTML = pair ?
        '<span class="dew-air">Air ' + air.toFixed(1) + '°</span><div style="--dew:' + pair.dew + '%;--air:' + pair.air +
        '%"></div><span class="dew-label">Dew</span>' : '';
    }
    return { update, details: [humidity, pressure, solar, dew].map(d => d.detail.id) };
  }
  return { change, daylight, spread, mount };
});
