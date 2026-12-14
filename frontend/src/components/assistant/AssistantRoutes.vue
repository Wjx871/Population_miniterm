<template>
  <div class="assistant-hub">
    <header class="assistant-hero">
      <div>
        <RouterLink :to="{ name: 'Dashboard' }" class="assistant-return"><el-icon><Back /></el-icon>返回工作台</RouterLink>
        <h1>邑循办理助手</h1>
      </div>
      <AssistantMascot />
    </header>
    <nav class="assistant-tabs" aria-label="助手功能" @keydown="move">
      <svg class="branch" viewBox="0 0 56 84" fill="none" preserveAspectRatio="none" aria-hidden="true">
        <path d="M5 42 C30 42 21 19 45 19 H56" :class="{ active: !knowledge }" />
        <path d="M5 42 C30 42 21 65 45 65 H56" :class="{ active: knowledge }" />
        <circle cx="6" cy="42" r="4.5" fill="#fff" />
      </svg>
      <div v-for="line in lines" :key="line.title" class="line" role="group" :aria-label="line.title">
        <span class="track-label">{{ line.title }}</span>
        <template v-for="item in line.stops" :key="item.id">
          <span class="link" aria-hidden="true"></span>
          <button :aria-label="item.label" :aria-pressed="active === item.id" type="button" @click="$emit('switch', item.id)">
            <el-icon><component :is="item.icon" /></el-icon>
            <span class="full">{{ item.label }}</span>
            <span class="short">{{ item.short }}</span>
            <small v-if="item.id === 'agents' && count" title="本页运行次数">{{ count }}</small>
          </button>
        </template>
      </div>
    </nav>
  </div>
</template>

<script setup>
import { computed } from 'vue'
import { Back, ChatLineRound, Aim, List, Collection, Connection } from '@element-plus/icons-vue'
import AssistantMascot from './AssistantMascot.vue'

const props = defineProps({ active: String, count: Number })
defineEmits(['switch'])
const lines = [
  { title: '办事', stops: [
    { id: 'policy', icon: ChatLineRound, label: '政策问答', short: '问政策' },
    { id: 'match', icon: Aim, label: '政策匹配', short: '查条件' },
    { id: 'tasks', icon: List, label: '办理任务核验台', short: '任务核验' },
  ] },
  { title: '知识', stops: [
    { id: 'library', icon: Collection, label: '私有知识库', short: '私有知识库' },
    { id: 'agents', icon: Connection, label: '智能体协作', short: '智能体协作' },
  ] },
]
const knowledge = computed(() => lines[1].stops.some(s => s.id === props.active))

function move(event) {
  if (!['ArrowRight','ArrowLeft','ArrowDown','ArrowUp'].includes(event.key) || event.altKey || event.metaKey) return
  const row = event.target.closest('.line')
  if (!row) return
  const stops = [...row.querySelectorAll('button')]
  const i = stops.indexOf(event.target)
  if (i === -1) return
  event.preventDefault()
  if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
    stops[(i + (event.key === 'ArrowRight' ? 1 : -1) + stops.length) % stops.length].focus()
  } else {
    const next = event.currentTarget.querySelectorAll('.line')
    const other = next[row === next[0] ? 1 : 0].querySelectorAll('button')
    other[Math.min(i, other.length - 1)].focus()
  }
}
</script>

<style scoped>
.assistant-hub {
  display: grid;
  grid-template-columns: auto 1fr;
  align-items: center;
  column-gap: clamp(24px,4cqi,56px);
  position: relative;
  padding: 10px max(122px,14%) 18px 0;
}
.assistant-hero { display: flex; align-items: center; height: 90px; }
.assistant-return { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; text-decoration: none; color: #385869; }
.assistant-return:hover { text-decoration: underline; }
h1 { margin: 6px 0 0; font-size: clamp(22px,2.4cqi,28px); line-height: 1.3; color: #102538; }
.assistant-tabs { display: grid; width: fit-content; position: relative; grid-template-rows: repeat(2,38px); row-gap: 8px; padding-left: 56px; }
.branch { position: absolute; top: 0; left: 0; width: 56px; height: 84px; stroke: #b6cbd1; stroke-width: 1.6; }
.branch circle { stroke: #2f6f70; stroke-width: 2.5; }
.branch .active { stroke: #147366; }
.branch path:nth-child(2).active { stroke: #3b6094; }
.line { display: flex; align-items: center; --accent: #106459; --hover: #e2f1ed; }
.line:last-child { --accent: #294f80; --hover: #e2ebf7; }
.track-label { font-size: 12px; letter-spacing: .08em; font-weight: 600; color: var(--accent); margin-left: 8px; }
.link { width: clamp(12px,2cqi,30px); height: 1px; margin: 0 6px; background: #b7cacf; }
button {
  display: inline-flex; position: relative; align-items: center; gap: 7px; height: 36px;
  padding: 0 12px; font: inherit; font-size: 14px; font-weight: 550; white-space: nowrap;
  background: transparent; color: #334f60; border-radius: 9px; border: 0; cursor: pointer;
}
button:hover { background: var(--hover); color: var(--accent); }
button[aria-pressed=true] { color: white; background: var(--accent); }
button .el-icon { font-size: 17px; }
button small { font-size: 11px; color: inherit; font-variant-numeric: tabular-nums; }
button:focus-visible, a:focus-visible { outline: 2px solid #178575; outline-offset: 2px; }
.short { display: none; }
@media (prefers-reduced-motion:no-preference) {
  button { transition: background .2s, color .2s; }
  .active { animation: travel .38s ease-out; }
  @keyframes travel { from { stroke-dasharray: 64; stroke-dashoffset: 64; } to { stroke-dasharray: 64; stroke-dashoffset: 0; } }
}
@container assistant (max-width: 904px) {
  .assistant-hub { column-gap: 16px; padding-right: 117px; }
  .assistant-tabs { padding-left: 48px; }
  .branch { width: 48px; }
  .track-label { margin-left: 4px; }
  .link { margin-inline: 3px; width: 10px; }
  button { padding: 0 8px; font-size: 13px; gap: 5px; }
}
@container assistant (max-width: 752px) {
  .assistant-hub { grid-template-columns: 100%; padding: 0 0 14px; }
  .assistant-hero { position: relative; }
  .branch { display: none; }
  .assistant-tabs { padding-left: 0; width: 100%; row-gap: 3px; }
  .track-label { margin-left: 0; }
  .link { margin-inline: 5px; width: 14px; }
  button { height: 36px; }
}
@container assistant (max-width: 454px) {
  .link { margin-inline: 4px; width: 10px; }
  button { padding-inline: 7px; gap: 4px; }
  button .el-icon { font-size: 14px; }
  .full { display: none; }
  .short { display: inline; }
}
@container assistant (max-width: 323px) {
  .link { margin-inline: 3px; width: 7px; }
  button { padding-inline: 5px; }
  button .el-icon { display: none; }
}
</style>
