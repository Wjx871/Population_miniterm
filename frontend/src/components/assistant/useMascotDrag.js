import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'

// 缩放或弹出软键盘后，可见视口可能比布局视口小，左上角也可能偏移。
export function mascotBounds(view, element) {
  const width = Math.max(0, view.width - element.offsetWidth)
  const height = Math.max(0, view.height - element.offsetHeight)
  const insetX = Math.min(6, width / 2)
  const insetY = Math.min(6, height / 2)
  return {
    left: (view.offsetLeft || 0) + insetX, top: (view.offsetTop || 0) + insetY,
    width: width - 2 * insetX, height: height - 2 * insetY,
    mobile: view.width <= 760,
  }
}

// 记录可移动范围内的相对位置，换屏、旋转和缩放时保持原来的相对落点。
export function mascotRatio(bounds, left, top) {
  const unit = n => Math.max(0, Math.min(1, n))
  return {
    x: bounds.width ? unit((left - bounds.left) / bounds.width) : 0.5,
    y: bounds.height ? unit((top - bounds.top) / bounds.height) : 0.5,
  }
}

export function mascotPoint(bounds, ratio) {
  // 未移动时，桌面沿用侧栏默认位置，手机避开底部操作区。
  const { x, y } = ratio ?? mascotRatio(bounds,
    bounds.left + (bounds.mobile ? bounds.width - 12 : 82),
    bounds.top + bounds.height - (bounds.mobile ? 94 : 204))
  return { left: bounds.left + x * bounds.width, top: bounds.top + y * bounds.height }
}

function loadPosition(key) {
  if (!key) return null
  try {
    const value = JSON.parse(localStorage.getItem(key))
    if ([value?.x, value?.y].every(v => Number.isFinite(v) && v >= 0 && v <= 1)) return value
  } catch { /* 不可用或损坏的偏好不影响拖动 */ }
  return null
}

export function useMascotDrag({ storageKey, docked = false } = {}) {
  const entry = ref(null)
  const bounds = ref(null)
  const ratio = ref(loadPosition(storageKey))
  const dragging = ref(false)
  const floating = computed(() => !docked || !!ratio.value)
  const point = computed(() => bounds.value && floating.value && mascotPoint(bounds.value, ratio.value))
  const positionStyle = computed(() => point.value ? {
    left: point.value.left + 'px', top: point.value.top + 'px',
  } : {})
  const labelAbove = computed(() => point.value && point.value.top + 30 > bounds.value.top + bounds.value.height)
  let start = null
  let moved = false

  function measure() {
    if (!entry.value) return
    const view = window.visualViewport || { width: window.innerWidth, height: window.innerHeight }
    bounds.value = mascotBounds(view, entry.value)
  }

  function remember() {
    if (!storageKey) return
    try {
      if (ratio.value) localStorage.setItem(storageKey, JSON.stringify(ratio.value))
      else localStorage.removeItem(storageKey)
    } catch { /* 仅在当前页面生效 */ }
  }

  function reset() {
    ratio.value = null
    remember()
    nextTick(() => entry.value?.focus({ preventScroll: true }))
  }

  function startDrag(event) {
    if (event.button !== 0 || !event.isPrimary || start) return
    const { left, top } = entry.value.getBoundingClientRect()
    start = { id: event.pointerId, x: event.clientX, y: event.clientY, left, top, original: ratio.value }
    moved = false
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', finish)
    window.addEventListener('pointercancel', cancel)
    window.addEventListener('blur', cancel)
  }

  function move(event) {
    if (start?.id !== event.pointerId) return
    const dx = event.clientX - start.x
    const dy = event.clientY - start.y
    if (!moved && Math.hypot(dx, dy) <= (event.pointerType === 'touch' ? 8 : 5)) return
    ratio.value = mascotRatio(bounds.value, start.left + dx, start.top + dy)
    if (moved) return
    moved = dragging.value = true
    // 页首机器人首次拖出时 Teleport 会移动节点，等挂载完成后再捕获指针。
    nextTick(() => {
      if (start?.id !== event.pointerId) return
      try { entry.value?.setPointerCapture?.(event.pointerId) } catch { /* 窗口仍会接收指针事件 */ }
    })
  }

  function clearDrag() {
    dragging.value = false
    start = null
    window.removeEventListener('pointermove', move)
    window.removeEventListener('pointerup', finish)
    window.removeEventListener('pointercancel', cancel)
    window.removeEventListener('blur', cancel)
  }

  function finish(event) {
    if (start?.id !== event.pointerId) return
    if (moved) remember()
    clearDrag()
  }

  function cancel(event) {
    if (!start || (event.type === 'pointercancel' && event.pointerId !== start.id)) return
    ratio.value = start.original
    clearDrag()
  }

  function guardDragClick(event) {
    if (!moved || event.detail === 0) return
    event.preventDefault()
    event.stopPropagation()
  }

  function keyMove(event) {
    if (event.ctrlKey || event.metaKey || event.altKey || start) return
    if (event.key === 'Home') {
      event.preventDefault()
      reset()
      return
    }
    const direction = { ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0] }[event.key]
    if (!direction) return
    event.preventDefault()
    const { left, top } = entry.value.getBoundingClientRect()
    const step = event.shiftKey ? 32 : 8
    ratio.value = mascotRatio(bounds.value, left + direction[0] * step, top + direction[1] * step)
    remember()
    nextTick(() => entry.value?.focus({ preventScroll: true }))
  }

  onMounted(() => {
    measure()
    window.addEventListener('resize', measure)
    window.visualViewport?.addEventListener('resize', measure)
    window.visualViewport?.addEventListener('scroll', measure)
  })
  onBeforeUnmount(() => {
    clearDrag()
    window.removeEventListener('resize', measure)
    window.visualViewport?.removeEventListener('resize', measure)
    window.visualViewport?.removeEventListener('scroll', measure)
  })

  return { entry, dragging, floating, positionStyle, labelAbove, startDrag, guardDragClick, keyMove, reset }
}
