import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CANDIDATE_CAPTURE_CONFIG as GUIDE, captureStageQuotas, createCaptureState, deriveChallengeDeadline,
  reduceCapture, validateCapturePolicy, createPoseSmoother, createSyntheticPoseAdapter, createFrameScheduler,
  createSyntheticFrameSource, createVideoFrameSource, createCameraFrameSource, encodeFrozenFrameJpeg,
  getJpegDimensions, validateJpegBudget, buildFaceSubmitFormData,
} from '../src/modules/face-capture/index.js';

const policy = (target = 6, interval = 500, max = 8) => ({
  targetFrames: target, captureIntervalMs: interval, maxFrames: max, maxWidth: 640, maxHeight: 480,
  maxFrameBytes: 204800, maxRequestBytes: 3145728,
});
const jpeg = (size = 32, marker = 0) => {
  const bytes = new Uint8Array(size);
  bytes.set([0xff, 0xd8, 0xff, marker]);
  return new Blob([bytes], { type: 'image/jpeg' });
};
const pose = (yaw = 0) => ({ yaw, pitch: 0, roll: 0 });
const CENTER_BOX = Object.freeze({ x: 0.34, y: 0.28, width: 0.32, height: 0.44 });

function rig({ purpose = 'ENROLL', action = 'TURN_LEFT', p = policy(), ttlMs = 120000 } = {}) {
  let s = createCaptureState();
  let at = 1000;
  let id = 0;
  const serverTimestamp = 1_800_000_000_000;
  const send = (type, data = {}, elapsed = 0) => {
    at += elapsed;
    const t = reduceCapture(s, { type, nowMs: at, ...data });
    s = t.state;
    return t.effects;
  };
  const challenge = { challengeId: 'opaque-fixture', purpose, action, expiresAt: serverTimestamp + ttlMs, capturePolicy: p };
  const start = send('START', { challenge, serverTimestamp, username: 'synthetic-fixture' });
  if (s.status === 'LOAD_CAMERA') send('SOURCE_READY', { epoch: s.epoch });

  function see({ elapsed = 100, yaw = s.stage === 'TURN' ? (action === 'TURN_LEFT' ? 28 : -28) : 0,
    smooth = yaw, faceCount = 1, quality = { ok: true }, age = 0, bbox = faceCount === 1 ? CENTER_BOX : null, ...overrides } = {}) {
    const ts = at + elapsed - age;
    const observation = { frameId: ++id, epoch: s.epoch, timestampMs: ts, mediaTimeMs: ts,
      rawPose: pose(yaw), smoothedPose: pose(smooth), quality, faceCount, bbox, ...overrides };
    return send('OBSERVATION', { observation }, elapsed).find(x => x.type === 'CAPTURE_FRAME');
  }
  function ack(job, blob = jpeg()) {
    const { frameId, epoch, stage } = job;
    return send('FRAME_ENCODED', { frameId, epoch, stage, blob }, 1);
  }
  function next() {
    for (let i = 0; i < 15; i++) {
      const job = see();
      if (job) return job;
    }
    assert.fail(`No capture command in ${s.status}`);
  }
  const finish = () => {
    while (s.status !== 'READY') ack(next());
    return send('ADVANCE_READY', { epoch: s.epoch });
  };
  return { send, see, next, ack, finish, start, get s() { return s; } };
}

for (const [target, gap, max, quotas] of [[3, 500, 3, [1, 1, 1]], [6, 500, 8, [2, 2, 2]], [8, 750, 8, [2, 2, 4]]]) {
  test(`${target} target frames observe ${gap}ms between every retained frame, including stage boundaries`, () => {
    assert.deepEqual(Object.values(captureStageQuotas(target)), quotas);
    const r = rig({ p: policy(target, gap, max) });
    r.finish();
    const kept = r.s.frames;
    assert.equal(r.s.status, 'CONFIRM');
    assert.deepEqual(kept.map(f => f.stage), ['FRONT', 'TURN', 'RETURN'].flatMap((stage, i) => Array(quotas[i]).fill(stage)));
    assert.ok(kept.slice(1).every((f, i) => f.timestampMs - kept[i].timestampMs >= gap));
    assert.equal(new Set(kept.map(f => f.frameId)).size, target);
  });
}

