/**
 * Deterministic ray-cast study of a fictional head. Geometry, materials and
 * lights are defined here; there are no texture files, scans, or portraits.
 * The camera is orthographic in front of the head: +x right, +y down, +z near.
 *
 * @typedef {{x:number,y:number,z:number,rx:number,ry:number,rz:number,color:number[],angle:number,gloss:number,kind:string}} Surface
 */

const WIDTH = 640;
const HEIGHT = 480;
const HEAD_WIDTH = 264;
const HEAD_HEIGHT = 312;
const sprites = new Map();
const canvas = new OffscreenCanvas(WIDTH, HEIGHT);
const ctx = canvas.getContext('2d', { alpha: false });

/** @param {number} n */
function saturate(n) {
  return Math.max(0, Math.min(1, n));
}

/** @param {number} style @returns {Surface[]} */
function scene(style) {
  const skin = style === 0 ? [207, 158, 132] : [169, 116, 92];
  const hair = style === 0 ? [59, 35, 27] : [37, 29, 24];
  const dark = [29, 22, 20];
  const lip = style === 0 ? [144, 76, 67] : [111, 48, 45];
  const ivory = [219, 212, 201];
  /** @type {Surface[]} */
  const surfaces = [];
  const add = (x, y, z, rx, ry, rz, color, angle = 0, gloss = 0, kind = 'plain') => {
    surfaces.push({ x, y, z, rx, ry, rz, color, angle, gloss, kind });
  };
  add(0, 1.32, -.10, 1.02, .38, .32, style === 0 ? [77, 110, 119] : [134, 77, 66]);
  add(0, .84, -.11, .31, .43, .36, skin, 0, 0, 'skin');
  add(0, -.08, .01, .73, .93, .62, skin, 0, .16, 'skin');
  add(0, .35, .03, .59, .52, .49, skin, 0, .16, 'skin');
  add(0, -.60, -.055, .756, .55, .576, hair, .13, .10, 'hair');
  add(-.29, -.55, .10, .46, .24, .46, hair, -.29, .10, 'hair');
  add(.36, -.63, .04, .376, .24, .45, hair, .19, .10, 'hair');
  for (const direction of [-1, 1]) {
    add(.69 * direction, .064, -.07, .146, .274, .215, skin, .14 * direction, 0, 'skin');
    add(.728 * direction, .067, .087, .075, .176, .075, [139, 79, 64], .14 * direction);
    add(.37 * direction, .115, .35, .245, .235, .224, skin, .09 * direction, 0, 'skin');
    add(.278 * direction, -.166, .519, .209, .086, .074, [79, 48, 40], -.06 * direction);
    add(.275 * direction, -.168, .561, .178, .067, .048, ivory, -.06 * direction, .06);
    add(.267 * direction, -.164, .595, .054, .060, .028, style === 0 ? [76, 74, 56] : [93, 67, 44], 0, .08);
    add(.268 * direction, -.165, .619, .029, .034, .013, dark, 0, .38);
    add(.255 * direction, -.183, .630, .010, .013, .007, [231, 226, 208]);
    add(.291 * direction, -.309, .484, .201, .040, .075, hair, .12 * direction);
    add(.129 * direction, .197, .566, .081, .073, .101, skin, 0, .19, 'skin');
    add(.109 * direction, .221, .651, .049, .025, .027, [77, 45, 38], -.12 * direction);
    add(.073 * direction, .391, .530, .121, .036, .075, lip, -.10 * direction);
  }
  add(0, .005, .55, .092, .23, .135, skin, 0, .18, 'skin');
  add(0, .153, .624, .11, .111, .139, skin, 0, .24, 'skin');
  add(0, .418, .534, .209, .041, .080, [87, 45, 45]);
  add(0, .448, .522, .173, .041, .087, lip, 0, .12);
  return surfaces;
}

