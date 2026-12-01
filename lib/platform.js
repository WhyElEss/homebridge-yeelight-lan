'use strict';

// The platform: finds lamps, keeps one Lamp and one accessory per lamp, and
// saves what a lamp learns so the next launch starts from it.

const { normalize, deviceSettings, shortId } = require('./config');
const { Discovery } = require('./discovery');
const { Lamp } = require('./lamp/lamp');
const { LampAccessory, rememberedState } = require('./accessory');

const PLUGIN_NAME = 'homebridge-yeelight-lan';
const PLATFORM_NAME = 'YeelightLAN';

// Lamps re-announce themselves unprompted, so the active search only covers
// the gap after a launch, for lamps the cache cannot rebuild yet.
const SEARCH_EVERY = 15000;
const SEARCH_ROUNDS = 40;

class Platform {
  /**
   * @param {any} log
   * @param {any} rawConfig
   * @param {any} api
   */
  constructor(log, rawConfig, api) {
    this.log = log;
    this.api = api;
    this.config = normalize(rawConfig, (message) => log.warn(message));
    /** @type {Map<string, any>} accessories restored from the cache, by lamp id */
    this.cached = new Map();
    /** @type {Map<string, {lamp: Lamp, accessory: any, view: LampAccessory}>} */
    this.lamps = new Map();
    this.stopped = false;
    this.discovery = new Discovery(log, {
      multicastInterface: this.config.multicastInterface,
    });
    this.discovery.on('advertisement', (advert) => this.onAdvertisement(advert));

    api.on('didFinishLaunching', () => {
      this.launch().catch((err) => log.error(`Launch failed: ${err.stack || err}`));
    });
    api.on('shutdown', () => this.shutdown());
  }

  /** @param {any} accessory */
  configureAccessory(accessory) {
    const id = accessory.context && accessory.context.did;
    if (!id) {
      this.log.warn(`Removing ${accessory.displayName}: it does not say which lamp it is.`);
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      return;
    }
    this.cached.set(id, accessory);
  }

  async launch() {
    await this.discovery.start();

    // A lamp is rebuilt from what was saved with its accessory the moment
    // Homebridge starts, then asked what state it is in. Waiting for its
    // announcement left an accessory with nothing behind it: writes accepted
    // and dropped, for up to 45 minutes after the leases changed in 2026-10.
    for (const [id, accessory] of this.cached) {
      const { endpoint, support, model } = accessory.context;
      const settings = deviceSettings(this.config, id, model || '');
      if (settings.hidden) {
        this.forget(id, accessory, 'it is hidden in the config');
        continue;
      }
      const at = /^([^:]+):(\d+)$/.exec(endpoint || '');
      if (!at || !Array.isArray(support)) continue;
      this.build({
        id,
        model: model || '',
        host: at[1],
        port: Number(at[2]),
        support,
        initial: rememberedState(accessory, this.api.hap),
        readState: true,
      });
    }

    // The saved addresses may be stale: a lamp that ignores multicast is
    // found by the sweep, or by its own announcement up to an hour later.
    this.discovery.sweep();
    for (let round = 0; round < SEARCH_ROUNDS && !this.stopped; round += 1) {
      this.discovery.search();
      await new Promise((resolve) => setTimeout(resolve, SEARCH_EVERY).unref());
      const waiting = [...this.cached.keys()].filter((id) => !this.lamps.has(id));
      if (!waiting.length) break;
    }
  }

  /** @param {import('./discovery').Advertisement} advert */
  onAdvertisement(advert) {
    const known = this.lamps.get(advert.id);
    if (known) {
      // Announcements are how a new DHCP lease is heard of, and they carry
      // the whole state, so following them costs no commands.
      known.lamp.relocate(advert.host, advert.port);
      known.lamp.ingest(advert.props, { live: false });
      return;
    }
    if (!advert.support) {
      this.log.debug(`Ignoring ${advert.id}: its message does not say what it supports.`);
      return;
    }
    const settings = deviceSettings(this.config, advert.id, advert.model);
    if (settings.hidden) {
      const accessory = this.cached.get(advert.id);
      if (accessory) this.forget(advert.id, accessory, 'it is hidden in the config');
      return;
    }
    this.log.debug(`Found ${shortId(advert.id)} at ${advert.host}.`);
    this.build({
      id: advert.id,
      model: advert.model,
      host: advert.host,
      port: advert.port,
      support: advert.support,
      props: advert.props,
      readState: false,
    });
  }

  /**
   * @param {{id: string, model: string, host: string, port: number,
   *   support: string[], initial?: any, props?: Record<string, string>,
   *   readState: boolean}} found
   */
  build({ id, model, host, port, support, initial, props, readState }) {
    const settings = deviceSettings(this.config, id, model);
    const name = settings.name || `${model || 'yeelight'}-${shortId(id)}`;
    const { hap } = this.api;

    let accessory = this.cached.get(id);
    if (!accessory) {
      accessory = new this.api.platformAccessory(name, hap.uuid.generate(`${PLUGIN_NAME}:${id}`));
      accessory.context.did = id;
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      this.cached.set(id, accessory);
      this.log.info(`Added ${name} (${host}).`);
    }
    if (accessory.displayName !== name) {
      this.log.info(`Renaming ${accessory.displayName} to ${name}.`);
      accessory.updateDisplayName(name);
    }
    const endpoint = `${host}:${port}`;
    const context = accessory.context;
    if (
      context.model !== model ||
      context.endpoint !== endpoint ||
      JSON.stringify(context.support) !== JSON.stringify(support)
    ) {
      Object.assign(context, { model, endpoint, support });
      this.api.updatePlatformAccessories([accessory]);
    }

    const features = {
      brightness: support.includes('set_bright'),
      color: support.includes('set_hsv'),
      temperature: support.includes('set_ct_abx'),
    };
    if (settings.alert.enabled && !features.color) {
      this.log.warn(`${name} cannot show a colour, so it gets no alert switch.`);
    }

    const lamp = new Lamp({
      id,
      model,
      name,
      host,
      port,
      features,
      settings,
      config: this.config,
      log: this.log,
      initial,
      props,
      saved: { ...context },
      hueSat: (mired) => {
        const { hue, saturation } = hap.ColorUtils.colorTemperatureToHueAndSaturation(mired);
        return { hue, sat: saturation };
      },
    });
    lamp.on('persist', (patch) => {
      Object.assign(accessory.context, patch);
      this.api.updatePlatformAccessories([accessory]);
    });
    lamp.on('lost', (err) => {
      // A lamp that does not answer may have a new address. Only one that
      // could not be reached at all is worth a sweep; one that took the
      // connection and said nothing is where we think it is.
      this.discovery.search();
      if (err && err.unreachable) this.discovery.sweep();
    });

    const view = new LampAccessory(this.api, accessory, lamp, this.log);
    this.lamps.set(id, { lamp, accessory, view });
    lamp.start({ readState });
    this.log.info(`Initialized ${name} (${endpoint}).`);
  }

  forget(id, accessory, why) {
    this.log.info(`Removing ${accessory.displayName}: ${why}.`);
    this.cached.delete(id);
    const entry = this.lamps.get(id);
    if (entry) entry.lamp.close();
    this.lamps.delete(id);
    this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
  }

  shutdown() {
    this.stopped = true;
    this.discovery.stop();
    for (const { lamp } of this.lamps.values()) lamp.close();
  }
}

module.exports = { Platform, PLUGIN_NAME, PLATFORM_NAME };
