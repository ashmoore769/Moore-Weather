'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');

function compass() {
  const html = readFileSync(require.resolve('../public/index.html'), 'utf8');
  const direction = html.match(/function getWindDirection\(degrees\) \{[^}]+\}/)[0];
  const script = readFileSync(require.resolve('../public/instruments.js'), 'utf8');
  const nodes = {}, listeners = {};
  const element = () => ({
    children: [], append(...children) { this.children.push(...children); },
    querySelector() { return this; }, dataset: {}, style: { setProperty() {} },
    setAttribute(key, value) { this[key] = value; }, toggleAttribute(key, on) { this[key] = on; }
  });
  runInNewContext(direction + '\n' + script, {
    document: { getElementById: id => nodes[id] ??= element(), createElementNS: element, addEventListener() {} },
    window: { addEventListener: (name, listener) => { listeners[name] = listener; } },
    setTimeout() {}, clearTimeout() {}
  });
  function read(degrees, speed = 4.1, age = 0) {
    listeners['weather-reading-update']({
      reading: { values: [speed, degrees], observedAt: new Date(Date.now() - age).toISOString() }
    });
  }
  return { read, nodes };
}

test('the compass keeps all 16 sectors when small screens hide subdivisions', () => {
  const ticks = compass().nodes.windTicks.children;
  assert.equal(ticks.length, 64);
  const sectors = ticks.filter(tick => tick.class === 'sector-tick');
  assert.deepEqual(sectors.map(tick => tick.transform),
    Array.from({ length: 16 }, (_, i) => 'rotate(' + i * 22.5 + ' 44 44)'));
});

test('the wind-from bearing rotates a south-facing arrow and names both ends of the route', () => {
  const { read, nodes } = compass();
  read(0);
  assert.equal(nodes.windNeedle.style.transform, 'rotate(0deg)');
  assert.equal(nodes.windLong.textContent, 'From N to S');
  read(104.7);
  assert.equal(nodes.windNeedle.visibility, 'visible');
  assert.equal(nodes.windLong.textContent, 'From ESE to WNW');
  assert.equal(nodes.windShort.textContent, 'ESE to WNW');
  assert.equal(nodes.windFrom['aria-label'], 'From the east-south-east towards the west-north-west');
  read(270);
  assert.equal(nodes.windLong.textContent, 'From W to E');
  read(359);
  read(1);
  assert.equal(nodes.windNeedle.style.transform, 'rotate(361deg)');
  assert.equal(nodes.windLong.textContent, 'From N to S');
});

test('calm, unavailable and stale readings clear the arrow and both route labels', () => {
  const { read, nodes } = compass();
  for (const [degrees, speed, age, expected] of [
    [180, 0, 0, 'Calm'], [null, 6, 0, '—'], [90, null, 0, '—'], [90, 6, 181000, 'Last reading']
  ]) {
    read(90);
    read(degrees, speed, age);
    assert.equal(nodes.windNeedle.visibility, 'hidden');
    assert.equal(nodes.windLong.textContent, expected);
    assert.equal(nodes.windShort.textContent, expected);
    assert.equal(nodes.windFrom['aria-label'], expected);
  }
});

const motion = require('../public/wind-compass.js');

test('the downwind arc and streaks use the measured bearing, including across north', () => {
  const { read, nodes } = compass();
  const html = readFileSync(require.resolve('../public/index.html'), 'utf8');
  assert.match(html, /id="windNeedle"[^>]*>\s*<path d="M30 83\.6a42 42 0 0 0 28 0"[^>]*>\s*<g id="windVane">/);
  for (const [from, angle] of [[0,0], [90,90], [135,135], [180,180], [270,270], [359,359], [1,361], [359,359]]) {
    read(from);
    assert.equal(nodes.windNeedle.style.transform, 'rotate(' + angle + 'deg)');
    assert.equal(nodes.windDrift.style.transform, nodes.windNeedle.style.transform);
  }
  read(0, 0);
  read(135);
  assert.equal(nodes.windCompass['data-turn'], false);
  assert.equal(nodes.windLong.textContent, 'From SE to NW');
});

