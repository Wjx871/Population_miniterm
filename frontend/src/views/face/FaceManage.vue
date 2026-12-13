<template>
  <div class="face-manage">
    <header class="face-manage-header">
      <div>
        <span class="face-manage-kicker">
          <i aria-hidden="true"></i>个人安全中心
        </span>
        <h1>人脸登录管理</h1>
        <p>管理本人账号的人脸生物特征绑定状态，随时开启、更新或撤销。</p>
      </div>
      <el-button class="face-refresh-btn" :loading="loading" :disabled="revoking" @click="loadStatus">
        <el-icon><Refresh /></el-icon>
        <span>刷新状态</span>
      </el-button>
    </header>

    <div v-if="faceSyntheticEnabled" class="face-demo-banner" role="note">
      <el-icon><InfoFilled /></el-icon>
      <span>本地联调模式 · 合成画面与测试账号连接隔离后端，仅验证页面与接口，不代表真人身份核验。</span>
    </div>

    <div v-if="loading" class="face-manage-card">
      <el-skeleton :rows="5" animated />
    </div>

    <div v-else-if="loadError" class="face-manage-card" role="alert">
      <el-result icon="warning" title="暂无法获取本人状态" :sub-title="loadError">
        <template #extra>
          <el-button type="primary" @click="loadStatus">重新查询</el-button>
        </template>
      </el-result>
    </div>

    <template v-else-if="status">
      <el-alert
        v-if="notice"
        :title="notice"
        :type="noticeType"
        show-icon
        :closable="false"
        class="face-manage-notice"
      />

      <!-- Deep civic biometric hero overview -->
      <section class="face-hero-card" aria-label="人脸绑定状态概览">
        <div class="face-hero-top">
          <div class="face-hero-identity">
            <div class="face-hero-emblem" aria-hidden="true">
              <svg viewBox="0 0 48 48" width="28" height="28" fill="none">
                <path d="M9 17V12a3 3 0 0 1 3-3h5M31 9h5a3 3 0 0 1 3 3v5M39 31v5a3 3 0 0 1-3 3h-5M17 39h-5a3 3 0 0 1-3-3v-5" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" />
                <circle cx="24" cy="21" r="6" stroke="currentColor" stroke-width="2.2" />
                <path d="M15.5 33.5c1.8-3.8 4.8-5.5 8.5-5.5s6.7 1.7 8.5 5.5" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" />
              </svg>
            </div>
            <div>
              <span class="face-hero-account">本人账号 · {{ user.username }}</span>
              <h2>{{ stateTitle }}</h2>
              <p>{{ stateDescription }}</p>
            </div>
          </div>

          <span
            class="face-status-pill"
            :class="{
              'is-active': status.status === 'ACTIVE',
              'is-revoked': status.status === 'REVOKED',
            }"
          >
            <i aria-hidden="true"></i>
            {{
              status.status === 'ACTIVE'
                ? '已启用'
                : status.status === 'REVOKED'
                  ? '已撤销'
                  : '未登记'
            }}
          </span>
        </div>

        <div class="face-date-grid">
          <div class="face-date-item">
            <small>首次登记时间</small>
            <b class="optical-tabular">{{ formatTime(status.enrolledAt) }}</b>
          </div>
          <div class="face-date-item">
            <small>最近更新时间</small>
            <b class="optical-tabular">{{ formatTime(status.updatedAt) }}</b>
          </div>
          <div class="face-date-item">
            <small>最近撤销时间</small>
            <b class="optical-tabular">{{ formatTime(status.revokedAt) }}</b>
          </div>
        </div>

        <div class="face-hero-footer">
          <span class="face-service-state">
            <i :class="{ offline: !status.faceServiceAvailable }" aria-hidden="true"></i>
            {{
              status.faceServiceAvailable
                ? '采集与核验服务在线'
                : '采集与核验暂不可用，状态查询与撤销仍可独立执行'
            }}
          </span>
          <small class="optical-tabular">最近读取于 {{ formatTime(lastRead) }}</small>
        </div>
      </section>

      <el-alert
        v-if="restricted"
        type="warning"
        title="当前角色仅支持密码登录"
        description="最高权限管理员不开放人脸登记、更新与单因子登录。如存在本人历史遗留模板，可在下方直接清理。"
        :closable="false"
        show-icon
        class="face-manage-notice"
      />

      <section class="face-manage-actions" aria-label="人脸登记与撤销操作">
        <article v-if="!restricted" class="face-manage-card face-action-card">
          <div class="face-action-head">
            <div class="face-action-icon">
              <el-icon><Camera /></el-icon>
            </div>
            <span class="face-action-tag">光学活体采集</span>
          </div>
          <h3>
            {{
              status.status === 'ACTIVE'
                ? '更新人脸信息'
                : status.status === 'REVOKED'
                  ? '重新开启人脸登录'
                  : '开启人脸登录'
            }}
          </h3>
          <p>
            {{
              status.status === 'ACTIVE'
                ? '重新完成正脸与微转头采集并确认提交。新模板生效前，现有模板保持可用。'
                : '复验当前密码并确认说明，按取景器引导完成动作采集后启用。'
            }}
          </p>
          <div class="face-action-foot">
            <el-button
              type="primary"
              class="face-primary-cta"
              :disabled="!canCapture || revoking"
              @click="goCapture"
            >
              <span>{{ status.status === 'ACTIVE' ? '更新人脸模板' : '开始登记' }}</span>
              <el-icon><ArrowRight /></el-icon>
            </el-button>
            <small v-if="!canCapture">
              {{ !status.faceServiceAvailable ? '服务恢复后可发起采集' : '当前状态不支持采集，请刷新确认' }}
            </small>
          </div>
        </article>

        <article class="face-manage-card face-action-card">
          <div class="face-action-head">
            <div class="face-action-icon is-danger">
              <el-icon><SwitchButton /></el-icon>
            </div>
            <span class="face-action-tag">独立密码复验</span>
          </div>
          <h3>{{ restricted ? '清理本人遗留模板' : '关闭人脸登录' }}</h3>
          <p>
            立即撤销当前有效模板并阻止后续人脸登录。原账号密码与当前登录会话不受影响，全程无需摄像头。
          </p>
          <div class="face-action-foot">
            <el-button
              v-if="status.canRevoke"
              type="danger"
              plain
              class="face-revoke-trigger"
              :disabled="revoking"
              @click="openRevoke"
            >
              {{ restricted ? '清理遗留模板' : '撤销人脸登记' }}
            </el-button>
            <span v-else class="face-inactive-label">当前没有可撤销的有效模板</span>
          </div>
        </article>
      </section>

      <section class="face-manage-card face-faq" aria-label="安全与使用说明">
        <div class="face-faq-head">
          <h3>安全与使用说明</h3>
          <span>数据最小化 · 密码独立保障</span>
        </div>
        <details>
          <summary>人脸登录会替代我的原账号密码吗？</summary>
          <p>
            不会。人脸登录是自愿开启的辅助方式，你随时可以使用原账号密码登录；即使人脸服务暂不可用，也不会影响密码登录与日常业务。
          </p>
        </details>
        <details>
          <summary>采集过程中的图像会如何处理与保存？</summary>
          <p>
            采集预览与序列仅在浏览器内存中短时暂存，经本人确认后提交服务端核验。系统默认不留存原始照片或视频，仅存储加密特征模板；具体说明以登记时展示的处理条款为准。
          </p>
        </details>
        <details>
          <summary>更新或撤销时遇到超时或中断如何确认结果？</summary>
          <p>
            请先点击页面右上角「刷新状态」核对本人最新状态与更新时间。由于网络中断前请求可能已送达服务端，确认最新状态后再决定是否重新发起操作。
          </p>
        </details>
      </section>
    </template>

    <el-dialog
      v-model="dialog"
      class="face-revoke-dialog"
      title="确认撤销本人人脸登记"
      width="min(460px, calc(100vw - 32px))"
      :close-on-click-modal="false"
      :close-on-press-escape="!revoking"
      :show-close="!revoking"
      @closed="clearRevokeForm"
    >
      <p class="face-revoke-explanation">
        撤销后将无法继续使用当前人脸信息登录系统。你的账号密码与当前在线会话不受影响。
      </p>
      <form class="face-revoke-form" @submit.prevent="submitRevoke">
        <label for="revoke-password">当前账号密码</label>
        <el-input
          id="revoke-password"
          v-model="password"
          type="password"
          autocomplete="current-password"
          show-password
          size="large"
          :disabled="revoking"
          placeholder="请输入当前账号密码以确认撤销"
          class="face-revoke-input"
        />
        <p v-if="revokeError" class="face-inline-error" role="alert">{{ revokeError }}</p>
        <p v-if="retrySeconds" class="face-cooldown optical-tabular">
          触发频率保护，请等待 {{ retrySeconds }} 秒后重试
        </p>
        <div class="face-dialog-actions">
          <el-button :disabled="revoking" @click="dialog = false">保留登记</el-button>
          <el-button
            native-type="submit"
            type="danger"
            :loading="revoking"
            :disabled="!password || retrySeconds > 0"
          >
            确认撤销
          </el-button>
        </div>
      </form>
    </el-dialog>
  </div>
