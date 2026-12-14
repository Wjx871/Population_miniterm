<template>
  <Teleport to="body" :disabled="!floating">
    <div ref="entry" class="hero-mascot" :class="{ floating, dragging }" :style="positionStyle"
      role="group" tabindex="0" aria-label="助手机器人" aria-description="拖动或按方向键移动，按 Home 键复位"
      @pointerdown="startDrag" @keydown.self="keyMove">
      <div class="figure"><RobotMascot global-tracking /></div>
      <button v-if="floating && !dragging" class="restore" type="button" title="还原机器人位置"
        aria-label="还原机器人位置" @pointerdown.stop @click="reset">
        <el-icon><RefreshLeft /></el-icon>
      </button>
    </div>
  </Teleport>
</template>

<script setup>
import { RefreshLeft } from '@element-plus/icons-vue'
import RobotMascot from './RobotMascot.vue'
import { useMascotDrag } from './useMascotDrag.js'

const { entry, dragging, floating, positionStyle, startDrag, keyMove, reset } = useMascotDrag({ docked: true })
</script>

<style scoped>
.hero-mascot {
  position: absolute;
  top: 0;
  right: 4%;
  width: 88px;
  height: 90px;
  border-radius: 16px;
  touch-action: none;
  user-select: none;
  cursor: grab;
}
.hero-mascot.floating { position: fixed; right: auto; z-index: 1000; }
.hero-mascot.dragging { cursor: grabbing; }
.figure { position: absolute; inset: -5px 0; overflow: hidden; pointer-events: none; }
.figure :deep(.robot-mascot) { transform-origin: top left; transform: scale(.38); }
.restore {
  position: absolute;
  top: 0;
  right: -4px;
  width: 28px;
  height: 28px;
  border-radius: 50%;
  border: 1px solid #d6e1e5;
  background: white;
  color: #16574f;
  font-size: 15px;
  cursor: pointer;
  display: grid;
  place-items: center;
}
.restore:hover { background: #e2f3ef; }
.hero-mascot:focus-visible, .restore:focus-visible { outline: 2px solid #167663; outline-offset: 2px; }
@media (max-width: 640px) { .hero-mascot:not(.floating) { right: 0; } }
</style>
