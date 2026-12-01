'use strict';

// Finding lamps: SSDP on UDP 1982, as the spec defines it (section 3). A lamp
// answers a search, and announces itself every Cache-Control seconds, with
// its address, what it supports and its whole state.

const dgram = require('node:dgram');
const os = require('node:os');
const { EventEmitter } = require('node:events');

const MULTICAST = '239.255.255.250';
const PORT = 1982;
// Byte for byte the search every lamp in the house is known to answer.
const SEARCH = Buffer.from(
  ['M-SEARCH * HTTP/1.1', 'MAN: "ssdp:discover"', 'ST: wifi_bulb'].join('\r\n')
);

// A sweep asks every address on the local network one by one. It is how a
// lamp that ignores multicast searches is found: on 2026-10-23 the Entrance
// lamp ignored six rounds of them and answered every search sent straight to
// its own address. Kept rare - each datagram costs an ARP broadcast that the
// lamps on Wi-Fi hear too.
const SWEEP_EVERY = 120000;
const SWEEP_PACE = 8;
const SWEEP_MAX_HOSTS = 1024;

/**
 * @typedef {object} Advertisement
 * @property {string} id         e.g. 0x000000001778cb4e
 * @property {string} model      e.g. bslamp3, possibly ''
 * @property {string} host
 * @property {number} port
 * @property {string[]|null} support  null when the message did not say
 * @property {Record<string, string>} props  state carried by the message
 */

const STATE_HEADERS = [
  'power',
  'bright',
  'ct',
  'hue',
  'sat',
  'color_mode',
  'nl_br',
  'active_mode',
];

/**
 * Reads a search response or an announcement. Header names are matched
 * without regard to case, as the spec says they are. Anything that is not a
 * lamp's message comes back as null - it never throws.
 *
 * @param {Buffer|string} message
 * @returns {Advertisement|null}
 */
function parseAdvertisement(message) {
  const text = String(message);
  const [start, ...lines] = text.split(/\r?\n/);
  if (!start || start.startsWith('M-SEARCH')) return null;

  /** @type {Record<string, string>} */
  const headers = {};
  for (const line of lines) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    headers[line.slice(0, colon).trim().toLowerCase()] = line
      .slice(colon + 1)
      .trim();
  }

  const location = /^yeelight:\/\/([^:/\s]+):(\d+)/.exec(headers.location || '');
  if (!headers.id || !location) return null;
  const port = Number(location[2]);
  if (!(port > 0 && port < 65536)) return null;

  /** @type {Record<string, string>} */
  const props = {};
  for (const key of STATE_HEADERS) {
    if (headers[key] !== undefined && headers[key] !== '') props[key] = headers[key];
  }

  return {
    id: headers.id,
    model: headers.model || '',
    host: location[1],
    port,
    support:
      headers.support === undefined
        ? null
        : headers.support.split(/\s+/).filter(Boolean),
    props,
  };
}

/**
 * Every IPv4 address on the networks this machine sits on, its own excluded,
 * skipping anything larger than SWEEP_MAX_HOSTS (a Docker bridge is a /16).
 * @param {ReturnType<typeof os.networkInterfaces>} interfaces
 * @returns {string[]}
 */
function localHosts(interfaces = os.networkInterfaces()) {
  const toInt = (ip) =>
    ip.split('.').reduce((n, octet) => ((n << 8) | Number(octet)) >>> 0, 0);
  const toIp = (n) => [24, 16, 8, 0].map((shift) => (n >>> shift) & 255).join('.');

  const hosts = new Set();
  for (const address of Object.values(interfaces).flat()) {
    if (!address || address.internal) continue;
    if (address.family !== 'IPv4' && /** @type {any} */ (address.family) !== 4) continue;
    const mask = toInt(address.netmask);
    const size = (~mask >>> 0) + 1;
    if (size > SWEEP_MAX_HOSTS || size < 4) continue;
    const network = (toInt(address.address) & mask) >>> 0;
    for (let i = 1; i < size - 1; i += 1) {
      const host = toIp(network + i);
      if (host !== address.address) hosts.add(host);
    }
  }
  return [...hosts];
}

/**
 * Events: 'advertisement' (Advertisement)
 */
class Discovery extends EventEmitter {
  /**
   * @param {{debug: Function, warn: Function, error: Function}} log
   * @param {{multicastInterface?: string, socket?: any, hosts?: () => string[]}} [options]
   */
  constructor(log, { multicastInterface, socket, hosts } = {}) {
    super();
    this.log = log;
    this.multicastInterface = multicastInterface;
    this.hosts = hosts || (() => localHosts());
    this.lastSweep = 0;
    this.ready = false;
    this.sock = socket || dgram.createSocket({ type: 'udp4', reuseAddr: true });

    // A socket error with nobody listening is thrown, and a thrown error in a
    // child bridge ends the whole bridge. A search that cannot go out is not
    // worth that.
    this.sock.on('error', (err) => {
      this.log.warn(`Discovery socket: ${err.message}`);
    });
    this.sock.on('message', (message) => {
      const advert = parseAdvertisement(message);
      if (!advert) return;
      try {
        this.emit('advertisement', advert);
      } catch (err) {
        this.log.error(`Could not handle the advertisement from ${advert.id}: ${err.stack || err}`);
      }
    });
  }

  /** @returns {Promise<void>} */
  start() {
    return new Promise((resolve) => {
      // A port that cannot be bound leaves discovery deaf, but the lamps
      // already known are still driven at their saved addresses.
      const failed = (err) => {
        this.log.error(`Discovery cannot listen on UDP ${PORT}: ${err.message}`);
        resolve();
      };
      this.sock.once('error', failed);
      this.sock.bind(PORT, () => {
        this.sock.removeListener('error', failed);
        try {
          this.sock.addMembership(MULTICAST);
          if (this.multicastInterface) {
            this.sock.setMulticastInterface(this.multicastInterface);
          }
        } catch (err) {
          this.log.warn(`Could not join the discovery group: ${err.message}`);
        }
        this.ready = true;
        resolve();
      });
    });
  }

  stop() {
    this.ready = false;
    try {
      this.sock.close();
    } catch (_) {
      // already closed
    }
  }

  search() {
    this.send(MULTICAST);
  }

  /** Asks every local address, at most once every two minutes. */
  sweep() {
    const now = Date.now();
    if (now - this.lastSweep < SWEEP_EVERY) return;
    this.lastSweep = now;
    const hosts = this.hosts();
    if (!hosts.length) return;
    this.log.debug(`Searching ${hosts.length} addresses one by one...`);
    let next = 0;
    const step = () => {
      if (next >= hosts.length || !this.ready) return;
      this.send(hosts[next]);
      next += 1;
      setTimeout(step, SWEEP_PACE).unref();
    };
    step();
  }

  send(host) {
    if (!this.ready) return;
    this.sock.send(SEARCH, 0, SEARCH.length, PORT, host, (err) => {
      if (err) this.log.debug(`Search to ${host} failed: ${err.message}`);
    });
  }
}

module.exports = { Discovery, parseAdvertisement, localHosts, SEARCH };
