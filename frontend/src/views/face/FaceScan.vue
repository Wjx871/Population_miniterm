<template>
  <div class="face-shell">
    <header class="face-topbar">
      <div class="face-brand">
        <BrandMark :size="34" /><span>邑循 <small>YIXUN</small></span>
      </div>
      <el-button text @click="isLogin ? passwordLogin() : manage()"
        ><el-icon><ArrowLeft /></el-icon>{{ isLogin ? '返回密码登录' : '返回安全设置' }}</el-button
      >
    </header>
    <div v-if="faceSyntheticEnabled" class="face-demo-banner" role="note">
      本地联调模式 · 合成画面和账号连接隔离后端，仅验证页面与接口，不代表真人身份核验。
    </div>
    <main class="face-workspace">
      <aside class="face-intro">
        <span class="face-eyebrow">ACCOUNT SECURITY</span>
        <h1>{{ title }}</h1>
        <p>
          {{
            isLogin
              ? '输入账号，跟随提示轻轻转头。完成后自动提交验证。'
              : '先验证当前密码，再采集人脸。采集完成后，由你确认提交。'
          }}
        </p>
        <ol class="face-step-list">
          <li
            v-for="(item, i) in steps"
            :key="item"
            :class="{ active: activeStep === i, done: activeStep > i }"
          >
            <span>{{ activeStep > i ? '✓' : i + 1 }}</span>
            <div>
              <b>{{ item }}</b
              ><small>{{ descriptions[i] }}</small>
            </div>
          </li>
        </ol>
        <div class="face-privacy-note">
          <el-icon><Lock /></el-icon>
          <p>人脸登录可自愿开启。原密码登录始终可用，采集画面仅暂存在浏览器内存。</p>
        </div>
        <el-button v-if="isLogin" class="face-password-button" @click="passwordLogin"
          >改用账号密码登录</el-button
        >
      </aside>
      <section class="face-panel" aria-label="人脸操作">
        <div class="face-panel-heading">
          <span>{{ stepLabel }}</span
          ><el-tag
            v-if="['camera', 'confirm'].includes(step)"
            :type="remaining < 25 ? 'danger' : 'info'"
            round
            >{{ remaining }} 秒内完成</el-tag
          ><span v-else class="face-mini-label">{{ isLogin ? '仅核验此账号' : '仅管理本人' }}</span>
        </div>
        <div v-if="step === 'loading'" class="face-loading" role="status">
          <el-icon class="is-loading"><Loading /></el-icon>
          <h2>正在读取本人状态</h2>
          <p>请稍候…</p>
        </div>
        <form v-else-if="step === 'account'" class="face-form" @submit.prevent="start">
          <div class="face-symbol">
            <el-icon><User /></el-icon>
          </div>
          <h2>使用人脸登录</h2>
          <p class="face-muted">请填写已有人脸登记的系统账号。</p>
          <label for="face-account">系统账号</label
          ><el-input
            id="face-account"
            v-model="username"
            size="large"
            autocomplete="username"
            placeholder="请输入系统账号"
            maxlength="50"
            :disabled="busy"
            clearable
          />
          <p v-if="inlineError" class="face-inline-error" role="alert">{{ inlineError }}</p>
          <el-button
            native-type="submit"
            type="primary"
            size="large"
            :loading="busy"
            :disabled="!username.trim() || retrySeconds > 0"
            >{{ retrySeconds ? retrySeconds + ' 秒后重试' : '开始人脸验证' }}</el-button
          >
          <p class="face-form-footnote">开始后会请求摄像头权限，请确保只有本人入镜。</p>
        </form>
        <form v-else-if="step === 'consent'" class="face-form" @submit.prevent="start">
          <h2>确认用途并验证身份</h2>
          <p class="face-muted">
            {{
              purpose === 'UPDATE'
                ? '更新成功前，现有人脸信息继续有效。'
                : '验证密码不会立即开启人脸登录。'
            }}
          </p>
          <div class="face-consent">
            <b>人脸信息处理说明</b>
            <p>{{ status?.consent?.text }}</p>
            <small>版本：{{ status?.consent?.version }}</small>
          </div>
          <el-checkbox v-model="accepted" class="face-checkbox" :disabled="busy"
            >我已阅读并自愿同意上述说明</el-checkbox
          ><label for="face-password">当前账号密码</label
          ><el-input
            id="face-password"
            v-model="password"
            type="password"
            size="large"
            show-password
            autocomplete="current-password"
            placeholder="请输入当前密码"
            :disabled="busy"
          />
          <p v-if="inlineError" class="face-inline-error" role="alert">{{ inlineError }}</p>
          <el-button
            native-type="submit"
            type="primary"
            size="large"
            :loading="busy"
            :disabled="!accepted || !password || retrySeconds > 0"
            >{{ retrySeconds ? retrySeconds + ' 秒后重试' : '验证密码并开始采集' }}</el-button
          ><el-button text @click="cancel">暂不开启，返回管理</el-button>
        </form>
        <div v-else-if="step === 'camera'" class="face-camera">
          <div class="face-viewfinder" :class="{ aligned: stable > 0, preparing: !ready }">
            <video v-show="!faceSyntheticEnabled" ref="video" autoplay playsinline muted aria-label="本人摄像头预览"></video>
            <canvas v-if="faceSyntheticEnabled" ref="syntheticPreview" width="640" height="480" aria-label="合成帧联调预览" style="width:100%;height:100%;object-fit:cover;transform:scaleX(-1)"></canvas>
            <div class="face-oval"></div>
            <span class="face-preview-label">镜像预览</span>
            <div v-if="!ready" class="face-camera-overlay">
              <el-icon class="is-loading"><Loading /></el-icon><span>正在准备采集</span>
            </div>
            <div v-else class="face-direction">
              {{ phase === 1 ? (direction === '左' ? '←' : '→') : '◎' }}
            </div>
          </div>
          <div class="face-live-hint" aria-live="polite">
            <span class="face-live-dot" :class="{ green: stable > 0 }"></span><b>{{ hint }}</b>
          </div>
          <p class="face-direction-note">
            {{
              phase === 1
                ? '请向你自己的' + direction + '侧轻轻转头，保持片刻'
                : phase === 2
                  ? '请慢慢回正，保持面向摄像头'
                  : '请正对摄像头，不要歪头'
            }}
          </p>
          <div class="face-stage-grid">
            <div
              v-for="(label, i) in ['正脸', '微转头', '回正']"
              :key="label"
              :class="{ active: phase === i, complete: counts[i] === plan?.phases[i] }"
            >
              <span>{{ counts[i] === plan?.phases[i] ? '✓' : i + 1 }}</span
              ><b>{{ label }}</b
              ><small>{{ counts[i] }} / {{ plan?.phases[i] }}</small>
            </div>
          </div>
          <el-progress
            :percentage="Math.round((captured / (plan?.targetFrames || 1)) * 100)"
            :show-text="false"
            :stroke-width="6"
            color="#157d75"
          />
          <p class="face-form-footnote">姿态到位后自动采集，无需拍照。没到位会继续等你。</p>
          <el-button class="face-full" @click="cancel"
            >取消采集{{ isLogin ? '，使用密码登录' : '' }}</el-button
          >
        </div>
        <div v-else-if="step === 'confirm'" class="face-confirm">
          <h2>确认本次采集</h2>
          <p class="face-muted">请确认是本人，且正脸画面清晰。</p>
          <img
            class="face-confirm-image"
            :src="previewUrl"
            alt="本次采集的非镜像正脸预览，仅保存在内存中"
          />
          <div class="face-confirm-info">
            <el-icon><CircleCheck /></el-icon>三个步骤已完成 · 采集已停止
          </div>
          <p class="face-form-footnote">确认后才提交完整序列，最终结果由服务端核验。</p>
          <div class="face-button-row">
            <el-button size="large" @click="retake">重新采集</el-button
            ><el-button type="primary" size="large" :disabled="remaining <= 2" @click="submit"
              >确认并提交</el-button
            >
          </div>
          <el-button text class="face-full" @click="cancel">取消并清除本次画面</el-button>
          <p class="face-form-footnote">有效期内重新采集，无需再次输入密码。</p>
        </div>
        <div v-else-if="step === 'submitting'" class="face-result" role="status">
          <div class="face-symbol">
            <el-icon class="is-loading"><Loading /></el-icon>
          </div>
          <h2>正在{{ isLogin ? '核验身份' : '提交采集结果' }}</h2>
          <p>请稍候，本次请求只提交一次。</p>
          <el-button @click="cancel"
            >停止等待{{ isLogin ? '并返回密码登录' : '并查询结果' }}</el-button
          ><small v-if="!isLogin">停止等待不会撤销已经送达服务端的请求。</small>
        </div>
        <div v-else class="face-result" :class="{ 'is-success': step === 'success' }">
          <div class="face-symbol">
            <el-icon
              ><CircleCheckFilled v-if="step === 'success'" /><WarningFilled v-else
            /></el-icon>
          </div>
          <h2 ref="resultHeading" tabindex="-1">{{ result.title }}</h2>
          <p>{{ result.detail }}</p>
          <p v-if="retrySeconds" class="face-cooldown">请等待 {{ retrySeconds }} 秒后重试</p>
          <div class="face-result-actions">
            <el-button v-if="!isLogin" type="primary" size="large" :loading="busy" @click="manage"
              >返回管理并查看状态</el-button
            ><el-button
              v-if="step !== 'success' && !result.uncertain"
              :type="isLogin ? 'primary' : 'default'"
              size="large"
              :disabled="retrySeconds > 0"
              @click="reset"
              >重新开始</el-button
            ><el-button v-if="isLogin" size="large" @click="passwordLogin">使用密码登录</el-button>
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
  Lock,
  Loading,
  CircleCheck,
  CircleCheckFilled,
  WarningFilled,
} from '@element-plus/icons-vue'
import BrandMark from '../../components/BrandMark.vue'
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
  phase,
  counts,
  stable,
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
const steps = computed(() =>
  isLogin.value
    ? ['输入账号', '跟随采集引导', '自动验证登录']
    : ['确认说明与密码', '跟随采集引导', '预览并确认提交'],
)
const descriptions = computed(() =>
  isLogin.value
    ? ['使用已有系统账号', '正脸 · 微转头 · 回正', '沿用原有账号权限']
    : ['自愿开启，验证本人身份', '到位后自动采集', '可重拍，也可随时取消'],
)
const activeStep = computed(() =>
  step.value === 'success'
    ? 3
    : ['confirm', 'submitting'].includes(step.value)
      ? 2
      : step.value === 'camera'
        ? 1
        : 0,
)
const stepLabel = computed(
  () =>
    ({
      account: '验证前准备',
      consent: '本人身份确认',
      loading: '读取本人状态',
      camera: '实时采集',
      confirm: '采集确认',
      submitting: '处理中',
      success: '操作完成',
      error: '需要你的操作',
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
