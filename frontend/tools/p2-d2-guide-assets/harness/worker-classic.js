// Use the same pinned ESM bundle in both workers. Its classic WASM glue
// calls importScripts at runtime, so this file is loaded as a classic worker.
const earlyCommands = [];
self.onmessage = event => earlyCommands.push(event);
import('/harness/worker-core.js')
  .then(async ({ installGuideWorker }) => {
    const vision = await import('/assets/mediapipe/vision_bundle.mjs');
    installGuideWorker(vision, false);
    for (const event of earlyCommands.splice(0)) void self.onmessage(event);
  })
  .catch(() => {
    self.onmessage = ({ data }) => self.postMessage({ id: data.id, error: 'WORKER_LOAD_FAILED' });
    for (const event of earlyCommands.splice(0)) self.onmessage(event);
  });
