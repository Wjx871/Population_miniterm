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

    <!-- 背景图片(作为fallback)与遮罩层 -->
    <div class="tech-bg"></div>
    <div class="tech-overlay"></div>
    <div class="card-safe-overlay"></div>

    <div class="login-main">
      <!-- 左侧：系统介绍与功能网格 -->
      <div class="login-left">
        <div class="left-content fade-in">
          <div class="brand-header">
            <div class="brand-signature">
              <BrandMark :size="60" />
              <span>{{ BRAND.latin }}</span>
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
              <div class="feature-desc">统一管理人口基础信息</div>
            </div>
            <div class="feature-card delay-2">
              <el-icon class="feature-icon"><HomeFilled /></el-icon>
              <div class="feature-title">户口管理</div>
              <div class="feature-desc">户籍信息全流程管理</div>
            </div>
            <div class="feature-card delay-3">
              <el-icon class="feature-icon"><Switch /></el-icon>
              <div class="feature-title">迁入迁出管理</div>
              <div class="feature-desc">人口流动动态管理</div>
            </div>
            <div class="feature-card delay-4">
              <el-icon class="feature-icon"><Postcard /></el-icon>
              <div class="feature-title">证件管理</div>
              <div class="feature-desc">证件信息集中管理</div>
            </div>
            <div class="feature-card delay-5">
              <el-icon class="feature-icon"><TrendCharts /></el-icon>
              <div class="feature-title">数据统计分析</div>
              <div class="feature-desc">多维数据分析与可视化</div>
            </div>
            <div class="feature-card delay-6">
              <el-icon class="feature-icon"><Setting /></el-icon>
              <div class="feature-title">系统管理</div>
              <div class="feature-desc">系统设置与权限分配</div>
            </div>
          </div>
        </div>
      </div>

      <!-- 右侧：精工认证卡片 -->
      <div class="login-right">
        <div class="login-card fade-in-up">
          <div class="card-brand-row">
            <BrandMark :size="44" />
            <div class="card-brand-text">
              <h2>系统身份登录</h2>
              <p>{{ authMode === 'password' ? '使用账号密码进入人口治理平台' : '基于 1:1 活体核验快速登录本人账号' }}</p>
            </div>
          </div>

          <!-- 登录方式分段切换 -->
          <div class="auth-mode-switch" role="tablist" aria-label="登录方式">
            <button
              type="button"
              role="tab"
              :aria-selected="authMode === 'password'"
              class="auth-mode-tab"
              :class="{ active: authMode === 'password' }"
              @click="authMode = 'password'"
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
              @click="authMode = 'face'"
            >
              <el-icon><Camera /></el-icon>
              <span>人脸核验</span>
            </button>
          </div>

          <!-- 账号密码表单 -->
          <div v-if="authMode === 'password'" class="auth-panel-body" role="tabpanel">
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
                  placeholder="系统账号"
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
                <button type="button" class="face-quick-link" @click="goFaceLogin">
                  <span>直接人脸登录</span>
                  <el-icon><ArrowRight /></el-icon>
                </button>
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

          <!-- 人脸核验前置入口面板 -->
          <form v-else class="auth-panel-body face-entry-panel" role="tabpanel" @submit.prevent="goFaceLogin">
            <div class="face-entry-stage" aria-hidden="true">
              <div class="face-entry-reticle">
                <svg viewBox="0 0 88 88" width="76" height="76" fill="none">
                  <path d="M16 30V20a4 4 0 0 1 4-4h10M58 16h10a4 4 0 0 1 4 4v10M72 58v10a4 4 0 0 1-4 4H58M30 72H20a4 4 0 0 1-4-4V58" stroke="#4ED2BC" stroke-width="2.4" stroke-linecap="round" />
                  <ellipse cx="44" cy="44" rx="22" ry="26" stroke="#8FAEC2" stroke-opacity="0.45" stroke-width="1.5" stroke-dasharray="4 4" />
                  <circle cx="44" cy="39" r="9.5" stroke="#E6F4F3" stroke-width="2" />
                  <path d="M31.5 57.5c2.5-5.2 6.8-7.5 12.5-7.5s10 2.3 12.5 7.5" stroke="#E6F4F3" stroke-width="2" stroke-linecap="round" />
                </svg>
              </div>
              <div class="face-entry-meta">
                <b>光学活体 1:1 核验</b>
                <span>正脸对齐 · 微转头 · 回正，约 5 秒完成</span>
              </div>
            </div>

            <div class="face-entry-field">
              <label for="login-face-username">已登记的系统账号</label>
              <el-input
                id="login-face-username"
                v-model="loginForm.username"
                size="large"
                placeholder="请输入系统账号（选填，也可下一步填写）"
                autocomplete="username"
                clearable
              >
                <template #prefix>
                  <el-icon><User /></el-icon>
                </template>
              </el-input>
            </div>

            <ul class="face-entry-checklist" aria-label="核验前准备">
              <li><i aria-hidden="true"></i>光线均匀</li>
              <li><i aria-hidden="true"></i>单人正视镜头</li>
              <li><i aria-hidden="true"></i>原密码始终可用</li>
            </ul>

            <el-button
              native-type="submit"
              type="primary"
              size="large"
              class="face-start-button"
            >
              <el-icon><Camera /></el-icon>
              <span>进入人脸核验</span>
            </el-button>
          </form>

          <div class="mock-tip">
            <el-icon><CircleCheck /></el-icon>
            <span>测试账号: admin / 123456</span>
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
import { ref, reactive, onMounted } from 'vue';
import { useRouter, useRoute } from 'vue-router';
import {
  User, Lock, Warning, HomeFilled, Switch, Postcard, TrendCharts, CircleCheck, Setting, Camera, ArrowRight
} from '@element-plus/icons-vue';
import { ElMessage } from 'element-plus';
import { useUserStore } from '../stores/user';
import { resolveLandingPath } from '../utils/routeAccess';
import BrandMark from '../components/BrandMark.vue';
import { BRAND } from '../constants/brand.js';

