import test from 'node:test'
import assert from 'node:assert/strict'
import { mascotBounds, mascotPoint, mascotRatio } from '../src/components/assistant/useMascotDrag.js'

const robot = { offsetWidth: 78, offsetHeight: 92 }
const desktop = mascotBounds({ width: 1440, height: 900 }, robot)
const phone = mascotBounds({ width: 390, height: 844 }, robot)

test('机器人可停留在任意中间位置，拖出边缘时保留完整控件', () => {
  for (const { left, top } of [{ left: 200, top: 30 }, { left: 1019, top: 653 }, { left: 1300, top: 712 }]) {
    const saved = mascotRatio(desktop, left, top)
    assert.deepEqual(mascotPoint(desktop, saved), { left, top })
  }
  assert.deepEqual(mascotPoint(desktop, mascotRatio(desktop, -20, -15)), { left: 6, top: 6 })
  assert.deepEqual(mascotPoint(desktop, mascotRatio(desktop, 1600, 1050)), { left: 1356, top: 802 })
})

test('缩放、旋转和手机软键盘改变可见区域时，以可移动范围复原相对坐标', () => {
  const saved = mascotRatio(desktop, 681, 404)
  assert.deepEqual(mascotPoint(phone, saved), { left: 156, top: 376 })
  const zoom = mascotBounds({ width: 260, height: 180, offsetLeft: 30, offsetTop: 142 }, robot)
  assert.deepEqual(mascotPoint(zoom, saved), { left: 121, top: 186 })
  assert.deepEqual(mascotPoint(zoom, { x: 1, y: 1 }), { left: 206, top: 224 })
})

test('未移动时桌面和手机分别保留初始位置，超小视窗下不出现负坐标和无效数值', () => {
  assert.deepEqual(mascotPoint(desktop, null), { left: 88, top: 598 })
  assert.deepEqual(mascotPoint(phone, null), { left: 294, top: 652 })
  const tiny = mascotBounds({ width: 56, height: 94 }, robot)
  assert.deepEqual(mascotPoint(tiny, mascotRatio(tiny, -10, 175)), { left: 0, top: 1 })
})
