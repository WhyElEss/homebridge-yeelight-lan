'use strict';

// The platform block from config.json, checked and filled in once, so nothing
// downstream has to guess what a missing or malformed value means.

/**
 * @typedef {object} Connection
 * @property {number} timeout         ms to wait for a reply before a command counts as lost
 * @property {number} connectTimeout  ms to wait for the TCP handshake
 * @property {number} recoverWithin   ms an unanswered command keeps waiting for its lamp
 * @property {number} quota           commands per minute per lamp
 * @property {number} coalesce        ms over which HomeKit writes merge into one command
 * @property {number} keepAlive       TCP keep-alive interval, ms
 * @property {number} staleAfter      ms before a HomeKit read starts a background refresh
 * @property {number} echoWindow      ms a value we asked for is recognised as our own echo
 *
 * @typedef {object} Transitions
 * @property {number} power
 * @property {number} brightness
 * @property {number} color
 * @property {number} temperature
 *
 * @typedef {object} AlertSettings
 * @property {boolean} enabled
 * @property {number} hue
 * @property {number} saturation
 * @property {number|undefined} brightness  undefined keeps the lamp's own brightness
 *
 * @typedef {object} DeviceSettings
 * @property {string} id
 * @property {string|undefined} name
 * @property {boolean} hidden
 * @property {{brightness: number|undefined, kelvin: number|undefined}} powerOn
 * @property {boolean} moonlight
 * @property {AlertSettings} alert
 *
 * @typedef {object} Config
 * @property {string} name
 * @property {Connection} connection
 * @property {Transitions} transitions
 * @property {string|undefined} multicastInterface
 * @property {DeviceSettings[]} devices
 */

const CONNECTION = {
  timeout: [2000, 200, 60000],
  connectTimeout: [5000, 500, 60000],
  recoverWithin: [15000, 0, 120000],
  quota: [55, 1, 60],
  coalesce: [80, 0, 1000],
  keepAlive: [30000, 1000, 600000],
  staleAfter: [60000, 0, 3600000],
  echoWindow: [4000, 0, 60000],
};

const TRANSITIONS = {
  power: [400, 0, 30000],
  brightness: [400, 0, 30000],
  color: [400, 0, 30000],
  temperature: [400, 0, 30000],
};

const NO_ALERT = Object.freeze({
  enabled: false,
  hue: 0,
  saturation: 100,
  brightness: undefined,
});

/**
 * An integer inside [min, max], or `fallback` with a warning when the value
 * is there but unusable. A missing value is not worth a warning.
 */
function integer(value, [fallback, min, max], where, warn) {
  if (value === undefined || value === null || value === '') return fallback;
  const number = Number(value);
  if (!Number.isFinite(number) || number < min || number > max) {
    warn(
      `${where} is ${JSON.stringify(value)}, outside ${min}-${max}; using ${fallback}.`
    );
    return fallback;
  }
  return Math.round(number);
}

function block(raw, spec, where, warn) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const out = {};
  for (const [key, range] of Object.entries(spec)) {
    out[key] = integer(source[key], range, `${where}.${key}`, warn);
  }
  return out;
}

function alertSettings(raw, where, warn) {
  if (!raw || typeof raw !== 'object' || raw.enabled !== true) return NO_ALERT;
  const brightness = integer(
    raw.brightness,
    [0, 0, 100],
    `${where}.brightness`,
    warn
  );
  return {
    enabled: true,
    hue: integer(raw.hue, [0, 0, 360], `${where}.hue`, warn),
    saturation: integer(raw.saturation, [100, 0, 100], `${where}.saturation`, warn),
    // Zero means "leave the brightness as it is", which is also one command
    // less on the wire.
    brightness: brightness || undefined,
  };
}

function powerOn(raw, where, warn) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const brightness = integer(
    source.brightness,
    [0, 0, 100],
    `${where}.brightness`,
    warn
  );
  // Zero is "as it was left"; it has to be read before the range is applied,
  // or it turns into the warmest white there is.
  const kelvin = integer(source.kelvin, [0, 0, 6500], `${where}.kelvin`, warn);
  return {
    brightness: brightness || undefined,
    kelvin: kelvin ? Math.max(kelvin, 1700) : undefined,
  };
}

/**
 * @param {any} raw  the platform block as Homebridge hands it over
 * @param {(message: string) => void} warn
 * @returns {Config}
 */
function normalize(raw, warn = () => {}) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const devices = (Array.isArray(source.devices) ? source.devices : [])
    .map((entry, i) => {
      const where = `devices[${i}]`;
      if (!entry || typeof entry !== 'object' || !entry.id) {
        warn(`${where} has no id and is ignored.`);
        return null;
      }
      return {
        id: String(entry.id).trim().toLowerCase(),
        name:
          typeof entry.name === 'string' && entry.name.trim()
            ? entry.name.trim()
            : undefined,
        hidden: entry.hidden === true,
        powerOn: powerOn(entry.powerOn, `${where}.powerOn`, warn),
        moonlight: entry.moonlight !== false,
        alert: alertSettings(entry.alert, `${where}.alert`, warn),
      };
    })
    .filter(Boolean);

  const multicast = source.multicast && source.multicast.interface;
  return {
    name: typeof source.name === 'string' ? source.name : 'Yeelight',
    connection: /** @type {Connection} */ (
      block(source.connection, CONNECTION, 'connection', warn)
    ),
    transitions: /** @type {Transitions} */ (
      block(source.transitions, TRANSITIONS, 'transitions', warn)
    ),
    multicastInterface:
      typeof multicast === 'string' && multicast.trim()
        ? multicast.trim()
        : undefined,
    devices,
  };
}

/**
 * The settings for one lamp. A lamp answers to its full id, the last six
 * characters of it (what the log prints), or `<model>-<six>`.
 *
 * @param {Config} config
 * @param {string} id     the lamp's full id, e.g. 0x000000001778cb4e
 * @param {string} model  e.g. bslamp3
 * @returns {DeviceSettings}
 */
function deviceSettings(config, id, model) {
  const short = shortId(id);
  const keys = [id, short, `${model}-${short}`].map((k) =>
    String(k).toLowerCase()
  );
  const found = config.devices.find((device) => keys.includes(device.id));
  return (
    found || {
      id: String(id).toLowerCase(),
      name: undefined,
      hidden: false,
      powerOn: { brightness: undefined, kelvin: undefined },
      moonlight: true,
      alert: NO_ALERT,
    }
  );
}

/** @param {string} id */
function shortId(id) {
  return String(id).slice(-6);
}

module.exports = { normalize, deviceSettings, shortId };
