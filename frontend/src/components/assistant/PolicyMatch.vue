<template>
  <section class="matcher" aria-label="个性化政策匹配">
    <div v-if="!channels.length" class="unavailable" role="alert">当前政策版本无法核对，已暂停匹配。请向拟落户地公安机关确认。</div>
    <div v-else class="worksheet">
      <div ref="form" class="profile">
        <header>
          <h2>青岛落户条件自查</h2>
          <button class="text" :disabled="!answered" @click="reset"><el-icon><RefreshLeft /></el-icon>重新填写</button>
        </header>
        <p class="intro">适用于市外人员迁入青岛城镇。按目前情况选择，未填项保留为待核实。</p>
        <div v-for="group in groups" :key="group.name" class="group">
          <h3>{{ group.name }}</h3>
          <div v-for="item in group.items" :key="item.key" class="field" :class="{ follow: item.parent }" :data-key="item.key">
            <div :id="'match-' + item.key" class="caption">
              {{ item.title }}
              <small v-if="item.hint">{{ item.hint }}</small>
            </div>
            <div class="options" role="radiogroup" :aria-labelledby="'match-' + item.key">
              <label v-for="(value, i) in values" :key="value">
                <input type="radio" :name="item.key" :value="value" :checked="profile[item.key] === value"
                  autocomplete="off" @change="update(item.key, value)" />
                <span>{{ item.labels[i] }}</span>
              </label>
            </div>
          </div>
        </div>
        <div class="form-foot">
          <span><el-icon><Lock /></el-icon>选择仅在当前页面使用，刷新后清空</span>
          <button class="text jump" @click="resultPanel?.scrollIntoView({ block: 'start' })">查看匹配结果<el-icon><Bottom /></el-icon></button>
        </div>
      </div>
      <section class="matches" ref="resultPanel" aria-label="匹配结果">
        <header><h2>匹配结果</h2><span class="live" role="status">{{ summary }}</span></header>
        <div class="results">
          <article v-for="row in channels" :key="row.id" :class="[row.status, { expanded: active === row.id }]">
            <button class="line" :aria-expanded="active === row.id" :aria-controls="'check-' + row.id"
              @click="openId = active === row.id ? '' : row.id">
              <el-icon class="symbol"><component :is="icons[row.id]" /></el-icon>
              <span class="route-name">{{ row.title }}
                <small>{{ progress(row) }}</small>
              </span>
              <span class="status">{{ statuses[row.status] }}</span>
              <el-icon class="arrow"><ArrowDown /></el-icon>
            </button>
            <div v-show="active === row.id" :id="'check-' + row.id" class="checks">
              <button v-for="check in row.checks" :key="check.key" :class="check.state"
                class="check" :title="check.advice" @click="locate(check.key)">
                <el-icon><component :is="stateIcons[check.state]" /></el-icon>
                <span>{{ check.label }}</span>
                <small>{{ states[check.state] }}</small>
              </button>
              <p v-if="row.status === 'matched' && row.destinations.length" class="suggestion">
                可选落户地点包括{{ row.destinations.join('、') }}。
              </p>
              <p v-else-if="row.status === 'matched'" class="suggestion">可进一步核对近亲属产权房的落户手续。</p>
              <p v-else-if="row.status === 'blocked'" class="suggestion caution">{{ blocker(row) }}</p>
              <button class="text more" @click="detail = row">
                <el-icon><Document /></el-icon>查看条款与材料<el-icon><Right /></el-icon>
              </button>
            </div>
          </article>
        </div>
        <p class="intro footnote">
          仅核对以上三种渠道，结果供申请前自查，最终以公安机关审核为准。
          <a :href="graph.sourceUrl" target="_blank" rel="noopener noreferrer">{{ graph.sourceVersion }}<el-icon><TopRight /></el-icon></a>
        </p>
      </section>
    </div>
    <el-dialog v-model="dialog" :title="detail?.title" width="min(560px, 92vw)" align-center append-to-body destroy-on-close>
      <div v-if="detail" class="reference">
        <h3>{{ detail.section.split(' · ')[0] }} · 政策摘要</h3>
        <p>{{ graph.sections.find(s => s.section === detail.section)?.summary }}</p>
        <a :href="graph.sourceUrl" target="_blank" rel="noopener noreferrer">查看官方原文 · {{ graph.sourceVersion }} <el-icon><TopRight /></el-icon></a>
        <template v-if="detail.status !== 'matched'">
          <h3>还需要核对</h3>
          <ul><li v-for="check in detail.checks.filter(c => c.state !== 'yes')" :key="check.key">{{ check.advice }}</li></ul>
        </template>
        <h3>{{ detail.id === 'job' ? '材料咨询' : '材料准备参考' }}</h3>
        <ul><li v-for="item in guides[detail.id].items" :key="item">{{ item }}</li></ul>
        <a v-if="guides[detail.id].url" :href="guides[detail.id].url" target="_blank" rel="noopener noreferrer">青岛公安办理指引 <el-icon><TopRight /></el-icon></a>
        <p class="intro">所需材料随落户地址和家庭情况变化，请向拟落户地派出所确认。</p>
      </div>
    </el-dialog>
  </section>
</template>

<script setup>
import { computed, nextTick, ref } from 'vue'
import { ArrowDown, Bottom, Briefcase, CircleCheckFilled, CircleCloseFilled, Document, House,
  Key, Lock, QuestionFilled, RefreshLeft, Right, TopRight } from '@element-plus/icons-vue'
import { evaluatePolicy } from './policyMatch.js'

