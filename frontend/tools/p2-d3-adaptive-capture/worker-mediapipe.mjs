// Served as a classic Worker: the pinned D.2 SIMD/scalar WASM glue calls importScripts.
// Only the local guide receives derived observations; no screenshots, landmarks,
// facial matrices or bytes leave this worker on its reply channel.
const implementation = Promise.all([
  import('/assets/mediapipe/vision_bundle.mjs'),
  import('/core/pose-adapter.js'),
]);
// Convert an eager import rejection to a tagged result so a failed asset cannot
// produce an unhandled rejection before the first init message.
const modules = implementation.then(value => ({ value }), () => ({ failed: true }));

/** @param {object} limits */
function validateQualityLimits(limits) {
  const { minFaceWidthRatio: min, maxFaceWidthRatio: max, edgeMarginRatio: margin,
    maxCenterOffsetRatio: center, minBrightness: dark, maxBrightness: bright, minBlurVar: blur } = limits ?? {};
  if (![min, max, margin, center, dark, bright, blur].every(Number.isFinite)
    || !(0 < min && min < max && max <= 1 && 0 <= margin && margin < 0.5 && 0 <= center && center <= 0.5
      && 0 <= dark && dark < bright && bright <= 255 && 0 <= blur)) {
    throw new Error('FACE_GUIDE_QUALITY_LIMITS_INVALID');
  }
  return limits;
}

let landmarker = null;
let sampleCanvas;
let sampleContext;
let qualityLimits;

/** @param {{x:number,y:number,z:number}[]} points */
function boundingBox(points) {
  if (points.length !== 478 || !points.every(({ x, y, z }) => [x, y, z].every(Number.isFinite))) {
    throw new Error('FACE_GUIDE_POINTS_INVALID');
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const { x, y } of points) {
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
  }
  if (maxX <= minX || maxY <= minY) throw new Error('FACE_GUIDE_BOX_INVALID');
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

/** @param {ImageBitmap} image @param {{x:number,y:number,width:number,height:number}} box */
function assessQuality(image, box) {
  const { x, y, width, height } = box;
  const {
    minFaceWidthRatio, maxFaceWidthRatio, edgeMarginRatio, maxCenterOffsetRatio,
    minBrightness, maxBrightness, minBlurVar,
  } = qualityLimits;
  const tooClose = width > maxFaceWidthRatio;
  const tooFar = width < minFaceWidthRatio;
  const outOfBounds = Math.min(x, y, 1 - x - width, 1 - y - height) < edgeMarginRatio;
  const offCenter = Math.max(Math.abs(x + width / 2 - 0.5), Math.abs(y + height / 2 - 0.5)) > maxCenterOffsetRatio;
  const badBox = tooClose ? 'TOO_CLOSE' : tooFar ? 'TOO_FAR' : outOfBounds ? 'OUT_OF_BOUNDS' : offCenter ? 'OFF_CENTER' : null;
  if (badBox) return { ok: false, code: badBox, brightness: null, blurVar: null, tooClose, tooFar, outOfBounds, offCenter };

  // Sample an interior region, not the high-contrast bounding-box edge.
  // Fixed size makes the local Laplacian statistic comparable across frames.
  const w = sampleCanvas.width;
  const h = sampleCanvas.height;
  sampleContext.drawImage(image, (x + width * .12) * image.width, (y + height * .12) * image.height,
    width * .76 * image.width, height * .76 * image.height, 0, 0, w, h);
  const { data } = sampleContext.getImageData(0, 0, w, h);
  const luminance = new Float64Array(w * h);
  let total = 0;
  for (let p = 0; p < luminance.length; p += 1) {
    const offset = p * 4;
    luminance[p] = .299 * data[offset] + .587 * data[offset + 1] + .114 * data[offset + 2];
    total += luminance[p];
  }
  let lapSum = 0;
  let lapSq = 0;
  for (let row = 1; row < h - 1; row += 1) {
    for (let col = 1; col < w - 1; col += 1) {
      const p = row * w + col;
      const lap = luminance[p - 1] + luminance[p + 1] + luminance[p - w] + luminance[p + w] - 4 * luminance[p];
      lapSum += lap;
      lapSq += lap ** 2;
    }
  }
  const count = (w - 2) * (h - 2);
  const brightness = total / luminance.length;
  const blurVar = Math.max(0, lapSq / count - (lapSum / count) ** 2);
  sampleContext.clearRect(0, 0, w, h);
  const code = brightness < minBrightness ? 'LOW_LIGHT' : brightness > maxBrightness ? 'TOO_BRIGHT'
    : blurVar < minBlurVar ? 'BLURRY' : 'OK';
  return { ok: code === 'OK', code, brightness, blurVar, tooClose, tooFar, outOfBounds, offCenter };
}

self.onmessage = async ({ data }) => {
  const { id, command, payload } = data;
  const reply = value => self.postMessage({ id, value });
  try {
    if (command === 'init') {
      const resolved = await modules;
      if (resolved.failed || landmarker !== null || payload?.wasmBaseUrl !== '/assets/mediapipe/wasm'
        || payload?.modelAssetUrl !== '/assets/mediapipe/face_landmarker.task') throw new Error('FACE_GUIDE_INIT_INVALID');
      const [{ FilesetResolver, FaceLandmarker }] = resolved.value;
      qualityLimits = validateQualityLimits(payload.quality);
      const fileset = await FilesetResolver.forVisionTasks(payload.wasmBaseUrl, false);
      const canvas = new OffscreenCanvas(640, 480);
      landmarker = await FaceLandmarker.createFromOptions(fileset, {
        canvas,
        baseOptions: { modelAssetPath: payload.modelAssetUrl, delegate: 'CPU' },
        numFaces: 2,
        runningMode: 'IMAGE',
        outputFacialTransformationMatrixes: true,
      });
      sampleCanvas = new OffscreenCanvas(80, 80);
      sampleContext = sampleCanvas.getContext('2d', { willReadFrequently: true });
      if (!sampleContext) throw new Error('FACE_GUIDE_QUALITY_CANVAS_UNAVAILABLE');
      reply({ initialized: true, numFaces: 2, delegate: 'CPU' });
    } else if (command === 'detect') {
      const image = payload?.image;
      try {
        if (!landmarker || !(image instanceof ImageBitmap)) throw new Error('FACE_GUIDE_NOT_READY');
        const started = performance.now();
        const result = landmarker.detect(image);
        const faceCount = result.faceLandmarks.length;
        if (faceCount > 2 || result.facialTransformationMatrixes.length !== faceCount) {
          throw new Error('FACE_GUIDE_RESULT_INVALID');
        }
        if (faceCount !== 1) { reply({ faceCount }); return; }
        const bbox = boundingBox(result.faceLandmarks[0]);
        const { poseFromMatrix } = (await modules).value[1];
        const rawPose = poseFromMatrix(result.facialTransformationMatrixes[0]);
        reply({ faceCount, bbox, rawPose, quality: assessQuality(image, bbox), detectionMs: performance.now() - started });
      } finally { image?.close(); }
    } else if (command === 'close') {
      landmarker?.close();
      landmarker = sampleCanvas = sampleContext = null;
      reply({ closed: true });
    } else throw new Error('FACE_GUIDE_COMMAND_INVALID');
  } catch {
    self.postMessage({ id, error: 'FACE_GUIDE_WORKER_OPERATION_FAILED' });
  }
};
