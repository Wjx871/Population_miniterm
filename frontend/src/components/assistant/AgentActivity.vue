<template>
  <section class="activity" aria-label="智能体协作">
    <header>
      <div class="plans" role="group" aria-label="流程说明">
        <button v-for="item in plans" :key="item.key" :aria-pressed="!selected && plan === item.key"
          @click="choosePlan(item.key)">
          <el-icon><component :is="item.icon" /></el-icon>{{ item.title }}
        </button>
      </div>
      <div class="actions">
        <button ref="history" class="history" @click="drawer = true">
          <el-icon><Clock /></el-icon>运行记录 <b>{{ records.length }}</b>
        </button>
        <button class="go" @click="$emit('library')">进入私有知识库 <el-icon><Right /></el-icon></button>
      </div>
    </header>
    <AgentRunGraph v-if="selected" :key="selected.id" studio :run="selected.run"
      :retrieval="selected.retrieval" :audit="selected.audit" :label="selected.label"
      :summary="formatTime(selected.time) + ' 完成 · ' + outcome(selected)" />
    <AgentRunGraph v-else :key="plan" studio :plan="plan" :label="current.title" />
    <footer>
      <el-icon><InfoFilled /></el-icon>
      <p v-if="selected">回放按阶段推进，不会再次调用模型。{{ selected.run.elapsedUs ? '时间线按实际起止时间绘制。' : '这次记录仅包含耗时。' }}</p>
      <p v-else-if="plan === 'EXTRACTION'">抽取与核验向同一模型发出两次独立请求。仅双方一致的新关系进入待核对列表，需人工采纳后入图。</p>
      <p v-else>私库问答默认在本地执行。远程检索需要单独授权，系统根据核对过的原句和出处组织回答。</p>
      <button v-if="!selected && records.length" @click="selection = records[0].id">查看最近一次运行 <el-icon><Right /></el-icon></button>
    </footer>
    <el-drawer v-model="drawer" title="本页运行记录" size="min(410px, 100vw)" append-to-body
      destroy-on-close @closed="history?.focus()">
      <div class="drawer">
        <template v-if="records.length">
          <div class="tools">
            <span>仅保留本页最近 12 次运行</span>
            <button @click="clear"><el-icon><Delete /></el-icon>清空</button>
          </div>
          <button v-for="record in records" :key="record.id" class="record" :aria-pressed="record.id === selected?.id"
            @click="selectRecord(record.id)">
            <span class="when">{{ formatTime(record.time) }} · {{ elapsed(record.run.elapsedMs) }}</span>
            <strong>{{ record.label }}</strong>
            <span>{{ outcome(record) }}</span>
            <el-icon><ArrowRight /></el-icon>
          </button>
        </template>
        <template v-else>
          <h3>本页还没有运行记录</h3>
          <p>在私有知识库提问、对照检索，或对文档片段做双智能体核验。任务完成后，可在这里回放实际过程。</p>
          <button class="go" @click="$emit('library')">前往知识库 <el-icon><Right /></el-icon></button>
        </template>
      </div>
    </el-drawer>
  </section>
</template>

<script setup>
import { computed, ref, watch } from 'vue'
import { Connection, ChatLineRound, Right, InfoFilled, Clock, Delete, ArrowRight } from '@element-plus/icons-vue'
import AgentRunGraph from './AgentRunGraph.vue'
import { elapsed } from './agentRunGraph.js'

const props = defineProps({ records: { type: Array, required: true } })
const emit = defineEmits(['library', 'clear'])
const plans = [
  { key: 'EXTRACTION', icon: Connection, title: '双智能体核验' },
  { key: 'QUESTION', icon: ChatLineRound, title: '私库问答' },
]
const plan = ref('EXTRACTION')
const history = ref(null)
const drawer = ref(false)
const selection = ref(props.records[0]?.id)
const selected = computed(() => props.records.find(r => r.id === selection.value))
const current = computed(() => plans.find(item => item.key === plan.value))
const formatTime = time => new Date(time).toLocaleTimeString('zh-CN', { hour12: false })
watch(() => props.records[0]?.id, id => { if (!drawer.value) selection.value = id })
function choosePlan(key) {
  selection.value = null
  plan.value = key
}
function selectRecord(id) {
  selection.value = id
  drawer.value = false
}
function clear() {
  selection.value = null
  drawer.value = false
  emit('clear')
}
function outcome({ run, audit }) {
  if (audit) return '一致 ' + audit.agreed + ' 条，分歧 ' + audit.differences + ' 条，新增待核对 ' + audit.added + ' 条'
  if (run.steps.some(s => s.state === 'BLOCKED')) return '已拦截，未引用文档'
  const citations = run.steps.find(s => s.role === 'ANSWER')?.count
  const prefix = run.steps.some(s => s.state === 'FALLBACK') ? '检索已回退 · ' : ''
  return prefix + (citations ? '引用 ' + citations + ' 处原文' : '依据不足，未引用文档')
}
</script>

<style scoped>
.activity { container-type: inline-size; font-size: 14px; color: #102d40; line-height: 1.6; }
header, .actions, .plans, .tools, footer { display: flex; align-items: center; gap: 12px; }
header, .tools { justify-content: space-between; flex-wrap: wrap; margin-bottom: 14px; }
.plans { border-radius: 10px; border: 1px solid #d9e3e7; background: white; padding: 3px; gap: 2px; }
button {
  display: inline-flex; align-items: center; justify-content: center; border: 0; cursor: pointer;
  font: inherit; font-size: 14px; color: #364f61; font-weight: 550; gap: 7px; padding: 8px 13px; background: none; border-radius: 7px;
}
button .el-icon { font-size: 16px; }
button:hover { color: #07594d; background: #e8f2ef; }
button:focus-visible { outline: 2px solid #147063; outline-offset: 2px; }
.plans button[aria-pressed=true] { background: #20394b; color: #fff; }
.history b { min-width: 20px; line-height: 20px; font-size: 12px; background: #dce6ed; border-radius: 6px; }
.go { background: #106155; color: #fff; }
.go:hover { background: #084c44; color: #fff; }
footer { color: #476173; font-size: 13px; gap: 8px; padding-top: 13px; align-items: baseline; }
footer button { margin-left: auto; color: #106155; font-size: 13px; flex: none; }
p { margin: 0; }
.drawer { color: #324e60; font-size: 14px; line-height: 1.65; }
.drawer h3 { margin: 0 0 8px; }
.drawer .go { margin-top: 20px; }
.tools { font-size: 13px; }
.record { display: grid; width: 100%; text-align: left; gap: 3px; justify-content: stretch; grid-template-columns: 1fr auto; padding: 13px; border-bottom: 1px solid #e0e9eb; }
.record strong { grid-column: 1; font-size: 15px; }
.record span { grid-column: 1; font-weight: 400; font-size: 13px; }
.record .el-icon { grid-area: 1 / 2 / 4 / 3; }
.record[aria-pressed=true] { background: #e1f1ee; color: #07594d; }
.when { font-variant-numeric: tabular-nums; color: #526978; }
@container (max-width: 630px) {
  header { gap: 8px; }
  .actions, .plans { width: 100%; justify-content: space-between; gap: 4px; }
  .plans button { flex: 1 0 auto; }
  button { padding: 7px 8px; font-size: 13px; }
  footer { flex-wrap: wrap; }
  footer p { flex: 1 0 calc(100% - 26px); }
}
</style>