for (const change of [{ targetFrames: 2 }, { maxFrames: 9 }, { targetFrames: 7, maxFrames: 6 },
  { captureIntervalMs: 0 }, { maxWidth: 641 }, { maxHeight: 481 }, { maxFrameBytes: 204801 },
  { maxRequestBytes: 3145729 }, { maxHeight: undefined }, { maxWidth: '640' }]) {
  test(`rejects invalid capture policy ${JSON.stringify(change)}`, () => {
    const p = { ...policy(), ...change };
    assert.throws(() => validateCapturePolicy(p), /INVALID_CAPTURE_POLICY/);
    const r = rig({ p });
    assert.equal(r.s.status, 'ERROR');
    assert.ok(!r.start.some(e => e.type === 'START_CAPTURE_RESOURCES'));
  });
}

test('server-relative monotonic deadline accounts for RTT and reserves submission time', () => {
  assert.equal(deriveChallengeDeadline(1_800_000_020_000, 1_800_000_000_000, 2500, 100), 22400);
  assert.equal(rig({ ttlMs: GUIDE.submitReserveMs }).s.status, 'TIMEOUT');
  const r = rig();
  r.finish();
  assert.equal(r.send('TICK', {}, 120000).at(0).type, 'STOP_CAPTURE_RESOURCES');
  assert.equal(r.s.status, 'TIMEOUT');
  assert.deepEqual(r.s.frames, []);
});

test('EMA resets on missing face, multiple faces, hard quality, gaps, stale frames and epoch changes', () => {
  const f = createPoseSmoother();
  let id = 0;
  const smooth = (x, t, more = {}, age = 0) => f.update({ frameId: ++id, mediaTimeMs: t, timestampMs: t,
    epoch: 1, faceCount: 1, bbox: CENTER_BOX, rawPose: pose(x), quality: { ok: true }, ...more }, t + age).smoothedPose?.yaw ?? null;
  assert.equal(smooth(0, 0), 0);
  assert.equal(smooth(20, 100), 7);
  for (const [i, invalid] of [{ faceCount: 0 }, { faceCount: 2 }, { quality: { ok: false } }].entries()) {
    assert.equal(smooth(0, 200 + i * 200, invalid), null);
    assert.equal(smooth(25, 300 + i * 200), 25);
  }
  assert.equal(smooth(1, 1100), 1);
  assert.equal(smooth(25, 1200, {}, 251), null);
  assert.equal(smooth(14, 1300), 14);
  assert.equal(smooth(9, 1400, { epoch: 2 }), 9);
  assert.equal(smooth(0, 1400, { epoch: 2 }), null);
  f.reset();
  assert.equal(smooth(20, 0, { epoch: 3 }), 20);
});

const JUMPED_BOX = { ...CENTER_BOX, x: 0.54 };
const SCALED_BOX = { x: 0.24, y: 0.28, width: 0.52, height: 0.44 }; // Same center; ratio 1.625.

for (const [name, nextBox] of [['center jump', JUMPED_BOX], ['symmetric scale jump', SCALED_BOX]]) {
  test(`${name} resets all kept frames and invalidates in-flight encoding`, () => {
    const r = rig();
    r.ack(r.next());
    const pending = r.next();
    const epoch = r.s.epoch;
    assert.equal(r.see({ bbox: nextBox }), undefined);
    assert.equal(r.s.hint, 'TRACK_BROKEN');
    assert.equal(r.s.status, 'WAIT_SINGLE');
    assert.equal(r.s.epoch, epoch + 1);
    assert.equal(r.s.lastTrackBox, null);
    assert.equal(r.s.pending, null);
    assert.deepEqual(r.s.frames, []);
    r.ack(pending);
    assert.deepEqual(r.s.frames, []);
  });
}

test('short face loss retains an anchor; same position resumes while displaced reacquisition resets group', () => {
  const r = rig();
  r.ack(r.next());
  const [first] = r.s.frames;
  r.see({ faceCount: 0 });
  r.see({ faceCount: 0 });
  r.see({ bbox: { ...CENTER_BOX, x: 0.35 } });
  assert.equal(r.s.epoch, first.epoch);
  assert.deepEqual(r.s.frames, [first]);
  r.see({ faceCount: 0 });
  r.see({ bbox: JUMPED_BOX });
  assert.equal(r.s.hint, 'TRACK_BROKEN');
  assert.equal(r.s.epoch, first.epoch + 1);
  assert.deepEqual(r.s.frames, []);
});

test('a displaced but valid box clears the group even when its separate quality gate fails', () => {
  const r = rig();
  r.ack(r.next());
  r.see({ bbox: JUMPED_BOX, quality: { ok: false, offCenter: true } });
  assert.equal(r.s.hint, 'TRACK_BROKEN');
  assert.deepEqual(r.s.frames, []);
});

