'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const quality = require('../public/sensor-quality');
const extras = require('../public/weather-extras');
const now = Date.parse('2026-12-27T09:05:00+10:00');

function reading(fields = {}, age = 0) {
  const values = Array(quality.currentSensors.length).fill(null);
  for (const [key, value] of Object.entries(fields)) values[quality.currentSensors.indexOf(key)] = value;
  return {values, observedAt:new Date(now-age).toISOString()};
}

test('the extra instruments use the current gust, total since 9 am and hourly rate channels', () => {
  const row = reading({1:5.6, 25:17.3, 26:4.2, 5:.2, 30:7.8, 31:-.003, 33:4.15});
  const original = structuredClone(row);
  assert.deepEqual(extras.sample(row, now), {speed:5.6, gust:17.3, minute:.2, total:7.8, rate:-.003, remaining:180000});
  assert.deepEqual(original, row);
  const invalid = reading({1:-1, 25:0, 5:NaN, 30:-.2, 31:Infinity});
  assert.deepEqual(extras.sample(invalid, now), {speed:null, gust:0, minute:null, total:null, rate:null, remaining:180000});
});

test('stale, failed and future observations cannot drive the instruments', () => {
  for (const r of [null, {}, {observedAt:'bad',values:[]}, reading({},180000), reading({},-90001)]) {
    assert.equal(extras.sample(r,now), null);
  }
  assert.equal(extras.sample(reading({},179999),now).remaining, 1);
  assert.equal(extras.sample(reading({},-90000),now).remaining, 270000);
});

test('the speed ring and the separate peak marker share one scale', () => {
  const {anemometer, dialPoint} = extras;
  const end = svg => svg.match(/class="wind-amount" d="[^"]*?(-?[\d.]+) (-?[\d.]+)"/).slice(1).map(Number);
  const marker = svg => svg.match(/class="gust-marker" transform="translate\((-?[\d.]+) (-?[\d.]+)\)"/).slice(1).map(Number);
  const steady = anemometer(25, 35);
  assert.equal(steady.svg.match(/class="anemometer-cup"/g).length, 3);
  assert.match(steady.svg, /class="anemometer-mast"/);
  assert.match(steady.svg, /class="anemometer-hub"/);
  assert.deepEqual(end(steady.svg), dialPoint(.5, 38.4));
  assert.deepEqual(marker(steady.svg), dialPoint(.7, 38.4));
  assert.match(steady.note, /0 to 50 km\/h/);
  assert.match(steady.note, /193 rpm/);
  assert.match(steady.svg, /class="anemometer-blur" opacity="0"/);
  assert.equal(extras.turnsPerSecond(7.76), 1);
  assert.doesNotMatch(anemometer(0, 5).note + anemometer(null, 5).note, /rpm/);
  const high = anemometer(25, 80);
  assert.match(high.note, /0 to 100 km\/h/);
  assert.deepEqual(end(high.svg), dialPoint(.25, 38.4));
  assert.match(anemometer(199.9,199.9).note, /0 to 200/);
  // Half scale is straight up. Calm and full scale sit level, either side of the mast.
  assert.deepEqual(dialPoint(.5, 38.4), [44, 5.6]);
  assert.equal(dialPoint(0, 38.4)[1], dialPoint(1, 38.4)[1]);
  assert.equal(dialPoint(0, 38.4)[0] + dialPoint(1, 38.4)[0], 88);
  assert.doesNotMatch(anemometer(null, 10).svg, /wind-amount/);
  assert.doesNotMatch(anemometer(0, 10).svg, /wind-amount/);
  assert.doesNotMatch(anemometer(8, null).svg, /gust-marker/);
  assert.match(anemometer(0,0).svg, /gust-marker/);
});

test('three equally spaced cups stay on the dial and pass in front of and behind the hub', () => {
  for (let deg = 0; deg < 360; deg += 5) {
    const angle = deg * Math.PI / 180;
    const shape = extras.rotor(angle, 1);
    assert.doesNotMatch(JSON.stringify(shape), /NaN|undefined|Infinity/);
    const [a,b,c] = shape.cups;
    assert.ok(a.depth <= b.depth && b.depth <= c.depth);
    assert.ok(a.depth < 0 && c.depth > 0);
    assert.ok(shape.cups.some(cup => cup.open) && shape.cups.some(cup => !cup.open));
    assert.deepEqual(shape.cups.map(cup => cup.index).sort(), [0,1,2]);
    // Clear of the ticks, which reach in to 32.6 from the centre.
    for (const cup of shape.cups) {
      for (const [,x,y] of cup.shell.matchAll(/(-?[\d.]+) (-?[\d.]+)/g)) {
        assert.ok(Math.hypot(x - 44, y - 44) < 32.6, 'cup outline leaves the dial at ' + deg);
      }
    }
  }
  assert.ok(extras.rotor(.1).wake.every(d => d === ''));
});

