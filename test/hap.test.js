'use strict';

// The HAP side, against the real HAP-NodeJS (the version Homebridge on the Pi
// ships): the layout of the accessory, and the Adaptive Lighting members the
// alert relies on that HAP-NodeJS does not publish.

const test = require('node:test');
const assert = require('node:assert/strict');
const hap = require('@homebridge/hap-nodejs');
const { FakeLamp, makeLamp, sleep, log } = require('./helpers');
const { FakePlatformAccessory } = require('./fake-accessory');
const { LampAccessory, rememberedState, miredRange, ALERT, MOONLIGHT } = require('../lib/accessory');

const { Service, Characteristic } = hap;
const api = { hap };

// The two Transition Control values are the hub's own, captured on the Pi on
// 2026-11-09: ENABLE armed Upstairs at 21:34:02, DISABLE is what the door
// automation sent at 21:57:45. They do not go stale: HAP-NodeJS takes the
// moment of the write as the schedule's start.
const ENABLE =
  'Av8B/wEBDgImARDE8z2pY8lMD4uJbDajPu+eAghQtab7vQAAAAMI7Ig7PwjVT4kDAQEF/wEPAQTv7m6/AgSrqv5DAwEAAAABEgEE3t1dvwIEVVX+QwMEWAgYAAAAARIBBDMzM78CBACA/UMDBEB3GwAAAAESAQRswRa/AgTHcftDAwRAdxsAAAABEgEE9UkfvwIEchz9QwMEQHcbAAAAARgBBGzBFr8CBMfx+UMDBEB3GwAEBIDLpAAAAAESAQS2YAu/AgTkuPVDAwRAdxsAAAABEgEE7+7uvgIEVVXvQwMEQHcbAAAAARIBBHIcx74CBMdx6EMDBEB3GwAAAAESAQQC/5qZAf+ZvgIEAIDhQwMEQHcbAAAAARIBBM3MTL4CBAAA2kMDBEB3GwAAAAESAQTNzMy9AgQF/wAA00MDBEB3GwAAAAESAQSJiAi9AgSrKsxDAwRAdxsAAAABEgEEYQs2vQIE5DjGQwMEQHcbAAAAARIBBPVJH74CBBzHwEMDBEB3GwAAAAESAQRhC7a+AgQcx7tDAwRAdxsAAAABEgEE5DgOvwIEHEe3QwMEQHcbAAAAARIBBOmTPr8CBOS4s0MDBEB3GwAAAAESAQRbsIW/AgTkOLFDAwRAdxsAAAABEgEEOY6jvwIEjuOvQwMEQHcbAAAAARIBBI7juL8CBOQ4rwL/QwMEQAH/dxsAAAABEgEEpU+6vwIEHEeuQwMEQHcbAAAAARIBBKVPur8CBBzHrUMDBEB3GwAAAAEF/xIBBLy7u78CBFXVrUMDBEB3GwAAAAESAQSlT7q/AgQcx61DAwRAdxsAAAABGAEEvLu7vwIEVdWtQwMEQHcbAAQEgO42AAAAARIBBKVPur8CBBzHrUMDBEB3GwAAAAESAQR3d7e/AgSrKq5DAwRAdxsAAAABEgEEBluwvwIEjuOuQwMEQHcbAAAAARIBBGZmpr8CBACAsEMDBEB3GwAAAAESAQSamZm/AgQAALJDAwRAdxsAAAABEgEEzcyMvwIEAAC1QwMEAv9AdxsAAAAB9wESAQTSJ32/AgTHcbhDAwRAdxsAAAABEgEElD5pvwIEOY69QwMEQHcbAAAAARIBBDMzM78FtwIEAADEQwMEQHcbAAAAARIBBFuwBb8CBHIczEMDBEB3GwAAAAESAQQGWzC/AgTH8ddDAwRAdxsAAAABEgEEchxHvwIEjmPjQwMEQHcbAAAAARIBBLAFW78CBBzH7kMDBEB3GwAAAAESAQSwBVu/AgQcR/hDAwRAdxsAAAABEgEE7+5uvwIEq6r+QwMEQHcbAAAAARIBBO/ubr8CBKuq/kMDBOhuAwACAQsDDAEECgAAAAIEZAAAAAYCYOoIBMAnCQA=';
