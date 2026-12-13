<template>
  <div class="optical-capture">
    <div
      class="optical-stage"
      :class="[
        `is-${tone}`,
        { 'is-ready': ready, 'is-locked': isLocked, 'is-turning': ready && phase === 1 },
      ]"
    >
      <video
        v-show="!syntheticEnabled"
        :ref="bindVideo"
        autoplay
        playsinline
        muted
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

      <!-- Precision optical HUD & three-stage arc reticle -->
      <svg
        class="optical-reticle"
        viewBox="0 0 400 300"
        preserveAspectRatio="xMidYMid slice"
        aria-hidden="true"
      >
        <defs>
          <mask :id="maskId">
            <rect width="400" height="300" fill="white" />
            <ellipse cx="200" cy="146" rx="90" ry="110" fill="black" />
          </mask>
        </defs>

        <!-- Calibrated vignette mask -->
        <rect width="400" height="300" class="optical-scrim" :mask="`url(#${maskId})`" />

        <!-- Subtle optical hairline guides -->
        <g class="optical-axis-ticks">
          <line x1="200" y1="24" x2="200" y2="32" />
          <line x1="200" y1="260" x2="200" y2="268" />
          <line x1="98" y1="146" x2="106" y2="146" />
          <line x1="294" y1="146" x2="302" y2="146" />
        </g>

        <!-- Four precision corner brackets -->
        <g class="optical-corners">
          <path d="M94 52 V34 H112" />
          <path d="M288 34 H306 V52" />
          <path d="M94 240 V258 H112" />
          <path d="M288 258 H306 V240" />
        </g>

        <!-- Inner contour reference ring -->
        <ellipse cx="200" cy="146" rx="90" ry="110" class="optical-inner-ring" />

        <!-- 3-segment progress track (Front / Turn / Return) -->
        <g class="optical-track-group">
          <path
            v-for="(seg, idx) in segments"
            :key="`track-${idx}`"
            :d="seg.d"
            pathLength="100"
            class="optical-arc-track"
          />
          <path
            v-for="(seg, idx) in segments"
            :key="`fill-${idx}`"
            :d="seg.d"
            pathLength="100"
            class="optical-arc-fill"
            :class="{ 'is-active': phase === idx && !seg.complete, 'is-complete': seg.complete }"
            :style="{ strokeDashoffset: `${100 - seg.percent}` }"
          />
        </g>

        <!-- Directional turn guide (Left / Right) -->
        <g v-if="ready && phase === 1 && direction === '左'" class="optical-turn-cue is-left">
          <path d="M84 114 Q68 146 84 178" class="optical-cue-arc" />
          <path d="M68 124 Q55 146 68 168" class="optical-cue-arc is-outer" />
          <path d="M52 146 H34 M42 138 L34 146 L42 154" class="optical-cue-arrow" />
        </g>
        <g v-else-if="ready && phase === 1 && direction === '右'" class="optical-turn-cue is-right">
          <path d="M316 114 Q332 146 316 178" class="optical-cue-arc" />
          <path d="M332 124 Q345 146 332 168" class="optical-cue-arc is-outer" />
          <path d="M348 146 H366 M358 138 L366 146 L358 154" class="optical-cue-arrow" />
        </g>
        <!-- Return-to-center balanced ticks -->
        <g v-else-if="ready && phase === 2" class="optical-return-cue">
          <path d="M72 146 H86 M80 140 L86 146 L80 152" />
          <path d="M328 146 H314 M320 140 L314 146 L320 152" />
        </g>
      </svg>

      <!-- Minimal top HUD strip -->
      <div class="optical-hud-top">
        <span class="optical-badge">
          {{ syntheticEnabled ? '联调合成预览' : '镜像预览' }}
        </span>
        <div v-if="ready" class="optical-stability" :aria-label="`姿态稳定进度 ${stableClamped}/${stableTarget}`">
          <span class="optical-stability-label">{{ isLocked ? '姿态已锁定' : '稳态校准' }}</span>
          <span class="optical-stability-bars" aria-hidden="true">
            <i
              v-for="idx in stableTarget"
              :key="idx"
              :class="{ filled: idx <= stableClamped }"
            ></i>
          </span>
        </div>
      </div>

      <!-- Camera warm-up overlay -->
      <div v-if="!ready" class="optical-preparing" role="status">
        <div class="optical-spinner" aria-hidden="true"></div>
        <div class="optical-preparing-text">
          <b>{{ hint || '正在准备采集' }}</b>
          <small>请保持光线均匀，仅本人面对镜头</small>
        </div>
      </div>
    </div>

    <!-- Live guidance bar -->
    <div class="optical-guidance" :class="`is-${tone}`" aria-live="polite">
      <div class="optical-guidance-main">
        <span class="optical-status-dot" aria-hidden="true"></span>
        <div class="optical-guidance-copy">
          <strong>{{ hint }}</strong>
          <p>{{ actionInstruction }}</p>
        </div>
      </div>
      <div class="optical-pose-chip" :class="{ 'is-turn': phase === 1 }" aria-hidden="true">
        <svg viewBox="0 0 40 40" width="32" height="32">
          <circle cx="20" cy="20" r="17" fill="none" stroke="currentColor" stroke-opacity="0.22" stroke-width="1.5" />
          <g
            class="optical-head-glyph"
            :style="{
              transform:
                phase === 1
                  ? direction === '左'
                    ? 'translateX(-4px)'
                    : 'translateX(4px)'
                  : 'translateX(0)',
            }"
          >
            <ellipse cx="20" cy="20" rx="8.5" ry="10.5" fill="none" stroke="currentColor" stroke-width="1.6" />
            <circle cx="17" cy="18.5" r="1.15" fill="currentColor" />
            <circle cx="23" cy="18.5" r="1.15" fill="currentColor" />
            <path d="M17.5 23.5 Q20 25.3 22.5 23.5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" />
          </g>
        </svg>
        <span>{{ poseBadgeText }}</span>
      </div>
    </div>

    <!-- Three-phase progress stepper -->
    <div class="optical-phases" role="list" aria-label="采集动作阶段">
      <div
        v-for="(item, idx) in phaseItems"
        :key="item.label"
        role="listitem"
        class="optical-phase-card"
        :class="{ active: phase === idx && !item.complete, complete: item.complete }"
      >
        <div class="optical-phase-top">
          <span class="optical-phase-index">{{ item.complete ? '✓' : idx + 1 }}</span>
          <b>{{ item.label }}</b>
          <small class="optical-tabular">{{ item.count }}/{{ item.target }}</small>
        </div>
        <div class="optical-phase-bar">
          <span :style="{ width: `${item.percent}%` }"></span>
        </div>
      </div>
    </div>

    <div class="optical-footer">
      <p class="face-form-footnote">姿态到位后自动采集，无需手动拍照。未到位时会持续等待。</p>
      <el-button class="face-full face-secondary-btn" @click="$emit('cancel')">
        取消采集{{ isLogin ? '，改用密码登录' : '' }}
      </el-button>
    </div>
  </div>
