'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { FakeLamp, makeLamp, sleep, deadPort } = require('./helpers');
const { LampError } = require('../lib/wire/connection');

const outcome = (p) => p.then(() => 'ok', () => 'failed');

test('a lamp that takes a command and never answers costs one resend, on a fresh connection', async () => {
  const fake = new FakeLamp({ silent: true });
  await fake.listen();
  const { lamp } = await makeLamp(fake, { connection: { timeout: 300, recoverWithin: 0 } });
  const result = await outcome(lamp.command('get_prop', ['power']));
  assert.equal(result, 'failed');
  assert.equal(fake.methods().length, 2, 'one try and one resend');
  assert.ok(fake.connections >= 2, 'the resend used a new connection');
  assert.equal(new Set(fake.received.map((r) => r.id)).size, 1, 'the same command, never a new one');
  lamp.close();
  await sleep(50);
  assert.equal(fake.live, 0, 'no sockets left open');
  await fake.close();
});

test('the quota holds the next command back, and nothing extra reaches the lamp', async () => {
  const fake = new FakeLamp();
  await fake.listen();
  const { lamp } = await makeLamp(fake, { connection: { quota: 5 } });
  for (let i = 0; i < 5; i += 1) await lamp.command('get_prop', ['power']);
  let sixth = false;
  lamp.command('get_prop', ['power']).then(() => (sixth = true), () => {});
  await sleep(400);
  assert.equal(fake.methods().length, 5);
  assert.equal(sixth, false);
  lamp.close();
  await fake.close();
});

test('commands are serialised on one connection, never parallel', async () => {
  const fake = new FakeLamp({ delay: 60 });
  await fake.listen();
  const { lamp } = await makeLamp(fake);
  let inFlight = 0;
  let most = 0;
  const send = lamp.connection.send.bind(lamp.connection);
  lamp.connection.send = (cmd, timeout) => {
    inFlight += 1;
    most = Math.max(most, inFlight);
    return send(cmd, timeout).finally(() => (inFlight -= 1));
  };
  await Promise.all(['power', 'bright', 'ct', 'hue'].map((p) => lamp.command('get_prop', [p])));
  assert.equal(most, 1);
  assert.equal(fake.methods().length, 4);
  assert.equal(fake.connections, 1);
  lamp.close();
  await fake.close();
});

test('a reply split across two TCP reads still parses', async () => {
  const fake = new FakeLamp();
  await fake.listen();
  const { lamp } = await makeLamp(fake);
  await lamp.connection.connect();
  let result = null;
  lamp.connection.pending.set(999, {
    resolve: (r) => (result = r),
    reject: () => {},
    timer: setTimeout(() => {}, 1000),
  });
  const payload = JSON.stringify({ id: 999, result: ['ok'] }) + '\r\n';
  lamp.connection.onData(Buffer.from(payload.slice(0, 9)));
  assert.equal(result, null);
  lamp.connection.onData(Buffer.from(payload.slice(9)));
  assert.deepEqual(result, ['ok']);
  lamp.close();
  await fake.close();
});

test('garbage on the socket is ignored, not thrown', async () => {
  const fake = new FakeLamp();
  await fake.listen();
  const { lamp } = await makeLamp(fake);
  assert.doesNotThrow(() => lamp.connection.onData(Buffer.from('{not json\r\n"just a string"\r\n')));
  lamp.close();
  await fake.close();
});

test('a lamp that moved takes the next command at its new address, and the move is saved', async () => {
  const fake = new FakeLamp();
  await fake.listen();
  const moved = new FakeLamp();
  await moved.listen();
  const { lamp, saved } = await makeLamp(fake);
  await lamp.command('get_prop', ['power']);
  lamp.relocate('127.0.0.1', moved.port);
  await lamp.command('get_prop', ['power']);
  assert.equal(moved.methods().length, 1);
  assert.equal(saved.endpoint, `127.0.0.1:${moved.port}`);
  await sleep(50);
  assert.equal(fake.live, 0, 'the old socket is dropped');
  lamp.close();
  await fake.close();
  await moved.close();
});

