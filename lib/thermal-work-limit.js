'use strict';

// Indicative thermal work limit (W/m²). A display estimate only.
// Heat balance background: Brake & Bates, doi:10.1080/104732202753438261.
// Psychrometric equations: D. Brake (2002), Curtin thesis, Appendix C.
// The response curves are model-specific. Never substitute a missing input.
const KELVIN = 273.15;
const TOLERANCE = 0.1;

// Profiles contain numbers only. Reject partial or unknown configurations.
function validProfile(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return false;
  const curves = { skin: 3, conductance: 4, sweat: 4, vapour: 4 };
  const parameters = ['sweatMin', 'sweatMax', 'clo', 'permeability', 'posture', 'pressureKpa'];
  if (Object.keys(p).length !== parameters.length + Object.keys(curves).length ||
      !parameters.every(key => Object.hasOwn(p, key) && Number.isFinite(p[key]))) return false;
  for (const [key, width] of Object.entries(curves)) {
    if (!Object.hasOwn(p, key) || !Array.isArray(p[key]) || p[key].length !== width ||
        !Array.from(p[key]).every(Number.isFinite)) return false;
  }
  const [a, b, c] = p.skin;
  const [scale, exponent, offset, depression] = p.vapour;
  const response = ([base, amplitude, slope, centre]) =>
    base > 0 && amplitude > 0 && amplitude <= base && slope > 0 && centre > 30 && centre < 45;
  return a > 30 && a < 39 && b < 0 && c < 0 &&
    response(p.sweat) && response(p.conductance) &&
    scale > 0 && exponent > 0 && offset > 40 && depression > 0 &&
    p.sweatMin >= 0 && p.sweatMin < p.sweatMax && p.sweatMax <= 3 &&
    p.clo >= 0 && p.clo <= 3 && p.permeability > 0 && p.permeability <= 1 &&
    p.posture > 0 && p.posture <= 1 && p.pressureKpa >= 85 && p.pressureKpa <= 110;
}

function configuredProfile() {
  const raw = process.env.TWL_PROFILE;
  if (!raw || raw.length > 2048) return null;
  try { return JSON.parse(raw); }
  catch { return null; }
}

function responseAt(t, [base, amplitude, slope, centre]) {
  return base + amplitude * Math.tanh(slope * (t - centre));
}

// Solve the moist-air enthalpy balance, with pressure in kPa.
function wetBulb(air, humidity, pressure) {
  const saturation = t => 0.6105 * Math.exp(17.27 * t / (237.3 + t));
  const vapour = t => 2500.83 + t * (1.8375 - t * (0.000194 + 0.00000662 * t));
  const liquid = t => 0.03 + t * (4.2508 + t * (0.0000063 * t - 0.000727));
  const ratio = p => (18.016 / 28.9664) * p / (pressure - p);
  const actual = ratio(1.0048 * saturation(air) * humidity / 100);
  const inlet = vapour(air);
  function residual(t) {
    const water = liquid(t);
    const outlet = ratio(1.0048 * saturation(t)) * (vapour(t) - water);
    return outlet - actual * (inlet - water) - 1.006 * (air - t);
  }
  let low = -40, high = air;
  if (!(residual(low) < 0 && residual(high) > 0)) return null;
  for (let i = 0; i < 48; i++) {
    const mid = (low + high) / 2;
    const error = residual(mid);
    if (!Number.isFinite(error)) return null;
    if (Math.abs(error) < 1e-10) return mid;
    if (error > 0) high = mid;
    else low = mid;
  }
  return null;
}

