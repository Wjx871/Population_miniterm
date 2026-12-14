<template>
  <dialog v-if="studio" ref="overlay" class="expanded-view" aria-label="协作过程全屏查看" @close="restore"></dialog>
  <Teleport :to="overlay || 'body'" :disabled="!inOverlay">
  <section ref="panel" class="agent-run" :class="{ studio }" :aria-label="run ? '协作过程' : '协作流程说明'"
    @keydown="handleKeys">
    <div v-if="studio" class="topline">
      <div class="heading"><span>{{ run ? '运行回放' : '流程说明' }}</span><b>{{ label }}</b></div>
      <div class="view" v-if="times" role="group" aria-label="查看方式">
        <button :aria-pressed="!timeline" @click="timeline = false"><el-icon><Share /></el-icon>协作图</button>
        <button :aria-pressed="timeline" @click="timeline = true"><el-icon><DataBoard /></el-icon>{{ times.exact ? '时间线' : '耗时对比' }}</button>
      </div>
      <button ref="expandButton" class="expand" :title="isFull ? '退出全屏' : '全屏查看'" :aria-label="isFull ? '退出全屏' : '全屏查看'"
        @click="expand"><el-icon><FullScreen /></el-icon></button>
    </div>
    <div v-show="!timeline" class="route" ref="route" :class="{ playing }">
      <svg aria-hidden="true" class="links">
        <g v-for="edge in edges" :key="edge.id" :class="{ active: highlighted(edge) }">
          <path :d="edge.path" />
          <path d="M-3,-3 L0,0 L-3,3" :transform="edge.arrow" />
          <path class="signal" pathLength="100" :style="{ animationDelay: studio ? '0s' : edge.delay }" :d="edge.path" />
        </g>
      </svg>
      <div v-for="(phase, index) in phases" :key="phase[0].kind" class="phase"
        :class="{ pair: phase.length > 1, focused: index === stage, future: playing && index > stage }">
        <button v-for="step in phase" :key="step.kind" type="button" class="run-step"
          :data-kind="step.kind" :class="[step.state, { remote: step.actor !== '本地程序', verifier: step.model && step.role === 'VERIFIER' }]"
          :aria-pressed="step.kind === current?.kind" @click="inspect(step)">
          <span class="port" aria-hidden="true"><el-icon><component :is="icons[step.kind]" /></el-icon></span>
          <span class="caption">
            <b>{{ step.name }}</b>
            <span>{{ step.actor }}<template v-if="run"> · {{ step.outcome }}</template></span>
          </span>
        </button>
      </div>
    </div>
    <div v-if="timeline && times" class="waterfall">
      <div class="scale"><span>{{ times.exact ? '从任务开始计时' : '按步骤独立计时' }}</span><label>0</label><label>{{ times.end }}</label></div>
      <button v-for="row in times.rows" :key="row.kind" :aria-pressed="current.kind === row.kind"
        class="bar-row" :class="{ remote: row.model, verifier: row.model && row.kind === 'VERIFIER' }" @click="inspect(row)">
        <span>{{ row.name }}</span>
        <span class="axis"><i :style="{ left: row.start * 100 + '%', width: row.fraction * 100 + '%' }"></i></span>
        <strong>{{ row.display }}</strong>
      </button>
      <p v-if="times.overlapUs">两次请求并行执行，重叠 {{ microseconds(times.overlapUs) }}。</p>
      <p v-else-if="!times.exact">该记录缺少起止时间，条形仅比较各步骤耗时。</p>
      <p v-else>条形从各步骤的实际开始时刻起算，选择步骤可查看时间范围。</p>
    </div>
    <div v-if="studio" class="transport">
      <button v-if="phases.length > 1" class="play" :aria-label="playLabel" :title="playLabel" @click="toggle">
        <el-icon><VideoPause v-if="playing" /><VideoPlay v-else /></el-icon>{{ playLabel }}
      </button>
      <div v-if="phases.length > 1" class="scrub">
        <button aria-label="上一阶段" :disabled="stage === 0" @click="jump(stage - 1)"><el-icon><ArrowLeftBold /></el-icon></button>
        <input type="range" aria-label="协作阶段" :aria-valuetext="phaseName" min="0" :max="phases.length-1" step="1"
          :value="stage" :style="{ '--progress': stage / (phases.length - 1) * 100 + '%' }" @input="jump(Number($event.target.value))" />
        <button aria-label="下一阶段" :disabled="stage + 1 === phases.length" @click="jump(stage + 1)"><el-icon><ArrowRightBold /></el-icon></button>
      </div>
      <span class="position">{{ stage + 1 }} / {{ phases.length }}　{{ phaseName }}</span>
      <button v-if="phases.length > 1" class="speed" title="切换播放速度" aria-label="切换播放速度" @click="speed = speed === 2 ? 1 : speed + .5">{{ speed }}×</button>
    </div>
    <div v-if="current" class="inspector" aria-live="polite">
      <div class="title">
        <b>{{ current.name }}</b>
        <span>{{ current.actor }}<template v-if="run"> · {{ duration }}</template></span>
        <span v-if="run" class="total">总耗时 {{ times.exact ? times.end : elapsed(run.elapsedMs) }}</span>
      </div>
      <p v-if="timeline && times.exact">{{ microseconds(current.startUs) }} 至 {{ microseconds(current.endUs) }} · {{ current.outcome }}</p>
      <p>{{ current.detail }}</p>
      <p v-if="summary" class="summary">{{ summary }}</p>
    </div>
  </section>
  </Teleport>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ChatLineRound, Connection, Document, DocumentChecked, Finished, Search, Share, FullScreen,
  VideoPause, VideoPlay, ArrowLeftBold, ArrowRightBold, DataBoard } from '@element-plus/icons-vue'
