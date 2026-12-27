/* Current balance is a display cue. Battery voltage has its own independent colour. */
(function (root) {
  'use strict';
  const deficits = new Map();
  const HOLD_MS = 5 * 60000, MAX_GAP_MS = 3 * 60000;
  function color({ source, battery, charge, load, daylight, observedAt }) {
    const at = typeof observedAt === 'number' ? observedAt : Date.parse(observedAt);
    const usable = daylight === true && [battery, charge, load, at].every(Number.isFinite) &&
      battery > 0 && battery < 13.8 && charge >= 0 && load >= 0;
    if (!usable || charge >= load) {
      deficits.delete(source);
      return usable && charge > load ? 'var(--battery-good)' : '';
    }
    // Repainting the same sample must never turn a passing cloud into a warning.
    const previous = deficits.get(source);
    const since = previous && at >= previous.at && at - previous.at <= MAX_GAP_MS ? previous.since : at;
    deficits.set(source, { since, at });
    return at - since >= HOLD_MS ? 'var(--battery-bad)' : '';
  }
  if (typeof module === 'object' && module.exports) module.exports = { color };
  else root.MooreCharge = { color };
})(globalThis);
