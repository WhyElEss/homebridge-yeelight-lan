'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { FakeLamp, makeLamp, fakeAdaptive, lampSays, deadPort, sleep, AL } = require('./helpers');

// A bedside lamp: no active_mode at all, and a real nl_br - the shape the old
// probe, asking only about active_mode, missed.
const bedside = (nl = '0', extra = {}) => ({ props: { active_mode: '', nl_br: nl, ...extra } });

async function withLamp(fakeOptions, lampOptions, body) {
  const fake = new FakeLamp(fakeOptions);
  await fake.listen();
  const made = await makeLamp(fake, { moonlight: true, ...lampOptions });
  try {
    await body({ fake, ...made });
  } finally {
    made.lamp.close();
    await fake.close();
  }
}

test('night mode is found through nl_br, and kept with the accessory', () =>
  withLamp(bedside('0'), { initial: { power: true } }, async ({ lamp, saved }) => {
    assert.equal(lamp.night.prop, 'nl_br');
    assert.equal(lamp.night.on, false);
    assert.equal(saved.moonlightProp, 'nl_br');
  }));

test('a lamp that knows neither property has no night mode', () =>
  withLamp({ props: { active_mode: '', nl_br: '' } }, {}, async ({ lamp }) => {
    assert.equal(lamp.night.prop, null);
    assert.equal(lamp.night.probed, true);
  }));

test('switching it on is one set_power carrying mode 5', () =>
  withLamp(bedside('0'), { initial: { bright: 60 } }, async ({ fake, lamp, homekit }) => {
    homekit.write('Moonlight', true);
    await sleep(200);
    assert.deepEqual(fake.wire(), [['set_power', ['on', 'smooth', 400, 5]]]);
    assert.equal(homekit.values.On, true);
    assert.equal(homekit.values.Brightness, 1);
    assert.equal(lamp.night.snapshot.bright, 60);
  }));

test('Adaptive Lighting cannot end the mode, a person can', () =>
  withLamp(bedside('0'), { initial: { power: true, bright: 60 } }, async ({ fake, lamp, homekit }) => {
    homekit.write('Moonlight', true);
    await sleep(200);
    fake.reset();
    homekit.write('ColorTemperature', 300, AL);
    await sleep(200);
    assert.deepEqual(fake.wire(), []);
    assert.equal(homekit.values.Moonlight, true);
    assert.equal(lamp.mired, 300, 'the nudge is kept for the way out');
    homekit.write('ColorTemperature', 300);
    await sleep(200);
    assert.deepEqual(fake.methods(), ['set_ct_abx']);
    assert.equal(homekit.values.Moonlight, false);
  }));

test('the brightness slider ends the mode and is obeyed', () =>
  withLamp(bedside('0'), { initial: { power: true, bright: 60 } }, async ({ fake, homekit }) => {
    homekit.write('Moonlight', true);
    await sleep(200);
    fake.reset();
    homekit.write('Brightness', 40);
    await sleep(200);
    assert.deepEqual(fake.methods(), ['set_bright']);
    assert.equal(homekit.values.Moonlight, false);
    assert.equal(homekit.values.Brightness, 40);
  }));

test('a colour ends the mode too, by set_hsv', () =>
  withLamp(bedside('0'), { initial: { power: true, bright: 60 } }, async ({ fake, homekit }) => {
    homekit.write('Moonlight', true);
    await sleep(200);
    fake.reset();
    homekit.scene({ Hue: 240, Saturation: 100 });
    await sleep(200);
    assert.deepEqual(fake.methods(), ['set_hsv']);
    assert.equal(homekit.values.Moonlight, false);
  }));

test('the lamp is the authority on the mode', () =>
  withLamp(bedside('0'), { initial: { power: true, bright: 60 } }, async ({ lamp, homekit }) => {
    await lampSays(lamp, { nl_br: '1', bright: '1' });
    assert.equal(homekit.values.Moonlight, true);
    assert.equal(homekit.values.Brightness, 1);
    await lampSays(lamp, { nl_br: '0' });
    assert.equal(homekit.values.Moonlight, false);
    await lampSays(lamp, { bright: '70' });
    assert.equal(homekit.values.Brightness, 70);
  }));

