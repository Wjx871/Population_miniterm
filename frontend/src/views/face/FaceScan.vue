<template>
  <div
    class="face-shell"
    :class="[
      isLogin ? 'is-login-flow' : 'is-manage-flow',
      `is-step-${step}`,
      `is-aura-${auraTone}`,
    ]"
  >
    <!-- Luminous porcelain optical studio backdrop -->
    <div class="face-backdrop" aria-hidden="true">
      <div class="face-backdrop-aura"></div>
      <div class="face-backdrop-grid"></div>
      <div class="face-backdrop-vignette"></div>
    </div>

    <!-- Minimal floating topbar -->
    <header class="face-topbar">
      <div class="face-brand">
        <BrandMark :size="30" />
        <div class="face-brand-copy">
          <span class="face-brand-name">邑循 <small>YIXUN</small></span>
          <span class="face-brand-sub">{{ title }}</span>
        </div>
      </div>

      <!-- Compact centered horizontal 3-step indicator -->
      <ol class="face-step-rail" aria-label="验证流程步骤">
        <li
          v-for="(item, i) in steps"
          :key="item"
          :class="{ active: activeStep === i, done: activeStep > i }"
        >
          <span class="face-rail-node">{{ activeStep > i ? '✓' : i + 1 }}</span>
          <span class="face-rail-label">{{ item }}</span>
        </li>
      </ol>

      <div class="face-topbar-right">
        <div
          v-if="['camera', 'confirm'].includes(step)"
          class="face-countdown-pill"
          :class="{ 'is-urgent': remaining < 25 }"
          role="timer"
          aria-live="off"
        >
          <el-icon><Clock /></el-icon>
          <span class="optical-tabular">{{ remaining }}s</span>
        </div>
        <button
          type="button"
          class="face-back-btn"
          @click="isLogin ? passwordLogin($event) : manage()"
        >
          <el-icon><ArrowLeft /></el-icon>
          <span>{{ isLogin ? '返回密码登录' : '返回安全设置' }}</span>
        </button>
      </div>
    </header>

    <div v-if="faceSyntheticEnabled" class="face-demo-banner" role="note">
      <el-icon><InfoFilled /></el-icon>
      <span>本地联调模式 · 合成画面与测试账号连接隔离后端，仅验证页面与接口，不代表真人身份核验。</span>
    </div>

    <!-- Centered Optical Stage with smooth step-to-step morph transition -->
    <main class="face-stage-center" aria-label="人脸验证操作区">
      <Transition name="face-stage-morph" mode="out-in">
        <!-- Step: Loading -->
        <section v-if="step === 'loading'" key="loading" class="face-focus-state" role="status">
          <div class="face-orbital-emblem" aria-hidden="true">
            <span class="face-orbital-ring"></span>
            <span class="face-orbital-sweep"></span>
            <span class="face-orbital-core"></span>
          </div>
          <h1>正在读取安全状态</h1>
          <p class="face-stage-sub">请稍候，正在确认当前账号的人脸服务状态。</p>
        </section>

        <!-- Step: Account Entry (Fallback for direct /face/login URL access) -->
        <form v-else-if="step === 'account'" key="account" class="face-glass-card face-account-card" @submit.prevent="start">
          <div class="face-lens-emblem" aria-hidden="true">
            <svg viewBox="0 0 120 120" width="84" height="84" fill="none">
              <circle cx="60" cy="60" r="54" stroke="rgba(15, 36, 56, 0.16)" stroke-width="1" />
              <g stroke="rgba(15, 138, 126, 0.48)" stroke-width="1.5" stroke-linecap="round">
                <line v-for="t in EMBLEM_TICKS" :key="t.i" :x1="t.x1" :y1="t.y1" :x2="t.x2" :y2="t.y2" />
              </g>
              <circle cx="60" cy="60" r="36" fill="#F2F7FA" stroke="#0F8A7E" stroke-width="1.5" />
              <circle cx="60" cy="54" r="9.5" stroke="#102D40" stroke-width="1.8" />
              <path d="M45 76C48 70 53 67 60 67C67 67 72 70 75 76" stroke="#102D40" stroke-width="1.8" stroke-linecap="round" />
            </svg>
          </div>

          <div class="face-card-header">
            <h1>人脸登录</h1>
            <p class="face-stage-sub">输入已开启人脸登录的账号，按屏幕提示完成验证。</p>
          </div>

          <div class="face-field">
            <label for="face-account">系统账号</label>
            <el-input
              id="face-account"
              v-model="username"
              size="large"
              autocomplete="username"
              placeholder="请输入系统账号"
              maxlength="50"
              :disabled="busy"
              clearable
              class="face-studio-input"
            >
              <template #prefix>
                <el-icon><User /></el-icon>
              </template>
            </el-input>
          </div>

          <div v-if="inlineError" class="face-inline-alert" role="alert">
            <el-icon><WarningFilled /></el-icon>
            <span>{{ inlineError }}</span>
          </div>

          <el-button
            native-type="submit"
            type="primary"
            size="large"
            class="face-primary-cta"
            :loading="busy"
            :disabled="!username.trim() || retrySeconds > 0"
          >
            {{ retrySeconds ? `${retrySeconds} 秒后可重试` : '开始人脸验证' }}
          </el-button>

          <div class="face-card-footer">
            <button type="button" class="face-link-btn" @click="passwordLogin($event)">
              改用账号密码登录
            </button>
            <p class="face-privacy-note">仅用于本次身份验证，默认不留存原始照片</p>
          </div>
        </form>

        <!-- Step: Consent & Password Reauth (Enroll / Update) -->
        <form v-else-if="step === 'consent'" key="consent" class="face-glass-card face-consent-card" @submit.prevent="start">
          <div class="face-consent-top">
            <div class="face-mini-emblem" aria-hidden="true">
              <svg viewBox="0 0 24 24" width="22" height="22" fill="none">
                <path
                  d="M12 2.8L19.5 5.6V11.4C19.5 16.2 16.3 20.1 12 21.5C7.7 20.1 4.5 16.2 4.5 11.4V5.6L12 2.8Z"
                  stroke="currentColor"
                  stroke-width="1.75"
                  stroke-linejoin="round"
                />
                <path
                  d="M8.8 12.1L11.1 14.4L15.4 9.8"
                  stroke="currentColor"
                  stroke-width="1.8"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                />
              </svg>
            </div>
            <div>
              <h1>{{ purpose === 'UPDATE' ? '更新人脸信息' : '开启人脸登录' }}</h1>
              <p class="face-stage-sub">
                {{
                  purpose === 'UPDATE'
                    ? '请阅读说明并验证当前密码。新信息提交前，原有设置继续有效。'
                    : '请阅读说明并验证当前密码，确认由本人开启人脸登录。'
                }}
              </p>
            </div>
          </div>

          <div class="face-consent-box">
            <div class="face-consent-head">
              <b>人脸信息处理说明</b>
              <span class="optical-tabular">版本 {{ status?.consent?.version }}</span>
            </div>
            <div class="face-consent-scroll">
              <p>{{ status?.consent?.text }}</p>
            </div>
          </div>

          <label class="face-consent-check" :class="{ 'is-checked': accepted }">
            <el-checkbox v-model="accepted" class="face-checkbox" :disabled="busy">
              我已阅读并自愿同意上述人脸信息处理说明
            </el-checkbox>
          </label>

          <div class="face-field">
            <label for="face-password">当前账号密码</label>
            <el-input
              id="face-password"
              v-model="password"
              type="password"
              size="large"
              show-password
              autocomplete="current-password"
              placeholder="请输入当前登录密码"
              :disabled="busy"
              class="face-studio-input"
            >
              <template #prefix>
                <el-icon><Lock /></el-icon>
              </template>
            </el-input>
          </div>

          <div v-if="inlineError" class="face-inline-alert" role="alert">
            <el-icon><WarningFilled /></el-icon>
            <span>{{ inlineError }}</span>
          </div>

          <el-button
            native-type="submit"
            type="primary"
            size="large"
            class="face-primary-cta"
            :loading="busy"
            :disabled="!accepted || !password || retrySeconds > 0"
          >
            {{ retrySeconds ? `${retrySeconds} 秒后可重试` : '验证密码并开始采集' }}
          </el-button>

          <button type="button" class="face-link-btn" @click="cancel($event)">
            {{ purpose === 'UPDATE' ? '暂不更新，返回管理' : '暂不开启，返回管理' }}
          </button>
        </form>

        <!-- Step: Circular Optical Live Capture -->
        <FaceOpticalGuide
          v-else-if="step === 'camera'"
          key="camera"
          :ready="ready"
          :phase="phase"
          :direction="direction"
          :counts="counts"
          :plan-phases="plan?.phases || [2, 2, 2]"
          :captured="captured"
          :target-frames="plan?.targetFrames || 6"
          :stable="stable"
          :stable-target="stableTarget"
          :hint="hint"
          :hint-code="hintCode"
          :is-login="isLogin"
          :synthetic-enabled="faceSyntheticEnabled"
          :bind-video="bindVideo"
          :bind-synthetic="bindSynthetic"
          @cancel="cancel($event)"
        />

        <!-- Step: Preview & Confirm (Enroll / Update) -->
        <section v-else-if="step === 'confirm'" key="confirm" class="face-confirm-stage">
          <div class="face-confirm-aperture">
            <img
              class="face-confirm-image"
              :src="previewUrl"
              alt="本次采集的非镜像正脸预览，仅保存在内存中"
            />
            <div class="face-confirm-verified">
              <el-icon><CircleCheck /></el-icon>
              <span>采集完成</span>
            </div>
          </div>

          <div class="face-confirm-copy">
            <h1>确认本次采集</h1>
            <p class="face-stage-sub">请确认画面清晰且为本人，确认后提交。</p>
          </div>

          <div class="face-confirm-actions">
            <el-button size="large" class="face-studio-secondary-btn" @click="retake">
              重新采集
            </el-button>
            <el-button
              type="primary"
              size="large"
              class="face-primary-cta"
              :disabled="remaining <= 2"
              @click="submit"
            >
              确认并提交
            </el-button>
          </div>

          <button type="button" class="face-link-btn" @click="cancel($event)">
            取消并清除本次画面
          </button>
          <p class="face-confirm-note">在当前有效期内重新采集，无需再次输入密码。</p>
        </section>

        <!-- Step: Submitting -->
        <section v-else-if="step === 'submitting'" key="submitting" class="face-focus-state" role="status">
          <div class="face-orbital-emblem is-verifying" aria-hidden="true">
            <span class="face-orbital-ring"></span>
            <span class="face-orbital-sweep"></span>
            <span class="face-orbital-inner"></span>
            <span class="face-orbital-core"></span>
          </div>
          <h1>正在{{ isLogin ? '验证身份' : '保存人脸信息' }}</h1>
          <p class="face-stage-sub">请稍候，正在完成安全核验。</p>
          <el-button size="large" class="face-studio-secondary-btn face-state-cancel-btn" @click="cancel($event)">
            停止等待{{ isLogin ? '并返回密码登录' : '并查询结果' }}
          </el-button>
          <small v-if="!isLogin" class="face-state-footnote">停止等待不会撤回已经送达服务端的请求。</small>
        </section>

        <!-- Step: Result (Success / Error) -->
        <section
          v-else
          key="result"
          class="face-focus-state face-result-stage face-result"
          :class="{ 'is-success': step === 'success', 'is-uncertain': result.uncertain }"
        >
          <div class="face-result-seal" aria-hidden="true">
            <el-icon>
              <CircleCheckFilled v-if="step === 'success'" />
              <WarningFilled v-else />
            </el-icon>
          </div>
          <h2 ref="resultHeading" class="face-result-heading" tabindex="-1">{{ result.title }}</h2>
          <p class="face-stage-sub">{{ result.detail }}</p>
          <p v-if="retrySeconds" class="face-cooldown optical-tabular">
            触发频率保护，请等待 {{ retrySeconds }} 秒后重试
          </p>

          <div class="face-result-actions">
            <el-button
              v-if="!isLogin"
              type="primary"
              size="large"
              class="face-primary-cta"
              :loading="busy"
              @click="manage"
            >
              返回管理并核对状态
            </el-button>
            <el-button
              v-if="step !== 'success' && !result.uncertain"
              :type="isLogin ? 'primary' : 'default'"
              size="large"
              :class="isLogin ? 'face-primary-cta' : 'face-studio-secondary-btn'"
              :disabled="retrySeconds > 0"
              @click="reset"
            >
              重新开始
            </el-button>
            <el-button
              v-if="isLogin"
              size="large"
              class="face-studio-secondary-btn"
              @click="passwordLogin($event)"
            >
              使用密码登录
            </el-button>
          </div>
        </section>
      </Transition>
    </main>
  </div>
