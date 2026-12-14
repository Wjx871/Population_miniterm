<template>
  <aside class="retrieval" aria-label="检索详情">
    <div v-if="result.related" class="related">
      <strong>相关原文 · 未计入引用</strong>
        <span>{{ result.related.section }} · {{ result.related.location }} · {{ result.related.version }}</span>
      <p>{{ result.related.summary }}</p>
    </div>
    <p v-if="notice" class="notice" role="status">{{ notice }}</p>
    <div class="tools">
      <button v-if="trace" :aria-expanded="expanded" @click="expanded = !expanded">
        <el-icon><ArrowRight /></el-icon>
        {{ names[trace.strategy] }} · {{ result.citations.length }} 处引用
        <span v-if="trace.rerankedCount"> · 已重排 {{ trace.rerankedCount }} 段</span>
      </button>
      <button v-if="result.agentRun" type="button" class="show-run" :aria-expanded="openRun" @click="openRun = !openRun">
        <el-icon><Connection /></el-icon>协作过程
      </button>
      <button v-if="documentId && trace" class="compare" :disabled="loading" :aria-expanded="comparing" @click="compare">
        <el-icon><Switch /></el-icon>{{ loading ? '正在对照…' : comparing ? '收起对照' : '对照' + names[alternative] }}
      </button>
    </div>
    <div v-if="expanded && trace" class="trace">
      <p>可检索 {{ trace.scopeCount }} 段 · 初筛 {{ trace.candidateCount }} 段<template v-if="trace.denseCount"> · 向量检索 {{ trace.denseCount }} 段 · 复用向量 {{ trace.cachedCount }} 段</template></p>
      <p v-if="trace.rewrites.length">检索词调整　{{ trace.rewrites.map(item => item.original + ' → ' + item.term).join('、') }}</p>
      <p v-if="trace.strategy === 'REMOTE' && trace.reranker === 'FIELD'">本次采用本地字段排序。</p>
    </div>
    <AgentRunGraph v-if="openRun" :run="result.agentRun" :retrieval="trace" />
    <div v-if="comparing && comparison" class="comparison">
      <section v-for="answer in [comparison, result]" :key="answer.retrieval.strategy">
        <strong>{{ names[answer.retrieval.strategy] }} · {{ answer.citations.length }} 处引用</strong>
        <p>{{ answer.answer }}</p>
        <small v-if="answer.related">相关段落 · {{ answer.related.section }} · {{ answer.related.location }}</small>
        <small v-for="ref in answer.citations" :key="ref.index">[{{ ref.index }}] {{ ref.section }} · {{ ref.location }}</small>
      </section>
    </div>
  </aside>
</template>

<script setup>
import { computed, onBeforeUnmount, ref } from 'vue'
import { ElMessage } from 'element-plus'
import { ArrowRight, Connection, Switch } from '@element-plus/icons-vue'
import { library } from '../../api/privateLibrary.js'
import AgentRunGraph from './AgentRunGraph.vue'
import { runRecord } from './agentRunGraph.js'

const props = defineProps({
  question: String, documentId: String, version: Number, mode: String, result: Object,
})
const emit = defineEmits(['stale', 'agent-run'])
const names = { LEXICAL: '原词检索', HYBRID: '本地增强', REMOTE: '远程语义' }
const notices = {
  REMOTE_UNCONFIGURED: '远程服务未启用，本次使用本地增强。',
  REMOTE_UNAVAILABLE: '远程向量检索未完成，本次使用本地增强。',
  RERANK_UNAVAILABLE: '已完成向量检索，远程重排暂时不可用。',
}
const trace = computed(() => props.result.retrieval)
const notice = computed(() => notices[trace.value?.fallback] ||
  (trace.value?.requested === 'REMOTE' && !trace.value.denseCount ? '本地初筛未找到候选片段，本次未发送数据。' : ''))
const expanded = ref(false)
const openRun = ref(false)
let disposed = false
onBeforeUnmount(() => { disposed = true })
const comparison = ref(null)
const comparing = ref(false)
const loading = ref(false)
// 对照始终使用本地算法，复用原问题和版本，避免再次触发远程调用。
const alternative = computed(() => trace.value.strategy === 'HYBRID' ? 'LEXICAL' : 'HYBRID')
async function compare() {
  if (comparison.value) {
    comparing.value = !comparing.value
    return
  }
  if (loading.value) return
  loading.value = true
  try {
    comparison.value = await library.query({ question: props.question, documentId: props.documentId,
      version: props.version, retrievalMode: props.mode, strategy: alternative.value })
    if (disposed) return
    if (comparison.value.agentRun) {
      emit('agent-run', runRecord({
        run: comparison.value.agentRun, retrieval: comparison.value.retrieval,
        label: props.mode === 'GRAPH_RAG' ? '图谱检索对照' : '原文检索对照',
      }))
    }
    comparing.value = true
  } catch (error) {
    if (error.response?.status === 409) {
      ElMessage.warning('文档已更新，请重新检索后再对照')
      emit('stale')
    }
  } finally { loading.value = false }
}
</script>

<style scoped>
.retrieval { margin-top: 12px; font-size: 13px; line-height: 1.65; }
.tools { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 4px 14px; padding-top: 8px; border-top: 1px solid #d5e6e0; }
button { display: flex; align-items: center; flex-wrap: wrap; gap: 4px; color: var(--muted); font: inherit; background: none; border: 0; cursor: pointer; padding: 4px 0; }
.compare, .show-run, button:hover, strong { color: var(--green); }
button:hover, .show-run[aria-expanded=true] { text-decoration: underline; }
button:focus-visible { outline: 2px solid #187e70; outline-offset: 2px; }
button[aria-expanded=true]:first-child:not(.show-run) .el-icon { transform: rotate(90deg); }
.agent-run { margin-top: 8px; }
.trace, .related span, small { color: var(--muted); }
.notice { color: #855219; }
.comparison { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 255px), 1fr)); gap: 10px; margin-top: 8px; }
.comparison section, .related { background: white; padding: 12px 14px; border-radius: 6px; }
.related { margin-bottom: 12px; }
.related strong { color: #855219; }
.related span, small { display: block; font-size: 12px; margin-top: 3px; }
p { margin: 4px 0 8px; white-space: pre-line; }
@media (prefers-reduced-motion: no-preference) {
  .el-icon { transition: transform .18s ease; }
}
</style>
