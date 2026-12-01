'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { FakeLamp, makeLamp, fakeAdaptive, lampSays, deadPort, sleep, AL } = require('./helpers');

async function withLamp(fakeOptions, lampOptions, body) {
  const fake = new FakeLamp(fakeOptions);
  await fake.listen();
  const made = await makeLamp(fake, lampOptions);
  try {
    await body({ fake, ...made });
  } finally {
    made.lamp.close();
    await fake.close();
  }
}

// ------------------------------------------------------------ scenes

test('an automation on a lamp that is off is one set_scene', () =>
  withLamp({}, {}, async ({ fake, lamp, homekit }) => {
    homekit.scene({ On: true, Brightness: 100, ColorTemperature: 300 });
    await sleep(200);
    assert.deepEqual(fake.wire(), [['set_scene', ['ct', 3333, 100]]]);
    assert.equal(lamp.power, true);
  }));

test('a temperature the lamp already holds is kept as the lamp reported it', () =>
  // The lamp said 2702 K; HomeKit's 370 mired is the same at HomeKit's
  // resolution, so the wake carries the lamp's own value rather than 2703.
  withLamp({}, {}, async ({ fake, homekit }) => {
    homekit.scene({ On: true, Brightness: 100, ColorTemperature: 370 });
    await sleep(200);
    assert.deepEqual(fake.wire(), [['set_scene', ['ct', 2702, 100]]]);
  }));

test('the same automation on a slow lamp is still one write, never resent', () =>
  withLamp({ delay: 500 }, {}, async ({ fake, homekit }) => {
    homekit.scene({ On: true, Brightness: 100, ColorTemperature: 370 });
    await sleep(300);
    assert.equal(fake.methods().length, 1);
  }));

test('brightness alone on a lit lamp is a smooth set_bright', () =>
  withLamp({}, { initial: { power: true } }, async ({ fake, homekit }) => {
    homekit.write('Brightness', 40);
    await sleep(200);
    assert.deepEqual(fake.wire(), [['set_bright', [40, 'smooth', 400]]]);
  }));

test('Hue and Saturation arriving as two writes merge into one set_hsv', () =>
  withLamp({}, { initial: { power: true } }, async ({ fake, homekit }) => {
    homekit.scene({ Hue: 120, Saturation: 80 });
    await sleep(200);
    assert.deepEqual(fake.wire(), [['set_hsv', [120, 80, 'smooth', 400]]]);
  }));

test('an explicit Off wins over anything else in the same window', () =>
  withLamp({}, { initial: { power: true } }, async ({ fake, homekit }) => {
    homekit.scene({ On: false, Brightness: 100 });
    await sleep(200);
    assert.deepEqual(fake.wire(), [['set_power', ['off', 'smooth', 400]]]);
  }));

test('an explicit On still goes out when the cache is not the lamp own word', () =>
  withLamp({}, { initial: { power: true } }, async ({ fake, homekit }) => {
    homekit.write('On', true);
    await sleep(200);
    assert.deepEqual(fake.methods(), ['set_power']);
  }));

test('an On after a reconnect goes to the lamp again', () =>
  withLamp({}, { initial: { power: true } }, async ({ fake, lamp, homekit }) => {
    await lampSays(lamp, { power: 'on' });
    lamp.connection.reset('test');
    homekit.write('On', true);
    await sleep(200);
    assert.deepEqual(fake.methods(), ['set_power']);
  }));

// ------------------------------------------------------------ waking

