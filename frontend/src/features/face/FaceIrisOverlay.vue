<template>
  <Teleport to="body">
    <div
      v-if="irisTransition.active"
      class="face-iris-overlay"
      :class="[
        `is-${irisTransition.theme}`,
        `is-phase-${irisTransition.phase}`,
      ]"
      :style="{
        '--iris-x': irisTransition.originX,
        '--iris-y': irisTransition.originY,
      }"
      aria-hidden="true"
    >
      <div class="face-iris-curtain"></div>
      <!-- Precision SVG optical aperture rings (no clipping, zero warm-orange clash) -->
      <svg class="face-iris-reticle" viewBox="0 0 280 280" fill="none">
        <circle cx="140" cy="140" r="126" class="iris-ring-outer" />
        <circle cx="140" cy="140" r="96" class="iris-ring-inner" />
        <line x1="140" y1="6" x2="140" y2="18" class="iris-tick" />
        <line x1="140" y1="262" x2="140" y2="274" class="iris-tick" />
        <line x1="6" y1="140" x2="18" y2="140" class="iris-tick" />
        <line x1="262" y1="140" x2="274" y2="140" class="iris-tick" />
      </svg>
    </div>
  </Teleport>
</template>

<script setup>
import { irisTransition } from './faceTransition.js'
</script>

<style scoped>
.face-iris-overlay {
  position: fixed;
  inset: 0;
  z-index: 9990;
  pointer-events: none;
  overflow: hidden;
  isolation: isolate;
}

.face-iris-curtain {
  position: absolute;
  inset: 0;
  clip-path: circle(0px at var(--iris-x) var(--iris-y));
  opacity: 1;
  will-change: clip-path, opacity;
  animation: faceIrisExpand 380ms cubic-bezier(0.22, 1, 0.36, 1) forwards;
}

.is-to-studio .face-iris-curtain {
  background:
    radial-gradient(circle at var(--iris-x) var(--iris-y), #ffffff 0%, #f3f7fa 40%, #e7f0f5 100%);
}

.is-to-login .face-iris-curtain {
  background:
    radial-gradient(circle at var(--iris-x) var(--iris-y), #13364d 0%, #0a1e2e 42%, #061019 100%);
}

.face-iris-reticle {
  position: absolute;
  left: var(--iris-x);
  top: var(--iris-y);
  width: 24vmin;
  height: 24vmin;
  transform: translate(-50%, -50%) scale(0.22);
  opacity: 0;
  will-change: transform, opacity;
  animation: faceIrisReticleWave 450ms cubic-bezier(0.16, 1, 0.3, 1) forwards;
}

.iris-ring-outer {
  stroke: rgba(15, 138, 126, 0.52);
  stroke-width: 1.5;
}

.iris-ring-inner {
  stroke: rgba(15, 36, 56, 0.28);
  stroke-width: 1.2;
  stroke-dasharray: 4 7;
}

.iris-tick {
  stroke: rgba(15, 138, 126, 0.65);
  stroke-width: 1.8;
  stroke-linecap: round;
}

.is-to-login .iris-ring-outer,
.is-to-login .iris-tick {
  stroke: rgba(94, 218, 200, 0.55);
}

.is-to-login .iris-ring-inner {
  stroke: rgba(214, 234, 245, 0.32);
}

.is-phase-reveal .face-iris-curtain {
  clip-path: circle(155vmax at var(--iris-x) var(--iris-y));
  animation: none;
  opacity: 0;
  transition: opacity 340ms cubic-bezier(0.22, 1, 0.36, 1);
}

.is-phase-reveal .face-iris-reticle {
  opacity: 0;
  transition: opacity 180ms ease;
}

@keyframes faceIrisExpand {
  0% {
    clip-path: circle(0px at var(--iris-x) var(--iris-y));
  }
  100% {
    clip-path: circle(155vmax at var(--iris-x) var(--iris-y));
  }
}

@keyframes faceIrisReticleWave {
  0% {
    opacity: 0.92;
    transform: translate(-50%, -50%) scale(0.24) rotate(0deg);
  }
  68% {
    opacity: 0.55;
  }
  100% {
    opacity: 0;
    transform: translate(-50%, -50%) scale(3.1) rotate(24deg);
  }
}

@media (prefers-reduced-motion: reduce) {
  .face-iris-overlay {
    display: none;
  }
}
</style>
