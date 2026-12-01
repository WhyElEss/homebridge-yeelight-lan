'use strict';

// The HAP side of one lamp: one accessory per lamp, the light as its primary
// service and the night-mode and alert switches beside it as Switch services
// told apart by subtype. How the Home app draws them - one tile or several -
// is the owner's choice ("Show as separate tiles"), not ours.
//
// Two rules hold everywhere here:
// - handlers answer at once and leave the lamp to the Lamp object;
// - values go to HomeKit with updateValue, never setValue: a write is what
//   takes Adaptive Lighting down.

const ALERT = 'alert';
const MOONLIGHT = 'moonlight';

// Colour temperature ranges by model, in Kelvin. A bslamp3's is measured only
// indirectly: its firmware accepts any value, so the range cannot be probed.
// The others are as the plugin this one replaces had them.
const KELVIN = {
  bslamp: [1700, 6500],
  color5: [1700, 6500],
  default: [2700, 6500],
};

/** @param {string} model */
function kelvinRange(model) {
  return KELVIN[model] || KELVIN[String(model).replace(/\d+$/, '')] || KELVIN.default;
}

/**
 * The mired range HomeKit is told: the lamp's own, inside the 140-500 HomeKit
 * defines for the characteristic and computes Adaptive Lighting against.
 * @param {string} model
 */
function miredRange(model) {
  const [minK, maxK] = kelvinRange(model);
  return {
    minValue: Math.max(140, Math.ceil(10 ** 6 / maxK)),
    maxValue: Math.min(500, Math.floor(10 ** 6 / minK)),
  };
}

/**
 * The values HomeKit last held for the light, which Homebridge kept with the
 * accessory - where a lamp rebuilt from the cache starts until it is read.
 * @param {any} accessory
 * @param {any} hap
 */
function rememberedState(accessory, hap) {
  const { Service, Characteristic } = hap;
  const light = accessory.getService(Service.Lightbulb);
  if (!light) return {};
  const value = (type) =>
    light.testCharacteristic(type) ? light.getCharacteristic(type).value : undefined;
  const number = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
  const mired = number(value(Characteristic.ColorTemperature));
  return {
    power: value(Characteristic.On) === true,
    bright: number(value(Characteristic.Brightness)),
    mired: mired > 0 ? mired : undefined,
    hue: number(value(Characteristic.Hue)),
    sat: number(value(Characteristic.Saturation)),
  };
}

class LampAccessory {
  /**
   * @param {any} api        Homebridge API
   * @param {any} accessory  PlatformAccessory
   * @param {import('./lamp/lamp').Lamp} lamp
   * @param {any} log
   */
  constructor(api, accessory, lamp, log) {
    this.hap = api.hap;
    this.accessory = accessory;
    this.lamp = lamp;
    this.log = log;
    const { Service, Characteristic } = this.hap;
    const name = accessory.displayName;

    // The Name here follows the config on every launch. Homebridge's
    // updateDisplayName does not touch it (its own source says so), and on
    // 2026-11-30 a lamp renamed Main -> Master Bedroom kept the old one.
    accessory
      .getService(Service.AccessoryInformation)
      .updateCharacteristic(Characteristic.Name, name)
      .updateCharacteristic(Characteristic.Manufacturer, 'Yeelight')
      .updateCharacteristic(Characteristic.Model, lamp.model || 'unknown')
      .updateCharacteristic(Characteristic.SerialNumber, lamp.id);
    accessory.on('identify', () => lamp.identify());

    this.light =
      accessory.getService(Service.Lightbulb) || accessory.addService(Service.Lightbulb, name);
    this.light.setPrimaryService(true);
    this.light.updateCharacteristic(Characteristic.Name, name);

    /** @type {Map<string, any>} key -> characteristic */
    this.chars = new Map();
    this.bind('On', this.light, Characteristic.On, (v) => lamp.writeOn(v));
    if (lamp.features.brightness) {
      this.bind('Brightness', this.light, Characteristic.Brightness, (v) =>
        lamp.writeBrightness(v)
      );
    }
    if (lamp.features.color) {
      this.bind('Hue', this.light, Characteristic.Hue, (v) => lamp.writeHue(v));
      this.bind('Saturation', this.light, Characteristic.Saturation, (v) =>
        lamp.writeSaturation(v)
      );
    }
    if (lamp.features.temperature) {
      const ct = this.light.getCharacteristic(Characteristic.ColorTemperature);
      ct.setProps(miredRange(lamp.model));
      this.bind('ColorTemperature', this.light, Characteristic.ColorTemperature, (v, context) =>
        lamp.writeColorTemperature(Number(v), {
          adaptive: !!(context && this.controller && context.controller === this.controller),
        })
      );
      if (lamp.features.brightness) this.adaptiveLighting();
    }

    this.switches();
    lamp.on('update', (values) => this.update(values));
    lamp.on('night', () => this.switches());
  }

  /**
   * @param {string} key
   * @param {any} service
   * @param {any} type
   * @param {(value: any, context: any) => void} write
   */
  bind(key, service, type, write) {
    const characteristic = service.getCharacteristic(type);
    characteristic
      .onGet(() => this.forHomeKit(key, this.lamp.read(key), characteristic))
      .onSet((value, context) => {
        write(value, context);
      });
    this.chars.set(key, characteristic);
    const now = this.lamp.current(key);
    if (now !== undefined) characteristic.updateValue(this.forHomeKit(key, now, characteristic));
  }

