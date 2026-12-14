<template>
  <div ref="stage" class="policy-evidence-canvas" :class="{ 'is-dragging': dragging, 'is-path-graph': hasPaths }">
    <svg
      ref="svg" class="policy-evidence-svg" :class="{ 'is-compact': compact, 'is-dense': hasPaths && edges.length > 8 }"
      :viewBox="`0 0 ${size.width} ${size.height}`" width="100%" height="100%"
      role="group" tabindex="0" :aria-label="(personal ? '文档关系图' : '政策证据图谱') + '。使用方向键平移，加减键缩放。'"
      @pointerdown="pointerDown" @pointermove="pointerMove" @pointerup="endGesture"
      @pointercancel="endGesture" @pointerleave="leaveCanvas" @lostpointercapture="endGesture"
      @click.capture="guardClick" @keydown.self="handleKeys"
    >
      <defs>
        <marker :id="arrowId" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto">
          <path d="M1 1l6 3-6 3z" fill="context-stroke" />
        </marker>
      </defs>
      <g :transform="`translate(${camera.x} ${camera.y}) scale(${camera.zoom})`">
        <g ref="drawing">
          <g
            v-for="edge in visibleEdges" :key="edge.id" class="policy-evidence-edge" :class="edgeClass(edge)"
            role="button" tabindex="0" :aria-label="edge.description" :aria-pressed="selectedEdgeId === edge.id"
            :data-edge-id="edge.id" @click="$emit('select-edge', edge.id)"
            @keydown.enter.prevent="$emit('select-edge', edge.id)" @keydown.space.prevent="$emit('select-edge', edge.id)"
          >
            <path class="policy-evidence-edge-hit" :d="edge.path" />
            <path class="policy-evidence-edge-line" :d="edge.path" pathLength="1"
              :marker-end="view === 'overview' ? null : `url(#${arrowId})`" />
            <text class="policy-evidence-edge-label" :x="edge.x" :y="edge.y" aria-hidden="true">{{ edge.label }}</text>
          </g>
          <g
            v-for="node in visibleNodes" :key="node.id" class="policy-evidence-node" :class="nodeClass(node)"
            :transform="`translate(${node.x} ${node.y})`" :data-node-id="node.id"
            role="button" tabindex="0" :aria-label="node.label" :aria-pressed="selectedNodeId === node.id"
            @pointerenter="hoverNode($event, node.id)" @pointerleave="hoveredId = null"
            @click="$emit('select-node', node.id)" @dblclick="$emit('expand-node', node.id)"
            @keydown.enter.prevent="$emit('select-node', node.id)" @keydown.space.prevent="$emit('select-node', node.id)"
          >
            <circle class="policy-evidence-node-ring" :r="node.radius + 5" />
            <circle class="policy-evidence-node-disc" :r="node.radius" />
            <text class="policy-evidence-node-text" aria-hidden="true">
              <tspan v-for="(line, index) in node.lines" :key="index" x="0"
                :y="`${(index - (node.lines.length - 1) / 2) * 1.18}em`" dominant-baseline="central">{{ line }}</tspan>
            </text>
          </g>
        </g>
      </g>
    </svg>
    <div v-if="legend.length" class="policy-evidence-legend" aria-label="节点类型">
      <span v-for="item in legend" :key="item.type" :class="`type-${item.type}`"><i></i>{{ item.label }}</span>
    </div>
    <div v-if="tooltip && !dragging" class="policy-evidence-tooltip" aria-hidden="true"
      :style="{ left: `${tooltip.x}px`, top: `${tooltip.y}px` }">{{ tooltip.label }}</div>
  </div>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, useId, watch } from 'vue'
import { forceCollide, forceLink, forceManyBody, forceSimulation, forceX, forceY } from 'd3-force'
import drawingStyle from './policyEvidenceGraph.css?raw'

