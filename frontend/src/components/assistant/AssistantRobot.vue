<template>
  <div ref="entry" class="assistant-entry" :class="{ dragging, 'label-above': labelAbove }" :style="positionStyle"
    @pointerdown="startDrag" @keydown="keyMove" @click.capture="guardDragClick">
    <RouterLink :to="{ name: 'PolicyAssistant' }" class="entry-button" aria-label="打开政务智能办理助手"
      aria-description="拖动或按方向键移动，按 Home 键复位" draggable="false" @dragstart.prevent>
      <RobotMascot compact />
    </RouterLink>
    <span class="entry-label" aria-hidden="true">政务智能助手</span>
  </div>
</template>

<script setup>
import RobotMascot from './RobotMascot.vue'
import { useMascotDrag } from './useMascotDrag.js'

const { entry, dragging, positionStyle, labelAbove, startDrag, guardDragClick, keyMove } =
  useMascotDrag({ storageKey: 'yixun.assistant.position' })
</script>

<style scoped>
.assistant-entry {
  position: fixed;
  z-index: 1000;
  touch-action: none;
  user-select: none;
  -webkit-touch-callout: none;
}
.entry-button { display: block; border-radius: 10px; cursor: pointer; }
.entry-button:focus-visible { outline: 2px solid #167663; outline-offset: 3px; }
.dragging .entry-button, .dragging :deep(.robot-mascot) { cursor: grabbing; }
.entry-label {
  position: absolute;
  left: 50%;
  top: calc(100% + 3px);
  translate: -50%;
  white-space: nowrap;
  border-radius: 12px;
  background: #112b40;
  color: #effffc;
  padding: 4px 8px;
  font-size: 11px;
  opacity: 0;
  pointer-events: none;
  box-shadow: 0 5px 14px rgb(7 29 47 / 20%);
  transition: opacity .2s;
}
.label-above .entry-label { top: auto; bottom: calc(100% + 3px); }
.entry-button:focus-visible + .entry-label { opacity: 1; }
@media (hover: hover) {
  .assistant-entry:not(.dragging):hover .entry-label { opacity: 1; }
}
</style>
