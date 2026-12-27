'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { color } = require('../public/charge-display');
const { readingPresentation } = require('../public/yard-power');
const { costSplit, gridTimeline } = require('../public/solar');
const { integrateDay } = require('../lib/solar-energy');

const start = Date.parse('2026-12-25T00:00:00+10:00');
const iso = minute => new Date(start + minute * 60000).toISOString();

test('Yard outages keep the old timestamp, put diagnostics only in Alerts and clear on recovery', async () => {
  const elements = new Map(), timers = new Map(), alerts = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, { dataset: {}, style: {}, querySelectorAll: () => [],
      setAttribute() {}, replaceChildren() {}, appendChild() {} });
    return elements.get(id);
  };
  const current = { observedAt: new Date().toISOString(), batteryVoltageV: 12.7, pvPowerW: 12,
    controllerLoadCurrentA: .25, chargeCurrentA: .5 };
  let unavailable = false, status = 'fresh';
  vm.runInNewContext(fs.readFileSync(require.resolve('../public/yard-power'), 'utf8'), {
    document: { getElementById: element, createElementNS: () => element('svg') },
    window: { MooreCharge: { color }, dispatchEvent(event) {
      assert.equal(event.type, 'mw-fault');
      alerts.set(event.detail.id, event.detail.message);
    } },
    CustomEvent, AbortSignal,
    setInterval: (fn, ms) => timers.set(ms, fn),
    fetch: async () => ({ ok: !unavailable, status: unavailable ? 503 : 200,
      json: async () => ({ enabled: true, status, current, history: [] }) })
  });
  const tick = async ms => { if (ms) timers.get(ms)(); await new Promise(setImmediate); };
  await tick();
  assert.equal(element('yardPowerStatus').textContent, 'LIVE');
  assert.equal(element('yardChargeA').style.color, 'var(--battery-good)');
  status = 'stale';
  await tick(60000);
  assert.equal(element('yardPowerStatus').hidden, true);
  assert.match(element('yardPowerAge').textContent, /Last reading .*AEST/);
  assert.match(alerts.get('yard'), /no fresh readings/);
  assert.equal(element('yardChargeA').style.color, '');
  unavailable = true;
  await tick(60000);
  await tick(300000);
  assert.equal(element('yardBatteryV').textContent, '12.70');
  assert.equal(element('yardPowerSummary').hidden, true);
  assert.doesNotMatch(element('yardPowerHistoryDetail').textContent, /unavailable|failed/i);
  assert.match(alerts.get('yard-history'), /could not refresh/);
  assert.match(alerts.get('yard'), /could not refresh/);
  unavailable = false;
  status = 'fresh';
  await tick(60000);
  assert.equal(alerts.get('yard'), '');
  assert.equal(element('yardPowerStatus').hidden, false);
  assert.ok(alerts.get('yard-history'), 'a fresh sample does not certify the history endpoint');
  await tick(300000);
  assert.equal(alerts.get('yard-history'), '');
});

test('normal night draw does not mask low voltage or colour charging current', () => {
  for (let minute = 0; minute <= 8; minute++) {
    const sample = { observedAt: iso(minute), batteryVoltageV: 12.5, pvVoltageV: 0, pvPowerW: 0,
      chargeCurrentA: 0, controllerLoadCurrentA: .3 };
    const reading = readingPresentation(sample);
    assert.equal(reading.yardChargeA.color, '');
    assert.equal(reading.yardBatteryV.color, 'var(--amber)');
    assert.equal(reading.yardChargeA.text, '0.00');
    assert.match(reading.yardChargeA.title, /inverter loads are excluded/);
    assert.equal(color({ source: 'station', observedAt: sample.observedAt, battery: 12.5,
      charge: 0, load: 300, daylight: false }), '');
  }
});

test('the daylight comparison uses actual observation times and is independent per feed', () => {
  const cue = (minute, patch) => color({ source: 'station', observedAt: iso(minute), battery: 13,
    charge: 120, load: 180, daylight: true, ...patch });
  for (let minute = 0; minute < 5; minute++) assert.equal(cue(minute), '');
  assert.equal(cue(4), '', 'another repaint does not move time forward');
  assert.equal(cue(5, { source: 'yard' }), '', 'the other feed starts its own timer');
  assert.equal(cue(5), 'var(--battery-bad)');
  assert.equal(cue(6, { charge: 180 }), '');
  assert.equal(cue(7), '');
  assert.equal(cue(13), '', 'a gap cannot establish a sustained deficit');
  assert.equal(cue(14, { charge: 220 }), 'var(--battery-good)');
  for (const patch of [{ daylight: false }, { observedAt: null }, { battery: 13.8 }, { load: null }, { charge: -1 }]) {
    assert.equal(cue(15, { charge: 220, ...patch }), '');
  }
  assert.equal(readingPresentation({ observedAt: iso(15), batteryVoltageV: 13, pvPowerW: 100,
    chargeCurrentA: 1, controllerLoadCurrentA: .1 }, false).yardChargeA.color, '', 'a retained reading has no live charge cue');
});

test('the cost split handles credits, a valid zero, missing components and full-precision rounding', () => {
  assert.equal(costSplit({ importCost: .732, exportCredit: .29, supplyCost: 1.805078 }), 'Net grid $0.44\nSupply $1.81');
  assert.equal(costSplit({ importCost: .289, exportCredit: .666, supplyCost: 1.805078 }), 'Net grid −$0.38\nSupply $1.81');
  assert.equal(costSplit({ importCost: 0, exportCredit: 0, supplyCost: 1.805078 }), 'Net grid $0.00\nSupply $1.81');
  assert.equal(costSplit({ importCost: null, exportCredit: 0, supplyCost: 1.805078 }), '–');
});

test('recorded grid windows follow actual cost integration across midnight, missing meters and outages', () => {
  const sample = (minute, gridPowerW = 1000) => ({ observedAt: iso(minute), gridPowerW,
    inverterPowerW: 500, loadPowerW: minute === 2 ? null : 1500 });
  const samples = [sample(-1), sample(1), sample(2), sample(3, null), sample(4), sample(5),
    sample(9), sample(10), sample(12)];
  const now = start + 11 * 60000;
  const archived = integrateDay(samples, start);
  const { gridIntervals, ...summary } = integrateDay(samples, start, now);
  assert.ok(!Object.hasOwn(archived, 'gridIntervals'), 'completed days do not persist live chart data');
  assert.equal(summary.netCost, integrateDay(samples.slice(0,-1), start).netCost, 'later samples cannot change the current cost');
  assert.deepEqual(gridIntervals, [[0, 120], [240, 300], [540, 600]]);
  assert.equal(summary.coverageSeconds.grid, 240);
  assert.equal(summary.coveredSeconds, 180, 'missing house power does not hide recorded grid usage');
  const markup = gridTimeline({ ...summary, gridIntervals });
  assert.match(markup, /00:00–00:11 AEST/);
  assert.match(markup, /36% recorded/);
  assert.match(markup, /viewBox="0 0 660 1"/);
  assert.equal(markup.match(/<rect /g).length, 3);
  assert.equal(gridTimeline(summary), '', 'no invented coverage for a legacy summary');
  for (const invalid of [[[0, 60]], [[0, 120], [80, 200]], [[600, 840]], [[0, '240']]]) {
    assert.equal(gridTimeline({ ...summary, gridIntervals: invalid }), '', 'invalid windows cannot appear on the bar');
  }
});