test('every swing reaches both five-degree limits at a varied pace averaging fifteen per minute', () => {
  let old = 0, peak = 0, low = 0, last = 0;
  const periods = [];
  for (let i = 1; i <= 18000; i++) {
    const t = i / 30, angle = motion.sway(t);
    if (old <= 0 && angle > 0 && i > 1) {
      assert.ok(peak > 4.99 && low < -4.99);
      periods.push(t - last);
      last = t;
      peak = low = 0;
    }
    old = angle;
    peak = Math.max(peak, angle);
    low = Math.min(low, angle);
    for (const shift of [-180, -1, 0, 90, 180]) {
      assert.ok(Math.abs(motion.offset(t, shift, t % 3)) <= 5);
    }
  }
  assert.ok(periods.length >= 149 && periods.length <= 150);
  assert.ok(periods.every(p => p > 3 && p < 5.5));
  assert.ok(Math.max(...periods) - Math.min(...periods) > 1);
  assert.ok(motion.offset(0, 90, .6) > 0);
  assert.ok(motion.offset(0, -90, .6) < 0);
  assert.ok(Math.abs(motion.offset(0, 180, 4)) < .001);
});

test('four subtle streaks cross downwind at a rate proportional to the wind', () => {
  assert.equal(motion.driftRate(0), 0);
  assert.equal(motion.driftRate(28), 2 * motion.driftRate(14));
  assert.ok(Math.abs(motion.driftRate(43.2) - 84) < 1e-9);
  for (const speed of [1, 14, 38, 90, 299]) {
    for (let distance = 0; distance < 500; distance += 3) {
      const paths = motion.streaks(distance, speed);
      assert.equal(paths.length, 4);
      for (const { d, opacity } of paths) {
        assert.ok(opacity >= 0 && opacity <= .34);
        if (!d) continue;
        const [x, tail, head] = d.match(/-?[\d.]+/g).map(Number);
        assert.ok(head >= tail);
        assert.ok(Math.hypot(x - 44, tail - 44) < 40.1 && Math.hypot(x - 44, head - 44) < 40.1);
      }
    }
  }
});

test('calm, missing data, hidden tabs and reduced motion stop all decorative motion', () => {
  const vane = {style:{}};
  const paths = Array.from({length:4}, () => ({setAttribute(k, v) { this[k] = v; }}));
  let frame, visible, preference, visibility, now = 0;
  const reduced = {matches:false, addEventListener(name, fn) { preference = fn; }};
  const doc = {hidden:false, addEventListener(name, fn) { visibility = fn; }};
  const win = {
    requestAnimationFrame(fn) { assert.ok(!frame); frame = fn; return 1; },
    cancelAnimationFrame() { frame = null; },
    matchMedia:() => reduced,
    IntersectionObserver:class {
      constructor(fn) { visible = on => fn([{isIntersecting:on}]); }
      observe() {}
    }
  };
  const setWind = motion.drive(win, doc, {}, vane, {children:paths});
  function tick(count) {
    for (let i = 0; i < count; i++) {
      const next = frame;
      frame = null;
      next(now += 40);
    }
  }
  function resting() {
    assert.ok(!frame);
    assert.equal(vane.style.transform, 'rotate(0deg)');
    assert.ok(paths.every(p => p.opacity === 0));
  }
  setWind(14, 0);
  resting();
  visible(true);
  tick(50);
  assert.notEqual(vane.style.transform, 'rotate(0deg)');
  assert.ok(paths.some(p => p.opacity > 0));
  setWind(14, 180);
  tick(5);
  setWind(14, 0); // Forecast refresh must not interrupt a turn.
  tick(10);
  assert.ok(Math.abs(parseFloat(vane.style.transform.slice(7))) <= 5);
  setWind(0, 0);
  resting();
  setWind(14, 0);
  tick(10);
  visible(false);
  resting();
  visible(true);
  tick(10);
  doc.hidden = true;
  visibility();
  resting();
  doc.hidden = false;
  visibility();
  tick(10);
  reduced.matches = true;
  preference();
  setWind(90, 120);
  resting();
  reduced.matches = false;
  preference();
  tick(10);
  assert.ok(paths.some(p => p.opacity > 0));
  assert.equal(motion.drive({}, doc), null);
});
