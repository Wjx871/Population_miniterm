<template>
  <div class="optical-studio" :class="[`is-${tone}`, { 'is-ready': ready }]">
    <!-- Left / Main Visual Hero: Precision Machined Porcelain-Glass Optical Barrel -->
    <div class="optical-lens-stage">
      <div class="optical-instrument">
        <!-- Subtle floating status pill anchored directly above the lens so left/right centers lock-align -->
        <div class="optical-live-pill" role="status" aria-live="polite">
          <span class="optical-live-dot" aria-hidden="true"></span>
          <span class="optical-live-text">{{ livePillLabel }}</span>
        </div>

        <!-- Soft state-reactive studio fill glow (doubles as gentle natural face lighting) -->
        <div class="optical-halo" aria-hidden="true"></div>

        <!-- Tactile multi-layered sculpted porcelain & brushed titanium bezel -->
        <div class="optical-bezel" aria-hidden="true"></div>

        <!-- Tightly-fitted precision outer SVG dial: 60 machined ticks + 3-arc progress + directional arc cues -->
        <svg
          class="optical-dial"
          viewBox="-54 -16 568 492"
          fill="none"
          aria-hidden="true"
        >
          <!-- Outer hairline precision groove -->
          <circle cx="230" cy="230" r="228" class="optical-outer-hairline" />

          <!-- 60 radial precision vernier ticks -->
          <g class="optical-ticks">
            <line
              v-for="tick in radialTicks"
              :key="tick.index"
              :x1="tick.x1"
              :y1="tick.y1"
              :x2="tick.x2"
              :y2="tick.y2"
              class="optical-tick"
              :class="{
                'is-major': tick.major,
                'is-lit': tick.lit,
                'is-lead': tick.lead,
              }"
            />
          </g>

          <!-- 3-segment smooth perimeter progress arcs -->
          <g class="optical-arcs">
            <path
              v-for="(seg, idx) in segments"
              :key="`track-${idx}`"
              :d="seg.d"
              pathLength="100"
              class="optical-arc-track"
            />
            <path
              v-for="(seg, idx) in segments"
              v-show="seg.percent > 0"
              :key="`fill-${idx}`"
              :d="seg.d"
              pathLength="100"
              class="optical-arc-fill"
              :class="{ 'is-active': phase === idx && !seg.complete, 'is-complete': seg.complete }"
              :style="{ strokeDashoffset: `${100 - seg.percent}` }"
            />
          </g>

          <!-- Phase 1: External Left Turn Light-Guide Arcs (outside r=228, never blocking video) -->
          <g v-if="ready && tone !== 'locked' && phase === 1 && direction === '左'" class="optical-turn-cue is-left">
            <path d="M-4 176 A 244 244 0 0 0 -4 284" class="optical-cue-arc" />
            <path d="M-18 194 A 258 258 0 0 0 -18 266" class="optical-cue-arc is-outer" />
            <path d="M-24 230 L-47 230 M-37 220 L-48 230 L-37 240" class="optical-cue-arrow" />
          </g>

          <!-- Phase 1: External Right Turn Light-Guide Arcs (outside r=228, never blocking video) -->
          <g v-else-if="ready && tone !== 'locked' && phase === 1 && direction === '右'" class="optical-turn-cue is-right">
            <path d="M464 176 A 244 244 0 0 1 464 284" class="optical-cue-arc" />
            <path d="M478 194 A 258 258 0 0 1 478 266" class="optical-cue-arc is-outer" />
            <path d="M484 230 L507 230 M497 220 L508 230 L497 240" class="optical-cue-arrow" />
          </g>

          <!-- Phase 2: Symmetrical Return-to-Center Convergence Cues -->
          <g v-else-if="ready && tone !== 'locked' && phase === 2" class="optical-return-cue">
            <path d="M-44 230 H-14 M-24 221 L-14 230 L-24 239" class="optical-return-left" />
            <path d="M504 230 H474 M484 221 L474 230 L484 239" class="optical-return-right" />
          </g>
        </svg>

        <!-- Large Circular Live Camera Aperture (~496px live view on 1080p desktop) -->
        <div class="optical-aperture face-camera">
          <video
            v-show="!syntheticEnabled"
            :ref="bindVideo"
            autoplay
            playsinline
            muted
            disablepictureinpicture
            controlslist="nodownload noplaybackrate noremoteplayback"
            aria-label="本人摄像头预览"
          ></video>
          <canvas
            v-if="syntheticEnabled"
            :ref="bindSynthetic"
            width="640"
            height="480"
            aria-label="合成帧联调预览"
            class="optical-synthetic-canvas"
          ></canvas>

          <!-- Transparent interaction shield prevents Edge / Chromium floating video PiP overlay -->
          <div class="optical-video-shield" aria-hidden="true"></div>

          <!-- Minimal precision optical reticle inside lens (hidden while camera warms up to prevent ghosting) -->
          <svg v-if="ready" class="optical-lens-overlay" viewBox="0 0 320 320" fill="none" aria-hidden="true">
            <defs>
              <clipPath :id="clipId">
                <ellipse cx="160" cy="156" rx="96" ry="122" />
              </clipPath>
              <linearGradient :id="beamId" x1="62" y1="0" x2="258" y2="0" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stop-color="#0F8A7E" stop-opacity="0" />
                <stop offset="28%" stop-color="#2DD4BF" stop-opacity="0.46" />
                <stop offset="50%" stop-color="#E6FFFA" stop-opacity="0.82" />
                <stop offset="72%" stop-color="#2DD4BF" stop-opacity="0.46" />
                <stop offset="100%" stop-color="#0F8A7E" stop-opacity="0" />
              </linearGradient>
            </defs>

            <!-- 4 minimal cardinal fiducial hairlines -->
            <line x1="160" y1="10" x2="160" y2="21" class="optical-lens-tick" />
            <line x1="160" y1="299" x2="160" y2="310" class="optical-lens-tick" />
            <line x1="10" y1="160" x2="21" y2="160" class="optical-lens-tick" />
            <line x1="299" y1="160" x2="310" y2="160" class="optical-lens-tick" />

            <!-- Soft face placement contour -->
            <ellipse cx="160" cy="156" rx="96" ry="122" class="optical-face-contour" />

            <!-- Clipped feathered optical scan plane -->
            <g v-if="ready && (tone === 'guiding' || tone === 'locked')" :clip-path="`url(#${clipId})`">
              <line
                x1="62"
                y1="156"
                x2="258"
                y2="156"
                :stroke="`url(#${beamId})`"
                class="optical-scan-beam"
              />
            </g>
          </svg>

          <!-- Warm-up overlay -->
          <div v-if="!ready" class="optical-preparing" role="status">
            <div class="optical-spinner" aria-hidden="true"></div>
            <b>{{ hint || '正在启动摄像头' }}</b>
            <small>请保持光线均匀，正视镜头</small>
          </div>
        </div>
      </div>
    </div>

    <!-- Right Editorial Guidance Console with 3D Kinetic Head-Pose Demonstration -->
    <aside class="optical-coach-panel" aria-live="polite">
      <div class="optical-coach-header">
        <span class="optical-stage-index optical-tabular">
          <b>0{{ Math.min(3, phase + 1) }}</b>
          <small>/ 03</small>
        </span>
        <span class="optical-stage-label">{{ currentPhaseBadge }}</span>
      </div>

      <!-- True CSS 3D Sculptural Head-Pose Demonstration Widget -->
      <FacePoseModel3D
        :ready="ready"
        :phase="phase"
        :direction="direction"
        :tone="tone"
        :hint-code="hintCode"
      />

      <div class="optical-coach-copy">
        <h2 class="optical-prompt-title">{{ hint }}</h2>
        <p class="optical-prompt-sub">{{ actionInstruction }}</p>
      </div>

      <!-- Tactile 3-Stage Vertical Motion Timeline -->
      <ol class="optical-timeline" aria-label="采集动作阶段">
        <li
          v-for="(item, idx) in phaseItems"
          :key="item.label"
          class="optical-timeline-item"
          :class="{ active: phase === idx && !item.complete, complete: item.complete }"
        >
          <span class="optical-tl-node" aria-hidden="true">
            <svg v-if="item.complete" viewBox="0 0 12 12" width="11" height="11" fill="none">
              <path d="M2.2 6.2L4.8 8.8L9.8 3.4" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
            <span v-else>{{ idx + 1 }}</span>
          </span>
          <div class="optical-tl-body">
            <div class="optical-tl-head">
              <b>{{ item.label }}</b>
              <span>{{ item.complete ? '已完成' : phase === idx ? '进行中' : '等待中' }}</span>
            </div>
            <div class="optical-tl-bar" aria-hidden="true">
              <i :style="{ width: `${item.percent}%` }"></i>
            </div>
          </div>
        </li>
      </ol>

      <div class="optical-coach-foot">
        <button
          type="button"
          :class="isLogin ? 'optical-subtle-exit' : 'optical-ghost-btn'"
          @click="$emit('cancel', $event)"
        >
          {{ isLogin ? '返回密码登录' : '取消采集' }}
        </button>
      </div>
    </aside>
  </div>