test('switching it off puts back the temperature and brightness from before', () =>
  withLamp(bedside('0'), { initial: { power: true, bright: 60 } }, async ({ fake, homekit }) => {
    homekit.write('Moonlight', true);
    await sleep(200);
    fake.reset();
    homekit.write('Moonlight', false);
    await sleep(250);
    assert.deepEqual(fake.methods().sort(), ['set_bright', 'set_ct_abx']);
    assert.equal(homekit.values.Brightness, 60);
    assert.equal(homekit.values.Moonlight, false);
    assert.equal(homekit.values.On, true);
  }));

test('the same tap arriving five times is one command each way', () =>
  withLamp(bedside('0'), { initial: { power: true } }, async ({ fake, homekit }) => {
    for (let i = 0; i < 5; i += 1) homekit.write('Moonlight', true);
    await sleep(300);
    assert.equal(fake.methods().length, 1);
    assert.equal(homekit.values.Moonlight, true);
    fake.reset();
    for (let i = 0; i < 5; i += 1) homekit.write('Moonlight', false);
    await sleep(300);
    assert.ok(fake.methods().length <= 2, `${fake.methods()}`);
    assert.equal(homekit.values.Moonlight, false);
  }));

test('a nudge already in the coalescing window cannot end the mode (23:00, 2026-08-31)', () =>
  withLamp(bedside('0'), { initial: { power: true, bright: 100, mired: 10 ** 6 / 2415 } }, async ({ fake, lamp, homekit }) => {
    fakeAdaptive(lamp);
    await lampSays(lamp, { power: 'on' });
    fake.reset();
    homekit.write('ColorTemperature', 300, AL);
    homekit.write('Moonlight', true);
    await sleep(400);
    assert.deepEqual(fake.methods(), ['set_power']);
    assert.equal(lamp.night.on, true);
    assert.equal(lamp.mired, 300);
    fake.reset();
    homekit.write('Moonlight', false);
    await sleep(300);
    const out = fake.received.find((r) => r.method === 'set_ct_abx');
    assert.equal(out && out.params[0], Math.round(10 ** 6 / 300));
    assert.ok(fake.wire().some(([m, p]) => m === 'set_bright' && p[0] === 100));
  }));

test('a brightness in the window becomes what the mode restores', () =>
  withLamp(bedside('0'), { initial: { power: true, bright: 100 } }, async ({ fake, lamp, homekit }) => {
    homekit.write('Brightness', 40);
    homekit.write('Moonlight', true);
    await sleep(400);
    assert.deepEqual(fake.methods(), ['set_power']);
    assert.equal(lamp.night.snapshot.bright, 40);
  }));

test('opening the Home app costs one read for power and night mode together', () =>
  withLamp({ props: { power: 'on', active_mode: '', nl_br: '0' } }, {}, async ({ fake, lamp, homekit }) => {
    lamp.lastRefresh = 0;
    homekit.read('On');
    homekit.read('Moonlight');
    await sleep(200);
    assert.deepEqual(fake.wire(), [['get_prop', ['power', 'nl_br']]]);
  }));

test('leaving night mode by the slider stays off set_scene; once out, a scene again', () =>
  withLamp(bedside('1'), { initial: { power: true } }, async ({ fake, lamp, homekit }) => {
    fakeAdaptive(lamp);
    await lampSays(lamp, { power: 'on', nl_br: '1' });
    assert.equal(lamp.night.on, true);
    fake.reset();
    homekit.write('Brightness', 60);
    homekit.write('ColorTemperature', 380);
    await sleep(300);
    assert.deepEqual(fake.methods(), ['set_ct_abx', 'set_bright']);
    fake.reset();
    homekit.write('Brightness', 70);
    homekit.write('ColorTemperature', 390, AL);
    await sleep(300);
    assert.deepEqual(fake.methods(), ['set_scene']);
  }));

test('night mode entered from off goes back to off with one set_power', () =>
  withLamp(bedside('0'), {}, async ({ fake, lamp, homekit }) => {
    homekit.write('Moonlight', true);
    await sleep(200);
    assert.deepEqual(fake.wire(), [['set_power', ['on', 'smooth', 400, 5]]]);
    fake.reset();
    homekit.write('Moonlight', false);
    await sleep(300);
    assert.deepEqual(fake.wire(), [['set_power', ['off', 'smooth', 400]]]);
    assert.equal(lamp.power, false);
    assert.equal(homekit.values.On, false);
  }));

