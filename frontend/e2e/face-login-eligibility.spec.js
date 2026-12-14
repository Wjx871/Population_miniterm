import { test, expect } from '@playwright/test'

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    window.enteredCapture = false
    new MutationObserver(() => {
      if (document.querySelector('.face-camera')) window.enteredCapture = true
    }).observe(document, { childList: true, subtree: true })
    window.cameraCalls = 0
    navigator.mediaDevices.getUserMedia = async () => {
      window.cameraCalls++
      throw new DOMException('Camera intercepted by test', 'NotAllowedError')
    }
  })
})

test('资格拒绝留在账号输入页，不采集，可返回密码登录', async ({ page }) => {
  const message = '当前无法使用人脸登录，请使用密码登录。'
  await page.route('**/api/auth/face/challenge', route => route.fulfill({
    status: 401,
    json: { code: 401, message, data: { errorCode: 'FACE_LOGIN_INELIGIBLE' }, timestamp: Date.now() },
  }))
  await page.goto('/face/login')
  await page.locator('#face-account').fill('fixture')
  await page.getByRole('button', { name: '开始人脸验证' }).click()
  await expect(page.getByRole('alert')).toHaveText(message)
  await expect(page.locator('#face-account')).toHaveValue('fixture')
  await expect(page.locator('video')).toHaveCount(0)
  expect(await page.evaluate(() => window.enteredCapture)).toBe(false)
  expect(await page.evaluate(() => window.cameraCalls)).toBe(0)
  await page.getByRole('button', { name: '改用账号密码登录' }).click()
  await expect(page).toHaveURL(/\/login\?username=fixture/)
})

test('有效挑战进入采集界面', async ({ page }) => {
  // Only exercise the UI transition, without starting a model or a camera.
  await page.route('**/worker-mediapipe.mjs', route => route.abort())
  await page.route('**/api/auth/face/challenge', route => route.fulfill({ json: challenge() }))
  await page.goto('/face/login')
  await page.locator('#face-account').fill('fixture')
  await page.getByRole('button', { name: '开始人脸验证' }).click()
  await expect.poll(() => page.evaluate(() => window.enteredCapture)).toBe(true)
})

function challenge(action = 'TURN_LEFT') {
  const timestamp = Date.now()
  return { code: 200, message: 'ok', timestamp, data: {
    purpose: 'LOGIN', challengeId: 'fixture', action, expiresAt: timestamp + 120000, expiresIn: 120,
    capturePolicy: { targetFrames: 6, captureIntervalMs: 500, maxFrames: 8, maxWidth: 640,
      maxHeight: 480, maxFrameBytes: 204800, maxRequestBytes: 3145728 },
  } }
}

async function enterFace(page) {
  await page.getByRole('tab', { name: '人脸登录' }).click()
  await page.locator('#login-face-username').fill('fixture')
  await page.locator('.face-start-button').click()
}

test('连续切换会取消旧请求，旧响应不会覆盖当前拒绝或触发导航', async ({ page }) => {
  const pending = []
  await page.route('**/api/auth/face/challenge', route => { pending.push(route) })
  await page.goto('/login')
  for (let i = 0; i < 3; i++) {
    await enterFace(page)
    await expect.poll(() => pending.length).toBe(i + 1)
    if (i === 2) break
    const aborted = page.waitForEvent('requestfailed', req => req.url().endsWith('/auth/face/challenge'))
    await page.getByRole('tab', { name: '账号密码' }).click()
    await aborted
    await expect(page.getByPlaceholder('登录密码')).toBeVisible()
  }
  await pending[0].fulfill({ json: challenge() })
  await pending[1].fulfill({ status: 429, json: { code: 429, data: { retryAfterSeconds: 60 } } })
  await expect(page.locator('.face-start-button')).toBeDisabled()
  await pending[2].fulfill({ status: 401, json: { code: 401, data: { errorCode: 'FACE_LOGIN_INELIGIBLE' } } })
  await expect(page.getByRole('alert')).toHaveText('当前无法使用人脸登录，请使用密码登录。')
  await expect(page.locator('.face-start-button')).toBeEnabled()
  await expect(page).toHaveURL(/\/login$/)
  expect(await page.evaluate(() => [window.cameraCalls, window.enteredCapture])).toEqual([0, false])
})

