'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Discovery, parseAdvertisement, localHosts } = require('../lib/discovery');

const reply = [
  'HTTP/1.1 200 OK',
  'Cache-Control: max-age=3600',
  'Location: yeelight://192.168.2.39:55443',
  'id: 0x000000001778cb4e',
  'model: bslamp3',
  'fw_ver: 33',
  'support: get_prop set_default set_power toggle set_bright start_cf stop_cf set_scene cron_add cron_get cron_del set_ct_abx set_rgb set_hsv set_adjust adjust_bright adjust_ct adjust_color set_music set_name',
  'power: on',
  'bright: 40',
  'color_mode: 2',
  'ct: 2700',
  'rgb: 0',
  'hue: 0',
  'sat: 0',
  'name: ',
  '',
].join('\r\n');

const log = { debug() {}, warn() {}, error() {} };

test('a search reply is read: address, support and state', () => {
  const a = parseAdvertisement(reply);
  assert.equal(a.id, '0x000000001778cb4e');
  assert.equal(a.model, 'bslamp3');
  assert.equal(a.host, '192.168.2.39');
  assert.equal(a.port, 55443);
  assert.ok(a.support.includes('set_ct_abx'));
  assert.deepEqual(a.props, { power: 'on', bright: '40', color_mode: '2', ct: '2700', hue: '0', sat: '0' });
});

test('header names are matched without regard to case (spec 3.1)', () => {
  const a = parseAdvertisement(reply.replace('Location:', 'LOCATION:').replace('id:', 'ID:'));
  assert.equal(a.host, '192.168.2.39');
  assert.equal(a.id, '0x000000001778cb4e');
});

test('anything that is not a lamp message comes back as null, never a throw', () => {
  const junk = [
    '',
    'M-SEARCH * HTTP/1.1\r\nMAN: "ssdp:discover"\r\nST: wifi_bulb',
    'HTTP/1.1 200 OK\r\nid: 0x1\r\n',
    'HTTP/1.1 200 OK\r\nLocation: yeelight://1.2.3.4:55443\r\n',
    'HTTP/1.1 200 OK\r\nid: 0x1\r\nLocation: http://1.2.3.4/\r\n',
    'HTTP/1.1 200 OK\r\nid: 0x1\r\nLocation: yeelight://1.2.3.4:99999\r\n',
    Buffer.from([0xff, 0x00, 0x13]),
  ];
  for (const message of junk) assert.equal(parseAdvertisement(message), null);
});

test('a message with no support list says so, rather than breaking the build', () => {
  const a = parseAdvertisement(
    'HTTP/1.1 200 OK\r\nid: 0x1\r\nLocation: yeelight://1.2.3.4:55443\r\npower: off\r\n'
  );
  assert.equal(a.support, null);
});

class FakeSocket extends EventEmitter {
  constructor() {
    super();
    this.sent = [];
  }
  bind(port, done) {
    setImmediate(done);
  }
  addMembership() {}
  setMulticastInterface() {}
  send(buf, offset, length, port, host, done) {
    this.sent.push(host);
    if (done) done(null);
  }
  close() {}
}

test('a socket error is logged, not thrown - it would end the bridge', async () => {
  const sock = new FakeSocket();
  const warned = [];
  const d = new Discovery({ ...log, warn: (m) => warned.push(m) }, { socket: sock });
  await d.start();
  assert.doesNotThrow(() => sock.emit('error', new Error('ENETUNREACH')));
  assert.equal(warned.length, 1);
});

test('a handler that throws on an advertisement does not take the socket down', async () => {
  const sock = new FakeSocket();
  const errors = [];
  const d = new Discovery({ ...log, error: (m) => errors.push(m) }, { socket: sock });
  d.on('advertisement', () => {
    throw new Error('boom');
  });
  await d.start();
  assert.doesNotThrow(() => sock.emit('message', Buffer.from(reply)));
  assert.equal(errors.length, 1);
});

test('a port that cannot be bound leaves discovery deaf but the start completes', async () => {
  const sock = new FakeSocket();
  sock.bind = function () {
    setImmediate(() => this.emit('error', new Error('EADDRINUSE')));
  };
  const errors = [];
  const d = new Discovery({ ...log, error: (m) => errors.push(m) }, { socket: sock });
  await d.start();
  assert.equal(errors.length, 1);
});

test('a sweep asks every address once, at most every two minutes', async () => {
  const sock = new FakeSocket();
  const d = new Discovery(log, { socket: sock, hosts: () => ['10.0.0.1', '10.0.0.2', '10.0.0.3'] });
  await d.start();
  d.sweep();
  d.sweep();
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(sock.sent, ['10.0.0.1', '10.0.0.2', '10.0.0.3']);
});

test('the sweep covers the local network and nothing else', () => {
  const hosts = localHosts({
    lo: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', internal: true }],
    eth0: [
      { address: '192.168.2.200', netmask: '255.255.255.0', family: 'IPv4', internal: false },
      { address: 'fe80::1', netmask: 'ffff:ffff:ffff:ffff::', family: 'IPv6', internal: false },
    ],
    docker0: [{ address: '172.17.0.1', netmask: '255.255.0.0', family: 'IPv4', internal: false }],
  });
  assert.equal(hosts.length, 253);
  for (const ip of ['192.168.2.30', '192.168.2.39', '192.168.2.41', '192.168.2.254']) {
    assert.ok(hosts.includes(ip), ip);
  }
  for (const ip of ['192.168.2.200', '192.168.2.0', '192.168.2.255']) assert.ok(!hosts.includes(ip), ip);
  assert.ok(!hosts.some((ip) => ip.startsWith('172.17.')));
});