test('a lamp hanging up mid-command is recovered from with one extra write', async () => {
  const fake = new FakeLamp();
  await fake.listen();
  let hangUp = false;
  fake.server.on('connection', (sock) => {
    sock.on('data', () => {
      if (!hangUp) return;
      hangUp = false;
      sock.end();
    });
  });
  const { lamp } = await makeLamp(fake);
  hangUp = true;
  const started = Date.now();
  const result = await outcome(lamp.command('get_prop', ['power']));
  assert.equal(result, 'ok');
  assert.equal(fake.methods().filter((m) => m === 'get_prop').length, 2);
  assert.ok(Date.now() - started < 1500);
  lamp.close();
  await fake.close();
});

test('a lamp that drops off Wi-Fi mid-command gets it once it is back', async () => {
  // Measured on the Entrance lamp 2026-10-11 16:24: it took a wake command,
  // went silent, and rejoined 8 s later without having carried it out.
  const fake = new FakeLamp();
  await fake.listen();
  const port = fake.port;
  const { lamp } = await makeLamp(fake, {
    connection: { timeout: 300, connectTimeout: 500, recoverWithin: 4000 },
  });
  fake.silent = true;
  const started = Date.now();
  const pending = outcome(lamp.command('get_prop', ['power']));
  await sleep(50);
  await fake.close();
  await sleep(1450);
  const back = new FakeLamp();
  await back.listen(port);
  const result = await pending;
  const elapsed = Date.now() - started;
  assert.equal(result, 'ok');
  const writes = [fake, back].map((l) => l.methods().length).reduce((a, b) => a + b, 0);
  assert.equal(writes, 2, 'exactly one extra write');
  assert.ok(elapsed >= 1500 && elapsed < 3000, `${elapsed} ms`);
  lamp.close();
  await back.close();
});

test('a lamp that never comes back is given up within the deadline', async () => {
  const port = await deadPort();
  const { lamp, lost } = await makeLamp(null, {
    port,
    connection: { timeout: 200, connectTimeout: 500, recoverWithin: 1200 },
  });
  const started = Date.now();
  const result = await outcome(lamp.command('get_prop', ['power']));
  assert.equal(result, 'failed');
  assert.ok(Date.now() - started < 2500);
  assert.ok(lost.length >= 1 && lost[0].unreachable, 'the platform was told it is unreachable');
  lamp.close();
});

test('a dropped socket is reset, so nothing on it is retransmitted late', async () => {
  const fake = new FakeLamp();
  await fake.listen();
  const { lamp } = await makeLamp(fake);
  await lamp.command('get_prop', ['power']);
  const [sock] = [...fake.sockets];
  const seen = new Promise((resolve) => {
    sock.on('error', (err) => resolve(err.code));
    sock.on('end', () => resolve('FIN'));
  });
  lamp.connection.reset('test');
  const how = await Promise.race([seen, sleep(1000).then(() => 'nothing')]);
  assert.equal(how, 'ECONNRESET');
  lamp.close();
  await fake.close();
});

test('a refusal from the lamp is not retried and does not cost the socket', async () => {
  const fake = new FakeLamp({ refuse: { start_cf: 'unsupported method' } });
  await fake.listen();
  const { lamp, lost } = await makeLamp(fake);
  await lamp.command('get_prop', ['power']);
  await lampSaysOn(lamp);
  const err = await lamp.command('start_cf', [1, 0, '']).catch((e) => e);
  assert.ok(err instanceof LampError);
  assert.equal(err.message, 'unsupported method');
  assert.equal(fake.methods().filter((m) => m === 'start_cf').length, 1, 'sent once');
  assert.equal(fake.connections, 1, 'the same connection');
  assert.equal(lost.length, 0, 'nobody went looking for the lamp');
  assert.equal(lamp.powerSure, true, "the lamp's word on power still stands");
  lamp.close();
  await fake.close();
});

async function lampSaysOn(lamp) {
  lamp.ingest({ power: 'on' }, { live: true });
}
