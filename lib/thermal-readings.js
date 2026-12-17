'use strict';
const { estimateTwl } = require('./thermal-work-limit');
const { parseCurrent, currentSensors } = require('../public/sensor-quality');

// Resolve the current row using the same channel identities as the UI. Leave
// the original CSV, polling work, and stored measurements completely intact.
const channels = {air:'4', globe:'58', humidity:'3', wind:'1'};
function currentEstimate(raw, profile) {
  try {
    const { values } = parseCurrent(raw);
    const sample = {};
    for (const [name, key] of Object.entries(channels)) sample[name] = values[currentSensors.indexOf(key)];
    const result = estimateTwl(sample, profile);
    return result === null ? 'unavailable' : result.toFixed(1);
  } catch {
    return 'unavailable';
  }
}

// Estimate from concurrent native averages only. This calculation is nonlinear:
// plotting these points does not reproduce a mean of instantaneous TWLs.
function thermalHistory(series, profile) {
  const sources = Object.keys(channels).map(key => series.find(s => s.metric.id === key));
  if (sources.some(s => s?.resolution !== '10m' || s.intervalSeconds !== 600)) return [];
  return sources[0].points.map(({t}, i) => {
    const sample = {};
    for (const s of sources) {
      const point = s.points[i];
      if (!point || point.t !== t || point.estimated || !Number.isFinite(point.value)) return null;
      sample[s.metric.id] = point.value;
    }
    const result = estimateTwl(sample, profile);
    return result === null ? null : Number(result.toFixed(1));
  });
}
module.exports = { currentEstimate, thermalHistory };
