<template>
  <div
    class="pose3d-stage"
    :class="[`is-mode-${motionMode}`, `is-tone-${tone}`, { 'is-ready': ready }]"
    aria-hidden="true"
  >
    <canvas ref="canvasRef" class="pose3d-canvas"></canvas>

    <!-- Clean dedicated caption strip with generous clearance below azimuth scale -->
    <div class="pose3d-caption">
      <span class="pose3d-caption-dot"></span>
      <span class="pose3d-caption-text">{{ motionCaption }}</span>
    </div>
  </div>
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'

const props = defineProps({
  ready: { type: Boolean, default: false },
  phase: { type: Number, default: 0 },
  direction: { type: String, default: '左' },
  tone: { type: String, default: 'guiding' },
  hintCode: { type: String, default: '' },
})

const canvasRef = ref(null)

const motionMode = computed(() => {
  if (!props.ready) return 'idle'
  if (props.hintCode === 'TOO_FAR') return 'move-closer'
  if (props.hintCode === 'TOO_CLOSE') return 'move-back'
  if (props.tone === 'locked') return 'locked'
  if (props.phase === 1) return props.direction === '左' ? 'turn-left' : 'turn-right'
  if (props.phase === 2) return props.direction === '左' ? 'return-from-left' : 'return-from-right'
  return 'front'
})

const motionCaption = computed(() => {
  if (!props.ready) return '姿态示范准备中'
  if (props.hintCode === 'TOO_FAR') return '请略微靠近镜头'
  if (props.hintCode === 'TOO_CLOSE') return '请略微远离镜头'
  if (props.tone === 'locked') return '姿态已锁定 · 保持静止'
  if (props.phase === 1) return `示范：向${props.direction}平稳转头约 25°`
  if (props.phase === 2) return '示范：缓慢回正至 0° 正视镜头'
  return '示范：平视镜头 · 面部居中 0°'
})