const DISABLE = 'AgUBAwEBDg==';

async function build(fakeOptions, lampOptions = {}, prepare) {
  const fake = new FakeLamp(fakeOptions);
  await fake.listen();
  const made = await makeLamp(fake, lampOptions);
  const accessory = new FakePlatformAccessory('Lamp', hap.uuid.generate(`test:${Math.random()}`));
  if (prepare) prepare(accessory);
  const view = new LampAccessory(api, accessory, made.lamp, log);
  const light = accessory.getService(Service.Lightbulb);
  let closed = false;
  const done = async () => {
    if (closed) return;
    closed = true;
    if (view.controller && view.controller.isAdaptiveLightingActive()) {
      view.controller.disableAdaptiveLighting();
    }
    made.lamp.close();
    await fake.close();
  };
  open.add(done);
  return { fake, ...made, accessory, view, light, done };
}

// Whatever a test did not close - because it failed before it could - is
// closed here, or the open sockets keep the file's process alive for ever.
const open = new Set();
test.after(async () => {
  for (const done of open) await done();
});

const write = (characteristic, value, context) =>
  characteristic.handleSetRequest(value, undefined, context);

test('the colour temperature is advertised inside the 140-500 HomeKit defines', () => {
  assert.deepEqual(miredRange('bslamp3'), { minValue: 154, maxValue: 500 });
  assert.deepEqual(miredRange('mono1'), { minValue: 154, maxValue: 370 });
});

test('a new lamp raises no characteristic warning Homebridge would log', async () => {
  const t = await build({}, { initial: { power: true } });
  await sleep(100);
  // HAP's own default of 140 is clamped into the lamp's 154-500 at debug level
  // when the range is set; only warnings above that would reach the log.
  const ct = t.light.getCharacteristic(Characteristic.ColorTemperature);
  assert.ok(ct.value >= 154 && ct.value <= 500);
  assert.deepEqual(t.accessory.warnings.map((w) => w.message), []);
  await t.done();
});

test('one accessory per lamp: the light, and two switches told apart by subtype', async () => {
  const t = await build({ props: { active_mode: '', nl_br: '0' } }, { moonlight: true, alert: {}, initial: { power: true } });
  await sleep(100);
  t.view.switches();
  const alert = t.accessory.getServiceById(Service.Switch, ALERT);
  const night = t.accessory.getServiceById(Service.Switch, MOONLIGHT);
  assert.ok(alert && night && alert !== night);
  assert.equal(alert.getCharacteristic(Characteristic.ConfiguredName).value, 'Lamp Alert');
  assert.equal(night.getCharacteristic(Characteristic.ConfiguredName).value, 'Lamp Moonlight');
  assert.ok(t.light.isPrimaryService);
  assert.deepEqual(
    t.light.getCharacteristic(Characteristic.ColorTemperature).props.maxValue,
    500
  );
  await t.done();
});

test('a name the owner gave a switch in the Home app survives the next launch', async () => {
  const t = await build({}, { alert: {}, initial: { power: true } });
  const alert = t.accessory.getServiceById(Service.Switch, ALERT);
  alert.getCharacteristic(Characteristic.ConfiguredName).updateValue('Front door');
  t.view.switches();
  assert.equal(alert.getCharacteristic(Characteristic.ConfiguredName).value, 'Front door');
  await t.done();
});

test('a switch turned off in the config, or for a lamp without the mode, leaves the accessory', async () => {
  const t = await build(
    { props: { active_mode: '', nl_br: '' } },
    { moonlight: true, initial: { power: true } },
    (accessory) => {
      accessory.addService(Service.Switch, 'Lamp Alert', ALERT);
      accessory.addService(Service.Switch, 'Lamp Moonlight', MOONLIGHT);
    }
  );
  await sleep(150);
  assert.equal(t.accessory.getServiceById(Service.Switch, ALERT), undefined, 'no alert configured');
  assert.equal(t.accessory.getServiceById(Service.Switch, MOONLIGHT), undefined, 'the probe found no mode');
  assert.ok(t.light);
  await t.done();
});

