/* Shared range geometry. The daily scale matches the live temperature cards. */
(() => {
  'use strict';
  const dailyScale = { start: -10, end: 60 };
  const valid = (low, high) => Number.isFinite(low) && Number.isFinite(high) && low <= high;

  function weeklyScale(days) {
    const ranges = days.filter(day => valid(day.temperature_2m_min, day.temperature_2m_max));
    if (!ranges.length) return null;
    // Always leave some room beyond both extremes, including exact multiples of five.
    return {
      start: 5 * (Math.ceil(Math.min(...ranges.map(day => day.temperature_2m_min)) / 5) - 1),
      end: 5 * (Math.floor(Math.max(...ranges.map(day => day.temperature_2m_max)) / 5) + 1)
    };
  }

  function paint(track, low, high, average, scale = dailyScale) {
    if (!track) return;
    const complete = scale && valid(low, high);
    const showAverage = complete && Number.isFinite(average) && average >= low && average <= high;
    track.toggleAttribute('data-range', !!complete);
    track.toggleAttribute('data-below', !!complete && low < scale.start);
    track.toggleAttribute('data-above', !!complete && high > scale.end);
    track.toggleAttribute('data-average', !!showAverage);
    // Clamp only the drawn positions. The original readings stay in the labels.
    function position(value) {
      const ratio = (value - scale.start) / (scale.end - scale.start);
      return Math.min(100, Math.max(0, ratio * 100)) + '%';
    }
    track.style.setProperty('--low', complete ? position(low) : '');
    track.style.setProperty('--high', complete ? position(high) : '');
    track.style.setProperty('--average', showAverage ? position(average) : '');
  }

  const api = { weeklyScale, paint };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else globalThis.MooreTemperatureRanges = api;
})();