test('a bare On wakes the lamp the way it was told to', async (t) => {
  await t.test('configured brightness plus the curve, in one command', () =>
    withLamp({}, { powerOn: { brightness: 100 } }, async ({ fake, lamp, homekit }) => {
      fakeAdaptive(lamp);
      homekit.write('On', true);
      await sleep(200);
      assert.deepEqual(fake.wire(), [['set_scene', ['ct', 2702, 100]]]);
    }));
  await t.test("a scene's own brightness is left alone", () =>
    withLamp({}, { powerOn: { brightness: 100 } }, async ({ fake, lamp, homekit }) => {
      fakeAdaptive(lamp);
      homekit.scene({ On: true, Brightness: 40 });
      await sleep(200);
      assert.deepEqual(fake.wire(), [['set_scene', ['ct', 2702, 40]]]);
    }));
  await t.test('a redundant On to a lit lamp stays a plain set_power', () =>
    withLamp(
      {},
      { initial: { power: true }, powerOn: { brightness: 100 } },
      async ({ fake, lamp, homekit }) => {
        fakeAdaptive(lamp);
        homekit.write('On', true);
        await sleep(200);
        assert.deepEqual(fake.methods(), ['set_power']);
      }
    ));
  await t.test('no brightness configured: the curve alone, in one command', () =>
    withLamp({}, {}, async ({ fake, lamp, homekit }) => {
      fakeAdaptive(lamp);
      homekit.write('On', true);
      await sleep(200);
      assert.deepEqual(fake.wire(), [['set_scene', ['ct', 2702, 50]]]);
    }));
  await t.test('a lamp left in a colour wakes white at the configured temperature', () =>
    withLamp(
      {},
      { powerOn: { brightness: 100, kelvin: 2700 }, initial: { hue: 120, sat: 100, colorMode: 3 } },
      async ({ fake, homekit }) => {
        homekit.write('On', true);
        await sleep(200);
        assert.deepEqual(fake.wire(), [['set_scene', ['ct', 2700, 100]]]);
      }
    ));
  await t.test('a running curve beats the configured temperature', () =>
    withLamp({}, { powerOn: { brightness: 100, kelvin: 2700 } }, async ({ fake, lamp, homekit }) => {
      fakeAdaptive(lamp);
      homekit.write('On', true);
      await sleep(200);
      assert.deepEqual(fake.wire(), [['set_scene', ['ct', 2702, 100]]]);
    }));
  await t.test('nothing configured and no curve: just set_power', () =>
    withLamp({}, {}, async ({ fake, homekit }) => {
      homekit.write('On', true);
      await sleep(200);
      assert.deepEqual(fake.methods(), ['set_power']);
    }));
  await t.test('HomeKit is told the brightness the lamp woke at', () =>
    withLamp({}, { powerOn: { brightness: 100 }, initial: { bright: 1 } }, async ({ fake, homekit }) => {
      homekit.write('On', true);
      await sleep(250);
      assert.equal(fake.wire()[0][1][2], 100);
      assert.equal(homekit.values.Brightness, 100);
    }));
});

// ------------------------------------------------------------ HomeKit side

test('HomeKit reads are answered from memory; a stale one refreshes behind', () =>
  withLamp({}, { initial: { power: true } }, async ({ fake, lamp, homekit }) => {
    lamp.lastRefresh = Date.now();
    const started = Date.now();
    const values = [1, 2, 3, 4, 5].map(() => homekit.read('On'));
    assert.ok(Date.now() - started < 50);
    assert.deepEqual(values, [true, true, true, true, true]);
    await sleep(150);
    assert.equal(fake.methods().length, 0);
    lamp.lastRefresh = 0;
    homekit.read('On');
    await sleep(200);
    assert.deepEqual(fake.methods(), ['get_prop']);
  }));

test('writes are accepted at once, the command goes out after', () =>
  withLamp({ delay: 600 }, { initial: { power: true } }, async ({ fake, homekit }) => {
    const started = Date.now();
    homekit.write('Brightness', 40);
    assert.ok(Date.now() - started < 50);
    assert.equal(fake.methods().length, 0);
    await sleep(900);
    assert.deepEqual(fake.methods(), ['set_bright']);
  }));

test('a command the lamp never takes puts HomeKit back', () =>
  withLamp(
    { silent: true },
    { connection: { timeout: 200, recoverWithin: 0 } },
    async ({ homekit }) => {
      homekit.write('On', true);
      assert.equal(homekit.values.On, true);
      await sleep(1200);
      assert.equal(homekit.values.On, false);
    }
  ));

test('a lamp rebuilt from the cache reads its real state in one background command', () =>
  withLamp(
    { props: { power: 'off', bright: '30', ct: '2702', hue: '10', sat: '20', color_mode: '2' } },
    { initial: { power: true } },
    async ({ fake, lamp, homekit }) => {
      await lamp.refreshState();
      assert.deepEqual(fake.methods(), ['get_prop']);
      assert.equal(lamp.power, false);
      assert.equal(lamp.bright, 30);
      assert.equal(homekit.values.On, false);
      assert.equal(homekit.values.Brightness, 30);
    }
  ));