</template>

<script setup>
import { computed, useId } from 'vue'
import FacePoseModel3D from './FacePoseModel3D.vue'

const props = defineProps({
  ready: { type: Boolean, default: false },
  phase: { type: Number, default: 0 },
  direction: { type: String, default: '左' },
  counts: { type: Array, default: () => [0, 0, 0] },
  planPhases: { type: Array, default: () => [2, 2, 2] },
  captured: { type: Number, default: 0 },
  targetFrames: { type: Number, default: 6 },
  stable: { type: Number, default: 0 },
  stableTarget: { type: Number, default: 3 },
  hint: { type: String, default: '' },
  hintCode: { type: String, default: '' },
  isLogin: { type: Boolean, default: true },
  syntheticEnabled: { type: Boolean, default: false },
  bindVideo: { type: Function, required: true },
  bindSynthetic: { type: Function, required: true },
})

defineEmits(['cancel'])

const uid = useId()
const clipId = `optical-clip-${uid}`
const beamId = `optical-beam-${uid}`

const WARNING_CODES = new Set([
  'MULTIPLE_FACES',
  'WRONG_LEFT',
  'WRONG_RIGHT',
  'FACE_LOST',
  'ANALYSIS_GAP',
  'SOURCE_CHANGED',
  'TRACK_BROKEN',
])