test('虹膜展开时取消，不跳转也不遗留挑战', async ({ page }) => {
  await page.route('**/api/auth/face/challenge', route => route.fulfill({ json: challenge() }))
  await page.goto('/login')
  await enterFace(page)
  await page.locator('.is-phase-expand').evaluate(() => document.querySelector('.auth-mode-tab').click())
  await expect(page.getByPlaceholder('登录密码')).toBeVisible()
  await expect(page.locator('.face-iris-overlay')).toHaveCount(0)
  expect(await page.evaluate(async () => (await import('/src/features/face/loginHandoff.js')).consumePendingFaceLogin())).toBeNull()
  await expect(page).toHaveURL(/\/login$/)
  expect(await page.evaluate(() => window.cameraCalls)).toBe(0)
})

for (const direction of ['左', '右']) for (const reducedMotion of ['reduce', 'no-preference']) {
  test('单次交接、四种锁定姿态与返回释放：' + direction + reducedMotion, async ({ page }) => {
    await page.emulateMedia({ reducedMotion })
    let calls = 0
    await page.route('**/api/auth/face/challenge', route => {
      calls++
      return route.fulfill({ json: challenge(direction === '左' ? 'TURN_LEFT' : 'TURN_RIGHT') })
    })
    // Drive the real flow and canvas without a physical camera or model.
    await page.route('**/features/face/captureSession.js*', route => route.fulfill({
      contentType: 'application/javascript',
      body: `export class CaptureSession {
        start(video, ch, cb) {
          window.clockReceived = ch.__faceClock.receivedAt
          window.progress = cb.onProgress
          cb.onReady()
          this.active = true
        }
        stop() { if (this.active) window.stopped = true; this.active = false }
      }`,
    }))
    await page.addInitScript(() => {
      const arc = CanvasRenderingContext2D.prototype.arc
      CanvasRenderingContext2D.prototype.arc = function(x, y, r, ...rest) {
        if (r === 4 && this.canvas.classList.contains('pose3d-canvas')) {
          window.pointer = Math.round(x - this.canvas.getBoundingClientRect().width / 2)
          window.draws = (window.draws || 0) + 1
        }
        return arc.call(this, x, y, r, ...rest)
      }
    })
    await page.goto('/login')
    await enterFace(page)
    await expect(page.locator('.face-camera')).toBeVisible()
    expect(calls).toBe(1)
    expect(await page.evaluate(() => window.clockReceived)).toBeGreaterThan(0)
    await expect(page.locator('.face-camera video')).toHaveCSS('transform', 'matrix(-1, 0, 0, 1, 0, 0)')
    for (const [phase, sign] of [[0, 0], [1, direction === '左' ? -1 : 1], [2, 0]]) {
      await page.evaluate(phase => window.progress({ phase, stable: 0, hintCode: 'GUIDE' }), phase)
      if (phase === 1) {
        await expect(page.locator('.optical-turn-cue.' + (sign < 0 ? 'is-left' : 'is-right'))).toBeVisible()
        await expect(page.locator('.optical-prompt-sub')).toContainText('向自己' + direction)
      }
      await page.evaluate(phase => window.progress({ phase, stable: 1, hintCode: 'HOLD' }), phase)
      await expect(page.locator('.pose3d-stage.is-tone-locked')).toBeVisible()
      expect(await page.evaluate(() => Math.sign(window.pointer))).toBe(sign)
      const frames = await page.evaluate(() => window.draws)
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
      expect(await page.evaluate(() => window.draws)).toBe(frames)
    }
    await page.goBack()
    await expect(page.getByPlaceholder('登录密码')).toBeVisible()
    expect(await page.evaluate(() => window.stopped)).toBe(true)
    expect(calls).toBe(1)
  })
}

