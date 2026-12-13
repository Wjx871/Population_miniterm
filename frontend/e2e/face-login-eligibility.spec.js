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
  await page.route('**/api/auth/face/challenge', route => {
    const timestamp = Date.now()
    return route.fulfill({ json: {
      code: 200, message: 'ok', timestamp,
      data: {
        purpose: 'LOGIN', challengeId: 'fixture', action: 'TURN_LEFT',
        expiresAt: timestamp + 120000, expiresIn: 120,
        capturePolicy: {
          targetFrames: 6, captureIntervalMs: 500, maxFrames: 8, maxWidth: 640,
          maxHeight: 480, maxFrameBytes: 204800, maxRequestBytes: 3145728,
        },
      },
    } })
  })
  await page.goto('/face/login')
  await page.locator('#face-account').fill('fixture')
  await page.getByRole('button', { name: '开始人脸验证' }).click()
  await expect.poll(() => page.evaluate(() => window.enteredCapture)).toBe(true)
})
