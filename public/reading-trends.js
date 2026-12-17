(function (root, factory) {
  'use strict';
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = factory(require('./history-chart'), require('./sensor-quality'));
  } else {
    root.MooreReadingTrends = factory(root.WeatherChart, root.WeatherQuality);
  }
})(typeof window !== 'undefined' ? window : globalThis, function (chart, quality) {
  'use strict';
  const STEP = 10 * 60000;

  // Use only measured ten-minute temperatures. The current R3 reading positions
  // the marker independently and must not be counted as another MEM3 average.
  function trend(series, observationTimeMs) {
    const id = series?.metric?.id;
    const sensor = id === 'air' ? '4' : id === 'globe' ? '58' : null;
    if (!sensor || !Number.isFinite(observationTimeMs) || series.resolution !== '10m' ||
        series.intervalSeconds !== 600 || !Array.isArray(series.points) ||
        !chart?.fittedTrend || !quality?.validSensorValue) return null;

    // The API pads the graph to the clock boundary. The collector polls every
    // ten minutes on its own schedule, so the very last bucket may be pending.
    const points = series.points.slice(-5);
    const tail = points.at(-1);
    if (tail?.value === null && !tail.estimated && tail.t === points.at(-2)?.t + STEP) points.pop();
    const samples = [...points.slice(-4)];
    if (samples.length !== 4 || !samples.every((p, i) =>
      Number.isSafeInteger(p?.t) && !p.estimated && quality.validSensorValue(p.value, sensor) &&
      (i === 0 || p.t - samples[i - 1].t === STEP))) return null;
    const age = observationTimeMs - samples[3].t;
    if (age < 0 || age >= 2 * STEP) return null;

    const fit = chart.fittedTrend({ metric: series.metric, points: samples });
    if (fit.length !== 2 || !fit.every(p => Number.isFinite(p.value))) return null;
    const change = Number((fit[1].value - fit[0].value).toFixed(2));
    const direction = change >= 0.2 ? 'warming' : change <= -0.2 ? 'cooling' : 'steady';
    return { direction, change };
  }
  return { trend };
});
