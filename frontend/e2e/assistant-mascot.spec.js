import { test, expect } from './fixtures.js'
import { loginAs, USERS } from './helpers/auth.js'

test('管理员登录进入工作台，可从机器人打开政策助手并返回', async ({ page }) => {
  await loginAs(page, USERS.admin)
  await expect(page).toHaveURL(/\/home$/)
  await expect(page.getByRole('heading', { name: '工作台', exact: true })).toBeVisible()

  const robot = page.getByRole('link', { name: '打开政务智能办理助手' })
  await robot.click()
  await expect(page).toHaveURL(/\/assistant\/policy$/)
  await expect(page.getByPlaceholder(/请输入业务办理问题/)).toBeVisible()
  await expect(page.getByText('办理任务核验台', { exact: true })).toBeVisible()

  await page.getByRole('link', { name: '返回工作台', exact: true }).click()
  await expect(page).toHaveURL(/\/home$/)
  await robot.focus()
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(/\/assistant\/policy$/)
})

test('浮动入口和助手页机器人都能自由拖动，松手不触发跳转，支持跨尺寸还原', async ({ page }) => {
  await loginAs(page, USERS.admin)
  const entry = page.getByRole('link', { name: '打开政务智能办理助手' })
  const hero = page.locator('.hero-mascot')
  async function drag(target, x, y) {
    await target.hover()
    await page.mouse.down()
    await page.mouse.move(x, y, { steps: 8 })
    await page.mouse.up()
    await expect.poll(async () => {
      const box = await target.boundingBox()
      return box && Math.hypot(box.x + box.width / 2 - x, box.y + box.height / 2 - y)
    }).toBeLessThan(3)
  }

  const x = Math.round(page.viewportSize().width * .74)
  await drag(entry, x, 265)
  await expect(page).toHaveURL(/\/home$/)
  await page.reload()
  await expect(entry).toBeVisible()
  const saved = await entry.boundingBox()
  expect(Math.abs(saved.x + saved.width / 2 - x)).toBeLessThan(3)
  await page.setViewportSize({ width: 390, height: 740 })
  await expect(entry).toBeInViewport({ ratio: 1 })
  await drag(entry, 111, 432)
  await expect(page).toHaveURL(/\/home$/)
  await entry.focus()
  await page.keyboard.press('ArrowRight')
  const shifted = await entry.boundingBox()
  expect(Math.abs(shifted.x + shifted.width / 2 - 119)).toBeLessThan(3)
  await entry.click()
  await expect(page).toHaveURL(/\/assistant\/policy$/)
  await drag(hero, 90, 495)
  await expect(page.locator('body > .hero-mascot')).toBeVisible()
  await page.getByRole('button', { name: '还原机器人位置' }).click()
  await expect(page.locator('.assistant-hero .hero-mascot')).toBeVisible()
  await drag(hero, 245, 475)
  await page.getByRole('link', { name: '返回工作台', exact: true }).click()
  await expect(hero).toHaveCount(0)
  await expect(entry).toBeVisible()
  await entry.focus()
  await page.keyboard.press('Home')
  await expect.poll(async () => (await entry.boundingBox()).x).toBeGreaterThan(250)
})

test('政策助手的眼睛以面罩为中心追随光标', async ({ page }) => {
  await loginAs(page, USERS.population)
  await page.goto('/assistant/policy')
  const head = page.locator('.hero-mascot .robot-head')
  const eyes = head.locator('.robot-eyes')
  await expect(head).toBeVisible()

  const box = await head.boundingBox()
  const centerX = box.x + box.width / 2
  const centerY = box.y + box.height / 2
  const gaze = () => eyes.evaluate(element => {
    const transform = new DOMMatrixReadOnly(getComputedStyle(element).transform)
    return { x: transform.m41, y: transform.m42 }
  })

  // 光标在窗口右半边，但在面罩左侧时，眼睛应向左看。
  const left = centerX - 36
  expect(left).toBeGreaterThan(page.viewportSize().width / 2)
  await page.mouse.move(left, centerY - 28)
  await expect.poll(async () => {
    const { x, y } = await gaze()
    return x < -5 && y < -3
  }).toBe(true)

  await page.mouse.move(centerX + 36, centerY + 28)
  await expect.poll(async () => {
    const { x, y } = await gaze()
    return x > 5 && y > 3 && Math.hypot(x, y) <= 14.1
  }).toBe(true)

  const current = await head.boundingBox()
  await page.mouse.move(current.x + current.width / 2, current.y + current.height / 2)
  await expect.poll(async () => {
    const { x, y } = await gaze()
    return Math.hypot(x, y)
  }).toBeLessThan(2)
})
