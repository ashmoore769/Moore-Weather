'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const cards = require('../public/power-cards');
const model = require('../public/power-balance');
const now = Date.parse('2026-12-28T11:11:00+10:00');
const minute = 60000;

test('trim reflects metered balance independently of the voltage warning', () => {
  const sample = { t: now, battery: 12.4, charge: 429.8, load: 68.2, panel: 14.4 };
  assert.deepEqual(cards.status(sample,true,cards.station), { net: 361.6, tone: 'surplus', headline: 'Charge surplus' });
  assert.match(cards.dial(cards.station, sample.battery,true), /Low voltage/);
  assert.doesNotMatch(cards.dial(cards.station,12.5,true), /Low voltage/);
  assert.match(cards.dial(cards.yard,12.899,true), /Low voltage/);
  assert.equal(cards.status({ ...sample, charge: 0 },true,cards.station).tone,'draw');
  assert.equal(cards.status({ ...sample, charge: sample.load },true,cards.station).headline,'Balanced');
  assert.equal(cards.status({ ...sample, charge: null },true,cards.station).net,null);
  assert.equal(cards.status(sample,false,cards.station).net,null);
  assert.equal(cards.status(null,false,cards.station).tone,'unknown');
});

test('station badge cannot promote old or partial samples to live', () => {
  const p = { battery:13.1, load:68, panel:12.8, charge:0, t:now };
  assert.equal(cards.stationState(p,false,now),'LIVE');
  assert.equal(cards.stationState(p,false,now + 91000),'DELAYED');
  assert.equal(cards.stationState(p,false,now + 181000),'STALE');
  assert.equal(cards.stationState(p,true,now),'STALE');
  assert.equal(cards.stationState(p,false,now - 91000),'CHECK');
  assert.equal(cards.stationState({ ...p, panel:null },false,now),'PARTIAL');
  assert.equal(cards.stationState(null,true,now),'OFFLINE');
});

test('voltage change selects the closest comparable observation and withholds unobserved endpoints', () => {
  const current = {t:now,battery:12.92};
  const samples = [{t:now-181*minute,battery:12.48},{t:now-180*minute,battery:13.15}];
  assert.equal(cards.drift(samples,current,2),'−0.23 V over 3 h');
  assert.equal(cards.drift([{t:now-183*minute,battery:12.6}],current,2),'');
  assert.notEqual(cards.pace(45,cards.yard.outScale),cards.pace(159,cards.yard.outScale));
});

test('narrow and wide plots handle 99 W, isolated readings, gaps and empty inputs', () => {
  const samples = [0,1,8].map((offset,i) => ({ observedAt:new Date(now-offset*minute).toISOString(),
    batteryVoltageV:13, chargingPowerW:99, controllerLoadPowerW:i===0?150.75:1.42 }));
  for (const width of [240,320,500,885]) {
    for (const data of [samples,[]]) {
      const day = model.yard(data,now);
      const result = cards.plot(cards.yard,day,day.points,width,[],now);
      assert.doesNotMatch(result.svg,/NaN|undefined|Infinity/);
      assert.doesNotMatch(cards.inspect(cards.yard,day.points,day,now-4*minute),/99\.00 W|13\.00 V/);
      if (data.length) assert.match(result.svg,/<circle/);
    }
  }
});

test('station archive currents occupy their preceding interval, battery comes from observations alone', () => {
  const t = now - 11*minute;
  const summary = model.station(['charge','load','battery'].map((id,i) => ({
    metric:{id}, intervalSeconds:3600, points:[{ t, value:[100,80,12.25][i] }]
  })),now);
  const voltage = [{ t:t-minute, battery:13.4 }];
  const read = target => cards.inspect(cards.station,voltage,summary,target);
  assert.match(read(t-minute),/13.4 V · Charge 100.0 mA · Load 80.0 mA/);
  assert.doesNotMatch(read(t),/12.25/);
  assert.doesNotMatch(read(t+minute),/100.0 mA/);
  assert.doesNotMatch(read(t-60*minute),/100.0 mA/);
  const svg = cards.plot(cards.station,summary,voltage,360,[],now).svg;
  assert.match(svg,/class="pc-charge".*?class="pc-trace" d="M[\d.]+ [\d.]+H/);
  assert.doesNotMatch(svg,/NaN|undefined|Infinity/);
});
