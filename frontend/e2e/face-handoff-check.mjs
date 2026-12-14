import { chromium } from '@playwright/test'
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
const scenario = process.env.FACE_SCENARIO || 'M04'
const variant = process.env.FACE_VARIANT || ''
const baseURL = process.env.E2E_BASE_URL || 'http://127.0.0.1:5190'
const browser = await chromium.launch({ channel: 'msedge', headless: true })
const context = await browser.newContext({ baseURL, viewport: { width: 1440, height: 1000 } })
const page = await context.newPage()
page.setDefaultTimeout(12000)
const errors = [], calls = [], uploadAudit = []
await page.exposeFunction('auditFaceUpload', meta => uploadAudit.push(meta))
await page.addInitScript(() => {
  const original = XMLHttpRequest.prototype.send
  XMLHttpRequest.prototype.send = function(body) {
    if (body instanceof FormData) void window.auditFaceUpload({ fields: Array.from(body.keys()), frames: body.getAll('frames').length, jpeg: body.getAll('frames').every(f => f.type === 'image/jpeg'), sizes: body.getAll('frames').map(f => f.size) })
    return original.call(this, body)
  }
})
page.on('pageerror', e => errors.push(e.message))
page.on('request', r => {
  const path = new URL(r.url()).pathname
  if (!path.startsWith('/api/') || !path.includes('/face/')) return
  const body = r.postDataBuffer()?.toString('latin1') || ''
  calls.push({ path, method: r.method(), bearer: !!r.headers().authorization,
    frames: (body.match(/name="frames";/g) || []).length,
    wrongFields: /name="(?:frames\[\]|clientSummary|expectedAction)"/.test(body) })
})
const heading = text => page.getByRole('heading', { name: text, exact: true })
const token = () => page.evaluate(() => JSON.parse(sessionStorage.getItem('population_user_v2') || '{}').accessToken)
async function login(username = 'viewer') {
  const response = await context.request.post('/api/auth/login', { data: { username, password: '123456' } })
  assert.equal(response.status(), 200, 'Fixture password login must succeed')
  const vo = (await response.json()).data
  await page.goto('/login')
  await page.evaluate(vo => sessionStorage.setItem('population_user_v2', JSON.stringify({ accessToken: vo.token, tokenType: vo.tokenType })), vo)
  await page.goto('/face/manage')
  await page.locator('.face-overview').waitFor()
  return vo.token
}
async function status(jwt) {
  const response = await context.request.get('/api/me/face/status', { headers: { Authorization: `Bearer ${jwt}` } })
  assert.equal(response.status(), 200)
  return (await response.json()).data
}
async function me(jwt, expected = 200) {
  const response = await context.request.get('/api/auth/me', { headers: { Authorization: `Bearer ${jwt}` } })
  assert.equal(response.status(), expected)
}
async function capture(purpose = 'enroll', wrongPassword = false) {
  await page.goto(`/face/register?purpose=${purpose}`)
  await page.locator('.face-checkbox').click()
  if (wrongPassword) {
    await page.locator('#face-password').fill('incorrect-fixture-password')
    await page.getByRole('button', { name: '验证密码并开始采集' }).click()
    await page.getByText('当前密码不正确，请重新输入', { exact: true }).waitFor()
    assert.ok(await token(), 'Wrong password must retain session')
  }
  await page.locator('#face-password').fill('123456')
  await page.getByRole('button', { name: '验证密码并开始采集' }).click()
  await heading('确认本次采集').waitFor({ timeout: 20000 })
}
async function confirm() {
  await page.getByRole('button', { name: '确认并提交', exact: true }).click()
  await page.locator('.face-result h2').waitFor({ timeout: 20000 })
}
async function faceLogin() {
  await page.goto('/face/login?redirect=/face/manage')
  await page.locator('#face-account').fill(' viewer ')
  await page.getByRole('button', { name: '开始人脸验证', exact: true }).click()
}
async function revoke(wrongPassword = false) {
  await page.getByRole('button', { name: /撤销人脸登记|清理遗留模板/, exact: true }).click()
  if (wrongPassword) {
    await page.locator('#revoke-password').fill('incorrect-fixture-password')
    await page.getByRole('button', { name: '确认撤销', exact: true }).click()
    await page.getByText('当前密码不正确，请重新输入', { exact: true }).waitFor()
    assert.ok(await token())
  }
  await page.locator('#revoke-password').fill('123456')
  await page.getByRole('button', { name: '确认撤销', exact: true }).click()
  await page.getByRole('dialog').waitFor({ state: 'hidden' })
  await heading('人脸登录已关闭').waitFor()
}
try {
  if (['M01','M02','M03','M07','M11','M14'].includes(scenario)) {
    const jwt = await login()
    const before = await status(jwt)
    await capture(scenario === 'M07' ? 'update' : 'enroll', scenario === 'M01' && !variant)
    if (scenario === 'M02') {
      const reauths = calls.filter(c => c.path.endsWith('/reauth')).length
      await page.getByRole('button', { name: '重新采集', exact: true }).click()
      await heading('确认本次采集').waitFor({ timeout: 20000 })
      assert.equal(calls.filter(c => c.path.endsWith('/reauth')).length, reauths, 'Retake must reuse challenge')
    }
    await confirm()
    const after = await status(jwt)
    if (scenario === 'M03' || scenario === 'M11' || variant === 'update-failed' || variant === 'enroll422') {
      assert.equal(after.status, before.status)
      assert.equal(after.templateVersion, before.templateVersion)
      const expected = scenario === 'M03' ? '本次验证已过期，请重新开始'
        : variant === 'update-failed' ? '人脸验证未通过，请按提示重新完成动作'
        : variant === 'enroll422' ? '未检测到合格人脸，请调整位置后重新开始'
        : variant === 'template-conflict' ? '人脸状态已变化，请重新查询后操作' : '本次验证已失效，请重新开始'
      await heading(expected).waitFor()
      if (scenario === 'M03') {
        const count = calls.filter(c => c.path.endsWith('/reauth')).length
        await page.getByRole('button', { name: '重新开始', exact: true }).click()
        await page.locator('.face-checkbox').click(); await page.locator('#face-password').fill('123456')
        await page.getByRole('button', { name: '验证密码并开始采集' }).click()
        await page.locator('.face-camera').waitFor()
        assert.equal(calls.filter(c => c.path.endsWith('/reauth')).length, count + 1)
        await page.getByRole('button', { name: '取消采集', exact: true }).click()
      }
    } else {
      assert.equal(after.status, 'ACTIVE')
      if (scenario === 'M07') { assert.notEqual(after.templateVersion, before.templateVersion); assert.equal(after.enrolledAt, before.enrolledAt) }
      else assert.ok(after.enrolledAt && after.updatedAt)
    }
  } else if (['M04','M05','M06'].includes(scenario)) {
    const jwt = scenario === 'M05' ? await login() : null
    await faceLogin()
    if (scenario === 'M04') {
      await page.waitForURL(url => url.pathname === '/face/manage', { timeout: 20000 })
      const newToken = await token(); assert.ok(newToken); await me(newToken)
    } else {
      const expected = scenario === 'M05' ? '人脸验证未通过，请重试或使用密码登录'
        : ({ MULTI_FACE: '请确保仅本人入镜后重新开始', LOW_QUALITY: '画面质量不足，请调整光线、距离和姿态', LIVENESS_FAILED: '人脸验证未通过，请按提示重新完成动作' }[variant] || '未检测到合格人脸，请调整位置后重新开始')
      await heading(expected).waitFor({ timeout: 20000 })
      assert.ok(page.url().includes('/face/login'))
      if (jwt) { assert.equal(await token(), jwt); await me(jwt) }
    }
  } else if (['M08','M09','M10'].includes(scenario)) {
    const jwt = await login(scenario === 'M10' ? 'admin' : 'viewer')
    if (scenario === 'M09') {
      await faceLogin(); await heading('人脸服务暂不可用，可继续使用密码登录').waitFor()
      await page.getByRole('button', { name: '使用密码登录', exact: true }).click()
      await page.waitForURL(url => url.pathname !== '/face/login')
      await page.goto('/face/manage'); await page.locator('.face-overview').waitFor()
    }
    if (scenario === 'M10') {
      assert.equal((await status(jwt)).roleRestricted, true)
      assert.equal(await page.getByRole('button', { name: '开始登记', exact: true }).count(), 0)
    }
    await revoke(scenario === 'M08')
    assert.equal((await status(jwt)).status, 'REVOKED'); await me(jwt)
    if (scenario === 'M10') { await page.goto('/face/register'); await heading('当前角色不支持采集').waitFor() }
  } else if (scenario === 'M12') {
    const jwt = await login()
    await page.goto('/face/register'); await page.locator('.face-checkbox').click()
    await page.locator('#face-password').fill('123456')
    await page.getByRole('button', { name: '验证密码并开始采集' }).click()
    await heading('操作过于频繁，请稍后重试').waitFor()
    await page.locator('.face-cooldown').waitFor()
    assert.equal(await page.getByRole('button', { name: '重新开始', exact: true }).isDisabled(), true)
    const count = calls.length; await page.waitForTimeout(1100); assert.equal(calls.length, count, 'No automatic retries')
    await me(jwt)
    await page.evaluate(() => sessionStorage.setItem('population_user_v2', JSON.stringify({ accessToken: 'invalid-fixture-token', tokenType: 'Bearer' })))
    await page.goto('/face/manage'); await page.waitForURL('**/login**'); assert.ok(!(await token()))
  } else if (scenario === 'M13') {
    const jwt = await login(); const before = await status(jwt)
    const response = await context.request.post('/api/auth/logout', { headers: { Authorization: `Bearer ${jwt}` } })
    assert.equal(response.status(), 200); await me(jwt, 401)
    await page.reload(); await page.waitForURL('**/login**')
    const fresh = await login(); assert.equal((await status(fresh)).templateVersion, before.templateVersion)
  }
  const publicCalls = calls.filter(c => c.path.startsWith('/api/auth/face/'))
  assert.ok(publicCalls.every(c => !c.bearer), 'Public face endpoints must not carry Bearer')
  const uploads = uploadAudit
  assert.ok(uploads.every(c => c.jpeg && c.frames === (variant === 'eight' ? 8 : 6) && c.fields.every(f => ['frames','username','challengeId'].includes(f))), 'Ordered repeated JPEG frames must match policy')
  if (['M01','M02','M03','M04','M05','M06','M07','M11','M14'].includes(scenario)) assert.ok(uploads.length > 0, 'A real multipart upload must be observed')
  assert.deepEqual(errors, [], 'No browser runtime errors')
  await mkdir('test-results/face-handoff', { recursive: true })
  await page.waitForTimeout(350)
  await page.screenshot({ path: `test-results/face-handoff/${scenario}${variant ? '-'+variant : ''}.png`, fullPage: true })
  console.log(JSON.stringify({ scenario, variant, result: 'PASS', requests: calls.length, uploads: uploads.map(c => ({ frames: c.frames, jpeg: c.jpeg })) }))
} catch (error) {
  await mkdir('test-results/face-handoff', { recursive: true })
  await page.screenshot({ path: `test-results/face-handoff/${scenario}${variant ? '-'+variant : ''}-failed.png`, fullPage: true })
  console.error(JSON.stringify({ scenario, variant, result: 'FAIL', reason: error.message, browserErrors: errors }))
  process.exitCode = 1
} finally { await browser.close() }
