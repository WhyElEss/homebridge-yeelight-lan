'use strict';

// One TCP connection to one lamp: the handshake, the line framing, and the
// correlation of replies to the commands waiting for them. It knows nothing
// about retries or pacing - see commander.js.

const net = require('node:net');
const { EventEmitter } = require('node:events');

const EOL = '\r\n';
// A single stray chunk must never be able to grow the read buffer forever.
const MAX_BUFFER = 65536;

/**
 * The command never got an answer: the lamp could not be reached, hung up, or
 * stayed silent. Worth a fresh connection and another try.
 */
class LinkError extends Error {
  /**
   * @param {string} message
   * @param {{code?: string, unreachable?: boolean}} [details]
   */
  constructor(message, { code, unreachable = false } = {}) {
    super(message);
    this.name = 'LinkError';
    this.code = code;
    // Could not be reached at all - as opposed to a lamp that took the
    // connection and then said nothing. Only the first kind may have moved.
    this.unreachable = unreachable;
  }
}

/**
 * The lamp answered, and the answer was no. Sending the same command again,
 * on any connection, gets the same answer.
 */
class LampError extends Error {
  /** @param {{code?: number, message?: string}} error */
  constructor(error) {
    super((error && error.message) || 'command rejected');
    this.name = 'LampError';
    this.code = error && error.code;
  }
}

/**
 * Events:
 *  - 'connected'            a new socket is up
 *  - 'props' (params)       the lamp announced a change of its own
 *  - 'closed'               the current socket went away
 */
class Connection extends EventEmitter {
  /**
   * @param {{host: string, port: number, connectTimeout: number, keepAlive: number}} options
   */
  constructor({ host, port, connectTimeout, keepAlive }) {
    super();
    this.host = host;
    this.port = port;
    this.connectTimeout = connectTimeout;
    this.keepAlive = keepAlive;
    /** @type {net.Socket|null} */
    this.sock = null;
    this.open = false;
    /** @type {Promise<void>|null} */
    this.connecting = null;
    this.buffer = '';
    /** @type {Map<number, {resolve: Function, reject: Function, timer: NodeJS.Timeout}>} */
    this.pending = new Map();
  }

  get endpoint() {
    return `${this.host}:${this.port}`;
  }

  /** Points the next connection somewhere else, dropping the current one. */
  moveTo(host, port) {
    this.host = host;
    this.port = port;
    this.reset('the lamp moved');
  }

  /** @returns {Promise<void>} */
  connect() {
    if (this.open && this.sock && !this.sock.destroyed) return Promise.resolve();
    if (this.connecting) return this.connecting;

    const attempt = new Promise((resolve, reject) => {
      let settled = false;
      const sock = net.connect({ host: this.host, port: this.port });
      this.sock = sock;
      this.open = false;
      this.buffer = '';

      const settle = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve();
      };

      const timer = setTimeout(() => {
        sock.destroy();
        settle(
          new LinkError(`connection to ${this.host} timed out`, {
            code: 'ETIMEDOUT',
            unreachable: true,
          })
        );
      }, this.connectTimeout);

      sock.once('connect', () => {
        if (this.sock !== sock) {
          sock.destroy();
          settle(new LinkError('superseded by a newer connection'));
          return;
        }
        this.open = true;
        sock.setNoDelay(true);
        // Without keep-alive a half-open socket (lamp rebooted, access point
        // dropped it) looks usable forever and swallows every command.
        sock.setKeepAlive(true, this.keepAlive);
        settle();
        this.emit('connected');
      });

      sock.on('data', (chunk) => this.onData(chunk));

      sock.on('error', (error) => {
        // Before the handshake every error means the lamp is not there.
        settle(
          new LinkError(error.message, {
            code: /** @type {any} */ (error).code,
            unreachable: true,
          })
        );
      });

      sock.on('close', () => {
        settle(new LinkError('connection closed', { unreachable: true }));
        // Only the socket that still owns the pending commands may fail them:
        // a superseded socket closing must not kill a command already sent on
        // its replacement.
        if (this.sock !== sock) return;
        this.sock = null;
        this.open = false;
        this.failPending(new LinkError(`${this.host} closed the connection`));
        this.emit('closed');
      });
    });

    this.connecting = attempt;
    const done = () => {
      if (this.connecting === attempt) this.connecting = null;
    };
    attempt.then(done, done);
    return attempt;
  }

  /**
   * Tears the socket down with a reset, not a close. A close leaves the kernel
   * retransmitting whatever the lamp never acknowledged: on 2026-10-11 a
   * set_scene went out again on a dead socket seven seconds after it had
   * already landed on the new one.
   * @param {string} reason
   */
  reset(reason) {
    const { sock } = this;
    this.sock = null;
    this.open = false;
    this.connecting = null;
    if (sock && !sock.destroyed) sock.resetAndDestroy();
    this.failPending(new LinkError(reason));
    if (sock) this.emit('closed');
  }

  /**
   * Writes one command on the open socket and waits for its reply.
   * @param {{id: number, method: string, params: any[]}} command
   * @param {number} timeout
   * @returns {Promise<any[]>}
   */
  send(command, timeout) {
    return new Promise((resolve, reject) => {
      const { sock } = this;
      if (!sock || !this.open || sock.destroyed) {
        reject(new LinkError('not connected'));
        return;
      }
      const timer = setTimeout(() => {
        this.pending.delete(command.id);
        reject(
          new LinkError(`no reply to cmd ${command.id} within ${timeout} ms`, {
            code: 'ETIMEDOUT',
          })
        );
      }, timeout);
      // Registered before the write, so a fast reply cannot arrive first.
      this.pending.set(command.id, { resolve, reject, timer });
      sock.write(JSON.stringify(command) + EOL, (err) => {
        if (!err) return;
        const waiting = this.pending.get(command.id);
        if (!waiting) return;
        this.pending.delete(command.id);
        clearTimeout(timer);
        reject(new LinkError(err.message, { code: /** @type {any} */ (err).code }));
      });
    });
  }

  /** @param {Error} error */
  failPending(error) {
    const waiting = [...this.pending.values()];
    this.pending.clear();
    for (const { reject, timer } of waiting) {
      clearTimeout(timer);
      reject(error);
    }
  }

  /** @param {Buffer|string} chunk */
  onData(chunk) {
    this.buffer += chunk.toString();
    if (this.buffer.length > MAX_BUFFER) {
      this.buffer = '';
      this.emit('garbage', 'an oversized reply buffer');
      return;
    }
    const lines = this.buffer.split(EOL);
    this.buffer = lines.pop() || '';
    for (const line of lines) {
      if (line) this.onLine(line);
    }
  }

  /** @param {string} line */
  onLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch (_) {
      this.emit('garbage', line);
      return;
    }
    if (!message || typeof message !== 'object') return;

    if ('id' in message) {
      const waiting = this.pending.get(message.id);
      if (!waiting) return;
      this.pending.delete(message.id);
      clearTimeout(waiting.timer);
      if (Array.isArray(message.result)) waiting.resolve(message.result);
      else if (message.error) waiting.reject(new LampError(message.error));
      else waiting.reject(new LampError({ message: `unexpected reply ${line}` }));
      return;
    }

    if (message.method === 'props' && message.params) {
      this.emit('props', message.params);
    }
  }
}

module.exports = { Connection, LinkError, LampError, EOL };
