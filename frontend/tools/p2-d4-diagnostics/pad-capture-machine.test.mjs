import assert from 'node:assert/strict';
import test from 'node:test';
import * as core from '../../src/modules/face-capture/index.js';
import { createPadCaptureReducer } from './pad-capture-machine.mjs';

const reduce = createPadCaptureReducer(core);
const policy = Object.freeze({
  targetFrames: 3, captureIntervalMs: 500, maxFrames: 3,
  maxWidth: 640, maxHeight: 480, maxFrameBytes: 204800, maxRequestBytes: 3145728,
});
const jpeg = new Blob([new Uint8Array([255, 216, 255, 217])], { type: 'image/jpeg' });

function capture() {
  let state = core.createCaptureState();
  let frameId = 0;
  const send = (type, nowMs, data = {}) => {
    const step = reduce(state, { type, ...data, nowMs });
    state = step.state;
    return step.effects;
  };
  const start = (overrides = {}) => send('START', 0, {
    serverTimestamp: 10000,
    challenge: { challengeId: 'test', purpose: 'ENROLL', action: 'NONE', expiresAt: 130000, capturePolicy: policy, ...overrides },
  });
  const observe = (time, overrides = {}) => {
    const epoch = state.epoch;
    const pose = { yaw: 0, pitch: 0, roll: 0 };
    const effects = send('OBSERVATION', time, { epoch, observation: {
      epoch, frameId: ++frameId, mediaTimeMs: time, timestampMs: time, faceCount: 1,
      rawPose: pose, smoothedPose: pose, quality: { ok: true },
      bbox: { x: 0.35, y: 0.23, width: 0.30, height: 0.38 }, ...overrides,
    } });
    const attempt = effects.find((item) => item.type === 'CAPTURE_FRAME');
    if (!attempt) return effects;
    const { stage, frameId: sampled } = attempt;
    return send('FRAME_ENCODED', time, { epoch, frameId: sampled, stage, blob: jpeg });
  };
  return { get state() { return state; }, start, observe, send };
}

test('B2 retains only three stable FRONT frames spaced by at least 500 ms, then confirms once', () => {
  const flow = capture();
  assert.deepEqual(flow.start(), [{ type: 'START_CAPTURE_RESOURCES' }]);
  assert.equal(flow.state.challenge.action, 'NONE');
  flow.send('SOURCE_READY', 0, { epoch: flow.state.epoch });
  let effects;
  for (let time = 100; time <= 1400; time += 100) effects = flow.observe(time);
  assert.equal(flow.state.status, 'READY');
  const { epoch, frames } = flow.state;
  assert.deepEqual(effects.map((x) => x.type), ['STOP_CAPTURE_RESOURCES', 'ADVANCE_READY']);
  assert.deepEqual(frames.map(({ stage, timestampMs }) => [stage, timestampMs]), [['FRONT', 400], ['FRONT', 900], ['FRONT', 1400]]);
  assert.equal(flow.send('ADVANCE_READY', 1400, { epoch })[0].type, 'SHOW_PREVIEW');
  assert.equal(flow.state.status, 'CONFIRM');
  assert.deepEqual(flow.send('CONFIRM_SUBMIT', 1401).find((x) => x.type === 'SUBMIT').frames, frames);
  assert.deepEqual(flow.state.frames, []);
  assert.deepEqual(flow.send('CONFIRM_SUBMIT', 1402), []);
});

test('B2 reuses capture gates for poor quality, broken geometry, and multiple faces', () => {
  const flow = capture();
  flow.start();
  flow.send('SOURCE_READY', 0, { epoch: flow.state.epoch });
  for (let time = 100; time <= 400; time += 100) flow.observe(time, { quality: { ok: false, offCenter: true } });
  assert.equal(flow.state.hint, 'OFF_CENTER');
  assert.equal(flow.state.frames.length, 0);
  for (let time = 500; time <= 800; time += 100) flow.observe(time);
  assert.equal(flow.state.frames.length, 1);
  const initialEpoch = flow.state.epoch;
  const jump = flow.observe(900, { bbox: { x: 0.50, y: 0.23, width: 0.3, height: 0.38 } });
  assert.equal(flow.state.hint, 'TRACK_BROKEN');
  assert.equal(flow.state.epoch, initialEpoch + 1);
  assert.equal(flow.state.frames.length, 0);
  assert.deepEqual(jump.map((x) => x.type), ['CLEAR_PREVIEW', 'RESET_SMOOTHER']);
  for (let time = 1000; time <= 1300; time += 100) flow.observe(time);
  assert.equal(flow.state.frames.length, 1);
  flow.observe(1400, { faceCount: 2 });
  assert.equal(flow.state.hint, 'MULTIPLE_FACES');
  assert.equal(flow.state.epoch, initialEpoch + 2);
  assert.equal(flow.state.frames.length, 0);
  assert.equal(flow.state.pending, null);
});

test('B2 rejects turn challenges or weakened capture intervals', () => {
  const wrongAction = capture();
  wrongAction.start({ action: 'TURN_LEFT' });
  assert.equal(wrongAction.state.hint, 'INVALID_CHALLENGE_OR_POLICY');
  const wrongSpacing = capture();
  wrongSpacing.start({ capturePolicy: { ...policy, captureIntervalMs: 100 } });
  assert.equal(wrongSpacing.state.hint, 'INVALID_CHALLENGE_OR_POLICY');
});
