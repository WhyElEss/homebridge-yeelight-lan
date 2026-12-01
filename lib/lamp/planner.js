'use strict';

// What goes on the wire for a gathered set of HomeKit writes. Pure: it reads
// the lamp's cached state and returns commands, each with what it claims
// (to recognise the lamp's echo of it) and what it does to the cache once the
// lamp has confirmed it. Nothing here sends, waits or remembers.

/**
 * @typedef {object} Known       the lamp as the cache has it
 * @property {boolean} power
 * @property {boolean} powerSure  the lamp's own word, on a socket open since
 * @property {number|undefined} bright
 * @property {number|undefined} mired
 * @property {number|undefined} hue
 * @property {number|undefined} sat
 *
 * @typedef {object} Desired     what HomeKit asked for in one coalescing window
 * @property {boolean} [power]
 * @property {boolean} [force]    an explicit On/Off from HomeKit
 * @property {number} [bright]
 * @property {number} [mired]
 * @property {number} [hue]
 * @property {number} [sat]
 *
 * @typedef {object} Step
 * @property {string} method
 * @property {any[]} params
 * @property {Record<string, string|number>} claims  as the lamp will report it
 * @property {{power?: boolean, bright?: number, mired?: number, hue?: number, sat?: number, colorMode?: number}} effect
 *
 * @typedef {object} Plan
 * @property {Step[]} steps
 * @property {Desired|null} remember  values for a lamp that is off and stays off
 */

const CT_MODE = 2;
const HSV_MODE = 3;

const level = (bright) => Math.min(Math.max(Math.round(bright), 1), 100);
const kelvinOf = (mired) => Math.round(10 ** 6 / mired);

/**
 * @param {Desired} desired
 * @param {Known} known
 * @param {{transitions: import('../config').Transitions, leavingNight?: boolean}} options
 * @returns {Plan}
 */
function plan(desired, known, { transitions, leavingNight = false }) {
  // Off wins over anything else in the same window.
  if (desired.power === false) {
    // A lamp that said it is off, over a socket open since, needs no second
    // set_power off - a drag to zero sends a zero, and often an Off with it.
    if (!known.power && known.powerSure) return { steps: [], remember: null };
    return {
      steps: [
        {
          method: 'set_power',
          params: ['off', 'smooth', transitions.power],
          claims: { power: 'off' },
          effect: { power: false },
        },
      ],
      remember: null,
    };
  }

  const wantsOn = desired.power === true;
  const hasColor = desired.hue !== undefined || desired.sat !== undefined;
  const hasTemperature = desired.mired !== undefined;
  const hasBrightness = desired.bright !== undefined;

  // The spec accepts set_bright, set_ct_abx and set_hsv only while the lamp is
  // on. A lamp that is off and is not being woken keeps the values for later.
  if (!wantsOn && !known.power) {
    return { steps: [], remember: desired };
  }

  // One set_scene where there would be several commands. Waking a lamp, it
  // carries power, colour and brightness together. On a lit lamp it replaces
  // a temperature or colour plus a brightness - every step of a slider while
  // Adaptive Lighting is on. Leaving night mode is the exception: set_ct_abx
  // and set_bright are verified to end it on these lamps, set_scene is not.
  const wake =
    wantsOn && !known.power && (hasColor || hasTemperature || hasBrightness);
  const combined =
    !leavingNight && hasBrightness && (hasColor || hasTemperature);
  if (wake || combined) {
    const scene = sceneFor(desired, known);
    if (scene) return { steps: [scene], remember: null };
  }

  /** @type {Step[]} */
  const steps = [];

  // An explicit On still goes to a lamp the cache believes is on, unless the
  // lamp itself said so on a socket open since.
  if (wantsOn && (!known.power || (desired.force && !known.powerSure))) {
    steps.push({
      method: 'set_power',
      params: ['on', 'smooth', transitions.power],
      claims: { power: 'on' },
      effect: { power: true },
    });
  }

  if (hasColor) {
    const hue = Math.round(desired.hue ?? known.hue);
    const sat = Math.round(desired.sat ?? known.sat);
    if (Number.isFinite(hue) && Number.isFinite(sat)) {
      steps.push({
        method: 'set_hsv',
        params: [hue, sat, 'smooth', transitions.color],
        claims: { hue, sat },
        effect: { hue, sat, colorMode: HSV_MODE },
      });
    }
  } else if (hasTemperature) {
    const kelvin = kelvinOf(desired.mired);
    steps.push({
      method: 'set_ct_abx',
      params: [kelvin, 'smooth', transitions.temperature],
      claims: { ct: kelvin },
      effect: { mired: desired.mired, colorMode: CT_MODE },
    });
  }

  if (hasBrightness) {
    const bright = level(desired.bright);
    steps.push({
      method: 'set_bright',
      params: [bright, 'smooth', transitions.brightness],
      claims: { bright },
      effect: { bright },
    });
  }

  return { steps, remember: null };
}

/**
 * set_scene switches the lamp on and sets colour and brightness at once. Its
 * brightness is required, so without one there is no scene.
 * @param {Desired} desired
 * @param {Known} known
 * @returns {Step|null}
 */
function sceneFor(desired, known) {
  const bright = desired.bright ?? known.bright;
  if (!Number.isFinite(bright)) return null;
  const lvl = level(bright);

  if (desired.hue !== undefined || desired.sat !== undefined) {
    const hue = Math.round(desired.hue ?? known.hue);
    const sat = Math.round(desired.sat ?? known.sat);
    if (!Number.isFinite(hue) || !Number.isFinite(sat)) return null;
    return {
      method: 'set_scene',
      params: ['hsv', hue, sat, lvl],
      claims: { power: 'on', hue, sat, bright: lvl },
      effect: { power: true, hue, sat, bright: lvl, colorMode: HSV_MODE },
    };
  }

  const mired = desired.mired ?? known.mired;
  if (!Number.isFinite(mired)) return null;
  const kelvin = kelvinOf(mired);
  return {
    method: 'set_scene',
    params: ['ct', kelvin, lvl],
    claims: { power: 'on', ct: kelvin, bright: lvl },
    effect: { power: true, mired, bright: lvl, colorMode: CT_MODE },
  };
}

module.exports = { plan, CT_MODE, HSV_MODE };