// Invert the conductive flux to get the thermoregulatory signal. Work
// in temperature differences, maintaining a bracket even at low flux.
function signalFor(rate, skin, conductance) {
  const flux = d => d * responseAt(skin + 0.9 * d, conductance);
  let low = 0, high = 39 - skin;
  let bottom = 0, top = flux(high);
  // A cold start can put the initial numerical guess above this bracket.
  for (let i = 0; i < 4 && top < rate; i++) top = flux(++high);
  if (!(rate > 0 && rate <= top)) return null;
  for (let i = 0; i < 150; i++) {
    const rise = low + (high - low) * ((rate - bottom) / (top - bottom));
    const flow = flux(rise);
    if (!Number.isFinite(flow)) return null;
    if (Math.abs(flow - rate) <= TOLERANCE) return skin + 0.9 * rise;
    if (flow > rate) {
      high = rise;
      top = flow;
    } else {
      low = rise;
      bottom = flow;
    }
  }
  return null;
}

function evaporation(signal, capacity, profile) {
  const sweat = responseAt(signal, profile.sweat);
  const kgPerHour = Math.min(profile.sweatMax, Math.max(profile.sweatMin, sweat));
  const potential = kgPerHour * 2430 / (3.6 * 1.8);
  const ratio = potential / capacity;
  if (ratio > 1.7) return capacity;
  if (ratio < 0.46) return potential;
  return potential * Math.exp(-0.4127 * (ratio - 0.46) ** 1.168);
}

// Air and measured black globe in °C, relative humidity in %, wind in km/h.
function estimateTwl(sample, profile = configuredProfile()) {
  if (!sample || sample.estimated || sample.interpolated || !validProfile(profile)) return null;
  const { air, humidity, globe, wind, pressureKpa: pressure = profile.pressureKpa } = sample;
  if (![air, humidity, globe, wind, pressure].every(Number.isFinite) ||
      air < -15 || air > 55 || globe < -15 || globe > 85 ||
      humidity <= 0 || humidity >= 100 || wind < 0 || wind > 299 ||
      pressure < 85 || pressure > 110) return null;

  const wet = wetBulb(air, humidity, pressure);
  if (wet === null || wet > air) return null;
  const velocityFactor = Math.max(0.2, wind / 3.6) ** 0.6;
  const radiation = (globe + KELVIN) ** 4 +
    (1.1e8 / (0.95 * 0.15 ** 0.4)) * velocityFactor * (globe - air);
  if (!(radiation > 0)) return null;
  const radiant = Math.sqrt(Math.sqrt(radiation)) - KELVIN;
  const convection = 0.608 * pressure ** 0.6 * velocityFactor;
  const [scale, exponent, offset, depression] = profile.vapour;
  const vapourPressure = t => scale * Math.exp(exponent * t / (offset + t));
  const ambient = vapourPressure(wet) - depression * pressure * (air - wet);
  if (!(ambient > 0 && ambient < pressure)) return null;
  const resistance = 0.155 * profile.clo;
  const area = 1 + 0.3 * profile.clo;
  const vapourResistance = resistance / (16.5 * profile.permeability) +
    (pressure - ambient) ** 2 / (area * 1587 * convection * pressure);

  const [a, b, c] = profile.skin;
  let rate = 25 * (36 - wet);
  for (let i = 0; i < 48; i++) {
    const skin = a + rate * (b + c * rate);
    if (!Number.isFinite(skin) || skin <= 0 || skin >= 39) return null;
    const signal = signalFor(rate, skin, profile.conductance);
    const capacity = (vapourPressure(skin) - ambient) / vapourResistance;
    if (signal === null || !Number.isFinite(capacity) || capacity <= 0) return null;
    const transfer = 4.61 * profile.posture * (1 + (radiant + skin) / (2 * KELVIN)) ** 3;
    const dry = (convection * (skin - air) + transfer * (skin - radiant)) /
      (1 / area + resistance * (convection + transfer));
    const balance = dry + evaporation(signal, capacity, profile);
    if (!Number.isFinite(balance)) return null;
    if (Math.abs(balance - rate) < TOLERANCE) return balance > 0 ? balance : null;
    rate = (balance + rate) / 2;
  }
  return null;
}

module.exports = { estimateTwl };