</template>

<script setup>
import { ref, computed, onMounted, onBeforeUnmount } from 'vue'
import { useRouter } from 'vue-router'
import { Refresh, Camera, ArrowRight, SwitchButton, InfoFilled } from '@element-plus/icons-vue'
import { useUserStore } from '../../stores/user.js'
import {
  apiGetFaceStatus,
  apiRevokeFace,
  extractFaceErrorCode,
  extractRetryAfter,
  faceErrorText,
  faceSyntheticEnabled,
} from '../../api/face.js'
import '../../features/face/face.css'

const router = useRouter(),
  user = useUserStore()
const status = ref(null),
  loading = ref(true),
  loadError = ref(''),
  lastRead = ref(null),
  dialog = ref(false),
  password = ref(''),
  revoking = ref(false),
  revokeError = ref(''),
  notice = ref(''),
  noticeType = ref('info'),
  retryUntil = ref(0),
  now = ref(Date.now())

const retrySeconds = computed(() => Math.max(0, Math.ceil((retryUntil.value - now.value) / 1000)))
const restricted = computed(() => status.value?.roleRestricted || user.roleCode === 'SYSTEM_ADMIN')
const canCapture = computed(
  () =>
    !restricted.value &&
    (status.value?.status === 'ACTIVE' ? status.value.canUpdate : status.value?.canEnroll),
)
const stateTitle = computed(() =>
  status.value?.status === 'ACTIVE'
    ? '已登记人脸信息'
    : status.value?.status === 'REVOKED'
      ? '人脸登录已关闭'
      : '尚未开启人脸登录',
)
const stateDescription = computed(() =>
  restricted.value
    ? '当前角色使用密码登录，可清理本人遗留模板。'
    : status.value?.status === 'ACTIVE'
      ? status.value.faceServiceAvailable
        ? '已开启辅助登录方式，可更新模板或随时撤销。'
        : '现有登记仍保持有效，采集与核验服务暂不可用。'
      : '你可继续使用密码登录，也可自愿登记本人人脸信息。',
)

