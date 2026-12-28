(function(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.MooreWindCompass = factory();
})(typeof window === 'undefined' ? globalThis : window, function() {
  'use strict';
  const fixed = n => Number(n.toFixed(2));

  // Vary the timing, not the excursion. Each cycle reaches both limits
  // without looking like a metronome or drifting off the measured course.
  const sweep = 5, period = 4;
  function sway(seconds) {
    const phase = 2 * Math.PI * seconds;
    const variation = .48 * Math.sin(phase / 11) + .20 * Math.sin(phase / 6.7);
    return sweep * Math.sin(phase / period + variation);
  }

  // A small follow-through as the bearing finishes its 0.6 s transition.
  // Leave room for the underlying sway so even a 180° shift stays within
  // five degrees of the moving reference. Repeated readings do not restart it.
  function offset(seconds, shift, sinceShift) {
    const base = sway(seconds);
    const kick = Math.max(-2.5, Math.min(2.5, shift * .055));
    const response = Math.sin(Math.PI * sinceShift / 1.2) * Math.exp(-3 * Math.max(0, sinceShift - .6));
    return base + (1 - Math.abs(base) / sweep) * kick * response;
  }

  // A north wind travels down the face before the shared bearing rotation.
  // The 84-unit diameter represents 12 m. Keep the dashes clear of the rim.
  const driftRate = kmh => kmh / 3.6 * 84 / 12;
  const lanes = [[-25,.08], [-5,.3], [6,.86], [26,.72]];
  function streaks(distance, speed) {
    return lanes.map(([lane, start]) => {
      const travelled = distance + start * 100, pass = Math.floor(travelled / 100);
      const x = lane + 3 * Math.sin(pass * 2.4 + lane), half = Math.sqrt(40 * 40 - x * x);
      const head = travelled - pass * 100 - 40, through = (head + half) / (2 * half);
      if (through <= 0 || through >= 1) return {d:'', opacity:0};
      const tail = Math.max(-half, head - 5 - Math.min(speed * .12, 10));
      return {d:'M' + fixed(44 + x) + ' ' + fixed(44 + tail) + 'V' + fixed(44 + head),
        opacity:.34 * Math.sin(through * Math.PI)};
    });
  }

  function drive(win, doc, dial, vane, drift) {
    if (!win.requestAnimationFrame || !win.IntersectionObserver || !win.matchMedia) return null;
    const reduced = win.matchMedia('(prefers-reduced-motion: reduce)');
    const paths = [...drift.children];
    let speed = 0, pace = 0, seconds = 0, distance = 0, shift = 0, changed = 0;
    let visible = false, frame = null, last = null;

    function tick(now) {
      if (last === null) last = now;
      const elapsed = now - last;
      // Save redraws in light wind, and use every 60 Hz frame for fast flow.
      if (elapsed >= (pace > 20 ? 12 : 32)) {
        const dt = Math.min(elapsed, 250) / 1000;
        last = now;
        seconds += dt;
        const ease = -Math.expm1(-seconds);
        pace += (speed - pace) * -Math.expm1(-dt);
        distance += dt * driftRate(pace);
        const degrees = offset(seconds, shift, seconds - changed);
        vane.style.transform = 'rotate(' + fixed(degrees) + 'deg)';
        streaks(distance, pace).forEach(({d, opacity}, i) => {
          if (d) paths[i].setAttribute('d', d);
          paths[i].setAttribute('opacity', fixed(opacity * ease));
        });
      }
      frame = win.requestAnimationFrame(tick);
    }

    function sync() {
      if (speed > 0 && visible && !doc.hidden && !reduced.matches) {
        if (frame === null) {
          pace = speed;
          frame = win.requestAnimationFrame(tick);
        }
      } else {
        if (frame !== null) win.cancelAnimationFrame(frame);
        frame = last = null;
        seconds = shift = changed = 0;
        vane.style.transform = 'rotate(0deg)';
        for (const path of paths) path.setAttribute('opacity', 0);
      }
    }
    new win.IntersectionObserver(entries => {
      visible = entries[entries.length - 1].isIntersecting;
      sync();
    }).observe(dial);
    doc.addEventListener('visibilitychange', sync);
    if (reduced.addEventListener) reduced.addEventListener('change', sync);
    else reduced.addListener(sync);
    return (kmh, delta) => {
      if (delta && frame !== null) {
        shift = delta;
        changed = seconds;
      }
      speed = kmh;
      sync();
    };
  }
  return {sway, offset, driftRate, streaks, drive};
});
