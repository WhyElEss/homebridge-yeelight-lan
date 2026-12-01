'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalize, deviceSettings } = require('../lib/config');

const full = '0x000000001778cb4e';

test('a lamp answers to its full id, six characters, or model-id, in any case', () => {
  for (const id of [full, '78CB4E', 'bslamp3-78cb4e']) {
    const config = normalize({ devices: [{ id, name: 'Main Bedroom' }] });
    assert.equal(deviceSettings(config, full, 'bslamp3').name, 'Main Bedroom', id);
  }
});

test('a lamp not listed gets the defaults', () => {
  const s = deviceSettings(normalize({}), full, 'bslamp3');
  assert.equal(s.name, undefined);
  assert.equal(s.hidden, false);
  assert.equal(s.moonlight, true);
  assert.equal(s.alert.enabled, false);
});

test('connection and transition defaults', () => {
  const c = normalize({});
  assert.deepEqual(c.connection, {
    timeout: 2000,
    connectTimeout: 5000,
    recoverWithin: 15000,
    quota: 55,
    coalesce: 80,
    keepAlive: 30000,
    staleAfter: 60000,
    echoWindow: 4000,
  });
  assert.deepEqual(c.transitions, { power: 400, brightness: 400, color: 400, temperature: 400 });
});

test('a value out of range falls back to the default, with a warning', () => {
  const warnings = [];
  const c = normalize({ connection: { quota: 500, timeout: 'soon' } }, (w) => warnings.push(w));
  assert.equal(c.connection.quota, 55);
  assert.equal(c.connection.timeout, 2000);
  assert.equal(warnings.length, 2);
});

test('alert: only an enabled block counts; zero brightness keeps the lamp own', () => {
  const at = (alert) =>
    deviceSettings(normalize({ devices: [{ id: full, alert }] }), full, 'bslamp3').alert;
  assert.equal(at(undefined).enabled, false);
  assert.equal(at({ enabled: false, hue: 120 }).enabled, false);
  assert.deepEqual(at({ enabled: true, hue: 240 }), {
    enabled: true,
    hue: 240,
    saturation: 100,
    brightness: undefined,
  });
  assert.equal(at({ enabled: true, brightness: 0 }).brightness, undefined);
  assert.equal(at({ enabled: true, brightness: 30 }).brightness, 30);
});

test('powerOn: zero kelvin means as it was left, not the warmest white', () => {
  const at = (powerOn) =>
    deviceSettings(normalize({ devices: [{ id: full, powerOn }] }), full, 'bslamp3').powerOn;
  assert.deepEqual(at({ kelvin: 0, brightness: 0 }), { brightness: undefined, kelvin: undefined });
  assert.deepEqual(at({ kelvin: 2700, brightness: 100 }), { brightness: 100, kelvin: 2700 });
  assert.equal(at({ kelvin: 1000 }).kelvin, 1700);
});

test('moonlight: on unless switched off', () => {
  const at = (moonlight) =>
    deviceSettings(normalize({ devices: [{ id: full, moonlight }] }), full, 'bslamp3').moonlight;
  assert.equal(at(undefined), true);
  assert.equal(at(false), false);
});

test('an entry without an id is ignored, with a warning', () => {
  const warnings = [];
  const c = normalize({ devices: [{ name: 'x' }, null] }, (w) => warnings.push(w));
  assert.equal(c.devices.length, 0);
  assert.equal(warnings.length, 2);
});
