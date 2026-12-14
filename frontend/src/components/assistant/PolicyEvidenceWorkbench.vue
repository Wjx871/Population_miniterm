<template>
  <Teleport to="body" :disabled="!fullscreen">
    <div
      ref="panel"
      class="policy-evidence-workbench"
      :class="{ 'is-fullscreen': fullscreen }"
      :role="fullscreen ? 'dialog' : 'region'"
      :aria-modal="fullscreen || undefined"
      :aria-labelledby="titleId"
      @keydown="handlePanelKeys"
    >
      <header class="evidence-header">
        <h4 :id="titleId">{{ response.structure ? '文档结构图' : personal ? '文档关系图' : '政策证据工作台' }}</h4>
        <div v-if="nodes.length" class="evidence-actions">
          <details ref="exportMenu" class="export-menu" @focusout="closeExportOnBlur">
            <summary class="graph-button">导出</summary>
            <div class="export-options">
              <button type="button" @click="download('svg')">SVG 矢量图</button>
              <button type="button" @click="download('png')">PNG 图片</button>
            </div>
          </details>
          <button ref="fullscreenButton" type="button" class="graph-button" :aria-pressed="fullscreen" @click="toggleFullscreen">
            {{ fullscreen ? '退出全屏' : '全屏' }}
          </button>
        </div>
      </header>

      <template v-if="nodes.length">
        <div class="evidence-toolbar">
          <div class="view-tabs" aria-label="图谱视角">
            <button v-for="item in views" :key="item.id" type="button" :aria-pressed="view === item.id" @click="changeView(item.id)">
              {{ response.structure && item.id === 'path' ? '所在位置' : item.label }}
            </button>
          </div>
          <div class="evidence-actions explore-tools">
            <form class="evidence-search" @submit.prevent="locateNode">
              <input v-model="search" type="search" aria-label="搜索图谱节点" placeholder="搜索节点" maxlength="80">
              <button class="graph-button" type="submit" :disabled="!search.trim()">定位</button>
            </form>
            <button v-if="canToggle" class="graph-button" type="button" @click="toggleChildren(selectedNodeId)">
              {{ collapsed.has(selectedNodeId) ? '展开' : '收起' }}{{ model.isPathGraph ? '关联项' : '片段' }}
            </button>
            <button v-if="selectedNodeId" class="graph-button" type="button" @click="clearSelection">清除选择</button>
          </div>
        </div>

        <div class="evidence-graph-surface" :class="{ 'is-dense': model.isPathGraph && nodes.length > 8 }">
          <PolicyEvidenceGraph
            ref="graph"
            :private-document="personal"
            :nodes="visibleNodes"
            :edges="visibleEdges"
            :view="view"
            :selected-node-id="selectedNodeId"
            :selected-edge-id="selectedEdgeId"
            :active-edge-ids="activeEdgeIds"
            :legend="legend"
            @select-node="selectNode"
            @select-edge="selectEdge"
            @expand-node="toggleChildren"
            @zoom-change="zoom = $event"
          />
          <p class="evidence-notice" role="status">{{ notice }}</p>
        </div>

        <div class="evidence-footer">
          <span>{{ visibleNodes.length }} 个节点 · {{ visibleEdges.length }} {{ personal ? '条连线' : '条关系' }}</span>
          <div class="evidence-actions" aria-label="图谱缩放">
            <button class="graph-button square" type="button" aria-label="缩小" @click="graph?.zoomBy(1 / 1.2)">−</button>
            <output aria-label="缩放比例">{{ Math.round(zoom * 100) }}%</output>
            <button class="graph-button square" type="button" aria-label="放大" @click="graph?.zoomBy(1.2)">+</button>
            <button class="graph-button" type="button" @click="graph?.fit()">适应画布</button>
          </div>
        </div>

        <div class="evidence-inspector" :aria-label="personal ? '文档原文详情' : '政策引用详情'" aria-live="polite">
          <template v-if="citation">
            <div>
              <div v-if="references.length > 1" class="detail-choices" aria-label="对照各条款">
                <button v-for="item in references" :key="item.id" type="button" class="graph-button"
                  :aria-pressed="item.id === inspectedEdge?.id" @click="referenceId = item.id">
                  [{{ item.citationIndex }}] {{ item.subject || item.citation.section }}
                </button>
              </div>
              <button v-if="response.structure" class="graph-button" type="button" @click="emit('open-segment', citation)">查看完整片段</button>
              <span v-else-if="inspectedEdge?.quote" class="detail-kind">
                {{ inspectedEdge.subject }} · {{ inspectedEdge.label }} · {{ nodeById.get(inspectedEdge.to)?.label }}
              </span>
              <span v-else class="detail-kind">{{ selectedEdge?.label || typeLabels[selectedNode?.type] }}</span>
              <h5>{{ citation.title }}</h5>
              <p v-if="citation.section" class="citation-section">[{{ citation.index }}] {{ citation.section }} {{ citation.location }}</p>
              <p v-if="citation.summary" class="citation-quote"><span v-if="model.isPathGraph">{{ personal ? '原文' : '条款摘要' }}　</span>{{ summary.before }}<mark v-if="summary.quote">{{ summary.quote }}</mark>{{ summary.after }}</p>
            </div>
            <dl v-if="citation.version || effectiveDate || sourceUrl || citation.sourceType" class="citation-meta">
              <div v-if="citation.sourceType"><dt>来源</dt><dd>{{ sourceType }}</dd></div>
              <div v-if="citation.version"><dt>版本</dt><dd>{{ citation.version }}</dd></div>
              <div v-if="effectiveDate"><dt>施行日期</dt><dd>{{ effectiveDate }}</dd></div>
              <div v-if="sourceUrl">
                <dt>链接</dt>
                <dd><a :href="sourceUrl" target="_blank" rel="noopener noreferrer">{{ officialSource ? '查看官方来源' : '查看来源' }}</a></dd>
              </div>
            </dl>
          </template>
          <div v-else-if="model.isPathGraph" class="path-guide">
            <h5>{{ personal ? (sharedTargets.length ? '共同提及' : '原文定位') : sharedTargets.length ? '条款对照' : '办理渠道与适用条款' }}</h5>
            <p>{{ personal ? '点击节点或连线，在这里核对原文和出处。' : sharedTargets.length ? '选择下方项目对照各条款，或点击连线查看单条依据。' : '点击连线查看对应摘要与出处。' }}</p>
            <div v-if="sharedTargets.length" class="detail-choices">
              <button v-for="node in sharedTargets" :key="node.id" class="graph-button" type="button"
                @click="reveal(node.id); selectNode(node.id)">{{ node.label }}</button>
            </div>
          </div>
          <div v-else>
            <h5>{{ selectedNode?.label || rootNode?.label || '政策依据' }}</h5>
            <p>{{ response.structure ? '按原文位置分组。选择片段查看摘录，双击分组可收起或展开。' : model.statusOnly ? '选择文件或连线查看文件时效。' : '选择文件、引用片段或连线，查看本次答复的政策依据。' }}</p>
          </div>
        </div>
      </template>
      <p v-else class="evidence-empty">本次答复没有可查看的政策依据。</p>
    </div>
  </Teleport>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, ref, useId, watch } from 'vue'
