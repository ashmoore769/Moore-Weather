'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const source = fs.readFileSync(require.resolve('../public/water-instruments.js'), 'utf8');

function mount() {
  function element(tag) {
    return {
      tag, attrs: {}, dataset: {}, children: [],
      append(child) { this.children.push(child); },
      replaceChildren() { this.children = []; },
      setAttribute(key, value) { this.attrs[key] = value; }
    };
  }
  const headers = {};
  const water = {
    querySelector(selector) { return headers[selector] = element('header'); },
    classList: {add() {}}
  };
  const bridge = {dataset: {state: 'below'}};
  let dispatch;
  vm.runInNewContext(source, {
    document: {
      getElementById(id) { return id === 'localWater' ? water : bridge; },
      createElementNS(ns, tag) { return element(tag); }
    },
    window: {addEventListener(type, listener) {
      assert.equal(type, 'moore-weather-water-update');
      dispatch = detail => listener({detail});
    }}
  });
  const svg = site => headers['.water-' + site + ' > header'].children[0];
  return {dispatch, bridge, leslie: svg('dam'), connolly: svg('connolly'), warwick: svg('warwick')};
}

test('Water instruments distinguish an empty dam, missing reading and above-full storage', () => {
  const {dispatch, leslie, connolly} = mount();
  const t = Date.now() - 4 * 3600000;
  dispatch({readings: {'leslie-storage': {value: 0, t}, 'connolly-storage': {value: 100, t}}});
  assert.equal(leslie.dataset.stale, 'true');
  assert.equal(connolly.dataset.stale, 'false');
  const tank = svg => svg.children.find(node => node.tag === 'g').children;
  const fills = svg => tank(svg).filter(node => node.attrs.fill?.startsWith('url('));
  assert.equal(fills(leslie).length, 0);
  assert.match(fills(connolly)[0].attrs.d, /^M4 4q/);
  assert.equal(connolly.children.some(node => node.tag === 'path'), false);
  dispatch({readings: {'connolly-storage': {value: 103.1, t, lastAvailable: true}}});
  assert.equal(leslie.children.length, 0);
  assert.match(fills(connolly)[0].attrs.d, /^M4 4q/);
  assert.ok(connolly.children.some(node => node.tag === 'path'));
  assert.equal(connolly.dataset.stale, 'true');
});

test('Warwick uses the supplied reference, extends the scale in high water and mutes saved data', () => {
  const {dispatch, bridge, warwick} = mount();
  const river = (value, level = 8) => dispatch({readings: {'condamine-warwick-level': {value}}, bridge: {level}});
  const surface = () => warwick.children.find(node => node.tag === 'rect').attrs.y;
  river(4);
  assert.equal(surface(), 34.5);
  assert.equal(warwick.children.at(-1).children.at(-1).textContent, '8.00 m');
  bridge.dataset.state = 'at';
  river(8);
  assert.equal(surface(), 16);
  assert.equal(warwick.children.filter(n => n.tag === 'path').length, 1);
  bridge.dataset.state = 'above';
  river(16);
  assert.equal(surface(), 16);
  assert.equal(warwick.children.find(n => n.tag === 'g').attrs.transform, 'translate(0 34.5)');
  dispatch();
  assert.equal(warwick.dataset.stale, 'true');
  bridge.dataset.state = 'stale';
  river(4);
  assert.equal(warwick.dataset.stale, 'true');
  river(4, null);
  assert.equal(warwick.children.length, 0);
  bridge.dataset.state = 'unavailable';
  river(4);
  assert.equal(warwick.children.length, 0);
});
