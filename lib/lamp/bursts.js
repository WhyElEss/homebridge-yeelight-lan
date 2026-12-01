'use strict';

// The home hub sometimes holds a whole brightness drag back and sends it in
// one go, 7-11 ms apart (gaps up to 89 ms seen) and out of order; an ordinary
// drag never comes faster than 130 ms between writes. Neither end of such a
// burst is where the finger stopped. What was right in every burst whose end
// the owner reported (2026-10-11/12) is the value furthest from where the
// lamp started, in the direction the values went:
//   100, 60, 96, 100, 1  - a drag to 100
//   67, 6, 98, 100       - a drag to 100
//   0, 33, 97, ... , 0   - a drag to 0 (mixed: the last one)

const BURST_GAP = 100;
const BURST_END = BURST_GAP * 3;

class BurstFilter {
  constructor() {
    this.lastWrite = 0;
    this.base = 0;
    /** @type {number[]} */
    this.values = [];
    /** @type {number|null} */
    this.choice = null;
    // Adaptive Lighting's temperature for each brightness the burst carried.
    /** @type {Map<number, number>} */
    this.temperatures = new Map();
    /** @type {NodeJS.Timeout|null} */
    this.timer = null;
  }

  /** Whether a burst is still open - its later writes are being folded in. */
  get open() {
    return this.timer !== null;
  }

  /**
   * Takes one Brightness write.
   * @param {number} value
   * @param {number} base  where the lamp stands (0 when it is off)
   * @param {number} now
   * @returns {{burst: false} | {burst: true, changed: boolean, choice: number}}
   */
  write(value, base, now = Date.now()) {
    const gap = now - this.lastWrite;
    this.lastWrite = now;
    if (gap >= BURST_GAP) {
      this.base = base;
      this.values = [value];
      this.temperatures = new Map();
      this.choice = value;
      return { burst: false };
    }
    this.values.push(value);
    const choice = this.pick();
    const changed = choice !== this.choice;
    this.choice = choice;
    return { burst: true, changed, choice };
  }

  pick() {
    const values = this.values.map(Number);
    if (values.every((v) => v >= this.base)) return Math.max(...values);
    if (values.every((v) => v <= this.base)) return Math.min(...values);
    return values[values.length - 1];
  }

  /** The last brightness HomeKit wrote - what the hub now holds. */
  get last() {
    return this.values[this.values.length - 1];
  }

  /** @param {number} mired  Adaptive Lighting's answer to the latest write */
  noteTemperature(mired) {
    if (this.values.length) this.temperatures.set(this.last, mired);
  }

  /** (Re)arms the end of the burst. */
  extend(onEnd) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      onEnd();
    }, BURST_END);
  }

  cancel() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}

module.exports = { BurstFilter, BURST_GAP, BURST_END };