const ADJUST_CODES = new Set([
  'NO_FACE',
  'TOO_CLOSE',
  'TOO_FAR',
  'OUT_OF_BOUNDS',
  'OFF_CENTER',
  'LOW_LIGHT',
  'TOO_BRIGHT',
  'BLURRY',
  'LOW_QUALITY',
  'TURN_TOO_FAR',
  'ENCODE_RETRY',
])

const stableClamped = computed(() => Math.min(props.stableTarget, Math.max(0, props.stable || 0)))
const isLocked = computed(() => props.ready && stableClamped.value > 0)

const tone = computed(() => {
  if (!props.ready) return 'preparing'
  if (WARNING_CODES.has(props.hintCode)) return 'warning'
  if (ADJUST_CODES.has(props.hintCode)) return 'adjust'
  if (props.hintCode === 'HOLD' || stableClamped.value > 0) return 'locked'
  return 'guiding'
})

const livePillLabel = computed(() => {
  if (!props.ready) return '正在校准摄像头'
  if (tone.value === 'warning') return '请按提示纠正姿态'
  if (tone.value === 'adjust') return '请微调距离与居中位置'
  if (tone.value === 'locked') return '已锁定 · 保持当前姿态'
  if (props.phase === 1) return `请向${props.direction}轻轻转头`
  if (props.phase === 2) return '请缓慢回正平视镜头'
  return '请将面部置于取景框中央'
})