test('a moonlight switch HomeKit already has is answered before the probe', async () => {
  const t = await build(
    { silent: true },
    { moonlight: true, connection: { timeout: 2000 }, settle: 20 },
    (accessory) => accessory.addService(Service.Switch, 'Lamp Moonlight', MOONLIGHT)
  );
  const night = t.accessory.getServiceById(Service.Switch, MOONLIGHT);
  assert.ok(night, 'kept while the probe is out');
  assert.equal(typeof night.getCharacteristic(Characteristic.On).setHandler, 'function');
  await t.done();
});

test('HomeKit writes reach the lamp; reads come from memory', async () => {
  const t = await build({}, { initial: { power: false } });
  await write(t.light.getCharacteristic(Characteristic.On), true);
  await write(t.light.getCharacteristic(Characteristic.Brightness), 70);
  await sleep(200);
  assert.deepEqual(t.fake.methods(), ['set_scene']);
  t.lamp.lastRefresh = Date.now();
  assert.equal(await t.light.getCharacteristic(Characteristic.On).handleGetRequest(), true);
  await t.done();
});

test("Adaptive Lighting's own writes are told apart from a person's", async () => {
  const t = await build({}, { initial: { power: true } });
  t.light.getCharacteristic(Characteristic.Brightness).iid = 11;
  t.light.getCharacteristic(Characteristic.ColorTemperature).iid = 14;
  t.light.getCharacteristic(Characteristic.Brightness).value = 100;
  const seen = [];
  const original = t.lamp.writeColorTemperature.bind(t.lamp);
  t.lamp.writeColorTemperature = (mired, how) => {
    seen.push(!!how.adaptive);
    return original(mired, how);
  };
  const control = t.light.getCharacteristic(Characteristic.CharacteristicValueTransitionControl);
  await write(control, ENABLE);
  await sleep(50);
  assert.ok(t.view.controller.isAdaptiveLightingActive());
  assert.equal(seen[0], true, "the curve's first point is marked as Adaptive Lighting");
  await write(t.light.getCharacteristic(Characteristic.ColorTemperature), 300);
  assert.equal(seen[seen.length - 1], false, 'a person is not');
  await t.done();
});

test('the hub turning AL off on the door alert: the restore puts the very schedule back (real HAP)', async () => {
  const t = await build({}, { alert: {}, initial: { power: true, colorMode: 2 } });
  t.light.getCharacteristic(Characteristic.Brightness).iid = 11;
  t.light.getCharacteristic(Characteristic.ColorTemperature).iid = 14;
  t.light.getCharacteristic(Characteristic.Brightness).value = 100;
  const controller = t.view.controller;
  let saves = 0;
  controller.setupStateChangeDelegate(() => (saves += 1));
  const control = t.light.getCharacteristic(Characteristic.CharacteristicValueTransitionControl);
  const count = t.light.getCharacteristic(Characteristic.CharacteristicValueActiveTransitionCount);
  const alert = t.accessory.getServiceById(Service.Switch, ALERT).getCharacteristic(Characteristic.On);

  await write(control, ENABLE);
  const before = controller.serialize().activeTransition.transitionId;

  // Writes by anyone but HAP's own curve, to the light, would end AL.
  const manual = [];
  for (const type of [Characteristic.On, Characteristic.Brightness, Characteristic.Hue, Characteristic.Saturation, Characteristic.ColorTemperature]) {
    t.light.getCharacteristic(type).on('change', (change) => {
      if (change.reason === 'write' && !(change.context && change.context.controller)) manual.push(type.name || type.UUID);
    });
  }

  // 21:57:45: one request, the AL-off first, Alert=1 next.
  await write(control, DISABLE);
  await write(alert, true);
  assert.equal(controller.isAdaptiveLightingActive(), false);
  await sleep(200);

  const counts = [];
  count.on('change', (change) => counts.push(change.newValue));
  saves = 0;
  await write(alert, false);
  await sleep(300);
  assert.equal(controller.isAdaptiveLightingActive(), true, 'AL is on again');
  assert.equal(controller.serialize().activeTransition.transitionId, before, 'with the same schedule');
  assert.ok(counts.includes(1), 'HomeKit is told: active transition count 1');
  assert.ok(saves >= 1, 'the schedule is saved for a restart');
  assert.deepEqual(manual, [], 'the plugin never wrote a characteristic of the light');
  await t.done();
});