import { elapsed, planPhases, runPhases, timing, microseconds } from './agentRunGraph.js'

const props = defineProps({
  run: Object, plan: String, retrieval: Object, audit: Object, label: String, studio: Boolean, summary: String,
})
const icons = {
  COORDINATOR: Connection, DOCUMENT: Document, EXTRACTOR: Share, VERIFIER: DocumentChecked,
  MERGE: Finished, RETRIEVER: Search, ANSWER: ChatLineRound,
}
const phases = computed(() => props.run
  ? runPhases(props.run, props.retrieval, props.audit)
  : planPhases(props.plan))
const times = computed(() => timing(phases.value, props.run))
const selected = ref('')
const current = computed(() => {
  const nodes = phases.value.flat()
  return nodes.find(node => node.kind === selected.value)
    || nodes.find(node => ['BLOCKED', 'FALLBACK'].includes(node.state))
    || (props.run ? nodes.at(-1) : nodes[0])
})
const duration = computed(() => times.value?.rows.find(r => r.kind === current.value?.kind)?.display)
const stage = computed(() => phases.value.findIndex(group => group.includes(current.value)))
const phaseName = computed(() => phases.value[stage.value]?.map(s => s.name).join(' + '))
const timeline = ref(false)
const playing = ref(false)
const speed = ref(1)
const playLabel = computed(() => playing.value ? '暂停' : stage.value > 0 && stage.value < phases.value.length - 1
  ? '继续' : props.run ? '回放步骤' : '播放流程')
