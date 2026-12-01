'use strict';

// Flash the lamp in a fixed colour, then put it back exactly as it was - for
// "make the lamp red while the front door is open". Everything runs below
// HAP: an outside process writing Hue or Saturation over HomeKit would switch
// Adaptive Lighting off (HAP-NodeJS ends a transition on any write to them),
// so the lamp is driven over its own protocol and HomeKit is only told, with
// updateValue, never written to.
//
// The state to come back to is the one before the batch of writes the alert
// arrived in. The hub sends an automation as one burst, and the door
// automation itself switches some lamps' Adaptive Lighting off a few ms
// before the alert (captured 2026-11-09 with HAP-NodeJS debug).
//
// The alert is saved with the accessory, so a bridge restart while the door
// is open still puts the lamp back when it closes; and a restore the lamp did
// not take is kept and sent again when it answers, like a missed On or Off.

const BATCH_WINDOW = 100;
const RESTORE_FOR = 30 * 60000;
const CT_MODE = 2;

class Alert {
  /**
   * @param {import('./lamp').Lamp} lamp
   * @param {import('../config').AlertSettings} settings
   * @param {{active?: boolean, snapshot?: any, pendingRestore?: {snapshot: any, at: number}}} [saved]
   */
  constructor(lamp, settings, saved = {}) {
    this.lamp = lamp;
    this.settings = settings;
    this.active = !!(saved.active && saved.snapshot);
    this.snapshot = this.active ? saved.snapshot : null;
    this.pendingRestore =
      saved.pendingRestore && Date.now() - saved.pendingRestore.at < RESTORE_FOR
        ? saved.pendingRestore
        : null;
    /** @type {{snapshot: any, first: number, last: number, writes: number}|null} */
    this.preBatch = null;
  }

  save() {
    this.lamp.emit('persist', {
      alert: {
        active: this.active,
        snapshot: this.snapshot,
        pendingRestore: this.pendingRestore,
      },
    });
  }

  publish() {
    this.lamp.reflect({ Alert: this.active });
  }

  // Before every HomeKit write, and before HAP-NodeJS ends a running
  // Adaptive Lighting transition: the first of a batch keeps the lamp as it
  // stood, the rest only extend the batch.
  rememberPreBatch() {
    if (this.active) return;
    const now = Date.now();
    if (this.preBatch && now - this.preBatch.last <= BATCH_WINDOW) {
      this.preBatch.last = now;
      this.preBatch.writes += 1;
      return;
    }
    this.preBatch = { snapshot: this.capture(), first: now, last: now, writes: 1 };
  }

  startingState() {
    const batch = this.preBatch;
    this.preBatch = null;
    if (batch && Date.now() - batch.last <= BATCH_WINDOW) {
      if (batch.writes > 1) {
        this.lamp.log.info(
          `${this.lamp.tag}: alert came with ${batch.writes - 1} other HomeKit change(s) in the ${
            Date.now() - batch.first
          } ms before it - restoring what was before them.`
        );
      }
      return batch.snapshot;
    }
    return this.capture();
  }

  capture() {
    const lamp = this.lamp;
    return {
      adaptive: lamp.adaptive.capture(),
      power: lamp.power,
      bright: lamp.bright,
      hue: lamp.hue,
      sat: lamp.sat,
      mired: lamp.mired,
      colorMode: lamp.colorMode,
      nightOn: lamp.night.on,
      // What the lamp was lit at before night mode - `bright` is only the
      // night light's 1% while the mode is on.
      nightSnapshot: lamp.night.snapshot,
    };
  }

  /** @param {boolean} on */
  set(on) {
    return on ? this.trigger() : this.restore();
  }

  async trigger() {
    if (this.active) return;
    const lamp = this.lamp;
    const { hue, saturation, brightness } = this.settings;

    // A restore still owed means the lamp is still showing the last alert;
    // what to come back to is what was before that one.
    const owed = this.pendingRestore;
    this.pendingRestore = null;
    this.snapshot = owed ? owed.snapshot : this.startingState();
    this.preBatch = null;
    this.active = true;
    this.save();
    this.publish();

    // The colour ends night mode in the firmware; the restore brings it back.
    lamp.night.endByWrite();
    const patch = { power: true, hue, sat: saturation };
    if (Number.isFinite(brightness)) patch.bright = brightness;
    try {
      await lamp.applyState(patch);
    } catch (err) {
      // The lamp never took the colour; the snapshot is still the truth.
      this.active = false;
      this.snapshot = null;
      if (owed) this.pendingRestore = owed;
      this.save();
      this.publish();
      throw err;
    }
    lamp.reflect({ On: true, Hue: hue, Saturation: saturation });
    if (Number.isFinite(brightness)) lamp.reflect({ Brightness: brightness });
  }

