'use strict';

// A fake lamp on a real TCP socket, and a stand-in for HomeKit, to prove what
// actually goes on the wire.

const net = require('node:net');
const { Lamp } = require('../lib/lamp/lamp');
const { normalize } = require('../lib/config');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const quietLog = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
};
const log = process.env.VERBOSE
  ? {
      info: (...a) => console.log('   info', ...a),
      warn: (...a) => console.log('   warn', ...a),
      error: (...a) => console.log('   err ', ...a),
      debug: () => {},
    }
  : quietLog;

class FakeLamp {
  /**
   * @param {{delay?: number, silent?: boolean, props?: Record<string, string>,
   *   echo?: boolean, refuse?: Record<string, string>}} [options]
   *   `props` answers get_prop; `echo` announces each change like real
   *   firmware; `refuse` answers the named methods with an error.
   */
  constructor(options = {}) {
    this.received = [];
    this.connections = 0;
    this.live = 0;
    this.delay = options.delay ?? 20;
    this.silent = !!options.silent;
    this.props = options.props || null;
    this.echo = !!options.echo;
    this.refuse = options.refuse || {};
    this.sockets = new Set();
    this.server = net.createServer((sock) => {
      this.connections += 1;
      this.live += 1;
      this.sockets.add(sock);
      sock.on('close', () => {
        this.live -= 1;
        this.sockets.delete(sock);
      });
      sock.on('error', () => {});
      let buffer = '';
      sock.on('data', (chunk) => {
        buffer += chunk.toString();
        const lines = buffer.split('\r\n');
        buffer = lines.pop();
        for (const line of lines.filter(Boolean)) this.answer(sock, JSON.parse(line));
      });
    });
  }

  answer(sock, msg) {
    this.received.push(msg);
    if (this.silent) return;
    let reply;
    if (this.refuse[msg.method]) {
      reply = { id: msg.id, error: { code: -1, message: this.refuse[msg.method] } };
    } else if (this.props && msg.method === 'get_prop') {
      reply = { id: msg.id, result: msg.params.map((p) => this.props[p] ?? '') };
    } else {
      reply = { id: msg.id, result: ['ok'] };
    }
    setTimeout(() => {
      if (sock.destroyed) return;
      sock.write(JSON.stringify(reply) + '\r\n');
      if (!this.echo || reply.error) return;
      const props = announcement(msg);
      if (props) sock.write(JSON.stringify({ method: 'props', params: props }) + '\r\n');
    }, this.delay);
  }

  /** Announces a change of the lamp's own, on every open socket. */
  says(params) {
    for (const sock of this.sockets) {
      sock.write(JSON.stringify({ method: 'props', params }) + '\r\n');
    }
  }

  listen(port = 0) {
    return new Promise((resolve) => this.server.listen(port, '127.0.0.1', resolve));
  }

  get port() {
    return this.server.address().port;
  }

  close() {
    for (const sock of this.sockets) sock.destroy();
    this.sockets.clear();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  methods() {
    return this.received.map((m) => m.method);
  }

  wire() {
    return this.received.map((m) => [m.method, m.params]);
  }

  reset() {
    this.received = [];
  }
}

/** What real firmware announces once it has carried a command out. */
function announcement(msg) {
  const p = msg.params || [];
  switch (msg.method) {
    case 'set_bright':
      return { bright: String(p[0]) };
    case 'set_power':
      return { power: String(p[0]) };
    case 'set_ct_abx':
      return { ct: String(p[0]) };
    case 'set_hsv':
      return { hue: String(p[0]), sat: String(p[1]) };
    case 'set_scene':
      if (p[0] === 'ct') return { power: 'on', ct: String(p[1]), bright: String(p[2]) };
      if (p[0] === 'hsv') {
        return { power: 'on', hue: String(p[1]), sat: String(p[2]), bright: String(p[3]) };
      }
      return null;
    default:
      return null;
  }
}

/** A port nothing listens on - a lamp waiting at an address it has left. */
async function deadPort() {
  const gone = new FakeLamp();
  await gone.listen();
  const { port } = gone;
  await gone.close();
  return port;
}

/**
 * HomeKit as the lamp sees it: a write stores the value and calls the
 * handler, as HAP does; an update from the lamp replaces it.
 */
class HomeKit {
  /** @param {Lamp} lamp */
  constructor(lamp) {
    this.lamp = lamp;
    this.values = {};
    this.updates = [];
    for (const key of ['On', 'Brightness', 'Hue', 'Saturation', 'ColorTemperature', 'Moonlight', 'Alert']) {
      const v = lamp.current(key);
      if (v !== undefined) this.values[key] = v;
    }
    lamp.on('update', (values) => {
      this.updates.push(values);
      Object.assign(this.values, values);
    });
  }

