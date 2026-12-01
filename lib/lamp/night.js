'use strict';

// Night mode - "moonlight" in Yeelight's vocabulary - is a state of the
// firmware: the lamp at its dimmest in a fixed warm amber (#FF9000 on a
// bslamp3) that no brightness and temperature reproduce. set_power enters it
// with mode 5 (spec 4.1). The lamp reports it through active_mode, which the
// spec marks ceiling-light-only and a bedside lamp answers with "", or nl_br,
// the night light's brightness. So both are asked for, once, and the answer
// decides which one this lamp's mode is read from.
//
// Facts measured on these lamps (2026-08-30, 2026-10-12):
// - any set_ct_abx or set_bright ends the mode, even one that changes nothing;
//   set_hsv ends it too but keeps the night light's 1%;
// - switched off in night mode, a lamp goes on reporting nl_br 1, and its next
//   plain power-on is daylight - so the mode belongs to a lit lamp;
// - whether set_scene ends the mode is NOT verified, so leaving it never uses
//   set_scene.

const { LinkError } = require('../wire/connection');

const NIGHT_LIGHT = 5;
const CT_POWER_MODE = 1;
const HSV_MODE = 3;
// The night light lights at this; HomeKit is told so before the lamp says it.
const NIGHT_BRIGHTNESS = 1;

class NightMode {
  /**
   * @param {import('./lamp').Lamp} lamp
   * @param {{enabled: boolean, prop: string|null, on: boolean, snapshot: any}} saved
   */
  constructor(lamp, { enabled, prop, on, snapshot }) {
    this.lamp = lamp;
    this.enabled = enabled;
    /** @type {string|null} which property tells this lamp's mode */
    this.prop = enabled ? prop : null;
    // Started from what the last launch knew, and only for a lamp HomeKit
    // last saw lit: at 05:02 on 2026-10-24 a restart started both lamps the
    // 23:00 automation had put in night mode from daylight, and Adaptive
    // Lighting's first temperature after it ended the mode.
    this.on = enabled && on && lamp.power;
    /** @type {any} what the lamp was lit at before the mode */
    this._snapshot = this.on ? snapshot : null;
    /** @type {Promise<void>|null} the command entering or leaving, in flight */
    this.moving = null;
    this.unprobed = false;
    // Whether the lamp has answered the probe in this launch.
    this.probed = this.prop !== null;
  }

  /** Whether this lamp can have the switch at all, as far as known. */
  get known() {
    return this.prop !== null;
  }

  get snapshot() {
    return this._snapshot;
  }

  set snapshot(value) {
    const next = value || null;
    if (JSON.stringify(next) === JSON.stringify(this._snapshot)) return;
    this._snapshot = next;
    this.lamp.emit('persist', { moonlightSnapshot: next });
  }

  /** The properties a state read should include for the mode. */
  props() {
    return this.prop ? [this.prop] : [];
  }

  start() {
    if (this.enabled && !this.prop) this.probe();
  }

  probe() {
    this.lamp
      .command('get_prop', ['active_mode', 'nl_br'], { background: true })
      .then(([activeMode, nightBrightness]) => {
        const known = (v) => v !== undefined && v !== '';
        let prop = null;
        if (known(activeMode)) prop = 'active_mode';
        else if (known(nightBrightness)) prop = 'nl_br';
        this.prop = prop;
        this.probed = true;
        this.lamp.emit('persist', { moonlightProp: prop });
        if (!prop) {
          this.lamp.emit('night', null);
          return;
        }
        this.lamp.log.info(`${this.lamp.tag}: has a night mode.`);
        const value = prop === 'active_mode' ? activeMode : nightBrightness;
        this.setOn(this.lamp.power && this.modeFrom(value));
        this.lamp.emit('night', prop);
      })
      .catch((err) => {
        if (err instanceof LinkError && err.unreachable) this.unprobed = true;
        this.lamp.log.debug(`${this.lamp.tag}: night mode probe failed: ${err.message}.`);
      });
  }

  onConnected() {
    if (!this.unprobed) return;
    this.unprobed = false;
    this.probe();
  }