// ---------------------------------------------------------------------------
// Parametric Sculptural 3D Bust Mesh (Apple Face ID / Braun Ceramic Style)
// Anatomically contoured cranium, brow ridge, eye sockets, nose bridge,
// cheekbones, chin taper, and minimal neck pedestal — zero cartoon features.
// ---------------------------------------------------------------------------
function buildSculptedHeadMesh() {
  const latSteps = 22
  const lonSteps = 32
  const verts = []

  for (let i = 0; i <= latSteps; i++) {
    const v = i / latSteps // 0 = crown top, 1 = chin/neck base
    const phi = v * Math.PI
    const sinP = Math.sin(phi)
    const cosP = Math.cos(phi)

    for (let j = 0; j < lonSteps; j++) {
      const u = j / lonSteps
      const theta = u * Math.PI * 2 // 0 = +Z front face, PI/2 = +X right, -PI/2 = -X left
      const sinT = Math.sin(theta)
      const cosT = Math.cos(theta)

      // Base cranial ellipsoid
      let rx = 0.78
      let ry = 1.02
      let rz = 0.86

      // Narrow lower jaw & chin organically (classic sculptural head proportion)
      if (v > 0.58) {
        const jawT = (v - 0.58) / 0.42
        const taper = 1 - 0.32 * Math.pow(jawT, 1.3)
        rx *= taper
        rz *= 1 - 0.2 * Math.pow(jawT, 1.35)
      }

      // Slight temple compression for refined architectural silhouette
      const templeBand = Math.exp(-Math.pow((v - 0.42) / 0.14, 2))
      rx -= 0.035 * templeBand * Math.pow(Math.abs(sinT), 2)

      let x = rx * sinP * sinT
      let y = -ry * cosP // +Y downward for canvas projection
      let z = rz * sinP * cosT

      // Front-hemisphere sculptural anatomy (cosT > 0)
      if (cosT > 0) {
        const front = Math.pow(cosT, 1.6)
        const absAngle = Math.abs(Math.atan2(sinT, cosT))

        // Forehead brow ridge
        const brow = Math.exp(-Math.pow((v - 0.41) / 0.065, 2)) * Math.exp(-Math.pow(absAngle / 0.52, 2))
        z += 0.075 * brow

        // Subtle orbital eye socket hollows (sculptural, no dots)
        const eyeL = Math.exp(-Math.pow((v - 0.49) / 0.055, 2)) * Math.exp(-Math.pow((absAngle - 0.34) / 0.17, 2))
        z -= 0.085 * eyeL * front

        // Prominent sculptural nose bridge & tip (clearly projects in profile when turned 25-32°)
        const noseVertical = Math.exp(-Math.pow((v - 0.57) / 0.105, 2))
        const noseTip = Math.exp(-Math.pow((v - 0.635) / 0.048, 2))
        const noseWidth = Math.exp(-Math.pow(absAngle / 0.145, 2))
        z += (0.19 * noseVertical + 0.13 * noseTip) * noseWidth * front

        // Zygomatic cheekbone planes
        const cheek = Math.exp(-Math.pow((v - 0.6) / 0.085, 2)) * Math.exp(-Math.pow((absAngle - 0.52) / 0.22, 2))
        z += 0.065 * cheek * front
        x += Math.sign(sinT) * 0.035 * cheek

        // Subtle philtrum / mouth volume + chin prominence
        const lipVol = Math.exp(-Math.pow((v - 0.745) / 0.05, 2)) * Math.exp(-Math.pow(absAngle / 0.25, 2))
        const chinVol = Math.exp(-Math.pow((v - 0.88) / 0.068, 2)) * Math.exp(-Math.pow(absAngle / 0.26, 2))
        z += (0.06 * lipVol + 0.095 * chinVol) * front
      }

      // Subtle ear relief on left/right sides
      const earSide = Math.exp(-Math.pow((Math.abs(Math.atan2(sinT, cosT)) - Math.PI / 2) / 0.16, 2))
      const earVert = Math.exp(-Math.pow((v - 0.56) / 0.095, 2))
      x += Math.sign(sinT) * 0.048 * earSide * earVert

      verts.push({ x, y, z, v, u })
    }
  }

  // Build quad faces split into triangles
  const faces = []
  for (let i = 0; i < latSteps; i++) {
    for (let j = 0; j < lonSteps; j++) {
      const nextJ = (j + 1) % lonSteps
      const a = i * lonSteps + j
      const b = i * lonSteps + nextJ
      const c = (i + 1) * lonSteps + nextJ
      const d = (i + 1) * lonSteps + j
      if (i > 0) faces.push([a, b, c])
      if (i < latSteps - 1) faces.push([a, c, d])
    }
  }

  // Build neck column (subtle sculptural pedestal)
  const neckRings = 5
  const neckSegs = 20
  const neckBaseIdx = verts.length
  for (let r = 0; r <= neckRings; r++) {
    const t = r / neckRings
    const y = 0.86 + t * 0.44
    const radX = 0.36 + t * 0.18
    const radZ = 0.34 + t * 0.12
    for (let s = 0; s < neckSegs; s++) {
      const ang = (s / neckSegs) * Math.PI * 2
      verts.push({
        x: Math.sin(ang) * radX,
        y,
        z: Math.cos(ang) * radZ - 0.06,
        v: 1,
        u: s / neckSegs,
        isNeck: true,
      })
    }
  }
  for (let r = 0; r < neckRings; r++) {
    for (let s = 0; s < neckSegs; s++) {
      const nextS = (s + 1) % neckSegs
      const a = neckBaseIdx + r * neckSegs + s
      const b = neckBaseIdx + r * neckSegs + nextS
      const c = neckBaseIdx + (r + 1) * neckSegs + nextS
      const d = neckBaseIdx + (r + 1) * neckSegs + s
      faces.push([a, b, c])
      faces.push([a, c, d])
    }
  }

  // Curated geodesic meridian & brow/cheek reference curves for optical telemetry aesthetic
  const meridianFront = []
  for (let i = 3; i <= latSteps - 1; i++) {
    meridianFront.push(i * lonSteps + 0) // u = 0 -> front facial centerline
  }
  const browRing = []
  const eyeRing = []
  for (let j = -5; j <= 5; j++) {
    const idxJ = (j + lonSteps) % lonSteps
    browRing.push(9 * lonSteps + idxJ)
    eyeRing.push(11 * lonSteps + idxJ)
  }

  return { verts, faces, meridianFront, browRing, eyeRing }
}

