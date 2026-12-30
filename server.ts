import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PORT = Number(process.env.PORT || 3000)
const HOST = '0.0.0.0'

const appDir = path.resolve(__dirname, 'rpgmaker-v1')
const previewDataDir = process.env.PACKFORGE_PREVIEW_DIR
  ? path.resolve(process.env.PACKFORGE_PREVIEW_DIR)
  : path.join(os.tmpdir(), 'packforge-preview-projects')

fs.mkdirSync(previewDataDir, { recursive: true })

interface InternalServer extends http.Server {
  address(): { address: string; family: string; port: number } | string | null
}

function getAllowedHosts(req: http.IncomingMessage): Set<string> {
  const hosts = new Set<string>()
  const rawHost = req.headers.host
  if (typeof rawHost === 'string' && rawHost.trim()) {
    hosts.add(rawHost.trim().toLowerCase())
  }
  const forwarded = req.headers['x-forwarded-host']
  if (typeof forwarded === 'string' && forwarded.trim()) {
    for (const part of forwarded.split(',')) {
      const h = part.trim().toLowerCase()
      if (h) hosts.add(h)
    }
  }
  return hosts
}

function isSameOriginRequest(req: http.IncomingMessage): boolean {
  const origin = req.headers.origin
  if (!origin) return true
  try {
    const parsedOrigin = new URL(origin)
    return getAllowedHosts(req).has(parsedOrigin.host.toLowerCase())
  } catch {
    return false
  }
}

function resolveUpstreamPath(rawUrl: string): string {
  // Normalize root preview query params or /index.html to '/' so the internal
  // static whitelist always serves index.html, while keeping API query strings intact.
  const qIndex = rawUrl.indexOf('?')
  const pathname = qIndex >= 0 ? rawUrl.slice(0, qIndex) : rawUrl
  if (pathname === '/' || pathname === '/index.html') {
    return '/'
  }
  return rawUrl
}

function ensureBridgeDependencies() {
  const rootNodeModules = path.resolve(__dirname, 'node_modules')
  const appNodeModules = path.join(appDir, 'node_modules')
  for (const pkg of ['jszip', 'xnb']) {
    const target = path.join(appNodeModules, pkg)
    const source = path.join(rootNodeModules, pkg)
    if (!fs.existsSync(target) && fs.existsSync(source)) {
      fs.mkdirSync(appNodeModules, { recursive: true })
      fs.symlinkSync(source, target, 'dir')
    }
  }
}

async function startPreviewBridge() {
  ensureBridgeDependencies()
  const serverModuleUrl = pathToFileURL(path.join(appDir, 'server.js')).href
  const mod = (await import(serverModuleUrl)) as {
    serve: (root: string, port?: number) => InternalServer
  }

  const internalServer = mod.serve(previewDataDir, 0)
  await new Promise<void>((resolve, reject) => {
    internalServer.once('listening', () => resolve())
    internalServer.once('error', reject)
  })

  const addr = internalServer.address()
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind internal PackForge loopback server')
  }
  const internalPort = addr.port
  const internalHost = `127.0.0.1:${internalPort}`

  const proxyServer = http.createServer((req, res) => {
    const rawUrl = req.url || '/'

    if (rawUrl === '/favicon.ico') {
      res.writeHead(204)
      res.end()
      return
    }

    if (!isSameOriginRequest(req)) {
      res.writeHead(403, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
      })
      res.end(JSON.stringify({ code: 'FORBIDDEN_ORIGIN', message: '来源错误', issues: [] }))
      return
    }

    const forwardHeaders: http.OutgoingHttpHeaders = {}
    for (const [key, val] of Object.entries(req.headers)) {
      if (val === undefined) continue
      const lower = key.toLowerCase()
      if (
        lower === 'host' ||
        lower === 'origin' ||
        lower === 'connection' ||
        lower === 'keep-alive' ||
        lower === 'transfer-encoding'
      ) {
        continue
      }
      forwardHeaders[key] = val
    }
    forwardHeaders.host = internalHost
    if (req.headers.origin) {
      forwardHeaders.origin = `http://${internalHost}`
    }

    const upstreamReq = http.request(
      {
        hostname: '127.0.0.1',
        port: internalPort,
        method: req.method,
        path: resolveUpstreamPath(rawUrl),
        headers: forwardHeaders
      },
      upstreamRes => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers)
        upstreamRes.pipe(res)
      }
    )

    upstreamReq.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(502, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store'
        })
      }
      res.end(JSON.stringify({ code: 'PREVIEW_UPSTREAM_ERROR', message: '预览内部服务不可用', issues: [] }))
    })

    req.pipe(upstreamReq)
  })

  proxyServer.listen(PORT, HOST, () => {
    console.log(`[PackForge Preview] http://${HOST}:${PORT} -> http://${internalHost}`)
    console.log(`[PackForge Preview] Isolated data dir: ${previewDataDir}`)
  })

  const shutdown = () => {
    proxyServer.close()
    internalServer.close()
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

startPreviewBridge().catch(err => {
  console.error('[PackForge Preview] Failed to start:', err)
  process.exit(1)
})