test("the lamp's state is read on the first connection that gets through", async () => {
  const fake = new FakeLamp({ props: { power: 'on', bright: '100', ct: '2762' } });
  await fake.listen();
  const { lamp, homekit } = await makeLamp(fake, {
    port: await deadPort(),
    connection: { recoverWithin: 600 },
  });
  await lamp.refreshState();
  assert.equal(lamp.stateUnread, true);
  lamp.relocate('127.0.0.1', fake.port);
  fake.reset();
  homekit.write('Brightness', 40);
  await sleep(300);
  const reads = fake.received.filter((r) => r.method === 'get_prop');
  assert.equal(reads.length, 1);
  assert.ok(reads[0].params.includes('bright'));
  assert.equal(lamp.stateUnread, false);
  lamp.close();
  await fake.close();
});

test('the launch read is background: a HomeKit write does not wait behind it', async () => {
  const fake = new FakeLamp({ silent: true });
  await fake.listen();
  const { lamp, homekit } = await makeLamp(fake, {
    initial: { power: true },
    connection: { timeout: 300, recoverWithin: 10000 },
  });
  lamp.refreshState();
  homekit.write('On', false);
  await sleep(700);
  assert.ok(
    fake.received.some((r) => r.method === 'set_power'),
    `the Off waited: ${JSON.stringify(fake.wire())}`
  );
  assert.equal(fake.methods().filter((m) => m === 'get_prop').length, 1, 'the read was not retried');
  lamp.close();
  await fake.close();
});

// ------------------------------------------------------------ echo

test('a finger on the brightness slider is not fought by the lamp', () =>
  withLamp({ echo: true }, { initial: { bright: 5, mired: 10 ** 6 / 2967 } }, async ({ lamp, homekit }) => {
    homekit.write('On', true);
    for (const v of [5, 20, 66, 100]) {
      homekit.write('Brightness', v);
      await sleep(150);
    }
    await sleep(700);
    const backwards = homekit.told('Brightness').filter((v) => v !== 100);
    assert.deepEqual(backwards, []);
    assert.equal(lamp.bright, 100);
  }));

test('a change made anywhere else still reaches HomeKit; our own echo does not', () =>
  withLamp({ echo: true }, { initial: { power: true } }, async ({ lamp, homekit }) => {
    lamp.ingest({ bright: '17' }, { live: true });
    assert.equal(homekit.values.Brightness, 17);
    homekit.write('Brightness', 80);
    await sleep(300);
    const told = homekit.told('Brightness').length;
    lamp.ingest({ bright: '80' }, { live: true });
    assert.equal(homekit.told('Brightness').length, told, 'echo held back');
    assert.equal(lamp.bright, 80);
  }));

// ------------------------------------------------------------ sliders

const dragStep = (homekit, bright, mired, withOn) => {
  if (withOn) homekit.write('On', true);
  homekit.write('Brightness', bright);
  homekit.write('ColorTemperature', mired, AL);
};

test('a slider step on a lit lamp is one set_scene, without set_power', () =>
  withLamp({ delay: 90 }, { initial: { power: true } }, async ({ fake, lamp, homekit }) => {
    fakeAdaptive(lamp);
    await lampSays(lamp, { power: 'on' });
    dragStep(homekit, 84, 412, true);
    await sleep(300);
    assert.deepEqual(fake.wire(), [['set_scene', ['ct', 2427, 84]]]);
  }));

test('a fast drag never leaves the lamp more than a step behind', () =>
  withLamp({ delay: 400 }, { initial: { power: true } }, async ({ fake, lamp, homekit }) => {
    fakeAdaptive(lamp);
    await lampSays(lamp, { power: 'on' });
    for (let b = 100; b > 20; b -= 4) {
      dragStep(homekit, b, 300 + (100 - b), true);
      await sleep(140);
    }
    await sleep(1200);
    const wire = fake.wire();
    assert.ok(wire.length <= 10, `${wire.length} commands`);
    assert.equal(wire[wire.length - 1][1][2], 24);
    assert.equal(lamp.pending, null);
    assert.equal(lamp.inflight, null);
  }));

test('a step arriving after the Off does not wake the lamp; an explicit On does', () =>
  withLamp({ delay: 90 }, { initial: { power: true } }, async ({ fake, lamp, homekit }) => {
    fakeAdaptive(lamp);
    await lampSays(lamp, { power: 'on' });
    homekit.write('On', false);
    await sleep(250);
    dragStep(homekit, 41, 452, false);
    await sleep(400);
    assert.deepEqual(fake.wire(), [['set_power', ['off', 'smooth', 400]]]);
    assert.equal(lamp.power, false);
    assert.equal(homekit.values.On, false);
    assert.equal(lamp.bright, 41);
    fake.reset();
    homekit.scene({ On: true, Brightness: 60 });
    await sleep(300);
    assert.deepEqual(fake.methods(), ['set_scene']);
  }));

