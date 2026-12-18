// The numeric summaries, report times and history controls remain the source of
// truth. These small elevations use the same observations, never a second fetch.
(() => {
  'use strict';
  const water = document.getElementById('localWater');
  if (!water) return;
  const svgNS = 'http://www.w3.org/2000/svg';
  function add(parent, tag, attrs, text) {
    const node = document.createElementNS(svgNS, tag);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
    if (text) node.textContent = text;
    parent.append(node);
    return node;
  }

  function instrument(site, width) {
    const header = water.querySelector('.water-' + site + ' > header');
    return add(header, 'svg', {
      class: 'water-instrument', viewBox: '0 0 ' + width + ' 56',
      'aria-hidden': 'true', focusable: 'false'
    });
  }

  function gradient(parent, id) {
    const fill = add(parent, 'linearGradient', {id, x1: 0, y1: 0, x2: 0, y2: 1});
    add(fill, 'stop', {offset: 0, 'stop-color': 'var(--water-light)'});
    add(fill, 'stop', {offset: 1, 'stop-color': 'var(--water-deep)'});
    return 'url(#' + id + ')';
  }

  function storage(svg, site, reading, maxAge) {
    svg.replaceChildren();
    const value = reading?.value;
    if (!Number.isFinite(value) || value < 0) return;
    const delayed = reading.lastAvailable || reading.latestValueAvailable === false ||
      !Number.isFinite(reading.t) || Date.now() - reading.t > maxAge;
    svg.dataset.stale = String(Boolean(delayed));
    const id = site + 'Vessel';
    const defs = add(svg, 'defs', {});
    const fill = gradient(defs, id + 'Fill');
    const frame = {x: 4, y: 4, width: 36, height: 48, rx: 7};
    add(add(defs, 'clipPath', {id}), 'rect', frame);
    const tank = add(svg, 'g', {'clip-path': 'url(#' + id + ')'});
    add(tank, 'rect', {...frame, fill: 'var(--water-glass)'});
    if (value > 0) {
      const y = 52 - 48 * Math.min(value / 100, 1);
      const wave = Math.min(2.4, y - 4, 52 - y);
      const edge = `M4 ${y}q9 ${-wave} 18 0t18 0`;
      add(tank, 'path', {d: edge + 'V52H4Z', fill});
      add(tank, 'path', {d: edge, fill: 'none', stroke: '#fff', 'stroke-opacity': .65});
    }
    for (let step = 1; step < 10; step++) {
      const half = step === 5;
      add(tank, 'path', {d: `M4 ${4 + 4.8 * step}h${half ? 12 : 6}`,
        stroke: 100 - 10 * step <= value ? '#fff' : 'var(--muted)',
        'stroke-width': half ? 1.8 : 1, 'stroke-opacity': .86});
    }
    add(svg, 'rect', {...frame, fill: 'none', stroke: 'var(--water-site-accent)', 'stroke-opacity': .55});
    // Full supply is the top of the vessel. Preserve the reported percentage
    // above full supply and distinguish it from exactly 100% with an up arrow.
    if (value > 100) {
      add(svg, 'path', {d: 'M27 23V10m-5 5 5-5 5 5', fill: 'none', stroke: '#fff',
        'stroke-linejoin': 'round', 'stroke-linecap': 'round', 'stroke-width': 2.5});
    }
  }

  function river(svg, reading, bridge) {
    svg.replaceChildren();
    const state = document.getElementById('warwickBridge').dataset.state;
    if (!state || state === 'unavailable' || !Number.isFinite(reading?.value) ||
        !Number.isFinite(bridge?.level) || bridge.level <= 0) return;
    svg.dataset.stale = String(state === 'stale');
    // Both elevations share a gauge datum. Extend the view above the deck
    // during high water, or below zero for a negative gauge observation.
    const low = Math.min(0, reading.value);
    const high = Math.max(bridge.level, reading.value);
    const project = value => 53 - 37 * (value - low) / (high - low);
    const deck = project(bridge.level), level = project(reading.value);
    const fill = gradient(add(svg, 'defs', {}), 'warwickWater');
    const steel = 'var(--water-steel)';
    const span = add(svg, 'g', {transform: `translate(0 ${deck})`});
    add(span, 'path', {d: 'M2 -6H114M2 0H114', stroke: steel, 'stroke-width': 1.2});
    for (let i = 3; i < 116; i += 10) {
      add(span, 'path', {d: `M${i} -6V0`, stroke: steel});
    }
    for (const x of [18, 98]) {
      add(span, 'path', {d: `M${x-9} 0h18l-6 6V${55-deck}h-6V6Z`, fill: steel});
    }
    add(span, 'rect', {x: 1, y: -1, width: 114, height: 3, rx: 1, fill: steel});
    add(svg, 'rect', {x: 1, y: level, width: 114, height: 55 - level, fill, opacity: .8});
    add(svg, 'path', {d: `M1 ${level}H115`, stroke: 'var(--water-light)', 'stroke-width': 2});
    const gap = Math.abs(deck - level);
    if (gap >= 13) {
      const start = Math.min(deck, level) + 4, end = Math.max(deck, level) - 3;
      add(svg, 'path', {
        d: `M58 ${start}V${end}m-3 -3 3 3 3-3M55 ${start+3}l3-3 3 3`,
        fill: 'none', stroke: level < deck ? 'var(--water-site-accent)' : '#fff',
        'stroke-width': 1.6, 'stroke-linecap': 'round', 'stroke-linejoin': 'round'
      });
    }
    // Keep the reference attached to the deck, clear of the arrow if submerged.
    const sign = add(svg, 'g', {transform: `translate(${level < deck ? 58 : 89} ${deck-16})`});
    add(sign, 'rect', {x: -23, y: 0, width: 46, height: 14, rx: 4, fill: 'var(--surface)', stroke: 'var(--border)'});
    add(sign, 'text', {x: 0, y: 10.5, 'text-anchor': 'middle', fill: 'var(--text)',
      'font-size': 10, 'font-weight': 700}, bridge.level.toFixed(2) + ' m');
  }

  const leslie = instrument('dam', 44);
  const connolly = instrument('connolly', 44);
  const warwick = instrument('warwick', 116);
  water.classList.add('has-water-instruments');
  window.addEventListener('moore-weather-water-update', ({detail}) => {
    if (!detail?.readings) {
      for (const svg of [leslie, connolly, warwick]) svg.dataset.stale = 'true';
      return;
    }
    storage(leslie, 'leslie', detail.readings['leslie-storage'], 3 * 3600000);
    storage(connolly, 'connolly', detail.readings['connolly-storage'], 14 * 86400000);
    river(warwick, detail.readings['condamine-warwick-level'], detail.bridge);
  });
})();
