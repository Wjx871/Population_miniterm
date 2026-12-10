import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAzureContainerController, proveAzureTunnel } from '../r07a/real-azure.mjs';

const id = 'a'.repeat(64);
const image = 'sha256:54d47d0d6ff95f1a9277114ab3f4545b1e69a55761eba903079fa3c3f31e594d';
const baseline = '0001-01-01T00:00:00Z';
const first = '2026-12-08T10:11:12.123456789Z';
const second = '2026-12-08T10:12:12.987654321Z';
const audit = { diff: 0, tmpEntries: 0, logLines: 5, logHits: 0 };
const ok = (started, rest = {}) => ({ id, started, ...rest });
const after = (started) => ok(started, { assets: 5, portReleased: true });
const actual = (state, started, fields = {}) => ok(started, { image, state, restartCount: 0, pid: state === 'running' ? 888 : 0, ...fields });

function scenario(sequence, { proveFailure, onAssert, onRemote } = {}) {
  const original = Object.freeze({ pid: 4128 });
  let tunnel = original;
  const calls = [];
  const events = [];
  let assertionCount = 0;
  const controller = createAzureContainerController({ id, started: baseline, record: (...event) => events.push(event),
    getTunnel: () => tunnel,
    assertTunnel: async (handle) => {
      calls.push(['listener', handle?.pid]);
      assert.equal(handle, tunnel);
      assert.ok(handle);
      return onAssert?.(++assertionCount, handle) ?? handle.pid;
    },
    proveTunnel: async (handle) => {
      calls.push(['probes', handle?.pid]);
      assert.equal(handle, original);
      if (proveFailure) throw proveFailure;
      return 1;
    },
    remote: async (phase, identity, started) => {
      calls.push([phase, started]);
      assert.equal(identity, id);
      const expected = sequence.shift();
      assert.deepEqual([phase, started], expected?.slice(0, 2), 'unexpected remote call');
      onRemote?.(phase, controller.snapshot());
      if (expected[2] instanceof Error) throw expected[2];
      return expected[2];
    } });
  return { controller, calls, events, swapTunnel: () => { tunnel = { pid: original.pid }; },
    done: () => assert.deepEqual(sequence, []) };
}

test('stop retains the original 18870 listener; repeated stop is idempotent; restart proves the same tunnel', async () => {
  const fake = scenario([
    ['start', baseline, ok(first)], ['audit', first, audit], ['stop', first, ok(first)], ['after', first, after(first)],
    ['start', first, ok(second)], ['running', second, ok(second, { assets: 5 })],
    ['audit', second, audit], ['stop', second, ok(second)], ['after', second, after(second)],
  ]);
  const c = fake.controller;
  await c.startInitial();
  await assert.rejects(c.restartContainer(), /AZURE_CONTAINER_NOT_EXITED/u);
  const stopped = await c.stopContainer();
  assert.deepEqual(stopped, { state: 'exited', started: first, tunnelPid: 4128, localPort: 18870, port8870Free: true });
  assert.deepEqual(await c.stopContainer(), stopped);
  const restarted = await c.restartContainer();
  assert.deepEqual(restarted, { state: 'running', started: second, tunnelPid: 4128, localPort: 18870,
    probes: [401, 404, 200, 200], readOnlyProbeTransportRetries: 1 });
  assert.deepEqual(fake.calls.map(([phase]) => phase), ['start', 'listener', 'audit', 'stop', 'after', 'listener',
    'listener', 'listener', 'listener', 'start', 'running', 'probes', 'listener']);
  await c.cleanup();
  assert.deepEqual(c.snapshot(), { state: 'exited', started: second });
  assert.deepEqual(fake.events.at(-1), ['azure-restored', { state: 'exited', sameContainer: true, assetCount: 5, port8870Free: true }]);
  fake.done();
});

test('restart rejects replacement of the original tunnel even if the PID is reused', async () => {
  const fake = scenario([['start', baseline, ok(first)], ['audit', first, audit], ['stop', first, ok(first)],
    ['after', first, after(first)], ['after', first, after(first)]]);
  await fake.controller.startInitial();
  await fake.controller.stopContainer();
  fake.swapTunnel();
  await assert.rejects(fake.controller.restartContainer(), /AZURE_TUNNEL_CHANGED/u);
  await fake.controller.cleanup();
  fake.done();
});