const MESH = buildSculptedHeadMesh()

const TONE_RGB = {
  preparing: [91, 115, 136],
  guiding: [15, 138, 126],
  locked: [5, 150, 105],
  adjust: [217, 119, 6],
  warning: [200, 50, 50],
}

function easeInOutCubic(t) {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2
}

// Compute smooth target yaw (deg), pitch (deg), and scale for the active guidance mode
function samplePoseKinematics(mode, elapsedSec, reduced) {
  if (reduced) {
    if (mode === 'turn-left') return { yawDeg: -26, pitchDeg: 0, scale: 1 }
    if (mode === 'turn-right') return { yawDeg: 26, pitchDeg: 0, scale: 1 }
    if (mode === 'move-closer') return { yawDeg: 0, pitchDeg: 0, scale: 1.07 }
    if (mode === 'move-back') return { yawDeg: 0, pitchDeg: 0, scale: 0.9 }
    return { yawDeg: 0, pitchDeg: 0, scale: 1 }
  }

  if (mode === 'turn-left' || mode === 'turn-right') {
    const sign = mode === 'turn-left' ? -1 : 1
    const cycle = (elapsedSec % 2.9) / 2.9
    let p = 0
    if (cycle < 0.14) p = 0
    else if (cycle < 0.48) p = easeInOutCubic((cycle - 0.14) / 0.34)
    else if (cycle < 0.72) p = 1
    else if (cycle < 0.94) p = 1 - easeInOutCubic((cycle - 0.72) / 0.22)
    else p = 0
    return { yawDeg: sign * 30 * p, pitchDeg: 2 * Math.sin(p * Math.PI), scale: 1 }
  }

  if (mode === 'return-from-left' || mode === 'return-from-right') {
    const startSign = mode === 'return-from-left' ? -1 : 1
    const cycle = (elapsedSec % 2.5) / 2.5
    let p = 0
    if (cycle < 0.14) p = 1
    else if (cycle < 0.54) p = 1 - easeInOutCubic((cycle - 0.14) / 0.4)
    else if (cycle < 0.82) p = 0
    else p = easeInOutCubic((cycle - 0.82) / 0.18)
    return { yawDeg: startSign * 28 * p, pitchDeg: 0, scale: 1 }
  }

  if (mode === 'move-closer') {
    const w = 0.5 - 0.5 * Math.cos(elapsedSec * 2.8)
    return { yawDeg: 0, pitchDeg: 0, scale: 0.9 + 0.18 * w }
  }

  if (mode === 'move-back') {
    const w = 0.5 - 0.5 * Math.cos(elapsedSec * 2.8)
    return { yawDeg: 0, pitchDeg: 0, scale: 1.08 - 0.18 * w }
  }

  if (mode === 'locked') {
    return { yawDeg: 0, pitchDeg: 0, scale: 1.03 }
  }

  // Calm front alignment micro-breath
  return {
    yawDeg: Math.sin(elapsedSec * 1.15) * 3.5,
    pitchDeg: Math.cos(elapsedSec * 1.6) * 1.6,
    scale: 1,
  }
}

let rafId = 0
let startTs = 0
let reducedMotion = false
let mq = null