for (const action of ['TURN_LEFT', 'TURN_RIGHT']) {
  test(`normal ${action} turn and return preserve continuity across all three stages`, () => {
    const r = rig({ action, p: policy(3, 500, 3) });
    let index = 0;
    const epoch = r.s.epoch;
    for (; r.s.status !== 'READY' && index < 40; index++) {
      const sign = action === 'TURN_LEFT' ? 1 : -1;
      const turned = r.s.stage === 'TURN';
      const dx = turned ? sign * 0.03 : 0;
      const bbox = { ...CENTER_BOX, x: CENTER_BOX.x + dx + 0.005 * Math.sin(index), width: turned ? 0.29 : 0.32 };
      const job = r.see({ bbox });
      if (job) r.ack(job);
      assert.equal(r.s.epoch, epoch);
    }
    assert.equal(r.s.status, 'READY');
    assert.deepEqual(r.s.frames.map(frame => frame.stage), ['FRONT', 'TURN', 'RETURN']);
  });
}

test('stage switch resets EMA samples but preserves its bbox, and a track break produces no smoothed estimate', () => {
  const f = createPoseSmoother();
  let id = 0;
  const update = (bbox, yaw, faceCount = 1, epoch = 1) => {
    const frameId = ++id;
    return f.update({ frameId, mediaTimeMs: frameId * 100, timestampMs: frameId * 100,
      epoch, faceCount, bbox, rawPose: pose(yaw), quality: { ok: true } });
  };
  update(CENTER_BOX, 0);
  assert.equal(update(CENTER_BOX, 10).smoothedPose.yaw, 3.5);
  f.reset({ preserveTrack: true });
  assert.equal(update(CENTER_BOX, 20).smoothedPose.yaw, 20);
  assert.equal(update(null, 0, 0).smoothedPose, null);
  const cut = update(JUMPED_BOX, 15);
  assert.equal(cut.trackBroken, true);
  assert.equal(cut.smoothedPose, null);
  assert.equal(update(JUMPED_BOX, 28, 1, 2).smoothedPose.yaw, 28);
  f.reset({ preserveTrack: true });
  assert.equal(update(SCALED_BOX, 15, 1, 2).trackBroken, true);
});

test('missing or invalid single-face box cannot fill the stability window or replace the last valid anchor', () => {
  const r = rig();
  r.ack(r.next());
  for (const bbox of [null, { ...CENTER_BOX, x: Number.NaN }, { ...CENTER_BOX, width: 0 }]) {
    assert.equal(r.see({ bbox }), undefined);
    assert.equal(r.s.hint, 'LOW_QUALITY');
    assert.deepEqual(r.s.lastTrackBox, CENTER_BOX);
    assert.equal(r.s.frames.length, 1);
  }
  r.see({ bbox: JUMPED_BOX });
  assert.equal(r.s.hint, 'TRACK_BROKEN');
  assert.deepEqual(r.s.frames, []);
});

test('after keeping frame one, a short same-stage oscillation only resets the next stability window', () => {
  const r = rig();
  r.ack(r.next());
  const [original] = r.s.frames;
  assert.equal(r.see({ yaw: 17, smooth: 0 }), undefined);
  assert.equal(r.s.stable, null);
  assert.deepEqual(r.s.frames, [original]);
  assert.equal(r.s.epoch, original.epoch);
  assert.equal(r.see({ elapsed: 100 }), undefined);
  assert.equal(r.see({ elapsed: 100 }), undefined);
  const kept = r.next();
  assert.ok(kept.timestampMs - original.timestampMs >= 500);
  r.ack(kept);
  assert.equal(r.s.stage, 'TURN');
});

test('front hysteresis permits small movement but enforces a new stable entry after exit', () => {
  const r = rig();
  r.see({ yaw: 12 });
  assert.equal(r.s.stable, null);
  r.see({ yaw: 9 });
  r.see({ yaw: 12 });
  assert.equal(r.s.stable.count, 2);
  r.see({ yaw: 16, smooth: 10 });
  assert.equal(r.s.stable, null);
  r.see({ yaw: 12 });
  assert.equal(r.s.stable, null);
});

