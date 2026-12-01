'use strict';

// Every command to a lamp goes through here, one at a time, paced inside the
// firmware's budget. Spec: at most 60 commands per minute on a connection;
// past that the lamp hangs up, and these lamps then stayed deaf until they
// were power-cycled. A burst of parallel writes, or the same command written
// again to the same socket, is exactly what used to get them there.

const { EventEmitter } = require('node:events');
const { LinkError, LampError } = require('./connection');

const MINUTE = 60000;
// The lamps answer in 30-240 ms when they are well; anything slower is worth
// a line in the log.
const SLOW_REPLY = 500;
// Between knocks on a lamp that is rejoining Wi-Fi. Connection attempts are
// not commands and cost nothing against the quota.
const KNOCK_EVERY = 500;

let lastId = 0;
const nextId = () => {
  lastId = (lastId % 2147483647) + 1;
  return lastId;
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Events:
 *  - 'answered'        the lamp replied to something - it is reachable now
 *  - 'lost' (err)      a command could not get through
 */
class Commander extends EventEmitter {
  /**
   * @param {import('./connection').Connection} connection
   * @param {{timeout: number, recoverWithin: number, quota: number}} options
   * @param {{info: Function, warn: Function, error: Function, debug: Function}} log
   * @param {() => string} tag  how log lines name the lamp
   */
  constructor(connection, { timeout, recoverWithin, quota }, log, tag) {
    super();
    this.connection = connection;
    this.timeout = timeout;
    this.recoverWithin = recoverWithin;
    this.quota = quota;
    this.log = log;
    this.tag = tag;
    /** @type {number[]} */
    this.sent = [];
    /** @type {Promise<unknown>} */
    this.queue = Promise.resolve();
  }

  /**
   * Queues a command. `background` marks one nobody is waiting for - an
   * Adaptive Lighting nudge, a state refresh. It gets one attempt and no
   * recovery window: on 2026-10-24, with one lamp's link failing, nudges each
   * held the queue for up to 17 s and the dawn Off waited 35 s behind them.
   *
   * @param {string} method
   * @param {any[]} params
   * @param {{background?: boolean}} [options]
   * @returns {Promise<any[]>}
   */
  run(method, params, { background = false } = {}) {
    const go = () =>
      this.throttle().then(() => this.dispatch(method, params, background));
    // Run on both settlements: a failed command must not stall the queue.
    const result = this.queue.then(go, go);
    this.queue = result.then(
      () => {},
      () => {}
    );
    return result;
  }

  async throttle() {
    for (;;) {
      const now = Date.now();
      this.sent = this.sent.filter((at) => now - at < MINUTE);
      if (this.sent.length < this.quota) return;
      const wait = MINUTE - (now - this.sent[0]) + 50;
      this.log.warn(
        `${this.tag()}: ${this.quota} commands in the last minute, holding ${wait} ms to stay inside the lamp's quota.`
      );
      await sleep(wait);
    }
  }

  async dispatch(method, params, background) {
    const command = { id: nextId(), method, params };
    const deadline = Date.now() + this.recoverWithin;

    try {
      return await this.attempt(command);
    } catch (err) {
      if (err instanceof LampError) throw this.refused(command, err);
      this.dropLink(err);
      if (background) {
        this.log.warn(
          `${this.tag()}: cmd ${command.id} ${method} failed (${describe(err)}), not retried.`
        );
        throw err;
      }
      this.log.warn(
        `${this.tag()}: cmd ${command.id} failed (${describe(err)}), waiting for the lamp to come back.`
      );
    }

    // A lamp sometimes takes a command, drops off Wi-Fi without carrying it
    // out, and rejoins the access point 6-8 s later. So the command waits for
    // it, and goes out once more on the connection that answers - never again
    // on the socket that already had it.
    await this.recover(deadline, command.id);
    try {
      return await this.attempt(command);
    } catch (err) {
      if (err instanceof LampError) throw this.refused(command, err);
      this.dropLink(err);
      this.log.error(
        `${this.tag()}: cmd ${command.id} ${method} failed after a resend: ${describe(err)}.`
      );
      throw err;
    }
  }

  /** @param {{id: number, method: string, params: any[]}} command */
  async attempt(command) {
    await this.connection.connect();
    this.log.info(`${this.tag()}: ${JSON.stringify(command)}`);
    this.sent.push(Date.now());
    const started = Date.now();
    try {
      const result = await this.connection.send(command, this.timeout);
      const took = Date.now() - started;
      if (took > SLOW_REPLY) {
        this.log.info(`${this.tag()}: cmd ${command.id} answered in ${took} ms.`);
      }
      this.emit('answered');
      return result;
    } catch (err) {
      // A refusal is still an answer: the link works.
      if (err instanceof LampError) this.emit('answered');
      throw err;
    }
  }

  /**
   * The lamp said no. Nothing about the connection is wrong, and the same
   * command will be refused again wherever it is sent, so it is neither
   * retried nor allowed to cost the lamp its socket.
   */
  refused(command, err) {
    this.log.error(
      `${this.tag()}: lamp refused cmd ${command.id} ${command.method}: ${err.message}.`
    );
    return err;
  }

  /** Whatever went wrong, the socket is suspect: start the next try afresh. */
  dropLink(err) {
    this.connection.reset('command failed');
    this.emit('lost', err);
  }

  async recover(deadline, id) {
    const started = Date.now();
    for (;;) {
      try {
        await this.connection.connect();
        this.log.info(
          `${this.tag()}: back after ${Date.now() - started} ms, resending cmd ${id}.`
        );
        return;
      } catch (err) {
        this.connection.reset('reconnect failed');
        this.emit('lost', err);
        if (Date.now() + KNOCK_EVERY >= deadline) return;
        await sleep(KNOCK_EVERY);
      }
    }
  }
}

function describe(err) {
  return (err && (err.code || err.message)) || String(err);
}

module.exports = { Commander, LinkError, LampError };