test('after the tail, a brightness wakes the lamp and HomeKit is told it is on', () =>
  withLamp({}, { initial: { power: true } }, async ({ fake, lamp, homekit }) => {
    homekit.write('On', false);
    await sleep(150);
    lamp.offAt = Date.now() - 2500;
    fake.reset();
    homekit.values.On = false;
    homekit.write('Brightness', 30);
    await sleep(200);
    assert.deepEqual(fake.methods(), ['set_scene']);
    assert.equal(homekit.values.On, true);
  }));

test('brightness dragged to zero is an Off, and a second zero never wakes the lamp', () =>
  withLamp({}, { initial: { power: true, bright: 60 } }, async ({ fake, homekit }) => {
    homekit.write('Brightness', 0);
    await sleep(200);
    assert.deepEqual(fake.wire(), [['set_power', ['off', 'smooth', 400]]]);
    assert.equal(homekit.values.On, false, 'HomeKit On follows, though only Brightness was written');
    fake.reset();
    homekit.write('Brightness', 0);
    await sleep(200);
    assert.ok(!fake.methods().includes('set_scene'));
  }));

test('a second Off for a lamp known to be off sends nothing', () =>
  withLamp({}, { initial: { power: true } }, async ({ fake, lamp, homekit }) => {
    await lampSays(lamp, { power: 'on' });
    homekit.write('Brightness', 0);
    await sleep(250);
    await lampSays(lamp, { power: 'off' });
    fake.reset();
    homekit.write('Brightness', 0);
    homekit.write('On', false);
    await sleep(250);
    assert.deepEqual(fake.wire(), []);
  }));

// ------------------------------------------------------------ hub bursts

async function burst(from, values, curve) {
  const fake = new FakeLamp({ delay: curve ? 60 : 20 });
  await fake.listen();
  const { lamp, homekit } = await makeLamp(
    fake,
    from === 'off' ? {} : { initial: { power: true, bright: from } }
  );
  if (curve) fakeAdaptive(lamp);
  for (const b of values) {
    homekit.write('On', true);
    homekit.write('Brightness', b);
    if (curve) homekit.write('ColorTemperature', curve[b], AL);
    await sleep(8);
  }
  await sleep(500);
  const wire = fake.wire();
  const last = wire[wire.length - 1];
  const level = last && (last[0] === 'set_bright' ? last[1][0] : last[1][last[1].length - 1]);
  const result = { wire, level, shown: homekit.values.Brightness, bright: lamp.bright };
  lamp.close();
  await fake.close();
  return result;
}

test('a burst from the hub lands on the end the drag went to', async () => {
  let r = await burst('off', [67, 6, 98, 100]);
  assert.equal(r.level, 100);
  assert.equal(r.shown, 100);
  r = await burst('off', [100, 60, 96, 100, 1]);
  assert.equal(r.wire.length, 1, JSON.stringify(r.wire));
  assert.equal(r.level, 100);
  assert.equal(r.shown, 100);
  r = await burst(80, [30, 70, 10, 50]);
  assert.equal(r.level, 10);
  assert.equal(r.shown, 10);
  r = await burst(50, [70, 30, 45]);
  assert.equal(r.level, 45);
  assert.equal(r.shown, 45);
});

test('a burst does not leave Adaptive Lighting on a dropped value', async () => {
  const r = await burst('off', [100, 4, 52, 3], { 100: 333, 4: 202, 52: 280, 3: 202 });
  assert.deepEqual(r.wire, [['set_scene', ['ct', 3003, 100]]]);
});

test('a burst whose choice is its last value still gets its curve temperature', async () => {
  const r = await burst('off', [67, 6, 98, 100], { 67: 300, 6: 220, 98: 240, 100: 250 });
  const last = r.wire[r.wire.length - 1];
  const ct = last[0] === 'set_scene' ? last[1][1] : last[1][0];
  assert.equal(r.bright, 100);
  assert.equal(ct, Math.round(10 ** 6 / 250), JSON.stringify(r.wire));
});