test('stop rejects changed listener ownership and cleanup still proves the exited container', async () => {
  const fake = scenario([['start', baseline, ok(first)], ['audit', first, audit], ['stop', first, ok(first)],
    ['after', first, after(first)], ['after', first, after(first)]], { onAssert: (count, owner) => count === 2 ? 7777 : owner.pid });
  await fake.controller.startInitial();
  await assert.rejects(fake.controller.stopContainer(), /AZURE_TUNNEL_CHANGED/u);
  await fake.controller.cleanup();
  fake.done();
});

test('probe failure preserves the latest accepted StartedAt for running cleanup', async () => {
  const failure = new Error('fixture readiness failed');
  const fake = scenario([
    ['start', baseline, ok(first)], ['audit', first, audit], ['stop', first, ok(first)], ['after', first, after(first)],
    ['start', first, ok(second)], ['running', second, ok(second, { assets: 5 })],
    ['audit', second, audit], ['stop', second, ok(second)], ['after', second, after(second)],
  ], { proveFailure: failure, onRemote: (phase, state) => {
    if (phase === 'running') assert.deepEqual(state, { state: 'running', started: second });
  } });
  await fake.controller.startInitial();
  await fake.controller.stopContainer();
  await assert.rejects(fake.controller.restartContainer(), (error) => error === failure);
  assert.deepEqual(fake.controller.snapshot(), { state: 'running', started: second });
  await fake.controller.cleanup();
  fake.done();
});

test('lost start is uncertain; cleanup reconciles an owned running container and uses the latest start', async () => {
  const failure = new Error('fixture lost start receipt');
  const fake = scenario([['start', baseline, failure], ['reconcile', baseline, actual('running', first)],
    ['audit', first, audit], ['stop', first, ok(first)], ['after', first, after(first)]]);
  await assert.rejects(fake.controller.startInitial(), (error) => error === failure);
  assert.deepEqual(fake.controller.snapshot(), { state: 'uncertain', started: baseline });
  await assert.rejects(fake.controller.stopContainer(), /AZURE_CONTAINER_UNCERTAIN/u);
  await assert.rejects(fake.controller.restartContainer(), /AZURE_CONTAINER_UNCERTAIN/u);
  await fake.controller.cleanup();
  assert.deepEqual(fake.controller.snapshot(), { state: 'exited', started: first });
  fake.done();
});

test('malformed restart receipt is uncertain; cleanup accepts a proven exited container without stopping', async () => {
  const fake = scenario([
    ['start', baseline, ok(first)], ['audit', first, audit], ['stop', first, ok(first)], ['after', first, after(first)],
    ['start', first, ok('2026-02-31T10:12:12Z')], ['reconcile', first, actual('exited', second)], ['after', second, after(second)],
  ]);
  await fake.controller.startInitial();
  await fake.controller.stopContainer();
  await assert.rejects(fake.controller.restartContainer(), /AZURE_START_RECEIPT/u);
  assert.deepEqual(fake.controller.snapshot(), { state: 'uncertain', started: first });
  await fake.controller.cleanup();
  assert.deepEqual(fake.controller.snapshot(), { state: 'exited', started: second });
  fake.done();
});

for (const [name, phase, receipt, expected] of [
  ['lost stop', 'stop', new Error('fixture lost stop receipt'), /fixture lost stop receipt/u],
  ['malformed stop', 'stop', ok(baseline), /AZURE_STOP_RECEIPT/u],
  ['malformed after', 'after', ok(first, { assets: 5 }), /AZURE_AFTER_RECEIPT/u],
]) {
  test(`${name} stays uncertain until cleanup reconciles actual ownership`, async () => {
    const fake = scenario([
      ['start', baseline, ok(first)], ['audit', first, audit], ['stop', first, phase === 'stop' ? receipt : ok(first)],
      ['after', first, phase === 'after' ? receipt : after(first)],
      ['reconcile', first, actual('exited', first)], ['after', first, after(first)],
    ]);
    await fake.controller.startInitial();
    await assert.rejects(fake.controller.stopContainer(), expected);
    assert.equal(fake.controller.snapshot().state, 'uncertain');
    await assert.rejects(fake.controller.restartContainer(), /AZURE_CONTAINER_UNCERTAIN/u);
    await fake.controller.cleanup();
    assert.equal(fake.controller.snapshot().state, 'exited');
    fake.done();
  });
}

