<template>
  <div class="face-manage">
    <div class="face-manage-header">
      <div>
        <span class="face-eyebrow">PERSONAL SECURITY</span>
        <h1>人脸登录管理</h1>
        <p>管理你自己的登录方式，随时开启、更新或关闭。</p>
      </div>
      <el-button :loading="loading" :disabled="revoking" @click="loadStatus"
        ><el-icon><Refresh /></el-icon>刷新状态</el-button
      >
    </div>
    <div v-if="faceSyntheticEnabled" class="face-demo-banner">
      本地联调模式 · 合成画面和账号连接隔离后端，仅验证页面与接口，不代表真人身份核验。
    </div>
    <div v-if="loading" class="face-manage-card"><el-skeleton :rows="5" animated /></div>
    <div v-else-if="loadError" class="face-manage-card" role="alert">
      <el-result icon="warning" title="暂无法获取本人状态" :sub-title="loadError"
        ><template #extra
          ><el-button type="primary" @click="loadStatus">重新查询</el-button></template
        ></el-result
      >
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
      <section class="face-manage-card face-overview">
        <div class="face-overview-heading">
          <div class="face-symbol">
            <el-icon><UserFilled /></el-icon>
          </div>
          <div>
            <small>本人账号 · {{ user.username }}</small>
            <h2>{{ stateTitle }}</h2>
            <p>{{ stateDescription }}</p>
          </div>
          <el-tag :type="status.status === 'ACTIVE' ? 'success' : 'info'" round>{{
            status.status === 'ACTIVE'
              ? '已登记'
              : status.status === 'REVOKED'
                ? '已撤销'
                : '未登记'
          }}</el-tag>
        </div>
        <div class="face-date-grid">
          <div>
            <small>登记时间</small><b>{{ formatTime(status.enrolledAt) }}</b>
          </div>
          <div>
            <small>最近更新</small><b>{{ formatTime(status.updatedAt) }}</b>
          </div>
          <div>
            <small>最近撤销</small><b>{{ formatTime(status.revokedAt) }}</b>
          </div>
        </div>
        <div class="face-overview-footer">
          <span
            ><i :class="{ offline: !status.faceServiceAvailable }"></i
            >{{
              status.faceServiceAvailable
                ? '采集与核验服务可用'
                : '采集与核验暂不可用，查询与撤销可独立使用'
            }}</span
          ><small>查询于 {{ formatTime(lastRead) }}</small>
        </div>
      </section>
      <el-alert
        v-if="restricted"
        type="warning"
        title="当前角色使用密码登录"
        description="最高权限管理员不开放人脸登记、更新和单因子登录。如有本人遗留模板，可通过下方操作清理。"
        :closable="false"
        show-icon
        class="face-manage-notice"
      />
      <section class="face-manage-actions">
        <article v-if="!restricted" class="face-manage-card face-action-card">
          <div class="face-action-icon">
            <el-icon><Camera /></el-icon>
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
                ? '重新采集并确认提交。更新成功前，旧模板保持有效。'
                : '验证当前密码，跟随动作引导采集，确认后开启。'
            }}
          </p>
          <el-button type="primary" :disabled="!canCapture || revoking" @click="goCapture"
            >{{ status.status === 'ACTIVE' ? '更新人脸' : '开始登记'
            }}<el-icon><ArrowRight /></el-icon></el-button
          ><small v-if="!canCapture">{{
            !status.faceServiceAvailable ? '服务恢复后可重新采集' : '当前状态不支持采集，请刷新确认'
          }}</small>
        </article>
        <article class="face-manage-card face-action-card">
          <div class="face-action-icon warning">
            <el-icon><SwitchButton /></el-icon>
          </div>
          <h3>{{ restricted ? '清理本人遗留模板' : '关闭人脸登录' }}</h3>
          <p>撤销当前人脸信息，阻止后续人脸登录。密码登录和当前会话不受影响，无需摄像头。</p>
          <el-button
            v-if="status.canRevoke"
            type="danger"
            plain
            :disabled="revoking"
            @click="openRevoke"
            >{{ restricted ? '清理遗留模板' : '撤销人脸登记' }}</el-button
          ><span v-else class="face-inactive-label">当前没有可撤销的有效模板</span>
        </article>
      </section>
      <section class="face-manage-card face-faq">
        <h3>使用前了解一下</h3>
        <details>
          <summary>人脸登录会替代我的密码吗？</summary>
          <p>
            不会。人脸登录是可选的辅助方式，你可随时使用原账号密码登录；人脸服务不可用也不影响密码登录。
          </p>
        </details>
        <details>
          <summary>采集的照片会保存在哪里？</summary>
          <p>
            采集预览和序列仅在浏览器内存中短时保留，确认后提交服务端核验。正式方案默认不留存原始图像，仅保存加密模板；具体期限以登记时展示的正式说明为准。
          </p>
        </details>
        <details>
          <summary>更新或撤销失败后怎么处理？</summary>
          <p>
            先刷新查询本人最新状态。若请求超时或中断，可能已经送达服务端，请先核对时间和状态，再决定是否重新操作。
          </p>
        </details>
      </section>
    </template>
    <el-dialog
      v-model="dialog"
      title="确认撤销本人登记"
      width="min(460px, calc(100vw - 32px))"
      :close-on-click-modal="false"
      :close-on-press-escape="!revoking"
      :show-close="!revoking"
      @closed="clearRevokeForm"
      ><p class="face-revoke-explanation">
        撤销后不能再使用当前人脸信息登录。你的密码和当前会话仍可正常使用。
      </p>
      <form @submit.prevent="submitRevoke">
        <label for="revoke-password">请输入当前密码确认</label
        ><el-input
          id="revoke-password"
          v-model="password"
          type="password"
          autocomplete="current-password"
          show-password
          size="large"
          :disabled="revoking"
          placeholder="当前账号密码"
          class="face-revoke-input"
        />
        <p v-if="revokeError" class="face-inline-error" role="alert">{{ revokeError }}</p>
        <p v-if="retrySeconds" class="face-cooldown">请等待 {{ retrySeconds }} 秒后重试</p>
        <div class="face-dialog-actions">
          <el-button :disabled="revoking" @click="dialog = false">保留登记</el-button
          ><el-button
            native-type="submit"
            type="danger"
            :loading="revoking"
            :disabled="!password || retrySeconds > 0"
            >确认撤销</el-button
          >
        </div>
      </form></el-dialog
    >
  </div>