const props = defineProps({
  nodes: { type: Array, required: true },
  edges: { type: Array, required: true },
  privateDocument: Boolean,
  view: { type: String, required: true },
  selectedNodeId: String,
  selectedEdgeId: String,
  activeEdgeIds: { type: Array, default: () => [] },
  legend: { type: Array, default: () => [] },
})
const emit = defineEmits(['select-node', 'select-edge', 'expand-node', 'zoom-change'])
const stage = ref(null)
const svg = ref(null)
const drawing = ref(null)
const size = shallowRef({ width: 800, height: 460 })
const camera = shallowRef({ x: 0, y: 0, zoom: 1 })
const points = shallowRef(new Map())
const compact = computed(() => size.value.width < 530)
const personal = computed(() => props.privateDocument)
const hasPaths = computed(() => props.nodes.some(node => node.type === 'channel'))
const hoveredId = ref(null)
const dragging = ref(false)
const arrowId = `policy-evidence-arrow-${useId()}`
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')
const pins = new Map()
const pointers = new Map()
let sceneKey = ''
let viewName = ''
let simulation
let physicsNodes = new Map()
let layoutTargets = new Map()
let observer
let gesture
let pinch
let suppressClick = false
let suppressTimer
let layoutFrame = 0
let cameraFrame = 0

const activeEdges = computed(() => new Set(props.activeEdgeIds))
const activeNodes = computed(() => new Set(props.edges.filter(edge => activeEdges.value.has(edge.id)).flatMap(edge => [edge.from, edge.to])))
const visibleNodes = computed(() => props.nodes.filter(node => points.value.has(node.id)).map(node => ({
  ...node, ...points.value.get(node.id), radius: nodeRadius(node), lines: node.lines || labelLines(node),
})))
const positioned = computed(() => new Map(visibleNodes.value.map(node => [node.id, node])))
const visibleEdges = computed(() => props.edges.flatMap(edge => {
  const from = positioned.value.get(edge.from)
  const to = positioned.value.get(edge.to)
  if (!from || !to) return []
  const dx = to.x - from.x
  const dy = to.y - from.y
  const length = Math.hypot(dx, dy)
  if (length <= from.radius + to.radius + 2) return []
  const ux = dx / length
  const uy = dy / length
  const start = { x: from.x + ux * from.radius, y: from.y + uy * from.radius }
  const end = { x: to.x - ux * (to.radius + 2), y: to.y - uy * (to.radius + 2) }
  // 两条款共享多个条件时，交叉点在连线中央，关系名稍靠近所属条款。
  const ratio = edge.quote && !compact.value ? .38 : .5
  return [{
    ...edge, description: `${from.label}，${edge.label}，${to.label}`,
    path: `M${start.x},${start.y}L${end.x},${end.y}`,
    x: start.x + (end.x - start.x) * ratio, y: start.y + (end.y - start.y) * ratio - 5,
  }]
}))
const tooltip = computed(() => {
  const node = positioned.value.get(hoveredId.value)
  if (!node) return null
  const { x, y, zoom } = camera.value
  const screenX = x + node.x * zoom
  const screenY = y + node.y * zoom
  const left = Math.max(8, Math.min(size.value.width - Math.min(240, size.value.width - 16) - 8, screenX - 26))
  const top = screenY - node.radius * zoom - 37
  return { label: node.label, x: left, y: top > 6 ? top : Math.min(size.value.height - 44, screenY + node.radius * zoom + 7) }
})

function nodeRadius(node) {
  if (node.depth === 0) return compact.value ? 30 : 43
  return compact.value ? 25 : 34
}

function labelLines(node) {
  const text = String(node.shortLabel || node.label).trim()
  if (personal.value && node.type === 'condition' && /^本人及配偶在.{2,10}均无合法产权住房$/.test(text)) {
    return ['本人及', '配偶均无', '产权房…']
  }
  const characters = Array.from(text)
  const clause = node.type === 'clause' && text.match(/^(第.{1,3}条)(第.{1,3}项)$/)
  if (clause) return clause.slice(1)
  if (node.type === 'destination' && characters.length === 5) return [text.slice(0, 2), text.slice(2)]
  if (personal.value && node.depth === 2 && characters.length > 8 && characters.length <= 10) {
    return [characters.slice(0, 3).join(''), characters.slice(3, 7).join(''), characters.slice(7).join('')]
  }
  const perLine = 4
  if (characters.length <= perLine) return [text]
  const lastLine = characters.slice(perLine, perLine * 2).join('')
  return [characters.slice(0, perLine).join(''), characters.length > perLine * 2 ? `${lastLine.slice(0, -1)}…` : lastLine]
}

function nodeClass(node) {
  return [`type-${node.type}`, {
    'is-muted': (props.selectedNodeId || props.selectedEdgeId) && props.selectedNodeId !== node.id && !activeNodes.value.has(node.id),
  }]
}

function edgeClass(edge) {
  const active = activeEdges.value.has(edge.id) || props.selectedEdgeId === edge.id
  const nearHover = edge.from === hoveredId.value || edge.to === hoveredId.value
  return {
    'is-active': active, 'is-hovered': nearHover,
    'is-muted': Boolean((props.selectedNodeId || props.selectedEdgeId) && !active && !nearHover),
  }
}