function drawFrame(now) {
  const canvas = canvasRef.value
  if (!canvas) return
  const rect = canvas.getBoundingClientRect()
  if (!rect.width || !rect.height) return

  const dpr = Math.min(window.devicePixelRatio || 1, 2)
  const w = Math.round(rect.width * dpr)
  const h = Math.round(rect.height * dpr)
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w
    canvas.height = h
  }

  const ctx = canvas.getContext('2d')
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  const cw = rect.width
  const ch = rect.height
  ctx.clearRect(0, 0, cw, ch)

  const mode = motionMode.value
  const accent = TONE_RGB[props.tone] || TONE_RGB.guiding
  const accentCss = `rgb(${accent[0]}, ${accent[1]}, ${accent[2]})`
  const elapsed = (now - startTs) / 1000
  const { yawDeg, pitchDeg, scale } = samplePoseKinematics(mode, elapsed, reducedMotion)

  const cx = cw * 0.5
  const orbitCy = ch - 52 // Generous 52px bottom clearance for labels + caption strip
  const orbitRx = Math.min(116, cw * 0.36)
  const orbitRy = 22

  // 1. Subtle architectural crosshair & elliptical azimuth track
  ctx.save()
  ctx.strokeStyle = 'rgba(15, 36, 56, 0.055)'
  ctx.lineWidth = 1
  ctx.beginPath()
  ctx.moveTo(22, ch * 0.41)
  ctx.lineTo(cw - 22, ch * 0.41)
  ctx.moveTo(cx, 14)
  ctx.lineTo(cx, orbitCy + orbitRy + 4)
  ctx.stroke()

  // Azimuth track ellipse
  ctx.strokeStyle = 'rgba(15, 36, 56, 0.13)'
  ctx.lineWidth = 1.15
  ctx.beginPath()
  ctx.ellipse(cx, orbitCy, orbitRx, orbitRy, 0, 0, Math.PI * 2)
  ctx.stroke()

  // Fine dashed inner azimuth track
  ctx.setLineDash([2, 5])
  ctx.strokeStyle = 'rgba(15, 36, 56, 0.14)'
  ctx.beginPath()
  ctx.ellipse(cx, orbitCy, orbitRx - 7, orbitRy - 2, 0, 0, Math.PI * 2)
  ctx.stroke()
  ctx.setLineDash([])

  // 2. Calibrated azimuth ticks (-25°, 0°, +25°) & active sector sweep
  const angleToOrbitPt = (deg) => {
    // 0° sits at front-center bottom of ellipse (PI/2); -deg goes left, +deg goes right
    const rad = Math.PI / 2 - (deg * Math.PI) / 180
    return {
      x: cx + orbitRx * Math.cos(rad),
      y: orbitCy + orbitRy * Math.sin(rad),
      rad,
    }
  }

  // Highlight active target sector arc on azimuth ring
  if (mode === 'turn-left' || mode === 'turn-right') {
    const targetDeg = mode === 'turn-left' ? -28 : 28
    const startRad = Math.PI / 2
    const endRad = Math.PI / 2 - (targetDeg * Math.PI) / 180
    const anticlockwise = targetDeg > 0

    // Filled translucent calibration wedge from center
    ctx.beginPath()
    ctx.moveTo(cx, orbitCy)
    ctx.ellipse(cx, orbitCy, orbitRx, orbitRy, 0, startRad, endRad, anticlockwise)
    ctx.closePath()
    ctx.fillStyle = `rgba(${accent[0]}, ${accent[1]}, ${accent[2]}, 0.13)`
    ctx.fill()

    // Bold perimeter target arc
    ctx.beginPath()
    ctx.ellipse(cx, orbitCy, orbitRx, orbitRy, 0, startRad, endRad, anticlockwise)
    ctx.strokeStyle = accentCss
    ctx.lineWidth = 2.6
    ctx.lineCap = 'round'
    ctx.stroke()
  }

  // Dynamic live radial pointer following the 3D head's exact yawDeg
  const livePt = angleToOrbitPt(yawDeg)
  ctx.beginPath()
  ctx.moveTo(cx, orbitCy)
  ctx.lineTo(livePt.x, livePt.y)
  ctx.strokeStyle = `rgba(${accent[0]}, ${accent[1]}, ${accent[2]}, 0.55)`
  ctx.lineWidth = 1.5
  ctx.stroke()

  ctx.beginPath()
  ctx.arc(livePt.x, livePt.y, 4, 0, Math.PI * 2)
  ctx.fillStyle = accentCss
  ctx.fill()

  // Degree tick marks & crisp non-overlapping labels
  const markers = [
    { deg: -25, label: '-25°', active: mode === 'turn-left' },
    { deg: 0, label: '0°', active: mode === 'front' || mode === 'locked' || mode.startsWith('return') },
    { deg: 25, label: '+25°', active: mode === 'turn-right' },
  ]
  ctx.font = '600 10px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'top'
  for (const m of markers) {
    const p = angleToOrbitPt(m.deg)
    ctx.beginPath()
    ctx.moveTo(p.x, p.y - 2)
    ctx.lineTo(p.x, p.y + 5)
    ctx.strokeStyle = m.active ? accentCss : 'rgba(15, 36, 56, 0.28)'
    ctx.lineWidth = m.active ? 2 : 1.2
    ctx.stroke()

    ctx.fillStyle = m.active ? accentCss : '#556b7d'
    ctx.fillText(m.label, p.x, p.y + 7)
  }

  // Directional side chevrons for turn / return guidance
  if (mode === 'turn-left' || mode === 'turn-right') {
    const isLeft = mode === 'turn-left'
    const nudge = reducedMotion ? 0 : Math.sin(elapsed * 3.6) * 4
    const baseX = isLeft ? cx - orbitRx + 8 + nudge : cx + orbitRx - 8 - nudge
    const dir = isLeft ? -1 : 1
    const yMid = ch * 0.41
    ctx.strokeStyle = accentCss
    ctx.lineWidth = 2.2
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    ctx.beginPath()
    ctx.moveTo(baseX - dir * 16, yMid)
    ctx.lineTo(baseX, yMid)
    ctx.moveTo(baseX - dir * 8, yMid - 7)
    ctx.lineTo(baseX, yMid)
    ctx.lineTo(baseX - dir * 8, yMid + 7)
    ctx.stroke()
  } else if (mode === 'return-from-left' || mode === 'return-from-right') {
    const nudge = reducedMotion ? 0 : Math.sin(elapsed * 3.8) * 3.5
    const yMid = ch * 0.41
    ctx.strokeStyle = accentCss
    ctx.lineWidth = 2
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    // Left arrow pointing inward
    const lx = cx - orbitRx + 14 + nudge
    ctx.beginPath()
    ctx.moveTo(lx - 14, yMid)
    ctx.lineTo(lx, yMid)
    ctx.moveTo(lx - 6, yMid - 6)
    ctx.lineTo(lx, yMid)
    ctx.lineTo(lx - 6, yMid + 6)
    ctx.stroke()
    // Right arrow pointing inward
    const rxPos = cx + orbitRx - 14 - nudge
    ctx.beginPath()
    ctx.moveTo(rxPos + 14, yMid)
    ctx.lineTo(rxPos, yMid)
    ctx.moveTo(rxPos + 6, yMid - 6)
    ctx.lineTo(rxPos, yMid)
    ctx.lineTo(rxPos + 6, yMid + 6)
    ctx.stroke()
  }
  ctx.restore()

  // 3. Transform, project, depth-sort, and shade the 3D sculpted head mesh
  const yaw = (yawDeg * Math.PI) / 180
  const pitch = (pitchDeg * Math.PI) / 180
  const cosY = Math.cos(yaw)
  const sinY = Math.sin(yaw)
  const cosP = Math.cos(pitch)
  const sinP = Math.sin(pitch)

  const headCenterY = ch * 0.41
  const fov = 320
  const camDist = 4.6
  const meshScale = 53 * scale

  const transformed = MESH.verts.map((pt) => {
    // Yaw around Y axis (positive yawDeg turns face toward viewer's right / +X)
    const x1 = pt.x * cosY + pt.z * sinY
    const z1 = -pt.x * sinY + pt.z * cosY
    // Pitch around X axis
    const y2 = pt.y * cosP - z1 * sinP
    const z2 = pt.y * sinP + z1 * cosP

    const persp = fov / (camDist - z2)
    return {
      x: x1,
      y: y2,
      z: z2,
      sx: cx + x1 * persp * (meshScale / 68),
      sy: headCenterY + y2 * persp * (meshScale / 68),
      isNeck: pt.isNeck,
    }
  })

  // Dual studio lighting: warm-neutral upper-left key light + cool teal fill rim light
  const keyLight = { x: -0.45, y: -0.58, z: 0.68 }
  const fillLight = { x: 0.62, y: 0.18, z: 0.76 }

  const drawList = []
  for (let f = 0; f < MESH.faces.length; f++) {
    const [ia, ib, ic] = MESH.faces[f]
    const a = transformed[ia]
    const b = transformed[ib]
    const c = transformed[ic]

    // Face normal via cross product
    const ux = b.x - a.x
    const uy = b.y - a.y
    const uz = b.z - a.z
    const vx = c.x - a.x
    const vy = c.y - a.y
    const vz = c.z - a.z
    let nx = uy * vz - uz * vy
    let ny = uz * vx - ux * vz
    let nz = ux * vy - uy * vx
    const len = Math.hypot(nx, ny, nz) || 1
    nx /= len
    ny /= len
    nz /= len

    // Back-face culling in camera view (+Z faces camera)
    if (nz <= -0.06) continue

    const depth = (a.z + b.z + c.z) / 3
    const ndlKey = Math.max(0, nx * keyLight.x + ny * keyLight.y + nz * keyLight.z)
    const ndlFill = Math.max(0, nx * fillLight.x + ny * fillLight.y + nz * fillLight.z)
    const rim = Math.pow(1 - Math.max(0, nz), 2.1)

    // Ceramic porcelain base shaded cleanly into cool architectural slate shadow
    const isNeck = a.isNeck && b.isNeck && c.isNeck
    const baseR = isNeck ? 208 : 228
    const baseG = isNeck ? 221 : 237
    const baseB = isNeck ? 231 : 244

    const shade = 0.7 + 0.3 * ndlKey + 0.08 * ndlFill
    const r = Math.min(255, Math.round(baseR * shade + rim * accent[0] * 0.24))
    const g = Math.min(255, Math.round(baseG * shade + rim * accent[1] * 0.26))
    const bCol = Math.min(255, Math.round(baseB * shade + rim * accent[2] * 0.24))

    drawList.push({ a, b, c, depth, color: `rgb(${r},${g},${bCol})` })
  }

  // Painter's algorithm back-to-front
  drawList.sort((p, q) => p.depth - q.depth)

  // Subtle floor shadow cast onto the azimuth plate
  ctx.save()
  const shadowGrad = ctx.createRadialGradient(cx + yawDeg * 0.35, orbitCy, 4, cx + yawDeg * 0.35, orbitCy, 36)
  shadowGrad.addColorStop(0, 'rgba(15, 36, 56, 0.16)')
  shadowGrad.addColorStop(1, 'rgba(15, 36, 56, 0)')
  ctx.fillStyle = shadowGrad
  ctx.beginPath()
  ctx.ellipse(cx + yawDeg * 0.35, orbitCy, 36, 9, 0, 0, Math.PI * 2)
  ctx.fill()
  ctx.restore()

  // Draw shaded porcelain sculptural facets
  ctx.lineJoin = 'round'
  for (let k = 0; k < drawList.length; k++) {
    const tri = drawList[k]
    ctx.beginPath()
    ctx.moveTo(tri.a.sx, tri.a.sy)
    ctx.lineTo(tri.b.sx, tri.b.sy)
    ctx.lineTo(tri.c.sx, tri.c.sy)
    ctx.closePath()
    ctx.fillStyle = tri.color
    ctx.fill()
    // Ultra-fine matching stroke seals subpixel seams cleanly
    ctx.strokeStyle = tri.color
    ctx.lineWidth = 0.6
    ctx.stroke()
  }

  // 4. Precision optical telemetry curves (facial centerline meridian + brow contour)
  const drawCurve = (indices, stroke, width) => {
    ctx.beginPath()
    let started = false
    for (const idx of indices) {
      const p = transformed[idx]
      if (p.z < -0.1) continue
      if (!started) {
        ctx.moveTo(p.sx, p.sy)
        started = true
      } else {
        ctx.lineTo(p.sx, p.sy)
      }
    }
    if (started) {
      ctx.strokeStyle = stroke
      ctx.lineWidth = width
      ctx.lineCap = 'round'
      ctx.stroke()
    }
  }

  drawCurve(MESH.meridianFront, `rgba(${accent[0]}, ${accent[1]}, ${accent[2]}, 0.65)`, 1.45)
  drawCurve(MESH.browRing, 'rgba(15, 36, 56, 0.18)', 1.0)
  drawCurve(MESH.eyeRing, `rgba(${accent[0]}, ${accent[1]}, ${accent[2]}, 0.24)`, 0.9)
}