test('night mode belongs to a lit lamp', () =>
  withLamp(bedside('0'), {}, async ({ lamp, homekit }) => {
    await lampSays(lamp, { nl_br: '1' });
    assert.equal(lamp.night.on, false, 'a dark lamp with nl_br 1 is not in the mode');
    await lampSays(lamp, { nl_br: '1', bright: '1', power: 'on' });
    assert.equal(lamp.night.on, true, 'nl_br then power in one message');
    assert.equal(homekit.values.Moonlight, true);
    await lampSays(lamp, { power: 'off' });
    assert.equal(lamp.night.on, false);
    assert.equal(homekit.values.Moonlight, false);
  }));

test('night mode entered from a colour goes back to that colour', () =>
  withLamp(bedside('0'), { initial: { power: true } }, async ({ fake, lamp, homekit }) => {
    await lampSays(lamp, { power: 'on', color_mode: '3', hue: '240', sat: '100', bright: '60' });
    homekit.write('Moonlight', true);
    await sleep(200);
    fake.reset();
    homekit.write('Moonlight', false);
    await sleep(300);
    assert.deepEqual(fake.wire(), [
      ['set_hsv', [240, 100, 'smooth', 400]],
      ['set_bright', [60, 'smooth', 400]],
    ]);
  }));

test('a lamp known to have night mode is not probed at launch', async () => {
  const fake = new FakeLamp(bedside('0'));
  await fake.listen();
  const { lamp, homekit } = await makeLamp(fake, {
    moonlight: true,
    initial: { power: true },
    saved: { moonlightProp: 'nl_br' },
  });
  assert.equal(fake.connections, 0);
  homekit.write('Moonlight', true);
  await sleep(200);
  assert.deepEqual(fake.wire(), [['set_power', ['on', 'smooth', 400, 5]]]);
  lamp.close();
  await fake.close();
});

test('unreachable at launch: probed again on the first connection that gets through', async () => {
  const fake = new FakeLamp(bedside('0'));
  await fake.listen();
  const { lamp, homekit, saved } = await makeLamp(null, {
    moonlight: true,
    port: await deadPort(),
    initial: { power: true },
    connection: { recoverWithin: 600 },
    settle: 600,
  });
  assert.equal(lamp.night.unprobed, true);
  lamp.relocate('127.0.0.1', fake.port);
  homekit.write('On', true);
  await sleep(400);
  assert.ok(fake.wire().some(([m, p]) => m === 'get_prop' && p.includes('nl_br')), JSON.stringify(fake.wire()));
  assert.equal(saved.moonlightProp, 'nl_br');
  lamp.close();
  await fake.close();
});

test('night mode survives a restart of the bridge', async () => {
  const fake = new FakeLamp(bedside('1'));
  await fake.listen();
  const { lamp, homekit, saved } = await makeLamp(fake, {
    moonlight: true,
    initial: { power: true, bright: 1 },
    saved: {
      moonlightProp: 'nl_br',
      nightOn: true,
      moonlightSnapshot: { bright: 100, power: true, colorMode: 2 },
    },
  });
  fakeAdaptive(lamp);
  assert.equal(lamp.night.on, true);
  // 05:02:38 on 2026-10-24: the curve's first temperature after a launch.
  homekit.write('ColorTemperature', 370, AL);
  await sleep(200);
  assert.ok(!fake.methods().includes('set_ct_abx'));
  homekit.write('Moonlight', false);
  await sleep(300);
  assert.ok(fake.wire().some(([m, p]) => m === 'set_bright' && p[0] === 100), JSON.stringify(fake.wire()));
  assert.equal(saved.moonlightSnapshot, null);
  lamp.close();
  await fake.close();
});

test('a lamp with night mode switched off in the config is never probed', () =>
  withLamp(bedside('0'), { moonlight: false }, async ({ fake, lamp }) => {
    assert.equal(fake.connections, 0);
    assert.equal(lamp.night.enabled, false);
  }));
