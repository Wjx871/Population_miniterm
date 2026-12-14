<template>
  <div class="assistant-page">
    <div class="assistant-header">
      <AssistantRoutes :active="activeTab" :count="records.length" @switch="switchTab" />
    </div>
    <PolicyMatch v-if="activeTab === 'match'" v-model="profile" />
    <div v-if="libraryVisited" v-show="activeTab === 'library'">
      <PrivateLibrary @agent-run="recordRun" />
    </div>
    <AgentActivity v-if="activeTab === 'agents'" :records="records" @clear="records = []" @library="switchTab('library')" />
    <el-card v-if="activeTab === 'policy'" class="conversation" shadow="never">
      <div v-for="message in messages" :key="message.id" :data-message-id="message.id" class="message" :class="message.role">
        <div class="message-label">{{ message.role === 'user' ? '您的问题' : '助手答复' }}
          <span v-if="message.request" class="answer-context">
            {{ message.request.retrievalMode === 'GRAPH_RAG' ? '图谱检索' : '普通检索' }}
            <template v-if="message.request.asOf"> · {{ message.request.asOf }}</template>
          </span>
        </div>
        <div v-if="message.parts" class="message-text">
          <template v-for="(part, i) in message.parts" :key="i">
            <button v-if="part.index" class="answer-ref" type="button"
              :title="part.section" :aria-label="'定位引用 ' + part.index + '，' + part.section"
              @click="openReference(message, part)">{{ part.text }}</button>
            <template v-else>{{ part.text }}</template>
          </template>
        </div>
        <div v-else class="message-text">{{ message.content }}</div>
        <template v-if="message.response">
          <div class="answer-tools">
            <span v-if="message.response.graphPaths?.length">{{ message.response.citations.length }} 个条款 · {{ message.response.graphPaths.length }} 条关系</span>
            <span v-else-if="message.response.mode === 'SAFE_REFUSAL'">涉及受限信息</span>
            <span v-else-if="message.response.mode === 'SERVICE_ERROR'">检索服务不可用</span>
            <span v-else>{{ evidenceLabel(message.response.evidenceStatus) }}</span>
            <el-button v-if="message.response.mode !== 'SAFE_REFUSAL'" link type="primary" :disabled="loading"
              @click="compare(message.request)">{{ message.request.retrievalMode === 'GRAPH_RAG' ? '用普通检索对照' : '用图谱检索对照' }}</el-button>
            <details v-if="message.response.executionTrace?.length"><summary>核验记录</summary>
              <ul class="trace-list"><li v-for="step in message.response.executionTrace" :key="step">{{ step }}</li></ul>
            </details>
          </div>
          <section v-if="message.response.conditions?.length"><h3>办理条件</h3><ul><li v-for="item in message.response.conditions" :key="item">{{ item }}</li></ul></section>
          <section v-if="message.response.requiredMaterials?.length"><h3>所需材料</h3><ul><li v-for="item in message.response.requiredMaterials" :key="item">{{ item }}</li></ul></section>
          <section v-if="message.response.steps?.length"><h3>办理步骤</h3><ul><li v-for="item in message.response.steps" :key="item">{{ item }}</li></ul></section>
          <section v-if="message.response.warnings?.length && message.response.mode !== 'SERVICE_ERROR' && !message.response.graphPaths?.length"><h3>注意事项</h3><ul><li v-for="item in message.response.warnings" :key="item">{{ item }}</li></ul></section>
          <section v-if="message.response.citations?.length">
            <h3>{{ message.response.citations[0].sourceType === 'POLICY_STATUS' ? '文件时效依据' : '政策依据' }}</h3>
            <el-button
              v-if="message.hasEvidenceGraph" plain size="small"
              :aria-expanded="openEvidenceId === message.id"
              @click="openEvidenceId = openEvidenceId === message.id ? null : message.id"
            >{{ openEvidenceId === message.id ? '收起证据图谱' : '查看证据图谱' }}</el-button>
            <div v-if="openEvidenceId === message.id" class="answer-workbench">
              <PolicyEvidenceWorkbench :response="message.response" :focus-reference="message.focus" />
            </div>
            <details :open="!message.response.graphPaths?.length" class="source-list">
              <summary>查看引用摘要与来源（{{ message.response.citations.length }}）</summary>
              <ul><li v-for="citation in message.response.citations" :key="citation.index">
              <b>[{{ citation.index }}] {{ citation.title }}</b> · {{ citation.section }}
              <div v-if="citation.sourceUrl">
                {{ citation.version }}<span v-if="citation.effectiveDate"> · {{ citation.effectiveDate }} {{ citation.version?.startsWith('办事指南') ? '发布' : '施行' }}</span>
                · <a :href="citation.sourceUrl" target="_blank" rel="noopener noreferrer">查看官方原文</a>
              </div>
              <div v-if="citation.summary">{{ citation.summary }}</div>
              </li></ul>
            </details>
          </section>
          <section v-if="message.response.nextActions?.length"><h3>权限内下一步</h3><el-button v-for="action in message.response.nextActions" :key="action.path" link type="primary" @click="go(action.path)">{{ action.label }} →</el-button></section>
        </template>
      </div>
      <div class="query-controls">
        <div class="mode-switch" role="group" aria-label="检索方式">
          <button v-for="item in modes" :key="item.id" type="button" :aria-pressed="retrievalMode === item.id"
            :disabled="loading" @click="retrievalMode = item.id">{{ item.label }}</button>
        </div>
        <div class="query-date">
          <span>办理日期</span>
          <el-date-picker v-model="asOf" aria-label="办理日期" type="date" value-format="YYYY-MM-DD"
            :disabled="loading" placeholder="以问题为准" :disabled-date="isFuture" />
        </div>
      </div>
      <div class="scope">
        <p class="scope-hint">{{ retrievalMode === 'GRAPH_RAG'
          ? '可对照租房、稳定就业、近亲属产权房三个渠道的落户条件和地点。'
          : '可查青岛落户、居住证、身份证及系统操作。未指定日期时，按问题中的时间或今天检索。' }}</p>
        <button class="catalog-trigger" aria-label="官方文件目录" @click="catalogOpen = true">
          <el-icon><Reading /></el-icon>官方文件目录 <span>{{ catalogSize }} 份</span>
        </button>
      </div>
      <OfficialCatalog v-if="catalogOpen" v-model="catalogOpen" />
      <el-space v-if="examples.length" class="assistant-suggestions" wrap aria-label="推荐问题">
        <el-button v-for="item in examples" :key="item" plain :disabled="loading" @click="ask(item)">{{ item }}</el-button>
      </el-space>
      <div class="composer">
        <el-input v-model="question" type="textarea" :rows="3" maxlength="500" show-word-limit placeholder="请输入业务办理问题，写明办理地和具体情况。请勿输入身份证号等个人信息。" @keydown.enter.exact="sendOnEnter" />
        <div class="actions">
          <el-button v-if="messages.length" text :disabled="loading" @click="resetConversation">清空对话</el-button>
          <el-button v-if="lastFailed" :disabled="loading" @click="send(lastFailed)">重试</el-button>
          <el-button type="primary" :loading="loading" :disabled="!question.trim()" @click="ask(question)">发送</el-button>
        </div>
      </div>
    </el-card>
    <el-card v-if="activeTab === 'tasks'" shadow="never" class="checklist-card">
      <template #header><div class="checklist-title"><span>办理任务核验台</span></div></template>
      <p class="checklist-intro">输入办理事项，按系统指南生成待核对清单。清单仅供参考，不会提交申请或修改业务数据。</p>
      <div class="checklist-examples"><el-button v-for="item in checklistExamples" :key="item" size="small" plain @click="checklistQuestion = item">{{ item }}</el-button></div>
      <div class="checklist-form"><el-input v-model="checklistQuestion" maxlength="500" placeholder="例如：我要办理户籍迁入，材料不全怎么办？" @keydown.enter.prevent="generateChecklist" /><el-button type="primary" :loading="checklistLoading" :disabled="!checklistQuestion.trim()" @click="generateChecklist">生成任务清单</el-button></div>
      <template v-if="workflow"><div class="workflow-head"><div><b>{{ workflow.businessType }}</b><span>已完成 {{ workflow.usedTools?.length || 0 }} 个受控工具步骤</span></div><el-tag :type="evidenceTagType(workflow.evidenceStatus)">{{ evidenceLabel(workflow.evidenceStatus) }}</el-tag></div><div class="workflow-tools"><span v-for="tool in workflow.usedTools" :key="tool">✓ {{ tool }}</span></div><el-descriptions :column="1" border class="workflow-summary"><el-descriptions-item label="下一步建议">{{ workflow.nextStep }}</el-descriptions-item></el-descriptions><el-table :data="workflow.checklist" border size="small" class="checklist-table"><el-table-column prop="name" label="任务项" width="150"/><el-table-column prop="status" label="核验状态" width="150"><template #default="scope"><el-tag :type="scope.row.needsConfirmation ? 'warning' : 'success'" size="small">{{ scope.row.status }}</el-tag></template></el-table-column><el-table-column prop="guidance" label="依据与办理建议" min-width="320"/></el-table><div class="workflow-footer"><span>政策依据：{{ workflow.policy?.citations?.length || 0 }} 条</span><el-button v-if="workflow.actionPath" type="primary" plain @click="go(workflow.actionPath)">进入相关业务功能 →</el-button></div></template>
    </el-card>
  </div>
