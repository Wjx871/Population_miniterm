<template>
  <el-dialog v-model="open" title="官方文件目录" class="official-catalog"
    width="min(1010px, 96vw)" align-center append-to-body destroy-on-close :show-close="false">
    <template #header>
      <header class="catalog-head">
        <el-icon><Reading /></el-icon>
        <h2>官方文件目录</h2>
        <span>青岛 · {{ catalog.length }} 份</span>
        <button aria-label="关闭目录" @click="open = false"><el-icon><Close /></el-icon></button>
      </header>
    </template>
    <div class="catalog" :class="{ reading: reading && current }">
      <div class="panes">
        <section class="index" aria-label="文件列表">
          <label class="search">
            <el-icon><Search /></el-icon>
            <input v-model.trim="keyword" type="search" aria-label="查找官方文件" placeholder="搜索事项、文件或关键词">
          </label>
          <div class="entries">
            <div v-for="entry in visible" :key="entry.id" class="entry" :class="{ active: entry.id === current?.id }">
              <label v-if="submit" class="select">
                <input type="checkbox" :aria-label="'选择' + entry.label" :checked="picked.has(entry.id)"
                  :disabled="blocked(entry) || (!picked.has(entry.id) && !roomFor(entry))"
                  @change="toggle(entry)">
              </label>
              <button :aria-pressed="entry.id === current?.id" @click="preview(entry, $event)">
                <b>{{ entry.label }}</b>
                <small>
                  {{ entry.category }} · {{ entry.publishedDate }}
                  <span v-if="entry.labelState" :class="{ warning: entry.problem }">{{ entry.labelState }}</span>
                </small>
              </button>
              <el-icon v-if="entry.id === current?.id"><Right /></el-icon>
            </div>
            <div v-if="!visible.length" class="empty">
              <p>没有找到相关文件</p>
              <button class="action" @click="keyword = ''">清空搜索</button>
            </div>
          </div>
        </section>
        <article v-if="current" :key="current.id" class="preview" aria-label="文件摘编">
          <div class="tools">
            <button ref="back" class="back" @click="returnToList"><el-icon><Back /></el-icon>目录</button>
            <span class="version">{{ current.version }}</span>
            <a :href="current.sourceUrl" target="_blank" rel="noopener noreferrer">查看官方原文 <el-icon><TopRight /></el-icon></a>
          </div>
          <div class="paper" tabindex="0">
            <h3>{{ current.title }}</h3>
            <p class="byline">{{ current.authority }}　{{ current.publishedDate }} 发布</p>
            <p v-if="current.expiresOn" class="byline">有效期至 {{ current.expiresOn }}</p>
            <div class="rule">内容摘编</div>
            <section v-for="part in sections" :key="part.title">
              <h4>{{ part.title }}</h4>
              <p>{{ part.text }}</p>
            </section>
          </div>
          <div v-if="submit" class="single">
            <span :class="{ warning: current.problem }">
              {{ current.problem || current.labelState || '导入后可在私库中检索、构建关系图' }}
            </span>
            <button v-if="current.doc && !current.retry" class="action" :disabled="busy || disconnected"
              @click="emit('locate', current.doc.id)">在私库查看 <el-icon><Right /></el-icon></button>
            <button v-else-if="current.selectable" class="action" :disabled="blocked(current) || (!current.retry && !space)"
              @click="add([current])"><el-icon><Plus /></el-icon>{{ current.problem || current.retry ? '重试导入' : '导入这一份' }}</button>
          </div>
        </article>
        <p v-else class="blank">可按办理事项查找，例如“租房”或“身份证”。</p>
      </div>
      <footer v-if="submit">
        <template v-if="disconnected">
          <span role="alert">暂时无法同步私库，请检查连接。</span>
          <button class="primary" @click="emit('reconnect')">重新连接</button>
        </template>
        <template v-else>
          <label class="bulk"><input type="checkbox" :checked="all" :indeterminate="partial"
            :disabled="busy || !any && !eligible.some(roomFor)" @change="toggleAll">{{ keyword ? '全选结果' : '全选可导入' }}</label>
          <span role="status" class="summary">{{ summary }}</span>
          <button class="primary" :disabled="busy || !selection.length" @click="add(selection)">
            <template v-if="busy">正在提交…</template>
            <template v-else>导入所选（{{ selection.length }}）</template>
          </button>
        </template>
      </footer>
    </div>
  </el-dialog>
</template>

<script setup>
import { computed, nextTick, ref, watch } from 'vue'
import { Back, Close, Plus, Reading, Right, Search, TopRight } from '@element-plus/icons-vue'
import { entryState, sectionsOf } from './officialCatalog.js'

