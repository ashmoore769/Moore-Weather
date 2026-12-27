'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const script = fs.readFileSync(path.resolve(__dirname, '../public/station-alerts.js'), 'utf8');
const settle = () => new Promise(resolve => setImmediate(resolve));

function fixture(hash = '') {
  const nodes = {}, events = {}, requests = [], mounted = [];
  const make = () => ({
    attrs: {}, dataset: {}, children: [], handlers: {}, open:false,
    classList: { toggle(name,on) { this[name] = on; } },
    setAttribute(key,value) { this.attrs[key] = value; },
    set innerHTML(value) {
      for (const [,id] of value.matchAll(/\bid="([^"]+)"/g)) nodes[id] = make();
    },
    set textContent(value) { this.children = [value]; },
    get textContent() { return this.children.map(n => typeof n === 'string' ? n : n.textContent).join(''); },
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; },
    addEventListener(type,fn) { this.handlers[type] = fn; },
    showModal() { this.open = true; }, close() { this.open = false; }
  });
  const document = {
    body: {append: el => mounted.push(el)}, hidden:false,
    getElementById: id => nodes[id], createElement: make,
    addEventListener(type,fn) { events[type] = fn; }
  };
  const replies = {
    '/api/system-health': {status:'ok', checks:{live:{status:'ok'}, history:{status:'incomplete'}}},
    '/api/alerts/history': {enabled:true,delayed:false,incomplete:true,summary:'Older gaps',feeds:[
      {label:'10-minute',delayed:false,unresolvedGaps:2,missingIntervals:4}]},
    '/api/alerts/config': {enabled:true}
  };
  const bell = nodes.stationAlertsBtn = make();
  vm.runInNewContext(script, {
    document, location:{hash}, window:{addEventListener: document.addEventListener}, AbortSignal,
    setInterval(fn,period) { assert.equal(period,60000); events.tick = fn; },
    async fetch(url) {
      requests.push(url);
      const body = replies[url];
      return {ok:!!body,json:async () => body};
    }
  });
  return {
    nodes, bell, mounted, events, requests, document, replies,
    active: () => nodes.activeAlertList.textContent,
    warning: () => bell.classList['history-warning'],
    fault: (id,message) => events['mw-fault']({detail:{id,message}}),
    poll: async () => { events.tick(); await settle(); }
  };
}

test('older gaps remain in Alerts with a neutral bell and no banner or push setup', async () => {
  const f = fixture(); await settle();
  assert.equal(f.mounted.length,1);
  assert.equal(f.mounted[0].className,'alert-dialog');
  assert.equal(f.nodes.historyStatus,undefined);
  assert.equal(f.warning(),false);
  assert.equal(f.active(),'');
  assert.equal(f.bell.textContent,'');
  assert.equal(f.nodes.historyState.textContent,'Older gaps');
  assert.match(f.nodes.historyFeedStatus.textContent,/4 missing intervals.*2 unresolved gaps/);
  assert.deepEqual(f.requests,['/api/alerts/history','/api/system-health']);
  f.document.hidden = true;
  await f.poll();
  assert.equal(f.requests.length,2);
  f.document.hidden = false;
  f.events.visibilitychange(); await settle();
  assert.equal(f.requests.length,4);
});

test('delayed history, recovery, and failed checks only change the bell and dialog', async () => {
  const f = fixture(); await settle();
  const history = f.replies['/api/alerts/history'];
  history.delayed = history.feeds[0].delayed = true;
  await f.poll();
  assert.equal(f.warning(),true);
  assert.match(f.active(),/10-minute/);
  assert.doesNotMatch(f.active(),/gaps/);
  assert.doesNotMatch(f.bell.attrs['aria-label'],/10-minute|gaps/);
  history.delayed = history.feeds[0].delayed = false;
  await f.poll();
  assert.equal(f.warning(),false);
  f.replies['/api/alerts/history'] = null;
  await f.poll();
  assert.match(f.active(),/history status is unavailable/);
  f.replies['/api/alerts/history'] = history;
  f.replies['/api/system-health'] = {};
  await f.poll();
  assert.match(f.active(),/System health is unavailable/);
  assert.equal(f.nodes.historyStatus,undefined);
});

test('only one fault per cause, technical backup details stay under system health', async () => {
  const f = fixture();
  f.replies['/api/system-health'] = {status:'degraded',checks:{
    backups:{status:'error', error:'Worker detail <b>text</b>',offsiteLastSuccess:'2026-12-20T12:49:00Z'},
    retention:{status:'waiting-for-backup'},live:{status:'stale'}}};
  await settle(); await f.poll();
  f.fault('station-clock','Station is delayed.');
  f.fault('yard','Yard Power is delayed.');
  f.fault('yard','Yard Power is delayed.');
  assert.equal(f.nodes.activeAlertList.children.length,3);
  assert.match(f.active(),/backup failed.*20 Dec.*22:49 AEST/);
  assert.doesNotMatch(f.active(),/Worker detail/);
  assert.match(f.nodes.systemHealthChecks.textContent,/Worker detail <b>text<\/b>/);
  f.fault('station-clock','');
  assert.match(f.active(),/Station readings are delayed/);
  f.replies['/api/system-health'] = {status:'ok',checks:{live:{status:'ok'}}};
  await f.poll();
  assert.equal(f.warning(),true);
  assert.equal(f.active(),'Yard Power is delayed.');
  f.fault('yard','');
  assert.equal(f.warning(),false);
});

test('a history notification opens Saved history directly without adding an on-page target', async () => {
  const f = fixture('#historyStatus'); await settle();
  assert.equal(f.mounted[0].open,true);
  assert.equal(f.nodes.savedHistory.open,true);
  assert.equal(f.requests.filter(url => url === '/api/alerts/history').length,1);
  assert.equal(f.nodes.alertEnable.hidden,true);
  f.nodes.alertClose.handlers.click();
  assert.equal(f.mounted[0].open,false);
  f.bell.handlers.click(); await settle();
  assert.equal(f.mounted[0].open,true);
  assert.equal(f.mounted[0].scrollTop,0);
});
