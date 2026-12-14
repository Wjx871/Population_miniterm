<template>
  <section class="extraction" aria-label="实体与关系核对">
    <p v-if="!data && loading" role="status">正在本地提取实体和关系…</p>
    <div v-else-if="!data" class="message" role="alert">
      读取失败，请检查文档状态。<button @click="scan">重新读取</button>
    </div>
    <p v-else-if="!segment" class="message">没有可供核对的片段。含敏感信息的内容已跳过。</p>
    <template v-else>
      <header class="tabs">
        <button :aria-pressed="!indexOpen" @click="indexOpen = false; entity = null">关系核对 <b>{{ data.relations.length }}</b></button>
        <button :aria-pressed="indexOpen" @click="indexOpen = true">实体索引 <b>{{ data.entities.length }}</b></button>
        <span v-if="pending.length">{{ pending.length }} 条待核对</span>
        <span v-else>{{ activeCount }} 条已入图</span>
      </header>
      <div class="split">
        <section class="proof" aria-label="原文核对">
          <header class="row">
            <span>原文 · {{ segment.location }}</span>
            <div class="pager">
              <button aria-label="上一片段" :disabled="!position || loading" @click="step(-1)"><el-icon><ArrowLeft /></el-icon></button>
              <span>{{ position + 1 }} / {{ data.segments.length }}</span>
              <button aria-label="下一片段" :disabled="position + 1 >= data.segments.length || loading" @click="step(1)"><el-icon><ArrowRight /></el-icon></button>
            </div>
          </header>
          <h3>{{ segment.section }}</h3>
          <p class="source-text"><template v-for="(part, i) in evidence" :key="i"><mark v-if="part.mark">{{ part.text }}</mark><span v-else>{{ part.text }}</span></template></p>
          <div v-if="entitiesHere.length" class="entity-list">
            <button v-for="item in entitiesHere.slice(0, 12)" :key="item.type + item.label" :aria-pressed="item === entity" @click="showEntity(item)">
              <small>{{ item.type }}</small>{{ item.label }}
            </button>
            <button v-if="entitiesHere.length > 12" @click="indexOpen = true; filter = ''">更多实体</button>
          </div>
          <div class="extra">
            <template v-if="data.provider && segment.complete">
              <button v-if="data.collaboration" class="primary" :disabled="!!loading" @click="analyze(true)">
                <el-icon><Connection /></el-icon>{{ loading === 'pair' ? '核验中…' : '双智能体核验' }}
              </button>
              <button class="outline" :disabled="!!loading" @click="analyze(false)">
                <el-icon><DocumentAdd /></el-icon>{{ loading === 'model' ? '抽取中…' : '模型补充抽取' }}
              </button>
              <small v-if="!audit && !loading">仅处理本段，发送前需确认。双智能体会分别读取原文。</small>
            </template>
            <small v-else>{{ segment.complete ? '已完成本地分析，远程模型未启用。' : '长句被分段，已跳过智能抽取。' }}</small>
          </div>
          <p v-if="report" class="message" role="status">
            模型提出 {{ report.proposed }} 条，<template v-if="report.expanded">拆分并列材料后共 {{ report.proposed + report.expanded }} 条，</template>新增 {{ report.added }} 条待核对。<template v-if="report.invalid">{{ report.invalid }} 条未通过原文校验。</template><template v-if="report.duplicate">{{ report.duplicate }} 条重复。</template>
          </p>
          <p v-if="loading === 'pair' && running === segment.ordinal" class="message" role="status">
            抽取方和核验方正在分别读取这段原文…
          </p>
          <PrivateAudit v-else-if="audit" :key="audit.checkedAt" :audit="audit" />
        </section>
        <section v-if="indexOpen" class="index" aria-label="实体索引">
          <div class="row">
            <input v-model.trim="filter" aria-label="查找实体" type="search" placeholder="查找实体或类型">
          </div>
          <div class="scroll">
            <button v-for="item in matches" :key="item.type + item.label" class="entry" :aria-current="item === entity"
              @click="showEntity(item)"><small>{{ item.type }}</small><b>{{ item.label }}</b><span>{{ item.ordinals.length }} 段</span></button>
            <p v-if="!matches.length" class="message">{{ filter ? '没有找到匹配的实体。' : '尚未提取到实体。' }}</p>
          </div>
          <div v-if="entity" class="locations">
            <b>{{ entity.label }}</b>
            <button v-for="n in entity.ordinals" :key="n" :aria-current="n === segment.ordinal"
              @click="ordinal = n">{{ locations[n] }}</button>
            <button v-if="entity.linked" class="link" @click="focusEntity">查看关联关系</button>
            <small v-else>仅在原文中提及，暂无关联关系。</small>
          </div>
        </section>
        <section v-else class="relations" aria-label="关系列表">
          <header class="row">
            <select v-model="status" aria-label="关系状态" @change="resetFilter">
              <option value="ALL">全部关系</option>
              <option value="PENDING">待核对</option>
              <option value="ACTIVE">已入图</option>
              <option value="REJECTED">已忽略</option>
              <option value="DIFFERENT">存在差异</option>
            </select>
            <button v-if="entity" class="link" @click="entity = null">清除实体筛选</button>
            <span v-else>{{ rows.length }} 条</span>
          </header>
          <div ref="list" class="scroll">
            <article v-for="r in rows" :key="r.id" :class="{ selected: chosen?.id === r.id }">
              <button class="relation" :aria-current="chosen?.id === r.id" @click="choose(r)">
                <span class="row info"><span>{{ origins[r.origin] }} · {{ locations[r.ordinal] }}<template v-if="agrees(r)"> · 双方一致</template></span>
                  <span :class="{ pending: r.status === 'PENDING' }">{{ states[r.status] }}</span></span>
                <span class="triple"><b>{{ r.subject }}</b><span>{{ r.relation }}</span><b>{{ r.object }}</b></span>
              </button>
              <p v-if="r.different" class="warning">同一事项有不同的{{ r.relation }}，请核对适用范围。</p>
              <p v-if="r.status === 'PENDING' && unconfirmed(r)" class="warning">这条已有提议未获双方共同确认，请复查原句。</p>
              <div v-if="chosen?.id === r.id && r.origin !== 'RULE'" class="actions">
                <template v-if="r.status === 'PENDING'">
                  <button :disabled="!!loading" @click="decide(r, 'REJECT')">忽略</button>
                  <button class="primary" :disabled="!!loading" @click="decide(r, 'ACCEPT')"><el-icon><Check /></el-icon>采纳入图</button>
                </template>
                <button v-else class="link" :disabled="!!loading" @click="decide(r, 'RESET')">
                  {{ r.status === 'ACCEPTED' ? '撤回采纳' : '恢复待核对' }}
                </button>
              </div>
            </article>
            <p v-if="!rows.length" class="message">{{ data.relations.length ? '当前筛选下没有关系。' : '暂未找到明确关系。可选择原文片段，让模型补充抽取。' }}</p>
          </div>
        </section>
      </div>
    </template>
  </section>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ArrowLeft, ArrowRight, Check, Connection, DocumentAdd } from '@element-plus/icons-vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { library } from '../../api/privateLibrary.js'