import PolicyEvidenceGraph from './PolicyEvidenceGraph.vue'
import { buildEvidenceGraph, projectEvidenceGraph } from './policyEvidenceGraph.js'

const props = defineProps({ response: { type: Object, required: true }, focusReference: Object })
const views = [
  { id: 'overview', label: '按关联' },
  { id: 'layers', label: '按层级' },
  { id: 'path', label: '证据路径' },
]
const emit = defineEmits(['open-segment'])
const personal = computed(() => props.response.structure || props.response.citations?.[0]?.sourceType === 'PRIVATE_DOCUMENT')
const typeLabels = computed(() => ({ matter: '事项', document: '政策文件', citation: '引用片段',
  channel: '渠道', clause: '条款', condition: '条件', period: '时段', destination: '落户地',
  ...(personal.value ? { matter: '文档', document: '分组', citation: '片段', channel: '事项', clause: '原文', period: '时间', destination: '地点',
    material: '材料', audience: '对象', department: '部门' } : {}) }))
const sourceLabels = { PRIVATE_DOCUMENT: '私有文档', OFFICIAL_POLICY: '官方政策', PROJECT_GUIDE: '项目办理指引', POLICY_STATUS: '文件时效依据' }
const titleId = useId()
const panel = ref(null)
const fullscreenButton = ref(null)
const exportMenu = ref(null)
const graph = ref(null)
const view = ref('overview')
const selectedNodeId = ref(null)
const selectedEdgeId = ref(null)
const referenceId = ref(null)
const collapsed = ref(new Set())
const search = ref('')
const notice = ref('')
const zoom = ref(1)
const fullscreen = ref(false)
let previousOverflow