function readSize() {
  const { width, height } = stage.value.getBoundingClientRect()
  const next = { width: Math.round(width), height: Math.round(height) }
  if (next.width && next.height && (next.width !== size.value.width || next.height !== size.value.height)) size.value = next
}

function animateLayout(next, previous) {
  cancelAnimationFrame(layoutFrame)
  if (reducedMotion.matches || !previous.size) {
    points.value = next
    return
  }
  const started = performance.now()
  function move(time) {
    const progress = Math.min(1, (time - started) / 320)
    const fraction = 1 - (1 - progress) ** 3
    points.value = new Map([...next].map(([id, destination]) => {
      const parent = props.edges.find(edge => edge.to === id)?.from
      const from = previous.get(id) || previous.get(parent) || destination
      return [id, { x: from.x + (destination.x - from.x) * fraction, y: from.y + (destination.y - from.y) * fraction }]
    }))
    if (progress < 1) layoutFrame = requestAnimationFrame(move)
  }
  layoutFrame = requestAnimationFrame(move)
}

function arrangeRows(nodes) {
  const { width, height } = size.value
  const order = [0, 1, 2].map(depth => nodes.filter(node => node.depth === depth)).filter(group => group.length)
  const vertical = compact.value
  const inset = vertical ? (hasPaths.value ? 43 : 62) : 57
  const header = hasPaths.value ? (width < 280 ? 62 : 44) : 0
  const depthSpan = vertical ? height - header : width
  const acrossSpan = vertical ? width : height - header
  const capacity = Math.max(2, Math.floor(acrossSpan / (vertical ? 65 : 78)))
  const rows = order.flatMap(group => Array.from({ length: Math.ceil(group.length / capacity) },
    (_, index) => group.slice(index * capacity, (index + 1) * capacity)))
  return rows.flatMap((row, depth) => row.map((node, index) => {
    const level = rows.length === 1 ? depthSpan / 2 : inset + (depthSpan - inset * 2) * depth / (rows.length - 1)
    const spacing = Math.min(acrossSpan / row.length, Math.max(acrossSpan / (row.length + 1), vertical ? 68 : 94))
    const across = acrossSpan / 2 + spacing * (index - (row.length - 1) / 2)
    const x = vertical ? across : level
    const y = header + (vertical ? level : across)
    return { ...node, x, y }
  }))
}

// 关联较多时按条款向周围散开，多条款共用的条件留在中间，避免所有连线挤在同一侧。
function seedClusters(nodes, width, height, paddingTop) {
  const clauses = nodes.filter(node => node.type === 'clause')
  const vertical = width < height
  const span = vertical ? height - paddingTop : width
  const cross = vertical ? width : height - paddingTop
  const lane = span / clauses.length
  const assign = (node, main, side) => {
    if (node.fx != null) return
    node.x = vertical ? side : main
    node.y = (vertical ? main : side) + paddingTop
  }
  const neighbors = nodes.filter(node => node.type !== 'clause').map(node => {
    const ids = props.edges.filter(edge => edge.from === node.id || edge.to === node.id)
      .map(edge => edge.from === node.id ? edge.to : edge.from)
    return { node, ids }
  })
  const shared = neighbors.filter(item => item.ids.length > 1)
  const centers = new Map(clauses.map((clause, index) => [clause.id, lane * (index + .5)]))
  shared.forEach(({ node, ids }, i) => {
    const middle = ids.reduce((sum, id) => sum + centers.get(id), 0) / ids.length
    assign(node, middle, cross * (i + 1) / (shared.length + 1))
  })
  clauses.forEach((clause, index) => {
    const center = centers.get(clause.id)
    assign(clause, center, cross / 2)
    const orbit = neighbors.filter(item => item.ids.length === 1 && item.ids[0] === clause.id)
    orbit.forEach(({ node }, i) => {
      const offset = Math.ceil(i / 2) * (i % 2 ? 1 : -1)
      const start = index === 0 ? Math.PI : index === clauses.length - 1 ? 0 : Math.PI / 2
      const angle = start + 2 * Math.PI * offset / (orbit.length + (shared.length ? 1 : 0))
      assign(node, center + Math.cos(angle) * lane * .36, cross / 2 + Math.sin(angle) * cross * .36)
    })
  })
}

