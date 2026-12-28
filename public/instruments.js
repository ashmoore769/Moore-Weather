(() => {
  'use strict';
  const byId = id => document.getElementById(id);
  const current = byId('weatherData');
  const valid = Number.isFinite;
  let latest, estimate, series = [], staleTimer, lastAngle, forecast;
  const dials = window.MooreWeatherDials?.mount();
  const directions = ['north','north-north-east','north-east','east-north-east','east','east-south-east','south-east','south-south-east',
    'south','south-south-west','south-west','west-south-west','west','west-north-west','north-west','north-north-west'];

  function shape(parent, tag, attributes, text) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
    if (text !== undefined) node.textContent = text;
    parent.append(node);
    return node;
  }
  // Keep all 16 compass sectors distinct when the smallest dial hides subdivisions.
  const windTicks = byId('windTicks');
  for (let i = 0; i < 64; i++) {
    const cardinal = i % 16 === 0, major = i % 8 === 0, sector = i % 4 === 0;
    shape(windTicks, 'line', {
      class: sector ? 'sector-tick' : i % 2 ? 'fine-tick' : 'minor-tick',
      x1:44, x2:44, y1:4.5, y2:cardinal ? 8.5 : major ? 8 : sector ? 7.5 : 6.5,
      'stroke-width':cardinal ? 1.9 : major ? 1.6 : sector ? 1.2 : .85,
      opacity:major ? 1 : sector ? .8 : .5, transform:'rotate(' + i * 360 / 64 + ' 44 44)'
    });
  }

  const dial = byId('windCompass'), needle = byId('windNeedle'), drift = byId('windDrift');
  const animateWind = window.MooreWindCompass?.drive(window, document, dial, byId('windVane'), drift);
  // Rotate by the measured wind-from bearing. At 0° the SVG already points
  // south, with its tail in the north. Take the shortest path across north.
  function wind(degrees, speed, fresh) {
    const active = fresh && valid(degrees) && valid(speed) && speed > 0;
    dial.toggleAttribute('data-inactive', !active);
    dial.toggleAttribute('data-turn', active && lastAngle !== undefined);
    needle.setAttribute('visibility', active ? 'visible' : 'hidden');
    if (active) {
      const previous = lastAngle ?? degrees;
      lastAngle = previous + ((degrees - previous) % 360 + 540) % 360 - 180;
      // Keep the downwind arc and the flow on the measured course. Only
      // the inner vane sways. Restart directly on the bearing after calm.
      needle.style.transform = drift.style.transform = 'rotate(' + lastAngle + 'deg)';
      animateWind?.(speed, lastAngle - previous);
    } else {
      lastAngle = undefined;
      animateWind?.(0, 0);
    }
    const status = !fresh ? 'Last reading' : speed === 0 ? 'Calm' : '—';
    const route = active ? getWindDirection(degrees) + ' to ' + getWindDirection(degrees + 180) : '';
    const sector = Math.round(degrees / 22.5) % 16;
    byId('windLong').textContent = active ? 'From ' + route : status;
    byId('windShort').textContent = active ? route : status;
    byId('windFrom').setAttribute('aria-label', active ?
      'From the ' + directions[sector] + ' towards the ' + directions[(sector + 8) % 16] : status);
  }

  // Only the two current temperatures and the linked feels-like value use the
  // scale palette. The historical lines retain the existing metric colours.
  function tint(id, value) {
    if (!valid(value)) return;
    byId(id).style.color = value < 0 ? '#93caff' : value < 12 ? '#a6d9ed' : value < 22 ? '#c2e2ff'
      : value < 32 ? '#ffc9c9' : value < 36 ? '#ff9999' : value < 41 ? '#ff8181' : '#ff6f74';
  }
  function temperature(id, value, observed, fresh) {
    const scale = byId(id + 'Scale'), marker = scale.querySelector('.temperature-marker');
    const label = byId(id + 'Change');
    const fit = fresh && valid(value) ? window.MooreReadingTrends?.trend(series.find(s => s.metric.id === id), observed) : null;
    const mode = fit?.direction || 'unknown';
    marker.hidden = !valid(value);
    if (valid(value)) marker.style.setProperty('--position', Math.max(0, Math.min(100, (value + 10) / 70 * 100)) + '%');
    marker.dataset.mode = label.dataset.mode = mode;
    label.textContent = !valid(value) ? '—' : !fresh ? 'Last reading' : !fit ? 'Trend pending'
      : mode === 'steady' ? 'Steady · 30 min' : (fit.change < 0 ? '−' : '+') + Math.abs(fit.change).toFixed(1) + '° in 30 min';
    const explanation = !fit ? label.textContent : mode === 'steady' ? 'Steady over 30 minutes' :
      (fit.change < 0 ? 'Cooling' : 'Warming') + ' by ' + Math.abs(fit.change).toFixed(1) + ' degrees in 30 minutes';
    label.setAttribute('aria-label', explanation);
    scale.title = explanation + (valid(value) && (value < -10 || value > 60) ? ' · Outside scale' : '');
    scale.toggleAttribute('data-missing', !valid(value));
  }

  // Keep the W/m² reading intact. Greater heat stress moves right on the
  // dial and up on the time series. Both use the same station colour bands.
  const bands = [[0,115,'#ee9992'],[115,140,'#f7bc7f'],[140,220,'#a4d9a8'],[220,400,'#67cfa1']];
  function twlColour(v) {
    return (bands.find(([,end]) => v < end) || bands.at(-1))[2];
  }
  function point(v, radius) {
    const angle = (154 + (400 - Math.min(v, 400)) * 232 / 400) * Math.PI / 180;
    return [74 + Math.cos(angle) * radius, 68 + Math.sin(angle) * radius];
  }
  const arc = byId('twlArc');
  for (const [start, end, colour] of bands) {
    shape(arc, 'path', { d:'M' + point(start,61) + ' A61 61 0 0 0 ' + point(end,61), fill:'none', stroke:colour, 'stroke-width':8 });
  }
  for (let v = 0; v <= 400; v += 10) {
    const [x1,y1] = point(v,54), [x2,y2] = point(v,v % 50 ? 51 : 48);
    shape(arc,'line',{x1,y1,x2,y2,stroke:'var(--muted)',opacity:v % 50 ? .36 : .9});
  }
  function thermal(fresh) {
    const value = fresh && valid(estimate) && estimate > 0 ? estimate : null;
    const marker = byId('twlMarker');
    byId('twlCard').hidden = estimate === undefined;
    byId('twlValue').textContent = value === null ? '—' : value.toFixed(1);
    byId('twlStatus').textContent = value === null ? 'Station estimate' : 'Estimated · current';
    marker.setAttribute('visibility', value === null ? 'hidden' : 'visible');
    if (value !== null) {
      const [x,y] = point(value,61);
      marker.setAttribute('cx',x);
      marker.setAttribute('cy',y);
    }
  }
  let thermalPoints;
  function history(points) {
    thermalPoints = points;
    const plot = byId('twlHistory'), range = byId('twlRange');
    plot.replaceChildren();
    const values = Array.isArray(points) ? points.filter(valid) : [];
    range.hidden = !values.length;
    byId('twlHistoryLabel').textContent = values.length ? '24 h · 10 min' : '—';
    byId('twlDirection').hidden = !values.length;
    if (!values.length) {
      range.textContent = '';
      plot.setAttribute('aria-label', 'Thermal work limit · no estimates');
      return;
    }
    const low = Math.min(...values), high = Math.max(...values);
    range.textContent = '24-hour estimates · ' + low.toFixed(1) + ' to ' + high.toFixed(1) + ' W/m² · ' + values.length + ' of ' + points.length + ' intervals';
    plot.setAttribute('aria-label', range.textContent + '. Higher on the chart means lower TWL and greater heat stress.');
    const width = plot.clientWidth, height = plot.clientHeight;
    if (!width || !height) return;
    plot.setAttribute('preserveAspectRatio', 'xMidYMid meet');
    plot.setAttribute('viewBox', '0 0 ' + width + ' ' + height);
    // Always include the station's inner thresholds so a small change on
    // a cool night cannot look like a full-height spike. Retain all extremes.
    const min = Math.min(low, bands[0][1]), max = Math.max(high, bands.at(-1)[0]);
    const ticks = [...new Set([low, high])].map(value => ({value, text: value.toFixed(1)}));
    const layout = WeatherChart.previewLayout(width, height, {min, max, ticks});
    const yAt = v => height - layout.y(v);
    // Keep close labels readable without moving the actual extrema. A fine
    // leader points back to the right height when the labels must separate.
    const compressed = layout.labels.some(t => Math.abs(t.lineY - t.y) > 1);
    const left = layout.left + (compressed ? 5 : 0);
    for (const label of layout.labels) {
      const y = height - label.y;
      if (compressed) shape(plot,'line',{x1:label.x+2, y1:y, x2:left-2, y2:yAt(label.value), stroke:'var(--muted)', opacity:.45});
      shape(plot, 'text', {class:'preview-tick', x:label.x, y, dy:'.34em', 'font-size':label.size}, label.text);
    }
    // Use plot coordinates so a flat line and a detached point have the same
    // colour as the gauge. Put both stops at a threshold for a crisp change.
    const gradient = shape(shape(plot,'defs',{}),'linearGradient',{
      id:'twlTrace', gradientUnits:'userSpaceOnUse', x1:0, x2:0, y1:yAt(min), y2:yAt(max)
    });
    for (const [start,end,colour] of bands) {
      for (const v of [start,end]) {
        shape(gradient,'stop',{offset:Math.min(1,Math.max(0,(v-min)/(max-min))), 'stop-color':colour});
      }
    }
    let d = '', end;
    points.forEach((v,i) => {
      if (!valid(v)) return;
      const x = left + (layout.right - left) * i / Math.max(1,points.length - 1), y = yAt(v);
      d += (valid(points[i-1]) ? 'L' : 'M') + x.toFixed(1) + ' ' + y.toFixed(1);
      if (!valid(points[i-1]) && !valid(points[i+1])) shape(plot,'circle',{cx:x,cy:y,r:1.5,fill:twlColour(v)});
      end = {cx:x,cy:y,fill:twlColour(v)};
    });
    shape(plot, 'path', {d, fill:'none', stroke:'url(#twlTrace)', 'stroke-width':2.1, 'stroke-linejoin':'round'});
    shape(plot, 'circle', {...end, r:2.4});
  }
  if (typeof ResizeObserver === 'function') {
    new ResizeObserver(() => { if (thermalPoints) history(thermalPoints); }).observe(byId('twlHistory'));
  }
  function render() {
    if (!latest) return;
    clearTimeout(staleTimer);
    const observed = Date.parse(latest.observedAt), age = Date.now() - observed;
    const fresh = !current.dataset.fetchError && age >= -90000 && age < 180000;
    if (fresh) staleTimer = setTimeout(render, 180010 - age);
    const [speed, degrees, , air] = latest.values, globe = latest.values[28];
    wind(degrees,speed,fresh);
    temperature('air',air,observed,fresh);
    temperature('globe',globe,observed,fresh);
    tint('tempVal',air);
    tint('blackGlobeTempVal',globe);
    tint('feelsLikeVal',Number.parseFloat(byId('feelsLikeVal').textContent));
    thermal(fresh);
    dials?.update(latest.values, series, observed, fresh, forecast);
  }
  window.addEventListener('weather-reading-update', event => {
    if (event.reading) {
      latest = event.reading;
      estimate = event.twl == null ? undefined : event.twl === 'unavailable' ? null : Number(event.twl);
    }
    render();
  });
  window.addEventListener('moore-weather-station-trends', event => {
    series = event.detail.series || [];
    render();
    history(event.detail.thermal);
  });
  window.addEventListener('moore-weather-trends-unavailable', () => { series = []; render(); history(null); });
  window.addEventListener('moore-weather-forecast', event => { forecast = event.detail; render(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) render(); });
  document.addEventListener('DOMContentLoaded', () => {
    // Observe the persistent dial containers, since a new sample may replace
    // their SVG paths. Pausing CSS keeps the current phase when scrolling.
    if (window.IntersectionObserver) {
      const graphics = current.querySelectorAll('.reading-dial, #evapPan');
      const visible = new Set();
      const sync = () => {
        for (const graphic of graphics) graphic.toggleAttribute('data-motion-paused', document.hidden || !visible.has(graphic));
      };
      const observer = new window.IntersectionObserver(entries => {
        for (const {target, isIntersecting} of entries) {
          if (isIntersecting) visible.add(target);
          else visible.delete(target);
        }
        sync();
      });
      for (const graphic of graphics) observer.observe(graphic);
      document.addEventListener('visibilitychange', sync);
      sync();
    }
    for (const id of ['airChange','globeChange','windFrom', ...(dials?.details || [])]) {
      const card = byId(id).closest('.history-card');
      if (card) card.setAttribute('aria-describedby', card.getAttribute('aria-describedby') + ' ' + id);
    }
  });
})();
