import {
  createCaptureState, reduceCapture, createSyntheticFrameSource, createSyntheticPoseAdapter,
  createCameraFrameSource, createMediaPipeWorkerAdapter, createFrameScheduler, createPoseSmoother,
  encodeFrozenFrameJpeg,
} from '../../modules/face-capture/index.js'
import { SESSION_CAPTURE_CONFIG as GUIDE } from '../../modules/face-capture/candidate-config.js'
import { toImageAxisObservation } from './captureDirection.js'
import { faceSyntheticEnabled } from '../../api/face.js'

const COPY = {
  LOAD_CAMERA: '正在准备采集', FACE_FORWARD: '请正视画面，保持自然', HOLD: '姿态到位，请保持',
  TURN_LEFT: '请向自己的左侧轻轻转头', TURN_RIGHT: '请向自己的右侧轻轻转头', RETURN_FORWARD: '请慢慢转回正面',
  NO_FACE: '请将面部移入取景框', MULTIPLE_FACES: '多人入镜，本组重新采集', TOO_CLOSE: '请稍微远离镜头', TOO_FAR: '请稍微靠近镜头',
  OUT_OF_BOUNDS: '请回到取景框内', OFF_CENTER: '请移到画面中央', LOW_LIGHT: '请增加光线', TOO_BRIGHT: '请避开直射光',
  BLURRY: '请保持平稳，等待画面清晰', LOW_QUALITY: '请调整光线和位置', TURN_TOO_FAR: '转头幅度过大，请回一点',
  WRONG_LEFT: '方向反了，请向自己的左侧转头', WRONG_RIGHT: '方向反了，请向自己的右侧转头',
  ANALYSIS_GAP: '采集出现中断，本组重新开始', FACE_LOST: '面部离开画面，本组重新开始', SOURCE_CHANGED: '画面发生变化，本组重新开始',
  ENCODE_RETRY: '正在调整图片，请保持姿态', TRACK_BROKEN: '面部位置变化过大，请重新对齐',
  CHALLENGE_OR_CAPTURE_BUDGET: '采集已超时，请重新开始', CHALLENGE_EXPIRED: '本次验证已过期，请重新开始',
  INVALID_CHALLENGE_OR_POLICY: '后端采集策略无效，请联系同学核对', CAMERA_PERMISSION_DENIED: '摄像头权限被拒绝，请允许后重试',
  MODEL_UNAVAILABLE: '采集引导尚未就绪，可使用密码登录', CAPTURE_UNAVAILABLE: '采集无法启动，请使用密码登录',
}