function arrangeForces(nodes) {
  const { width, height } = size.value
  const distance = hasPaths.value ? (compact.value ? 96 : Math.min(184, width * .22))
    : Math.max(compact.value ? 58 : 91, Math.min(compact.value ? 88 : 150, Math.min(width, height) * .26))
  const relations = props.edges.map(edge => ({ source: edge.from, target: edge.to }))
  physicsNodes = new Map(nodes.map(node => [node.id, node]))
  const paddingTop = hasPaths.value ? (width < 280 ? 61 : 40) : compact.value ? 27 : 0
  const clustered = hasPaths.value && nodes.length > 8
  if (clustered) seedClusters(nodes, width, height, paddingTop)
  const constrain = () => {
    for (const node of nodes) {
      if (node.fx != null) continue
      const limit = nodeRadius(node) + 10
      node.vx = Math.max(limit, Math.min(width - limit, node.x + node.vx)) - node.x
      node.vy = Math.max(limit + paddingTop, Math.min(height - limit, node.y + node.vy)) - node.y
    }
  }
  simulation = forceSimulation(nodes).stop().alphaMin(.02).alphaDecay(.046).velocityDecay(.39)
    .force('links', forceLink(relations).id(node => node.id).distance(distance).strength(clustered ? .24 : .73))
    .force('charge', forceManyBody().strength(compact.value ? -135 : -310).distanceMax(distance * 4))
    .force('x', hasPaths.value ? forceX(node => node.x).strength(clustered ? .4 : .15) :
      forceX(width / 2).strength(node => node.type === 'matter' ? .19 : .05))
    .force('y', hasPaths.value ? forceY(node => node.y).strength(clustered ? .4 : .18) :
      forceY(node => height * (compact.value ? .5 : [.49, .36, .57][node.depth]))
        .strength(node => node.type === 'matter' ? .19 : .13))
    .force('collide', forceCollide(node => nodeRadius(node) + (compact.value ? 7 : 13)).iterations(2))
    .force('bounds', constrain)
    .on('tick', paintPhysics)
  simulation.tick(110)
}

function paintPhysics() {
  points.value = new Map([...physicsNodes].map(([id, node]) => [id, { x: node.x, y: node.y }]))
}

function updateScene() {
  const { width, height } = size.value
  const key = JSON.stringify([props.view, width, height, props.nodes.map(node => node.id), props.edges.map(edge => edge.id)])
  if (key === sceneKey) return
  const viewChanged = viewName !== props.view
  sceneKey = key
  viewName = props.view
  const previous = points.value
  simulation?.stop()
  physicsNodes.clear()
  hoveredId.value = null
  const arranged = arrangeRows(props.nodes)
  for (const node of arranged) {
    const pin = pins.get(`${props.view}/${node.id}`)
    if (!pin) continue
    node.fx = node.x = pin.x * width
    node.fy = node.y = pin.y * height
  }
  if (props.view === 'overview') arrangeForces(arranged)
  layoutTargets = new Map(arranged.map(node => [node.id, { x: node.x, y: node.y }]))
  animateLayout(layoutTargets, previous)
  if (viewChanged) animateCamera({ x: 0, y: 0, zoom: 1 })
}

function publishCamera(value) {
  camera.value = value
  emit('zoom-change', value.zoom)
}

function animateCamera(target) {
  cancelAnimationFrame(cameraFrame)
  if (reducedMotion.matches) return publishCamera(target)
  const from = camera.value
  const started = performance.now()
  function move(time) {
    const progress = Math.min(1, (time - started) / 210)
    const weight = 1 - (1 - progress) ** 3
    publishCamera({ x: from.x + (target.x - from.x) * weight, y: from.y + (target.y - from.y) * weight,
      zoom: from.zoom + (target.zoom - from.zoom) * weight })
    if (progress < 1) cameraFrame = requestAnimationFrame(move)
  }
  cameraFrame = requestAnimationFrame(move)
}

function zoomAt(factor, x, y, smooth) {
  const current = camera.value
  const zoom = Math.max(.35, Math.min(3.2, current.zoom * factor))
  const ratio = zoom / current.zoom
  const target = { zoom, x: x - (x - current.x) * ratio, y: y - (y - current.y) * ratio }
  cancelAnimationFrame(cameraFrame)
  if (smooth) animateCamera(target)
  else publishCamera(target)
}

function zoomBy(factor) {
  zoomAt(factor, size.value.width / 2, size.value.height / 2, true)
}

