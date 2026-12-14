<template>
  <div class="login-wrapper">
    <!-- 全屏背景视频层 -->
    <video
      class="tech-bg-video"
      autoplay
      muted
      loop
      playsinline
      poster="../assets/images/login-bg.png"
    >
      <source src="../assets/videos/login-bg.mp4" type="video/mp4" />
    </video>

    <!-- 背景图片(作为fallback)与深海遮罩层 -->
    <div class="tech-bg"></div>
    <div class="tech-overlay"></div>
    <div class="card-safe-overlay"></div>

    <div class="login-main">
      <!-- 左侧：系统介绍与功能网格 -->
      <div class="login-left">
        <div class="left-content fade-in">
          <div class="brand-header">
            <div class="brand-signature">
              <BrandMark :size="56" />
              <span class="brand-latin">{{ BRAND.latin }}</span>
            </div>
            <h1 class="brand-title-cn">
              {{ BRAND.name }}<span class="brand-product-name">{{ BRAND.product }}</span>
            </h1>
            <p class="brand-title-en">{{ BRAND.tagline }}</p>
            <div class="sub-title-line"></div>
          </div>

          <div class="sub-title-wrapper slide-in">
            <h2>连接人口信息，贯通治理流程</h2>
          </div>

          <div class="feature-grid">
            <div class="feature-card delay-1">
              <el-icon class="feature-icon"><User /></el-icon>
              <div class="feature-title">人口信息管理</div>
              <div class="feature-desc">统一管理人口基础档案与周期变更</div>
            </div>
            <div class="feature-card delay-2">
              <el-icon class="feature-icon"><HomeFilled /></el-icon>
              <div class="feature-title">户口管理</div>
              <div class="feature-desc">户籍立户、分户与家庭成员联动</div>
            </div>
            <div class="feature-card delay-3">
              <el-icon class="feature-icon"><Switch /></el-icon>
              <div class="feature-title">迁入迁出管理</div>
              <div class="feature-desc">跨区域人口流动与审批动态追踪</div>
            </div>
            <div class="feature-card delay-4">
              <el-icon class="feature-icon"><Postcard /></el-icon>
              <div class="feature-title">证件管理</div>
              <div class="feature-desc">证件申领、换补发与智能核验</div>
            </div>
            <div class="feature-card delay-5">
              <el-icon class="feature-icon"><TrendCharts /></el-icon>
              <div class="feature-title">数据统计分析</div>
              <div class="feature-desc">多维度人口结构与指标实时洞察</div>
            </div>
            <div class="feature-card delay-6">
              <el-icon class="feature-icon"><Setting /></el-icon>
              <div class="feature-title">系统与安全管理</div>
              <div class="feature-desc">分级权限、日志审计与人脸设置</div>
            </div>
          </div>
        </div>
      </div>

      <!-- 右侧：认证卡片 -->
      <div class="login-right">
        <div class="login-card-frame fade-in-up">
          <div class="login-card">
            <div class="card-brand-row">
              <BrandMark :size="40" />
              <div class="card-brand-text">
                <h2>欢迎登录</h2>
                <p>{{ authMode === 'password' ? '请使用系统账号与密码登录' : '输入已开启人脸登录的账号' }}</p>
              </div>
            </div>

            <!-- 登录方式分段切换 -->
            <div class="auth-mode-switch" role="tablist" aria-label="登录方式">
              <span
                class="auth-mode-indicator"
                :class="{ 'is-face': authMode === 'face' }"
                aria-hidden="true"
              ></span>
              <button
                type="button"
                role="tab"
                :aria-selected="authMode === 'password'"
                class="auth-mode-tab"
                :class="{ active: authMode === 'password' }"
                @click="switchMode('password')"
              >
                <el-icon><Lock /></el-icon>
                <span>账号密码</span>
              </button>
              <button
                type="button"
                role="tab"
                :aria-selected="authMode === 'face'"
                class="auth-mode-tab"
                :class="{ active: authMode === 'face' }"
                :disabled="loading"
                @click="switchMode('face')"
              >
                <el-icon><Camera /></el-icon>
                <span>人脸登录</span>
              </button>
            </div>

            <!-- 账号密码 / 人脸登录平滑切换 -->
            <transition name="auth-panel-swap" mode="out-in">
              <!-- 账号密码表单 -->
              <div v-if="authMode === 'password'" key="password" class="auth-panel-body" role="tabpanel">
                <transition name="fade">
                  <div v-if="errorMessage" class="error-alert" role="alert">
                    <el-icon class="error-icon"><Warning /></el-icon>
                    <span>{{ errorMessage }}</span>
                  </div>
                </transition>

                <el-form
                  ref="loginFormRef"
                  :model="loginForm"
                  :rules="rules"
                  size="large"
                  @keyup.enter="handleLoginSubmit"
                  class="strict-form"
                >
                  <el-form-item prop="username">
                    <el-input
                      v-model="loginForm.username"
                      placeholder="系统管理员账号"
                      autocomplete="username"
                      clearable
                    >
                      <template #prefix>
                        <el-icon><User /></el-icon>
                      </template>
                    </el-input>
                  </el-form-item>

                  <el-form-item prop="password">
                    <el-input
                      v-model="loginForm.password"
                      type="password"
                      placeholder="登录密码"
                      autocomplete="current-password"
                      show-password
                    >
                      <template #prefix>
                        <el-icon><Lock /></el-icon>
                      </template>
                    </el-input>
                  </el-form-item>

                  <div class="form-actions-area">
                    <el-checkbox v-model="rememberMe">记住账号</el-checkbox>
                  </div>

                  <el-form-item class="submit-form-item">
                    <el-button
                      type="primary"
                      :loading="loading"
                      class="login-button"
                      @click="handleLoginSubmit"
                    >
                      登 录
                    </el-button>
                  </el-form-item>
                </el-form>
              </div>

              <!-- 人脸登录入口（原地校验资格，通过后以光学虹膜转场直达实时取景器） -->
              <form
                v-else
                key="face"
                class="auth-panel-body face-entry-panel"
                :class="{ 'is-primed': Boolean(loginForm.username.trim()) }"
                role="tabpanel"
                @submit.prevent="handleFaceStart"
              >
                <div class="face-entry-hero">
                  <div class="face-entry-lens" :class="{ 'is-scanning': faceLoading }" aria-hidden="true">
                    <svg viewBox="0 0 88 88" width="60" height="60" fill="none">
                      <circle cx="44" cy="44" r="40" class="face-mini-outer" />
                      <g class="face-mini-dial">
                        <circle cx="44" cy="44" r="35" stroke="#0F8A7E" stroke-opacity="0.34" stroke-width="1.35" stroke-dasharray="3 6.2" />
                        <path d="M 44 7 A 37 37 0 0 1 76 26" stroke="#0F8A7E" stroke-width="1.8" stroke-linecap="round" />
                        <path d="M 44 81 A 37 37 0 0 1 12 62" stroke="#102D40" stroke-width="1.5" stroke-linecap="round" stroke-opacity="0.28" />
                      </g>
                      <circle cx="44" cy="44" r="26" fill="#F2F8F9" stroke="rgba(15, 36, 56, 0.14)" stroke-width="1.1" />
                      <path d="M31 35V31H35M57 35V31H53M31 53V57H35M57 53V57H53" stroke="#0F8A7E" stroke-opacity="0.55" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
                      <circle cx="44" cy="39.5" r="6.2" stroke="#102D40" stroke-width="1.75" />
                      <path d="M34.5 54.5c2-3.9 5.1-5.6 9.5-5.6s7.5 1.7 9.5 5.6" stroke="#102D40" stroke-width="1.75" stroke-linecap="round" />
                    </svg>
                  </div>
                  <div class="face-entry-copy">
                    <p class="face-entry-lead">直连镜头快速核验</p>
                    <p class="face-entry-desc">输入账号直连摄像头，按引导完成动作即可登录。</p>
                  </div>
                </div>

                <div class="face-entry-field" :class="{ 'is-error': Boolean(faceErrorMessage) }">
                  <el-input
                    id="login-face-username"
                    v-model="loginForm.username"
                    size="large"
                    placeholder="请输入已开启人脸登录的系统账号"
                    autocomplete="username"
                    aria-label="已开启人脸登录的系统账号"
                    :disabled="faceLoading"
                    clearable
                    @input="faceErrorMessage = ''"
                  >
                    <template #prefix>
                      <el-icon><User /></el-icon>
                    </template>
                  </el-input>

                  <transition name="fade">
                    <div v-if="faceErrorMessage" class="error-alert face-inline-field-alert" role="alert">
                      <el-icon class="error-icon"><Warning /></el-icon>
                      <span>{{ faceErrorMessage }}</span>
                    </div>
                  </transition>
                </div>

                <div ref="faceStartWrapRef" class="face-start-wrap">
                  <el-button
                    native-type="submit"
                    type="primary"
                    size="large"
                    class="face-start-button"
                    :loading="faceLoading"
                    :disabled="!loginForm.username.trim() || faceRetrySeconds > 0"
                  >
                    <el-icon v-if="!faceLoading"><Camera /></el-icon>
                    <span>{{ faceRetrySeconds ? `${faceRetrySeconds} 秒后可重试` : '开始人脸验证' }}</span>
                  </el-button>
                </div>
              </form>
            </transition>

            <div class="mock-tip">
              <el-icon><CircleCheck /></el-icon>
              <span v-if="authMode === 'password'">测试账号: admin / 123456</span>
              <span v-else>仅限已开启人脸登录的账号；管理员请使用密码登录</span>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- 底部统一 Footer -->
    <footer class="login-footer">
      <div class="footer-left">
        <el-icon><CircleCheck /></el-icon> 依法管理人口信息 &nbsp; 服务社会治理现代化
      </div>
      <div class="footer-right">
        {{ BRAND.name }} {{ BRAND.latin }} · 人口治理平台
      </div>
    </footer>
  </div>