let serial = 0,
  controller,
  timer

async function loadStatus() {
  const id = ++serial
  controller?.abort()
  controller = new AbortController()
  loading.value = true
  loadError.value = ''
  try {
    const data = await apiGetFaceStatus({ signal: controller.signal })
    if (serial !== id) return
    if (!data || !['ACTIVE', 'REVOKED', 'NOT_ENROLLED'].includes(data.status))
      throw new Error('Invalid status')
    status.value = data
    lastRead.value = Date.now()
  } catch {
    if (serial === id) {
      status.value = null
      loadError.value = '网络或服务异常。查询失败不等于未登记，请重新查询。'
    }
  } finally {
    if (serial === id) loading.value = false
  }
}

function goCapture() {
  if (canCapture.value)
    router.push({
      path: '/face/register',
      query: { purpose: status.value.status === 'ACTIVE' ? 'update' : 'enroll' },
    })
}

function openRevoke() {
  if (!status.value?.canRevoke) return
  password.value = ''
  revokeError.value = ''
  dialog.value = true
}

function clearRevokeForm() {
  password.value = ''
  revokeError.value = ''
}

async function submitRevoke() {
  if (revoking.value || !password.value || retrySeconds.value) return
  revoking.value = true
  revokeError.value = ''
  controller?.abort()
  controller = new AbortController()
  const id = ++serial
  const pending = apiRevokeFace(password.value, { signal: controller.signal })
  password.value = ''
  try {
    const data = await pending
    if (serial !== id) return
    if (!['REVOKED', 'NOT_ENROLLED'].includes(data?.status)) throw new Error('Invalid result')
    status.value = data
    lastRead.value = Date.now()
    dialog.value = false
    noticeType.value = 'success'
    notice.value = '已撤销本人登记。密码登录和当前会话不受影响。'
  } catch (error) {
    if (serial !== id) return
    const code = extractFaceErrorCode(error)
    retryUntil.value = Date.now() + extractRetryAfter(error) * 1000
    if (['REAUTH_FAILED', 'RATE_LIMITED'].includes(code)) revokeError.value = faceErrorText(error)
    else {
      dialog.value = false
      noticeType.value = 'warning'
      notice.value = '本次撤销结果尚未确认，已重新查询状态，请先核对再操作。'
      await loadStatus()
    }
  } finally {
    revoking.value = false
  }
}