for (const [name, trigger, status] of [
  ['multiple faces', r => r.see({ faceCount: 2 }), 'WAIT_SINGLE'],
  ['current-epoch multiple faces just beyond selectable age', r => r.see({ faceCount: 2, elapsed: 300, age: 251 }), 'WAIT_SINGLE'],
  ['sustained face loss', r => { for (let i = 0; i < 10; i++) r.see({ faceCount: 0 }); }, 'WAIT_SINGLE'],
  ['reverse direction', r => r.see({ yaw: -26, smooth: 28 }), 'WAIT_SINGLE'],
  ['analysis gap', r => r.send('TICK', {}, GUIDE.resultGapMs + 1), 'WAIT_SINGLE'],
  ['stream interruption', r => r.send('DISCONTINUITY', { reason: 'STREAM_INTERRUPTED' }), 'CANCELLED'],
  ['resolution change', r => r.send('DISCONTINUITY', { reason: 'DIMENSIONS_CHANGED' }), 'WAIT_SINGLE'],
  ['device rotation', r => r.send('DISCONTINUITY', { reason: 'DEVICE_ROTATED' }), 'WAIT_SINGLE'],
  ['page hidden', r => r.send('DISCONTINUITY', { reason: 'PAGE_HIDDEN' }), 'CANCELLED'],
]) {
  test(`${name} clears all retained stages and invalidates the epoch`, () => {
    const r = rig();
    r.ack(r.next());
    r.ack(r.next());
    const epoch = r.s.epoch;
    trigger(r);
    assert.ok(r.s.epoch > epoch);
    assert.deepEqual(r.s.frames, []);
    assert.equal(r.s.status, status);
  });
}

test('too close, too far, edge and excessive turn block raw frame despite old smoothed pose, then recover', () => {
  const r = rig({ p: policy(3, 500, 3) });
  for (const [flag, expected] of [['tooClose', 'TOO_CLOSE'], ['tooFar', 'TOO_FAR'], ['outOfBounds', 'OUT_OF_BOUNDS']]) {
    assert.equal(r.see({ quality: { ok: false, [flag]: true } }), undefined);
    assert.equal(r.s.hint, expected);
  }
  r.ack(r.next());
  assert.equal(r.see({ yaw: 61, smooth: 25 }), undefined);
  assert.equal(r.s.hint, 'TURN_TOO_FAR');
  r.ack(r.next());
  assert.equal(r.s.stage, 'RETURN');
});

test('encoding requires matching frozen frame/epoch/stage, an active budget and a JPEG blob; no copied frame', () => {
  const r = rig();
  const job = r.next();
  const { frameId, epoch, stage } = job;
  for (const mismatch of [{ frameId: frameId + 1 }, { epoch: epoch - 1 }, { stage: 'TURN' }]) {
    r.send('FRAME_ENCODED', { frameId, epoch, stage, blob: jpeg(), ...mismatch });
    assert.equal(r.s.frames.length, 0);
  }
  r.ack(job, jpeg(204801));
  assert.equal(r.s.hint, 'ENCODE_RETRY');
  assert.equal(r.s.frames.length, 0);
  const second = r.next();
  r.send('FRAME_ENCODE_FAILED', { frameId: second.frameId, epoch, stage });
  assert.equal(r.s.frames.length, 0);
  const third = r.next();
  r.ack(third);
  r.ack(third);
  assert.equal(r.s.frames.length, 1);
  const pending = r.next();
  r.send('TICK', {}, 40001);
  r.ack(pending);
  assert.equal(r.s.status, 'TIMEOUT');
  assert.equal(r.s.frames.length, 0);
});

test('an encoder returning after a long gap cannot advance before the next watchdog tick', () => {
  const r = rig();
  r.ack(r.next());
  const { frameId, epoch, stage } = r.next();
  r.send('FRAME_ENCODED', { frameId, epoch, stage, blob: jpeg() }, GUIDE.resultGapMs + 1);
  assert.equal(r.s.status, 'WAIT_SINGLE');
  assert.equal(r.s.hint, 'ANALYSIS_GAP');
  assert.equal(r.s.epoch, epoch + 1);
  assert.deepEqual(r.s.frames, []);
});

