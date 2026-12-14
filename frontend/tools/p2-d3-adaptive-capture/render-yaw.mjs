import { renderSyntheticFrame } from '/d2/render.mjs';

/**
 * Extend the D.2 procedurally painted head with a curved depth surface and
 * orthographic Y-axis rotation. Reproject foreground points by depth so the
 * nose and cheeks move differently; a 2-D canvas rotation is not head yaw.
 * This is a synthetic test fixture, not a camera or a physical calibration.
 * @param {0|1|2} faces @param {number} variant @param {number} yawDeg
 * @returns {Promise<ImageBitmap>}
 */
export async function renderYawFrame(faces, variant, yawDeg = 0) {
  if (!Number.isFinite(yawDeg) || Math.abs(yawDeg) > 55) throw new RangeError('INVALID_SYNTHETIC_YAW');
  const picture = await renderSyntheticFrame(faces, variant);
  if (faces !== 1 || yawDeg === 0) return picture;
  const { width, height } = picture;
  try {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(picture, 0, 0);
    const source = ctx.getImageData(0, 0, width, height).data;
    const output = ctx.createImageData(width, height);
    const pixels = output.data;
    const phase = (variant % 120) * Math.PI / 60;
    const centerX = 320 + 9 * Math.sin(phase);
    const centerY = 248 + 6 * Math.cos(phase);
    const yaw = yawDeg * Math.PI / 180;
    const cosine = Math.cos(yaw);
    const sine = Math.sin(yaw);
    const zbuffer = new Float64Array(width);
    const pixelsPerFaceUnit = 141;
    for (let y = 0; y < height; y += 1) {
      const left = y * width * 4;
      const v = (y - centerY) / pixelsPerFaceUnit;
      // The shoulders do not turn with the head: taper rotation through neck.
      const neck = Math.max(0, Math.min(1, (1.10 - v) / .40));
      zbuffer.fill(-Infinity);
      for (let x = 0; x < width; x += 1) {
        const dst = left + 4 * x;
        pixels[dst] = source[left];
        pixels[dst + 1] = source[left + 1];
        pixels[dst + 2] = source[left + 2];
        pixels[dst + 3] = 255;
      }
      let last = null;
      const put = (x, z, color) => {
        if (x < 0 || x >= width || z <= zbuffer[x]) return;
        zbuffer[x] = z;
        const dst = left + 4 * x;
        pixels[dst] = source[color];
        pixels[dst + 1] = source[color + 1];
        pixels[dst + 2] = source[color + 2];
      };
      for (let x = 0; x < width; x += 1) {
        const color = left + 4 * x;
        if (Math.abs(source[color] - source[left]) + Math.abs(source[color + 1] - source[left + 1])
          + Math.abs(source[color + 2] - source[left + 2]) < 5) { last = null; continue; }
        const u = (x - centerX) / pixelsPerFaceUnit;
        const depth = .62 * Math.sqrt(Math.max(0, 1 - (u / .86) ** 2 - ((v + .10) / 1.14) ** 2))
          + .21 * Math.exp(-((u / .16) ** 2) - (((v - .09) / .28) ** 2));
        const dst = Math.round(centerX + pixelsPerFaceUnit * (u + neck * (u * (cosine - 1) + depth * sine)));
        const z = depth * cosine - u * sine;
        put(dst, z, color);
        if (last && Math.abs(dst - last.x) <= 5) {
          for (let i = Math.min(last.x, dst) + 1; i < Math.max(last.x, dst); i += 1) {
            const t = (i - last.x) / (dst - last.x);
            put(i, last.z + t * (z - last.z), t < .5 ? last.color : color);
          }
        }
        last = { x: dst, z, color };
      }
    }
    ctx.putImageData(output, 0, 0);
    return await createImageBitmap(canvas);
  } finally { picture.close(); }
}