  async restore() {
    if (!this.active) return;
    const snap = this.snapshot;
    this.active = false;
    this.snapshot = null;
    this.save();
    this.publish();
    if (!snap) return;
    try {
      await this.putBack(snap);
    } catch (err) {
      this.owe(snap);
      throw err;
    }
  }

  owe(snapshot, at = Date.now()) {
    this.pendingRestore = { snapshot, at };
    this.save();
    this.lamp.log.warn(
      `${this.lamp.tag}: the restore after the alert did not reach the lamp - it goes again once the lamp answers.`
    );
  }

  /** The lamp answered something: a restore it missed can go now. */
  onAnswered() {
    const owed = this.pendingRestore;
    if (!owed || this.active) return;
    this.pendingRestore = null;
    this.save();
    if (Date.now() - owed.at > RESTORE_FOR) return;
    this.lamp.log.info(`${this.lamp.tag}: answering again - restoring what was before the alert.`);
    this.putBack(owed.snapshot).catch((err) => {
      if (!this.pendingRestore && !this.active) this.owe(owed.snapshot, owed.at);
      this.lamp.log.debug(`${this.lamp.tag}: restore failed again: ${err.message}`);
    });
  }

  /** A newer HomeKit write is the owner's word and replaces what was owed. */
  cancelPendingRestore() {
    if (!this.pendingRestore) return;
    this.pendingRestore = null;
    this.save();
    this.lamp.log.info(`${this.lamp.tag}: a newer HomeKit write replaces the restore that was owed.`);
  }

  async putBack(snap) {
    const lamp = this.lamp;

    // Night mode is not a colour: the alert's set_hsv ended it, and only
    // set_power's mode 5 brings it back.
    if (snap.nightOn) {
      await lamp.night.enter();
      lamp.night.snapshot = snap.nightSnapshot || { bright: snap.bright, power: snap.power };
      if (!snap.power) {
        await lamp.applyState({ power: false, force: true });
        lamp.reflect({ On: false });
      }
      this.resumeAdaptive(snap);
      return;
    }

    const patch = { power: true };
    /** @type {import('./lamp').Update} */
    const reflected = {};
    const asTemperature =
      snap.colorMode === CT_MODE || !Number.isFinite(snap.hue) || !Number.isFinite(snap.sat);
    if (asTemperature) {
      // Adaptive Lighting's nudges were held back during the alert but kept,
      // so a running curve is resumed where it stands now.
      const mired = lamp.adaptive.active() ? lamp.mired : snap.mired;
      if (Number.isFinite(mired)) {
        patch.mired = mired;
        reflected.ColorTemperature = Math.round(mired);
      }
    } else {
      patch.hue = snap.hue;
      patch.sat = snap.sat;
      reflected.Hue = snap.hue;
      reflected.Saturation = snap.sat;
    }
    // Only if the alert moved it: an extra set_bright is an extra command.
    if (Number.isFinite(this.settings.brightness) && Number.isFinite(snap.bright)) {
      patch.bright = snap.bright;
      reflected.Brightness = snap.bright;
    }

    await lamp.applyState(patch);
    lamp.reflect(reflected);

    // Colour first, power last, in two flushes: an Off in the same window
    // wins outright and drops the colour, and the lamp would come back red
    // the next time anything switched it on. (The brief flash this costs a
    // lamp that was off is kept on purpose - owner's decision 2026-10-12.)
    if (!snap.power) {
      await lamp.applyState({ power: false, force: true });
      lamp.reflect({ On: false });
    }

    // Last: the schedule's first update goes out at once and moves the lamp
    // to the curve's current point.
    this.resumeAdaptive(snap);
  }

  resumeAdaptive(snap) {
    if (!snap.adaptive || this.lamp.adaptive.active()) return;
    if (this.lamp.adaptive.resume(snap.adaptive)) {
      this.lamp.log.info(`${this.lamp.tag}: Adaptive Lighting back on after the alert.`);
    }
  }
}

module.exports = { Alert };