const graph = __QINGDAO_MATCH_GRAPH__
const profile = defineModel({ type: Object, required: true })
const openId = ref(null)
const form = ref(null)
const resultPanel = ref(null)
const detail = ref(null)
const dialog = computed({ get: () => !!detail.value, set: v => { if (!v) detail.value = null } })
const values = ['yes', 'no', 'unknown']
const icons = { rent: Key, job: Briefcase, family: House }
const statuses = { matched: '初步匹配', pending: '待核实', blocked: '暂不匹配' }
const states = { yes: '满足', no: '不满足', unknown: '待核实' }
const stateIcons = { yes: CircleCheckFilled, no: CircleCloseFilled, unknown: QuestionFilled }
const fields = [
  { name: '住房与登记', items: [
    { key: 'noHome', title: '本人或配偶在青岛有合法产权房屋吗？', hint: '任一方有房就选“有”，无配偶时只看本人', labels: ['没有', '有', '不确定'] },
    { key: 'registered', title: '是否已在青岛办理居住登记？', labels: ['已办理', '未办理', '不确定'] },
  ] },
  { name: '居住与就业', items: [
    { key: 'renting', title: '目前在青岛城镇租房居住吗？', hint: '申请时仍在租赁期内', labels: ['是', '否', '不确定'] },
    { key: 'filed', parent: 'renting', title: '租赁合同是否已备案？', labels: ['已备案', '未备案', '不确定'] },
    { key: 'employed', title: '目前在青岛城镇稳定就业吗？', labels: ['是', '否', '不确定'] },
    { key: 'relative', title: '有可用于落户的近亲属产权房吗？', hint: '房屋位于青岛城镇，且产权合法', labels: ['有', '没有', '不确定'] },
    { key: 'vacant', parent: 'relative', title: '这套房屋是否已登记户口？', labels: ['未登记', '已登记', '不确定'] },
    { key: 'consent', parent: 'relative', title: '产权人是否已书面同意？', labels: ['已同意', '未同意', '不确定'] },
  ] },
]
const guides = {
  rent: {
    items: ['本人身份证、户口簿，亲属关系证明材料。', '租赁合同备案和居住登记的凭证。',
      '落近亲属家庭户时，另核对该户户口簿、户主身份证、房屋产权证明和签字捺印的同意迁入声明。'],
    url: 'https://www.qingdao.gov.cn/zwgk/xxgk/gaj/xxgkml_551/gzxx/202411/t20241110_8554947.shtml',
  },
  job: { items: ['请先确定拟落户地址，再向窗口核实就业、居住登记以及落户地址分别需要哪些凭证。'] },
  family: {
    items: ['产权人书面申请，身份证、户口簿及亲属关系证明材料。',
      '产权材料可使用不动产权证、已网签备案的房屋转让合同，或购房合同和发票。'],
    url: 'https://www.qingdao.gov.cn/ywdt/zwzl/zxwdpt_00/zxwdpt_06/202311/t20231128_7676245.shtml',
  },
}
const groups = computed(() => fields.map(group => ({
  ...group, items: group.items.filter(f => !f.parent || profile.value[f.parent] === 'yes'),
})))
const channels = computed(() => evaluatePolicy(profile.value, graph))
const active = computed(() => openId.value ?? channels.value[0]?.id)
const answered = computed(() => Object.keys(profile.value).length)
const summary = computed(() => {
  if (!answered.value) return '请先填写个人情况'
  const count = channels.value.filter(r => r.status === 'matched').length
  if (count) return count + ' 个渠道初步匹配'
  return channels.value.some(r => r.status === 'pending') ? '还有条件待核实' : '三个渠道均暂不匹配'
})
function progress(row) {
  const missing = row.checks.filter(c => c.state === 'no')
  if (missing.length) return missing.length + ' 项条件未满足'
  return '已满足 ' + row.checks.filter(c => c.state === 'yes').length + ' / ' + row.checks.length + ' 项'
}
function blocker(row) {
  const item = row.checks.find(c => c.state === 'no')
  const reasons = {
    noHome: '以上三个渠道都要求本人和配偶在青岛无合法产权房屋。可另查本人取得合法产权房屋落户的规定。',
    registered: '此渠道要求办理居住登记。办妥后可重新核对。',
    renting: '租房渠道要求申请时仍在青岛城镇租房居住。',
    filed: '租赁合同尚未备案。完成备案后可重新核对租房渠道。',
    employed: '稳定就业落户需在青岛城镇稳定就业期间提出申请。',
    relative: '此渠道要求近亲属在青岛城镇拥有合法产权房屋。',
    vacant: '这套房屋已有户口登记，暂不符合本条要求。可另查亲属投靠条件。',
    consent: '需先取得产权人的书面同意。',
  }
  return reasons[item.key] || item.advice
}
function update(key, value) {
  const next = { ...profile.value, [key]: value }
  for (const child of fields.flatMap(g => g.items)) {
    if (child.parent === key && value !== 'yes') delete next[child.key]
  }
  profile.value = next
  openId.value = null
}
function reset() {
  profile.value = {}
  openId.value = null
}
async function locate(key) {
  const item = fields.flatMap(g => g.items).find(f => f.key === key)
  const target = item.parent && profile.value[item.parent] !== 'yes' ? item.parent : key
  await nextTick()
  const field = form.value.querySelector('[data-key="' + target + '"]')
  field.scrollIntoView({ block: 'nearest' })
  const input = field.querySelector('input:checked') || field.querySelector('input')
  input.focus({ preventScroll: true })
}
</script>

<style scoped src="./policyMatch.css"></style>