const currentPhaseBadge = computed(() => {
  if (!props.ready) return '设备就绪中'
  if (props.phase === 1) return `第 2 步 · 向${props.direction}微转`
  if (props.phase === 2) return '第 3 步 · 回正收尾'
  return '第 1 步 · 正脸对齐'
})

const actionInstruction = computed(() => {
  if (!props.ready) return '正在启动摄像头与姿态引导，请保持光线均匀'
  if (tone.value === 'locked') return '保持当前姿态，等待下一步提示'
  if (props.phase === 1) {
    return `跟随立体示范，向自己${props.direction}侧平稳转头约 25°`
  }
  if (props.phase === 2) {
    return '缓慢转回正面并平视摄像头，即将完成本次核验'
  }
  return '请将面部自然置于圆形取景框中央，保持片刻'
})

const phaseItems = computed(() => {
  const labels = ['正脸对齐', `向${props.direction}微转`, '回正完成']
  return labels.map((label, idx) => {
    const target = Math.max(1, Number(props.planPhases?.[idx]) || 1)
    const count = Math.min(target, Math.max(0, Number(props.counts?.[idx]) || 0))
    const complete = count >= target
    const inFlightFraction =
      !complete && props.phase === idx && props.ready
        ? (stableClamped.value / Math.max(1, props.stableTarget)) * (0.72 / target)
        : 0
    const percent = complete
      ? 100
      : Math.min(96, Math.round((count / target + inFlightFraction) * 100))
    return { label, count, target, complete, percent }
  })
})

const overallFraction = computed(() => {
  const sum = phaseItems.value.reduce((acc, item) => acc + item.percent / 100, 0)
  return Math.min(1, Math.max(0, sum / 3))
})

const TICK_COUNT = 60
const TICK_GEOMETRY = Array.from({ length: TICK_COUNT }, (_, index) => {
  const deg = -90 + index * (360 / TICK_COUNT)
  const rad = (deg * Math.PI) / 180
  const major = index % 5 === 0
  const rInner = major ? 216 : 219
  const rOuter = 225
  return {
    index,
    major,
    x1: (230 + rInner * Math.cos(rad)).toFixed(2),
    y1: (230 + rInner * Math.sin(rad)).toFixed(2),
    x2: (230 + rOuter * Math.cos(rad)).toFixed(2),
    y2: (230 + rOuter * Math.sin(rad)).toFixed(2),
  }
})

const radialTicks = computed(() => {
  const litCount = Math.round(overallFraction.value * TICK_COUNT)
  return TICK_GEOMETRY.map((tick) => ({
    ...tick,
    lit: tick.index < litCount,
    lead: props.ready && tick.index === Math.min(TICK_COUNT - 1, litCount),
  }))
})

function circleArcPath(cx, cy, r, startDeg, endDeg) {
  const rad = (deg) => (deg * Math.PI) / 180
  const x1 = cx + r * Math.cos(rad(startDeg))
  const y1 = cy + r * Math.sin(rad(startDeg))
  const x2 = cx + r * Math.cos(rad(endDeg))
  const y2 = cy + r * Math.sin(rad(endDeg))
  const largeArc = Math.abs(endDeg - startDeg) > 180 ? 1 : 0
  return `M ${x1.toFixed(2)} ${y1.toFixed(2)} A ${r} ${r} 0 ${largeArc} 1 ${x2.toFixed(2)} ${y2.toFixed(2)}`
}

const ARC_PATHS = [
  circleArcPath(230, 230, 211, -86, 26),
  circleArcPath(230, 230, 211, 34, 146),
  circleArcPath(230, 230, 211, 154, 266),
]

const segments = computed(() =>
  phaseItems.value.map((item, idx) => ({
    d: ARC_PATHS[idx],
    percent: item.percent,
    complete: item.complete,
  })),
)
</script>
