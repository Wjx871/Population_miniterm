import test from 'node:test'
import assert from 'node:assert/strict'
import { toImageAxisObservation } from '../src/features/face/captureDirection.js'
import { poseFromMatrix, createPoseSmoother } from '../src/modules/face-capture/pose-adapter.js'
import { SESSION_CAPTURE_CONFIG } from '../src/modules/face-capture/candidate-config.js'
import { createCaptureState, reduceCapture } from '../src/modules/face-capture/capture-machine.js'

function sample(action, stage, rawPose, stable = null) {
  const state = { ...createCaptureState(SESSION_CAPTURE_CONFIG), status: 'WAIT_SINGLE', challenge: { action },
    stage, stable, captureUntilMs: 40000, deadlineMs: 60000 }
  const input = { adapterKind: 'mediapipe-worker', rawPose, frameId: 1, epoch: 0,
    mediaTimeMs: 10, timestampMs: 10, quality: { ok: true }, faceCount: 1,
    bbox: { x: 0.32, y: 0.26, width: 0.36, height: 0.48 } }
  const observation = createPoseSmoother().update(toImageAxisObservation(input), 10)
  return reduceCapture(state, { type: 'OBSERVATION', observation, nowMs: 10 }).state
}

for (const [action, sign] of [['TURN_LEFT', 1], ['TURN_RIGHT', -1]]) {
  test(action + ' maps matrix yaw once before smoothing', () => {
    const angle = sign * 28 * Math.PI / 180
    const c = Math.cos(angle), s = Math.sin(angle)
    const pose = poseFromMatrix({ rows: 4, columns: 4, data: [
      c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, 0, 0, 0, 1,
    ] })
    assert.equal(sample(action, 'TURN', pose).hint, 'HOLD')
    assert.equal(Math.sign(pose.yaw), -sign)
    assert.equal(sample(action, 'TURN', { ...pose, yaw: -pose.yaw }).hint, action.replace('TURN', 'WRONG'))
    const synthetic = { adapterKind: 'synthetic', rawPose: { ...pose, yaw: sign * 28 } }
    assert.equal(toImageAxisObservation(synthetic), synthetic)
  })
}
test('front and return use stricter roll; turn rebound leaves the hold window', () => {
  const check = (stage, yaw, roll) => sample('TURN_LEFT', stage, { yaw, roll, pitch: 0 }, { count: 1, sinceMs: 0 }).hint
  for (const stage of ['FRONT', 'RETURN']) {
    assert.equal(check(stage, 0, 14), 'HOLD')
    assert.notEqual(check(stage, 0, -15), 'HOLD')
  }
  assert.equal(check('TURN', -16, 20), 'HOLD')
  assert.notEqual(check('TURN', -15, 20), 'HOLD')
})
