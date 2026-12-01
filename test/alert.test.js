'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { FakeLamp, makeLamp, fakeAdaptive, lampSays, sleep, AL } = require('./helpers');

async function withLamp(fakeOptions, lampOptions, body) {
  const fake = new FakeLamp(fakeOptions);
  await fake.listen();
  const made = await makeLamp(fake, { alert: {}, ...lampOptions });
  try {
    await body({ fake, ...made });
  } finally {
    made.lamp.close();
    await fake.close();
  }
}

test('an alert on a lit lamp is one set_hsv, and the snapshot is from before it', () =>
  withLamp({}, { initial: { power: true, colorMode: 3 } }, async ({ fake, lamp, homekit }) => {
    homekit.write('Alert', true);
    await sleep(150);
    assert.deepEqual(fake.wire(), [['set_hsv', [0, 100, 'smooth', 400]]]);
    assert.equal(lamp.alert.snapshot.hue, 10);
    assert.equal(lamp.alert.snapshot.sat, 20);
    assert.equal(homekit.values.Alert, true);
  }));

test('the restore puts the colour back in one command, without a brightness', () =>
  withLamp({}, { initial: { power: true, colorMode: 3 } }, async ({ fake, lamp, homekit }) => {
    homekit.write('Alert', true);
    await sleep(150);
    fake.reset();
    homekit.write('Alert', false);
    await sleep(150);
    assert.deepEqual(fake.wire(), [['set_hsv', [10, 20, 'smooth', 400]]]);
    assert.equal(lamp.alert.active, false);
  }));

test('an alert on a lamp that was off: lit by one set_scene, then colour back and off', () =>
  withLamp({}, { initial: { colorMode: 3 } }, async ({ fake, lamp, homekit }) => {
    homekit.write('Alert', true);
    await sleep(150);
    assert.deepEqual(fake.methods(), ['set_scene']);
    fake.reset();
    homekit.write('Alert', false);
    await sleep(250);
    assert.deepEqual(fake.wire(), [
      ['set_hsv', [10, 20, 'smooth', 400]],
      ['set_power', ['off', 'smooth', 400]],
    ]);
    assert.equal(lamp.power, false);
  }));

test('Adaptive Lighting nudges are held back during the alert and the restore lands on the curve', () =>
  withLamp({}, { initial: { power: true, colorMode: 2 } }, async ({ fake, lamp, homekit }) => {
    fakeAdaptive(lamp);
    homekit.write('Alert', true);
    await sleep(150);
    fake.reset();
    homekit.write('ColorTemperature', 300, AL);
    await sleep(150);
    assert.deepEqual(fake.wire(), []);
    assert.equal(lamp.mired, 300);
    homekit.write('Alert', false);
    await sleep(150);
    assert.deepEqual(fake.wire()[0], ['set_ct_abx', [Math.round(10 ** 6 / 300), 'smooth', 400]]);
  }));

test('an alert ends night mode and the restore brings it back with set_power mode 5', () =>
  withLamp(
    { props: { active_mode: '', nl_br: '0' } },
    { moonlight: true, initial: { power: true, bright: 60 } },
    async ({ fake, lamp, homekit }) => {
      homekit.write('Moonlight', true);
      await sleep(200);
      homekit.write('Alert', true);
      assert.equal(homekit.values.Moonlight, false);
      await sleep(200);
      fake.reset();
      homekit.write('Alert', false);
      await sleep(200);
      assert.deepEqual(fake.wire(), [['set_power', ['on', 'smooth', 400, 5]]]);
      assert.equal(homekit.values.Moonlight, true);
      assert.equal(lamp.night.snapshot.bright, 60);
    }
  ));

test("AL switched off in the alert's own batch comes back with the hub's schedule", () =>
  withLamp({}, { alert: { brightness: 100 }, initial: { power: true } }, async ({ fake, lamp, homekit }) => {
    await lampSays(lamp, { power: 'on', color_mode: '2' });
    const al = fakeAdaptive(lamp);
    // 2026-11-09 21:57:45: one request, the AL-off first, Alert=1 next.
    al.hubTurnsOff();
    homekit.write('Alert', true);
    await sleep(200);
    assert.equal(lamp.alert.active, true);
    assert.equal(al.on, false);
    homekit.write('Alert', false);
    await sleep(300);
    assert.equal(al.on, true);
    assert.deepEqual(al.resumed, [al.schedule]);
    assert.ok(fake.wire().some(([m, p]) => m === 'set_scene' && p[0] === 'ct'), JSON.stringify(fake.wire()));
  }));