</template>

<script setup>
import { computed, ref, watch, nextTick } from 'vue'
import {
  ArrowLeft,
  User,
  Lock,
  Clock,
  InfoFilled,
  CircleCheck,
  CircleCheckFilled,
  WarningFilled,
} from '@element-plus/icons-vue'
import BrandMark from '../../components/BrandMark.vue'
import FaceOpticalGuide from '../../features/face/FaceOpticalGuide.vue'
import { useFaceFlow } from '../../features/face/useFaceFlow.js'
import '../../features/face/face.css'

const {
  purpose,
  isLogin,
  title,
  step,
  busy,
  status,
  username,
  password,
  accepted,
  inlineError,
  plan,
  previewUrl,
  video,
  syntheticPreview,
  hint,
  hintCode,
  phase,
  counts,
  stable,
  stableTarget,
  captured,
  ready,
  result,
  remaining,
  retrySeconds,
  direction,
  start,
  retake,
  submit,
  reset,
  cancel,
  passwordLogin,
  manage,
  faceSyntheticEnabled,
} = useFaceFlow()

const bindVideo = (el) => {
  video.value = el
}

const bindSynthetic = (el) => {
  syntheticPreview.value = el
}

const EMBLEM_TICKS = Array.from({ length: 24 }, (_, i) => {
  const rad = ((-90 + i * 15) * Math.PI) / 180
  const r1 = i % 3 === 0 ? 44 : 46
  const r2 = 50
  return {
    i,
    x1: (60 + r1 * Math.cos(rad)).toFixed(2),
    y1: (60 + r1 * Math.sin(rad)).toFixed(2),
    x2: (60 + r2 * Math.cos(rad)).toFixed(2),
    y2: (60 + r2 * Math.sin(rad)).toFixed(2),
  }
})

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

