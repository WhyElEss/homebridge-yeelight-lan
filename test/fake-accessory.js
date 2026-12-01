'use strict';

// Just enough of Homebridge's PlatformAccessory, over a real HAP Accessory.

const { EventEmitter } = require('node:events');
const hap = require('@homebridge/hap-nodejs');

const { AccessoryEventTypes, CharacteristicWarningType } = hap;

class FakePlatformAccessory extends EventEmitter {
  constructor(displayName, uuid) {
    super();
    this.displayName = displayName;
    this.UUID = uuid;
    this.context = {};
    /** Characteristic warnings above debug level: what Homebridge logs without -D. */
    this.warnings = [];
    this._accessory = new hap.Accessory(displayName, uuid);
    // Homebridge listens for these itself and sends debug-level ones to
    // log.debug (homebridge 2.5.1 dist/bridgeService.js). With no listener
    // HAP-NodeJS prints every one of them, debug or not, with console.warn.
    // setProps clamping the stored value - a new ColorTemperature at HAP's
    // default 140 when the range is narrowed to 154 - is debug-level.
    this._accessory.on(AccessoryEventTypes.CHARACTERISTIC_WARNING, (warning) => {
      if (warning.type === CharacteristicWarningType.DEBUG_MESSAGE) return;
      this.warnings.push(warning);
      console.warn(`[${warning.originatorChain.join('@')}] ${warning.message}`);
    });
  }
  get services() {
    return this._accessory.services;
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

module.exports = { FakePlatformAccessory };
