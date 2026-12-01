'use strict';

// One lamp: its cached state, what HomeKit has asked of it, and how that gets
// to the lamp. It speaks HomeKit's units (mired, 0-100) to the outside and
// knows nothing about HAP itself - the accessory layer calls the write*
// methods and listens to 'update'.

const { EventEmitter } = require('node:events');
const { Connection, LinkError } = require('../wire/connection');
const { Commander } = require('../wire/commander');
const { plan, CT_MODE } = require('./planner');
const { BurstFilter } = require('./bursts');
const { NightMode } = require('./night');
const { Alert } = require('./alert');

// A write that would wake the lamp, arriving this soon after HomeKit switched
// it off, is the tail of the same gesture: on 2026-10-10 a drag to zero
// reached the plugin as the Off followed by the 41% the finger had passed,
// and the 41% lit the lamp again.
const OFF_TAIL = 2000;
// How long an On or Off the lamp missed is kept for the moment it answers.
const MISSED_POWER_FOR = 30 * 60000;

/**
 * @typedef {'On'|'Brightness'|'Hue'|'Saturation'|'ColorTemperature'|'Moonlight'|'Alert'} Key
 * @typedef {Partial<Record<Key, number|boolean>>} Update
 *
 * @typedef {object} Adaptive  what the accessory layer tells the lamp about
 *                             Adaptive Lighting
 * @property {() => boolean} active
 * @property {() => any} capture     a copy of the running schedule, or null
 * @property {(saved: any) => boolean} resume
 */

/** @type {Adaptive} */
const NO_ADAPTIVE = {
  active: () => false,
  capture: () => null,
  resume: () => false,
};

const DESIRED_KEY = { power: 'power', bright: 'bright', ct: 'mired', hue: 'hue', sat: 'sat' };

/**
 * Events:
 *  - 'update' (Update)          values HomeKit should be told
 *  - 'persist' (object)         fields to save in the accessory's context
 *  - 'lost' (Error)             a command could not reach the lamp
 *  - 'night' (string|null)      night mode found (its property) or absent
 */