</template>

<script setup>
import { computed, useId } from 'vue'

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

const maskId = `optical-mask-${useId()}`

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

const actionInstruction = computed(() => {
  if (!props.ready) return '摄像头启动中，请稍候'
  if (props.phase === 1) {
    return `向自己${props.direction}侧轻轻转头约 25° 并保持片刻`
  }
  if (props.phase === 2) {
    return '缓慢转回正面，双眼平视摄像头'
  }
  return '正对镜头并将面部置于中央椭圆框内'
})

const poseBadgeText = computed(() => {
  if (props.phase === 1) return `向${props.direction}微转`
  if (props.phase === 2) return '平缓回正'
  return '正脸对齐'
})

const phaseItems = computed(() => {
  const labels = ['正脸对齐', `向${props.direction}微转`, '平缓回正']
  return labels.map((label, idx) => {
    const target = Math.max(1, Number(props.planPhases?.[idx]) || 1)
    const count = Math.min(target, Math.max(0, Number(props.counts?.[idx]) || 0))
    const complete = count >= target
    const inFlightFraction =
      !complete && props.phase === idx && props.ready
        ? (stableClamped.value / Math.max(1, props.stableTarget)) * (0.7 / target)
        : 0
    const percent = complete
      ? 100
      : Math.min(96, Math.round(((count / target) + inFlightFraction) * 100))
    return { label, count, target, complete, percent }
  })
})

function ellipseArcPath(cx, cy, rx, ry, startDeg, endDeg) {
  const rad = (deg) => (deg * Math.PI) / 180
  const x1 = cx + rx * Math.cos(rad(startDeg))
  const y1 = cy + ry * Math.sin(rad(startDeg))
  const x2 = cx + rx * Math.cos(rad(endDeg))
  const y2 = cy + ry * Math.sin(rad(endDeg))
  const largeArc = Math.abs(endDeg - startDeg) > 180 ? 1 : 0
  return `M ${x1.toFixed(2)} ${y1.toFixed(2)} A ${rx} ${ry} 0 ${largeArc} 1 ${x2.toFixed(2)} ${y2.toFixed(2)}`
}

const ARC_PATHS = [
  ellipseArcPath(200, 146, 97, 117, -144, -36),
  ellipseArcPath(200, 146, 97, 117, -24, 84),
  ellipseArcPath(200, 146, 97, 117, 96, 204),
]

const segments = computed(() =>
  phaseItems.value.map((item, idx) => ({
    d: ARC_PATHS[idx],
    percent: item.percent,
    complete: item.complete,
  })),
)

const totalPercent = computed(() => {
  const denom = Math.max(1, props.targetFrames || 1)
  return Math.min(100, Math.round((props.captured / denom) * 100))
})
</script>