  /** A value in the shape and range the characteristic accepts. */
  forHomeKit(key, value, characteristic) {
    if (value === undefined || value === null) return characteristic.value;
    if (typeof value === 'boolean') return value;
    const { minValue, maxValue } = characteristic.props;
    let number = Math.round(Number(value));
    if (!Number.isFinite(number)) return characteristic.value;
    if (typeof minValue === 'number') number = Math.max(number, minValue);
    if (typeof maxValue === 'number') number = Math.min(number, maxValue);
    return number;
  }

  /** @param {import('./lamp/lamp').Update} values */
  update(values) {
    for (const [key, value] of Object.entries(values)) {
      const characteristic = this.chars.get(key);
      if (!characteristic) continue;
      characteristic.updateValue(this.forHomeKit(key, value, characteristic));
    }
  }

  // HAP-NodeJS runs Adaptive Lighting: the hub sends a schedule, and HAP
  // writes the curve's temperature through the ColorTemperature handler
  // about once a minute, marking those writes with the controller in their
  // context. Every way HAP-NodeJS ends a transition goes through
  // disableAdaptiveLighting, which is where the lamp hears that it is about
  // to end - the door automation's own AL-off arrives a few ms before the
  // alert, and the alert has to restore what was before it.
  adaptiveLighting() {
    /** @type {any} */
    const Base = this.hap.AdaptiveLightingController;
    const lamp = this.lamp;
    class Controller extends Base {
      /** @param {any} service the Lightbulb service */
      constructor(service) {
        super(service);
      }

      disableAdaptiveLighting() {
        if (this.isAdaptiveLightingActive()) lamp.beforeAdaptiveOff();
        return super.disableAdaptiveLighting();
      }
    }
    const controller = new Controller(this.light);
    this.controller = controller;

    // The lamp hears of the controller before HAP-NodeJS does. A restart
    // restores the saved schedule inside configureController when the bridge
    // was published first, which is how Homebridge starts, and the curve's
    // first temperature is written in the same call. Before this order
    // (1.0.0-1.0.4) the lamp took that write for a person's and woke up.
    lamp.adaptive = {
      active: () => controller.isAdaptiveLightingActive(),
      // What HAP-NodeJS itself saves to ControllerStorage.
      capture: () => {
        if (!controller.isAdaptiveLightingActive()) return null;
        const saved = controller.serialize();
        return saved ? JSON.parse(JSON.stringify(saved)) : null;
      },
      // Put back exactly the way HAP-NodeJS installs a schedule the hub
      // sends: the active transition count goes back to 1 for HomeKit, the
      // minute updates resume at the curve's current point, and the schedule
      // is saved. Both members are internal to HAP-NodeJS; test/hap.test.js
      // runs this against the real library.
      resume: (saved) => {
        if (!saved || !saved.activeTransition) return false;
        if (controller.isAdaptiveLightingActive()) return false;
        try {
          /** @type {any} */ (controller).activeTransition = JSON.parse(
            JSON.stringify(saved.activeTransition)
          );
          /** @type {any} */ (controller).handleActiveTransitionUpdated();
        } catch (err) {
          this.log.warn(`${lamp.tag}: could not put Adaptive Lighting back: ${err.message}`);
          try {
            controller.disableAdaptiveLighting();
          } catch (_) {
            // nothing left to undo
          }
          return false;
        }
        return controller.isAdaptiveLightingActive();
      },
    };
    this.accessory.configureController(controller);
  }

  switches() {
    const lamp = this.lamp;
    const name = this.accessory.displayName;
    const night = lamp.night;
    // A lamp known to have the mode gets the switch. One not probed yet keeps
    // a switch HomeKit already has, answered from the first moment: on
    // 2026-10-21/22 a lamp unreachable at launch left a switch with nothing
    // behind it, and the 23:00 automation's write vanished. One the probe
    // found without the mode loses it.
    const wantNight =
      night.enabled && (night.known || (!night.probed && !!this.findSwitch(MOONLIGHT)));
    if (wantNight) {
      this.wireSwitch(MOONLIGHT, `${name} Moonlight`, 'Moonlight', (v) => lamp.writeMoonlight(v));
    } else {
      this.dropSwitch(MOONLIGHT, 'Moonlight');
    }

    if (lamp.alert) {
      this.wireSwitch(ALERT, `${name} Alert`, 'Alert', (v) => lamp.writeAlert(v));
    } else {
      this.dropSwitch(ALERT, 'Alert');
    }
  }

  findSwitch(subtype) {
    return this.accessory.getServiceById(this.hap.Service.Switch, subtype);
  }

  wireSwitch(subtype, name, key, write) {
    const { Service, Characteristic } = this.hap;
    const service =
      this.findSwitch(subtype) || this.accessory.addService(Service.Switch, name, subtype);
    service.updateCharacteristic(Characteristic.Name, name);
    // Recent iOS labels a service inside an accessory by ConfiguredName and
    // falls back to the accessory's name without it - two switches both
    // called after the lamp. Written only when empty, so a rename in the Home
    // app sticks.
    if (!service.testCharacteristic(Characteristic.ConfiguredName)) {
      service.addOptionalCharacteristic(Characteristic.ConfiguredName);
    }
    const configured = service.getCharacteristic(Characteristic.ConfiguredName);
    if (!configured.value) configured.updateValue(name);
    this.bind(key, service, Characteristic.On, (v) => write(!!v));
  }

  dropSwitch(subtype, key) {
    const service = this.findSwitch(subtype);
    this.chars.delete(key);
    if (!service) return;
    this.accessory.removeService(service);
    this.log.info(`${this.lamp.tag}: removed the ${key} switch.`);
  }
}

module.exports = { LampAccessory, rememberedState, miredRange, kelvinRange, ALERT, MOONLIGHT };