test('a burst with a 64 ms gap is still one burst', () =>
  withLamp({}, {}, async ({ fake, homekit }) => {
    for (const [b, gap] of [
      [100, 0],
      [3, 64],
      [3, 10],
      [51, 10],
    ]) {
      await sleep(gap);
      homekit.write('On', true);
      homekit.write('Brightness', b);
    }
    await sleep(500);
    const last = fake.received[fake.received.length - 1];
    const level = last.method === 'set_bright' ? last.params[0] : last.params[last.params.length - 1];
    assert.equal(level, 100);
  }));

test('a drag at the Home app own pace reaches the lamp step by step', () =>
  withLamp({}, { initial: { power: true } }, async ({ fake, homekit }) => {
    for (const b of [80, 60, 40]) {
      homekit.write('Brightness', b);
      await sleep(220);
    }
    await sleep(200);
    assert.deepEqual(fake.wire().map(([, p]) => p[0]), [80, 60, 40]);
  }));

// ------------------------------------------------------------ missed power

test('an Off the lamp missed goes again when it answers; a newer write replaces it', () =>
  withLamp(
    { props: { power: 'on' } },
    { initial: { power: true }, connection: { timeout: 200, recoverWithin: 300 } },
    async ({ fake, lamp, homekit }) => {
      await lampSays(lamp, { power: 'on' });
      fake.silent = true;
      homekit.write('On', false);
      await sleep(1200);
      assert.deepEqual(lamp.missedPower && lamp.missedPower.power, false);
      fake.silent = false;
      fake.reset();
      lamp.lastRefresh = 0;
      lamp.refreshIfStale();
      await sleep(400);
      assert.ok(fake.wire().some(([m, p]) => m === 'set_power' && p[0] === 'off'), JSON.stringify(fake.wire()));
      assert.equal(lamp.power, false);
      assert.equal(lamp.missedPower, null);

      fake.silent = true;
      homekit.write('On', true);
      await sleep(1200);
      fake.silent = false;
      homekit.write('On', false);
      assert.equal(lamp.missedPower, null);
    }
  ));

test("Adaptive Lighting's nudges do not hold the queue for a dead lamp", () =>
  withLamp(
    { silent: true },
    { initial: { power: true }, connection: { timeout: 300, recoverWithin: 5000 } },
    async ({ fake, lamp, homekit }) => {
      fakeAdaptive(lamp);
      await lampSays(lamp, { power: 'on' });
      homekit.write('ColorTemperature', 360, AL);
      await sleep(100);
      homekit.write('On', false);
      await sleep(450);
      assert.ok(fake.wire().some(([m, p]) => m === 'set_power' && p[0] === 'off'), JSON.stringify(fake.methods()));
      assert.equal(fake.methods().filter((m) => m === 'set_ct_abx').length, 1);
    }
  ));

test('a lamp found at a new address takes the command waiting for it', async () => {
  const fake = new FakeLamp();
  await fake.listen();
  const { lamp, homekit, saved } = await makeLamp(null, {
    port: await deadPort(),
    initial: { power: true },
    connection: { recoverWithin: 3000 },
  });
  let asked = 0;
  lamp.on('lost', () => {
    asked += 1;
    if (asked === 1) setTimeout(() => lamp.relocate('127.0.0.1', fake.port), 100);
  });
  homekit.write('On', false);
  await sleep(1200);
  assert.ok(asked >= 1);
  assert.ok(fake.methods().includes('set_power'));
  assert.equal(lamp.power, false);
  assert.equal(saved.endpoint, `127.0.0.1:${fake.port}`);
  lamp.close();
  await fake.close();
});

// ------------------------------------------------------------ identify

test('identify flashes a lit lamp and never throws, refused or not', () =>
  withLamp({ refuse: { start_cf: 'unsupported method' } }, { initial: { power: true } }, async ({ fake, lamp }) => {
    assert.doesNotThrow(() => lamp.identify());
    await sleep(150);
    const [method, params] = fake.wire()[0];
    assert.equal(method, 'start_cf');
    // Every CT value inside the spec's 1700-6500.
    const tuples = params[2].split(',').map(Number);
    for (let i = 0; i < tuples.length; i += 4) {
      assert.equal(tuples[i + 1], 2);
      assert.ok(tuples[i + 2] >= 1700 && tuples[i + 2] <= 6500);
    }
  }));

test('identify on a lamp that is off sends nothing', () =>
  withLamp({}, {}, async ({ fake, lamp }) => {
    lamp.identify();
    await sleep(100);
    assert.deepEqual(fake.wire(), []);
  }));
