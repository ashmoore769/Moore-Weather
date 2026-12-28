'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { liveView, createController } = require('../public/solar');

const sample = { meterLocation: 'grid', inverterPowerW: 3200, loadPowerW: 1200, gridPowerW: -2000 };
const flow = (changes = {}, fresh = true) => liveView({ ...sample, ...changes }, null, fresh).flow;

test('solar flows use AC and signed grid readings, including near balance and night', () => {
  assert.deepEqual(flow(), { solar: 'producing', grid: 'export' });
  assert.deepEqual(flow({ inverterPowerW: 900, gridPowerW: 300 }), { solar: 'producing', grid: 'import' });
  for (const gridPowerW of [-75, 0, 50]) {
    assert.deepEqual(flow({ inverterPowerW: 1200 - gridPowerW, gridPowerW }), { solar: 'producing', grid: 'balanced' });
  }
  assert.deepEqual(flow({ inverterPowerW: 0, pvPowerW: 300, gridPowerW: 1200 }), { solar: 'idle', grid: 'import' });
  assert.deepEqual(flow({ inverterPowerW: 0, gridPowerW: 0, loadPowerW: 0 }), { solar: 'idle', grid: 'balanced' });
});

test('stale, incomplete or ambiguous readings cannot animate a three-way flow', () => {
  assert.equal(flow({}, false), null);
  for (const changes of [
    { meterLocation: 'load' }, { loadPowerW: null }, { gridPowerW: null }, { inverterPowerW: NaN },
    { loadPowerW: -1 }, { batterySocPercent: 60 }, { batteryPowerW: -500 }, { batteryPowerW: 900 },
    { inverterPowerW: 0 }, { gridPowerW: 5000 }
  ]) assert.equal(flow(changes), null);
});

test('the controller stops motion on expiry or outages and marks the retained observation in Brisbane time', async () => {
  const time = '2026-12-17T15:30:00.000Z';
  let now = Date.parse(time);
  const current = { ...sample, observedAt: time, collectedAt: time, receivedAt: time };
  let response = { enabled: true, status: 'fresh', current, staleAfterSeconds: 180 };
  const nodes = { homeSolar: { dataset: {} }, solarStatus: {}, solarMessage: {}, solarAcPower: {},
    solarFlows: { setAttribute(name, value) { this[name] = value; } } };
  const faults = [];
  const controller = createController({
    window: { dispatchEvent(event) { if (event.type === 'mw-fault') faults.push(event.detail); } },
    document: { getElementById: id => nodes[id], addEventListener() {}, removeEventListener() {} },
    now: () => now, setTimeout() {}, clearTimeout() {},
    fetch: async () => ({ ok: Boolean(response), json: async () => response })
  });
  controller.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(nodes.solarFlows['data-grid'], 'export');
  now += 181000;
  controller.paint();
  assert.equal(nodes.solarFlows['data-grid'], 'unknown');
  assert.equal(nodes.solarFlows['data-solar'], 'unknown');
  assert.equal(nodes.solarAcPower.textContent, '3.20 kW');
  assert.equal(nodes.solarMessage.hidden, true);
  assert.equal(nodes.solarStatus.hidden, false);
  assert.equal(nodes.solarStatus.textContent, 'STALE');
  assert.match(faults.at(-1).message, /no fresh readings.*18 Dec.*01:30.*AEST/);
  now = Date.parse(time);
  for (const outage of [null, { status: 'stale', current }, { status: 'unavailable', current }, { status: 'fresh', current: null }]) {
    response = { enabled: true, status: 'fresh', current };
    await controller.refresh();
    assert.equal(nodes.solarFlows['data-grid'], 'export');
    assert.deepEqual(faults.at(-1), { id: 'solar', message: '' });
    response = outage && { enabled: true, ...outage };
    await controller.refresh();
    assert.equal(nodes.solarFlows['data-grid'], 'unknown');
    assert.equal(nodes.solarMessage.hidden, true);
    assert.match(faults.at(-1).message, /Last reading.*AEST/);
  }
  controller.stop();
});
