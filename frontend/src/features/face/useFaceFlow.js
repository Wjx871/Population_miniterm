import { ref, computed, watch, onMounted, onBeforeUnmount, nextTick } from 'vue'
import { useRoute, useRouter, onBeforeRouteLeave } from 'vue-router'
import { useUserStore } from '../../stores/user.js'
import { resolveLandingPath } from '../../utils/routeAccess.js'
import {
  apiGetFaceStatus,
  apiRequestReauth,
  apiRequestLoginChallenge,
  apiEnrollFace,
  apiUpdateFaceTemplate,
  apiFaceLogin,
  faceSyntheticEnabled,
  faceErrorText,
  extractFaceErrorCode,
  extractRetryAfter,
} from '../../api/face.js'
import { validateChallenge, challengeDeadline, GUIDE_CONFIG } from './policy.js'
import { CaptureSession } from './captureSession.js'
import { consumePendingFaceLogin } from './loginHandoff.js'
import { resolveTransitionOrigin, runOpticalIrisNavigation } from './faceTransition.js'

export function useFaceFlow() {
  const route = useRoute(),
    router = useRouter(),
    user = useUserStore()
  const purpose = computed(() =>
    route.name === 'FaceLogin' ? 'LOGIN' : route.query.purpose === 'update' ? 'UPDATE' : 'ENROLL',
  )
  const isLogin = computed(() => purpose.value === 'LOGIN')
  const title = computed(
    () => ({ LOGIN: '人脸登录', ENROLL: '开启人脸登录', UPDATE: '更新人脸信息' })[purpose.value],
  )
  const step = ref('loading'),
    busy = ref(false),
    status = ref(null),
    username = ref(typeof route.query.username === 'string' ? route.query.username : ''),
    password = ref(''),
    accepted = ref(false),
    inlineError = ref('')
  const challenge = ref(null),
    plan = ref(null),
    frames = ref([]),
    previewUrl = ref(''),
    video = ref(null),
    syntheticPreview = ref(null)
  const hint = ref('正在准备…'),
    hintCode = ref('LOAD_CAMERA'),
    phase = ref(0),
    counts = ref([0, 0, 0]),
    stable = ref(0),
    stableTarget = ref(GUIDE_CONFIG.stableFrames || 3),
    captured = ref(0),
    ready = ref(false)
  const result = ref({ title: '', detail: '', uncertain: false }),
    clock = ref(performance.now()),
    deadline = ref(0),
    retryAt = ref(0)
  const remaining = computed(() => Math.max(0, Math.ceil((deadline.value - clock.value) / 1000)))
  const retrySeconds = computed(() => Math.max(0, Math.ceil((retryAt.value - clock.value) / 1000)))
  const direction = computed(() => (challenge.value?.action === 'TURN_LEFT' ? '左' : '右'))
  const capture = new CaptureSession()
  let serial = 0,
    controller = null,
    timer,
    submitted = false,
    autoStartedRoute = '',
    cancelMountWait = null
  function releaseFrames() {
    frames.value = []
    if (previewUrl.value) URL.revokeObjectURL(previewUrl.value)
    previewUrl.value = ''
  }
  function invalidate() {
    serial++
    cancelMountWait?.()
    cancelMountWait = null
    controller?.abort()
    controller = null
    capture.stop()
    releaseFrames()
    password.value = ''
    challenge.value = null
    deadline.value = 0
    busy.value = false
    ready.value = false
  }
  function beginRequest() {
    controller?.abort()
    controller = new AbortController()
    return { id: serial, options: { signal: controller.signal } }
  }
  const current = (id) => serial === id
  async function refreshStatus() {
    const { id, options } = beginRequest()
    try {
      const st = await apiGetFaceStatus(options)
      if (!current(id)) return false
      if (
        !st ||
        !['ACTIVE', 'REVOKED', 'NOT_ENROLLED'].includes(st.status) ||
        !st.consent?.text ||
        !st.consent?.version
      )
        throw new Error('INVALID_STATUS')
      status.value = st
      return true
    } catch (error) {
      if (current(id)) {
        status.value = null
        inlineError.value = '暂无法获取本人状态，请重新查询'
      }
      return false
    }
  }
  async function reset() {
    invalidate()
    submitted = false
    accepted.value = false
    inlineError.value = ''
    result.value = { title: '', detail: '', uncertain: false }
    clock.value = performance.now()
    if (isLogin.value) {
      const handedOff = consumePendingFaceLogin()
      if (handedOff?.challenge) {
        try {
          username.value = handedOff.username || username.value
          plan.value = validateChallenge(handedOff.challenge, 'LOGIN')
          challenge.value = handedOff.challenge
          deadline.value = challengeDeadline(handedOff.challenge)
          clock.value = performance.now()
          submitted = false
          if (deadline.value - clock.value <= GUIDE_CONFIG.submitReserveMs) throw new Error('EXPIRED')
          await startCamera()
          return
        } catch (error) {
          challenge.value = null
          deadline.value = 0
          if (error.message === 'EXPIRED') {
            failLocal('本次验证已过期', '请重新开始，获取新的验证任务。')
            return
          }
        }
      }
      step.value = 'account'
      const wantAutostart =
        route.query.autostart === '1' &&
        Boolean(username.value.trim()) &&
        autoStartedRoute !== route.fullPath
      if (wantAutostart) {
        autoStartedRoute = route.fullPath
        void start()
      }
      return
    }
    step.value = 'loading'
    const id = serial
    if (!(await refreshStatus()) || !current(id)) {
      if (current(id)) failLocal('暂无法获取本人状态', '请重试，或返回人脸登录管理查看。')
      return
    }
    const st = status.value
    if (st.roleRestricted || !(purpose.value === 'UPDATE' ? st.canUpdate : st.canEnroll)) {
      failLocal(
        st.roleRestricted
          ? '当前角色不支持采集'
          : !st.faceServiceAvailable
            ? '人脸服务暂不可用'
            : '当前状态不支持此操作',
        '请返回人脸登录管理查看当前状态；已有模板仍可按权限撤销。',
      )
      return
    }
    step.value = 'consent'
  }
  function failLocal(title, detail = '') {
    capture.stop()
    releaseFrames()
    challenge.value = null
    deadline.value = 0
    ready.value = false
    result.value = { title, detail, uncertain: false }
    step.value = 'error'
  }
  async function start() {
    if (busy.value || retrySeconds.value) return
    if (isLogin.value && !username.value.trim()) {
      inlineError.value = '请输入系统账号'
      return
    }
    if (!isLogin.value && (!accepted.value || !password.value)) {
      inlineError.value = '请勾选说明并输入当前密码'
      return
    }
    busy.value = true
    inlineError.value = ''
    const { id, options } = beginRequest()
    const data = {
      purpose: purpose.value,
      currentPassword: password.value,
      consentAccepted: accepted.value,
      consentVersion: status.value?.consent?.version,
    }
    password.value = ''
    try {
      const ch = isLogin.value
        ? await apiRequestLoginChallenge(username.value.trim(), options)
        : await apiRequestReauth(data, options)
      if (!current(id)) return
      plan.value = validateChallenge(ch, purpose.value)
      challenge.value = ch
      deadline.value = challengeDeadline(ch)
      clock.value = performance.now()
      submitted = false
      if (deadline.value - clock.value <= GUIDE_CONFIG.submitReserveMs) throw new Error('EXPIRED')
      await startCamera()
    } catch (error) {
      if (!current(id)) return
      const code = extractFaceErrorCode(error)
      if (isLogin.value && code === 'FACE_LOGIN_INELIGIBLE') {
        inlineError.value = faceErrorText(error)
        step.value = 'account'
      } else if (code === 'REAUTH_FAILED' || code === 'CONSENT_REQUIRED') {
        inlineError.value = faceErrorText(error)
        step.value = 'consent'
      } else if (
        error.message === 'INVALID_CAPTURE_POLICY' ||
        error.message === 'INVALID_CHALLENGE_RESPONSE'
      )
        failLocal(
          '采集参数不完整或不受支持',
          '本次没有开始采集，请重新开始或联系联调同学核对挑战响应。',
        )
      else if (error.message === 'EXPIRED')
        failLocal('本次验证已过期', '请重新开始，获取新的验证任务。')
      else await failRequest(error, false)
    } finally {
      data.currentPassword = ''
      if (current(id)) busy.value = false
    }
  }
  async function waitForCaptureMounts(id) {
    const isMounted = () =>
      Boolean(video.value) && (!faceSyntheticEnabled || Boolean(syntheticPreview.value))
    await nextTick()
    if (!current(id) || step.value !== 'camera' || !challenge.value) return false
    if (isMounted()) return true
    return new Promise((resolve) => {
      let settled = false
      let stopWatch = null
      let fallbackTimer = 0
      const finish = (ok) => {
        if (settled) return
        settled = true
        if (fallbackTimer) {
          clearTimeout(fallbackTimer)
          fallbackTimer = 0
        }
        stopWatch?.()
        stopWatch = null
        if (cancelMountWait === cancelSelf) cancelMountWait = null
        resolve(ok)
      }
      const cancelSelf = () => finish(false)
      cancelMountWait?.()
      cancelMountWait = cancelSelf
      stopWatch = watch(
        [video, syntheticPreview, step],
        () => {
          if (!current(id) || step.value !== 'camera' || !challenge.value) {
            finish(false)
            return
          }
          if (isMounted()) finish(true)
        },
        { flush: 'post' },
      )
      fallbackTimer = setTimeout(() => {
        const active = current(id) && step.value === 'camera' && Boolean(challenge.value)
        const mounted = active && isMounted()
        finish(mounted)
        if (active && !mounted) failLocal('采集界面加载超时', '请重新开始，或切回密码登录。')
      }, 2000)
    })
  }
  async function startCamera(reuse = false) {
    const id = serial
    if (!reuse) capture.stop()
    releaseFrames()
    phase.value = 0
    counts.value = [0, 0, 0]
    captured.value = 0
    stable.value = 0
    hintCode.value = 'LOAD_CAMERA'
    ready.value = false
    step.value = 'camera'
    const mounted = await waitForCaptureMounts(id)
    if (!mounted || !current(id) || !video.value || !challenge.value) return
    void capture.start(video.value, challenge.value, {
      username: username.value.trim(),
      onPreparing: (text) => {
        if (current(id)) {
          hint.value = text
          hintCode.value = 'LOAD_CAMERA'
        }
      },
      onReady: () => {
        if (current(id)) {
          ready.value = true
          hint.value = '请将面部放在取景框内，保持正脸'
          hintCode.value = 'FACE_FORWARD'
        }
      },
      onProgress: (d) => {
        if (current(id)) {
          hint.value = d.text
          hintCode.value = d.hintCode || ''
          phase.value = Math.min(2, d.phase)
          counts.value = d.counts || counts.value
          stable.value = d.stable || 0
          if (Number.isFinite(d.stableTarget) && d.stableTarget > 0) stableTarget.value = d.stableTarget
          captured.value = d.captured
        }
      },
      onError: (e) => {
        if (current(id)) failLocal(e.message, '本次画面已清除。可重新开始，或切回密码登录。')
      },
      onComplete: (blobs) => {
        if (!current(id)) return
        ready.value = false
        frames.value = blobs
        captured.value = blobs.length
        if (isLogin.value) void submit()
        else {
          previewUrl.value = URL.createObjectURL(blobs[0])
          step.value = 'confirm'
        }
      },
    }, syntheticPreview.value, reuse)
  }
  async function retake() {
    if (!challenge.value || submitted || remaining.value <= 2) {
      failLocal('本次验证已失效', '请重新验证身份后再采集。')
      return
    }
    await startCamera(true)
  }
  async function failRequest(error, fromUpload) {
    const code = extractFaceErrorCode(error)
    const wait = extractRetryAfter(error)
    retryAt.value = performance.now() + wait * 1000
    const uncertain = fromUpload && ['TIMEOUT', 'UNCERTAIN'].includes(code)
    capture.stop()
    releaseFrames()
    challenge.value = null
    deadline.value = 0
    result.value = {
      title: faceErrorText(error),
      detail:
        uncertain && !isLogin.value
          ? '正在查询本人状态，请勿重复提交。'
          : isLogin.value
            ? '可重新开始人脸验证，也可随时使用密码登录。'
            : '原有密码登录和当前会话不受本次操作影响。',
      uncertain,
    }
    step.value = 'error'
    if (
      !isLogin.value &&
      (uncertain || ['TEMPLATE_CONFLICT', 'CONSENT_CHANGED', 'FACE_FORBIDDEN'].includes(code))
    ) {
      accepted.value = false
      const id = serial
      const ok = await refreshStatus()
      if (current(id))
        result.value.detail = ok
          ? `已查询本人最新状态：${status.value.status === 'ACTIVE' ? '已登记' : status.value.status === 'REVOKED' ? '已关闭' : '未登记'}。请到管理页核对时间，再决定是否重新操作。`
          : '当前无法确认最终状态，请到管理页重新查询后再操作。'
    }
  }
  async function submit() {
    if (
      busy.value ||
      submitted ||
      !challenge.value ||
      frames.value.length !== plan.value?.targetFrames
    )
      return
    if (deadline.value - performance.now() <= GUIDE_CONFIG.submitReserveMs) {
      failLocal('剩余时间不足，请重新开始', '为避免提交过程中验证过期，请重新验证身份后采集。')
      return
    }
    submitted = true
    busy.value = true
    step.value = 'submitting'
    capture.confirmSubmission()
    const id = serial,
      ch = challenge.value.challengeId,
      blobs = frames.value
    const options = beginRequest().options
    releaseFrames()
    deadline.value = 0
    try {
      const data = isLogin.value
        ? await apiFaceLogin(ch, username.value.trim(), blobs, options)
        : purpose.value === 'UPDATE'
          ? await apiUpdateFaceTemplate(ch, blobs, options)
          : await apiEnrollFace(ch, blobs, options)
      if (!current(id)) return
      challenge.value = null
      if (isLogin.value) {
        if (!data?.token || !data?.user) throw new Error('INVALID_LOGIN_RESPONSE')
        user.setLoginInfo(data)
        const target = route.query.redirect
        await router.replace(
          typeof target === 'string' &&
            target.startsWith('/') &&
            !target.startsWith('//') &&
            !['/face/login', '/face/register', '/login'].includes(target.split(/[?#]/)[0])
            ? target
            : resolveLandingPath(user.permissions, user.permissionLevel, router.getRoutes()),
        )
        return
      }
      if (!isLogin.value && data?.status !== 'ACTIVE') throw new Error('INVALID_STATUS')
      if (!isLogin.value) status.value = data
      result.value = {
        title: isLogin.value
          ? '模拟流程已完成'
          : purpose.value === 'UPDATE'
            ? '人脸信息已更新'
            : '人脸登录已开启',
        detail: faceSyntheticEnabled
          ? '已通过隔离后端完成合成数据联调；此结果不代表真人身份核验通过。'
          : '后续可使用人脸登录，原密码仍可正常使用。',
        uncertain: false,
      }
      step.value = 'success'
    } catch (error) {
      if (current(id)) await failRequest(error, true)
    } finally {
      blobs.length = 0
      if (current(id)) busy.value = false
    }
  }
  function passwordLogin(event) {
    invalidate()
    const target = {
      path: '/login',
      query: {
        ...(username.value ? { username: username.value } : {}),
        ...(typeof route.query.redirect === 'string' ? { redirect: route.query.redirect } : {}),
      },
    }
    if (event && (event.currentTarget || event.clientX || event.clientY)) {
      void runOpticalIrisNavigation(() => router.replace(target), {
        theme: 'to-login',
        origin: resolveTransitionOrigin(event),
      })
      return
    }
    router.replace(target)
  }
  function manage() {
    invalidate()
    router.push('/face/manage')
  }
  async function cancel(event) {
    const wasUploading = step.value === 'submitting'
    if (wasUploading && !isLogin.value) {
      invalidate()
      step.value = 'error'
      result.value = {
        title: '已停止等待，服务端结果待确认',
        detail: '取消不会撤回已经送达的请求，正在查询最新状态。',
        uncertain: true,
      }
      busy.value = true
      const id = serial
      const ok = await refreshStatus()
      if (current(id)) {
        busy.value = false
        result.value.detail = ok
          ? '已重新查询本人状态，请返回管理页核对登记与更新时间。'
          : '暂时无法确认结果，请到管理页重新查询。'
      }
      return
    }
    if (isLogin.value) passwordLogin(event)
    else manage()
  }
  function interrupted() {
    if (!['camera', 'confirm'].includes(step.value)) return
    invalidate()
    failLocal('本次采集已暂停', '页面切到后台、设备旋转或画面中断。为保护采集数据，请重新开始。')
  }
  function visibility() {
    if (document.hidden) interrupted()
  }
  function tick() {
    clock.value = performance.now()
    if (
      deadline.value &&
      clock.value >= deadline.value &&
      ['camera', 'confirm'].includes(step.value)
    ) {
      invalidate()
      failLocal('本次验证已过期', '采集画面已清除，请重新开始。登记或更新需要重新输入密码。')
    }
  }
  watch(() => route.fullPath, reset, { immediate: true })
  onMounted(() => {
    timer = setInterval(tick, 250)
    document.addEventListener('visibilitychange', visibility)
    window.addEventListener('pagehide', interrupted)
    window.addEventListener('orientationchange', interrupted)
  })
  onBeforeRouteLeave(() => {
    invalidate()
  })
  onBeforeUnmount(() => {
    invalidate()
    clearInterval(timer)
    document.removeEventListener('visibilitychange', visibility)
    window.removeEventListener('pagehide', interrupted)
    window.removeEventListener('orientationchange', interrupted)
  })
  return {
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
    challenge,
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
  }
}