class Lamp extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.id
   * @param {string} o.model
   * @param {string} o.name
   * @param {string} o.host
   * @param {number} o.port
   * @param {{brightness: boolean, color: boolean, temperature: boolean}} o.features
   * @param {import('../config').DeviceSettings} o.settings
   * @param {import('../config').Config} o.config
   * @param {any} o.log
   * @param {{power?: boolean, bright?: number, mired?: number, hue?: number, sat?: number, colorMode?: number}} [o.initial]
   * @param {Record<string, string>} [o.props]   live state from an announcement
   * @param {any} [o.saved]       what an earlier launch kept in the context
   * @param {(mired: number) => {hue: number, sat: number}} [o.hueSat]
   */
  constructor(o) {
    super();
    this.id = o.id;
    this.model = o.model;
    this.name = o.name;
    this.features = o.features;
    this.settings = o.settings;
    this.transitions = o.config.transitions;
    this.log = o.log;
    this.hueSat = o.hueSat || null;
    /** @type {Adaptive} */
    this.adaptive = NO_ADAPTIVE;

    const c = o.config.connection;
    this.coalesce = c.coalesce;
    this.staleAfter = c.staleAfter;
    this.echoWindow = c.echoWindow;

    this.connection = new Connection({
      host: o.host,
      port: o.port,
      connectTimeout: c.connectTimeout,
      keepAlive: c.keepAlive,
    });
    this.commander = new Commander(
      this.connection,
      { timeout: c.timeout, recoverWithin: c.recoverWithin, quota: c.quota },
      this.log,
      () => this.tag
    );
    this.connection.on('props', (props) => this.ingest(props, { live: true }));
    this.connection.on('connected', () => this.onConnected());
    this.connection.on('closed', () => {
      this.powerSure = false;
    });
    this.connection.on('garbage', (what) =>
      this.log.debug(`${this.tag}: ignoring ${what}`)
    );
    this.commander.on('answered', () => this.onAnswered());
    this.commander.on('lost', (err) => this.emit('lost', err));

    // The cache. Brightness and colours in HomeKit's units; the temperature in
    // mired, which is what HomeKit and Adaptive Lighting write.
    const initial = o.initial || {};
    this.power = !!initial.power;
    // Whether `power` is the lamp's own word on a socket open ever since. The
    // lamp reports every change to every open connection (spec 4.3), so
    // while that holds an On for a lamp that is on needs no command.
    this.powerSure = false;
    this.bright = initial.bright;
    this.mired = initial.mired;
    this.hue = initial.hue;
    this.sat = initial.sat;
    this.colorMode = initial.colorMode;

    // What HomeKit asked for and has not gone out yet.
    /** @type {any} */
    this.desired = null;
    this.desiredBackground = false;
    /** @type {Promise<void>|null} */
    this.pending = null;
    /** @type {{resolve: Function, reject: Function}|null} */
    this.settle = null;
    /** @type {NodeJS.Timeout|null} */
    this.flushTimer = null;
    // The flush whose commands are on the wire. Only one: a slider streams
    // writes faster than a lamp on Wi-Fi answers, and what arrives meanwhile
    // gathers and goes out as one the moment it lands.
    /** @type {Promise<unknown>|null} */
    this.inflight = null;
    this.leavingNight = false;
    /** @type {Map<string, {value: string, at: number}>} */
    this.commanded = new Map();
    this.offAt = 0;
    this.lastHeard = 0;
    this.lastRefresh = 0;
    this.stateUnread = false;
    /** @type {{power: boolean, at: number}|null} */
    this.powerIntent = null;
    /** @type {{power: boolean, at: number}|null} */
    this.missedPower = null;
    this.bursts = new BurstFilter();
    this.closed = false;

    const saved = o.saved || {};
    this.night = new NightMode(this, {
      enabled: o.settings.moonlight,
      prop: saved.moonlightProp || null,
      on: !!saved.nightOn,
      snapshot: saved.moonlightSnapshot || null,
    });
    this.alert =
      o.settings.alert.enabled && o.features.color
        ? new Alert(this, o.settings.alert, saved.alert)
        : null;

    if (o.props) this.ingest(o.props, { live: false });
  }

  get tag() {
    return `${this.name} (${this.connection.host})`;
  }

  get endpoint() {
    return this.connection.endpoint;
  }

  /** Starts what a lamp does on its own once it exists. */
  start({ readState = false } = {}) {
    if (readState) this.refreshState();
    this.night.start();
  }

  close() {
    this.closed = true;
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.bursts.cancel();
    this.connection.reset('shutting down');
  }

  /** @returns {Promise<any[]>} */
  command(method, params, options) {
    return this.commander.run(method, params, options);
  }

  // ---------------------------------------------------------------- HomeKit

  /** The value HomeKit reads, always from memory. */
  read(key) {
    this.refreshIfStale();
    return this.current(key);
  }

  current(key) {
    switch (key) {
      case 'On':
        return this.power;
      case 'Brightness':
        return this.bright;
      case 'Hue':
        return this.hue;
      case 'Saturation':
        return this.sat;
      case 'ColorTemperature':
        return this.mired;
      case 'Moonlight':
        return this.night.on;
      case 'Alert':
        return !!(this.alert && this.alert.active);
      default:
        return undefined;
    }
  }

  writeOn(value) {
    this.heard('On', value);
    this.accepted(this.setPower(!!value), ['On']);
  }

  writeBrightness(value) {
    this.heard('Brightness', value);
    const bright = Number(value);
    const base = this.power ? Number(this.bright) || 0 : 0;
    const seen = this.bursts.write(bright, base);
    if (!seen.burst) {
      this.accepted(this.setBrightness(bright), ['Brightness']);
      return;
    }
    this.log.info(
      `${this.tag}: Brightness=${bright} is part of a burst from ${this.bursts.base}, keeping ${seen.choice}.`
    );
    if (seen.changed) {
      this.accepted(this.setBrightness(seen.choice), ['Brightness']);
    }
    this.bursts.extend(() => this.burstEnded());
  }

  // HomeKit is told the value chosen, since the hub keeps the last one it
  // sent. The curve's temperature for it goes out too when HomeKit already
  // holds that value: telling HomeKit a value it holds changes nothing, so
  // HAP would never compute the temperature for it.
  burstEnded() {
    const { choice } = this.bursts;
    const mired = this.bursts.temperatures.get(choice);
    if (mired !== undefined && this.bursts.last === choice) {
      this.applyCurveTemperature(mired);
    }
    this.reflect({ Brightness: choice });
  }

  // Straight onto the desired state rather than through setTemperature: the
  // burst usually closes while the wake is still on the wire, and
  // setTemperature would only remember a temperature for a lamp it still
  // thinks is off - which the wake's own effect then overwrites.
  applyCurveTemperature(mired) {
    const waking =
      this.power || this.inflight || (this.desired && this.desired.power === true);
    if (!waking) {
      this.mired = mired;
      return;
    }
    this.accepted(this.applyState({ mired }), ['ColorTemperature']);
  }

  writeHue(value) {
    this.heard('Hue', value);
    this.accepted(this.setColor({ hue: Number(value) }), ['Hue']);
  }

  writeSaturation(value) {
    this.heard('Saturation', value);
    this.accepted(this.setColor({ sat: Number(value) }), ['Saturation']);
  }

  /**
   * @param {number} mired
   * @param {{adaptive?: boolean}} [how]  `adaptive` for Adaptive Lighting's
   *   own nudges, which HAP marks with its controller in the write's context
   */
  writeColorTemperature(mired, { adaptive = false } = {}) {
    if (!adaptive) this.heard('ColorTemperature', mired);
    if (adaptive) {
      // Every curve temperature that follows a burst write is kept against
      // that write's brightness. Those that follow a write the burst dropped
      // are dropped with it: on 2026-10-12 the last of them put the lamp at
      // 4950 K under a kept 100%.
      this.bursts.noteTemperature(mired);
      if (this.bursts.open) {
        this.log.debug(`${this.tag}: dropping a curve temperature inside a burst.`);
        return;
      }
    }
    this.accepted(this.setTemperature(mired, adaptive), ['ColorTemperature']);
  }

  writeMoonlight(value) {
    this.heard('Moonlight', value);
    this.accepted(this.night.set(!!value), ['Moonlight']);
  }

  writeAlert(value) {
    this.heard('Alert', value);
    if (!this.alert) return;
    this.accepted(this.alert.set(!!value), ['Alert']);
  }

  /** HAP-NodeJS is about to end a running Adaptive Lighting transition. */
  beforeAdaptiveOff() {
    if (this.alert) this.alert.rememberPreBatch();
  }

  identify() {
    if (!this.power) {
      this.log.info(`${this.tag}: identify - the lamp is off, nothing to flash.`);
      return;
    }
    // start_cf is accepted only while the lamp is on (spec 4.1). Two pulses
    // at its own white, then back to where it was (action 0).
    const kelvin = Math.min(
      Math.max(Math.round(10 ** 6 / (this.mired || 250)), 1700),
      6500
    );
    const pulse = `400,2,${kelvin},100,400,2,${kelvin},1`;
    this.command('start_cf', [4, 0, `${pulse},${pulse}`]).catch((err) =>
      this.log.warn(`${this.tag}: identify failed: ${err.message}`)
    );
  }

  // One line per HomeKit write, with the gap since the previous one: the log
  // is stamped to the second, and the order and spacing of writes within a
  // second is what a gesture is made of.
  heard(characteristic, value) {
    if (this.alert) {
      this.alert.rememberPreBatch();
      if (characteristic !== 'Alert') this.alert.cancelPendingRestore();
    }
    const now = Date.now();
    const gap = this.lastHeard ? now - this.lastHeard : 0;
    this.lastHeard = now;
    this.log.info(`${this.tag}: HomeKit set ${characteristic}=${value} (+${gap} ms).`);
  }

  // HomeKit is told a write was accepted at once, not when the lamp confirms
  // it: a handler that takes too long is warned about at three seconds and
  // abandoned at ten, and a colour wheel streams writes faster than a lamp on
  // Wi-Fi answers. If the command never lands, HomeKit is put back to what
  // the lamp is known to be.
  /**
   * @param {Promise<unknown>} promise
   * @param {Key[]} keys
   */
  accepted(promise, keys) {
    promise.catch((err) => {
      this.log.warn(
        `${this.tag}: ${err.message || err} - putting HomeKit back to the lamp's state.`
      );
      /** @type {Update} */
      const values = {};
      for (const key of keys) values[key] = this.current(key);
      this.reflect(values);
    });
  }

  /** @param {Update} values */
  reflect(values) {
    /** @type {Update} */
    const out = {};
    for (const [key, value] of Object.entries(values)) {
      if (value !== undefined && value !== null && !Number.isNaN(value)) out[key] = value;
    }
    if (Object.keys(out).length) this.emit('update', out);
  }

  // ---------------------------------------------------------------- intents

  setPower(power) {
    // An explicit On ends the tail window at once.
    this.offAt = power ? 0 : Date.now();
    const intent = { power, at: Date.now() };
    this.powerIntent = intent;
    this.missedPower = null;
    return this.sendPower(intent);
  }

  // An automation writes once and moves on: at 07:47 on 2026-10-24 the dawn
  // Off reached a lamp with a failing link, was given up, and the lamp burned
  // on while the others went dark. A missed On or Off is kept and goes again
  // the next time the lamp answers anything.
  sendPower(intent) {
    const result = this.applyState({ power: intent.power, force: true });
    result.catch(() => {
      if (this.powerIntent !== intent) return;
      if (Date.now() - intent.at > MISSED_POWER_FOR) return;
      this.missedPower = intent;
      this.log.warn(
        `${this.tag}: ${intent.power ? 'On' : 'Off'} did not reach the lamp - it goes again once the lamp answers.`
      );
    });
    return result;
  }

  setBrightness(bright) {
    this.night.endByWrite();
    // Zero is how HomeKit says "off" through the slider, and on a grouped
    // tile the slider is the only control. The firmware has no zero.
    if (!(bright > 0)) return this.setPower(false);
    return this.applyState({ power: true, bright });
  }

  setColor(patch) {
    if (!Object.values(patch).some(Number.isFinite)) return Promise.resolve();
    this.night.endByWrite();
    return this.applyState({ power: true, ...patch });
  }

  setTemperature(mired, adaptive) {
    // Adaptive Lighting's nudges would wash an alert colour out within the
    // minute, and end night mode outright. Kept, so the way back lands on the
    // curve where it stands then.
    if (adaptive && ((this.alert && this.alert.active) || this.night.on)) {
      this.log.debug(`${this.tag}: holding an Adaptive Lighting nudge back.`);
      this.mired = mired;
      return Promise.resolve();
    }
    // A write that ends night mode has to reach the lamp even when its value
    // is the one already known: the mode only ends when a command lands.
    const leaving = this.night.on;
    this.night.endByWrite();
    if (
      !leaving &&
      this.colorMode === CT_MODE &&
      Number.isFinite(this.mired) &&
      Math.round(this.mired) === Math.round(mired)
    ) {
      return Promise.resolve();
    }
    // Adaptive Lighting drifts the temperature on its own schedule and must
    // never switch the lamp on to do it. Its own writes say so in their
    // context, which holds even before the controller is known to be active.
    if (adaptive || this.adaptive.active()) {
      if (!this.power) {
        this.mired = mired;
        return Promise.resolve();
      }
      return this.applyState({ mired }, { background: adaptive });
    }
    return this.applyState({ power: true, mired });
  }

  // ---------------------------------------------------------------- flushing

  // HomeKit writes On, Brightness and ColorTemperature as separate calls in
  // the same instant. Merging them into one flush turns a scene into one
  // command instead of the burst the lamp answers by hanging up.
  /**
   * @param {any} patch
   * @param {{background?: boolean}} [options]
   * @returns {Promise<void>}
   */
  applyState(patch, { background = false } = {}) {
    const desired = this.desired || {};
    this.desiredBackground = this.desired
      ? this.desiredBackground && background
      : background;
    const next = { ...patch };

    // A write asking for power so its value lands must not undo an Off that
    // arrived in the same window...
    if (next.power === true && !next.force && desired.power === false) {
      delete next.power;
    }
    // ...nor one that has just gone out.
    const sinceOff = Date.now() - this.offAt;
    if (next.power === true && !next.force && sinceOff < OFF_TAIL) {
      delete next.power;
      this.log.info(
        `${this.tag}: ${JSON.stringify(next)} came ${sinceOff} ms after HomeKit switched the lamp off - not waking it.`
      );
    }

    this.desired = Object.assign(desired, next);

    if (!this.pending) {
      this.pending = new Promise((resolve, reject) => {
        this.settle = { resolve, reject };
      });
      // A fixed window, not a sliding one, so a stream of slider writes
      // still reaches the lamp instead of starving.
      this.flushTimer = setTimeout(() => this.flush(), this.coalesce);
    }
    return this.pending;
  }

  /** What is still gathering, and a way to take part of it back. */
  pendingState() {
    return this.desired || {};
  }

  discardPending(keys) {
    const { desired } = this;
    if (!desired) return;
    for (const key of keys) delete desired[key];
    // Power was there only to carry the values just dropped; an explicit
    // On or Off carries `force` and stays.
    if (desired.power === true && !desired.force) delete desired.power;
  }

  flush() {
    this.flushTimer = null;
    if (this.inflight || this.closed) return;

    const { settle } = this;
    let desired = this.desired;
    const background = this.desiredBackground;
    this.desired = null;
    this.desiredBackground = false;
    this.pending = null;
    this.settle = null;
    if (!settle) return;
    if (!desired) {
      settle.resolve();
      return;
    }

    desired = this.applyPowerOnDefaults(desired);
    const leavingNight = this.leavingNight;
    this.leavingNight = false;
    const { steps, remember } = plan(desired, this.known(), {
      transitions: this.transitions,
      leavingNight,
    });
    if (remember) this.remember(remember);
    if (!steps.length) {
      settle.resolve();
      return;
    }

    // Queued in one go, so the flush takes consecutive slots. What each step
    // claims is recorded now, not when it lands: the lamp's announcement can
    // arrive in the same read as the reply and is handled first.
    const runs = steps.map((step) => {
      this.noteCommanded(step.claims);
      return this.command(step.method, step.params, { background }).then(() =>
        this.applyEffect(step.effect, desired.defaulted)
      );
    });
    for (const run of runs) run.catch(() => {});
    const inflight = Promise.all(runs);
    this.inflight = inflight;
    const landed = () => {
      this.inflight = null;
      if (this.pending && !this.flushTimer) this.flush();
    };
    inflight.then(
      () => {
        settle.resolve();
        landed();
      },
      (err) => {
        settle.reject(err);
        landed();
      }
    );
  }

  known() {
    return {
      power: this.power,
      powerSure: this.powerSure,
      bright: this.bright,
      mired: this.mired,
      hue: this.hue,
      sat: this.sat,
    };
  }

  remember(desired) {
    if (desired.bright !== undefined) this.bright = Number(desired.bright);
    if (desired.mired !== undefined) this.mired = desired.mired;
    if (desired.hue !== undefined) this.hue = Number(desired.hue);
    if (desired.sat !== undefined) this.sat = Number(desired.sat);
  }

  // A bare On - a tap, a widget, Siri - brings a lamp back wherever it was
  // left, which after an evening at 10% is not what anyone means. A lamp
  // told how to wake comes up white at its configured brightness; a lamp with
  // Adaptive Lighting running wakes on the curve. Decided at flush time: by
  // now a scene carrying its own values has landed in the same patch.
  applyPowerOnDefaults(desired) {
    if (desired.power !== true || this.power) return desired;
    if (
      desired.bright !== undefined ||
      desired.hue !== undefined ||
      desired.sat !== undefined ||
      desired.mired !== undefined
    ) {
      return desired;
    }
    const { brightness, kelvin } = this.settings.powerOn;
    const patch = {};
    if (brightness) patch.bright = brightness;
    let mired;
    if (this.adaptive.active()) mired = this.mired;
    else if (kelvin) mired = 10 ** 6 / kelvin;
    else if (brightness) mired = this.mired;
    if (this.features.temperature && Number.isFinite(mired)) patch.mired = mired;
    if (!Object.keys(patch).length) return desired;
    this.log.debug(`${this.tag}: waking with ${JSON.stringify(patch)} on a bare On.`);
    // Kept, so HomeKit is told: values the lamp takes that no controller
    // wrote, which it would otherwise go on showing the old ones of.
    return { ...desired, ...patch, defaulted: patch };
  }

  applyEffect(effect, defaulted) {
    if (effect.power !== undefined) this.poweredBy(effect.power);
    if (effect.bright !== undefined) this.bright = effect.bright;
    if (effect.hue !== undefined) this.hue = effect.hue;
    if (effect.sat !== undefined) this.sat = effect.sat;
    if (effect.colorMode !== undefined) this.colorMode = effect.colorMode;
    if (effect.mired !== undefined) {
      this.mired = effect.mired;
      this.temperatureApplied(effect.mired);
    }
    if (defaulted) {
      this.reflect({
        Brightness: defaulted.bright !== undefined ? this.bright : undefined,
        ColorTemperature:
          defaulted.mired !== undefined ? Math.round(this.mired) : undefined,
      });
    }
  }

  // A command of ours changed the lamp's power. HomeKit hears it from here:
  // the lamp's announcement of it is our echo and is held back. Right when
  // HomeKit asked with On; necessary when it came from a brightness - a drag
  // to zero switched the lamp off under a tile still showing it lit.
  poweredBy(power) {
    this.power = power;
    this.powerSure = this.connection.open;
    if (!power) this.night.onPower(false);
    this.reflect({ On: power });
  }

  // With Adaptive Lighting on, HAP keeps Hue and Saturation in step itself;
  // a temperature set any other way has to tell HomeKit the colour it means.
  temperatureApplied(mired) {
    if (this.adaptive.active() || !this.hueSat || !this.features.color) return;
    const { hue, sat } = this.hueSat(mired);
    this.hue = hue;
    this.sat = sat;
    this.reflect({ Hue: hue, Saturation: sat });
  }

  noteCommanded(claims) {
    const at = Date.now();
    for (const [prop, value] of Object.entries(claims)) {
      if (value !== undefined && value !== null) {
        this.commanded.set(prop, { value: String(value), at });
      }
    }
  }

  // Whether a change the lamp reports is news for HomeKit. Our own echo is
  // not: the controller holds the value it asked for, and the lamp confirming
  // one a finger has already moved past drags the slider backwards.
  publishable(prop, value) {
    const key = DESIRED_KEY[prop];
    if (key && this.desired && this.desired[key] !== undefined) return false;
    const commanded = this.commanded.get(prop);
    if (!commanded) return true;
    if (Date.now() - commanded.at > this.echoWindow) return true;
    return String(value) !== commanded.value;
  }

  // ---------------------------------------------------------------- the lamp

  /**
   * State the lamp reported - a notification on the open socket (`live`), an
   * announcement, or a get_prop. The cache always follows it; HomeKit hears
   * only what is not our own echo.
   * @param {Record<string, any>} props
   * @param {{live: boolean}} how
   */
  ingest(props, { live }) {
    // Power first: what the other properties mean can depend on it. A wake
    // into night mode announces nl_br ahead of power in the same message.
    const keys = Object.keys(props).sort(
      (a, b) => Number(b === 'power') - Number(a === 'power')
    );
    if (live && keys.includes('power')) this.missedPower = null;
    for (const key of keys) {
      const value = props[key];
      if (value === undefined || value === null || value === '') continue;
      this.ingestOne(key, value);
    }
  }

  ingestOne(prop, value) {
    switch (prop) {
      case 'power': {
        const on = value === 'on';
        this.power = on;
        this.powerSure = this.connection.open;
        if (!on) this.night.onPower(false);
        if (this.publishable('power', value)) this.reflect({ On: on });
        break;
      }
      case 'bright': {
        // In night mode the lamp goes on reporting the daylight brightness it
        // will return to; what is lit is nl_br.
        if (this.night.on) break;
        this.bright = Number(value);
        if (this.publishable('bright', value)) this.reflect({ Brightness: this.bright });
        break;
      }
      case 'nl_br':
      case 'active_mode': {
        this.night.onProp(prop, value);
        if (prop === 'nl_br' && this.night.on) {
          this.bright = Number(value);
          this.reflect({ Brightness: this.bright });
        }
        break;
      }
      case 'ct': {
        const kelvin = Number(value);
        if (!(kelvin > 0)) break;
        this.mired = 10 ** 6 / kelvin;
        if (this.publishable('ct', value)) {
          this.reflect({ ColorTemperature: Math.round(this.mired) });
        }
        break;
      }
      case 'hue':
      case 'sat': {
        const number = Number(value);
        if (!Number.isFinite(number)) break;
        this[prop] = number;
        if (this.publishable(prop, value)) {
          this.reflect(prop === 'hue' ? { Hue: number } : { Saturation: number });
        }
        break;
      }
      case 'color_mode':
        this.colorMode = Number(value);
        break;
      default:
        break;
    }
  }

  /** A lamp's announcement says where it is now. */
  relocate(host, port) {
    if (host === this.connection.host && port === this.connection.port) return;
    this.log.info(`${this.tag}: moved to ${host}:${port}.`);
    this.connection.moveTo(host, port);
    this.emit('persist', { endpoint: `${host}:${port}` });
  }

  onConnected() {
    if (this.stateUnread) {
      this.stateUnread = false;
      this.refreshState();
    }
    this.night.onConnected();
  }

  // The lamp has just answered: whatever it missed can go now.
  onAnswered() {
    const missed = this.missedPower;
    if (missed) {
      this.missedPower = null;
      if (this.powerIntent === missed && Date.now() - missed.at <= MISSED_POWER_FOR) {
        this.log.info(
          `${this.tag}: answering again - sending the ${missed.power ? 'On' : 'Off'} it missed.`
        );
        this.accepted(this.sendPower(missed), ['On']);
      }
    }
    if (this.alert) this.alert.onAnswered();
  }

  /** Everything the lamp is, in one background command. */
  refreshState() {
    const props = ['power', 'bright', 'ct', 'hue', 'sat', 'color_mode'];
    for (const prop of this.night.props()) if (!props.includes(prop)) props.push(prop);
    this.lastRefresh = Date.now();
    return this.command('get_prop', props, { background: true })
      .then((values) => {
        const read = {};
        props.forEach((prop, i) => {
          read[prop] = values[i];
        });
        this.ingest(read, { live: false });
      })
      .catch((err) => {
        // Read on the first connection that gets through.
        if (err instanceof LinkError && err.unreachable) this.stateUnread = true;
        this.log.warn(`${this.tag}: could not read the lamp's state: ${err.message}.`);
      });
  }

  // At most one refresh per staleAfter, and never one HomeKit waits on.
  refreshIfStale() {
    const now = Date.now();
    if (now - this.lastRefresh < this.staleAfter) return;
    this.lastRefresh = now;
    const props = ['power', ...this.night.props()];
    this.command('get_prop', props, { background: true })
      .then((values) => {
        const read = {};
        props.forEach((prop, i) => {
          read[prop] = values[i];
        });
        this.ingest(read, { live: false });
      })
      .catch((err) =>
        this.log.debug(`${this.tag}: background refresh failed: ${err.message}.`)
      );
  }
}

module.exports = { Lamp, OFF_TAIL, MISSED_POWER_FOR };