function loop(now) {
  drawFrame(now)
  if (!reducedMotion) {
    rafId = window.requestAnimationFrame(loop)
  }
}

function restartLoop() {
  if (rafId) {
    window.cancelAnimationFrame(rafId)
    rafId = 0
  }
  startTs = performance.now()
  if (reducedMotion) {
    drawFrame(startTs)
  } else {
    rafId = window.requestAnimationFrame(loop)
  }
}

function onMotionChange(e) {
  reducedMotion = e.matches
  restartLoop()
}

onMounted(() => {
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    mq = window.matchMedia('(prefers-reduced-motion: reduce)')
    reducedMotion = mq.matches
    mq.addEventListener('change', onMotionChange)
  }
  restartLoop()
})

watch([motionMode, () => props.tone], () => {
  restartLoop()
})

onBeforeUnmount(() => {
  if (rafId) window.cancelAnimationFrame(rafId)
  mq?.removeEventListener('change', onMotionChange)
})
</script>

<style scoped>
.pose3d-stage {
  --pose-accent: #0f8a7e;
  position: relative;
  width: 100%;
  height: 214px;
  border-radius: 18px;
  background:
    radial-gradient(ellipse 74% 62% at 50% 38%, rgba(255, 255, 255, 0.96) 0%, rgba(235, 243, 248, 0.78) 72%, rgba(224, 235, 243, 0.6) 100%);
  border: 1px solid rgba(15, 36, 56, 0.09);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 1),
    inset 0 -10px 24px rgba(15, 36, 56, 0.03);
  overflow: hidden;
  display: flex;
  flex-direction: column;
}

.pose3d-stage.is-tone-locked {
  --pose-accent: #059669;
  border-color: rgba(5, 150, 105, 0.26);
}

.pose3d-stage.is-tone-adjust {
  --pose-accent: #d97706;
  border-color: rgba(217, 119, 6, 0.26);
}

.pose3d-stage.is-tone-warning {
  --pose-accent: #c83232;
  border-color: rgba(200, 50, 50, 0.26);
}

.pose3d-canvas {
  width: 100%;
  flex: 1;
  min-height: 0;
  display: block;
}

.pose3d-caption {
  height: 30px;
  flex: none;
  padding: 0 12px;
  border-top: 1px solid rgba(15, 36, 56, 0.06);
  background: rgba(255, 255, 255, 0.64);
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  font-size: 12px;
  font-weight: 500;
  color: #365066;
  letter-spacing: 0.2px;
}

.pose3d-caption-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--pose-accent);
  flex: none;
}
</style>
