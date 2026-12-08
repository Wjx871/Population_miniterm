/** @typedef {{FilesetResolver: object, FaceLandmarker: object}} TasksVision */

// Page's CSP events do not cover a separate Worker global. Retain only
// directive and same-/outside-origin classification, never the blocked URL.
self.addEventListener('securitypolicyviolation', (event) => {
  let externalAttempt = false;
  const directive = /^[a-z-]{1,40}$/.test(event.effectiveDirective)
    ? event.effectiveDirective : 'other';
  try {
    const blocked = new URL(event.blockedURI);
    externalAttempt = ['http:', 'https:', 'ws:', 'wss:'].includes(blocked.protocol)
      && blocked.origin !== self.location.origin;
  } catch {
    // Values such as "eval" and "wasm-eval" are not network addresses.
  }
  self.postMessage({ kind: 'policyViolation', directive, externalAttempt });
});

// Shared loader for both worker types. This file deliberately emits only small,
// anonymous observations; frame pixels, landmarks and matrix values stay inside.
/** @param {TasksVision} vision @param {boolean} supportsModule */
export function installGuideWorker(vision, supportsModule) {
  const assetRoot = '/assets/mediapipe';
  let landmarker = null;
  self.onmessage = async ({ data: event }) => {
      const { id, command, payload } = event;
      try {
        if (command === 'init') {
          if (landmarker !== null) throw new Error('ALREADY_INITIALIZED');
          const fileset = await vision.FilesetResolver.forVisionTasks(
            assetRoot + '/wasm',
            supportsModule && !payload.legacyWasmForModule,
          );
          const context = new OffscreenCanvas(640, 480);
          landmarker = await vision.FaceLandmarker.createFromOptions(fileset, {
            baseOptions: {
              modelAssetPath: assetRoot + '/face_landmarker.task',
              delegate: payload.delegate,
            },
            canvas: context,
            numFaces: payload.numFaces,
            // IMAGE keeps independent detections; VIDEO could reuse tracking and
            // would not demonstrate an independent detector/mesh cascade per frame.
            runningMode: 'IMAGE',
            outputFacialTransformationMatrixes: true,
          });
          self.postMessage({ id, value: { initialized: true } });
        } else if (command === 'detect') {
          const { image } = payload;
          try {
            if (landmarker === null) throw new Error('NOT_INITIALIZED');
            const started = performance.now();
            const result = landmarker.detect(image);
            // Omit a result as an error if landmarks are malformed rather than
            // letting a partially returned graph look like a positive observation.
            const pointCounts = result.faceLandmarks.map((points) => {
              if (!points.every((p) => [p.x, p.y, p.z].every(Number.isFinite))) {
                throw new Error('NONFINITE_POINTS');
              }
              return points.length;
            });
            const matrixShapes = result.facialTransformationMatrixes.map((matrix) => ({
              rows: matrix.rows,
              columns: matrix.columns,
              length: matrix.data.length,
              finite: Array.from(matrix.data).every(Number.isFinite),
            }));
            self.postMessage({ id, value: {
              faceCount: pointCounts.length,
              pointCounts,
              matrixShapes,
              detectionMs: performance.now() - started,
            } });
          } finally {
            image.close();
          }
        } else if (command === 'close') {
          landmarker?.close();
          landmarker = null;
          // Give a close-triggered CSP event a turn to reach the page before
          // acknowledging the close; this delay is outside performance timing.
          await new Promise(resolve => setTimeout(resolve, 50));
          self.postMessage({ id, value: { closed: true } });
        } else {
          throw new Error('UNKNOWN_COMMAND');
        }
      } catch {
        const codes = { init: 'WORKER_INIT_FAILED', detect: 'WORKER_DETECT_FAILED', close: 'WORKER_CLOSE_FAILED' };
        if (command === 'init') await new Promise(resolve => setTimeout(resolve, 50));
        self.postMessage({ id, error: codes[command] ?? 'WORKER_PROTOCOL_ERROR' });
      }
  };
}
