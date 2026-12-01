'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const hap = require('@homebridge/hap-nodejs');
const { FakeLamp, sleep, log } = require('./helpers');
const { Platform, PLUGIN_NAME, PLATFORM_NAME } = require('../lib/platform');

class FakePlatformAccessory extends EventEmitter {
  constructor(displayName, uuid) {
    super();
    this.displayName = displayName;
    this.UUID = uuid;
    this.context = {};
    this._accessory = new hap.Accessory(displayName, uuid);
  }
  getService(type) {
    return this._accessory.getService(type);
  }
  getServiceById(type, subtype) {
    return this._accessory.getServiceById(type, subtype);
  }
  addService(...args) {
    return this._accessory.addService(...args);
  }
  removeService(service) {
    this._accessory.removeService(service);
  }
  configureController(controller) {
    this._accessory.configureController(controller);
  }
  updateDisplayName(name) {
    this.displayName = name;
  }
}

function fakeApi() {
  const api = new EventEmitter();
  Object.assign(api, {
    hap,
    platformAccessory: FakePlatformAccessory,
    registered: [],
    updated: 0,
    unregistered: [],
    registerPlatformAccessories(plugin, platform, accessories) {
      assert.equal(plugin, PLUGIN_NAME);
      assert.equal(platform, PLATFORM_NAME);
      api.registered.push(...accessories);
    },
    updatePlatformAccessories() {
      api.updated += 1;
    },
    unregisterPlatformAccessories(plugin, platform, accessories) {
      api.unregistered.push(...accessories);
    },
  });
  return api;
}

const advert = (port, extra = {}) => ({
  id: '0x000000001778cb4e',
  model: 'bslamp3',
  host: '127.0.0.1',
  port,
  support: ['get_prop', 'set_power', 'set_bright', 'set_ct_abx', 'set_hsv', 'set_scene', 'start_cf'],
  props: { power: 'off', bright: '40', ct: '2700' },
  ...extra,
});

// Whatever a failed test left open is closed here, so the file still exits.
const cleanup = [];
test.after(async () => {
  for (const close of cleanup) await close();
});

function platformWith(config) {
  const api = fakeApi();
  const platform = new Platform(log, { platform: PLATFORM_NAME, ...config }, api);
  cleanup.push(() => platform.shutdown());
  return { api, platform };
}

function newFake(options) {
  const fake = new FakeLamp(options);
  cleanup.push(() => fake.close().catch(() => {}));
  return fake;
}

test('an advertisement without a support list is ignored, not a crash', () => {
  const { api, platform } = platformWith({});
  assert.doesNotThrow(() => platform.onAdvertisement(advert(55443, { support: null })));
  assert.equal(api.registered.length, 0);
  platform.shutdown();
});

test('a lamp found is registered once, named from the config, with its address saved', async () => {
  const fake = newFake();
  await fake.listen();
  const { api, platform } = platformWith({
    devices: [{ id: '78cb4e', name: 'Main Bedroom', moonlight: false }],
  });
  platform.onAdvertisement(advert(fake.port));
  platform.onAdvertisement(advert(fake.port));
  assert.equal(api.registered.length, 1);
  const [accessory] = api.registered;
  assert.equal(accessory.displayName, 'Main Bedroom');
  assert.equal(accessory.context.endpoint, `127.0.0.1:${fake.port}`);
  assert.equal(accessory.context.model, 'bslamp3');
  platform.shutdown();
  await fake.close();
});

test('an announcement from a new address moves the lamp and saves it', async () => {
  const fake = newFake();
  await fake.listen();
  const moved = newFake();
  await moved.listen();
  const { api, platform } = platformWith({ devices: [{ id: '78cb4e', moonlight: false }] });
  platform.onAdvertisement(advert(fake.port));
  platform.onAdvertisement(advert(moved.port, { props: { power: 'on' } }));
  const [accessory] = api.registered;
  assert.equal(accessory.context.endpoint, `127.0.0.1:${moved.port}`);
  const { lamp } = platform.lamps.get('0x000000001778cb4e');
  assert.equal(lamp.power, true, 'and the state it carried is taken');
  platform.shutdown();
  await fake.close();
  await moved.close();
});

test('a lamp hidden in the config is removed from HomeKit', () => {
  const { api, platform } = platformWith({ devices: [{ id: '78cb4e', hidden: true }] });
  const cached = new FakePlatformAccessory('old', hap.uuid.generate('old'));
  cached.context.did = '0x000000001778cb4e';
  platform.configureAccessory(cached);
  platform.onAdvertisement(advert(55443));
  assert.deepEqual(api.unregistered, [cached]);
  assert.equal(api.registered.length, 0);
  platform.shutdown();
});

test('an accessory that does not say which lamp it is, is removed', () => {
  const { api, platform } = platformWith({});
  const orphan = new FakePlatformAccessory('orphan', hap.uuid.generate('orphan'));
  platform.configureAccessory(orphan);
  assert.deepEqual(api.unregistered, [orphan]);
  platform.shutdown();
});

test('a lamp that cannot be reached is searched for and swept for', async () => {
  const { platform } = platformWith({ connection: { connectTimeout: 500, recoverWithin: 0 } });
  const asked = { search: 0, sweep: 0 };
  platform.discovery.search = () => (asked.search += 1);
  platform.discovery.sweep = () => (asked.sweep += 1);
  const gone = newFake();
  await gone.listen();
  const { port } = gone;
  await gone.close();
  platform.onAdvertisement(advert(port, { support: ['get_prop', 'set_power'] }));
  const { lamp } = platform.lamps.get('0x000000001778cb4e');
  await lamp.command('get_prop', ['power']).catch(() => {});
  assert.ok(asked.search >= 1);
  assert.ok(asked.sweep >= 1);
  platform.shutdown();
});

test('a lamp rebuilt from the cache at launch, without waiting for its announcement', async () => {
  const fake = newFake({ props: { power: 'on', bright: '70', ct: '2700', hue: '0', sat: '0', color_mode: '2' } });
  await fake.listen();
  const { api, platform } = platformWith({ devices: [{ id: '78cb4e', moonlight: false }] });
  const cached = new FakePlatformAccessory('Lamp', hap.uuid.generate('cached'));
  Object.assign(cached.context, {
    did: '0x000000001778cb4e',
    model: 'bslamp3',
    endpoint: `127.0.0.1:${fake.port}`,
    support: ['get_prop', 'set_power', 'set_bright', 'set_ct_abx', 'set_hsv', 'set_scene'],
  });
  platform.configureAccessory(cached);
  platform.discovery.start = async () => {};
  platform.discovery.search = () => {};
  platform.discovery.sweep = () => {};
  platform.stopped = true; // one search round is enough here
  await platform.launch();
  await sleep(200);
  assert.equal(api.registered.length, 0, 'nothing new registered');
  const { lamp } = platform.lamps.get('0x000000001778cb4e');
  assert.deepEqual(fake.methods(), ['get_prop'], 'one read of its real state');
  assert.equal(lamp.power, true);
  assert.equal(lamp.bright, 70);
  platform.shutdown();
  await fake.close();
});