</template>

<script setup>
import { computed, defineAsyncComponent, nextTick, ref, watch } from 'vue'
import { Reading } from '@element-plus/icons-vue'
import { useRoute, useRouter } from 'vue-router'
import { ElMessage } from 'element-plus'
import { getPolicySuggestions, queryPolicyAssistant, generateMaterialChecklist } from '../../api/policyAssistant.js'
import AssistantRoutes from '../../components/assistant/AssistantRoutes.vue'
import { buildEvidenceGraph } from '../../components/assistant/policyEvidenceGraph.js'

const PrivateLibrary = defineAsyncComponent(() => import('../../components/assistant/PrivateLibrary.vue'))
const PolicyMatch = defineAsyncComponent(() => import('../../components/assistant/PolicyMatch.vue'))
const AgentActivity = defineAsyncComponent(() => import('../../components/assistant/AgentActivity.vue'))
const OfficialCatalog = defineAsyncComponent(() => import('../../components/assistant/OfficialCatalog.vue'))
const catalogOpen = ref(false)
const catalogSize = __QINGDAO_CATALOG_SIZE__
const tabIds = new Set(['policy', 'match', 'tasks', 'library', 'agents'])
const route = useRoute()
const activeTab = computed(() => tabIds.has(route.query.tab) ? route.query.tab : 'policy')
const libraryVisited = ref(false)
const profile = ref({})
const records = ref([])
let runId = 0
function recordRun({ label, run, retrieval, audit }) {
  // 只在本页保留脱敏的运行指标，忽略文档标识和用户输入。
  records.value = [{ id: ++runId, time: Date.now(), label, run, retrieval, audit }, ...records.value].slice(0, 12)
}
function switchTab(id) {
  if (id === activeTab.value) return
  router.replace({ query: { ...route.query, tab: id === 'policy' ? undefined : id } })
}
const PolicyEvidenceWorkbench = defineAsyncComponent(() => import('../../components/assistant/PolicyEvidenceWorkbench.vue'))
const openEvidenceId = ref(null)
let messageSequence = 0
const modes = [{ id: 'RAG', label: '普通检索 RAG' }, { id: 'GRAPH_RAG', label: '图谱检索 GraphRAG' }]
const retrievalMode = ref('RAG')
const asOf = ref(null)
const graphExamples = ['青岛租房和稳定就业落户都要居住登记吗？', '青岛哪些落户渠道要求夫妻无房？', '青岛稳定就业落户可以落在哪些地方？']
const isFuture = date => date.getTime() > Date.now()