</template>

<script setup>
import { ref, reactive, computed, onMounted, onBeforeUnmount } from 'vue';
import { useRouter, useRoute, onBeforeRouteLeave, onBeforeRouteUpdate } from 'vue-router';
import {
  User, Lock, Warning, HomeFilled, Switch, Postcard, TrendCharts, CircleCheck, Setting, Camera
} from '@element-plus/icons-vue';
import { ElMessage } from 'element-plus';
import { useUserStore } from '../stores/user';
import { resolveLandingPath } from '../utils/routeAccess';
import { apiRequestLoginChallenge, faceErrorText, extractRetryAfter } from '../api/face.js';
import { validateChallenge, challengeDeadline, GUIDE_CONFIG } from '../features/face/policy.js';
import { setPendingFaceLogin, clearPendingFaceLogin } from '../features/face/loginHandoff.js';
import { resolveTransitionOrigin, runOpticalIrisNavigation } from '../features/face/faceTransition.js';
import BrandMark from '../components/BrandMark.vue';
import { BRAND } from '../constants/brand.js';

const router = useRouter();
const route = useRoute();
const userStore = useUserStore();
const loginFormRef = ref(null);
const faceStartWrapRef = ref(null);
const loading = ref(false);
const errorMessage = ref('');
const rememberMe = ref(false);
const authMode = ref('password');
const faceLoading = ref(false);
const faceErrorMessage = ref('');
const faceRetryAt = ref(0);
const faceNow = ref(performance.now());
const faceRetrySeconds = computed(() => Math.max(0, Math.ceil((faceRetryAt.value - faceNow.value) / 1000)));
let faceAttempt = null;
let leaving = false;