function formatTime(ts) {
  return ts
    ? new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' }).format(ts)
    : '—'
}

onMounted(() => {
  loadStatus()
  timer = setInterval(() => {
    now.value = Date.now()
  }, 250)
})

onBeforeUnmount(() => {
  serial++
  controller?.abort()
  password.value = ''
  clearInterval(timer)
})
</script>

<style scoped>
.face-manage {
  max-width: 1080px;
  margin: 0 auto;
  padding: 20px 16px 48px;
}

.face-manage-header {
  display: flex;
  justify-content: space-between;
  align-items: flex-end;
  gap: 16px;
  margin-bottom: 24px;
}

.face-manage-kicker {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 600;
  color: var(--face-accent);
  margin-bottom: 6px;
}

.face-manage-kicker i {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--face-accent);
}

.face-manage-header h1 {
  font-size: 26px;
  font-weight: 600;
  color: var(--face-ink);
  margin: 0 0 6px;
  line-height: 1.25;
}

.face-manage-header p {
  margin: 0;
  font-size: 13.5px;
  color: var(--face-muted);
  line-height: 1.6;
}

.face-refresh-btn {
  height: 38px;
  border-radius: 8px;
}

/* Deep civic hero status panel */
.face-hero-card {
  border-radius: 16px;
  padding: 24px;
  margin-bottom: 20px;
  color: #edf5f8;
  background:
    radial-gradient(ellipse 46% 80% at 92% 16%, rgba(78, 210, 188, 0.14) 0%, transparent 70%),
    linear-gradient(135deg, #0c2133 0%, #113046 100%);
  border: 1px solid #1e4661;
  box-shadow: 0 12px 32px rgba(12, 31, 48, 0.14);
}

.face-hero-top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
}

.face-hero-identity {
  display: flex;
  align-items: center;
  gap: 16px;
}

.face-hero-emblem {
  width: 52px;
  height: 52px;
  flex: none;
  border-radius: 14px;
  background: rgba(6, 17, 27, 0.56);
  border: 1px solid rgba(99, 216, 195, 0.3);
  color: var(--face-accent-bright);
  display: grid;
  place-items: center;
}

.face-hero-account {
  display: block;
  font-size: 12px;
  color: rgba(222, 236, 245, 0.88);
  margin-bottom: 4px;
}

.face-hero-identity h2 {
  margin: 0 0 4px;
  font-size: 21px;
  font-weight: 600;
  color: #ffffff;
  line-height: 1.3;
}

.face-hero-identity p {
  margin: 0;
  font-size: 13px;
  color: rgba(214, 232, 242, 0.78);
  line-height: 1.55;
}

.face-status-pill {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  border-radius: 999px;
  font-size: 12.5px;
  font-weight: 600;
  background: rgba(255, 255, 255, 0.1);
  border: 1px solid rgba(255, 255, 255, 0.18);
  color: #dbeaf2;
}

.face-status-pill i {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #9bb4c4;
}

.face-status-pill.is-active {
  background: rgba(22, 143, 130, 0.28);
  border-color: rgba(78, 210, 188, 0.48);
  color: #a4f0e2;
}

.face-status-pill.is-active i {
  background: var(--face-accent-bright);
}

.face-status-pill.is-revoked {
  background: rgba(183, 117, 22, 0.24);
  border-color: rgba(240, 180, 75, 0.42);
  color: #f6d598;
}

.face-status-pill.is-revoked i {
  background: #f0b44b;
}

.face-date-grid {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 12px;
  margin-top: 20px;
}

.face-date-item {
  padding: 12px 14px;
  border-radius: 10px;
  background: rgba(7, 19, 30, 0.42);
  border: 1px solid rgba(255, 255, 255, 0.08);
}

.face-date-item small {
  display: block;
  font-size: 12px;
  color: rgba(218, 234, 244, 0.84);
  margin-bottom: 6px;
}

.face-date-item b {
  font-size: 13.5px;
  font-weight: 500;
  color: #ffffff;
}

.face-hero-footer {
  margin-top: 18px;
  padding-top: 14px;
  border-top: 1px solid rgba(255, 255, 255, 0.12);
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  font-size: 12px;
  color: rgba(224, 238, 246, 0.88);
}

.face-service-state {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.face-service-state i {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--face-accent-bright);
}

.face-service-state i.offline {
  background: #f0b44b;
}

