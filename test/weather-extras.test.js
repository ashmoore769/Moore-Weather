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

test('the three-cup anemometer keeps the speed bar and a separate peak marker', () => {
  const {anemometer} = extras;
  const steady = anemometer(25, 35);
  assert.equal(steady.svg.match(/class="anemometer-cup"/g).length, 3);
  assert.match(steady.svg, /class="anemometer-mast"/);
  assert.match(steady.svg, /class="anemometer-hub"/);
  assert.match(steady.svg, /class="wind-amount"[^>]*width="48"/);
  assert.match(steady.svg, /class="gust-marker" transform="translate\(75.2 70.5\)"/);
  assert.match(steady.note, /0 to 50 km\/h/);
  const high = anemometer(25, 80);
  assert.match(high.note, /0 to 100 km\/h/);
  assert.match(high.svg, /class="wind-amount"[^>]*width="24"/);
  assert.match(anemometer(199.9,199.9).note, /0 to 200/);
  assert.doesNotMatch(anemometer(null, 10).svg, /wind-amount/);
  assert.doesNotMatch(anemometer(8, null).svg, /gust-marker/);
  assert.match(anemometer(0,0).svg, /gust-marker/);
});

test('three equally spaced cups pass in front of and behind the hub', () => {
  for (let deg = 0; deg < 360; deg += 5) {
    const angle = deg * Math.PI / 180;
    const shape = extras.rotor(angle);
    assert.doesNotMatch(JSON.stringify(shape), /NaN|undefined|Infinity/);
    const [a,b,c] = shape.cups;
    assert.ok(a.depth <= b.depth && b.depth <= c.depth);
    assert.ok(a.depth < 0 && c.depth > 0);
    assert.ok(shape.cups.some(cup => cup.inside) && shape.cups.some(cup => !cup.inside));
  }
  assert.equal(extras.rotor(.1).arms, extras.rotor(.1 + 2*Math.PI/3).arms);
});

test('the rotor follows measured speed and suspends animation for calm, missing, hidden or reduced motion', () => {
  const path = () => ({setAttribute(key, value) {this[key] = value;}});
  const arms = [path(), path()];
  const cups = Array.from({length:3}, () => ({children:[path(), path(), path()]}));
  const graphic = {querySelectorAll:s => s.includes('arms') ? arms : cups};
  const frames = new Map();
  let sequence = 0, intersect, visibility, preference;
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
  function tick(time) {
    assert.equal(frames.size, 1);
    const [id, fn] = frames.entries().next().value;
    frames.delete(id);
    fn(time);
  }
  const spin = extras.driveRotor(win, doc, graphic);
  spin(11);
  assert.equal(frames.size, 0);
  intersect(true);
  tick(0);
  const start = arms[0].d;
  tick(20);
  assert.equal(arms[0].d, start);
  tick(50);
  assert.equal(arms[0].d, extras.rotor(.72 - Math.PI/30).arms);
  assert.equal(cups[0].children[0].d, extras.rotor(.72 - Math.PI/30).cups[0].shell);
  spin(44);
  tick(100);
  assert.equal(arms[0].d, extras.rotor(.72 - Math.PI/10).arms);
  assert.equal(arms[1].d, arms[0].d);
  for (const value of [0, null]) {
    spin(value);
    assert.equal(frames.size, 0);
    spin(11);
    assert.equal(frames.size, 1);
  }
  intersect(false);
  assert.equal(frames.size, 0);
  reduced.matches = true;
  preference();
  intersect(true);
  assert.equal(frames.size, 0);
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

test('the extras preserve graph controls and clear all active marks on failure or expiry', t => {
  t.mock.method(Date, 'now', () => now);
  const cards = {}, events = {}, ready = [], timers = new Map();
  function element() {
    return { children:[], attrs:{}, dataset:{}, classList:{add() {}},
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
