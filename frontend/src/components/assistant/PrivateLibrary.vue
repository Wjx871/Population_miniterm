<template>
  <section class="private-library" :class="{ 'is-dragging': dragging }" aria-label="私有知识库"
    @dragover.prevent="dragging = true" @dragleave.self="dragging = false" @drop.prevent="dropFiles">
    <input ref="picker" type="file" hidden accept=".md,.txt,.docx,.pdf" :multiple="!replaceId" @change="picked">
    <div v-if="dragging" class="drop-cover" @dragleave.prevent="dragging = false">松开以添加文档</div>
    <div v-if="disconnected" class="library-alert" role="alert">
      暂时无法同步知识库，请检查服务连接。<button @click="refresh()">重新连接</button>
    </div>
    <div v-else-if="initial" class="initial" role="status">正在读取文档…</div>
    <div v-else-if="!documents.length" class="library-empty">
      <div class="import-area">
        <div class="folder-symbol" aria-hidden="true"><span></span><span></span><i></i></div>
        <h2>添加第一份文档</h2>
        <p>拖入文件，自动提取正文、建立索引和关系图。</p>
        <button type="button" class="primary" :disabled="busy" @click="choose()">
          <el-icon><Upload /></el-icon>{{ busy ? '正在上传…' : '选择文件' }}
        </button>
        <small>PDF（文字版）、DOCX、TXT、MD · 每份不超过 5 MB</small>
      </div>
      <article class="sample">
        <div class="sample-paper" aria-hidden="true">
          <div class="issuer">青岛市人民政府</div>
          <p>青政字〔2023〕32号</p>
          <h3>关于进一步深化户籍制度改革的通知</h3>
          <div class="sample-rule"></div>
          <strong>第二条第二项　租房落户</strong>
          <p>青岛城镇租房落户同时要求租赁合同备案和居住登记，租赁合同尚未备案时，该渠道的条件尚未满足。</p>
        </div>
        <div class="sample-copy">
          <h3>青岛政策与办事指南</h3>
          <p>浏览 {{ catalogSize }} 份官方文件摘编，按需加入私有知识库。</p>
          <button type="button" class="catalog-entry" :disabled="busy" @click="catalogOpen = true">
            <el-icon><Reading /></el-icon>官方文件目录<el-icon><Right /></el-icon>
          </button>
        </div>
      </article>
    </div>
    <div v-else class="workspace">
      <aside class="library-files">
        <div class="file-heading">
          <h2>我的文档 <span>{{ documents.length }}</span></h2>
          <button class="primary" :disabled="busy" @click="choose()"><el-icon><Plus /></el-icon>添加</button>
        </div>
        <button type="button" class="catalog-entry" :disabled="busy" @click="catalogOpen = true">
          <el-icon><Reading /></el-icon>官方文件目录<span>{{ catalogSize }} 份</span><el-icon><Right /></el-icon>
        </button>
        <label class="file-search"><el-icon><Search /></el-icon><input v-model.trim="filter" type="search" placeholder="按文件名查找" aria-label="按文件名查找"></label>
        <div class="file-list">
          <button v-for="doc in filtered" :key="doc.id" class="file-item" :aria-current="doc.id === selected" @click="selected = doc.id">
            <el-icon><Document /></el-icon>
            <span><b :title="doc.name">{{ doc.name }}</b>
              <small :class="doc.status">{{ statusLabel[doc.status] }}<template v-if="doc.version"> · V{{ doc.version }} · {{ doc.chunkCount }} 片段</template></small>
            </span>
          </button>
          <p v-if="!filtered.length">未找到匹配文档</p>
        </div>
        <nav v-if="overview?.contents.length" class="contents" aria-label="片段目录">
          <header><b>片段目录</b><button class="text-link" :aria-current="!passage && !result" @click="showOverview">全部关系</button></header>
          <div>
            <button v-for="item in overview.contents" :key="item.ordinal" :aria-current="item.ordinal === (reviewing ? reviewOrdinal : passage?.ordinal) && !result"
              :title="item.excerpt" @click="selectPassage(item)">
              <b>{{ reviewing || item.section === current.name.replace(/\.[^.]+$/, '') ? item.excerpt : item.section }}</b>
              <small>{{ item.location }} · {{ item.relationCount }} 条{{ reviewing ? '已入图' : '关系' }}</small>
            </button>
          </div>
        </nav>
      </aside>
      <div v-if="current" ref="pane" class="document-pane">
        <header class="file-info">
          <div><h2>{{ current.name }}</h2>
            <p>{{ fileSize(current.size) }}<template v-if="current.version"> · V{{ current.version }} · {{ current.chunkCount }} 个片段 · {{ current.relationCount }} 条关系{{ reviewing ? '已入图' : '' }}</template></p>
          </div>
          <div class="file-actions">
            <button v-if="current.version" class="review-entry" :aria-pressed="reviewing" @click="toggleReview">
              <el-icon><Connection /></el-icon>{{ reviewing ? '返回知识图谱' : '智能抽取' }}
            </button>
            <button v-if="current.version" @click="download(current)"><el-icon><Download /></el-icon>原件</button>
            <button :disabled="busy || processing(current)" @click="choose(current.id)"><el-icon><Refresh /></el-icon>替换</button>
            <button :disabled="busy" class="remove" @click="remove(current)"><el-icon><Delete /></el-icon>删除</button>
          </div>
        </header>
        <div v-if="current.status !== 'READY'" class="progress" :class="current.status" role="status">
          <span><template v-if="current.version">新版《{{ current.pendingName }}》</template>{{ statusLabel[current.status] }}。{{ current.error }}
            <template v-if="current.version">当前仍使用 V{{ current.version }}。</template></span>
          <button v-if="current.status === 'FAILED'" class="text-link" :disabled="busy" @click="retry(current)">重新入库</button>
        </div>
        <PrivateExtraction v-if="current.version && reviewing" :key="current.id + '-' + current.version"
          v-model:ordinal="reviewOrdinal" :doc="current" @changed="reviewChanged" @stale="refresh()"
          @agent-run="emit('agent-run', $event)" />
        <template v-else-if="current.version">
          <form class="library-query" @submit.prevent="ask(question)">
            <div class="query-options">
              <div role="group" aria-label="私库检索方式">
                <button v-for="item in modes" :key="item.id" type="button" :aria-pressed="mode === item.id" @click="mode = item.id">{{ item.label }}<span>{{ item.method }}</span></button>
              </div>
              <span class="query-selects">
                <select v-model="strategy" aria-label="检索策略">
                  <option value="HYBRID">本地增强</option>
                  <option value="LEXICAL">原词检索</option>
                  <option value="REMOTE" :disabled="!canUseRemote">{{ scope !== 'one' ? '远程语义（限单篇）' : overview?.remoteRetrieval ? '远程语义' : '远程语义（未启用）' }}</option>
                </select>
                <select v-model="scope" aria-label="检索范围">
                  <option value="one">当前文档</option>
                  <option value="all">全部已入库文档（{{ readyCount }}）</option>
                </select>
              </span>
            </div>
            <div class="ask-row">
              <textarea v-model="question" rows="1" maxlength="500" aria-label="向私有知识库提问"
                :placeholder="mode === 'RAG' ? '输入问题，查找文档原文' : '输入问题，查找相关事项与依据'"
                @keydown.enter.exact="submitQuestion"></textarea>
              <button class="primary" :disabled="asking || !question.trim()"><el-icon><Search /></el-icon>{{ asking ? '检索中' : '检索' }}</button>
            </div>
            <div v-if="!result && examples.length" class="examples">
              <button v-for="text in examples" :key="text" type="button" :disabled="asking" @click="ask(text)">{{ text }}</button>
            </div>
          </form>
          <article v-if="passage && !result" class="library-answer source-passage">
            <header><h3>{{ passage.section }} · {{ passage.location }}</h3><button class="text-link" @click="showOverview">返回文档概览</button></header>
            <p>{{ passage.summary }}</p>
          </article>
          <section v-if="result" class="library-answer" aria-live="polite">
            <header><h3>{{ asked }}</h3><button class="text-link" @click="showOverview">返回文档概览</button></header>
            <p v-for="(line, i) in answerLines" :key="i">
              <template v-for="(part, j) in line" :key="j">
                <button v-if="part.index" class="answer-ref" :title="part.title" @click="openSource(part)">{{ part.text }}</button>
                <template v-else>{{ part.text }}</template>
              </template>
            </p>
            <button v-if="!result.graphPaths.length && mode === 'GRAPH_RAG' && result.evidenceStatus !== 'REFUSED'"
              class="text-link" @click="searchText">改用原文检索</button>
            <PrivateRetrieval v-if="result.retrieval || result.agentRun" :key="graphKey" :result="result" :question="asked"
              :document-id="scope === 'one' ? selected : null" :version="current.version" :mode="mode"
              @stale="refresh()" @agent-run="emit('agent-run', $event)" />
          </section>
          <div v-if="!result && !passage && overview?.contents.length > 1" class="structure-actions">
            <button v-if="overview.graphPaths.length" class="text-link" @click="structure = !structure">
              {{ structure ? '查看业务关系' : '按文档结构查看' }}
            </button>
            <span v-else>未提取到明确的业务关系，可浏览原文结构或检索正文。</span>
            <div v-if="structure && pageCount > 1">
              <button :disabled="outlinePage === 0" @click="outlinePage--">上一组</button>
              <span>{{ outlinePage + 1 }} / {{ pageCount }}</span>
              <button :disabled="outlinePage + 1 >= pageCount" @click="outlinePage++">下一组</button>
            </div>
          </div>
          <p v-if="display?.truncated" class="limited">{{ result || passage ? '结果较多，请缩小提问范围查看具体依据。' : '概览只显示部分关系，可从片段目录逐条查看。' }}</p>
          <PolicyEvidenceWorkbench v-if="display?.graphPaths?.length || display?.structure" :key="[graphKey, structure, outlinePage].join('-')"
            :response="display" :focus-reference="focus" @open-segment="selectPassage" />
          <section v-else-if="result?.citations.length" class="text-evidence">
            <details v-for="ref in result.citations" :key="ref.index" :id="'source-' + ref.index" :open="ref.index === (focus?.index || 1)">
              <summary>[{{ ref.index }}] {{ ref.title }} · {{ ref.version }} · {{ ref.location }}</summary>
              <b>{{ ref.section }}</b><p>{{ ref.summary }}</p>
            </details>
          </section>
          <div v-else-if="!result" class="no-graph" role="status">
            <template v-if="graphFailed">暂时无法载入关系图。<button class="text-link" @click="loadGraph()">重试</button></template>
            <template v-else-if="!overview">正在读取文档关系…</template>
            <template v-else>{{ passage ? '此片段' : '正文已入库，' }}未发现可展示的明确关系。可用原文检索查找片段。</template>
          </div>
        </template>
      </div>
    </div>
    <footer v-if="!initial && !disconnected" class="library-privacy"><el-icon><Lock /></el-icon>默认在本地处理。远程检索与模型抽取均需逐次确认发送范围。请勿上传敏感资料。</footer>
    <OfficialCatalog v-if="catalogOpen" v-model="catalogOpen" :documents="documents" :busy="busy"
      :submit="importCatalog" :disconnected="disconnected" @reconnect="refresh()" @locate="locateDocument" />
  </section>
