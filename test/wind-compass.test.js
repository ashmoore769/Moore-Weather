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
    [180, 0, 0, 'Calm'], [null, 6, 0, 'Unavailable'], [90, null, 0, 'Unavailable'], [90, 6, 181000, 'Last reading']
  ]) {
    read(90);
    read(degrees, speed, age);
    assert.equal(nodes.windNeedle.visibility, 'hidden');
    assert.equal(nodes.windLong.textContent, expected);
    assert.equal(nodes.windShort.textContent, expected);
    assert.equal(nodes.windFrom['aria-label'], expected);
  }
});