test('the closed nose of every cup leads the turn', () => {
  for (let deg = 0; deg < 360; deg += 10) {
    const angle = deg * Math.PI / 180, step = .01;
    const now = extras.rotor(angle), next = extras.rotor(angle - step);
    for (const cup of now.cups) {
      const centre = d => d.match(/L(-?[\d.]+) (-?[\d.]+)$/).slice(1).map(Number);
      const [x,y] = centre(cup.arm), [nx,ny] = centre(next.cups.find(c => c.index === cup.index).arm);
      const points = [...cup.shell.matchAll(/(-?[\d.]+) (-?[\d.]+)/g)].map(m => [m[1] - x, m[2] - y]);
      const reach = sign => Math.max(...points.map(p => sign * (p[0] * (nx - x) + p[1] * (ny - y))));
      assert.ok(reach(1) >= reach(-1) - 1e-6);
    }
  }
});

test('the rotor gathers speed, coasts to a stop, and suspends for missing, hidden or reduced motion', () => {
  const path = () => ({setAttribute(key, value) {this[key] = value;}});
  const arms = [path(), path()], wake = Array.from({length:5}, path);
  const cups = Array.from({length:3}, () => ({...path(), children:[path(), path(), path()], toggleAttribute(key, on) {this[key] = on;}}));
  const ring = path();
  const graphic = {querySelector:s => s === '.anemometer-blur' ? ring : null,
    querySelectorAll:s => s.includes('arms') ? arms : s.includes('wake') ? wake : cups};
  const frames = new Map();
  let sequence = 0, clock = 0, intersect, visibility, preference;
  const reduced = {matches:false, addEventListener(name, fn) {preference = fn;}};
  const doc = {hidden:false, addEventListener(name, fn) {visibility = fn;}};
  const win = {
    matchMedia:() => reduced,
    IntersectionObserver:class {
      constructor(fn) {intersect = visible => fn([{isIntersecting:visible}]);}
      observe(el) {assert.equal(el, graphic);}
    },
    requestAnimationFrame(fn) {frames.set(++sequence, fn); return sequence;},
    cancelAnimationFrame(id) {frames.delete(id);}
  };
  function tick(ms) {
    assert.equal(frames.size, 1);
    const [id, fn] = frames.entries().next().value;
    frames.delete(id);
    fn(clock += ms);
  }
  const wakeLength = () => wake[4].d.length && Math.hypot(...[0,1].map(i => {
    const n = wake[4].d.match(/-?[\d.]+/g).map(Number);
    return n[16 + i] - n[i];
  }));
  const spin = extras.driveRotor(win, doc, graphic);
  spin(11);
  assert.equal(frames.size, 0);
  assert.equal(arms[0].d, extras.rotor(.72).arms);
  intersect(true);
  tick(0);
  const start = arms[0].d;
  tick(20);
  assert.equal(arms[0].d, start, 'a slow rotor is drawn at most thirty times a second');
  tick(30);
  assert.notEqual(arms[0].d, start);
  assert.equal(arms[1].d, arms[0].d);
  const early = wakeLength();
  for (let i = 0; i < 200; i++) tick(50);
  assert.ok(wakeLength() > early, 'the wake lengthens as the rotor gathers speed');
  assert.equal(cups.filter(cup => cup['data-lead']).length, 1);
  // The cups turn at the sensor's rate: two pulses a turn, 3.88 km/h for one pulse a second.
  const lead = () => {
    const [x,y] = arms[0].d.split('M').slice(1)[cups.findIndex(cup => cup['data-lead'])].split('L')[1].split(' ').map(Number);
    return Math.atan2((y - 37) / .43, x - 44);
  };
  const turnsOver = (seconds, fps = 60) => {
    let turned = 0, from = lead();
    for (let i = 0; i < seconds * fps; i++) {
      tick(1000 / fps);
      const to = lead();
      turned += (from - to + 3 * Math.PI) % (2 * Math.PI) - Math.PI;
      from = to;
    }
    return turned / (2 * Math.PI);
  };
  for (const [speed, turns] of [[7.76, 10], [15.52, 20], [38.8, 50]]) {
    spin(speed);
    turnsOver(12);
    assert.ok(Math.abs(turnsOver(10) - turns) < .02, speed + ' km/h');
  }
  // Same speed, different refresh rate. At 40 km/h the cups move about
  // 31 degrees per frame at 60 Hz, but over 60 degrees at 30 Hz.
  spin(40);
  turnsOver(8);
  assert.ok(ring.opacity > 0 && ring.opacity < 1);
  assert.ok(cups[0].opacity > 0);
  tick(1000 / 30);
  assert.equal(ring.opacity, 1);
  assert.ok([...cups, ...arms].every(part => part.opacity === 0));
  assert.ok(wake.every(trail => trail['stroke-opacity'] === 0));
  turnsOver(2, 30);
  assert.equal(ring.opacity, 1);
  turnsOver(2);
  assert.ok(cups[0].opacity > 0);
  assert.ok(Math.abs(turnsOver(1) - 40 / 7.76) < .002);
  spin(90);
  turnsOver(5);
  assert.equal(ring.opacity, 1);
  spin(null);
  assert.equal(ring.opacity, 0);
  assert.equal(cups[0].opacity, 1);
  spin(11);
  turnsOver(12, 30);
  assert.equal(cups[0].opacity, 1);
  assert.ok(Math.abs(turnsOver(1, 30) - 11 / 7.76) < .002);
  // Calm: it coasts, then stops drawing altogether, without jumping back.
  spin(0);
  assert.equal(frames.size, 1);
  let coasting = 0, last;
  while (frames.size && coasting < 400) { last = arms[0].d; tick(50); coasting++; }
  assert.equal(frames.size, 0);
  assert.ok(coasting * 50 > 1000 && coasting * 50 < 8000, 'coasts for ' + coasting * 50 + ' ms');
  assert.equal(arms[0].d, last);
  assert.ok(wake.every(trail => trail.d === ''));
  spin(0);
  assert.equal(frames.size, 0);
  // A missing reading is not a calm.
  spin(11);
  assert.equal(frames.size, 1);
  spin(null);
  assert.equal(frames.size, 0);
  assert.ok(wake.every(trail => trail.d === ''));
  spin(11);
  assert.equal(frames.size, 1);
  tick(0);
  tick(100);
  assert.ok(wakeLength() > 0);
  intersect(false);
  spin(0);
  clock += 120000;
  intersect(true);
  assert.equal(frames.size, 0, 'do not replay old wind when returning to calm');
  assert.ok(wake.every(trail => trail.d === ''));
  spin(11);
  intersect(false);
  assert.equal(frames.size, 0);
  reduced.matches = true;
  preference();
  intersect(true);
  assert.equal(frames.size, 0);
  assert.ok(wake.every(trail => trail.d === ''));
  reduced.matches = false;
  preference();
  assert.equal(frames.size, 1);
  doc.hidden = true;
  visibility();
  assert.equal(frames.size, 0);
  doc.hidden = false;
  visibility();
  assert.equal(frames.size, 1);
  reduced.matches = true;
  preference();
  assert.equal(frames.size, 0);
});