import PrivateAudit from './PrivateAudit.vue'
import { runRecord } from './agentRunGraph.js'

const props = defineProps({ doc: { type: Object, required: true } })
const emit = defineEmits(['changed', 'stale', 'agent-run'])
const ordinal = defineModel('ordinal', { type: Number, default: null })
const { id, version } = props.doc
const origins = { RULE: '入库提取', MODEL: '模型提议', LOCAL: '本地提议' }
const states = { ACTIVE: '已入图', ACCEPTED: '已采纳', REJECTED: '已忽略', PENDING: '待核对' }
const data = ref(null)
const loading = ref('scan')
const running = ref(null)
const indexOpen = ref(false)
const choice = ref('')
const status = ref('ALL')
const list = ref(null)
const filter = ref('')
const entity = ref(null)
let disposed = false
const pending = computed(() => data.value.relations.filter(r => r.status === 'PENDING'))
const activeCount = computed(() => data.value.relations.filter(r => ['ACTIVE', 'ACCEPTED'].includes(r.status)).length)
const locations = computed(() => Object.fromEntries(data.value.segments.map(s => [s.ordinal, s.location])))
const position = computed(() => Math.max(0, data.value.segments.findIndex(s => s.ordinal === ordinal.value)))
const segment = computed(() => data.value.segments[position.value])
const report = computed(() => data.value.report?.ordinal === segment.value.ordinal ? data.value.report : null)
const audits = computed(() => new Map((data.value?.audits || []).map(a => [a.ordinal, a])))
const audit = computed(() => audits.value.get(segment.value.ordinal))
const entitiesHere = computed(() => data.value.entities.filter(e => e.ordinals.includes(segment.value.ordinal)))
const matches = computed(() => data.value.entities.filter(e => (e.label + e.type).includes(filter.value)))
const rows = computed(() => data.value.relations.filter(r => {
  if (entity.value && !linked(r, entity.value)) return false
  if (status.value === 'ACTIVE') return ['ACTIVE', 'ACCEPTED'].includes(r.status)
  if (status.value === 'DIFFERENT') return r.different
  return status.value === 'ALL' || r.status === status.value
}).sort((a, b) => Number(b.status === 'PENDING') - Number(a.status === 'PENDING')))
const chosen = computed(() => {
  if (!data.value?.segments.length) return null
  const here = rows.value.filter(r => r.ordinal === segment.value.ordinal)
  return here.find(r => r.id === choice.value) || here[0]
})
const evidence = computed(() => {
  const text = segment.value.text
  const target = indexOpen.value ? entity.value?.label : chosen.value?.object
  const quote = chosen.value?.quote
  const start = !indexOpen.value && quote ? text.indexOf(quote) : 0
  const i = target ? text.indexOf(target, Math.max(0, start)) : -1
  if (i < 0) return [{ text }]
  return [{ text: text.slice(0, i) }, { text: target, mark: true }, { text: text.slice(i + target.length) }]
})