for (const purpose of ['ENROLL', 'UPDATE']) {
  test(`${purpose} stops capture before confirmation, supports same-challenge retake and only submits once`, () => {
    const r = rig({ purpose, p: policy(3, 500, 3) });
    assert.equal(r.send('CONFIRM_SUBMIT').length, 0);
    r.finish();
    const { challenge, epoch } = r.s;
    const previous = r.s.frames[0];
    const effects = r.send('RECAPTURE');
    assert.ok(effects.some(e => e.type === 'START_CAPTURE_RESOURCES'));
    assert.ok(effects.some(e => e.type === 'CLEAR_PREVIEW'));
    assert.equal(r.s.challenge, challenge);
    assert.equal(r.s.epoch, epoch + 1);
    r.ack(previous);
    assert.equal(r.s.frames.length, 0);
    r.finish();
    const submission = r.send('CONFIRM_SUBMIT').find(e => e.type === 'SUBMIT');
    assert.equal(submission.challengeId, challenge.challengeId);
    assert.equal(submission.frames.length, 3);
    assert.deepEqual(r.send('CONFIRM_SUBMIT'), []);
    assert.deepEqual(r.send('RECAPTURE'), []);
  });
}

test('LOGIN submits automatically once and password fallback invalidates a late result', () => {
  const r = rig({ purpose: 'LOGIN', action: 'TURN_RIGHT' });
  const submission = r.finish().find(e => e.type === 'SUBMIT');
  assert.equal(submission.frames.length, 6);
  assert.equal(r.s.status, 'SUBMIT');
  assert.deepEqual(r.send('ADVANCE_READY', { epoch: r.s.epoch }), []);
  assert.ok(r.send('USE_PASSWORD').some(e => e.type === 'ABORT_SUBMISSION'));
  r.send('SUBMIT_RESULT', { epoch: submission.epoch, result: { status: 200 } });
  assert.equal(r.s.status, 'CANCELLED');
  assert.equal(r.s.result, null);
});

test('permission and Worker failures stop capture; cancel rejects an encoder completing afterward', () => {
  for (const reason of ['CAMERA_PERMISSION_DENIED', 'MODEL_UNAVAILABLE']) {
    const r = rig();
    assert.ok(r.send('RESOURCE_ERROR', { reason }).some(e => e.type === 'STOP_CAPTURE_RESOURCES'));
    assert.equal(r.s.hint, reason);
  }
  const r = rig();
  const j = r.next();
  assert.ok(r.send('CANCEL').some(e => e.type === 'CLEAR_PREVIEW'));
  r.ack(j);
  assert.equal(r.s.status, 'CANCELLED');
  assert.deepEqual(r.s.frames, []);
});

const flushed = () => new Promise(resolve => setImmediate(resolve));

test('scheduler freezes once, drops queued/duplicate frames, awaits same-frame consumer, closes before reuse', async () => {
  const source = createSyntheticFrameSource();
  const adapter = createSyntheticPoseAdapter();
  const objects = [];
  const seen = [];
  const releases = [];
  let unblock;
  let epoch = 1;
  const scheduler = createFrameScheduler({ frameSource: source, getEpoch: () => epoch, analyze: adapter.analyze,
    freezeFrame: original => ({ width: 640, height: 480, original, close() { releases.push(original); } }),
    onResult: async (obs, frozen) => {
      seen.push([obs.frameId, frozen.frameId, frozen.source.original, obs.epoch]);
      if (seen.length === 1) await new Promise(resolve => { unblock = resolve; });
    } });
  const push = t => { const image = {}; objects.push(image); source.push({ mediaTimeMs: t, timestampMs: t, source: image }); };
  scheduler.start();
  push(100); await flushed();
  push(200); push(200); await flushed();
  assert.deepEqual(seen, [[1, 1, objects[0], 1]]);
  assert.deepEqual(releases, []);
  unblock(); await flushed();
  push(200); push(300); await flushed();
  assert.deepEqual(seen[1], [2, 2, objects[4], 1]);
  assert.deepEqual(releases, [objects[0], objects[4]]);
  epoch++;
  scheduler.stop(); adapter.dispose();
  push(400); await flushed();
  assert.equal(seen.length, 2);
});

test('late Worker answer is discarded after epoch invalidation and its frozen buffer is closed', async () => {
  let finish;
  let epoch = 1;
  let closed = 0;
  const seen = [];
  const source = createSyntheticFrameSource();
  const scheduler = createFrameScheduler({ frameSource: source, getEpoch: () => epoch,
    freezeFrame: () => ({ width: 1, height: 1, close: () => closed++ }),
    analyze: frame => new Promise(resolve => { finish = () => resolve(frame); }), onResult: x => seen.push(x) });
  scheduler.start();
  source.push({ source: {}, mediaTimeMs: 1, timestampMs: 1 });
  await flushed();
  epoch++;
  finish(); await flushed();
  scheduler.stop();
  assert.deepEqual(seen, []);
  assert.equal(closed, 1);
});