const model = computed(() => buildEvidenceGraph(props.response))
const nodes = computed(() => model.value.nodes)
const edges = computed(() => model.value.edges)
const nodeById = computed(() => new Map(nodes.value.map(node => [node.id, node])))
const rootNode = computed(() => nodeById.value.get(model.value.rootId))
const selectedNode = computed(() => nodeById.value.get(selectedNodeId.value))
const selectedEdge = computed(() => edges.value.find(edge => edge.id === selectedEdgeId.value))
const sharedTargets = computed(() => nodes.value.filter(node =>
  node.depth === 2 && edges.value.filter(edge => edge.to === node.id).length > 1,
))
const references = computed(() => {
  if (!model.value.isPathGraph || !selectedNode.value || selectedEdge.value) return []
  return visibleEdges.value.filter(edge => selectedNode.value.depth === 0
    ? edge.from === selectedNodeId.value || edge.to === selectedNodeId.value : edge.to === selectedNodeId.value)
})
const inspectedEdge = computed(() => selectedEdge.value
  ?? references.value.find(edge => edge.id === referenceId.value) ?? references.value[0])
const citation = computed(() => inspectedEdge.value?.citation ?? selectedNode.value?.citation)
const summary = computed(() => {
  const text = citation.value?.summary ?? ''
  const quote = inspectedEdge.value?.quote
  const start = quote ? text.indexOf(quote) : -1
  return start < 0 ? { before: text } : { before: text.slice(0, start), quote, after: text.slice(start + quote.length) }
})
const officialSource = computed(() => ['OFFICIAL_POLICY', 'POLICY_STATUS'].includes(citation.value?.sourceType))
const sourceType = computed(() => sourceLabels[citation.value?.sourceType] || '政策资料')
const effectiveDate = computed(() => citation.value?.effectiveDate || citation.value?.effectiveFrom)
const sourceUrl = computed(() => {
  try {
    const url = new URL(citation.value?.sourceUrl)
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.href : ''
  } catch {
    return ''
  }
})

const canToggle = computed(() => view.value !== 'path' && selectedNode.value?.depth === 1)
const projection = computed(() => projectEvidenceGraph(model.value, {
  nodeId: selectedNodeId.value, edgeId: selectedEdgeId.value, view: view.value, collapsed: collapsed.value,
}))
const activeEdgeIds = computed(() => projection.value.activeEdgeIds)
const visibleNodes = computed(() => projection.value.nodes)
const visibleEdges = computed(() => projection.value.edges)
const legend = computed(() => {
  const types = new Set(visibleNodes.value.map(node => node.type))
  return Object.entries(typeLabels.value).filter(([type]) => types.has(type)).map(([type, label]) => ({ type, label }))
})

function selectNode(id) {
  if (view.value === 'path' && id && id === model.value.rootId) view.value = 'overview'
  selectedNodeId.value = id
  selectedEdgeId.value = null
  referenceId.value = null
  notice.value = ''
}

function selectEdge(id) {
  const edge = edges.value.find(item => item.id === id)
  if (!edge) return
  selectNode(edge.to)
  selectedEdgeId.value = id
}

function changeView(next) {
  if (view.value === next) return
  if (next === 'path' && (!selectedNode.value || selectedNode.value.type === 'matter')) {
    selectNode(sharedTargets.value[0]?.id ?? nodes.value.find(node => node.depth === 2)?.id ?? model.value.rootId)
  }
  notice.value = ''
  view.value = next
  reveal(selectedNodeId.value)
}

function clearSelection() {
  if (view.value === 'path') view.value = 'overview'
  selectNode(null)
}

function toggleChildren(id) {
  if (view.value === 'path' || nodeById.value.get(id)?.depth !== 1) return
  const next = new Set(collapsed.value)
  if (next.has(id)) next.delete(id)
  else {
    next.add(id)
    if (edges.value.some(edge => edge.from === id && edge.to === selectedNodeId.value)) selectNode(id)
  }
  collapsed.value = next
}

function reveal(id) {
  if (!collapsed.value.size) return
  const next = new Set(collapsed.value)
  for (const edge of edges.value) if (edge.to === id) next.delete(edge.from)
  collapsed.value = next
}

async function locateNode() {
  const term = search.value.trim().toLocaleLowerCase()
  if (!term) return
  const node = nodes.value.find(item => item.label.toLocaleLowerCase() === term)
    ?? nodes.value.find(item => item.label.toLocaleLowerCase().includes(term))
    ?? nodes.value.find(item => item.citation?.title?.toLocaleLowerCase().includes(term))
  if (!node) {
    notice.value = `未找到「${search.value.trim()}」`
    return
  }
  reveal(node.id)
  selectNode(node.id)
  notice.value = `已定位「${node.label}」`
  await nextTick()
  graph.value?.focusNode(node.id)
}

