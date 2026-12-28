/* Controller balance in Wh, station balance in mAh. Neither measures stored charge. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.MoorePowerBalance = api;
})(typeof globalThis === 'object' ? globalThis : this, function () {
  'use strict';
  const MINUTE = 60000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
  const valid = (x, max = Infinity) => Number.isFinite(x) && x >= 0 && x <= max;
  const voltage = v => valid(v, 100) && v > 0 ? v : null;
  const paired = p => p.charge !== null && p.load !== null;

  function summary({ end, stepMs, points, input, output, covered, complete, estimated = false, minimumOnly = false }) {
    let low = null, high = null;
    for (const point of points) {
      if (point.battery === null) continue;
      if (!low || point.battery < low.battery) low = point;
      if (!minimumOnly && (!high || point.battery > high.battery)) high = point;
    }
    // Integrate before rounding. No paired intervals means no result, including at night.
    const total = sum => covered ? Number((sum / HOUR).toFixed(8)) : null;
    return { start: end - DAY, end, stepMs, points, low, high, in: total(input), out: total(output),
      net: total(input - output), coveredHours: covered / HOUR, complete, estimated };
  }

  function yardPoint(sample) {
    const t = Date.parse(sample?.observedAt);
    const battery = voltage(sample?.batteryVoltageV);
    // Use the controller's charging output. Panel-side PV watts are a different channel.
    const measured = sample?.chargingPowerW;
    const estimated = measured == null && battery !== null && valid(sample?.chargeCurrentA, 200);
    const charge = estimated ? battery * sample.chargeCurrentA : valid(measured, 20000) ? measured : null;
    const load = valid(sample?.controllerLoadPowerW, 20000) ? sample.controllerLoadPowerW : null;
    return { t: Number.isFinite(t) ? t : null, battery, charge, load, estimated };
  }

  function yard(history, end) {
    if (!Number.isSafeInteger(end)) end = Date.now();
    const samples = new Map();
    for (const sample of Array.isArray(history) ? history : []) {
      const point = yardPoint(sample);
      if (point.t !== null && point.t >= end - DAY && point.t <= end) samples.set(point.t, point);
    }
    const points = [...samples.values()].sort((a, b) => a.t - b.t);
    let input = 0, output = 0, covered = 0, estimated = false, gap = false;
    // One-minute snapshots, not interval averages. Only integrate contiguous pairs.
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1], b = points[i], dt = b.t - a.t;
      if (dt > 1.5 * MINUTE || !paired(a) || !paired(b)) { gap = true; continue; }
      input += (a.charge + b.charge) * dt / 2;
      output += (a.load + b.load) * dt / 2;
      covered += dt;
      estimated ||= a.estimated || b.estimated;
    }
    // A full 1,440-sample day spans 23h59m. Do not extrapolate either edge.
    const complete = !gap && points.length >= DAY / MINUTE && covered >= DAY - 1.5 * MINUTE;
    return summary({ end, stepMs: MINUTE, points, input, output, covered, complete, estimated });
  }

  function channel(series, id) {
    const s = series.find(row => row?.metric?.id === id);
    const battery = id === 'battery';
    if (!Array.isArray(s?.points) ||
        (s.metric.unit && s.metric.unit !== (battery ? 'V' : 'mA')) ||
        (s.metric.aggregation && s.metric.aggregation !== (battery ? 'MINIMUM' : 'AVERAGE'))) return null;
    const step = s.intervalSeconds * 1000;
    if (step !== HOUR && step !== 10 * MINUTE) return null;
    const values = new Map();
    for (const p of s.points) {
      if (!Number.isFinite(p?.t) || p.t % step || p.estimated || !valid(p.value)) continue;
      values.set(p.t, battery ? voltage(p.value) : p.value);
    }
    return { step, values };
  }

  // /api/trends can choose MEM2 or MEM3 independently per channel. If they
  // differ, compare only full, time-aligned hours, requiring all six short means.
  function mean(s, t, step) {
    if (!s) return null;
    let sum = 0;
    for (let at = t; at > t - step; at -= s.step) {
      if (!s.values.has(at)) return null;
      sum += s.values.get(at);
    }
    return sum / (step / s.step);
  }

  function station(series, end) {
    if (!Number.isSafeInteger(end)) end = Date.now();
    const data = Array.isArray(series) ? series : [];
    const charge = channel(data, 'charge'), load = channel(data, 'load'), battery = channel(data, 'battery');
    const step = Math.max(charge?.step || 0, load?.step || 0) || battery?.step || HOUR;
    end = Math.floor(end / step) * step;
    const points = [];
    let input = 0, output = 0, covered = 0;
    // An archive timestamp marks the end of a whole interval. A single
    // complete pair contributes one interval even when both neighbours are absent.
    for (let t = end - DAY + step; t <= end; t += step) {
      const p = { t, battery: battery?.values.get(t) ?? null,
        charge: mean(charge, t, step), load: mean(load, t, step), estimated: false };
      if (p.battery !== null || p.charge !== null || p.load !== null) points.push(p);
      if (!paired(p)) continue;
      input += p.charge * step;
      output += p.load * step;
      covered += step;
    }
    // CH21 records interval minima. Preserve the actual minimum timestamp,
    // including when its sampling interval is shorter than the current channels'.
    const result = summary({ end, stepMs: step, points, input, output, covered, complete: covered === DAY, minimumOnly: true });
    if (battery && battery.step < step) {
      for (const [t, value] of battery.values) {
        if (value !== null && t > result.start && t <= end && (!result.low || value < result.low.battery)) {
          result.low = { t, battery: value, charge: null, load: null, estimated: false };
        }
      }
    }
    return result;
  }
  return { yardPoint, yard, station };
});