const router = useRouter(); const suggestions = ref([]); const messages = ref([]); const question = ref(''); const loading = ref(false); const lastFailed = ref(null)
const checklistQuestion = ref(''); const checklistLoading = ref(false); const workflow = ref(null)
const checklistExamples = ['我要办理户籍迁入', '居住证到期后怎么办？', '申请被驳回后如何补正？']
const ACTION_WHITELIST = new Set(['/migrations', '/migrations/in', '/migrations/out', '/migrations/in/apply', '/migrations/out/apply', '/residence-permits', '/residence-permits/expiring', '/approvals', '/households', '/applications', '/cancellations', '/queries/comprehensive'])
let loadedSuggestions = false
watch(activeTab, async tab => {
  if (tab === 'library') libraryVisited.value = true
  if (tab !== 'policy' || loadedSuggestions) return
  loadedSuggestions = true
  try { suggestions.value = await getPolicySuggestions() } catch { loadedSuggestions = false }
}, { immediate: true })
const localExamples = ['青岛租房落户需要准备哪些材料？', '青岛身份证丢了怎么补办？', '青岛电子居住证如何申领？']
const examples = computed(() => retrievalMode.value === 'GRAPH_RAG' ? graphExamples
  : [...new Set([...localExamples, ...suggestions.value])].slice(0, 6))
