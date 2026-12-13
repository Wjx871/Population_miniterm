<template>
  <div class="face-shell" :class="{ 'is-login-flow': isLogin, 'is-manage-flow': !isLogin }">
    <!-- Calibrated deep civic backdrop aligned with Login.vue -->
    <div class="face-backdrop" aria-hidden="true">
      <div class="face-backdrop-grid"></div>
      <div class="face-backdrop-vignette"></div>
    </div>

    <header class="face-topbar">
      <div class="face-brand">
        <BrandMark :size="36" />
        <div class="face-brand-copy">
          <span class="face-brand-name">邑循 <small>YIXUN</small></span>
          <span class="face-brand-sub">人口治理平台 · 生物特征安全核验</span>
        </div>
      </div>
      <button
        type="button"
        class="face-back-btn"
        @click="isLogin ? passwordLogin() : manage()"
      >
        <el-icon><ArrowLeft /></el-icon>
        <span>{{ isLogin ? '返回密码登录' : '返回安全设置' }}</span>
      </button>
    </header>

    <div v-if="faceSyntheticEnabled" class="face-demo-banner" role="note">
      <el-icon><InfoFilled /></el-icon>
      <span>本地联调模式 · 合成画面与测试账号连接隔离后端，仅验证页面与接口，不代表真人身份核验。</span>
    </div>

    <main class="face-workspace">
      <!-- Left narrative & precision step rail -->
      <aside class="face-intro">
        <span class="face-scene-tag">
          <i aria-hidden="true"></i>
          {{ isLogin ? '账号 1:1 人脸核验' : purpose === 'UPDATE' ? '本人人脸模板更新' : '本人人脸模板登记' }}
        </span>
        <h1>{{ title }}</h1>
        <p class="face-intro-lead">
          {{
            isLogin
              ? '输入已登记的系统账号，按取景器引导完成正脸与微转头动作后自动核验登录。'
              : '先复验当前账号密码并确认处理说明，完成动作采集后由本人核对预览再提交。'
          }}
        </p>

        <ol class="face-step-list" aria-label="验证流程步骤">
          <li
            v-for="(item, i) in steps"
            :key="item"
            :class="{ active: activeStep === i, done: activeStep > i }"
          >
            <span class="face-step-node">{{ activeStep > i ? '✓' : i + 1 }}</span>
            <div class="face-step-body">
              <b>{{ item }}</b>
              <small>{{ descriptions[i] }}</small>
            </div>
          </li>
        </ol>

        <div class="face-privacy-card">
          <div class="face-privacy-head">
            <el-icon><Lock /></el-icon>
            <span>安全与隐私承诺</span>
          </div>
          <p>
            人脸登录为自愿开启的辅助方式，原密码登录始终可用。采集画面仅在浏览器内存瞬时处理，默认不留存原始图像。
          </p>
        </div>

        <button
          v-if="isLogin"
          type="button"
          class="face-alt-login-btn"
          @click="passwordLogin"
        >
          改用账号密码登录
        </button>
      </aside>

      <!-- Right crafted operation stage -->
      <section class="face-panel" aria-label="人脸验证操作区">
        <!-- Mobile / tablet compact step rail -->
        <div class="face-mobile-steps" aria-hidden="true">
          <div
            v-for="(item, i) in steps"
            :key="`m-${item}`"
            class="face-mobile-step"
            :class="{ active: activeStep === i, done: activeStep > i }"
          >
            <span>{{ activeStep > i ? '✓' : i + 1 }}</span>
            <b>{{ item }}</b>
          </div>
        </div>

        <div class="face-panel-heading">
          <div class="face-panel-title">
            <i
              class="face-heading-dot"
              :class="{
                'is-live': step === 'camera',
                'is-error': step === 'error',
                'is-success': step === 'success',
              }"
              aria-hidden="true"
            ></i>
            <span>{{ stepLabel }}</span>
          </div>
          <div
            v-if="['camera', 'confirm'].includes(step)"
            class="face-countdown-pill"
            :class="{ 'is-urgent': remaining < 25 }"
            role="timer"
            aria-live="off"
          >
            <el-icon><Clock /></el-icon>
            <span class="optical-tabular">{{ remaining }} 秒内完成</span>
          </div>
          <span v-else class="face-scope-pill">
            {{ isLogin ? '仅核验本人账号' : '仅本人可操作' }}
          </span>
        </div>

        <!-- Step: Loading -->
        <div v-if="step === 'loading'" class="face-state-view" role="status">
          <div class="face-optical-loader" aria-hidden="true">
            <span class="face-loader-ring"></span>
            <span class="face-loader-core"></span>
          </div>
          <h2>正在读取本人安全状态</h2>
          <p>请稍候，正在确认当前账号的人脸服务与授权状态。</p>
        </div>

        <!-- Step: Account entry (Login) -->
        <form v-else-if="step === 'account'" class="face-form" @submit.prevent="start">
          <div class="face-form-hero">
            <div class="face-emblem" aria-hidden="true">
              <svg viewBox="0 0 48 48" width="28" height="28" fill="none">
                <path d="M9 17V12a3 3 0 0 1 3-3h5M31 9h5a3 3 0 0 1 3 3v5M39 31v5a3 3 0 0 1-3 3h-5M17 39h-5a3 3 0 0 1-3-3v-5" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" />
                <circle cx="24" cy="21" r="6" stroke="currentColor" stroke-width="2.2" />
                <path d="M15.5 33.5c1.8-3.8 4.8-5.5 8.5-5.5s6.7 1.7 8.5 5.5" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" />
              </svg>
            </div>
            <div>
              <h2>输入账号以启动核验</h2>
              <p class="face-muted">仅校验当前账号对应的已登记模板，不执行跨账号检索。</p>
            </div>
          </div>

          <div class="face-field">
            <label for="face-account">系统账号</label>
            <el-input
              id="face-account"
              v-model="username"
              size="large"
              autocomplete="username"
              placeholder="请输入已开启人脸登录的系统账号"
              maxlength="50"
              :disabled="busy"
              clearable
            >
              <template #prefix>
                <el-icon><User /></el-icon>
              </template>
            </el-input>
          </div>

          <!-- Pre-flight readiness strip -->
          <div class="face-readiness-strip" aria-label="采集环境建议">
            <div class="face-readiness-item">
              <el-icon><Sunny /></el-icon>
              <div>
                <b>光线均匀</b>
                <small>避免强逆光与阴影</small>
              </div>
            </div>
            <div class="face-readiness-item">
              <el-icon><View /></el-icon>
              <div>
                <b>正面平视</b>
                <small>取下遮挡物</small>
              </div>
            </div>
            <div class="face-readiness-item">
              <el-icon><UserFilled /></el-icon>
              <div>
                <b>单人入镜</b>
                <small>画面仅限本人</small>
              </div>
            </div>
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
            {{ retrySeconds ? `${retrySeconds} 秒后可重试` : '开启摄像头并开始核验' }}
          </el-button>

          <p class="face-form-footnote">点击后将请求本机摄像头权限，全程可随时取消并改用密码登录。</p>
        </form>

        <!-- Step: Consent & Password Reauth (Enroll / Update) -->
        <form v-else-if="step === 'consent'" class="face-form" @submit.prevent="start">
          <div class="face-form-hero">
            <div class="face-emblem" aria-hidden="true">
              <el-icon><ShieldIcon /></el-icon>
            </div>
            <div>
              <h2>确认说明并复验身份</h2>
              <p class="face-muted">
                {{
                  purpose === 'UPDATE'
                    ? '更新完成前，现有人脸模板继续保持有效。'
                    : '复验密码仅用于核实本人操作，不会立即生效。'
                }}
              </p>
            </div>
          </div>

          <div class="face-consent">
            <div class="face-consent-header">
              <b>人脸信息处理说明</b>
              <span class="optical-tabular">版本 {{ status?.consent?.version }}</span>
            </div>
            <div class="face-consent-body">
              <p>{{ status?.consent?.text }}</p>
            </div>
          </div>

          <label class="face-consent-check" :class="{ 'is-checked': accepted }">
            <el-checkbox v-model="accepted" class="face-checkbox" :disabled="busy">
              我已仔细阅读并自愿同意上述人脸信息处理说明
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
              placeholder="请输入当前登录密码以确认身份"
              :disabled="busy"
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
            {{ retrySeconds ? `${retrySeconds} 秒后可重试` : '复验密码并开始采集' }}
          </el-button>
          <el-button text class="face-text-cancel" @click="cancel">
            {{ purpose === 'UPDATE' ? '暂不更新，返回管理' : '暂不开启，返回管理' }}
          </el-button>
        </form>

        <!-- Step: Optical Live Capture -->
        <FaceOpticalGuide
          v-else-if="step === 'camera'"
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
          @cancel="cancel"
        />

        <!-- Step: Preview & Confirm (Enroll / Update) -->
        <div v-else-if="step === 'confirm'" class="face-confirm">
          <div class="face-confirm-head">
            <h2>核对本次采集画面</h2>
            <p class="face-muted">请确认画面为本人且面部清晰无遮挡，确认后才会提交服务端。</p>
          </div>

          <div class="face-confirm-frame">
            <img
              class="face-confirm-image"
              :src="previewUrl"
              alt="本次采集的非镜像正脸预览，仅保存在内存中"
            />
            <div class="face-confirm-badge">
              <el-icon><CircleCheck /></el-icon>
              <span>全部 3 个动作已完成 · 摄像头已停止</span>
            </div>
          </div>

          <div class="face-button-row">
            <el-button size="large" class="face-secondary-btn" @click="retake">重新采集</el-button>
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

          <el-button text class="face-full face-text-cancel" @click="cancel">
            取消并立即清除本次画面
          </el-button>
          <p class="face-form-footnote">在当前有效期内重新采集，无需再次输入密码。</p>
        </div>

        <!-- Step: Submitting -->
        <div v-else-if="step === 'submitting'" class="face-state-view" role="status">
          <div class="face-optical-loader is-verifying" aria-hidden="true">
            <span class="face-loader-ring"></span>
            <span class="face-loader-sweep"></span>
            <span class="face-loader-core"></span>
          </div>
          <h2>正在{{ isLogin ? '核验身份特征' : '安全提交采集序列' }}</h2>
          <p>请稍候，正在完成活体与特征比对，本次仅提交一次。</p>
          <el-button class="face-secondary-btn" @click="cancel">
            停止等待{{ isLogin ? '并返回密码登录' : '并查询结果' }}
          </el-button>
          <small v-if="!isLogin">停止等待不会撤回已经送达服务端的请求。</small>
        </div>

        <!-- Step: Result (Success / Error) -->
        <div
          v-else
          class="face-state-view face-result"
          :class="{ 'is-success': step === 'success', 'is-uncertain': result.uncertain }"
        >
          <div class="face-result-icon" aria-hidden="true">
            <el-icon>
              <CircleCheckFilled v-if="step === 'success'" />
              <WarningFilled v-else />
            </el-icon>
          </div>
          <h2 ref="resultHeading" tabindex="-1">{{ result.title }}</h2>
          <p>{{ result.detail }}</p>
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
              :class="isLogin ? 'face-primary-cta' : 'face-secondary-btn'"
              :disabled="retrySeconds > 0"
              @click="reset"
            >
              重新开始核验
            </el-button>
            <el-button
              v-if="isLogin"
              size="large"
              class="face-secondary-btn"
              @click="passwordLogin"
            >
              使用密码登录
            </el-button>
          </div>
        </div>
      </section>
    </main>
  </div>
