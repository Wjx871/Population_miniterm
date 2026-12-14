import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ASSET_ROOT, LOCK_URL, verifyAssets, verifyBytes } from './p2-d2-guide-assets/fetch_and_verify_assets.mjs'

async function guideFiles() {
  await verifyAssets({ verifyOnly: true })
  const lock = JSON.parse(await readFile(LOCK_URL, 'utf8'))
  const files = new Map()
  for (const entry of [...lock.files, lock.model]) {
    const path = entry.deployPath
    if (!path || path.endsWith('.cjs')) continue
    const bytes = await readFile(join(ASSET_ROOT, lock.siteDirectory, path))
    verifyBytes(bytes, entry, path)
    files.set(path, bytes)
  }
  for (const name of ['pose-adapter.js', 'candidate-config.js']) {
    files.set('/core/' + name, await readFile(new URL('../src/modules/face-capture/' + name, import.meta.url)))
  }
  files.set('/worker-mediapipe.mjs', await readFile(new URL('./p2-d3-adaptive-capture/worker-mediapipe.mjs', import.meta.url)))
  return files
}

export async function faceGuide(dev, env) {
  const synthetic = dev && env.VITE_FACE_SYNTHETIC === 'true'
  let files = new Map()
  if (dev && !synthetic && env.VITE_FACE_MEDIAPIPE_ENABLED !== 'false') {
    try { files = await guideFiles() }
    catch { console.warn('[face] Local guide unavailable. Run npm run face:assets and restart Vite.') }
  }
  return {
    name: 'local-face-guide',
    config: () => ({ define: {
      'import.meta.env.VITE_FACE_SYNTHETIC': JSON.stringify(String(synthetic)),
      'import.meta.env.VITE_FACE_MEDIAPIPE_ENABLED': JSON.stringify(String(files.size > 0)),
    } }),
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const path = req.url.split('?')[0]
        if (!/^\/(?:core\/|worker-mediapipe|assets\/mediapipe)/.test(path)) return next()
        const bytes = files.get(path)
        if (!bytes || !['GET', 'HEAD'].includes(req.method) ||
            !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) ||
            !/^(?:localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(req.headers.host) ||
            (req.headers.origin && req.headers.origin !== 'http://' + req.headers.host) ||
            req.headers['sec-fetch-site'] === 'cross-site') {
          res.writeHead(404).end()
          return
        }
        const type = path.endsWith('.wasm') ? 'application/wasm' :
          path.endsWith('.task') ? 'application/octet-stream' : 'text/javascript'
        res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store',
          'Cross-Origin-Resource-Policy': 'same-origin', 'X-Content-Type-Options': 'nosniff' })
        res.end(bytes)
      })
    },
  }
}