  write(key, value, context) {
    this.values[key] = value;
    const lamp = this.lamp;
    switch (key) {
      case 'On':
        return lamp.writeOn(value);
      case 'Brightness':
        return lamp.writeBrightness(value);
      case 'Hue':
        return lamp.writeHue(value);
      case 'Saturation':
        return lamp.writeSaturation(value);
      case 'ColorTemperature':
        return lamp.writeColorTemperature(value, { adaptive: !!(context && context.controller) });
      case 'Moonlight':
        return lamp.writeMoonlight(value);
      case 'Alert':
        return lamp.writeAlert(value);
      default:
        throw new Error(`no such characteristic ${key}`);
    }
  }

  /** Several writes in the same tick, as a HomeKit scene arrives. */
  scene(writes) {
    for (const [key, value] of Object.entries(writes)) this.write(key, value);
  }

  read(key) {
    return this.lamp.read(key);
  }

  /** Every value HomeKit was told for one characteristic, in order. */
  told(key) {
    return this.updates.filter((u) => key in u).map((u) => u[key]);
  }
}

/** Adaptive Lighting as the lamp sees it, with a schedule that can be ended. */
function fakeAdaptive(lamp, { active = true } = {}) {
  const schedule = { activeTransition: { transitionId: 'curve-1', transitionCurve: [1, 2, 3] } };
  const al = {
    on: active,
    resumed: [],
    active: () => al.on,
    capture: () => (al.on ? JSON.parse(JSON.stringify(schedule)) : null),
    resume: (saved) => {
      al.resumed.push(saved);
      al.on = true;
      return true;
    },
    // What the hub's Transition Control write with only an iid does.
    hubTurnsOff: () => {
      if (al.on) lamp.beforeAdaptiveOff();
      al.on = false;
    },
    schedule,
  };
  lamp.adaptive = al;
  return al;
}

const AL = { controller: {} };

/**
 * A Lamp pointed at a fake lamp, with HomeKit beside it.
 * @param {FakeLamp|null} fake
 * @param {object} [o]
 */
async function makeLamp(fake, o = {}) {
  const config = normalize({ connection: o.connection, transitions: o.transitions });
  const settings = {
    id: '0xtest',
    name: undefined,
    hidden: false,
    powerOn: { brightness: undefined, kelvin: undefined, ...(o.powerOn || {}) },
    // Off unless a test is about night mode: a fake lamp without `props`
    // answers every get_prop with "ok", which a probe reads as a mode.
    moonlight: o.moonlight ?? false,
    alert: o.alert
      ? { enabled: true, hue: 0, saturation: 100, brightness: undefined, ...o.alert }
      : { enabled: false, hue: 0, saturation: 100, brightness: undefined },
  };
  const saved = { ...(o.saved || {}) };
  const persisted = [];
  const lamp = new Lamp({
    id: '0x000000000000test',
    model: 'bslamp3',
    name: 'Lamp',
    host: '127.0.0.1',
    port: o.port ?? fake.port,
    features: { brightness: true, color: true, temperature: true, ...(o.features || {}) },
    settings,
    config,
    log,
    initial: {
      power: false,
      bright: 50,
      mired: 10 ** 6 / 2702,
      hue: 10,
      sat: 20,
      colorMode: 2,
      ...(o.initial || {}),
    },
    saved,
    hueSat: (mired) => ({ hue: Math.round(mired / 10), sat: 30 }),
  });
  lamp.on('persist', (patch) => {
    persisted.push(patch);
    Object.assign(saved, patch);
  });
  const lost = [];
  lamp.on('lost', (err) => lost.push(err));
  const homekit = new HomeKit(lamp);
  lamp.start({ readState: false });
  // Let a night-mode probe finish so it does not pollute the counters.
  await sleep(o.settle ?? 150);
  if (fake) fake.reset();
  return { lamp, homekit, saved, persisted, lost };
}

/** The lamp's own word, on a socket that is open. */
async function lampSays(lamp, params) {
  await lamp.connection.connect();
  lamp.ingest(params, { live: true });
}

module.exports = {
  FakeLamp,
  HomeKit,
  makeLamp,
  fakeAdaptive,
  lampSays,
  deadPort,
  sleep,
  log,
  AL,
};