</template>

<script setup>
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { Upload, Plus, Document, Search, Lock, Reading, Download, Refresh, Delete, Right, Connection } from '@element-plus/icons-vue'
import { library } from '../../api/privateLibrary.js'
import PolicyEvidenceWorkbench from './PolicyEvidenceWorkbench.vue'
import PrivateRetrieval from './PrivateRetrieval.vue'
import PrivateExtraction from './PrivateExtraction.vue'
import { runRecord } from './agentRunGraph.js'
import { entryState } from './officialCatalog.js'

const OfficialCatalog = defineAsyncComponent(() => import('./OfficialCatalog.vue'))
const catalogSize = __QINGDAO_CATALOG_SIZE__
const catalogOpen = ref(false)
const emit = defineEmits(['agent-run'])
const statusLabel = { QUEUED: '等待处理', PARSING: '解析正文中', INDEXING: '建立索引与图谱中', READY: '已入库', FAILED: '入库失败' }
const modes = [{ id: 'GRAPH_RAG', label: '图谱检索', method: 'GraphRAG' }, { id: 'RAG', label: '原文检索', method: 'RAG' }]
const processing = doc => ['QUEUED', 'PARSING', 'INDEXING'].includes(doc.status)
const fileSize = size => size < 1024 ? size + ' B' : size < 1048576 ? (size / 1024).toFixed(1) + ' KB' : (size / 1048576).toFixed(1) + ' MB'
const documents = ref([])
const selected = ref('')
const filter = ref('')
const current = computed(() => documents.value.find(doc => doc.id === selected.value))
const filtered = computed(() => documents.value.filter(doc => doc.name.toLowerCase().includes(filter.value.toLowerCase())))
const readyCount = computed(() => documents.value.filter(doc => doc.version).length)
const picker = ref(null)
const replaceId = ref(null)
const initial = ref(true)
const disconnected = ref(false)
const busy = ref(false)
const dragging = ref(false)
let timer, disposed = false, listSequence = 0