// Vue resource adapter around the delivered pure reducer. No identity decision is made here.
export class CaptureSession {
  constructor() { this.state = createCaptureState(GUIDE); this.resources = null; this.sequence = 0 }
  stopResources() {
    const job = this.resources; this.resources = null
    if (!job) return
    clearTimeout(job.timer); job.scheduler?.stop(); job.source?.stop(); void job.adapter?.dispose(); job.smoother.reset()
  }
  stop() {
    this.sequence++; clearInterval(this.ticker)
    this.state = reduceCapture(this.state, { type: 'CANCEL', nowMs: performance.now() }).state
    this.stopResources()
  }
  progress() {
    const s = this.state
    this.callbacks?.onProgress({ text: COPY[s.hint] || '请根据提示完成动作', hintCode: s.hint || '',
      phase: ['FRONT','TURN','RETURN'].indexOf(s.stage),
      counts: ['FRONT','TURN','RETURN'].map(stage => s.frames.filter(f => f.stage === stage).length),
      captured: s.frames.length, stable: s.stable?.count || 0, stableTarget: GUIDE.stableFrames })
  }
  async dispatch(type, data = {}, frozen = null) {
    const transition = reduceCapture(this.state, { type, nowMs: performance.now(), ...data })
    this.state = transition.state
    this.progress()
    for (const effect of transition.effects) {
      switch (effect.type) {
        case 'START_CAPTURE_RESOURCES': void this.startResources(); break
        case 'STOP_CAPTURE_RESOURCES': this.stopResources(); break
        case 'RESET_SMOOTHER': this.resources?.smoother.reset({ preserveTrack: effect.preserveTrack }); break
        case 'CAPTURE_FRAME': {
          const { frameId, epoch, stage } = effect
          try {
            if (frozen?.frameId !== frameId || frozen.epoch !== epoch) throw new Error('FROZEN_FRAME_MISMATCH')
            const blob = await encodeFrozenFrameJpeg(frozen, this.state.policy)
            await this.dispatch('FRAME_ENCODED', { frameId, epoch, stage, blob })
          } catch { await this.dispatch('FRAME_ENCODE_FAILED', { frameId, epoch, stage }) }
          break
        }
        case 'ADVANCE_READY': await this.dispatch('ADVANCE_READY', { epoch: effect.epoch }); break
        case 'SHOW_PREVIEW': this.callbacks.onComplete(this.state.frames.map(f => f.blob)); break
        case 'SUBMIT': if (effect.purpose === 'LOGIN') this.callbacks.onComplete(effect.frames.map(f => f.blob)); break
      }
    }
    if (['ERROR','TIMEOUT','CANCELLED'].includes(this.state.status)) {
      clearInterval(this.ticker)
      this.callbacks?.onError(new Error(COPY[this.state.hint] || '采集已中断，请重新开始'))
    }
  }
  async start(video, challenge, callbacks, preview, reuse = false) {
    this.callbacks = callbacks; this.video = video; this.preview = preview
    if (reuse && this.state.status === 'CONFIRM' && this.state.challenge?.challengeId === challenge.challengeId) {
      await this.dispatch('RECAPTURE'); return
    }
    this.stop()
    const previousEpoch = this.state.epoch
    this.state = { ...createCaptureState(GUIDE), epoch: previousEpoch }
    const clock = challenge.__faceClock
    if (!clock) { callbacks.onError(new Error('挑战时间信息缺失，请重新获取')); return }
    callbacks.onPreparing(faceSyntheticEnabled ? '正在准备合成帧联调' : '正在准备采集引导')
    // The same monotonic receipt timestamp anchors both the reducer and the countdown.
    const transition = reduceCapture(this.state, { type: 'START', nowMs: clock.receivedAt, challenge,
      serverTimestamp: clock.serverNow, challengeRttMs: clock.rtt, username: challenge.purpose === 'LOGIN' ? callbacks.username : undefined })
    this.state = transition.state
    if (this.state.status !== 'LOAD_CAMERA') { callbacks.onError(new Error('挑战或采集策略无效，请重新开始')); return }
    this.ticker = setInterval(() => { void this.dispatch('TICK') }, 100)
    void this.startResources()
  }
  confirmSubmission() { if (this.state.status === 'CONFIRM') void this.dispatch('CONFIRM_SUBMIT'); clearInterval(this.ticker) }
  async startResources() {
    this.stopResources()
    const job = { smoother: createPoseSmoother(), timer: null }
    this.resources = job
    try {
      if (faceSyntheticEnabled) {
        job.source = createSyntheticFrameSource()
        job.adapter = createSyntheticPoseAdapter({ observe: () => ({
          rawPose: { yaw: this.state.stage === 'TURN' ? (this.state.challenge.action === 'TURN_LEFT' ? 28 : -28) : 0, pitch: 0, roll: 0 },
          bbox: { x: 0.32, y: 0.26, width: 0.36, height: 0.48 },
        }) })
      } else {
        // Real asset admission/hosting is completed by the backend owner in the next phase.
        if (import.meta.env.VITE_FACE_MEDIAPIPE_ENABLED !== 'true') throw new Error('MODEL_UNAVAILABLE')
        job.adapter = createMediaPipeWorkerAdapter({ quality: GUIDE.quality })
        job.source = createCameraFrameSource({ facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } }, { video: this.video })
      }
      await job.adapter.ready()
      if (this.resources !== job) return
      job.scheduler = createFrameScheduler({ frameSource: job.source, getEpoch: () => this.state.epoch,
        allocateFrameId: () => ++this.sequence, minIntervalMs: 1000 / GUIDE.analysisHz,
        analyze: frame => job.adapter.analyze(frame),
        onResult: (observation, frozen) => {
          if (this.resources !== job || frozen.epoch !== this.state.epoch) return
          return this.dispatch('OBSERVATION', { epoch: frozen.epoch, observation: job.smoother.update(toImageAxisObservation(observation), performance.now()) }, frozen)
        },
        onError: () => { if (this.resources === job) void this.dispatch('RESOURCE_ERROR', { reason: 'MODEL_UNAVAILABLE' }) },
        onDiscontinuity: reason => { if (this.resources === job) void this.dispatch('DISCONTINUITY', { reason }) },
      })
      await job.scheduler.start()
      if (this.resources !== job) return
      await this.dispatch('SOURCE_READY', { epoch: this.state.epoch }); this.callbacks.onReady()
      if (faceSyntheticEnabled) {
        const generate = () => {
          if (this.resources !== job) return
          const canvas = document.createElement('canvas'); canvas.width = 640; canvas.height = 480
          const ctx = canvas.getContext('2d'); ctx.fillStyle = '#263e50'; ctx.fillRect(0,0,640,480)
          const yaw = this.state.stage === 'TURN' ? (this.state.challenge.action === 'TURN_LEFT' ? 28 : -28) : 0
          ctx.fillStyle = '#edb38e'; ctx.beginPath(); ctx.ellipse(320,230,100-Math.abs(yaw)/2,128,0,0,Math.PI*2); ctx.fill()
          ctx.fillStyle = '#253240'; ctx.fillRect(280+yaw,205,14,9); ctx.fillRect(345+yaw,205,14,9); ctx.fillRect(302+yaw,272,38,7)
          ctx.fillStyle = '#f00'; ctx.fillRect(8,8,24,24); ctx.fillStyle='#00f'; ctx.fillRect(608,8,24,24)
          this.preview?.getContext('2d').drawImage(canvas,0,0,640,480)
          const now = performance.now(); job.source.push({ source: canvas, timestampMs: now, mediaTimeMs: now, mirrored: false })
          job.timer = setTimeout(generate, 1000 / GUIDE.analysisHz)
        }
        generate()
      }
    } catch (error) {
      if (this.resources !== job) return
      void this.dispatch('RESOURCE_ERROR', { reason: error.name === 'NotAllowedError' ? 'CAMERA_PERMISSION_DENIED' : 'MODEL_UNAVAILABLE' })
    }
  }
}