  modeFrom(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) return false;
    return this.prop === 'active_mode' ? number === 1 : number > 0;
  }

  setOn(on) {
    if (on === this.on) return;
    this.on = on;
    if (!on) this.snapshot = null;
    this.lamp.emit('persist', { nightOn: on });
    this.lamp.reflect({ Moonlight: on });
  }

  /** The lamp is the authority: the Yeelight app, a scene, anyone can end it. */
  onProp(prop, value) {
    if (!this.enabled || prop !== this.prop) return;
    this.setOn(this.lamp.power && this.modeFrom(value));
  }

  /** Night mode is something a lit lamp is in. */
  onPower(on) {
    if (!on && this.on) this.setOn(false);
  }

  // A deliberate write that ends the mode is on its way. The switch goes
  // down now, not a round trip later, and the write goes out as set_ct_abx or
  // set_bright, the commands verified to end it.
  endByWrite() {
    if (!this.on) return;
    this.lamp.leavingNight = true;
    this.lamp.log.debug(`${this.lamp.tag}: night mode ends, a deliberate write is on its way.`);
    this.setOn(false);
  }

  // HomeKit repeats a tap - 70 to 190 identical writes in a second have been
  // seen from the hub. The mode moves before the await, and a repeat of a
  // move already under way waits on it instead of adding a command.
  /** @param {boolean} wanted */
  set(wanted) {
    if (!this.enabled) return Promise.resolve();
    if (this.on === wanted) return this.moving || Promise.resolve();
    const moving = wanted ? this.enter() : this.leave();
    this.moving = moving;
    const done = () => {
      if (this.moving === moving) this.moving = null;
    };
    moving.then(done, done);
    return moving;
  }

  async enter() {
    const lamp = this.lamp;
    // Taken before the command goes out: from then on the brightness known
    // is the night light's.
    const snapshot = {
      bright: lamp.bright,
      power: lamp.power,
      colorMode: lamp.colorMode,
      hue: lamp.hue,
      sat: lamp.sat,
    };
    this.setOn(true);

    // A write that arrived a few ms earlier is already past every guard and
    // waiting for its window to close: at 23:00 on 2026-08-31 an Adaptive
    // Lighting nudge went out 80 ms behind the switch and ended the mode on
    // the two lamps that were lit. Taken back here, and kept for the way out.
    const pending = lamp.pendingState();
    if (pending.mired !== undefined) lamp.mired = pending.mired;
    if (Number.isFinite(pending.bright)) snapshot.bright = pending.bright;
    lamp.discardPending(['mired', 'bright', 'hue', 'sat']);

    this.snapshot = snapshot;
    try {
      await lamp.command('set_power', [
        'on',
        'smooth',
        lamp.transitions.power,
        NIGHT_LIGHT,
      ]);
    } catch (err) {
      this.setOn(false);
      throw err;
    }
    lamp.power = true;
    /** @type {import('./lamp').Update} */
    const reflected = { On: true };
    if (lamp.features.brightness) {
      lamp.bright = NIGHT_BRIGHTNESS;
      reflected.Brightness = NIGHT_BRIGHTNESS;
    }
    lamp.reflect(reflected);
  }

  async leave() {
    const lamp = this.lamp;
    const snap = this.snapshot;
    this.setOn(false);

    // A lamp that was off before the mode goes back to off - restoring its
    // brightness instead is what lit lamps at 42% and 39%.
    if (snap && snap.power === false) {
      await lamp.applyState({ power: false, force: true });
      return;
    }

    // Putting the lamp back is also what takes it out of the mode. Adaptive
    // Lighting's nudges were held back but kept, so this lands on the curve
    // where it stands now.
    const patch = { power: true };
    /** @type {import('./lamp').Update} */
    const reflected = {};
    const colour =
      snap &&
      snap.colorMode === HSV_MODE &&
      Number.isFinite(snap.hue) &&
      Number.isFinite(snap.sat);
    if (colour) {
      patch.hue = snap.hue;
      patch.sat = snap.sat;
      reflected.Hue = snap.hue;
      reflected.Saturation = snap.sat;
    } else if (lamp.features.temperature && Number.isFinite(lamp.mired)) {
      patch.mired = lamp.mired;
      reflected.ColorTemperature = Math.round(lamp.mired);
    }
    const bright = snap && snap.bright;
    if (lamp.features.brightness && Number.isFinite(bright)) {
      patch.bright = bright;
      reflected.Brightness = bright;
    }

    // Neither: the spec's way out, set_power mode 1 - "turn on and switch to
    // CT mode", daylight by another name.
    if (patch.mired === undefined && patch.bright === undefined && !colour) {
      await lamp.command('set_power', [
        'on',
        'smooth',
        lamp.transitions.power,
        CT_POWER_MODE,
      ]);
      return;
    }

    lamp.leavingNight = true;
    await lamp.applyState(patch);
    lamp.reflect(reflected);
  }
}

module.exports = { NightMode };