test('the values HomeKit held come back in its own units after a restart', () => {
  const accessory = new FakePlatformAccessory('Lamp', hap.uuid.generate('remembered'));
  const light = accessory.addService(Service.Lightbulb, 'Lamp');
  light.updateCharacteristic(Characteristic.On, true);
  light.updateCharacteristic(Characteristic.ColorTemperature, 385);
  light.updateCharacteristic(Characteristic.Brightness, 40);
  const state = rememberedState(accessory, hap);
  assert.equal(state.power, true);
  assert.equal(state.mired, 385, 'mired stays mired - no second inversion');
  assert.equal(state.bright, 40);
});

test('a lamp reporting a temperature beyond what HomeKit accepts is clamped, not refused', async () => {
  const t = await build({}, { initial: { power: true } });
  t.lamp.ingest({ ct: '1700' }, { live: true });
  assert.equal(t.light.getCharacteristic(Characteristic.ColorTemperature).value, 500);
  await t.done();
});

test('a rename reaches the accessory information too, not only the light', async () => {
  // As on the Pi on 2026-11-30: renamed Main -> Master Bedroom in the config,
  // the cache still held the old Name in AccessoryInformation.
  const t = await build({}, {}, (accessory) => {
    accessory
      .getService(Service.AccessoryInformation)
      .updateCharacteristic(Characteristic.Name, 'Main Bedroom Night Light');
  });
  const info = t.accessory.getService(Service.AccessoryInformation);
  assert.equal(info.getCharacteristic(Characteristic.Name).value, 'Lamp');
  assert.equal(t.light.getCharacteristic(Characteristic.Name).value, 'Lamp');
  await t.done();
});

test('identify from HomeKit never throws', async () => {
  const t = await build({ refuse: { start_cf: 'unsupported method' } }, { initial: { power: true } });
  assert.doesNotThrow(() => t.accessory.emit('identify', false, () => {}));
  await sleep(100);
  await t.done();
});

test('a restart with Adaptive Lighting armed leaves a lamp that is off, off (real HAP)', async () => {
  // Homebridge publishes the bridge, which loads the saved schedules, before
  // the platform builds its accessories. configureController then restores
  // the schedule at once, and HAP writes the curve's temperature in the same
  // call. On 2026-12-01 every restart woke all three lamps with set_scene.
  const first = await build({}, { initial: { power: true } });
  first.light.getCharacteristic(Characteristic.Brightness).iid = 11;
  first.light.getCharacteristic(Characteristic.ColorTemperature).iid = 14;
  first.light.getCharacteristic(Characteristic.Brightness).value = 100;
  await write(first.light.getCharacteristic(Characteristic.CharacteristicValueTransitionControl), ENABLE);
  const id = first.view.controller.controllerId();
  const saved = JSON.parse(JSON.stringify(first.view.controller.serialize()));
  await first.done();

  const t = await build(
    {},
    { initial: { power: false, bright: 25, mired: 300, colorMode: 2 } },
    (accessory) => accessory._accessory.controllerStorage.init([{ type: id, controllerData: { data: saved } }])
  );
  await sleep(300);
  assert.equal(t.view.controller.isAdaptiveLightingActive(), true, 'the schedule is back');
  assert.deepEqual(t.fake.methods(), [], JSON.stringify(t.fake.wire()));
  await t.done();
});