/* Standard Cards */
.face-manage-card {
  background: var(--face-surface);
  border: 1px solid var(--face-border);
  border-radius: 14px;
  padding: 24px;
  margin-bottom: 20px;
}

.face-manage-notice {
  margin-bottom: 20px;
}

.face-manage-actions {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: 20px;
}

.face-action-card {
  display: flex;
  flex-direction: column;
  margin-bottom: 20px;
  transition: border-color 0.18s ease, box-shadow 0.18s ease;
}

.face-action-card:hover {
  border-color: #c2d4de;
  box-shadow: 0 8px 24px rgba(15, 36, 56, 0.05);
}

.face-action-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 16px;
}

.face-action-icon {
  width: 40px;
  height: 40px;
  border-radius: 10px;
  background: var(--face-accent-soft);
  color: var(--face-accent);
  display: grid;
  place-items: center;
  font-size: 20px;
}

.face-action-icon.is-danger {
  background: var(--face-danger-soft);
  color: var(--face-danger);
}

.face-action-tag {
  font-size: 11.5px;
  color: var(--face-muted);
  background: var(--face-surface-subtle);
  padding: 4px 10px;
  border-radius: 999px;
}

.face-action-card h3 {
  margin: 0 0 8px;
  font-size: 17px;
  font-weight: 600;
  color: var(--face-ink);
}

.face-action-card p {
  margin: 0 0 20px;
  font-size: 13.5px;
  line-height: 1.75;
  color: var(--face-muted);
  flex: 1;
}

.face-action-foot {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 8px;
}

.face-action-foot small {
  font-size: 12px;
  color: var(--face-muted);
}

.face-revoke-trigger {
  height: 40px;
  border-radius: 8px;
  font-weight: 600;
  color: #b91c1c;
  background-color: #fff5f5;
  border-color: #f0b2b2;
}

.face-revoke-trigger:hover,
.face-revoke-trigger:focus {
  color: #991b1b;
  background-color: #fee2e2;
  border-color: #dc8686;
}

.face-inactive-label {
  display: inline-flex;
  align-items: center;
  height: 36px;
  padding: 0 12px;
  border-radius: 8px;
  background: var(--face-surface-subtle);
  color: var(--face-muted);
  font-size: 12.5px;
}

/* FAQ */
.face-faq-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding-bottom: 14px;
  border-bottom: 1px solid var(--face-border-soft);
}

.face-faq-head h3 {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  color: var(--face-ink);
}

.face-faq-head span {
  font-size: 12px;
  color: var(--face-muted);
}

.face-faq details {
  padding: 16px 0;
  border-bottom: 1px solid var(--face-border-soft);
}

.face-faq details:last-child {
  border-bottom: 0;
  padding-bottom: 0;
}

.face-faq summary {
  list-style: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  font-size: 13.5px;
  font-weight: 500;
  color: var(--face-ink);
  cursor: pointer;
}

.face-faq summary::-webkit-details-marker {
  display: none;
}

.face-faq summary::after {
  content: '+';
  font-size: 16px;
  font-weight: 400;
  color: var(--face-muted);
  flex: none;
}

.face-faq details[open] summary::after {
  content: '−';
  color: var(--face-accent);
}

.face-faq details p {
  margin: 10px 0 0;
  font-size: 13px;
  line-height: 1.8;
  color: var(--face-muted);
}

/* Revoke Dialog */
.face-revoke-explanation {
  margin: 0 0 16px;
  font-size: 13.5px;
  line-height: 1.75;
  color: var(--face-ink-secondary);
}

.face-revoke-form {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.face-revoke-form label {
  font-size: 13px;
  font-weight: 600;
  color: var(--face-ink);
}

.face-revoke-input {
  margin-bottom: 4px;
}

.face-dialog-actions {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
  margin-top: 16px;
}

:global(.face-revoke-dialog.el-dialog) {
  background-color: #ffffff !important;
  border-radius: 14px;
  box-shadow: 0 24px 64px rgba(8, 21, 33, 0.28);
}

@media (max-width: 720px) {
  .face-manage {
    padding: 12px 8px 28px;
  }

  .face-manage-header {
    flex-direction: column;
    align-items: flex-start;
  }

  .face-hero-card {
    padding: 20px;
  }

  .face-hero-top {
    flex-direction: column;
  }

  .face-date-grid,
  .face-manage-actions {
    grid-template-columns: 1fr;
  }

  .face-hero-footer {
    flex-direction: column;
    align-items: flex-start;
  }

  .face-dialog-actions .el-button {
    flex: 1;
  }
}
</style>