function cancelFace() {
  const attempt = faceAttempt;
  faceAttempt = null;
  faceLoading.value = false;
  if (attempt?.challenge) clearPendingFaceLogin(attempt.challenge);
  attempt?.controller.abort();
}

function switchMode(mode) {
  if (loading.value || authMode.value === mode) return;
  cancelFace();
  faceErrorMessage.value = '';
  authMode.value = mode;
}

onBeforeRouteUpdate(cancelFace);
onBeforeRouteLeave((to) => {
  if (to.fullPath !== faceAttempt?.destination) cancelFace();
});
let faceTimer = null;

const loginForm = reactive({
  username: '',
  password: '',
});

const rules = {
  username: [
    { required: true, message: '请输入账号', trigger: 'blur' }
  ],
  password: [
    { required: true, message: '请输入密码', trigger: 'blur' }
  ],
};

onMounted(() => {
  clearPendingFaceLogin();
  const savedUsername = typeof route.query.username === 'string' ? route.query.username : localStorage.getItem('saved_username');
  if (savedUsername) {
    loginForm.username = savedUsername;
    rememberMe.value = true;
  }
  faceTimer = setInterval(() => {
    faceNow.value = performance.now();
  }, 250);
});

onBeforeUnmount(() => {
  leaving = true;
  // The destination consumes this handoff on mount, after Login unmounts.
  if (route.fullPath !== faceAttempt?.destination) cancelFace();
  clearInterval(faceTimer);
});

