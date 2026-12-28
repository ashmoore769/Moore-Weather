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
  const restAngle = .72;
  const clamp = (n, low, high) => Math.min(high, Math.max(low, n));
  // The dial shares the compass face beside it: 88 units across, centred on 44.
  // Calm sits at half past seven and full scale at half past four, which leaves
  // the bottom of the ring open for the mast.
  function dialPoint(share, radius) {
    const a = (135 + 270 * clamp(share, 0, 1)) * Math.PI / 180;
    return [fixed(44 + Math.cos(a) * radius), fixed(44 + Math.sin(a) * radius)];
  }
  function dialArc(share, radius) {
    return 'M' + dialPoint(0, radius).join(' ') + 'A' + radius + ' ' + radius + ' 0 ' + (share > 2/3 ? 1 : 0) + ' 1 ' + dialPoint(share, radius).join(' ');
  }
  // Sensor 1 uses AirData channel 103, the average pulse frequency in Hz.
  // Keep kmhPerHz in sync with the logger's multiplier for this channel.
  const kmhPerHz = 3.88, pulsesPerTurn = 2;
  const turnsPerSecond = speed => speed / (kmhPerHz * pulsesPerTurn);
  // Three cups on a level rotor, seen from a little above. Each cup is a solid
  // of revolution: a round lip narrowing to a blunt nose that leads the turn.
  // Its outline is the furthest reach of its slices in each screen direction.
  const orbit = {x:44, y:37, radius:22, tilt:.43};
  const cupSize = 8.8, cupLength = 11;
  const slices = Array.from({length:12}, (_,i) => {
    const s = Math.sin(i / 11 * Math.PI / 2);
    return {along:cupLength * s, radius:cupSize * (1 - s ** 2.1) ** .6};
  });
  const compass = Array.from({length:36}, (_,i) => [Math.cos(i * Math.PI / 18), Math.sin(i * Math.PI / 18)]);
  function rotor(angle, sweep = 0) {
    const {tilt} = orbit, facing = Math.sqrt(1 - tilt * tilt);
    const at = a => [orbit.x + orbit.radius * Math.cos(a), orbit.y + orbit.radius * tilt * Math.sin(a)];
    const cups = Array.from({length:3}, (_,i) => {
      const a = angle + i * Math.PI * 2 / 3, [cx, cy] = at(a);
      // The nose points along the direction of travel.
      const nx = Math.sin(a), ny = -Math.cos(a) * tilt, length = Math.hypot(nx, ny);
      const ux = nx / length, uy = ny / length, squash = Math.abs(Math.cos(a)) * facing;
      const outline = compass.map(([x,y]) => {
        const forward = x * ux + y * uy, side = y * ux - x * uy;
        const projection = Math.hypot(forward * squash, side);
        let best = -Infinity, outer;
        for (const slice of slices) {
          const far = slice.along * length * forward + projection * slice.radius;
          if (far <= best) continue;
          best = far;
          outer = slice;
        }
        const {along, radius} = outer, reach = projection * radius;
        const f = along * length + (reach ? forward * squash * squash * radius * radius / reach : 0);
        const s = reach ? side * radius * radius / reach : 0;
        return fixed(cx + f * ux - s * uy) + ' ' + fixed(cy + f * uy + s * ux);
      });
      const px = -uy * cupSize, py = ux * cupSize;
      const p = fixed(cx + px) + ' ' + fixed(cy + py), q = fixed(cx - px) + ' ' + fixed(cy - py);
      const half = 'A' + fixed(squash * cupSize) + ' ' + cupSize + ' ' + fixed(Math.atan2(uy, ux) * 180 / Math.PI) + ' 0 1 ';
      const lip = 'M' + p + half + q + half + p + 'Z';
      return {index:i, depth:Math.sin(a), arm:'M' + orbit.x + ' ' + orbit.y + 'L' + fixed(cx) + ' ' + fixed(cy),
        shell:'M' + outline.join('L') + 'Z', lip, open:Math.cos(a) > 0};
    }).sort((a,b) => a.depth - b.depth);
    // A faint wake covers the angle each cup has just swept, up to the next
    // cup. Five strokes share a start, so they fade and taper towards the tail.
    const wake = [1,2,3,4,5].map(step => sweep <= 0 ? '' : [0,1,2].map(i => {
      const from = angle + i * Math.PI * 2 / 3, reach = Math.min(sweep, Math.PI * 2 / 3) * step / 5;
      return 'M' + [0,1,2,3,4,5,6,7,8].map(k => at(from + reach * k / 8).map(fixed).join(' ')).join('L');
    }).join(''));
    return {arms:cups.map(c => c.arm).join(''), cups, wake};
  }
  function anemometer(speed, gust, angle = restAngle) {
    const peak = Math.max(speed ?? 0, gust ?? 0);
    const limit = Math.max(50, Math.ceil(peak / 50) * 50);
    const {arms, cups, wake} = rotor(angle);
    const cup = c => `<g class="anemometer-cup"${c.index ? '' : ' data-lead'}>
      <path class="cup-lip" d="${c.lip}"/><path class="cup-shell" d="${c.shell}"/>
      <path class="cup-inside" d="${c.lip}" visibility="${c.open ? 'visible' : 'hidden'}"/>
    </g>`;
    let ticks = '';
    for (let i = 1; i < 10; i++) {
      const [x1,y1] = dialPoint(i / 10, 35.6), [x2,y2] = dialPoint(i / 10, i % 2 ? 34 : 32.6);
      ticks += `<path d="M${x1} ${y1}L${x2} ${y2}" stroke-width="${i % 2 ? .8 : 1.4}" opacity="${i % 2 ? .5 : .95}"/>`;
    }
    const bar = speed > 0 ? `<path class="wind-amount" d="${dialArc(speed / limit, 38.4)}" stroke="url(#speedArc)" stroke-width="3.8" stroke-linecap="round" fill="none"/>` : '';
    const [gx, gy] = dialPoint((gust ?? 0) / limit, 38.4);
    const marker = gust === null ? '' : `<path class="gust-marker" transform="translate(${gx} ${gy})"
      d="M0-5.4 4.6 0 0 5.4-4.6 0Z" fill="var(--extra-gold)" stroke="#102739" stroke-width="1.4"/>`;
    const svg = `<defs>
      <radialGradient id="speedFace" cx=".5" cy=".4" r=".6">
        <stop stop-color="#24495b"/><stop offset=".76" stop-color="#142f43"/><stop offset="1" stop-color="#102739"/>
      </radialGradient>
      <linearGradient id="speedRim" x2=".3" y2="1">
        <stop stop-color="#a6c6d8"/><stop offset=".5" stop-color="#426479"/><stop offset="1" stop-color="#668ca2"/>
      </linearGradient>
      <linearGradient id="speedArc" gradientUnits="userSpaceOnUse" x1="8" y1="70" x2="80" y2="30">
        <stop stop-color="#3db3ab"/><stop offset="1" stop-color="#91fff0"/>
      </linearGradient>
      <radialGradient id="cupShell" cx=".34" cy=".2" r=".95">
        <stop stop-color="#fff"/><stop offset=".3" stop-color="#dcebf1"/><stop offset=".68" stop-color="#8fb2c1"/><stop offset="1" stop-color="#43687a"/>
      </radialGradient>
      <radialGradient id="cupLead" cx=".34" cy=".2" r=".95">
        <stop stop-color="#e4fffa"/><stop offset=".3" stop-color="#8df0e2"/><stop offset=".68" stop-color="#37b5ac"/><stop offset="1" stop-color="#14656b"/>
      </radialGradient>
      <linearGradient id="cupInside" x1=".15" y1="0" x2=".8" y2="1">
        <stop stop-color="#173c4b"/><stop offset=".55" stop-color="#3f7383"/><stop offset="1" stop-color="#a9cbd6"/>
      </linearGradient>
      <linearGradient id="mastSteel">
        <stop stop-color="#54788a"/><stop offset=".32" stop-color="#e9f7fd"/><stop offset=".62" stop-color="#a5c3d0"/><stop offset="1" stop-color="#46697a"/>
      </linearGradient>
      <clipPath id="speedClip"><circle cx="44" cy="44" r="41.5"/></clipPath>
    </defs>
    <circle cx="44" cy="44" r="42" fill="url(#speedFace)" stroke="url(#speedRim)"/>
    <path d="${dialArc(1, 38.4)}" stroke="#96b1c6" stroke-opacity=".24" stroke-width="3.8" stroke-linecap="round" fill="none"/>${bar}
    <g stroke="#d4e9f8" stroke-linecap="round">${ticks}</g>
    <g class="anemometer-mast" clip-path="url(#speedClip)">
      <path d="M42.3 46H45.7L46.6 90H41.4Z" fill="url(#mastSteel)"/>
      <path d="M40 38H48V50Q48 53 45.8 53.6H42.2Q40 53 40 50Z" fill="url(#mastSteel)"/>
      <path d="M40 44.6H48V47.2H40Z" fill="#1c8c88"/>
    </g>
    <g class="anemometer-blur" opacity="0" fill="none" stroke="#bff5ee">
      ${[17,14,11,8,5].map((width,i) => `<ellipse cx="${orbit.x}" cy="${orbit.y}" rx="${orbit.radius}" ry="${orbit.radius * orbit.tilt}" stroke-width="${width}" stroke-opacity="${.06 + i * .03}"/>`).join('')}
    </g>
    <g class="anemometer-wake" fill="none" stroke="#bff5ee" stroke-opacity=".07" stroke-linecap="round" stroke-linejoin="round">
      ${wake.map((d,i) => `<path d="${d}" stroke-width="${10 - 1.7 * i}"/>`).join('')}
    </g>
    <g class="anemometer-arms" stroke-linecap="round" fill="none">
      <path d="${arms}" stroke="#3c6071" stroke-width="3"/>
      <path d="${arms}" transform="translate(0 -.5)" stroke="#dff2f9" stroke-width="1.3"/>
    </g>
    ${cup(cups[0])}
    <g class="anemometer-hub">
      <path d="M39.4 35.4V38.6A4.6 2.3 0 0 0 48.6 38.6V35.4Z" fill="url(#mastSteel)"/>
      <ellipse cx="44" cy="35.4" rx="4.6" ry="2.3" fill="#e9f7fd"/>
      <ellipse cx="44" cy="35.1" rx="2.3" ry="1.1" fill="#4dd3c6"/>
    </g>
    ${cup(cups[1])}${cup(cups[2])}${marker}
    <g text-anchor="middle" font-weight="700"><text x="26.5" y="71">0</text><text x="${limit < 100 ? 60 : 58.5}" y="71">${limit}</text></g>`;
    const turns = speed > 0 ? ` Estimated average cup speed ${Math.round(turnsPerSecond(speed) * 60)} rpm.` : '';
    return {svg, limit, note: `Three-cup anemometer. Speed scale 0 to ${limit} km/h.` + turns + (gust === null ? '' : ' The gold diamond marks the peak gust.')};
  }

  function driveRotor(win, doc, graphic) {
    // A static instrument still shows speed and gust on older browsers.
    if (!win.requestAnimationFrame || !win.IntersectionObserver || !win.matchMedia) return () => {};
    const reduced = win.matchMedia('(prefers-reduced-motion: reduce)');
    // The rotor has a little inertia. It gathers and loses speed over a few
    // seconds, and coasts to a stop in a calm. The number and ring never lag.
    const settle = 1000, still = .25;
    // Three cups repeat every 120 degrees. Fade to a continuous sweep by
    // 60 degrees per displayed frame, where the direction becomes ambiguous.
    const persistence = 1 / 16, sharp = Math.PI / 8, smeared = Math.PI / 3;
    let angle = restAngle, target = null, turning = 0, visible = false, frame = null, last = null, stride = 0;
    let arms, cups, wake, ring, lastBlur;
    const moving = () => target !== null && (target > 0 || turning > 0);
    function paint() {
      const t = clamp((stride - sharp) / (smeared - sharp), 0, 1);
      const blur = fixed(t * t * (3 - 2 * t));
      if (blur !== lastBlur) {
        ring.setAttribute('opacity', blur);
        for (const part of [...arms, ...cups]) part.setAttribute('opacity', fixed(1 - blur));
        for (const trail of wake) trail.setAttribute('stroke-opacity', fixed(.07 * (1 - blur)));
        lastBlur = blur;
      }
      if (blur === 1) return;
      const shape = rotor(angle, turnsPerSecond(turning) * Math.PI * 2 * persistence);
      for (const arm of arms) arm.setAttribute('d', shape.arms);
      wake.forEach((trail, i) => trail.setAttribute('d', shape.wake[i]));
      shape.cups.forEach(({index, shell, lip, open}, i) => {
        const [edge, body, inside] = cups[i].children;
        cups[i].toggleAttribute('data-lead', index === 0);
        edge.setAttribute('d', lip);
        body.setAttribute('d', shell);
        inside.setAttribute('d', lip);
        inside.setAttribute('visibility', open ? 'visible' : 'hidden');
      });
    }
    function halt() {
      if (frame !== null) win.cancelAnimationFrame(frame);
      frame = last = null;
      // Never replay old momentum after a pause or a missing reading.
      turning = stride = 0;
    }
    function tick(now) {
      if (last === null) last = now;
      const elapsed = now - last;
      // Thirty frames a second is smooth in a light wind. A faster turn gets sixty.
      if (elapsed >= (turnsPerSecond(turning) > .5 ? 12 : 32)) {
        // Integrate the eased speed over the frame so missed frames and
        // different refresh rates cover the same angle, including spin-up.
        const change = (target - turning) * -Math.expm1(-elapsed / settle);
        turning += change;
        if (target === 0 && turning < still) {
          halt();
          paint();
          return;
        }
        const average = target - change * settle / elapsed;
        const turned = elapsed / 1000 * turnsPerSecond(average) * Math.PI * 2;
        // Cover a dropped frame immediately, then ease back to sharp cups.
        stride = turned + Math.max(0, Math.min(stride, smeared) - turned) * Math.exp(-elapsed / 150);
        angle = (angle - turned) % (Math.PI * 2);
        paint();
        last = now;
      }
      frame = win.requestAnimationFrame(tick);
    }
    function sync() {
      if (moving() && visible && !doc.hidden && !reduced.matches) {
        if (frame === null) frame = win.requestAnimationFrame(tick);
      } else halt();
      paint();
    }
    new win.IntersectionObserver(entries => {
      visible = entries[entries.length - 1].isIntersecting;
      sync();
    }).observe(graphic);
    doc.addEventListener('visibilitychange', sync);
    if (reduced.addEventListener) reduced.addEventListener('change', sync);
    else reduced.addListener(sync);
    return value => {
      target = value;
      // The SVG is replaced only when a new reading changes the instrument.
      arms = graphic.querySelectorAll('.anemometer-arms path');
      cups = graphic.querySelectorAll('.anemometer-cup');
      wake = graphic.querySelectorAll('.anemometer-wake path');
      ring = graphic.querySelector('.anemometer-blur');
      lastBlur = null;
      sync();
    };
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
      // Keep even a faint wisp above the rim, and the tallest clear of the sky.
      // Normalised path lengths let the three curls share one rise time.
      const intensity = rate / (rate + .4);
      const height = 14 + 19 * intensity, period = fixed(4.4 - 2.4 * intensity);
      vapour = `<g style="--vapour-period:${period}s" stroke="var(--extra-gold)" stroke-width="3.4" stroke-linecap="round" fill="none">`;
      for (const [x, bend] of [[34,-9], [56,10], [78,-9]]) {
        const h = height * (x === 56 ? 1 : .8);
        vapour += `<path class="pan-vapour" pathLength="100" d="M${x} 71c${bend} ${fixed(-h*.4)} ${-bend} ${fixed(-h*.6)} 0 ${fixed(-h)}"/>`;
      }
      vapour += '</g>';
    }
    const svg = `<defs>
      <linearGradient id="panSteel"><stop stop-color="#7290a4"/><stop offset=".25" stop-color="#d6e5ec"/><stop offset=".65" stop-color="#809daf"/><stop offset="1" stop-color="#466981"/></linearGradient>
      <linearGradient id="panWater" x2="0" y2="1"><stop stop-color="#266d9d"/><stop offset="1" stop-color="#65d6f3"/></linearGradient>
    </defs>${sky}
    <path d="M7 70L12 84C18 98 94 98 100 84L105 70Z" fill="url(#panSteel)"/>
    <ellipse cx="56" cy="70" rx="49" ry="11.5" fill="url(#panWater)" stroke="url(#panSteel)" stroke-width="4"/>
    <path d="M19 70q10 4 23 4m26 0q12 0 24-4" fill="none" stroke="#c6f7ff" stroke-width="2" stroke-linecap="round"/>
    ${vapour}`;
    return {svg, note: rate > 0 ? 'Longer vapour lines indicate higher estimated evaporation.' : ''};
  }

  function mount(win, doc) {
    const current = doc.getElementById('weatherData');
    if (!current || !quality) return;
    function instrument(id, name, box = '0 0 112 96') {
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
          graphic.innerHTML = `<svg viewBox="${box}" focusable="false">${svg}</svg>`;
          previous = svg;
        }
        graphic.title = note.textContent = active ? description : '';
      }
      return {detail, draw, graphic};
    }
    const wind = instrument('windSpeedVal', 'anemometer', '0 0 88 88');
    const spin = driveRotor(win, doc, wind.graphic);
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
      wind.draw(anemometer(speed, gust), speed !== null || gust !== null);
      spin(speed);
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
  return {sample, anemometer, dialPoint, turnsPerSecond, rotor, driveRotor, rain, litres, pan, mount};
});