// 公共问答仅浏览，无私库请求。只有私库页面传入 submit 后才提供导入操作。
const open = defineModel({ type: Boolean, required: true })
const props = defineProps({ documents: { type: Array, default: () => [] }, submit: Function, busy: Boolean, disconnected: Boolean })
const emit = defineEmits(['locate', 'reconnect'])
const catalog = __QINGDAO_CATALOG__.map(entry => ({ ...entry, sections: sectionsOf(entry.raw) }))
const keyword = ref('')
const active = ref(catalog[0].id)
const picked = ref(new Set())
const failures = ref({})
const reading = ref(false)
const back = ref(null)
const rows = computed(() => catalog.map(entry => {
  const state = entryState(entry, props.documents)
  const failure = failures.value[entry.id]
  const problem = state.retry ? state.doc.error || '入库失败' : !state.doc && failure?.message
  const labelState = state.label || (failure ? failure.duplicate ? '内容已存在' : '提交失败' : '')
  return { ...entry, doc: state.doc, retry: state.retry, problem, labelState,
    selectable: state.selectable && !failure?.duplicate }
}))
// 文名命中优先，再查章节、文号、机关和正文。相同优先级保持目录顺序。
const visible = computed(() => {
  const term = keyword.value
  if (!term) return rows.value
  const titles = [], headings = [], bodies = []
  for (const entry of rows.value) {
    if (entry.label.includes(term) || entry.title.includes(term)) titles.push(entry)
    else if ([entry.authority, entry.version, entry.category].some(text => text.includes(term))
      || entry.sections.some(part => part.title.includes(term))) headings.push(entry)
    else if (entry.sections.some(part => part.text.includes(term))) bodies.push(entry)
  }
  return [...titles, ...headings, ...bodies]
})
watch(keyword, () => { active.value = null; reading.value = false })
const current = computed(() => visible.value.find(entry => entry.id === active.value) || visible.value[0])
const sections = computed(() => current.value?.sections || [])
const space = computed(() => Math.max(0, 100 - props.documents.length))
const eligible = computed(() => visible.value.filter(row => row.selectable && (row.retry || space.value)))
const selection = computed(() => rows.value.filter(row => row.selectable && picked.value.has(row.id)))
const selectedNew = computed(() => selection.value.filter(row => !row.retry).length)
const roomFor = entry => entry.retry || selectedNew.value < space.value
const blocked = entry => props.busy || props.disconnected || !entry.selectable
const any = computed(() => eligible.value.some(row => picked.value.has(row.id)))
const all = computed(() => any.value && eligible.value.every(row => picked.value.has(row.id) || !roomFor(row)))
const partial = computed(() => !all.value && any.value)
const summary = computed(() => {
  const failed = rows.value.filter(row => row.problem && row.selectable).length
  if (failed) return failed + ' 份失败，可重试'
  if (space.value < rows.value.filter(row => row.selectable && !row.retry).length) return '还可新增 ' + space.value + ' 份'
  const pending = rows.value.filter(row => ['PARSING', 'QUEUED', 'INDEXING'].includes(row.doc?.status)).length
  const ready = rows.value.filter(row => row.doc?.status === 'READY' && row.labelState === '已入库').length
  if (pending) return pending + ' 份处理中'
  return ready ? ready + ' 份已入库' : '仅添加所选摘编，不会替换已有文档'
})
let sourceButton
async function preview(entry, event) {
  sourceButton = event.currentTarget
  active.value = entry.id
  reading.value = true
  await nextTick()
  back.value?.focus()
}
async function returnToList() {
  reading.value = false
  await nextTick()
  sourceButton?.focus()
}
function toggle(entry) {
  if (!picked.value.delete(entry.id) && roomFor(entry)) picked.value.add(entry.id)
}
function toggleAll() {
  const clear = all.value
  for (const row of eligible.value) {
    if (clear) picked.value.delete(row.id)
    else if (roomFor(row)) picked.value.add(row.id)
  }
}
async function add(entries) {
  if (!props.submit || props.busy || props.disconnected || !entries.length) return
  const errors = await props.submit(entries)
  if (!errors) return
  for (const entry of entries) {
    if (errors[entry.id]) failures.value[entry.id] = errors[entry.id]
    else delete failures.value[entry.id]
    if (!errors[entry.id] || errors[entry.id].duplicate) picked.value.delete(entry.id)
  }
}
</script>

<style scoped src="./officialCatalog.css"></style>