for (const cancel of [false, true]) {
  test(cancel ? '等待挂载期间退出，静默清理' : '取景器挂载超时可重试或返回密码登录', async ({ page }) => {
    // Keep the actual transition and DOM; withhold only the video ref.
    await page.route('**/views/face/FaceScan.vue', async route => {
      const response = await route.fetch()
      const source = await response.text()
      expect(source).toContain('video.value = el')
      await route.fulfill({ response, body: source.replace('video.value = el', 'video.value = null') })
    })
    await page.route('**/api/auth/face/challenge', route => route.fulfill({ json: challenge() }))
    await page.goto('/login')
    await enterFace(page)
    await expect(page.locator('.face-camera')).toBeVisible()
    if (cancel) {
      await page.locator('.face-back-btn').click()
      await expect(page.getByPlaceholder('登录密码')).toBeVisible()
      await page.waitForTimeout(2100)
      await expect(page.locator('.face-result')).toHaveCount(0)
    } else {
      await expect(page.getByRole('heading', { name: '采集界面加载超时' })).toBeVisible()
      await expect(page.getByRole('button', { name: '使用密码登录', exact: true })).toBeEnabled()
      await page.getByRole('button', { name: '重新开始' }).click()
      await expect(page.locator('#face-account')).toBeVisible()
    }
    expect(await page.evaluate(() => window.cameraCalls)).toBe(0)
  })
}

test('密码提交期间不允许并发发起人脸导航', async ({ page }) => {
  let pending
  await page.route('**/api/auth/login', route => { pending = route })
  await page.goto('/login')
  await page.getByPlaceholder('系统管理员账号').fill('fixture')
  await page.getByPlaceholder('登录密码').fill('fixture')
  await page.locator('.login-button').click()
  await expect.poll(() => Boolean(pending)).toBe(true)
  await expect(page.getByRole('tab', { name: '人脸登录' })).toBeDisabled()
  await pending.fulfill({ status: 401, json: { code: 401, message: '账号或密码错误' } })
  await expect(page.getByRole('tab', { name: '人脸登录' })).toBeEnabled()
  await expect(page).toHaveURL(/\/login$/)
})

test('退出采集页会释放采集资源、计时器和动画', async ({ page }) => {
  await page.route('**/api/auth/face/challenge', route => route.fulfill({ json: challenge() }))
  await page.goto('/face/login')
  await page.locator('#face-account').fill('fixture')
  await page.evaluate(async () => {
    const { CaptureSession } = await import('/src/features/face/captureSession.js')
    window.cleanup = { stopped: [], ticks: 0, frames: 0 }
    // Substitute only the device/worker startup; retain CaptureSession.stop and the real ticker.
    CaptureSession.prototype.startResources = function () {
      this.resources = {
        source: { stop: () => window.cleanup.stopped.push('camera') },
        scheduler: { stop: () => window.cleanup.stopped.push('scheduler') },
        adapter: { dispose: () => window.cleanup.stopped.push('worker') },
        smoother: { reset() {} },
      }
      this.callbacks.onReady()
    }
    const dispatch = CaptureSession.prototype.dispatch
    CaptureSession.prototype.dispatch = function (type, ...args) {
      if (type === 'TICK') window.cleanup.ticks++
      return dispatch.call(this, type, ...args)
    }
    const clear = CanvasRenderingContext2D.prototype.clearRect
    CanvasRenderingContext2D.prototype.clearRect = function (...args) {
      if (this.canvas.classList.contains('pose3d-canvas')) window.cleanup.frames++
      return clear.apply(this, args)
    }
  })
  await page.getByRole('button', { name: '开始人脸验证' }).click()
  await expect.poll(() => page.evaluate(() => Math.min(window.cleanup.frames, window.cleanup.ticks))).toBeGreaterThan(1)
  await page.locator('.face-back-btn').click()
  await expect(page.getByPlaceholder('登录密码')).toBeVisible()
  const after = await page.evaluate(() => window.cleanup)
  expect([...after.stopped].sort()).toEqual(['camera', 'scheduler', 'worker'])
  await page.waitForTimeout(300)
  expect(await page.evaluate(() => window.cleanup)).toEqual(after)
})

test('懒加载采集路由期间切回账号密码，拦截过期导航', async ({ page }) => {
  let moduleRequest
  await page.route('**/views/face/FaceScan.vue', route => { moduleRequest = route })
  await page.route('**/api/auth/face/challenge', route => route.fulfill({ json: challenge() }))
  await page.goto('/login')
  await enterFace(page)
  await expect.poll(() => Boolean(moduleRequest)).toBe(true)
  await page.getByRole('tab', { name: '账号密码' }).click()
  await moduleRequest.continue()
  await expect(page.getByPlaceholder('登录密码')).toBeVisible()
  await expect(page.locator('.face-iris-overlay')).toHaveCount(0)
  await expect(page).toHaveURL(/\/login$/)
  expect(await page.evaluate(() => [window.cameraCalls, window.enteredCapture])).toEqual([0, false])
})