function resetConversation() {
  messages.value = []
  lastFailed.value = null
  openEvidenceId.value = null
}
function sendOnEnter(event) {
  if (event.isComposing || event.keyCode === 229) return
  event.preventDefault()
  ask(question.value)
}
function compare(request) {
  const mode = request.retrievalMode === 'GRAPH_RAG' ? 'RAG' : 'GRAPH_RAG'
  send({ ...request, retrievalMode: mode })
}
function answerParts(content, response) {
  // 每行只定位该结论引用的关系。同一条款可以支持多条不同结论。
  return content.split(/(\n)/).flatMap(line => line.split(/(\[\d+\])/).map(text => {
    const index = Number(text.match(/^\[(\d+)\]$/)?.[1])
    const citation = response.citations.find(c => c.index === index)
    if (!citation) return { text }
    const path = response.graphPaths?.find(p => p.citationIndex === index && line.includes(p.object))
    return { text, index, section: citation.section, target: path?.object }
  }))
}
function openReference(message, part) {
  message.focus = { index: part.index, target: part.target }
  openEvidenceId.value = message.id
}
function ask(value) {
  const text = String(value || '').trim()
  if (!text || loading.value || text.length > 500) return
  const history = messages.value.slice(-6).map(item => ({ role: item.role, content: item.content.slice(0, 500) }))
  if (question.value.trim() === text) question.value = ''
  send({ text, history, retrievalMode: retrievalMode.value, asOf: asOf.value })
}
async function send(request) {
  if (loading.value) return
  const { text, history } = request
  loading.value = true
  lastFailed.value = null
  const userId = ++messageSequence
  messages.value.push({ id: userId, role: 'user', content: text })
  try {
    const response = await queryPolicyAssistant(text, history, request)
    const content = response.answerSummary || response.answer
    const hasEvidenceGraph = buildEvidenceGraph(response).edges.length > 0
    messages.value.push({
      id: ++messageSequence,
      role: 'assistant',
      content, response, request, hasEvidenceGraph,
      parts: hasEvidenceGraph ? answerParts(content, response) : null,
    })
    openEvidenceId.value = response.graphPaths?.length ? messageSequence : null
    if (messages.value.length > 8) messages.value.splice(0, messages.value.length - 8)
    await nextTick()
    document.querySelector(`[data-message-id="${messageSequence}"]`)?.scrollIntoView({ block: 'start' })
  } catch {
    messages.value = messages.value.filter(item => item.id !== userId)
    lastFailed.value = request
    ElMessage.error('咨询请求失败，请检查网络后重试')
  } finally {
    loading.value = false
  }
}
function evidenceLabel(status) { return ({ SUFFICIENT: '依据充分', PARTIAL: '依据部分充分', INSUFFICIENT: '依据不足' })[status] || '正在核验' }
function evidenceTagType(status) { return status === 'SUFFICIENT' ? 'success' : status === 'PARTIAL' ? 'warning' : 'danger' }
function go(path) { if (!ACTION_WHITELIST.has(path)) return; const target = router.resolve(path); if (target.matched.length && target.meta && target.meta.requiresAuth !== false) router.push(path) }
async function generateChecklist() { const text = checklistQuestion.value.trim(); if (!text || checklistLoading.value) return; checklistLoading.value = true; try { workflow.value = await generateMaterialChecklist(text, false) } catch { ElMessage.error('无法生成核验建议，请稍后重试') } finally { checklistLoading.value = false } }
</script>