function notifyConflict(error) {
  if (error.response?.status === 409) ElMessage.warning(error.response.data.message || '文档状态已变化，请刷新后重试')
}
async function refresh(preferred) {
  if (disposed) return
  clearTimeout(timer)
  const sequence = ++listSequence
  try {
    const items = await library.list()
    if (disposed || sequence !== listSequence) return
    documents.value = items
    selected.value = items.find(doc => doc.id === (preferred || selected.value))?.id || items[0]?.id || ''
    disconnected.value = false
    if (items.some(processing)) timer = setTimeout(() => refresh(), 800)
  } catch {
    if (sequence === listSequence) disconnected.value = true
  } finally { if (sequence === listSequence) initial.value = false }
}
onMounted(() => refresh())
onBeforeUnmount(() => { disposed = true; clearTimeout(timer); ++querySequence; ++graphSequence })

async function choose(id = null) {
  replaceId.value = id
  await nextTick()
  picker.value.click()
}
function picked(event) {
  const files = Array.from(event.target.files)
  event.target.value = ''
  upload(files, replaceId.value)
}
function dropFiles(event) {
  dragging.value = false
  upload(Array.from(event.dataTransfer.files))
}
async function locateDocument(id) {
  catalogOpen.value = false
  filter.value = ''
  selected.value = id
  await nextTick()
  pane.value?.scrollIntoView({ block: 'nearest' })
}
async function importCatalog(entries) {
  const failures = {}
  if (busy.value || !entries.length) return failures
  busy.value = true
  let last
  try {
    // 刷新其他标签页的上传结果，串行入队。只新增文件或重试首次入库失败的记录。
    await refresh()
    if (disconnected.value || disposed) return
    clearTimeout(timer)
    for (const entry of entries) {
      if (disposed) break
      const state = entryState(entry, documents.value)
      if (!state.selectable) continue
      try {
        last = state.retry ? await library.retry(state.doc.id)
          : await library.upload(new File([entry.raw], entry.filename, { type: 'text/markdown' }))
        documents.value = [last, ...documents.value.filter(doc => doc.id !== last.id)]
        filter.value = ''
      } catch (error) {
        const message = error.response?.data?.message || '提交失败，请重试。'
        failures[entry.id] = { message, duplicate: message.includes('内容已存在') }
        if (error.response?.status === 401 || error.response?.status === 403) break
      }
    }
    await refresh(last?.id)
    return failures
  } finally { busy.value = false }
}
async function upload(files, id = null) {
  if (!files.length || busy.value) return
  if (id && files.length !== 1) return ElMessage.warning('替换时请选择一份文件')
  busy.value = true
  let last
  try {
    for (const file of files) {
      if (disposed) break
      if (!/\.(pdf|docx|txt|md)$/i.test(file.name) || !file.size || file.size > 5 * 1024 * 1024) {
        ElMessage.warning('文件需为非空的 PDF、DOCX、TXT 或 MD，且不超过 5 MB')
        continue
      }
      try {
        last = await library.upload(file, id)
        filter.value = ''
        await refresh(last.id)
      } catch (error) { notifyConflict(error) }
    }
    if (!last && !disposed) await refresh()
    else {
      await nextTick()
      pane.value?.scrollIntoView({ block: 'start' })
    }
  } finally { busy.value = false }
}
async function retry(doc) {
  busy.value = true
  try { await library.retry(doc.id) } catch (error) { notifyConflict(error) }
  finally { busy.value = false; await refresh(doc.id) }
}
async function remove(doc) {
  try {
    await ElMessageBox.confirm('将同时删除《' + doc.name + '》的原件、片段与关系，删除后无法恢复。', '删除文档',
      { confirmButtonText: '确认删除', cancelButtonText: '取消', type: 'warning' })
  } catch { return }
  busy.value = true
  try { await library.remove(doc.id); clearResult() } catch (error) { notifyConflict(error) }
  finally { busy.value = false; await refresh() }
}
async function download(doc) {
  try {
    const url = URL.createObjectURL(await library.download(doc.id))
    const link = document.createElement('a')
    link.href = url
    link.download = doc.name
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  } catch (error) { notifyConflict(error) }
}