const auraTone = computed(() => {
  if (step.value === 'success') return 'success'
  if (step.value === 'error') return 'warning'
  if (step.value === 'camera') {
    if (!ready.value) return 'calm'
    if (WARNING_CODES.has(hintCode.value)) return 'danger'
    if (ADJUST_CODES.has(hintCode.value)) return 'warning'
    if (hintCode.value === 'HOLD' || stable.value > 0) return 'locked'
    return 'live'
  }
  if (step.value === 'submitting') return 'live'
  return 'calm'
})

const steps = computed(() =>
  isLogin.value
    ? ['确认账号', '活体采集', '完成登录']
    : ['验证身份', '活体采集', '确认提交'],
)

const lastReachedStep = ref(0)
watch(
  step,
  (s) => {
    if (s === 'account' || s === 'consent' || s === 'loading') lastReachedStep.value = 0
    else if (s === 'camera') lastReachedStep.value = 1
    else if (s === 'confirm' || s === 'submitting') lastReachedStep.value = 2
    else if (s === 'success') lastReachedStep.value = 3
  },
  { immediate: true },
)

const activeStep = computed(() =>
  step.value === 'success'
    ? 3
    : step.value === 'error'
      ? lastReachedStep.value
      : ['confirm', 'submitting'].includes(step.value)
        ? 2
        : step.value === 'camera'
          ? 1
          : 0,
)

const resultHeading = ref(null)
watch(
  [step, resultHeading],
  async ([s, heading]) => {
    if (['success', 'error'].includes(s) && heading) {
      await nextTick()
      heading.focus()
    }
  },
  { flush: 'post' },
)
</script>