function fit() {
  if (!visibleNodes.value.length) return
  const minX = Math.min(...visibleNodes.value.map(node => node.x - node.radius))
  const maxX = Math.max(...visibleNodes.value.map(node => node.x + node.radius))
  const minY = Math.min(...visibleNodes.value.map(node => node.y - node.radius))
  const maxY = Math.max(...visibleNodes.value.map(node => node.y + node.radius))
  const { width, height } = size.value
  const inset = compact.value ? 24 : 40
  const zoom = Math.max(.35, Math.min(1, (width - 2 * inset) / (maxX - minX), (height - 2 * inset) / (maxY - minY)))
  animateCamera({ zoom, x: (width - (minX + maxX) * zoom) / 2, y: (height - (minY + maxY) * zoom) / 2 })
}

async function focusNode(id) {
  await nextTick()
  const node = physicsNodes.get(id) || layoutTargets.get(id)
  if (!node) return
  const zoom = Math.max(1, camera.value.zoom)
  animateCamera({ zoom, x: size.value.width / 2 - node.x * zoom, y: size.value.height / 2 - node.y * zoom })
}

function point(event) {
  const rect = svg.value.getBoundingClientRect()
  return { x: event.clientX - rect.left, y: event.clientY - rect.top }
}

function wheel(event) {
  event.preventDefault()
  const location = point(event)
  zoomAt(Math.exp(-event.deltaY * .0018), location.x, location.y, false)
}

function handleKeys(event) {
  const offset = { ArrowLeft: [30, 0], ArrowRight: [-30, 0], ArrowUp: [0, 30], ArrowDown: [0, -30] }[event.key]
  if (offset) {
    event.preventDefault()
    animateCamera({ ...camera.value, x: camera.value.x + offset[0], y: camera.value.y + offset[1] })
  } else if (['+', '=', '-'].includes(event.key)) {
    event.preventDefault()
    zoomBy(event.key === '-' ? 1 / 1.2 : 1.2)
  }
}

function hoverNode(event, id) {
  if (event.pointerType === 'mouse' && !dragging.value) hoveredId.value = id
}

function leaveCanvas() {
  hoveredId.value = null
}

function touchGeometry() {
  const [first, second] = pointers.values()
  return { x: (first.x + second.x) / 2, y: (first.y + second.y) / 2,
    distance: Math.max(1, Math.hypot(first.x - second.x, first.y - second.y)) }
}

function pointerDown(event) {
  if (event.button !== 0) return
  if (event.pointerType === 'touch') {
    pointers.set(event.pointerId, point(event))
    if (pointers.size === 2) {
      simulation?.alphaTarget(0)
      cancelAnimationFrame(cameraFrame)
      gesture = null
      dragging.value = true
      pinch = { ...touchGeometry(), camera: camera.value }
      for (const id of pointers.keys()) svg.value.setPointerCapture(id)
      return
    }
    if (pointers.size > 2) return
  }
  if (gesture) return
  suppressClick = false
  const id = event.target.closest('[data-node-id]')?.dataset.nodeId
  gesture = { pointerId: event.pointerId, id, start: point(event) }
}

function pointerMove(event) {
  const current = point(event)
  if (pointers.has(event.pointerId)) pointers.set(event.pointerId, current)
  if (pinch && pointers.size > 1) {
    const geometry = touchGeometry()
    const zoom = Math.max(.35, Math.min(3.2, pinch.camera.zoom * geometry.distance / pinch.distance))
    const ratio = zoom / pinch.camera.zoom
    publishCamera({ zoom, x: geometry.x - (pinch.x - pinch.camera.x) * ratio, y: geometry.y - (pinch.y - pinch.camera.y) * ratio })
    return
  }
  if (!gesture || gesture.pointerId !== event.pointerId) return
  const dx = current.x - gesture.start.x
  const dy = current.y - gesture.start.y
  if (!dragging.value) {
    if (Math.hypot(dx, dy) < 4) return
    gesture.camera = camera.value
    gesture.origin = points.value.get(gesture.id)
    svg.value.setPointerCapture(event.pointerId)
    dragging.value = true
    cancelAnimationFrame(cameraFrame)
    if (gesture.origin) cancelAnimationFrame(layoutFrame)
  }
  if (!gesture.origin) {
    publishCamera({ ...gesture.camera, x: gesture.camera.x + dx, y: gesture.camera.y + dy })
    return
  }
  const x = gesture.origin.x + dx / gesture.camera.zoom
  const y = gesture.origin.y + dy / gesture.camera.zoom
  pins.set(`${props.view}/${gesture.id}`, { x: x / size.value.width, y: y / size.value.height })
  layoutTargets.set(gesture.id, { x, y })
  const node = physicsNodes.get(gesture.id)
  if (props.view === 'overview' && node) {
    node.fx = node.x = x
    node.fy = node.y = y
    if (reducedMotion.matches) simulation.alpha(.28).tick(45)
    else simulation.alphaTarget(.25).restart()
    paintPhysics()
  } else {
    points.value = new Map(points.value).set(gesture.id, { x, y })
  }
}

