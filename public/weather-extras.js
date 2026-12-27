// These three instruments use the same screened observation as the large
// numbers. The graphics never query the logger or change the stored record.
(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./sensor-quality'));
  else factory(root.WeatherQuality).mount(root, document);
})(typeof window === 'undefined' ? globalThis : window, function (quality) {
  'use strict';
  const lifetime = 180000;
  const fixed = n => Number(n.toFixed(2));
  function sample(reading, now) {
    const age = now - Date.parse(reading?.observedAt);
    if (!(age >= -90000 && age < lifetime) || !Array.isArray(reading?.values)) return null;
    function sensor(key) {
      const v = reading.values[quality.currentSensors.indexOf(key)];
      return quality.validSensorValue(v, key) ? v : null;
    }
    return {speed:sensor('1'), gust:sensor('25'), total:sensor('30'), minute:sensor('5'),
      rate:sensor('31'), remaining:lifetime - age};
  }
  function windsock(speed, gust) {
    const peak = Math.max(speed ?? 0, gust ?? 0);
    const limit = Math.max(50, Math.ceil(peak / 50) * 50);
    // Speed extends the fabric. A gust independently moves the gold diamond.
    // A change of scale on the ruler must not lower the sock.
    let fabric = '';
    if (speed !== null) {
      const lift = Math.min(1, speed / 50), extension = Math.sin(lift * Math.PI / 2);
      function edge(t, side) {
        const reach = 72 * extension + 15 * (1 - extension);
        const sag = 39 * (1 - lift);
        const x = 30 + reach * t + 12 * (1 - extension) * (1 - (1-t)**3);
        const y = 18 + sag * t ** 1.7;
        const tangent = Math.atan2(1.7 * sag * t ** .7, reach + 36 * (1 - extension) * (1-t)**2);
        const radius = side * (12 - t * 7);
        return fixed(x - Math.sin(tangent) * radius) + ' ' + fixed(y + Math.cos(tangent) * radius);
      }
      for (let i = 0; i < 5; i++) {
        const a = i / 5, b = a + .2, mid = a + .1;
        const band = i % 2 ? 'sockWhite' : 'sockTeal';
        fabric += `<path fill="url(#${band})" d="M${edge(a,-1)} Q${edge(mid,-1)} ${edge(b,-1)} L${edge(b,1)} Q${edge(mid,1)} ${edge(a,1)}Z"/>`;
      }
      fabric = `<g class="wind-fabric">${fabric}
        <ellipse cx="30" cy="18" rx="3.8" ry="12" fill="#135860" stroke="#b7ffec" stroke-width="1.7"/></g>`;
    }
    const bar = speed === null ? '' : `<rect class="wind-amount" x="8" y="68" width="${fixed(96 * (speed / limit))}" height="5" rx="2.5" fill="#54d2c2"/>`;
    const marker = gust === null ? '' : `<path class="gust-marker" transform="translate(${fixed(8+96*(gust/limit))} 70.5)"
      d="M0-7 6 0 0 7-6 0Z" fill="var(--extra-gold)" stroke="var(--surface)" stroke-width="1.5"/>`;
    const svg = `<defs>
      <linearGradient id="sockTeal" x2="0" y2="1"><stop stop-color="#b0fbeb"/><stop offset=".32" stop-color="#5ce1cd"/><stop offset="1" stop-color="#168781"/></linearGradient>
      <linearGradient id="sockWhite" x2="0" y2="1"><stop stop-color="#f8ffff"/><stop offset="1" stop-color="#a3c0c8"/></linearGradient>
    </defs>
    <path d="M4 60H25M14 60V9" stroke="currentColor" stroke-width="3.4" stroke-linecap="round"/>
    <path d="M30 6 14 18 30 30" stroke="currentColor" stroke-width="1.8" fill="none"/>
    <circle cx="14" cy="7" r="3.3" fill="var(--extra-gold)"/>${fabric}
    <rect x="8" y="68" width="96" height="5" rx="2.5" fill="var(--border-strong)"/>${bar}
    <path d="M8 76v4m19.2-4v3m19.2-3v3m19.2-3v3m19.2-3v3m19.2-3v4" stroke="currentColor" stroke-width="1.6"/>${marker}
    <text x="3" y="94">0</text><text x="109" y="94" text-anchor="end">${limit}</text>`;
    return {svg, note: `Speed scale 0 to ${limit} km/h.` + (gust === null ? '' : ' The gold diamond marks the peak gust.')};
  }

  function rain(total, minute) {
    const limit = [5, 10, 25, 50, 100, 200, 500].find(top => top >= (total ?? 0)) ?? Math.ceil(total / 100) * 100;
    const level = total === null ? 0 : fixed(84 - 56 * (total / limit));
    const amount = total > 0 ? `<g class="rain-amount">
      <path d="M13 ${level}H62V84Q38 92 13 84Z" fill="url(#rainColumn)"/>
      <ellipse cx="37.5" cy="${level}" rx="24.5" ry="2.8" fill="#9ceaff"/></g>` : '';
    let marks = '', drops = '';
    for (let i = 0; i <= 10; i++) {
      marks += `<path d="M61 ${fixed(84 - 5.6 * i)}h${i % 2 ? -7 : -14}"/>`;
    }
    // Drops are a last-minute indication, independent of the total resetting at 9 am.
    if (minute > 0) {
      for (const [x,y] of [[22,5],[37,1],[52,5]]) {
        drops += `<path class="rain-drop" d="M${x} ${y} c-1 3-4 5-4 8a4 4 0 0 0 8 0c0-3-3-5-4-8Z"/>`;
      }
    }
    const svg = `<defs>
      <linearGradient id="rainGlass"><stop stop-color="#a7e0ff" stop-opacity=".32"/><stop offset=".5" stop-color="#a7e0ff" stop-opacity=".06"/><stop offset="1" stop-color="#93ccff" stop-opacity=".32"/></linearGradient>
      <linearGradient id="rainColumn" x2="0" y2="1"><stop stop-color="#5bd5fa"/><stop offset="1" stop-color="#247bca"/></linearGradient>
    </defs>
    <g fill="var(--extra-water)">${drops}</g>
    <path d="M11 21H64V85Q64 91 37.5 91T11 85Z" fill="url(#rainGlass)" stroke="var(--extra-water)" stroke-width="2"/>
    ${amount}
    <ellipse cx="37.5" cy="21" rx="30.5" ry="4.5" fill="var(--surface)" stroke="var(--extra-water)" stroke-width="2.4"/>
    <path d="M20 31V81" stroke="#fff" stroke-width="3" opacity=".45" stroke-linecap="round"/>
    <g class="rain-marks" stroke="var(--text)" opacity=".85" stroke-width="1.7">${marks}</g>
    <text x="70" y="34">${limit}</text><text x="70" y="89">0</text>`;
    return {svg, note:`Gauge scale 0 to ${limit} millimetres.` + (minute > 0 ? ' Drops indicate rain in the last minute.' : '')};
  }

  // A depth of 1 mm over 1 m² is one litre. Preserve the sign of the
  // station estimate, including small negative overnight values.
  function litres(rate) {
    if (rate === null) return '—';
    const value = Math.abs(rate) * 10;
    return (rate < 0 ? '−' : '') + (value > 0 && value < .005 ? value.toPrecision(1) : value.toFixed(2)) + ' L/h';
  }
  function pan(rate, night) {
    let sky = '', vapour = '';
    if (rate !== null && night === true) {
      sky = '<path class="pan-moon" d="M57 3a15 15 0 1 0 14 21A16 16 0 0 1 57 3ZM73 3l2 5 5 2-5 2-2 5-2-5-5-2 5-2Z" fill="var(--extra-water)"/>';
    } else if (rate !== null && night === false) {
      sky = '<g class="pan-sun"><circle cx="56" cy="17" r="9" fill="var(--extra-gold)"/>' +
        '<path d="M56 2v3m0 24v3M41 17h3m24 0h3M45 6l3 3m16 16 3 3M45 28l3-3M64 9l3-3" stroke="var(--extra-gold)" stroke-width="2.8" stroke-linecap="round"/></g>';
    }
    if (rate > 0) {
      const height = 9 + 24 * (rate / (rate + .4));
      for (const x of [34,56,78]) {
        const h = height * (x === 56 ? 1 : .8);
        vapour += `<path class="pan-vapour" d="M${x} 72c-10 ${fixed(-h*.4)} 10 ${fixed(-h*.6)} 0 ${fixed(-h)}"/>`;
      }
    }
    const svg = `<defs>
      <linearGradient id="panSteel"><stop stop-color="#7290a4"/><stop offset=".25" stop-color="#d6e5ec"/><stop offset=".65" stop-color="#809daf"/><stop offset="1" stop-color="#466981"/></linearGradient>
      <linearGradient id="panWater" x2="0" y2="1"><stop stop-color="#266d9d"/><stop offset="1" stop-color="#65d6f3"/></linearGradient>
    </defs>${sky}
    <path d="M7 70L12 84C18 98 94 98 100 84L105 70Z" fill="url(#panSteel)"/>
    <ellipse cx="56" cy="70" rx="49" ry="11.5" fill="url(#panWater)" stroke="url(#panSteel)" stroke-width="4"/>
    <path d="M19 70q10 4 23 4m26 0q12 0 24-4" fill="none" stroke="#c6f7ff" stroke-width="2" stroke-linecap="round"/>
    <g stroke="var(--extra-gold)" stroke-width="3.4" stroke-linecap="round" fill="none">${vapour}</g>`;
    return {svg, note: rate > 0 ? 'Longer vapour lines indicate higher estimated evaporation.' : ''};
  }

  function mount(win, doc) {
    const current = doc.getElementById('weatherData');
    if (!current || !quality) return;
    function instrument(id, name) {
      const body = doc.getElementById(id).closest('.current-reading-body');
      const detail = body.querySelector('.current-reading-detail');
      const graphic = doc.createElement('div'), note = doc.createElement('span');
      body.classList.add('weather-extra');
      detail.id = name + 'Detail';
      graphic.className = 'extra-graphic';
      graphic.id = name;
      graphic.setAttribute('aria-hidden', 'true');
      note.id = name + 'Note';
      note.className = 'sr-only';
      body.append(graphic, note);
      // History attaches the dialog control later in the deferred script list.
      doc.addEventListener('DOMContentLoaded', () => {
        const card = body.closest('.history-card');
        if (card) card.setAttribute('aria-describedby', [card.getAttribute('aria-describedby'), detail.id, note.id].filter(Boolean).join(' '));
      }, {once:true});
      let previous;
      function draw({svg, note:description}, active) {
        graphic.toggleAttribute('data-muted', !active);
        if (previous !== svg) {
          graphic.innerHTML = `<svg viewBox="0 0 112 96" focusable="false">${svg}</svg>`;
          previous = svg;
        }
        graphic.title = note.textContent = active ? description : '';
      }
      return {detail, draw};
    }
    const wind = instrument('windSpeedVal', 'windSock');
    const gauge = instrument('rainSince9Val', 'rainGauge');
    const evaporation = instrument('evapRateVal', 'evapPan');
    const volume = doc.createElement('strong'), area = doc.createElement('span');
    area.textContent = 'per 10 m²';
    evaporation.detail.replaceChildren(volume, area);
    evaporation.detail.title = 'Estimated hourly evaporation over 10 square metres';

    let reading, forecast, expiry;
    function update() {
      win.clearTimeout(expiry);
      const now = Date.now();
      const row = current.dataset.fetchError ? null : sample(reading, now);
      if (row) expiry = win.setTimeout(update, row.remaining + 5);
      const {speed = null, gust = null, total = null, minute = null, rate = null} = row || {};
      wind.detail.toggleAttribute('data-peak', gust !== null);
      wind.draw(windsock(speed, gust), speed !== null || gust !== null);
      gauge.draw(rain(total, minute), total !== null || minute > 0);
      const night = win.MooreWeatherDials?.daylight(forecast, now)?.night;
      evaporation.draw(pan(rate, night), rate !== null);
      volume.textContent = litres(rate);
      area.hidden = rate === null;
      evaporation.detail.setAttribute('aria-label', rate === null ? '—' : 'Estimated ' + volume.textContent + ' per 10 square metres');
    }
    win.addEventListener('weather-reading-update', event => { reading = event.reading; update(); });
    win.addEventListener('moore-weather-forecast', event => { forecast = event.detail; update(); });
    doc.addEventListener('visibilitychange', () => { if (!doc.hidden) update(); });
    update();
  }
  return {sample, windsock, rain, litres, pan, mount};
});
