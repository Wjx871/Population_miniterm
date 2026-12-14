<template>
  <section class="audit" aria-label="最近一次核验">
    <div class="summary" role="status">
      <strong v-if="audit.agreed">{{ audit.agreed }} 条一致</strong>
      <strong v-else>{{ audit.outcomes.length ? '双方未达成一致' : '未找到可共同举证的关系' }}</strong>
      <span v-if="differences" class="warn">{{ differences }} 条待辨别</span>
      <span>本次新增 {{ audit.added }} 条</span>
    </div>
    <div v-for="role in roles" :key="role.role" class="reading">
      <span>{{ role.role === 'EXTRACTOR' ? '抽取方' : '核验方' }}</span>
      <span>原文支持 {{ role.count }} 条<template v-if="role.invalid"> · 过滤 {{ role.invalid }}</template><template v-if="role.duplicate"> · 重复 {{ role.duplicate }}</template></span>
      <span>{{ seconds(role.elapsedMs) }}</span>
    </div>
    <button type="button" class="show-run" :aria-expanded="openRun" @click="openRun = !openRun">
      <el-icon><Connection /></el-icon>协作过程<el-icon><ArrowRight /></el-icon>
    </button>
    <AgentRunGraph v-if="openRun" :run="audit.agentRun" :audit="audit" />
    <details :open="differences > 0">
      <summary>核验明细 · {{ time }} · {{ seconds(audit.agentRun.elapsedMs) }}</summary>
      <p>两方各读同一片段，按事项、关系、取值和完整原句比对。</p>
      <p v-if="roles.some(r => r.expanded)">已按原句拆分并列材料，任选项保留为整体。</p>
      <p v-if="differences" class="warn">有分歧的结果仅供对照，不新增候选。已有关系保留原状态。</p>
      <div v-for="(row, i) in audit.outcomes" :key="i" class="outcome">
        <b :class="{ warn: row.verdict !== 'AGREED' }">{{ verdict(row) }}</b>
        <div>{{ row.subject }} · {{ row.relation }} · {{ row.object }}</div>
        <q>{{ row.quote }}</q>
      </div>
      <small>两次独立请求 · {{ audit.model }} · {{ audit.host }}</small>
    </details>
  </section>
</template>

<script setup>
import { computed, ref } from 'vue'
import { ArrowRight, Connection } from '@element-plus/icons-vue'
import AgentRunGraph from './AgentRunGraph.vue'

const props = defineProps({ audit: { type: Object, required: true } })
const openRun = ref(false)
const roles = computed(() => ['EXTRACTOR', 'VERIFIER'].map(name =>
  props.audit.agentRun.steps.find(step => step.role === name)))
const differences = computed(() => props.audit.outcomes.length - props.audit.agreed)
const time = computed(() => new Date(props.audit.checkedAt).toLocaleString('zh-CN', {
  month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
}))
const seconds = ms => ms < 1000 ? ms + ' ms' : (ms / 1000).toFixed(1) + ' 秒'
function verdict(row) {
  if (row.verdict === 'AGREED') return '双方一致'
  const source = row.extracted ? '抽取方' : '核验方'
  if (row.verdict === 'VALUE_DIFF') return source + ' · 取值不同'
  if (row.verdict === 'QUOTE_DIFF') return source + ' · 引文不同'
  return '仅' + source + '找到'
}
</script>

<style scoped>
.audit { margin-top: 16px; color: var(--muted); font-size: 13px; font-variant-numeric: tabular-nums; line-height: 1.65; overflow-wrap: anywhere; }
.summary { display: flex; flex-wrap: wrap; gap: 2px 12px; margin-bottom: 8px; color: var(--ink); }
strong, b { color: var(--green); }
.reading { display: grid; grid-template-columns: 4em 1fr auto; gap: 4px; padding: 3px 0; }
.reading span:first-child { color: var(--ink); }
.show-run { display: flex; align-items: center; gap: 6px; font: inherit; border: none; background: none; color: var(--green); cursor: pointer; padding: 6px 0; }
.show-run:focus-visible { outline: 2px solid #187e70; outline-offset: 2px; }
.show-run[aria-expanded=true] .el-icon:last-child { transform: rotate(90deg); }
.show-run:hover { text-decoration: underline; }
details { margin-top: 8px; border-top: 1px solid var(--line); }
summary { padding: 9px 0 2px; cursor: pointer; font-size: 12px; }
summary:hover { color: var(--green); }
.outcome { padding-block: 8px; color: var(--ink); }
.outcome + .outcome { border-top: 1px solid var(--line); }
q, small { color: var(--muted); }
small { font-size: 12px; display: block; margin-top: 4px; }
.warn { color: #845215; }
</style>
