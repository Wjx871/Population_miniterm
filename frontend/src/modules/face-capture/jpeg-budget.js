/** @typedef {{maxWidth:number, maxHeight:number, maxFrameBytes:number, maxRequestBytes:number, maxFrames:number, targetFrames?:number}} JpegPolicy */
/** @typedef {{frameId:number, width:number, height:number, source:CanvasImageSource, mirrored:false}} FrozenJpegFrame */
/** @typedef {Blob | {blob:Blob}} JpegFrame */

export const JPEG_LIMITS = Object.freeze({ width: 640, height: 480, frameBytes: 204800, requestBytes: 3145728, frames: 8 });
const JPEG_QUALITIES = Object.freeze([0.92, 0.84, 0.76, 0.68, 0.58, 0.48, 0.38, 0.28]);
const DEFAULT_POLICY = Object.freeze({ maxWidth: 640, maxHeight: 480, maxFrameBytes: 204800, maxRequestBytes: 3145728, maxFrames: 8 });

function positiveLimit(value, ceiling) {
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError('INVALID_JPEG_POLICY');
  return Math.min(value, ceiling);
}

/** Fit the original aspect ratio within the negotiated and protocol ceilings, without upscaling. */
export function getJpegDimensions(width, height, policy) {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) {
    throw new TypeError('INVALID_FROZEN_FRAME_DIMENSIONS');
  }
  const maxWidth = positiveLimit(policy.maxWidth, JPEG_LIMITS.width);
  const maxHeight = positiveLimit(policy.maxHeight, JPEG_LIMITS.height);
  const ratio = Math.min(1, maxWidth / width, maxHeight / height);
  return { width: Math.max(1, Math.floor(width * ratio)), height: Math.max(1, Math.floor(height * ratio)) };
}

function browserCanvas(width, height) {
  if (typeof OffscreenCanvas === 'function') return new OffscreenCanvas(width, height);
  return document.createElement('canvas');
}

function encodeCanvasJpeg(canvas, quality) {
  if (typeof canvas.convertToBlob === 'function') return canvas.convertToBlob({ type: 'image/jpeg', quality });
  return new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
}

/**
 * Encode the same unmirrored snapshot that went through pose inference. Display transforms never enter here.
 * @param {FrozenJpegFrame} frame
 * @param {JpegPolicy} policy
 * @param {{createCanvas?: (width:number, height:number) => OffscreenCanvas | HTMLCanvasElement}} [options]
 * @returns {Promise<Blob>}
 */
export async function encodeFrozenFrameJpeg(frame, policy, { createCanvas = browserCanvas } = {}) {
  if (!frame || !Number.isSafeInteger(frame.frameId) || frame.frameId < 1 || frame.mirrored !== false || !frame.source) {
    throw new TypeError('INVALID_FROZEN_FRAME');
  }
  const { width, height } = getJpegDimensions(frame.width, frame.height, policy);
  const byteLimit = positiveLimit(policy.maxFrameBytes, JPEG_LIMITS.frameBytes);
  const canvas = createCanvas(width, height);
  try {
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) throw new Error('JPEG_CANVAS_UNAVAILABLE');
    context.drawImage(frame.source, 0, 0, width, height);
    for (const quality of JPEG_QUALITIES) {
      const blob = await encodeCanvasJpeg(canvas, quality);
      if (!(blob instanceof Blob) || blob.type !== 'image/jpeg' || blob.size < 3) throw new Error('JPEG_ENCODING_FAILED');
      if (blob.size > byteLimit) continue;
      const magic = new Uint8Array(await blob.slice(0, 3).arrayBuffer());
      if (magic[0] !== 0xff || magic[1] !== 0xd8 || magic[2] !== 0xff) throw new Error('JPEG_ENCODING_FAILED');
      return blob;
    }
    throw new RangeError('JPEG_FRAME_BUDGET_EXCEEDED');
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

function textBytes(value, field) {
  if (typeof value !== 'string' || value.trim().length === 0 || /\p{Cc}/u.test(value)) {
    throw new TypeError(`INVALID_${field}`);
  }
  const size = new TextEncoder().encode(value).length;
  if (size > 1024 || (field === 'USERNAME' && [...value.trim()].length > 50)) {
    throw new RangeError(`INVALID_${field}`);
  }
  return size;
}

function jpegBlob(frame) {
  const blob = frame instanceof Blob ? frame : frame?.blob;
  if (!(blob instanceof Blob) || blob.type !== 'image/jpeg' || blob.size < 3) throw new TypeError('INVALID_JPEG_BLOB');
  return blob;
}

/**
 * Bound a partial or final sequence. Include room for the browser's boundary (up to 70 bytes), each
 * part's fixed headers + CRLF and the closing delimiter. Returned count is a conservative estimate,
 * never an exact browser-generated body size. Only metadata lengths, not frame bytes, are read here.
 * @param {JpegFrame[]} frames
 * @param {JpegPolicy} policy
 * @param {{challengeId?:string, username?:string}} [fields]
 * @returns {number}
 */
export function validateJpegBudget(frames, policy, { challengeId, username } = {}) {
  const frameLimit = positiveLimit(policy.maxFrames, JPEG_LIMITS.frames);
  const frameByteLimit = positiveLimit(policy.maxFrameBytes, JPEG_LIMITS.frameBytes);
  const requestByteLimit = positiveLimit(policy.maxRequestBytes, JPEG_LIMITS.requestBytes);
  if (!Array.isArray(frames) || frames.length > frameLimit) throw new RangeError('JPEG_FRAME_COUNT_INVALID');
  // The optional default reserves the server's text-field maximum for an as-yet unprovided challenge.
  let bytes = 76 + 256 + (challengeId === undefined ? 1024 : textBytes(challengeId, 'CHALLENGE_ID'));
  if (username !== undefined) bytes += 256 + textBytes(username, 'USERNAME');
  for (const frame of frames) {
    const blob = jpegBlob(frame);
    if (blob.size > frameByteLimit) throw new RangeError('JPEG_FRAME_BUDGET_EXCEEDED');
    bytes += 256 + blob.size;
  }
  if (bytes > requestByteLimit) throw new RangeError('JPEG_REQUEST_BUDGET_EXCEEDED');
  return bytes;
}

/**
 * Append only the public API's fields. The caller must not override the browser's multipart Content-Type.
 * @param {{challengeId:string, frames:JpegFrame[], username?:string, policy?:JpegPolicy}} input
 * @returns {FormData}
 */
export function buildFaceSubmitFormData({ challengeId, frames, username, policy = DEFAULT_POLICY }) {
  textBytes(challengeId, 'CHALLENGE_ID');
  if (!Array.isArray(frames) || frames.length < 3 || (policy.targetFrames !== undefined && frames.length !== policy.targetFrames)) {
    throw new RangeError('JPEG_FRAME_COUNT_INVALID');
  }
  validateJpegBudget(frames, policy, { challengeId, username });
  const body = new FormData();
  body.append('challengeId', challengeId);
  if (username !== undefined) body.append('username', username);
  frames.forEach((frame, index) => body.append('frames', jpegBlob(frame), `frame-${String(index).padStart(3, '0')}.jpg`));
  return body;
}