test('any write in the batch before the alert is undone by the restore', () =>
  withLamp({}, { alert: { brightness: 100 }, initial: { bright: 40 } }, async ({ fake, homekit }) => {
    homekit.scene({ On: true, Brightness: 100 });
    homekit.write('Alert', true);
    await sleep(250);
    fake.reset();
    homekit.write('Alert', false);
    await sleep(500);
    const wire = fake.wire();
    assert.ok(wire.some(([m, p]) => m === 'set_power' && p[0] === 'off'), JSON.stringify(wire));
    assert.ok(
      wire.some(([m, p]) => (m === 'set_scene' && p[p.length - 1] === 40) || (m === 'set_bright' && p[0] === 40)),
      JSON.stringify(wire)
    );
  }));

test('an AL-off well before the alert is not undone', () =>
  withLamp({}, { initial: { power: true } }, async ({ lamp, homekit }) => {
    const al = fakeAdaptive(lamp);
    al.hubTurnsOff();
    await sleep(700);
    homekit.write('Alert', true);
    await sleep(200);
    homekit.write('Alert', false);
    await sleep(300);
    assert.equal(al.on, false);
    assert.equal(al.resumed.length, 0);
  }));

test('AL that survives the alert is left alone', () =>
  withLamp({}, { initial: { power: true } }, async ({ lamp, homekit }) => {
    const al = fakeAdaptive(lamp);
    homekit.write('Alert', true);
    await sleep(200);
    homekit.write('Alert', false);
    await sleep(300);
    assert.equal(al.on, true);
    assert.equal(al.resumed.length, 0);
  }));

// ------------------------------------------------------------ new in this plugin

test('an alert survives a bridge restart: the door closing still restores the lamp', async () => {
  const fake = new FakeLamp();
  await fake.listen();
  const first = await makeLamp(fake, { alert: {}, initial: { power: true, colorMode: 3 } });
  first.homekit.write('Alert', true);
  await sleep(200);
  const saved = { ...first.saved };
  first.lamp.close();
  assert.equal(saved.alert.active, true);

  // The bridge comes back while the door is still open.
  const second = await makeLamp(fake, { alert: {}, initial: { power: true, hue: 0, sat: 100 }, saved });
  assert.equal(second.homekit.values.Alert, true, 'HomeKit is told the alert is still on');
  fake.reset();
  second.homekit.write('Alert', false);
  await sleep(200);
  assert.deepEqual(fake.wire(), [['set_hsv', [10, 20, 'smooth', 400]]]);
  assert.equal(second.saved.alert.active, false);
  second.lamp.close();
  await fake.close();
});

test('a restore the lamp missed is owed, and goes out when the lamp answers', () =>
  withLamp(
    { props: { power: 'on' } },
    { initial: { power: true, colorMode: 3 }, connection: { timeout: 200, recoverWithin: 200 } },
    async ({ fake, lamp, homekit, saved }) => {
      homekit.write('Alert', true);
      await sleep(200);
      fake.silent = true;
      homekit.write('Alert', false);
      await sleep(1000);
      assert.ok(lamp.alert.pendingRestore, 'owed');
      assert.ok(saved.alert.pendingRestore, 'and saved');
      fake.silent = false;
      fake.reset();
      lamp.lastRefresh = 0;
      lamp.refreshIfStale();
      await sleep(300);
      assert.ok(fake.wire().some(([m, p]) => m === 'set_hsv' && p[0] === 10 && p[1] === 20), JSON.stringify(fake.wire()));
      assert.equal(lamp.alert.pendingRestore, null);
    }
  ));

test('a newer HomeKit write replaces a restore that was owed', () =>
  withLamp(
    {},
    { initial: { power: true, colorMode: 3 }, connection: { timeout: 200, recoverWithin: 200 } },
    async ({ fake, lamp, homekit }) => {
      homekit.write('Alert', true);
      await sleep(200);
      fake.silent = true;
      homekit.write('Alert', false);
      await sleep(1000);
      assert.ok(lamp.alert.pendingRestore);
      fake.silent = false;
      homekit.write('Brightness', 30);
      assert.equal(lamp.alert.pendingRestore, null);
      fake.reset();
      await sleep(300);
      assert.ok(!fake.methods().includes('set_hsv'), JSON.stringify(fake.wire()));
    }
  ));

test('a new alert while a restore is owed keeps the state from before the first one', () =>
  withLamp(
    {},
    { initial: { power: true, colorMode: 3 }, connection: { timeout: 200, recoverWithin: 200 } },
    async ({ fake, lamp, homekit }) => {
      homekit.write('Alert', true);
      await sleep(200);
      fake.silent = true;
      homekit.write('Alert', false);
      await sleep(1000);
      fake.silent = false;
      homekit.write('Alert', true);
      await sleep(200);
      assert.equal(lamp.alert.snapshot.hue, 10, 'not the red the lamp is still showing');
      fake.reset();
      homekit.write('Alert', false);
      await sleep(200);
      assert.deepEqual(fake.wire(), [['set_hsv', [10, 20, 'smooth', 400]]]);
    }
  ));