function endGesture(event) {
  pointers.delete(event.pointerId)
  if (pinch && pointers.size > 1) return
  if (!pinch && gesture?.pointerId !== event.pointerId) return
  pinch = null
  gesture = null
  suppressClick = dragging.value
  dragging.value = false
  simulation?.alphaTarget(0)
  clearTimeout(suppressTimer)
  suppressTimer = setTimeout(() => { suppressClick = false }, 0)
}

function guardClick(event) {
  if (!suppressClick) return
  event.stopPropagation()
  event.preventDefault()
}

function makeSnapshot() {
  const bounds = drawing.value.getBBox()
  if (!bounds.width || !bounds.height) throw new Error('图谱尚未加载')
  const snapshot = svg.value.cloneNode(false)
  const margin = 27
  const x = bounds.x - margin
  const y = bounds.y - margin
  const width = Math.ceil(bounds.width + margin * 2)
  const height = Math.ceil(bounds.height + margin * 2)
  const namespace = 'http://www.w3.org/2000/svg'
  const style = document.createElementNS(namespace, 'style')
  style.textContent = `${drawingStyle}\n.policy-evidence-edge.is-active .policy-evidence-edge-line { animation: none; }`
  const background = document.createElementNS(namespace, 'rect')
  for (const [key, value] of Object.entries({ x, y, width, height, fill: '#f6f7f8' })) background.setAttribute(key, value)
  snapshot.setAttribute('width', width)
  snapshot.setAttribute('height', height)
  snapshot.setAttribute('viewBox', `${x} ${y} ${width} ${height}`)
  snapshot.removeAttribute('tabindex')
  const painting = drawing.value.cloneNode(true)
  for (const target of painting.querySelectorAll('[tabindex]')) target.removeAttribute('tabindex')
  for (const hit of painting.querySelectorAll('.policy-evidence-edge-hit')) hit.remove()
  snapshot.append(style, svg.value.querySelector('defs').cloneNode(true), background, painting)
  return { width, height, blob: new Blob([new XMLSerializer().serializeToString(snapshot)], { type: 'image/svg+xml;charset=utf-8' }) }
}

async function exportGraph(format) {
  const { width, height, blob } = makeSnapshot()
  let file = blob
  if (format === 'png') {
    const source = URL.createObjectURL(blob)
    try {
      const image = new Image()
      image.src = source
      await image.decode()
      const ratio = Math.min(2, 4096 / Math.max(width, height))
      const canvas = document.createElement('canvas')
      canvas.width = Math.ceil(width * ratio)
      canvas.height = Math.ceil(height * ratio)
      canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height)
      file = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'))
      if (!file) throw new Error('PNG 编码失败')
    } finally {
      URL.revokeObjectURL(source)
    }
  }
  const href = URL.createObjectURL(file)
  const link = document.createElement('a')
  link.href = href
  link.download = `邑循政策证据图谱.${format}`
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(href), 1000)
}

watch(() => [props.nodes, props.edges, props.view, size.value], updateScene, { flush: 'post' })
onMounted(() => {
  readSize()
  updateScene()
  observer = new ResizeObserver(readSize)
  observer.observe(stage.value)
  svg.value.addEventListener('wheel', wheel, { passive: false })
  window.addEventListener('pointerup', endGesture)
  window.addEventListener('pointercancel', endGesture)
})
onBeforeUnmount(() => {
  observer?.disconnect()
  simulation?.stop()
  cancelAnimationFrame(layoutFrame)
  cancelAnimationFrame(cameraFrame)
  clearTimeout(suppressTimer)
  svg.value?.removeEventListener('wheel', wheel)
  window.removeEventListener('pointerup', endGesture)
  window.removeEventListener('pointercancel', endGesture)
})

defineExpose({ zoomBy, fit, focusNode, exportGraph })
</script>

<style src="./policyEvidenceGraph.css"></style>