const handleFaceStart = async () => {
  if (authMode.value !== 'face' || loading.value || leaving) return;
  const trimmed = loginForm.username.trim();
  if (!trimmed) {
    faceErrorMessage.value = '请输入系统账号';
    return;
  }
  if (faceLoading.value || faceRetrySeconds.value) return;
  faceLoading.value = true;
  faceErrorMessage.value = '';
  const attempt = { controller: new AbortController() };
  faceAttempt = attempt;
  const current = () => faceAttempt === attempt && !leaving && authMode.value === 'face';
  try {
    const ch = await apiRequestLoginChallenge(trimmed, { signal: attempt.controller.signal });
    if (!current()) return;
    validateChallenge(ch, 'LOGIN');
    if (challengeDeadline(ch) - performance.now() <= GUIDE_CONFIG.submitReserveMs) {
      throw new Error('EXPIRED');
    }
    const origin = resolveTransitionOrigin({ currentTarget: faceStartWrapRef.value });
    await runOpticalIrisNavigation(
      async () => {
        if (!current()) return;
        const target = {
          path: '/face/login',
          query: {
            username: trimmed,
            ...(typeof route.query.redirect === 'string' ? { redirect: route.query.redirect } : {}),
          },
        };
        attempt.destination = router.resolve(target).fullPath;
        attempt.challenge = ch;
        setPendingFaceLogin(trimmed, ch);
        // A lazy route can still be loading when the user changes tabs.
        const removeGuard = router.beforeResolve(to => to.fullPath !== attempt.destination || current());
        try {
          if (current()) await router.push(target);
        } finally {
          removeGuard();
          if (route.fullPath !== attempt.destination) clearPendingFaceLogin(ch);
        }
      },
      { theme: 'to-studio', origin, signal: attempt.controller.signal },
    );
  } catch (error) {
    if (!current() || error?.name === 'AbortError') return;
    const wait = extractRetryAfter(error);
    if (wait > 0) faceRetryAt.value = performance.now() + wait * 1000;
    faceErrorMessage.value =
      error?.message === 'EXPIRED'
        ? '本次验证已过期，请重试。'
        : error?.message === 'INVALID_CAPTURE_POLICY' || error?.message === 'INVALID_CHALLENGE_RESPONSE'
          ? '采集参数异常，请稍后重试或使用密码登录。'
          : faceErrorText(error);
  } finally {
    if (faceAttempt === attempt) {
      faceAttempt = null;
      faceLoading.value = false;
    }
  }
};

const handleLoginSubmit = () => {
  if (!loginFormRef.value || authMode.value !== 'password' || loading.value || leaving) return;
  loading.value = true;

  loginFormRef.value.validate(async (valid) => {
    if (!valid || leaving) {
      loading.value = false;
      return;
    }
    errorMessage.value = '';

    try {
      await userStore.login({
        username: loginForm.username,
        password: loginForm.password,
      });

      if (leaving) return;
      if (rememberMe.value) {
        localStorage.setItem('saved_username', loginForm.username);
      } else {
        localStorage.removeItem('saved_username');
      }

      ElMessage.success({ message: '登录成功', duration: 1500 });
      const redirect = route.query.redirect;
      if (redirect && typeof redirect === 'string' && redirect.startsWith('/') && !redirect.startsWith('//') && redirect !== '/login') {
        await router.replace(redirect);
      } else {
        const landing = resolveLandingPath(
          userStore.permissions,
          userStore.permissionLevel,
          router.getRoutes()
        );
        await router.replace(landing);
      }
    } catch (error) {
      errorMessage.value = error.message || '账号或密码验证失败';
    } finally {
      loading.value = false;
    }
  });
};
</script>