test('video fallback uses currentTime, deduplicates RAF repaint, and cancels when stopped', () => {
  const video = Object.assign(new EventTarget(), { videoWidth: 640, videoHeight: 480, readyState: 2, currentTime: 0 });
  const seen = [];
  const changes = [];
  let callback;
  let cancelled = false;
  const source = createVideoFrameSource(video, { requestFrame: fn => { callback = fn; return 7; },
    cancelFrame: handle => { assert.equal(handle, 7); cancelled = true; } });
  source.start(frame => seen.push(frame), code => changes.push(code));
  callback(20);
  callback(36);
  video.currentTime = 0.1;
  callback(52);
  assert.deepEqual(seen.map(frame => frame.mediaTimeMs), [0, 100]);
  video.videoWidth = 480;
  video.dispatchEvent(new Event('resize'));
  assert.deepEqual(changes, ['DIMENSIONS_CHANGED']);
  source.stop();
  assert.equal(cancelled, true);
  callback(70);
  assert.equal(seen.length, 2);
});

test('deferred camera integration does not request permission at construction and stops a late grant', async () => {
  let calls = 0;
  let resolve;
  let stopped = 0;
  const source = createCameraFrameSource({ width: 640 }, { getUserMedia: options => {
    assert.deepEqual(options, { video: { width: 640 }, audio: false });
    calls++;
    return new Promise(done => { resolve = done; });
  } });
  assert.equal(calls, 0);
  const start = source.start(() => assert.fail('late camera frame'));
  assert.equal(calls, 1);
  source.stop();
  resolve({ getTracks: () => [{ stop: () => stopped++ }] });
  await start;
  assert.equal(stopped, 1);
});

test('JPEG uses a nonmirrored snapshot, keeps aspect ratio and limits quality attempts', async () => {
  const source = {};
  const sizes = [];
  let pass = 0;
  const candidate = { frameId: 1, source, width: 1280, height: 720, mirrored: false };
  const createCanvas = () => ({ getContext: () => ({ drawImage: (...args) => sizes.push(args) }),
    convertToBlob: async () => jpeg(++pass === 1 ? 4096 : 32) });
  assert.deepEqual(getJpegDimensions(1280, 720, policy()), { width: 640, height: 360 });
  const b = await encodeFrozenFrameJpeg(candidate, { ...policy(), maxFrameBytes: 1024 }, { createCanvas });
  assert.deepEqual(sizes, [[source, 0, 0, 640, 360]]);
  assert.equal(pass, 2);
  assert.equal(b.size, 32);
  await assert.rejects(encodeFrozenFrameJpeg({ ...candidate, mirrored: true }, policy(), { createCanvas }), /INVALID_FROZEN_FRAME/);
  await assert.rejects(encodeFrozenFrameJpeg(candidate, { ...policy(), maxFrameBytes: 20 }, { createCanvas }), /JPEG_FRAME_BUDGET_EXCEEDED/);
});

test('multipart budgets include overhead; fields, names and binary sequence exclude pose data', async () => {
  const frames = [1, 2, 3].map(n => ({ blob: jpeg(32, n), rawPose: pose(2), timestampMs: n }));
  const p = policy(3, 500, 3);
  const fields = { challengeId: 'opaque', username: 'fixture' };
  const body = buildFaceSubmitFormData({ ...fields, frames, policy: p });
  assert.deepEqual([...body.keys()], ['challengeId', 'username', 'frames', 'frames', 'frames']);
  const files = body.getAll('frames');
  assert.deepEqual(files.map(f => f.name), ['frame-000.jpg', 'frame-001.jpg', 'frame-002.jpg']);
  assert.deepEqual(await Promise.all(files.map(async f => new Uint8Array(await f.arrayBuffer())[3])), [1, 2, 3]);
  const length = (await new Request('http://127.0.0.1/', { method: 'POST', body }).arrayBuffer()).byteLength;
  assert.ok(validateJpegBudget(frames, p, fields) >= length);
  assert.throws(() => validateJpegBudget(frames, { ...p, maxRequestBytes: 99 }, fields), /JPEG_REQUEST_BUDGET_EXCEEDED/);
  assert.throws(() => buildFaceSubmitFormData({ ...fields, frames: frames.slice(1), policy: p }), /JPEG_FRAME_COUNT_INVALID/);
});