</template>

<script setup>
import { computed, ref, watch, nextTick } from 'vue'
import {
  ArrowLeft,
  User,
  UserFilled,
  Lock,
  Clock,
  Sunny,
  View,
  InfoFilled,
  CircleCheck,
  CircleCheckFilled,
  WarningFilled,
  Key as ShieldIcon,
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

const steps = computed(() =>
  isLogin.value
    ? ['输入系统账号', '光学活体采集', '核验并登录']
    : ['复验密码与同意', '光学活体采集', '预览并确认提交'],
)

const descriptions = computed(() =>
  isLogin.value
    ? ['仅比对当前账号模板', '正脸对齐 · 微转头 · 回正', '沿用原有权限与会话']
    : ['确认说明并核实本人', '姿态到位后自动采帧', '核对清晰后再提交'],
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

const stepLabel = computed(
  () =>
    ({
      account: '核验前准备',
      consent: '知情同意与密码复验',
      loading: '读取本人状态',
      camera: '实时光学引导采集',
      confirm: '采集画面确认',
      submitting: '特征核验中',
      success: '操作完成',
      error: '请确认后续操作',
    })[step.value],
)

const resultHeading = ref(null)
watch(step, async (s) => {
  if (['success', 'error'].includes(s)) {
    await nextTick()
    resultHeading.value?.focus()
  }
})
</script>