<style scoped>
.login-wrapper {
  width: 100vw;
  height: 100vh;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  position: relative;
  background: #061019;
}

.tech-bg-video {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  z-index: 1;
  transform-origin: top left;
  transform: scale(1.12);
}

.tech-bg {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  background-image: url('../assets/images/login-bg.png');
  background-size: cover;
  background-position: center;
  z-index: 0;
}

.tech-overlay {
  position: absolute;
  inset: 0;
  background:
    radial-gradient(ellipse 56% 52% at 20% 24%, rgba(78, 210, 188, 0.12), transparent 56%),
    linear-gradient(135deg, rgba(8, 22, 35, 0.56) 0%, rgba(6, 16, 26, 0.78) 100%);
  z-index: 2;
}

.card-safe-overlay {
  position: absolute;
  inset: 0;
  background: linear-gradient(90deg, rgba(6, 16, 26, 0.16) 0%, rgba(6, 16, 26, 0.24) 52%, rgba(5, 14, 23, 0.52) 100%);
  z-index: 3;
  pointer-events: none;
}

.login-main {
  flex: 1;
  display: flex;
  position: relative;
  z-index: 10;
  width: 100%;
  max-width: 1320px;
  margin: 0 auto;
}

/* ================= 左侧 ================= */
.login-left {
  flex: 5.6;
  display: flex;
  flex-direction: column;
  justify-content: center;
  padding: 0 36px 0 56px;
  color: #ffffff;
}

.left-content {
  max-width: 680px;
}

.brand-header {
  margin-bottom: 22px;
}

.brand-signature {
  display: flex;
  align-items: center;
  gap: 14px;
  margin-bottom: 18px;
}

.brand-latin {
  color: #63d8c3;
  font-size: 14.5px;
  font-weight: 600;
  letter-spacing: 2.6px;
}

.brand-product-name {
  font-size: 24px;
  font-weight: 400;
  letter-spacing: 1px;
  margin-left: 14px;
  white-space: nowrap;
  color: rgba(235, 245, 250, 0.92);
}

.brand-title-cn {
  font-size: 40px;
  font-weight: 650;
  letter-spacing: 2px;
  margin: 0 0 8px 0;
  color: #ffffff;
}

.brand-title-en {
  font-size: 13.5px;
  font-family: var(--font-system);
  color: rgba(214, 230, 240, 0.72);
  letter-spacing: 1.4px;
  margin: 0 0 16px 0;
}

.sub-title-line {
  width: 48px;
  height: 3px;
  background: #4ed2bc;
  border-radius: 2px;
}

.sub-title-wrapper {
  margin-bottom: 28px;
}

.sub-title-wrapper h2 {
  font-size: 19px;
  font-weight: 500;
  letter-spacing: 1.4px;
  margin: 0;
  color: rgba(242, 249, 252, 0.94);
}

.feature-grid {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 14px;
  max-width: 650px;
}

.feature-card {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  padding: 18px 16px;
  background: rgba(10, 25, 39, 0.56);
  border: 1px solid rgba(164, 208, 226, 0.14);
  border-radius: 12px;
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  transition: background-color 0.2s ease, border-color 0.2s ease, transform 0.2s ease;
  text-align: left;
}

.feature-card:hover {
  background: rgba(14, 34, 52, 0.76);
  border-color: rgba(78, 210, 188, 0.4);
  transform: translateY(-2px);
}

.feature-icon {
  font-size: 21px;
  color: #5cdbc6;
  margin-bottom: 10px;
}

.feature-title {
  font-size: 13.5px;
  font-weight: 600;
  color: #ffffff;
  margin-bottom: 4px;
  letter-spacing: 0.3px;
}

.feature-desc {
  font-size: 11.5px;
  color: rgba(206, 224, 236, 0.66);
  line-height: 1.5;
}

