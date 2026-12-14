/* Frozen public API v1.0; all responses come from Java, never a browser mock. */
import request from './request.js'
import { buildFaceSubmitFormData } from '../modules/face-capture/index.js'
export const faceSyntheticEnabled = import.meta.env.DEV && import.meta.env.VITE_FACE_SYNTHETIC === 'true'

export function makeFaceForm(challengeId, frames, username) {
  return buildFaceSubmitFormData({ challengeId, frames, username })
}

async function call(name, args, config, options = {}) {
  const startedAt = performance.now()
  const response = await request({
    ...config,
    signal: options.signal,
    timeout: 15000,
    faceLocal: true,
    rawResponse: name === 'reauth' || name === 'challenge',
  })
  if (name !== 'reauth' && name !== 'challenge') return response
  const body = response.data
  if (body?.code !== 200 || !body?.data || !Number.isFinite(body.timestamp)) {
    const error = new Error('INVALID_CHALLENGE_RESPONSE')
    error.response = response
    throw error
  }
  Object.defineProperty(body.data, '__faceClock', {
    configurable: true,
    value: { serverNow: body.timestamp, receivedAt: performance.now(), rtt: performance.now() - startedAt },
  })
  return body.data
}
export const apiGetFaceStatus = (o) =>
  call('status', [], { url: '/me/face/status', method: 'get' }, o)
export const apiRequestReauth = (data, o) =>
  call('reauth', [data], { url: '/me/face/reauth', method: 'post', data }, o)
export const apiEnrollFace = (id, frames, o) =>
  call(
    'enroll',
    [id, frames],
    { url: '/me/face/enroll', method: 'post', data: makeFaceForm(id, frames) },
    o,
  )
export const apiUpdateFaceTemplate = (id, frames, o) =>
  call(
    'update',
    [id, frames],
    { url: '/me/face/template/update', method: 'post', data: makeFaceForm(id, frames) },
    o,
  )
export const apiRevokeFace = (currentPassword, o) =>
  call(
    'revoke',
    [currentPassword],
    { url: '/me/face/revoke', method: 'post', data: { currentPassword } },
    o,
  )
export const apiRequestLoginChallenge = (username, o) =>
  call(
    'challenge',
    [username],
    { url: '/auth/face/challenge', method: 'post', data: { username }, facePublic: true },
    o,
  )
export const apiFaceLogin = (id, username, frames, o) =>
  call(
    'login',
    [id, username, frames],
    {
      url: '/auth/face/login',
      method: 'post',
      data: makeFaceForm(id, frames, username),
      facePublic: true,
    },
    o,
  )

export function extractFaceErrorCode(err) {
  const body = err?.response?.data || err
  const code = body?.data?.errorCode
  if (typeof code === 'string') return code
  if (err?.code === 'ECONNABORTED' || err?.code === 'ETIMEDOUT') return 'TIMEOUT'
  const status = err?.response?.status || body?.code
  return (
    {
      400: 'INVALID_REQUEST',
      401: err?.config?.facePublic ? 'FACE_AUTH_FAILED' : 'AUTH_REQUIRED',
      403: 'FACE_FORBIDDEN',
      409: 'TEMPLATE_CONFLICT',
      410: 'CHALLENGE_EXPIRED',
      413: 'PAYLOAD_TOO_LARGE',
      429: 'RATE_LIMITED',
      502: 'UNCERTAIN',
      503: 'FACE_SERVICE_UNAVAILABLE',
      504: 'UNCERTAIN',
      500: 'UNCERTAIN',
    }[status] || 'UNCERTAIN'
  )
}
export function extractRetryAfter(err) {
  const value = err?.response?.data?.data?.retryAfterSeconds ?? err?.data?.retryAfterSeconds
  if (Number.isFinite(value) && value > 0) return Math.ceil(value)
  const header = err?.response?.headers?.['retry-after']
  if (header && Number.isFinite(Number(header))) return Math.max(0, Math.ceil(Number(header)))
  const date = Date.parse(header)
  return Number.isFinite(date) ? Math.max(0, Math.ceil((date - Date.now()) / 1000)) : 0
}
export function faceErrorText(err) {
  const code = extractFaceErrorCode(err)
  const text = {
    FACE_LOGIN_INELIGIBLE: '当前无法使用人脸登录，请使用密码登录。',
    FACE_AUTH_FAILED: '人脸验证未通过，请重试或使用密码登录',
    AUTH_REQUIRED: '登录状态已失效，请重新登录',
    FACE_FORBIDDEN: '当前账号不支持此操作，请刷新本人状态',
    TEMPLATE_CONFLICT: '人脸状态已变化，请重新查询后操作',
    CONSENT_CHANGED: '处理说明已更新，请重新阅读并同意',
    CHALLENGE_EXPIRED: '本次验证已过期，请重新开始',
    CHALLENGE_INVALID: '本次验证已失效，请重新开始',
    PAYLOAD_TOO_LARGE: '采集数据超过限制，请重新采集',
    REAUTH_FAILED: '当前密码不正确，请重新输入',
    CONSENT_REQUIRED: '请先阅读并勾选人脸信息处理说明',
    NO_FACE: '未检测到合格人脸，请调整位置后重新开始',
    MULTI_FACE: '请确保仅本人入镜后重新开始',
    LOW_QUALITY: '画面质量不足，请调整光线、距离和姿态',
    LIVENESS_FAILED: '人脸验证未通过，请按提示重新完成动作',
    RATE_LIMITED: '操作过于频繁，请稍后重试',
    FACE_SERVICE_UNAVAILABLE: '人脸服务暂不可用，可继续使用密码登录',
    INVALID_REQUEST: '请求参数无效，请重新开始',
    TIMEOUT: '请求超时，结果尚未确认',
    UNCERTAIN: '请求未完成，结果尚未确认',
  }
  return text[code] || text.UNCERTAIN
}