watch(() => props.focusReference, async reference => {
  if (!reference) return
  const target = edges.value.find(edge => edge.citationIndex === reference.index && edge.quote
    && nodeById.value.get(edge.to)?.label === reference.target)
  const node = nodes.value.find(node => node.citationIndex === reference.index
    && ['citation', 'clause'].includes(node.type))
  if (!node) return
  reveal(target?.to ?? node.id)
  if (target) selectEdge(target.id)
  else selectNode(node.id)
  await nextTick()
  panel.value?.scrollIntoView({ block: 'center', behavior: 'instant' })
}, { immediate: true })

async function toggleFullscreen() {
  fullscreen.value = !fullscreen.value
  if (fullscreen.value) {
    previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
  } else restoreOverflow()
  await nextTick()
  fullscreenButton.value?.focus({ preventScroll: true })
}

function restoreOverflow() {
  if (previousOverflow === undefined) return
  document.body.style.overflow = previousOverflow
  previousOverflow = undefined
}

function handlePanelKeys(event) {
  if (event.key === 'Escape') {
    if (exportMenu.value?.open) {
      exportMenu.value.open = false
      exportMenu.value.querySelector('summary')?.focus()
    } else if (fullscreen.value) toggleFullscreen()
    else return
    event.stopPropagation()
    return
  }
  if (!fullscreen.value || event.key !== 'Tab') return
  const focusable = [...panel.value.querySelectorAll('button:not(:disabled), input, summary, a[href], [tabindex="0"]')]
    .filter(element => element.getClientRects().length > 0)
  const target = event.shiftKey ? focusable[0] : focusable.at(-1)
  if (target !== document.activeElement) return
  event.preventDefault()
  const opposite = event.shiftKey ? focusable.at(-1) : focusable[0]
  opposite?.focus()
}

async function download(format) {
  exportMenu.value.open = false
  exportMenu.value.querySelector('summary')?.focus()
  notice.value = ''
  try {
    await graph.value.exportGraph(format)
  } catch {
    notice.value = '图谱导出失败，请重试。'
  }
}

function closeExportOnBlur(event) {
  const menu = event.currentTarget
  if (!menu.contains(event.relatedTarget)) menu.open = false
}

watch(() => props.response, () => {
  clearSelection()
  collapsed.value = new Set()
  search.value = ''
  if (!nodes.value.length && fullscreen.value) toggleFullscreen()
})
onBeforeUnmount(restoreOverflow)
</script>