/* ================= 右侧：认证卡片 ================= */
.login-right {
  flex: 4.4;
  display: flex;
  justify-content: center;
  align-items: center;
  padding-right: 40px;
}

.login-card-frame {
  width: 100%;
  max-width: 428px;
  padding: 1px;
  border-radius: 19px;
  background: linear-gradient(155deg, rgba(164, 214, 232, 0.28) 0%, rgba(16, 45, 64, 0.32) 100%);
  box-shadow: 0 28px 72px rgba(3, 12, 22, 0.52);
}

.login-card {
  width: 100%;
  background: #ffffff;
  padding: 30px 30px 22px;
  border-radius: 18px;
}

.card-brand-row {
  display: flex;
  align-items: center;
  gap: 13px;
  margin-bottom: 22px;
}

.card-brand-text h2 {
  font-size: 21px;
  color: #0f2438;
  margin: 0 0 3px 0;
  font-weight: 600;
  letter-spacing: 0.3px;
}

.card-brand-text p {
  font-size: 12.5px;
  color: #5b7082;
  margin: 0;
  line-height: 1.45;
}

/* 登录方式滑动分段切换 */
.auth-mode-switch {
  position: relative;
  display: grid;
  grid-template-columns: 1fr 1fr;
  padding: 4px;
  background: #eff4f7;
  border: 1px solid #dfeaf0;
  border-radius: 11px;
  margin-bottom: 24px;
}

.auth-mode-indicator {
  position: absolute;
  top: 4px;
  bottom: 4px;
  left: 4px;
  width: calc(50% - 4px);
  border-radius: 8px;
  background: #ffffff;
  box-shadow: 0 2px 10px rgba(16, 45, 64, 0.09);
  transition: transform 0.24s cubic-bezier(0.22, 1, 0.36, 1);
  pointer-events: none;
}

.auth-mode-indicator.is-face {
  transform: translateX(100%);
}

.auth-mode-tab {
  position: relative;
  z-index: 1;
  height: 38px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: #526778;
  font-family: inherit;
  font-size: 13.5px;
  font-weight: 500;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  cursor: pointer;
  transition: color 0.18s ease;
}

.auth-mode-tab:hover {
  color: #102d40;
}

.auth-mode-tab.active {
  color: #0f2438;
  font-weight: 600;
}

.auth-mode-tab:focus-visible {
  outline: 2px solid #137a70;
  outline-offset: 2px;
}

.auth-panel-body {
  min-height: 238px;
  display: flex;
  flex-direction: column;
  justify-content: flex-start;
}

.error-alert {
  display: flex;
  align-items: center;
  gap: 8px;
  background-color: #fef2f2;
  border: 1px solid #fecaca;
  color: #b91c1c;
  padding: 10px 14px;
  border-radius: 9px;
  margin-bottom: 14px;
  font-size: 13px;
}

:deep(.el-input__wrapper) {
  padding: 6px 14px;
  border-radius: 10px;
  transition: box-shadow 0.2s ease, background-color 0.2s ease;
}

:deep(.el-input__wrapper.is-focus) {
  box-shadow: 0 0 0 1.5px #0f8a7e inset, 0 0 0 3px rgba(15, 138, 126, 0.12) !important;
}

:deep(.el-input__inner) {
  height: 34px;
}

:deep(.el-checkbox__inner) {
  border-color: #94a3b8;
  border-width: 1.5px;
}

:deep(.el-checkbox:hover .el-checkbox__inner) {
  border-color: #137a70;
}

.form-actions-area {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin: -4px 0 22px;
}

.submit-form-item {
  margin-bottom: 0;
}

.login-button {
  width: 100%;
  height: 44px;
  font-size: 15px;
  letter-spacing: 2px;
  font-weight: 600;
  background-color: #102d40;
  border-color: #102d40;
  border-radius: 10px;
}

.login-button:hover {
  background-color: #173f58;
  border-color: #173f58;
}

/* 登录面板切换过渡 */
.auth-panel-swap-enter-active,
.auth-panel-swap-leave-active {
  transition: opacity 200ms cubic-bezier(0.22, 1, 0.36, 1), transform 200ms cubic-bezier(0.22, 1, 0.36, 1);
}