/** @param {number} style */
function headSprite(style) {
  if (sprites.has(style)) return sprites.get(style);
  const surfaces = scene(style).map((p) => ({
    ...p, cos: Math.cos(p.angle), sin: Math.sin(p.angle),
  }));
  const sprite = new OffscreenCanvas(HEAD_WIDTH, HEAD_HEIGHT);
  const paint = sprite.getContext('2d');
  const pixels = paint.createImageData(HEAD_WIDTH, HEAD_HEIGHT);
  for (let j = 0; j < HEAD_HEIGHT; j += 1) {
    const y = (j / HEAD_HEIGHT) * 2.82 - 1.28;
    for (let i = 0; i < HEAD_WIDTH; i += 1) {
      const x = ((i + .5) / HEAD_WIDTH) * 2.39 - 1.195;
      let front = -Infinity;
      let material;
      let nx = 0;
      let ny = 0;
      let nz = 0;
      for (const p of surfaces) {
        const dx = x - p.x;
        const dy = y - p.y;
        if (Math.abs(dx) > p.rx + p.ry * Math.abs(p.sin)
          || Math.abs(dy) > p.ry + p.rx * Math.abs(p.sin)) continue;
        const u = (p.cos * dx + p.sin * dy) / p.rx;
        const v = (p.cos * dy - p.sin * dx) / p.ry;
        const q = 1 - u * u - v * v;
        if (q <= 0) continue;
        const w = Math.sqrt(q);
        const depth = p.z + p.rz * w;
        if (depth <= front) continue;
        front = depth;
        material = p;
        nx = p.cos * u / p.rx - p.sin * v / p.ry;
        ny = p.sin * u / p.rx + p.cos * v / p.ry;
        nz = w / p.rz;
      }
      if (!material) continue;
      const inv = 1 / Math.hypot(nx, ny, nz);
      const lambert = saturate((-0.32 * nx - .45 * ny + .833 * nz) * inv);
      const shine = Math.pow(saturate((-.17 * nx - .245 * ny + .955 * nz) * inv), 22);
      const grain = ((Math.imul(i + 271, (j + 479) * 257) % 101) - 50) / 50;
      const texture = material.kind === 'hair' ? .065 * Math.sin(x * 138 + y * 32) : grain * .013;
      const color = material.color;
      const exposure = .58 + .48 * lambert + texture;
      const specular = 255 * material.gloss * shine;
      const o = (j * HEAD_WIDTH + i) * 4;
      pixels.data[o] = color[0] * exposure + specular;
      pixels.data[o + 1] = color[1] * exposure + specular;
      pixels.data[o + 2] = color[2] * exposure + specular;
      pixels.data[o + 3] = 255;
    }
  }
  paint.putImageData(pixels, 0, 0);
  sprites.set(style, sprite);
  return sprite;
}

/** @param {number} centerX @param {number} centerY @param {number} scale @param {number} style @param {number} angle */
function drawHead(centerX, centerY, scale, style, angle) {
  ctx.save();
  ctx.translate(centerX, centerY);
  ctx.rotate(angle);
  ctx.drawImage(headSprite(style), -HEAD_WIDTH * scale / 2, -HEAD_HEIGHT * scale / 2, HEAD_WIDTH * scale, HEAD_HEIGHT * scale);
  ctx.restore();
}

/**
 * Layer A is intentionally flat/face-free. Layer B projects one or two
 * independent head models into a scene. Motion is a repeatable subpixel
 * displacement and roll, not a recording or a caricature of a real person.
 * @param {0|1|2} faces
 * @param {number} variant
 * @returns {Promise<ImageBitmap>}
 */
export function renderSyntheticFrame(faces, variant) {
  if (!ctx) throw new Error('SYNTHETIC_CANVAS_UNAVAILABLE');
  const phase = (variant % 120) * Math.PI / 60;
  const bg = ctx.createLinearGradient(0, 0, WIDTH, HEIGHT);
  bg.addColorStop(0, faces === 0 ? '#c2c9cc' : '#98a0a5');
  bg.addColorStop(1, faces === 0 ? '#768288' : '#5e6870');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, WIDTH, HEIGHT);
  if (faces === 1) {
    drawHead(320 + 9 * Math.sin(phase), 248 + 6 * Math.cos(phase), 1.28, 0, .045 * Math.sin(phase));
  } else if (faces === 2) {
    drawHead(165 + 6 * Math.sin(phase), 248 + 6 * Math.cos(phase), 1.07, 0, .039 * Math.sin(phase));
    drawHead(472 - 5 * Math.sin(phase), 258 - 5 * Math.cos(phase), 1.04, 1, -.023 * Math.sin(phase));
  }
  return createImageBitmap(canvas);
}