let timer
function pause() {
  clearTimeout(timer)
  playing.value = false
}
function inspect(node) {
  pause()
  selected.value = node.kind
}
function jump(i) {
  if (phases.value[i]) inspect(phases.value[i][0])
}
function advance() {
  timer = setTimeout(() => {
    const next = phases.value[stage.value + 1]
    if (!next) return pause()
    selected.value = next[0].kind
    advance()
  }, 2100 / speed.value)
}
function toggle() {
  if (playing.value) return pause()
  if (stage.value === phases.value.length - 1) jump(0)
  playing.value = true
  advance()
}
function handleKeys(e) {
  if (!props.studio || e.altKey || e.metaKey || e.target.tagName === 'INPUT') return
  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    e.preventDefault()
    jump(stage.value + (e.key === 'ArrowRight' ? 1 : -1))
  }
}
function highlighted(edge) {
  return playing.value ? phases.value[stage.value].some(n => edge.roles.includes(n.kind))
    : edge.roles.includes(current.value?.kind)
}
const panel = ref(null)
const overlay = ref(null)
const expandButton = ref(null)
const inOverlay = ref(false)
const nativeFull = ref(false)
const isFull = computed(() => nativeFull.value || inOverlay.value)
function syncFull() { nativeFull.value = document.fullscreenElement === panel.value }
function restore() {
  inOverlay.value = false
  nextTick(() => expandButton.value?.focus({ preventScroll: true }))
}
async function expand() {
  if (inOverlay.value) return overlay.value.close()
  if (document.fullscreenElement === panel.value) return document.exitFullscreen()
  if (document.fullscreenEnabled && panel.value.requestFullscreen) {
    try {
      await panel.value.requestFullscreen()
      if (document.fullscreenElement === panel.value) return
    } catch { /* 内嵌浏览器可能拒绝原生全屏，保留当前节点并改为铺满页面。 */ }
  }
  if (!overlay.value) return
  inOverlay.value = true
  await nextTick()
  overlay.value?.showModal()
  expandButton.value?.focus()
}
const route = ref(null)
const edges = ref([])
let observer
function connect() {
  const root = route.value
  if (!root) return
  const frame = root.getBoundingClientRect()
  const vertical = getComputedStyle(root).flexDirection === 'column'
  // 横向布局接图标，窄屏纵向布局避开文字。使用真实尺寸以适应侧栏收起与缩放。
  const lines = []
  let previous = []
  let stage = 0
  for (const phase of root.querySelectorAll('.phase')) {
    const next = [...phase.querySelectorAll('.run-step')].map(el => ({
      id: el.dataset.kind,
      rect: (vertical ? el : el.querySelector('.port')).getBoundingClientRect(),
    }))
    for (const a of previous) for (const b of next) {
      const x1 = a.rect.left - frame.left + a.rect.width / 2
      const x2 = b.rect.left - frame.left + b.rect.width / 2
      const y1 = a.rect.bottom - frame.top - (vertical ? 0 : a.rect.height / 2)
      const y2 = b.rect.top - frame.top + (vertical ? 0 : b.rect.height / 2)
      const x = (x1 + x2) / 2, y = (y1 + y2) / 2
      const curve = vertical ? [x1, y, x2, y] : [x, y1, x, y2]
      // 三次曲线中点的切向，静止时也能辨认并行与汇合方向。
      const angle = Math.atan2(y2 - y1 + curve[3] - curve[1], x2 - x1 + curve[2] - curve[0])
      lines.push({
        id: a.id + b.id, roles: [a.id, b.id],
        path: 'M ' + [x1, y1] + ' C ' + curve + ' ' + [x2, y2],
        arrow: 'translate(' + x + ' ' + y + ') rotate(' + angle * 180 / Math.PI + ')',
        delay: (stage - 1) * 180 + 'ms',
      })
    }
    previous = next
    stage++
  }
  edges.value = lines
}

watch(phases, () => { pause(); selected.value = ''; timeline.value = false; connect() }, { flush: 'post' })
watch(timeline, shown => { if (!shown) connect() }, { flush: 'post' })
onMounted(() => {
  observer = new ResizeObserver(connect)
  observer.observe(route.value)
  if (props.studio) document.addEventListener('fullscreenchange', syncFull)
})
onBeforeUnmount(() => {
  pause()
  observer?.disconnect()
  document.removeEventListener('fullscreenchange', syncFull)
})
</script>

<style scoped src="./agentRunGraph.css"></style>