.auth-panel-swap-enter-from {
  opacity: 0;
  transform: translateY(6px);
}

.auth-panel-swap-leave-to {
  opacity: 0;
  transform: translateY(-5px);
}

/* 人脸登录 Tab — 干净无框精密微雕入口 */
.face-entry-panel {
  gap: 16px;
  justify-content: space-between;
}

.face-entry-hero {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 4px 2px 2px;
}

.face-entry-lens {
  flex: none;
  display: grid;
  place-items: center;
}

.face-mini-outer {
  stroke: rgba(15, 36, 56, 0.12);
  stroke-width: 1;
}

.face-mini-dial {
  transform-origin: 44px 44px;
  animation: loginMiniDialSpin 18s linear infinite;
}

.face-entry-lens.is-scanning .face-mini-dial {
  animation-duration: 2.2s;
}

@keyframes loginMiniDialSpin {
  to {
    transform: rotate(360deg);
  }
}

.face-entry-copy {
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.face-entry-lead {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  color: #0f2438;
}

.face-entry-desc {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.55;
  color: #51687a;
  text-wrap: pretty;
}

.face-entry-field {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.face-entry-field.is-error :deep(.el-input__wrapper) {
  box-shadow: 0 0 0 1.5px #dc2626 inset !important;
}

.face-inline-field-alert {
  margin-bottom: 0;
}

.face-start-wrap {
  width: 100%;
}

.face-start-button {
  width: 100%;
  height: 44px;
  font-size: 15px;
  font-weight: 600;
  letter-spacing: 0.5px;
  background-color: #0f8a7e;
  border-color: #0f8a7e;
  border-radius: 10px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  box-shadow: 0 6px 16px rgba(15, 36, 56, 0.12);
  transition: background-color 0.2s ease, border-color 0.2s ease, transform 0.18s ease;
}

.face-start-button:hover:not(:disabled) {
  background-color: #0b6f65;
  border-color: #0b6f65;
  transform: translateY(-1px);
}

.mock-tip {
  margin-top: 22px;
  padding-top: 14px;
  border-top: 1px solid #e7edf2;
  color: #64748b;
  font-size: 12.5px;
  display: flex;
  align-items: center;
  gap: 6px;
}

/* ================= 底部 ================= */
.login-footer {
  height: 46px;
  background: transparent;
  border-top: 1px solid rgba(255, 255, 255, 0.08);
  color: rgba(255, 255, 255, 0.64);
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 0 50px;
  font-size: 13px;
  z-index: 20;
}

.footer-left {
  display: flex;
  align-items: center;
  gap: 6px;
}

.footer-left .el-icon {
  font-size: 15px;
  color: rgba(255, 255, 255, 0.72);
}

.fade-in { animation: fadeIn 0.45s ease forwards; }
.fade-in-up { animation: fadeInUp 0.35s ease forwards; opacity: 0; transform: translateY(8px); }
@keyframes fadeIn { from { opacity: 0; } to { opacity: 1; } }
@keyframes fadeInUp { to { opacity: 1; transform: translateY(0); } }
.delay-1 { animation: fadeIn 0.35s ease 0.05s forwards; opacity: 0; }
.delay-2 { animation: fadeIn 0.35s ease 0.09s forwards; opacity: 0; }
.delay-3 { animation: fadeIn 0.35s ease 0.13s forwards; opacity: 0; }
.delay-4 { animation: fadeIn 0.35s ease 0.17s forwards; opacity: 0; }
.delay-5 { animation: fadeIn 0.35s ease 0.21s forwards; opacity: 0; }
.delay-6 { animation: fadeIn 0.35s ease 0.25s forwards; opacity: 0; }

@media (max-width: 1024px) {
  .login-left { display: none; }
  .login-right { flex: 1; padding: 0 20px; }
  .login-footer { padding: 0 20px; }
}
@media (max-width: 480px) {
  .login-card-frame { padding: 1px; border-radius: 17px; }
  .login-card { padding: 24px 20px 18px; border-radius: 16px; }
}
@media (prefers-reduced-motion: reduce) {
  .login-wrapper * {
    animation-duration: 0.01ms !important;
    transition: none !important;
  }
}
</style>