const router = useRouter();
const route = useRoute();
const userStore = useUserStore();
const loginFormRef = ref(null);
const loading = ref(false);
const errorMessage = ref('');
const rememberMe = ref(false);
const authMode = ref('password');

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
  const savedUsername = typeof route.query.username === 'string' ? route.query.username : localStorage.getItem('saved_username');
  if (savedUsername) {
    loginForm.username = savedUsername;
    rememberMe.value = true;
  }
});

const goFaceLogin = () => {
  const trimmed = loginForm.username.trim();
  router.push({
    path: '/face/login',
    query: {
      ...(trimmed ? { username: trimmed } : {}),
      ...(typeof route.query.redirect === 'string' ? { redirect: route.query.redirect } : {})
    }
  });
};

const handleLoginSubmit = () => {
  if (!loginFormRef.value) return;

  loginFormRef.value.validate(async (valid) => {
    if (!valid) return;

    loading.value = true;
    errorMessage.value = '';

    try {
      await userStore.login({
        username: loginForm.username,
        password: loginForm.password,
      });

      if (rememberMe.value) {
        localStorage.setItem('saved_username', loginForm.username);
      } else {
        localStorage.removeItem('saved_username');
      }

      ElMessage.success({ message: '登录成功', duration: 1500 });
      const redirect = route.query.redirect;
      if (redirect && typeof redirect === 'string' && redirect.startsWith('/') && !redirect.startsWith('//') && redirect !== '/login') {
        router.replace(redirect);
      } else {
        const landing = resolveLandingPath(
          userStore.permissions,
          userStore.permissionLevel,
          router.getRoutes()
        );
        router.replace(landing);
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
}

/* 视频背景层 */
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

/* 全屏背景图与遮罩 */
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
    radial-gradient(circle at 22% 30%, rgba(78, 210, 188, 0.12), transparent 36%),
    linear-gradient(135deg, rgba(16, 45, 64, 0.42) 0%, rgba(9, 23, 38, 0.62) 100%);
  z-index: 2;
}
.card-safe-overlay {
  position: absolute;
  inset: 0;
  background:
    linear-gradient(90deg, transparent 0%, rgba(9, 23, 38, 0.14) 50%, rgba(9, 23, 38, 0.44) 100%);
  z-index: 3;
  pointer-events: none;
}

/* 主容器 */
.login-main {
  flex: 1;
  display: flex;
  position: relative;
  z-index: 10;
  width: 100%;
  max-width: 1300px;
  margin: 0 auto;
}

/* ================= 左侧：文本区 ================= */
.login-left {
  flex: 5.5;
  display: flex;
  flex-direction: column;
  justify-content: center;
  padding: 0 40px 0 60px;
  color: #ffffff;
}
.left-content {
  max-width: 720px;
}

.brand-header {
  margin-bottom: 24px;
}
.brand-signature {
  display: flex;
  align-items: center;
  gap: 16px;
  margin-bottom: 20px;
}
.brand-signature span {
  color: #63d8c3;
  font-size: 15px;
  font-weight: 600;
  letter-spacing: 2.4px;
}
.brand-product-name {
  font-size: 24px;
  font-weight: 400;
  letter-spacing: 1px;
  margin-left: 16px;
  white-space: nowrap;
}
.brand-title-cn {
  font-size: 40px;
  font-weight: 650;
  letter-spacing: 2.5px;
  margin: 0 0 10px 0;
  color: #ffffff;
}
.brand-title-en {
  font-size: 14px;
  font-family: var(--font-system);
  color: rgba(255, 255, 255, 0.72);
  letter-spacing: 1.5px;
  margin: 0 0 16px 0;
}
.sub-title-line {
  width: 48px;
  height: 3px;
  background-color: #4ed2bc;
  border-radius: 2px;
}

.sub-title-wrapper {
  margin-bottom: 36px;
}
.sub-title-wrapper h2 {
  font-size: 20px;
  font-weight: 500;
  letter-spacing: 1.6px;
  margin: 0;
  color: #ffffff;
}

.feature-grid {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 16px;
  max-width: 660px;
}
.feature-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 20px 16px;
  background: rgba(11, 28, 44, 0.66);
  border: 1px solid rgba(255, 255, 255, 0.12);
  border-radius: 10px;
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  transition: background-color 0.2s ease, border-color 0.2s ease, transform 0.2s ease;
  text-align: center;
}
.feature-card:hover {
  background: rgba(14, 36, 56, 0.82);
  border-color: rgba(99, 216, 195, 0.42);
  transform: translateY(-2px);
}
.feature-icon {
  font-size: 24px;
  color: #63d8c3;
  margin-bottom: 10px;
}
.feature-title {
  font-size: 14px;
  font-weight: 600;
  color: #ffffff;
  margin-bottom: 4px;
  letter-spacing: 0.4px;
}
.feature-desc {
  font-size: 11px;
  color: rgba(255, 255, 255, 0.64);
  line-height: 1.45;
}

/* ================= 右侧：精工认证卡片 ================= */
.login-right {
  flex: 4.5;
  display: flex;
  justify-content: center;
  align-items: center;
  padding-right: 40px;
}

.login-card {
  width: 100%;
  max-width: 428px;
  background: #ffffff;
  padding: 32px 32px 26px;
  border-radius: 16px;
  border: 1px solid rgba(16, 45, 64, 0.1);
  box-shadow: 0 24px 60px rgba(4, 15, 26, 0.42);
}

.card-brand-row {
  display: flex;
  align-items: center;
  gap: 14px;
  margin-bottom: 24px;
}
.card-brand-text h2 {
  font-size: 21px;
  color: #0f2438;
  margin: 0 0 4px 0;
  font-weight: 600;
  letter-spacing: 0.4px;
}
.card-brand-text p {
  font-size: 12.5px;
  color: #5b7082;
  margin: 0;
  line-height: 1.45;
}

/* 登录方式分段切换 */
.auth-mode-switch {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 4px;
  padding: 4px;
  background: #f1f5f8;
  border: 1px solid #e1e9ef;
  border-radius: 10px;
  margin-bottom: 24px;
}
.auth-mode-tab {
  height: 38px;
  border: 0;
  border-radius: 7px;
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
  transition: background-color 0.18s ease, color 0.18s ease, box-shadow 0.18s ease;
}
.auth-mode-tab:hover {
  color: #102d40;
}
.auth-mode-tab.active {
  background: #ffffff;
  color: #102d40;
  font-weight: 600;
  box-shadow: 0 2px 8px rgba(16, 45, 64, 0.08);
}
.auth-mode-tab:focus-visible {
  outline: 2px solid #168f82;
  outline-offset: 2px;
}

.auth-panel-body {
  min-height: 292px;
  display: flex;
  flex-direction: column;
  justify-content: flex-start;
}

/* 错误提示 */
.error-alert {
  display: flex;
  align-items: center;
  gap: 8px;
  background-color: #fef2f2;
  border: 1px solid #fecaca;
  color: #b91c1c;
  padding: 10px 14px;
  border-radius: 8px;
  margin-bottom: 16px;
  font-size: 13px;
}

:deep(.el-input__wrapper) {
  padding: 6px 14px;
  border-radius: 8px;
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
  margin: -4px 0 20px;
}

.face-quick-link {
  border: 0;
  background: transparent;
  padding: 4px 2px;
  color: #127369;
  font-family: inherit;
  font-size: 13px;
  font-weight: 500;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  cursor: pointer;
  transition: color 0.18s ease;
}
.face-quick-link:hover {
  color: #0d5850;
}
.face-quick-link:focus-visible {
  outline: 2px solid #168f82;
  outline-offset: 2px;
  border-radius: 4px;
}

.submit-form-item {
  margin-bottom: 0;
}

.login-button {
  width: 100%;
  height: 44px;
  font-size: 15px;
  letter-spacing: 5px;
  font-weight: 600;
  background-color: #102d40;
  border-color: #102d40;
  border-radius: 8px;
}
.login-button:hover {
  background-color: #183f58;
  border-color: #183f58;
}

/* 人脸核验前置入口面板 */
.face-entry-panel {
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.face-entry-stage {
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 14px 16px;
  border-radius: 12px;
  background: linear-gradient(135deg, #0d2336 0%, #14354c 100%);
  border: 1px solid #1f4863;
  color: #f0f8f8;
}
.face-entry-reticle {
  width: 68px;
  height: 68px;
  flex: none;
  display: grid;
  place-items: center;
  border-radius: 10px;
  background: rgba(6, 17, 27, 0.55);
  border: 1px solid rgba(99, 216, 195, 0.24);
}
.face-entry-reticle svg {
  width: 60px;
  height: 60px;
}
.face-entry-meta {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.face-entry-meta b {
  font-size: 14.5px;
  font-weight: 600;
  color: #ffffff;
}
.face-entry-meta span {
  font-size: 12px;
  color: #a9c5d3;
  line-height: 1.5;
}

.face-entry-field {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.face-entry-field label {
  font-size: 12.5px;
  font-weight: 600;
  color: #274054;
}

.face-entry-checklist {
  list-style: none;
  padding: 0;
  margin: 0;
  display: flex;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  color: #546b7c;
}
.face-entry-checklist li {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.face-entry-checklist i {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #168f82;
}

.face-start-button {
  width: 100%;
  height: 44px;
  font-size: 15px;
  font-weight: 600;
  letter-spacing: 0.5px;
  background-color: #137a70;
  border-color: #137a70;
  border-radius: 8px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
}
.face-start-button:hover {
  background-color: #0f675e;
  border-color: #0f675e;
}

.mock-tip {
  margin-top: 22px;
  padding-top: 16px;
  border-top: 1px solid #e7edf2;
  color: #64748b;
  font-size: 12.5px;
  display: flex;
  align-items: center;
  gap: 6px;
}

/* ================= 底部区域 ================= */
.login-footer {
  height: 48px;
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

.fade-in { animation: fadeIn 0.5s ease forwards; }
.fade-in-up { animation: fadeInUp 0.35s ease forwards; opacity: 0; transform: translateY(8px); }
@keyframes fadeIn { from { opacity: 0; } to { opacity: 1; } }
@keyframes fadeInUp { to { opacity: 1; transform: translateY(0); } }
.delay-1 { animation: fadeIn 0.35s ease 0.06s forwards; opacity: 0; }
.delay-2 { animation: fadeIn 0.35s ease 0.1s forwards; opacity: 0; }
.delay-3 { animation: fadeIn 0.35s ease 0.14s forwards; opacity: 0; }
.delay-4 { animation: fadeIn 0.35s ease 0.18s forwards; opacity: 0; }
.delay-5 { animation: fadeIn 0.35s ease 0.22s forwards; opacity: 0; }
.delay-6 { animation: fadeIn 0.35s ease 0.26s forwards; opacity: 0; }

@media (max-width: 1024px) {
  .login-left { display: none; }
  .login-right { flex: 1; padding: 0 20px; }
  .login-footer { padding: 0 20px; }
}
@media (max-width: 480px) {
  .login-card { padding: 24px 20px 20px; }
  .face-entry-checklist { flex-wrap: wrap; justify-content: flex-start; gap: 10px 16px; }
}
@media (prefers-reduced-motion: reduce) {
  .login-wrapper * {
    animation-duration: 0.01ms !important;
    transition: none !important;
  }
}
</style>
