/* Overview shared by two instruments. Keep instantaneous observations, archive
   intervals and voltage samples separate, including while inspecting history. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./power-balance'));
  else root.MoorePowerCards = factory(root.MoorePowerBalance).mount(root, document);
})(globalThis, function (balance) {
  'use strict';
  const minute = 60000, hour = minute * 60, day = hour * 24;
  const finite = Number.isFinite;
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const fixed = (v, digits = 1) => finite(v) ? v.toFixed(digits) : '–';
  const measure = (v, unit, digits) => finite(v) ? fixed(v, digits) + ' ' + unit : '–';
  const signed = (v, unit, digits = 1) => !finite(v) ? '–' :
    (Number(fixed(Math.abs(v), digits)) === 0 ? '' : v > 0 ? '+' : '−') + measure(Math.abs(v), unit, digits);
  const format = options => new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Brisbane',
    hourCycle: 'h23', hour: '2-digit', minute: '2-digit', ...options });
  const clock = format({}), dated = format({ day: 'numeric', month: 'short' });
  const time = t => finite(t) ? clock.format(t) : '–';
  const station = { yard: false, threshold: 12.5, unit: 'mA', energy: 'mAh', digits: 1, inScale: 600, outScale: 160 };
  const yard = { yard: true, threshold: 12.9, unit: 'W', energy: 'Wh', digits: 2, inScale: 160, outScale: 220 };

  function status(p, fresh, cfg) {
    const net = fresh && finite(p?.charge) && finite(p?.load) ? Number((p.charge - p.load).toFixed(cfg.digits)) : null;
    const tone = !net ? 'unknown' : net > 0 ? 'surplus' : 'draw';
    const headline = !fresh ? (finite(p?.t) ? 'Last reading' : 'Awaiting readings')
      : net === null ? 'Partial reading' : net > 0 ? 'Charge surplus' : net === 0 ? 'Balanced'
      : p.charge === 0 ? 'Running on battery' : 'Load exceeds charge';
    return { net, tone, headline };
  }
  function stationState(p, failed, now) {
    if (!finite(p?.t)) return failed ? 'OFFLINE' : 'WAITING';
    const age = now - p.t;
    return failed ? 'STALE' : age < -90000 ? 'CHECK' : age > 180000 ? 'STALE'
      : age > 90000 ? 'DELAYED' : [p.charge, p.load, p.battery, p.panel].every(finite) ? 'LIVE' : 'PARTIAL';
  }
  function range(samples) {
    let low = null, high = null;
    for (const p of samples) {
      if (!finite(p.battery)) continue;
      if (!low || p.battery < low.battery) low = p;
      if (!high || p.battery > high.battery) high = p;
    }
    return { low, high };
  }
  function drift(samples, current, digits) {
    if (!finite(current?.battery) || !finite(current.t)) return '';
    const target = current.t - 3 * hour;
    const past = samples.reduce((best,p) => finite(p.battery) && Math.abs(target-p.t) <= minute &&
      (!best || Math.abs(target-p.t) < Math.abs(target-best.t)) ? p : best, null);
    if (!past) return '';
    const delta = current.battery - past.battery;
    return Math.abs(delta) < .005 ? 'Same voltage as 3 h ago' : signed(delta, 'V', digits) + ' over 3 h';
  }
  function pace(w, scale) {
    return (4.4 - 3.3 * Math.sqrt(clamp(w / scale, 0, 1))).toFixed(2) + 's';
  }
  function dial(cfg, voltage, fresh, low, high) {
    const fraction = v => clamp((v - 11) / 4, 0, 1);
    const point = (f, r = 51) => {
      const a = (135 + 270 * f) * Math.PI / 180;
      return [fixed(64 + Math.cos(a) * r, 2), fixed(63 + Math.sin(a) * r, 2)];
    };
    const arc = (a,b) => `M${point(a)}A51 51 0 ${b - a > 2/3 ? 1 : 0} 1 ${point(b)}`;
    const cut = fraction(cfg.threshold);
    let lines = '';
    for (const [a,b,colour] of [[0,cut-.009,'low'],[cut+.009,1,'ok']]) {
      lines += `<path class="pc-track pc-${colour}" d="${arc(a,b)}"/>`;
      if (!low || !high) continue;
      const start = Math.max(a, fraction(low.battery) - .005), end = Math.min(b, fraction(high.battery) + .005);
      if (end > start) lines += `<path class="pc-span pc-${colour}" d="${arc(start,end)}"/>`;
    }
    const available = finite(voltage), warn = available && voltage < cfg.threshold;
    const word = !available ? 'Battery' : !fresh ? 'Last' : warn ? 'Low voltage' : 'Battery';
    const [x,y] = point(fraction(available ? voltage : 11));
    return `<svg viewBox="0 0 128 116" role="img" aria-label="${word} ${available ? measure(voltage,'volts',cfg.digits) : 'unavailable'}. Low below ${cfg.threshold} volts.">
      <circle cx="64" cy="63" r="43" class="pc-face"/>${lines}
      ${available ? `<circle cx="${x}" cy="${y}" r="5.5" class="pc-dot"/>` : ''}
      <text x="64" y="46" class="pc-caption ${warn && fresh ? 'pc-low' : ''}">${word}</text>
      <text x="64" y="69" class="pc-volts">${fixed(voltage,cfg.digits)}</text>
      <text x="64" y="84">volts</text><text x="28" y="114">11</text><text x="100" y="114">15</text>
    </svg>`;
  }

  // Each station point is an interval mean over (t-step, t]. Yard points and
  // battery voltages are instantaneous. Leave missing spans and isolated dots visible.
  function trace(points, field, x, y, gap, baseline, interval = 0) {
    let paths = '', fills = '', dots = '', run = '', first, last, previous, length = 0;
    function finish() {
      if (!length) return;
      if (length === 1 && !interval) dots += `<circle cx="${last}" cy="${y(previous[field])}" r="2.2"/>`;
      else {
        paths += run;
        fills += run + `L${last} ${baseline}H${first}Z`;
      }
      previous = null; length = 0;
    }
    for (const p of points) {
      if (!finite(p[field])) { finish(); continue; }
      if (previous && p.t - previous.t > gap) finish();
      last = x(p.t);
      if (!length) { first = x(p.t - interval); run = `M${first} ${y(p[field])}`; }
      else run += interval ? `V${y(p[field])}` : `L${last} ${y(p[field])}`;
      if (interval) run += `H${last}`;
      previous = p; length++;
    }
    finish();
    return `<g class="pc-${field}">${fills ? `<path class="pc-fill" d="${fills}"/><path class="pc-trace" d="${paths}"/>` : ''}${dots}</g>`;
  }

  function plot(cfg, summary, samples, width, dark, end) {
    const start = end - day, left = 43, right = width - 6;
    const x = t => Number((left + (right - left) * (t - start) / day).toFixed(1));
    const volts = samples.map(p => p.battery).filter(finite);
    const lo = Math.floor(Math.min(cfg.threshold - .08,...volts) * 5) / 5;
    const hi = Math.ceil(Math.max(cfg.threshold + .34,...volts) * 5) / 5;
    const y = v => Number((73 - (v - lo) / (hi - lo) * 62).toFixed(1));
    const { points, stepMs } = summary;
    const scale = n => {
      const step = 10 ** Math.floor(Math.log10(n)) / 2;
      return Math.ceil(n / step) * step;
    };
    const max = scale(Math.max(cfg.yard ? 10 : 100,...points.map(p => p.charge ?? 0)));
    const out = scale(Math.max(max * .28,...points.map(p => p.load ?? 0)));
    const zero = Math.round(93 + 73 * max / (max + out));
    const chargeY = n => Number((zero - n / max * (zero - 93)).toFixed(1));
    const loadY = n => Number((zero + n / out * (166 - zero)).toFixed(1));
    const line = (n,cls='pc-grid') => `<path class="${cls}" d="M${left} ${n}H${right}"/>`;
    const label = (n,s) => `<text x="${left-6}" y="${n+3}" text-anchor="end">${s}</text>`;
    let svg = '';
    for (const [a,b] of dark) {
      if (b > start && a < end) svg += `<rect class="pc-night" x="${x(Math.max(start,a))}" y="4" width="${x(Math.min(end,b))-x(Math.max(start,a))}" height="167"/>`;
    }
    svg += line(11) + line(73) + line(y(cfg.threshold),'pc-rule') + line(93) + line(zero,'pc-zero') + line(166)
      + label(11, hi.toFixed(1)+' V') + label(73,lo.toFixed(1)) + label(93,max)
      + label(166,'−'+out) + (zero>105 && zero<154 ? label(zero,'0') : '');
    const tick = (width < 430 ? 6 : 4) * hour;
    for (let t = Math.ceil((start+10*hour)/tick)*tick-10*hour; t < end; t += tick) {
      if (x(t) > width-18) continue;
      svg += `<text x="${x(t)}" y="185" text-anchor="middle">${time(t)}</text>`;
    }
    const id = cfg.yard ? 'yardDayClip' : 'stationDayClip';
    svg += `<defs><clipPath id="${id}"><rect x="${left}" width="${right-left}" height="170"/></clipPath></defs><g clip-path="url(#${id})">`
      + trace(samples,'battery',x,y,minute*1.5,73)
      + trace(points,'charge',x,chargeY,stepMs*1.5,zero,cfg.yard ? 0 : stepMs)
      + trace(points,'load',x,loadY,stepMs*1.5,zero,cfg.yard ? 0 : stepMs)
      + '</g><path class="pc-cursor" visibility="hidden" d="M0 4V170"/>';
    return { svg, x, start, end, left, right };
  }

  const panel = '<path d="M5 10h14l2 9H3zM8 6a4 4 0 0 1 8 0M12 1v1M4 4l1 1m15-1-1 1M9 10l-1 9m7-9 1 9M5 14h14M12 19v3"/>';
  const lamp = '<path d="M9 18h6M10 21h4M8 15a6.5 6.5 0 1 1 8 0v1H8z"/>';
  const mast = '<path d="M12 8v13m-4 0h8M12 9 6 7m6 2 6-2M12 9V5M5 5a2 2 0 0 0 0 4zm14 0a2 2 0 0 1 0 4z"/>';
  const moon = '<path d="M21 14A9 9 0 0 1 10 3a9 9 0 1 0 11 11Z"/>';
  function template(cfg) {
    function node(key, icon, name) {
      return `<div class="pc-node pc-${key}"><svg viewBox="0 0 24 24" aria-hidden="true">${icon}</svg>
        <strong>–</strong><span>${name}</span><small></small></div>`;
    }
    function bar(key,name) {
      return `<div class="pc-bar pc-${key}"><span>${name}</span><i><b></b></i><strong>–</strong></div>`;
    }
    return `<div class="pc-main">
      <div class="pc-stage">
        <div class="pc-hero">
          <div><h3 class="pc-headline">Awaiting readings</h3><span class="pc-drift"></span></div>
          <div class="pc-net"><span>${cfg.yard?'Controller':'Current'} balance</span><strong class="pc-balance">–</strong></div>
        </div>
        <div class="pc-flow">
          ${node('charge',panel,'Charge')}
          <i class="pc-link pc-charge" aria-hidden="true"></i><div class="pc-dial"></div>
          <i class="pc-link pc-load" aria-hidden="true"></i>
          ${node('load',cfg.yard?lamp:mast,cfg.yard?'Controller load':'Station load')}
        </div>
        <div class="pc-context">${cfg.yard?'Excludes direct battery loads':'Logger and sensors'}</div>
      </div>
      <div class="pc-day">
        <div class="pc-row"><h3>Last 24 hours</h3><strong class="pc-total">–</strong></div>
        ${bar('charge','Charge')}${bar('load','Load')}
        <div class="pc-row pc-coverage"></div>
        <div class="pc-facts">
          <div class="pc-lowest"><span>Lowest</span><strong>–</strong><small></small></div>
          <div class="pc-highest"><span>Highest</span><strong>–</strong><small></small></div>
          <div class="pc-extra"><span>${cfg.yard?'Controller':'Panel'}</span><strong>–</strong><small>Now</small></div>
        </div>
      </div>
    </div>`;
  }
  function historyTemplate(cfg) {
    return `<div class="pc-history">
      <div class="pc-legend"><span class="pc-battery">Battery · V</span><span class="pc-charge">Charge · ${cfg.unit}</span><span class="pc-load">Load · ${cfg.unit}</span></div>
      <div class="pc-plot" role="group" tabindex="0" aria-label="24 hours of voltage, charge and load. Use arrow keys to inspect, Escape to reset.">
        <svg aria-hidden="true"></svg>
      </div>
      <div class="pc-readout" aria-live="off"></div>
    </div>`;
  }

  // Inspection never snaps a missing voltage to zero or across an outage.
  function inspect(cfg, samples, summary, t) {
    const p = samples.find(p => Math.abs(p.t - t) <= 30000);
    const flow = cfg.yard ? p : summary.points.find(s => s.t >= t && s.t - summary.stepMs < t);
    const unit = cfg.unit;
    return [dated.format(t), measure(p?.battery,'V',cfg.digits),
      'Charge ' + measure(flow?.charge,unit,cfg.digits), 'Load ' + measure(flow?.load,unit,cfg.digits)].join(' · ');
  }

  function mount(win, doc) {
    const stationEl = doc.getElementById('stationPower'), yardEl = doc.getElementById('yardPower');
    if (!stationEl || !yardEl || !balance) return;
    let dark = [], forecast;
    function card(el, cfg) {
      const view = el.querySelector('.pc-overview');
      view.innerHTML = template(cfg);
      const $ = s => el.querySelector(s);
      const details = $('.pc-diagnostics');
      $('.pc-day-chart').innerHTML = historyTemplate(cfg);
      const set = (s,value) => { const n = $(s); if (n.textContent !== value) n.textContent = value; };
      const plotBox = $('.pc-plot'), svg = $('.pc-plot svg');
      let summary, samples = [], extrema = {}, p, state, warning, pinned, drawn, width, dialKey, failed = false;
      const flowValue = n => measure(n,cfg.unit,cfg.digits);
      const energy = n => measure(n,cfg.energy,1);

      function paint() {
        const fresh = state === 'fresh';
        const live = status(p,fresh,cfg);
        const night = win.MooreWeatherDials?.daylight(forecast,Date.now())?.night;
        el.dataset.balance = live.tone;
        set('.pc-headline', live.headline);
        set('.pc-drift', !fresh ? '' : warning && live.net < 0 ? 'Daylight deficit ≥ 5 min'
          : drift(samples,p,cfg.digits) || (finite(p?.battery) ? 'Low below ' + cfg.threshold + ' V' : 'Voltage unavailable'));
        $('.pc-drift').classList.toggle('pc-warning',Boolean(fresh && warning && live.net < 0));
        set('.pc-balance', (p?.estimated && finite(live.net) ? '≈ ' : '') + signed(live.net,cfg.unit,cfg.digits));
        const mode = night && fresh && p?.charge === 0 ? 'moon' : 'panel';
        const icon = mode === 'moon' ? moon : panel;
        if ($('.pc-node.pc-charge svg').dataset.mode !== mode) {
          $('.pc-node.pc-charge svg').dataset.mode = mode;
          $('.pc-node.pc-charge svg').innerHTML = icon;
        }
        set('.pc-node.pc-charge strong', (p?.estimated ? '≈ ' : '') + flowValue(p?.charge));
        set('.pc-node.pc-load strong',flowValue(p?.load));
        set('.pc-node.pc-charge small',cfg.yard ? 'PV ' + measure(p?.pv,'W',1) : measure(p?.radiation,'W/m²',0));
        set('.pc-node.pc-load small',cfg.yard ? measure(p?.loadAmps,'A',2) : 'Logger + sensors');
        set('.pc-context',cfg.yard ? 'Excludes direct battery loads' :
          'Charge less station load' + (fresh && typeof night === 'boolean' ? (night ? ' · Night' : ' · Daylight') : ''));
        for (const [key,scale] of [['charge',cfg.inScale],['load',cfg.outScale]]) {
          const link = $('.pc-link.pc-' + key);
          const active = fresh && finite(p?.[key]) && p[key] > 0;
          link.dataset.active = String(active);
          $('.pc-node.pc-' + key).dataset.active = String(active);
          if (active) link.style.setProperty('--pace',pace(p[key],scale));
        }
        const { low, high } = extrema;
        const dialMarkup = dial(cfg,p?.battery,fresh,low,high);
        const holder = $('.pc-dial');
        if (dialKey !== dialMarkup) {
          holder.innerHTML = dialMarkup;
          dialKey = dialMarkup;
        }
        set('.pc-extra strong', cfg.yard ? measure(p?.temp,'°C',1) : measure(p?.panel,'V',1));
        set('.pc-extra small',fresh ? 'Now' : time(p?.t));
      }
      function readout(t) {
        const cursor = svg.querySelector('.pc-cursor');
        if (!drawn || !cursor) return;
        if (finite(t) && t >= drawn.start && t <= drawn.end) {
          cursor.setAttribute('visibility','visible');
          cursor.setAttribute('transform','translate(' + drawn.x(t) + ',0)');
          set('.pc-readout',inspect(cfg,samples,summary,t));
        } else {
          cursor.setAttribute('visibility','hidden');
          set('.pc-readout', 'AEST · Low below ' + cfg.threshold + ' V · ' +
            (cfg.yard ? '1 min readings' : (summary.stepMs === hour ? 'Hourly' : '10 min') + ' mean currents'));
        }
      }
      function draw() {
        if (!summary || !plotBox.clientWidth) return;
        width = Math.max(210,Math.round(plotBox.clientWidth));
        drawn = plot(cfg,summary,samples,width,dark,summary.windowEnd);
        svg.setAttribute('viewBox','0 0 ' + width + ' 190');
        svg.innerHTML = drawn.svg;
        if (pinned < drawn.start) pinned = null;
        readout(pinned);
      }
      function point(e) {
        if (!drawn) return;
        const r = plotBox.getBoundingClientRect();
        const offset = ((e.clientX - r.left) * width / r.width - drawn.left) / (drawn.right - drawn.left);
        pinned = clamp(Math.round((drawn.start + offset * day) / minute)*minute,drawn.start,drawn.end);
        readout(pinned);
      }
      plotBox.addEventListener('pointermove',point);
      plotBox.addEventListener('pointerdown',point);
      plotBox.addEventListener('pointerleave',e => { if (e.pointerType === 'mouse') readout(pinned = null); });
      plotBox.addEventListener('keydown', e => {
        if (!drawn || !['Escape','Home','End','ArrowRight','ArrowLeft'].includes(e.key)) return;
        e.preventDefault();
        const delta = (e.shiftKey ? hour : minute) * (e.key === 'ArrowRight' ? 1 : -1);
        const target = e.key === 'Escape' ? null : e.key === 'Home' ? drawn.start : e.key === 'End' ? drawn.end :
          clamp((pinned ?? drawn.end) + delta,drawn.start,drawn.end);
        readout(pinned = target);
        plotBox.setAttribute('aria-label',target === null ? '24-hour history. Arrow keys inspect readings.' : $('.pc-readout').textContent);
      });
      // A closed disclosure has no plot width. Always paint the latest readings on open.
      details.addEventListener('toggle', () => { if (details.open) draw(); });
      if (win.ResizeObserver) new win.ResizeObserver(() => {
        if (plotBox.clientWidth && Math.round(plotBox.clientWidth) !== width) draw();
      }).observe(plotBox);

      function history(data, observed) {
        failed = !Array.isArray(data);
        const now = Date.now();
        if (!failed || !summary) {
          summary = cfg.yard ? balance.yard(data,now) : balance.station(data,now);
          summary.windowEnd = now;
          samples = cfg.yard ? summary.points : (Array.isArray(observed) ? observed : [])
            .filter(s => finite(s?.t) && s.t > now-day && s.t <= now && finite(s.value) && s.value > 0 && !s.estimated)
            .map(s => ({ t:s.t,battery:s.value }));
          extrema = range(samples);
        }
        const {low,high} = extrema;
        const partial = failed || !summary.complete;
        const totals = $('.pc-total');
        totals.dataset.tone = partial || !summary.net ? 'unknown' : summary.net > 0 ? 'surplus' : 'draw';
        set('.pc-total', (summary.estimated ? '≈ ' : '') + signed(summary.net,cfg.energy) + (partial && summary.coveredHours ? ' · partial' : ''));
        const max = Math.max(summary.in,summary.out,.001);
        for (const [key,total] of [['charge',summary.in],['load',summary.out]]) {
          set('.pc-bar.pc-' + key + ' strong',energy(total));
          $('.pc-bar.pc-' + key + ' b').style.width = (finite(total) ? 100*total/max : 0) + '%';
        }
        const mins = Math.floor(summary.coveredHours * 60 + .001);
        const last = summary.points.findLast(p => finite(p.charge) && finite(p.load));
        const duration = Math.floor(mins / 60) + ' h' + (mins % 60 ? ' ' + mins % 60 + ' min' : '');
        const coverage = !summary.coveredHours ? 'No paired intervals'
          : (summary.complete ? 'Through ' : duration + ' recorded to ') + time(last?.t);
        set('.pc-coverage',(failed ? 'History delayed · ' : '') + coverage + (summary.estimated ? ' · estimated charge' : ''));
        const fallback = !low && !cfg.yard && summary.low;
        set('.pc-lowest span',fallback ? 'Interval low' : 'Lowest');
        set('.pc-lowest strong',measure((low || fallback)?.battery,'V',cfg.digits));
        set('.pc-lowest small',low ? time(low.t) + (finite(low.load) ? ' · ' + flowValue(low.load) : '')
          : fallback ? 'To ' + time(fallback.t) : '–');
        set('.pc-highest strong',measure(high?.battery,'V',cfg.digits));
        set('.pc-highest small',time(high?.t));
        paint();
        draw();
      }
      function reading(point, freshness, cue) {
        p = point; state = freshness; warning = cue === 'var(--battery-bad)';
        paint();
      }
      history([],[]);
      return { reading, history, draw, paint };
    }

    const stationView = card(stationEl,station), yardView = card(yardEl,yard);
    const badge = doc.getElementById('stationSupplyState'), age = doc.getElementById('stationSupplyAge');
    let last, cue, failed = false;
    function paintStation() {
      const now = Date.now(), state = stationState(last,failed,now);
      badge.textContent = state;
      badge.classList.toggle('solar-badge-fresh',state === 'LIVE');
      age.textContent = !finite(last?.t) ? '' : state === 'LIVE' || state === 'PARTIAL'
        ? time(last.t) + ' AEST' : dated.format(last.t);
      stationView.reading(last, state === 'LIVE' || state === 'PARTIAL' ? 'fresh' : state,cue);
    }
    win.addEventListener('weather-reading-update',event => {
      const row = event.reading;
      failed = !row;
      if (row) {
        const [battery,load,panel,charge] = row.values.slice(8,12);
        last = { t: Date.parse(row.observedAt), radiation: row.values[5], battery:battery>0?battery:null, panel:panel>=0?panel:null,
          charge:charge>=0?charge:null, load:load>=0?load:null };
        cue = doc.getElementById('chargeVal').style.color;
      }
      paintStation();
    });
    win.addEventListener('moore-weather-forecast',event => {
      forecast = event.detail;
      stationView.paint();
      yardView.paint();
    });
    win.addEventListener('moore-weather-station-trends',event => {
      const {series,stationBattery} = event.detail;
      // Shade observed intervals without irradiance. Neither controller voltage
      // nor a lack of charging establishes darkness.
      const solar = series?.find(s => s.metric?.id === 'solar');
      const step = solar?.intervalSeconds * 1000;
      dark = [10*minute,hour].includes(step) ? (solar.points || [])
        .filter(p => finite(p?.t) && p.value === 0 && !p.estimated).map(p => [p.t-step,p.t]) : [];
      stationView.history(series,stationBattery);
      yardView.draw();
    });
    win.addEventListener('moore-weather-trends-unavailable',() => stationView.history(null));
    win.setInterval(paintStation,15000);
    doc.addEventListener('visibilitychange', () => { if (!doc.hidden) paintStation(); });
    return {
      yardReading(sample,state,colour) {
        const point = balance.yardPoint(sample);
        const { pvPowerW, controllerLoadCurrentA, controllerTempC } = sample || {};
        if (state === 'fresh' && ![point.charge,point.load,point.battery].every(finite)) {
          const status = doc.getElementById('yardPowerStatus');
          status.textContent = 'PARTIAL';
          status.dataset.state = 'partial';
        }
        yardView.reading({ ...point, pv:pvPowerW, loadAmps:controllerLoadCurrentA, temp:controllerTempC },state,colour);
      },
      yardHistory: yardView.history
    };
  }
  return { mount, status, stationState, drift, dial, plot, inspect, pace, station, yard };
});