test('the gauge scales to rainfall while only the last minute controls drops', () => {
  const {rain} = extras;
  assert.doesNotMatch(rain(0,0).svg, /rain-amount|rain-drop/);
  assert.doesNotMatch(rain(3.2,0).svg, /rain-drop/);
  assert.match(rain(2.5,0).svg, /class="rain-amount">\s*<path d="M13 56H62/);
  assert.match(rain(25,null).svg, /class="rain-amount">\s*<path d="M13 28H62/);
  assert.match(rain(0,.2).svg, /rain-drop/);
  assert.doesNotMatch(rain(null,.2).svg, /rain-amount/);
  assert.match(rain(225,9.9).note, /0 to 500/);
  assert.match(rain(521,0).note, /0 to 600/);
  assert.equal(rain(2,0).svg.match(/class="rain-marks"[^>]*>(.*?)<\/g>/)[1].match(/<path /g).length, 11);
});

test('the pan keeps signed estimates, including evaporation after sunset', () => {
  assert.equal(extras.litres(.123), '1.23 L/h');
  assert.equal(extras.litres(-.003), '−0.03 L/h');
  assert.equal(extras.litres(-.0004), '−0.004 L/h');
  assert.equal(extras.litres(0), '0.00 L/h');
  assert.equal(extras.litres(null), '—');
  assert.match(extras.pan(.4, true).svg, /pan-moon/);
  assert.match(extras.pan(.4, true).svg, /pan-vapour/);
  assert.match(extras.pan(0, false).svg, /pan-sun/);
  assert.doesNotMatch(extras.pan(-.003, true).svg, /pan-vapour/);
  assert.doesNotMatch(extras.pan(0, false).svg, /pan-vapour/);
  assert.doesNotMatch(extras.pan(.199, undefined).svg, /pan-sun|pan-moon/);
  assert.doesNotMatch(extras.pan(null, true).svg, /pan-sun|pan-moon|pan-vapour/);
});

test('higher positive evaporation gives longer, faster wisps, clear of the sun and moon', () => {
  let lastHeight = 0, lastPeriod = Infinity;
  for (const rate of [.001, .1, .4, 1, 3, 1000]) {
    const {svg} = extras.pan(rate, false);
    const period = Number(svg.match(/--vapour-period:([\d.]+)s/)[1]);
    assert.ok(period < lastPeriod && period >= 2);
    const wisps = [...svg.matchAll(/class="pan-vapour" pathLength="100" d="M\d+ (\d+)c[^"]+? -([\d.]+)"/g)];
    assert.equal(wisps.length, 3);
    for (const [, base, height] of wisps) assert.ok(base - height >= 38 && base - height < 60);
    assert.ok(Number(wisps[1][2]) > lastHeight);
    lastPeriod = period;
    lastHeight = Number(wisps[1][2]);
  }
});

test('the extras preserve graph controls and clear all active marks on failure or expiry', t => {
  t.mock.method(Date, 'now', () => now);
  const cards = {}, events = {}, ready = [], timers = new Map();
  function element() {
    return { children:[], attrs:{}, dataset:{}, classList:{add() {}}, draws:0,
      set innerHTML(value) {this.html = value; this.draws++;}, get innerHTML() {return this.html;},
      getAttribute(k) {return this.attrs[k];}, setAttribute(k,v) {this.attrs[k] = v;},
      toggleAttribute(k,on) {this.attrs[k] = on;}, append(...nodes) {this.children.push(...nodes);},
      replaceChildren(...nodes) {this.children = nodes;} };
  }
  for (const id of ['windSpeedVal','rainSince9Val','evapRateVal']) {
    const card = element(), detail = element();
    card.setAttribute('aria-describedby', id + ' ' + id + 'Unit');
    card.closest = () => card;
    card.querySelector = () => detail;
    card.detail = detail;
    cards[id] = card;
  }
  cards.weatherData = element();
  const doc = {getElementById:id => cards[id], createElement:element,
    addEventListener(name, fn) { if (name === 'DOMContentLoaded') ready.push(fn); }};
  const win = {addEventListener(name,fn) {events[name] = fn;},
    clearTimeout(id) {timers.delete(id);}, setTimeout(fn,delay) {timers.set(fn,delay); return fn;}};
  extras.mount(win,doc);
  ready.forEach(fn => fn());
  assert.equal(cards.windSpeedVal.attrs['aria-describedby'], 'windSpeedVal windSpeedValUnit anemometerDetail anemometerNote');
  const wind = cards.windSpeedVal.children[0], rain = cards.rainSince9Val.children[0], pan = cards.evapRateVal.children[0];
  const row = reading({1:8,25:21,5:.2,30:3.4,31:.21});
  const update = events['weather-reading-update'];
  update({reading:row});
  assert.match(wind.innerHTML, /gust-marker/);
  assert.match(rain.innerHTML, /rain-drop/);
  assert.match(pan.innerHTML, /pan-vapour/);
  const draws = pan.draws;
  update({reading:row});
  events['moore-weather-forecast']({detail:null});
  assert.equal(pan.draws, draws, 'unchanged readings keep the current animation phase');
  const [volume, area] = cards.evapRateVal.detail.children;
  assert.equal(volume.textContent, '2.10 L/h');
  assert.equal(cards.evapRateVal.detail.attrs['aria-label'], 'Estimated 2.10 L/h per 10 square metres');
  assert.equal(area.textContent, 'per 10 m²');
  assert.equal(area.hidden, false);
  function checkInactive() {
    assert.equal(timers.size,0);
    assert.doesNotMatch(wind.innerHTML + rain.innerHTML + pan.innerHTML, /wind-amount|gust-marker|rain-drop|rain-amount|pan-vapour|NaN|undefined/);
    assert.equal(volume.textContent,'—');
    assert.equal(area.hidden,true);
    assert.equal(wind.attrs['data-muted'], true);
  }
  update({});
  checkInactive();
  update({reading:row});
  events['moore-weather-forecast']({detail:null});
  assert.equal(timers.size,1);
  Date.now.mock.mockImplementation(() => now + 180010);
  [...timers.keys()][0]();
  checkInactive();
});