function agrees(row) {
  return audits.value.get(row.ordinal)?.outcomes.some(item => item.verdict === 'AGREED' &&
    ['subject', 'relation', 'object', 'quote'].every(k => item[k] === row[k]))
}
function unconfirmed(row) {
  return audits.value.has(row.ordinal) && !agrees(row)
}
function linked(row, item) {
  return item.type === '事项' ? row.subject === item.label : row.objectType === item.type && row.object === item.label
}
function showEntity(item) {
  indexOpen.value = true
  filter.value = ''
  entity.value = item
  if (!item.ordinals.includes(ordinal.value)) ordinal.value = item.ordinals[0]
}
function focusEntity() {
  indexOpen.value = false
  status.value = 'ALL'
  choose(rows.value.find(r => r.ordinal === ordinal.value) || rows.value[0])
}
function choose(row) {
  if (!row) return
  choice.value = row.id
  ordinal.value = row.ordinal
}
function step(delta) {
  const target = data.value.segments[position.value + delta]
  if (target) ordinal.value = target.ordinal
}
function resetFilter() {
  entity.value = null
  choose(rows.value[0])
}
watch(ordinal, n => {
  if (!entity.value?.ordinals.includes(n)) entity.value = null
})
watch(chosen, async () => {
  await nextTick()
  const selected = list.value?.querySelector('.selected')
  if (!selected) return
  const rect = selected.getBoundingClientRect(), viewport = list.value.getBoundingClientRect()
  if (rect.top < viewport.top || rect.bottom > viewport.bottom) list.value.scrollTop += rect.top - viewport.top
})
function failed(error) {
  if (disposed) return
  if (error.response?.status === 409) {
    ElMessage.warning(error.response.data.message || '文档状态已变更，请重新核对')
    emit('stale')
  }
}
async function scan() {
  loading.value = 'scan'
  try {
    data.value = await library.scan(id, version)
    if (disposed) return
    if (!ordinal.value) ordinal.value = pending.value[0]?.ordinal || data.value.segments[0]?.ordinal
  } catch (error) { failed(error) }
  finally { loading.value = '' }
}
async function analyze(pair) {
  if (loading.value) return
  const part = segment.value
  const { host, model, providerId } = pair ? data.value.collaboration : data.value.provider
  loading.value = 'confirm'
  try {
    const scope = '当前片段（' + part.location + '，V' + version + '）的正文' +
      (part.title ? '和标题「' + part.title + '」' : '')
    const action = pair ? '将分两次发送到 ' + host + '。抽取方和核验方分别使用 ' + model +
      '，互不读取对方的结果。仅双方一致的新关系进入待核对列表。' :
      '将发送到 ' + host + '，由 ' + model + ' 提取关系。'
    await ElMessageBox.confirm(scope + action + '请确认有权发送且不含敏感资料。新增关系需人工采纳才会入图。',
      pair ? '允许本次双智能体核验？' : '允许本次模型抽取？',
      { confirmButtonText: pair ? '发送此片段两次' : '仅发送此片段', cancelButtonText: '取消', autofocus: false })
    if (disposed || segment.value !== part) return
    running.value = part.ordinal
    loading.value = pair ? 'pair' : 'model'
    const submit = pair ? library.collaborate : library.analyze
    const result = await submit(id, { version, ordinal: part.ordinal, providerId, allowRemote: true })
    if (disposed) return
    data.value = result
    if (pair) {
      // 仅记录这次完成的双读。扫描文档和重开已有核验明细不会产生新运行。
      const completed = audits.value.get(part.ordinal)
      if (completed?.agentRun) emit('agent-run', runRecord({
        run: completed.agentRun, audit: completed, label: '双智能体核验',
      }))
    }
    if (ordinal.value !== part.ordinal) return
    entity.value = null
    status.value = 'ALL'
    indexOpen.value = false
    choose(pending.value.find(r => r.ordinal === part.ordinal && (pair ? agrees(r) : r.origin === 'MODEL')))
  } catch (error) { failed(error) }
  finally { loading.value = ''; running.value = null }
}
async function decide(row, decision) {
  if (loading.value) return
  loading.value = 'review'
  try {
    if (decision === 'ACCEPT' && (row.different || unconfirmed(row))) {
      const warning = (unconfirmed(row) ? '最近一次双智能体核验未共同确认这条提议。' : '') +
        (row.different ? '同一事项有多个不同的' + row.relation + '。采纳后会同时保留各条原文及出处。' : '')
      await ElMessageBox.confirm(warning, '已核对原句和适用范围？',
        { confirmButtonText: '保留并采纳', cancelButtonText: '再核对' })
    }
    if (disposed) return
    const result = await library.review(id, { version, ids: [row.id], decision })
    if (disposed) return
    data.value = result
    entity.value = null
    choice.value = row.id
    if (!rows.value.some(r => r.id === row.id)) choose(rows.value[0])
    emit('changed', id)
    ElMessage.success(decision === 'ACCEPT' ? '已写入知识图谱' : decision === 'REJECT' ? '已忽略' : '已恢复为待核对')
  } catch (error) { failed(error) }
  finally { loading.value = '' }
}
onMounted(scan)
onBeforeUnmount(() => { disposed = true })
</script>

<style scoped src="./privateExtraction.css"></style>
