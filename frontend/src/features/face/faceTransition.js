import { reactive } from 'vue'

// Coordinates the optical iris transition across /login <-> /face/login and /face/manage -> /face/register.
// Automatically skips animations when prefers-reduced-motion is enabled or when invoked programmatically without pointer coordinates.
export const irisTransition = reactive({
  active: false,
  phase: 'idle', // 'idle' | 'expand' | 'reveal'
  theme: 'to-studio', // 'to-studio' | 'to-login'
  originX: '50%',
  originY: '50%',
})

let expandTimer = 0
let finishTimer = 0
let activeRunToken = 0
let resolvePendingExpand = null

function prefersReducedMotion() {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

export function clearIrisTimers() {
  if (expandTimer) {
    window.clearTimeout(expandTimer)
    expandTimer = 0
  }
  if (finishTimer) {
    window.clearTimeout(finishTimer)
    finishTimer = 0
  }
  if (resolvePendingExpand) {
    const done = resolvePendingExpand
    resolvePendingExpand = null
    done(false)
  }
}

export function resetIrisTransition() {
  activeRunToken++
  clearIrisTimers()
  irisTransition.active = false
  irisTransition.phase = 'idle'
}

/**
 * Resolve the screen center of a trigger element or pointer event for the iris focal point.
 */
export function resolveTransitionOrigin(event) {
  if (typeof window === 'undefined') return { x: '50%', y: '50%' }
  const target = event?.currentTarget || event?.target
  if (target && typeof target.getBoundingClientRect === 'function') {
    const rect = target.getBoundingClientRect()
    if (rect.width > 0 && rect.height > 0) {
      return {
        x: `${Math.round(rect.left + rect.width / 2)}px`,
        y: `${Math.round(rect.top + rect.height / 2)}px`,
      }
    }
  }
  if (Number.isFinite(event?.clientX) && Number.isFinite(event?.clientY) && (event.clientX || event.clientY)) {
    return {
      x: `${Math.round(event.clientX)}px`,
      y: `${Math.round(event.clientY)}px`,
    }
  }
  return { x: '50%', y: '50%' }
}

/**
 * Run a smooth optical iris transition wrapping a Vue Router navigation callback.
 * Falls back to immediate navigation under reduced-motion or headless/non-DOM environments.
 */
export async function runOpticalIrisNavigation(navigate, { theme = 'to-studio', origin = null, signal } = {}) {
  if (signal?.aborted) return
  if (typeof window === 'undefined' || prefersReducedMotion()) {
    resetIrisTransition()
    await navigate()
    return
  }

  const token = ++activeRunToken
  clearIrisTimers()
  irisTransition.theme = theme
  irisTransition.originX = origin?.x || '50%'
  irisTransition.originY = origin?.y || '50%'
  irisTransition.phase = 'expand'
  irisTransition.active = true

  const cancel = () => {
    if (token === activeRunToken) resetIrisTransition()
  }
  signal?.addEventListener('abort', cancel, { once: true })
  const completedExpand = await new Promise((resolve) => {
    resolvePendingExpand = resolve
    expandTimer = window.setTimeout(() => {
      expandTimer = 0
      resolvePendingExpand = null
      resolve(true)
    }, 320)
  })

  if (!completedExpand || signal?.aborted || token !== activeRunToken) {
    signal?.removeEventListener('abort', cancel)
    return
  }

  try {
    await navigate()
  } finally {
    signal?.removeEventListener('abort', cancel)
    if (token === activeRunToken) {
      // Allow one paint frame for the destination view before revealing it cleanly.
      const reveal = () => {
        if (token !== activeRunToken) return
        irisTransition.phase = 'reveal'
        finishTimer = window.setTimeout(() => {
          finishTimer = 0
          if (token === activeRunToken) {
            irisTransition.active = false
            irisTransition.phase = 'idle'
          }
        }, 360)
      }
      if (typeof window.requestAnimationFrame === 'function') {
        window.requestAnimationFrame(reveal)
      } else {
        reveal()
      }
    }
  }
}