for (const changed of [{ id: 'b'.repeat(64) }, { image: 'sha256:' + 'c'.repeat(64) }, { restartCount: 1 },
  { pid: 0 }, { started: 'bad' }, { state: 'dead' }]) {
  test(`cleanup refuses ownership drift (${Object.keys(changed)[0]}) and still performs after check`, async () => {
    const fake = scenario([['start', baseline, new Error('fixture lost start receipt')],
      ['reconcile', baseline, actual('running', first, changed)], ['after', baseline, new Error('fixture after failed')]]);
    await assert.rejects(fake.controller.startInitial(), /fixture lost start receipt/u);
    await assert.rejects(fake.controller.cleanup(), /AZURE_RECONCILE_RECEIPT/u);
    assert.equal(fake.controller.snapshot().state, 'uncertain');
    fake.done();
  });
}

test('cleanup attempts stop and after even when audit fails, retaining the first failure', async () => {
  const failure = new Error('fixture audit failed');
  const fake = scenario([['start', baseline, ok(first)], ['audit', first, failure],
    ['stop', first, new Error('fixture stop failed')], ['after', first, new Error('fixture after failed')]]);
  await fake.controller.startInitial();
  await assert.rejects(fake.controller.cleanup(), (error) => error === failure);
  assert.equal(fake.controller.snapshot().state, 'uncertain');
  fake.done();
});

test('dump limits are available only while running and return selected typed summaries only', async () => {
  const valid = { pid: 888, coreSoft: '0', coreHard: 'unlimited', dumpable: 'UNAVAILABLE',
    corePattern: 'PIPE_SYSTEMD_COREDUMP', suidDumpable: 2 };
  const fake = scenario([['start', baseline, ok(first)], ['dump-limits', first, ok(first, { ...valid, raw: 'ignored' })],
    ['dump-limits', first, ok(baseline, valid)], ['dump-limits', first, ok(first, { ...valid, coreSoft: 0 })],
    ['dump-limits', first, ok(first, { ...valid, corePattern: '|/unreviewed/host/command' })]]);
  await assert.rejects(fake.controller.readDumpLimits(), /AZURE_DUMP_NOT_RUNNING/u);
  await fake.controller.startInitial();
  assert.deepEqual(await fake.controller.readDumpLimits(), valid);
  for (let i = 0; i < 3; i++) await assert.rejects(fake.controller.readDumpLimits(), /AZURE_DUMP_RECEIPT/u);
  fake.done();
});

const replies = [{ status: 401, body: '' }, { status: 404 }, { status: 200, json: { status: 'UP' } },
  { status: 200, json: { status: 'READY' } }];

function probeFixture(responses) {
  const calls = [];
  const run = () => proveAzureTunnel({ inferenceToken: 'fixture-only',
    assertTunnel: async () => calls.push('listener'),
    request: async (path, headers) => {
      calls.push([path, headers]);
      assert.ok(responses.length);
      const reply = responses.shift();
      if (reply instanceof Error) throw reply;
      return reply;
    },
    waitFor: async (trial, timeout, code) => {
      assert.ok(timeout > 0 && timeout <= 40_000);
      for (let attempt = 0; attempt < 3; attempt++) if (await trial()) return;
      assert.fail(code);
    } });
  return { run, calls };
}

test('the exact four probes retry a transport failure only and prove listener ownership each time', async () => {
  const retry = Object.assign(new Error('fixture reset'), { code: 'ECONNRESET' });
  const fake = probeFixture([retry, ...replies]);
  assert.equal(await fake.run(), 1);
  const auth = { 'X-Face-Internal-Token': 'fixture-only' };
  assert.deepEqual(fake.calls, ['listener', ['/internal/v1/health', {}], 'listener', ['/internal/v1/health', {}],
    'listener', ['/diag/v1/health', {}], 'listener', ['/internal/v1/health', auth],
    'listener', ['/internal/v1/ready', auth], 'listener']);
});

for (const [i, reply, reason] of [
  [0, { status: 401, body: 'unexpected body' }, 'ANONYMOUS_HEALTH'], [1, { status: 403 }, 'DIAGNOSTIC_ABSENT'],
  [2, { status: 200, json: { status: 'UP', extra: true } }, 'AUTHENTICATED_UP'],
  [3, { status: 200, json: { status: 'UP' } }, 'AUTHENTICATED_READY'],
]) {
  test(`probe contract failure ${reason} is never retried`, async () => {
    const fake = probeFixture([...replies.slice(0, i), reply]);
    await assert.rejects(fake.run(), { message: `AZURE_PROBE_CONTRACT_${reason}` });
    assert.equal(fake.calls.length, 2 * (i + 1));
  });
}
