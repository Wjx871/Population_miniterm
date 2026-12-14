import { defineConfig, loadEnv } from 'vite'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { faceGuide } from './tools/face-guide-dev.mjs'
import vue from '@vitejs/plugin-vue'
import { officialEntry, officialTitles } from './src/components/assistant/officialCatalog.js'

const policyFile = filename => readFileSync(
  new URL('../src/main/resources/policy-knowledge/' + filename, import.meta.url), 'utf8')
const catalog = Object.keys(officialTitles).map(id => officialEntry(id, policyFile(id + '.md')))
const excerpt = catalog.find(entry => entry.id === 'qingdao-household-reform-2023').raw
const graph = JSON.parse(policyFile('qingdao-household-reform-2023.graph.json'))
// 只把已与图谱逐节核对过的公开摘要用于条件匹配。
for (const section of graph.sections) {
  const body = excerpt.replaceAll('\r\n', '\n').split('## ' + section.section + '\n')[1]?.split('\n## ')[0].trim()
  if (!body || createHash('sha256').update(body).digest('hex') !== section.sha256) {
    throw new Error('青岛政策摘要与图谱不一致，请重新核对 ' + section.section)
  }
  section.summary = body
}

// https://vite.dev/config/
export default defineConfig(({ command, mode, isPreview }) => ({
  plugins: [vue(), faceGuide(command === 'serve' && !isPreview, loadEnv(mode, process.cwd(), 'VITE_FACE_'))],
  // 仅打包已公开的政策摘编正文，私库导入仍走文件解析及索引流程。
  define: {
    __QINGDAO_CATALOG__: JSON.stringify(catalog),
    __QINGDAO_CATALOG_SIZE__: catalog.length,
    __QINGDAO_MATCH_GRAPH__: JSON.stringify(graph),
  },
  server: {
    host: '127.0.0.1',
    // 端口由启动脚本通过 VITE_DEV_PORT 传入，默认 5180
    port: Number(process.env.VITE_DEV_PORT) || 5180,
    // strictPort: true —— 端口被占用时直接退出，不自动切换到其他端口
    // 确保启动脚本显示的地址与实际监听端口始终一致
    strictPort: true,
    proxy: {
      '/api': {
        // 代理目标由启动脚本通过 VITE_BACKEND_TARGET 传入，默认 8080
        target: process.env.VITE_BACKEND_TARGET || 'http://127.0.0.1:8080',
        changeOrigin: true,
      },
    },
  }
}))