<style scoped>
.assistant-header { container: assistant / inline-size; }
.assistant-suggestions { padding-bottom: 4px; }
.message + .query-controls { padding-top: 12px; }
.query-controls, .query-date, .answer-tools { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; }
.query-controls { justify-content: space-between; }
.mode-switch { display: inline-flex; max-width: 100%; padding: 4px; border-radius: 10px; background: #f0f3f5; }
.mode-switch button { font: inherit; color: #495f68; font-size: 14px; border: none; border-radius: 7px; padding: 9px 14px; background: transparent; cursor: pointer; }
.mode-switch button[aria-pressed="true"] { color: #fff; background: #155e54; font-weight: 600; }
.mode-switch button:focus-visible { outline: 2px solid #118179; outline-offset: 1px; }
.mode-switch button:disabled { cursor: progress; }
.query-date, .scope-hint, .answer-tools, .answer-context { font-size: 13px; color: #536873; font-weight: 400; }
.query-date :deep(.el-date-editor) { width: 155px; }
.scope { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 5px; margin: 14px 0; }
.scope-hint { line-height: 1.65; margin: 0; }
.catalog-trigger {
  font: inherit; font-size: 14px; background: none; display: inline-flex; align-items: center;
  color: #115e53; border: 0; gap: 6px; padding: 5px 0; cursor: pointer; font-weight: 600;
}
.catalog-trigger span { color: #526777; font-size: 13px; font-weight: 400; }
.catalog-trigger:hover { text-decoration: underline; text-underline-offset: 4px; }
.assistant-suggestions :deep(.el-button) { white-space: normal; height: auto; line-height: 1.5; text-align: left; }
.conversation .message.assistant { scroll-margin-top: 90px; max-width: 100%; }
.answer-context { margin-left: 10px; }
.answer-tools { margin-top: 12px; gap: 8px 18px; }
.answer-tools summary { cursor: pointer; }
.answer-tools details[open] { flex-basis: 100%; }
@media(max-width:580px) {
  .mode-switch button { font-size: 12px; padding: 9px 7px; }
  .conversation :deep(.el-card__body) { padding: 12px; }
  .conversation .message.assistant { padding: 10px; }
  .answer-context { display: block; margin: 4px 0; }
}
.answer-workbench { margin-block: 10px 14px; }
.answer-ref { border: 0; border-radius: 5px; padding: 2px 5px; background: #e0efeb; color: #0c594f; font-weight: 600; cursor: pointer; }
.answer-ref:hover, .answer-ref:focus-visible { background: #155e54; color: #fff; }
.source-list { margin-top: 12px; font-size: 14px; line-height: 1.6; }
.source-list summary { color: #235b55; cursor: pointer; }
.source-list ul { padding-left: 0; list-style: none; }
.assistant-page { max-width: 1240px; margin: 0 auto; color: #102d40; }
@media(max-width:580px) {
  .checklist-form, .workflow-footer { flex-direction: column; gap: 10px; }
}
.checklist-title{display:flex;align-items:center;justify-content:space-between}.checklist-intro{margin-top:0;color:#5f6f82;line-height:1.65}.checklist-examples{display:flex;flex-wrap:wrap;gap:8px;margin:12px 0}.checklist-form{display:flex;gap:10px}.workflow-head{display:flex;justify-content:space-between;align-items:center;margin-top:16px;padding:12px 14px;border:1px solid #dceee9;border-radius:10px 10px 0 0;background:linear-gradient(120deg,#effaf7,#f8fbff)}.workflow-head b{color:#165b55}.workflow-head span{margin-left:10px;color:#718297;font-size:12px}.workflow-tools{display:flex;flex-wrap:wrap;gap:7px;padding:10px 14px;border:1px solid #e4edf0;border-top:0;color:#4c6d79;font-size:12px}.workflow-tools span{padding:3px 7px;border-radius:99px;background:#f1f7f6}.workflow-summary,.checklist-table{margin:16px 0}.workflow-footer{display:flex;justify-content:space-between;align-items:center;color:#7a889b;font-size:12px}.message{margin:16px 0;padding:14px 16px;border-radius:8px;max-width:92%;animation:message-in .32s ease both}.message.user{margin-left:auto;background:#eaf3ff}.message.assistant{background:#f7f9fc;border:1px solid #e6edf5}.message-label{font-weight:600;color:#285e9d;margin-bottom:8px}.message-text{white-space:pre-wrap;line-height:1.7;color:#273849}.message section{border-top:1px solid #e6edf5;margin-top:14px;padding-top:10px}.message h3{font-size:14px;margin:0 0 8px;color:#34495e}.message li{margin:8px 0;line-height:1.55}.trace-list{margin:9px 0 0;padding-left:0;list-style:none;color:#48677a;font-size:12px}.trace-list li{margin:4px 0}.composer{margin-top:20px;border-top:1px solid #edf0f5;padding-top:16px}.actions{display:flex;justify-content:flex-end;gap:8px;margin-top:10px}@keyframes message-in{from{opacity:0;transform:translateY(10px)}to{opacity:1;transform:none}}
</style>