<style scoped>
.policy-evidence-workbench {
  --ink: #1b2b29;
  --muted: #556863;
  --rule: #d8e1dd;
  --accent: #174d45;
  color: var(--ink);
  background: #fff;
  border: 1px solid var(--rule);
  border-radius: 12px;
  min-width: 0;
}
.policy-evidence-workbench.is-fullscreen {
  position: fixed;
  inset: 12px;
  z-index: 3500;
  display: grid;
  grid-template-rows: auto auto minmax(240px, 1fr) auto auto;
  overflow: auto;
  box-shadow: 0 0 0 20px #f3f6f5;
}
.evidence-header, .evidence-toolbar, .evidence-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px 14px;
  padding-inline: 12px;
}
.evidence-header { padding-block: 11px 3px; }
.evidence-header h4 { margin: 0; color: var(--ink); font-size: 15px; font-weight: 670; }
.evidence-toolbar { flex-wrap: wrap; border-bottom: 1px solid var(--rule); }
.evidence-actions, .evidence-search, .view-tabs { display: flex; align-items: center; gap: 6px; }
.explore-tools { flex-wrap: wrap; padding-block: 3px 7px; }
.view-tabs { gap: 12px; }
.view-tabs button {
  white-space: nowrap;
  padding: 8px 0 9px;
  border: 0;
  border-bottom: 2px solid transparent;
  color: var(--muted);
  background: none;
  font: inherit;
  font-size: 13px;
  cursor: pointer;
}
.view-tabs button[aria-pressed='true'] { color: var(--accent); border-bottom-color: var(--accent); font-weight: 660; }
.graph-button, .evidence-search input {
  min-height: 31px;
  padding: 4px 8px;
  border: 1px solid #cbd8d3;
  border-radius: 6px;
  color: var(--ink);
  background: #fff;
  font: inherit;
  font-size: 12px;
  white-space: nowrap;
}
.graph-button { box-sizing: border-box; cursor: pointer; }
.graph-button:not(:disabled):hover, .graph-button[aria-pressed='true'] { background: #edf4f0; border-color: #99b2a8; }
.graph-button:disabled { cursor: default; opacity: .5; }
.graph-button.square { min-width: 31px; font-size: 16px; }
.evidence-search input { box-sizing: border-box; width: 115px; min-width: 0; }
.policy-evidence-workbench :is(button, input, summary, a):focus-visible { outline: 2px solid #2b7464; outline-offset: 2px; }
.export-menu { position: relative; }
.export-menu summary { display: flex; align-items: center; list-style: none; }
.export-menu summary::-webkit-details-marker { display: none; }
.export-options {
  position: absolute;
  top: calc(100% + 4px);
  right: 0;
  z-index: 5;
  display: grid;
  min-width: 118px;
  padding: 4px;
  border: 1px solid var(--rule);
  border-radius: 8px;
  background: #fff;
  box-shadow: 0 5px 14px #213d3018;
}
.export-options button {
  padding: 6px 8px;
  border: 0;
  border-radius: 4px;
  color: var(--ink);
  background: #fff;
  font: inherit;
  font-size: 12px;
  white-space: nowrap;
  text-align: left;
  cursor: pointer;
}
.export-options button:hover { background: #edf4f0; }
.evidence-graph-surface { position: relative; height: clamp(22rem, 46svh, 34rem); background: #f6f7f8; }
.policy-evidence-workbench:not(.is-fullscreen) .evidence-graph-surface.is-dense { height: clamp(32rem, 70svh, 42rem); }
.is-fullscreen .evidence-graph-surface { height: auto; }
.evidence-graph-surface :deep(.policy-evidence-canvas) { position: absolute; inset: 0; block-size: auto; }
.is-fullscreen .evidence-inspector { max-height: 35svh; overflow: auto; }
.evidence-notice { position: absolute; z-index: 2; top: 9px; left: 9px; pointer-events: none; }
.evidence-notice:not(:empty) {
  max-width: calc(100% - 62px);
  margin: 0;
  padding: 4px 7px;
  border: 1px solid var(--rule);
  border-radius: 5px;
  color: var(--accent);
  background: #fff;
  font-size: 12px;
  overflow-wrap: anywhere;
}
.evidence-footer { padding-block: 6px 7px; background: #f6f7f8; color: var(--muted); font-size: 12px; }
.evidence-footer output { min-width: 36px; text-align: center; font-variant-numeric: tabular-nums; }
.evidence-inspector {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, .42fr);
  gap: 12px;
  min-height: 84px;
  padding: 12px;
  border-top: 1px solid var(--rule);
  overflow-wrap: anywhere;
}
.evidence-inspector h5 { margin: 0; color: var(--ink); font-size: 14px; }
.evidence-inspector p { margin: 4px 0 0; font-size: 13px; line-height: 1.55; }
.detail-kind, .evidence-inspector .citation-section { color: var(--muted); font-size: 12px; }
.citation-quote { white-space: pre-line; }
.citation-quote mark { background: #fff0b4; color: var(--ink); }
.path-guide { grid-column: 1 / -1; }
.detail-choices { display: flex; flex-wrap: wrap; gap: 6px; margin-block: 6px; }
.detail-choices button { white-space: normal; overflow-wrap: anywhere; max-width: 100%; }
.detail-choices button[aria-pressed='true'] { color: var(--accent); font-weight: 650; }
.citation-meta {
  align-self: start;
  display: grid;
  gap: 4px;
  margin: 0;
  padding-left: 12px;
  border-left: 1px solid var(--rule);
  color: var(--muted);
  font-size: 12px;
}
.citation-meta div { display: flex; align-items: baseline; gap: 7px; }
.citation-meta dt { flex: 0 0 4em; }
.citation-meta dd { margin: 0; color: var(--ink); }
.citation-meta a { color: var(--accent); text-decoration: underline; text-underline-offset: 2px; }
.evidence-empty { padding: 16px 12px; color: var(--muted); font-size: 13px; }
@media (max-width: 580px) {
  .policy-evidence-workbench.is-fullscreen { inset: 5px; }
  .evidence-header, .evidence-toolbar, .evidence-footer { padding-inline: 8px; }
  .evidence-header { flex-wrap: wrap; }
  .evidence-toolbar { gap: 2px; }
  .evidence-inspector { grid-template-columns: minmax(0, 1fr); }
  .citation-meta { padding-left: 0; border-left: 0; }
  .evidence-footer { flex-wrap: wrap; }
  .evidence-footer .evidence-actions { margin-left: auto; }
}
</style>