</template>
<script setup>
import { ref, computed, onMounted, onBeforeUnmount } from 'vue'
import { useRouter } from 'vue-router'
import { Refresh, Camera, ArrowRight, UserFilled, SwitchButton } from '@element-plus/icons-vue'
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
        ? '已开启辅助登录方式，可更新或随时撤销。'
        : '登记仍有效，采集与核验服务暂不可用。'
      : '你可继续使用密码，也可自愿登记本人信息。',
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
  max-width: 1120px;
  margin: 0 auto;
  padding: 20px 16px 42px;
}
.face-manage-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 18px;
  margin-bottom: 25px;
}
.face-manage-header h1 {
  font-size: 27px;
  margin: 8px 0;
}
.face-manage-header p {
  color: var(--face-muted);
  font-size: 14px;
  margin: 0;
  line-height: 1.8;
}
.face-manage-card {
  background: white;
  border: 1px solid #e1e9e9;
  border-radius: 15px;
  padding: 26px;
  margin-bottom: 18px;
}
.face-overview-heading {
  display: flex;
  gap: 18px;
  align-items: center;
}
.face-overview-heading > .el-tag {
  margin-left: auto;
}
.face-overview-heading .face-symbol {
  margin: 0;
  flex: none;
}
.face-overview-heading h2 {
  font-size: 21px;
  margin: 5px 0;
}
.face-overview-heading small {
  font-size: 12px;
  color: var(--face-muted);
}
.face-overview-heading p {
  font-size: 13px;
  color: var(--face-muted);
  line-height: 1.7;
  margin: 0;
}
.face-date-grid {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 22px;
  background: #f5f8f8;
  border-radius: 10px;
  margin-top: 24px;
  padding: 18px;
}
.face-date-grid small {
  display: block;
  color: var(--face-muted);
  font-size: 12px;
  margin-bottom: 8px;
}
.face-date-grid b {
  font-size: 13px;
  font-weight: 550;
}
.face-overview-footer {
  border-top: 1px solid #edf1f1;
  margin-top: 22px;
  padding-top: 16px;
  display: flex;
  justify-content: space-between;
  gap: 12px;
  color: var(--face-muted);
  font-size: 12px;
  line-height: 1.8;
}
.face-overview-footer i {
  display: inline-block;
  width: 7px;
  height: 7px;
  background: #328d75;
  border-radius: 50%;
  margin-right: 8px;
}
.face-overview-footer i.offline {
  background: #bf914c;
}
.face-overview-footer small {
  font-size: 11px;
}
.face-manage-actions {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 18px;
}
.face-action-card {
  display: flex;
  align-items: flex-start;
  flex-direction: column;
}
.face-action-card h3 {
  font-size: 17px;
  margin: 16px 0 10px;
}
.face-action-card p {
  line-height: 1.85;
  font-size: 13px;
  color: var(--face-muted);
  margin: 0 0 22px;
  flex: 1;
}
.face-action-card small {
  font-size: 12px;
  color: var(--face-muted);
  margin-top: 10px;
}
.face-action-icon {
  width: 40px;
  height: 40px;
  border-radius: 11px;
  background: #edf7f5;
  color: #157d75;
  display: grid;
  place-items: center;
  font-size: 20px;
}
.face-action-icon.warning {
  background: #fff3ee;
  color: #b96d52;
}
.face-inactive-label {
  background: #f2f5f5;
  border-radius: 7px;
  padding: 8px 12px;
  color: #778c91;
  font-size: 12px;
}
.face-manage-notice {
  margin-bottom: 18px;
}
.face-faq h3 {
  font-size: 16px;
  margin: 0 0 8px;
}
.face-faq details {
  padding: 15px 0;
  border-bottom: 1px solid #eef2f2;
}
.face-faq details:last-child {
  border: 0;
  padding-bottom: 0;
}
.face-faq summary {
  font-size: 13px;
  cursor: pointer;
  line-height: 1.6;
  color: #365965;
}
.face-faq p {
  line-height: 1.9;
  color: var(--face-muted);
  font-size: 13px;
  margin: 12px 0 0;
}
.face-revoke-explanation {
  line-height: 1.9;
  color: #617583;
  margin: 0 0 18px;
}
.face-revoke-input {
  margin: 10px 0 12px;
}
.face-dialog-actions {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
  margin-top: 24px;
}
.face-manage > .face-demo-banner {
  margin-bottom: 18px;
}
@media (max-width: 640px) {
  .face-manage {
    padding: 10px 0 24px;
  }
  .face-manage-header h1 {
    font-size: 22px;
  }
  .face-manage-header p {
    font-size: 12px;
  }
  .face-manage-header .el-button {
    padding: 8px;
  }
  .face-manage-card {
    padding: 20px;
  }
  .face-overview-heading {
    gap: 12px;
    flex-wrap: wrap;
  }
  .face-overview-heading .face-symbol {
    width: 45px;
    height: 45px;
    font-size: 22px;
  }
  .face-overview-heading h2 {
    font-size: 18px;
  }
  .face-overview-heading > .el-tag {
    margin-left: 0;
  }
  .face-date-grid {
    grid-template-columns: 1fr;
    gap: 15px;
  }
  .face-overview-footer {
    flex-direction: column;
  }
  .face-manage-actions {
    grid-template-columns: 1fr;
    gap: 0;
  }
  .face-dialog-actions .el-button {
    flex: 1;
  }
}
</style>
