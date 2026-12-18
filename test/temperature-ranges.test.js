'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { paint, weeklyScale } = require('../public/temperature-ranges');

function track() {
  const flags = new Set(), values = {};
  return {
    flags, values,
    toggleAttribute(name, on) { if (on) flags.add(name); else flags.delete(name); },
    style: { setProperty(name, value) { values[name] = value; } }
  };
}

test('daily low, mean and high use the live −10 to 60 °C scale', () => {
  const bar = track();
  paint(bar, 4, 46, 25);
  assert.deepEqual(bar.values, { '--low':'20%', '--high':'80%', '--average':'50%' });
  assert.ok(bar.flags.has('data-average'));
  paint(bar, -15, 85, 25);
  assert.equal(bar.values['--low'], '0%');
  assert.equal(bar.values['--high'], '100%');
  assert.ok(bar.flags.has('data-below') && bar.flags.has('data-above'));
  paint(bar, 0, 0, 0);
  assert.ok(!bar.flags.has('data-below') && !bar.flags.has('data-above'));
  assert.ok(bar.flags.has('data-average'));
  assert.equal(bar.values['--low'], bar.values['--high']);
});

test('partial or invalid readings never produce false ranges or leave stale markers', () => {
  const bar = track();
  paint(bar, 10, 30, 22);
  for (const invalid of [null, NaN, 40, undefined]) {
    paint(bar, 10, 30, invalid);
    assert.ok(bar.flags.has('data-range') && !bar.flags.has('data-average'));
    assert.equal(bar.values['--average'], '');
    paint(bar, invalid, 30, 25);
    assert.equal(bar.flags.size, 0);
    assert.equal(bar.values['--low'], '');
    assert.equal(bar.values['--high'], '');
  }
});

test('all forecast days share the same padded scale, even with gaps and frost', () => {
  const day = (temperature_2m_min, temperature_2m_max) => ({temperature_2m_min, temperature_2m_max});
  const scale = weeklyScale([day(15, 24), day(20, 30), day(null, 67)]);
  assert.deepEqual(scale, {start:10, end:35});
  const first = track(), second = track();
  paint(first, 15, 24, null, scale);
  paint(second, 20, 30, null, scale);
  assert.equal(first.values['--low'], '20%');
  assert.equal(second.values['--low'], '40%');
  assert.equal(second.values['--high'], '80%');
  assert.deepEqual(weeklyScale([day(-1.5, 12.4)]), {start:-5, end:15});
  assert.deepEqual(weeklyScale([day(0, 0)]), {start:-5, end:5});
  assert.equal(weeklyScale([day(null, null), day(20, 10)]), null);
});