const question = ref('')
const mode = ref('GRAPH_RAG')
const scope = ref('one')
const strategy = ref('HYBRID')
const pane = ref(null)
const overview = ref(null)
const canUseRemote = computed(() => scope.value === 'one' && !!overview.value?.remoteRetrieval?.providerId)
const detail = ref(null)
const passage = computed(() => detail.value?.passage)
const reviewing = ref(false)
const reviewOrdinal = ref(null)
let detailSequence = 0
function toggleReview() {
  if (reviewing.value) return showOverview()
  reviewOrdinal.value = passage.value?.ordinal ?? null
  ++detailSequence
  detail.value = null
  clearResult()
  reviewing.value = true
}
async function reviewChanged(id) {
  if (id !== selected.value) return
  await refresh()
  if (!disposed && id === selected.value) {
    await loadGraph()
    if (selected.value === id && overview.value?.graphPaths.length) mode.value = 'GRAPH_RAG'
  }
}
function showOverview() {
  reviewing.value = false
  ++detailSequence
  detail.value = null
  clearResult()
}
async function selectPassage(item) {
  if (reviewing.value) {
    reviewOrdinal.value = item.ordinal
    return
  }
  const sequence = ++detailSequence
  const { id, version } = current.value
  try {
    const data = await library.graph(id, version, item.ordinal)
    if (disposed || sequence !== detailSequence) return
    clearResult()
    detail.value = data
    await nextTick()
    pane.value?.querySelector('.source-passage')?.scrollIntoView({ block: 'start' })
  } catch (error) {
    if (sequence === detailSequence) { notifyConflict(error); await refresh() }
  }
}
const graphFailed = ref(false)
const result = ref(null)
const asked = ref('')
const focus = ref(null)
const asking = ref(false)
const structure = ref(false)
const outlinePage = ref(0)
const pageCount = computed(() => Math.ceil((overview.value?.contents.length || 0) / 8))
const display = computed(() => {
  if (result.value || detail.value) return result.value || detail.value
  if (!structure.value || !overview.value) return overview.value
  return { structure: true, title: current.value.name, version: current.value.version,
    contents: overview.value.contents.slice(outlinePage.value * 8, (outlinePage.value + 1) * 8) }
})
const graphKey = ref(0)
let querySequence = 0, graphSequence = 0
function clearResult() {
  ++querySequence
  asking.value = false
  focus.value = result.value = null
  graphKey.value++
}
watch([mode, scope, strategy], clearResult)
watch(canUseRemote, available => {
  if (!available && strategy.value === 'REMOTE') strategy.value = 'HYBRID'
})
watch(() => documents.value.map(d => d.id + ':' + d.version).sort().join(','), () => {
  if (scope.value === 'all') clearResult()
})
watch(() => [selected.value, current.value?.version].join(':'), () => {
  showOverview()
  question.value = ''
  scope.value = 'one'
  strategy.value = 'HYBRID'
  mode.value = current.value?.relationCount ? 'GRAPH_RAG' : 'RAG'
  loadGraph()
})
async function loadGraph() {
  const sequence = ++graphSequence
  overview.value = null
  outlinePage.value = 0
  structure.value = false
  graphFailed.value = false
  if (!current.value?.version) return
  try {
    const response = await library.graph(current.value.id, current.value.version)
    if (sequence !== graphSequence) return
    overview.value = response
    structure.value = !response.graphPaths.length && response.contents.length > 1
    if (!response.graphPaths.length && !result.value && !asking.value) mode.value = 'RAG'
  } catch (error) {
    if (sequence !== graphSequence) return
    graphFailed.value = true
    notifyConflict(error)
    if (error.response?.status === 409) await refresh()
  }
}
const examples = computed(() => {
  const paths = overview.value?.graphPaths || []
  if (!paths.length) return []
  const shared = paths.filter(p => p.relation === '要求' && paths.some(b =>
    b.subject !== p.subject && b.object === p.object && b.relation === p.relation))
    .sort((a, b) => a.object.length - b.object.length)[0]
  const suffixes = {
    要求: '有哪些条件', 需要材料: '需要哪些材料', 办理时限: '多久能办完', 办理地点: '在哪里办理',
    办理部门: '由哪个部门办理', 适用对象: '适用对象有哪些', 申请时段: '什么时候申请', 可落入: '可以落在哪里',
  }
  const prompts = []
  if (shared) {
    const pair = new Set(paths.filter(p => p.relation === shared.relation && p.object === shared.object).map(p => p.subject))
    prompts.push('哪些事项要求' + shared.object + '？', [...pair].slice(0, 2).join('和') + '有什么共同条件？')
  } else {
    for (const path of paths) {
      const prompt = path.subject + suffixes[path.relation] + '？'
      if (suffixes[path.relation] && !prompts.includes(prompt)) prompts.push(prompt)
      if (prompts.length === 2) break
    }
  }
  return prompts.filter(p => p.length <= 60)
})
function submitQuestion(event) {
  if (event.isComposing || event.keyCode === 229) return
  event.preventDefault()
  ask(question.value)
}
async function ask(value) {
  const text = value.trim()
  if (!text || asking.value) return
  ++detailSequence
  const sequence = ++querySequence
  question.value = text
  const payload = { question: text, documentId: scope.value === 'one' ? selected.value : null, retrievalMode: mode.value }
  if (strategy.value !== 'HYBRID') payload.strategy = strategy.value
  asking.value = true
  try {
    if (payload.strategy === 'REMOTE') {
      if (!canUseRemote.value) return
      const { version, name, chunkCount } = current.value
      const { host, providerId } = overview.value.remoteRetrieval
      const count = Math.min(chunkCount, 64)
      try {
        await ElMessageBox.confirm(
          '将本次问题和《' + name + '》V' + version + ' 的最多 ' + count + ' 个正文片段发送至 ' + host +
          ' 进行向量检索，其中最多 ' + Math.min(16, count) + ' 个片段用于重排。' +
          (chunkCount <= 64 ? '这些片段可能包含全文。' : '') + '请确认有权发送，且内容不含敏感信息。',
          '允许本次远程检索？', { confirmButtonText: '仅允许本次', cancelButtonText: '取消', autofocus: false })
      } catch { return }
      if (disposed || sequence !== querySequence || question.value.trim() !== text ||
          current.value?.version !== version || overview.value?.remoteRetrieval?.providerId !== providerId) return
      Object.assign(payload, { allowRemote: true, version, providerId })
    }
    const response = await library.query(payload)
    if (sequence !== querySequence) return
    detail.value = focus.value = null
    result.value = response
    asked.value = text
    graphKey.value++
    if (response.agentRun) {
      emit('agent-run', runRecord({
        run: response.agentRun, retrieval: response.retrieval,
        label: payload.retrievalMode === 'GRAPH_RAG' ? '图谱问答' : '原文问答',
      }))
    }
    await nextTick()
    pane.value?.querySelector('.library-answer')?.scrollIntoView({ block: 'nearest' })
  } catch (error) {
    if (sequence === querySequence) {
      clearResult()
      notifyConflict(error)
      await refresh()
      if (payload.strategy === 'REMOTE' && error.response?.status === 409 && !disposed) await loadGraph()
    }
  } finally { if (sequence === querySequence) asking.value = false }
}
async function searchText() {
  mode.value = 'RAG'
  await nextTick()
  ask(asked.value)
}
const answerLines = computed(() => (result.value?.answer || '').split('\n').map(line =>
  line.split(/(\[\d+\])/).map(text => {
    const index = Number(text.match(/^\[(\d+)\]$/)?.[1])
    const ref = result.value.citations.find(item => item.index === index)
    if (!ref) return { text }
    const path = result.value.graphPaths.find(p => p.citationIndex === index && line.includes(p.object))
    return { text, index, title: ref.title + ' · ' + ref.location, target: path?.object }
  })))
async function openSource(part) {
  focus.value = { index: part.index, target: part.target }
  if (!result.value.graphPaths.length) {
    await nextTick()
    const element = document.getElementById('source-' + part.index)
    if (element) { element.open = true; element.scrollIntoView({ block: 'center' }) }
  }
}
</script>

<style scoped src="./privateLibrary.css"></style>
