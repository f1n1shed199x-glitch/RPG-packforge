import { createRequire, stripTypeScriptTypes } from 'node:module'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import {
  createProjectRepository,
  StorageError,
  DEFAULT_MAX_OBJECT_BYTES
} from './src/storage/repository.js'
import {
  exportProjectBackup,
  inspectBackupZip,
  restoreBackupZip,
  DEFAULT_MAX_BACKUP_ZIP_BYTES
} from './src/storage/backup.js'

import { MAX_PROJECT_JSON_BYTES } from './src/core/schema.js'
import { createServerModelProvider } from './src/server/provider.js'

const base = path.dirname(fileURLToPath(import.meta.url))
const MAX_JSON_BYTES = 4_000_000
const OBJECT_ROUTE_RE = /^\/projects\/([^/]+)\/objects\/([^/]+)$/
const BACKUP_ROUTE_RE = /^\/projects\/([^/]+)\/backup$/
const GC_SCAN_ROUTE_RE = /^\/projects\/([^/]+)\/gc\/scan$/
const GC_PURGE_ROUTE_RE = /^\/projects\/([^/]+)\/gc\/purge$/

function readBodyBuffer(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    let done = false

    req.on('data', chunk => {
      if (done) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += buf.length
      if (total > maxBytes) {
        done = true
        req.pause()
        reject(new StorageError(413, 'PAYLOAD_TOO_LARGE', '内容过大', [
          { path: 'body', reason: 'payload_too_large' }
        ]))
        return
      }
      chunks.push(buf)
    })
    req.on('end', () => {
      if (done) return
      done = true
      resolve(Buffer.concat(chunks, total))
    })
    req.on('error', err => {
      if (done) return
      done = true
      reject(err)
    })
  })
}

export function serve(root, port = 0, options = {}) {
  const repo = createProjectRepository(root, options)
  const maxObjectBytes = options.maxObjectBytes ?? DEFAULT_MAX_OBJECT_BYTES
  const maxBackupZipBytes = options.maxBackupZipBytes ?? DEFAULT_MAX_BACKUP_ZIP_BYTES
  const backupOptions = {
    maxZipBytes: maxBackupZipBytes,
    maxUncompressedBytes: options.maxBackupUncompressedBytes,
    maxEntryBytes: options.maxBackupEntryBytes,
    maxEntries: options.maxBackupEntries,
    hooks: options.hooks
  }
  const modelProvider = options.modelProvider || createServerModelProvider(options.modelProviderOptions || {})

  const require = createRequire(import.meta.url)
  const lib = {
    '/decoder.js': path.join(base, 'decoder.ts'),
    '/xnb.js': require.resolve('xnb/dist/xnb.module.js'),
    '/zip.js': require.resolve('jszip/dist/jszip.min.js')
  }
  const activeExportsByProject = new Map()
  const beginServerExport = projectId => {
    const count = activeExportsByProject.get(projectId) ?? 0
    activeExportsByProject.set(projectId, count + 1)
  }
  const endServerExport = projectId => {
    const count = activeExportsByProject.get(projectId) ?? 0
    if (count <= 1) activeExportsByProject.delete(projectId)
    else activeExportsByProject.set(projectId, count - 1)
  }

  const staticFiles = {
    '/': 'index.html',
    '/app.js': 'app.js',
    '/model.js': 'model.js',
    '/style.css': 'style.css',
    '/src/core/hash.js': 'src/core/hash.js',
    '/src/core/schema.js': 'src/core/schema.js',
    '/src/core/migrate.js': 'src/core/migrate.js',
    '/src/core/references.js': 'src/core/references.js',
    '/src/assets/library.js': 'src/assets/library.js',
    '/src/assets/slice.js': 'src/assets/slice.js',
    '/src/pixel/document.js': 'src/pixel/document.js',
    '/src/pixel/tools.js': 'src/pixel/tools.js',
    '/src/pixel/selection.js': 'src/pixel/selection.js',
    '/src/pixel/remix.js': 'src/pixel/remix.js',
    '/src/pixel/frames.js': 'src/pixel/frames.js',
    '/src/export/assets.js': 'src/export/assets.js',
    '/src/export/maps.js': 'src/export/maps.js',
    '/src/export/characters.js': 'src/export/characters.js',
    '/src/export/timeline.js': 'src/export/timeline.js',
    '/src/export/plan.js': 'src/export/plan.js',
    '/src/export/write.js': 'src/export/write.js',
    '/src/export/wizard-panel.js': 'src/export/wizard-panel.js',
    '/src/map/document.js': 'src/map/document.js',
    '/src/map/viewport.js': 'src/map/viewport.js',
    '/src/map/render.js': 'src/map/render.js',
    '/src/map/commands.js': 'src/map/commands.js',
    '/src/map/brush.js': 'src/map/brush.js',
    '/src/map/tools.js': 'src/map/tools.js',
    '/src/map/stamps.js': 'src/map/stamps.js',
    '/src/map/collision.js': 'src/map/collision.js',
    '/src/map/entities.js': 'src/map/entities.js',
    '/src/map/scene.js': 'src/map/scene.js',
    '/src/map/baselines.js': 'src/map/baselines.js',
    '/src/map/baseline-panel.js': 'src/map/baseline-panel.js',
    '/src/io/tiled-read.js': 'src/io/tiled-read.js',
    '/src/io/tiled-write.js': 'src/io/tiled-write.js',
    '/src/io/tiled-panel.js': 'src/io/tiled-panel.js',
    '/src/io/xnb/scan.js': 'src/io/xnb/scan.js',
    '/src/io/xnb/panel.js': 'src/io/xnb/panel.js',
    '/src/io/xnb/worker.js': 'src/io/xnb/worker.js',
    '/src/io/xnb/texture.js': 'src/io/xnb/texture.js',
    '/src/io/xnb/map.js': 'src/io/xnb/map.js',
    '/src/io/xnb/resolve.js': 'src/io/xnb/resolve.js',
    '/src/io/xnb/bindings.js': 'src/io/xnb/bindings.js',
    '/src/io/xnb/batch.js': 'src/io/xnb/batch.js',
    '/src/io/xnb/batch-panel.js': 'src/io/xnb/batch-panel.js',
    '/src/text/panel.js': 'src/text/panel.js',
    '/src/text/source.js': 'src/text/source.js',
    '/src/text/segments.js': 'src/text/segments.js',
    '/src/text/offline.js': 'src/text/offline.js',
    '/src/text/candidates.js': 'src/text/candidates.js',
    '/src/text/registry.js': 'src/text/registry.js',
    '/src/text/registry-panel.js': 'src/text/registry-panel.js',
    '/src/text/jobs.js': 'src/text/jobs.js',
    '/src/text/jobs-panel.js': 'src/text/jobs-panel.js',
    '/src/characters/card.js': 'src/characters/card.js',
    '/src/characters/panel.js': 'src/characters/panel.js',
    '/src/characters/evidence.js': 'src/characters/evidence.js',
    '/src/characters/schedule.js': 'src/characters/schedule.js',
    '/src/characters/schedule-panel.js': 'src/characters/schedule-panel.js',
    '/src/characters/pack-panel.js': 'src/characters/pack-panel.js',
    '/src/timeline/events.js': 'src/timeline/events.js',
    '/src/timeline/index.js': 'src/timeline/index.js',
    '/src/timeline/rules.js': 'src/timeline/rules.js',
    '/src/timeline/panel.js': 'src/timeline/panel.js',
    '/src/timeline/release-panel.js': 'src/timeline/release-panel.js',
    '/src/ui/session.js': 'src/ui/session.js',
    '/src/ui/projects.js': 'src/ui/projects.js'
  }

  const server = http.createServer(async (req, res) => {
    const reply = (data, status = 200) => {
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
      })
      res.end(JSON.stringify(data))
    }
    const replyError = err => {
      if (err instanceof StorageError) {
        return reply(err.toJSON(), err.status)
      }
      return reply(
        {
          code: 'INTERNAL_ERROR',
          message: '读写失败，请检查工程文件与磁盘空间',
          issues: []
        },
        500
      )
    }

    try {
      const host = '127.0.0.1:' + server.address().port
      if (
        req.headers.host !== host ||
        (req.headers.origin && req.headers.origin !== 'http://' + host)
      ) {
        return reply({ code: 'FORBIDDEN_ORIGIN', message: '来源错误', issues: [] }, 403)
      }

      const rawUrl = req.url || '/'
      if (Object.hasOwn(lib, rawUrl)) {
        let src = fs.readFileSync(lib[rawUrl], 'utf8')
        if (rawUrl === '/decoder.js') src = stripTypeScriptTypes(src, { mode: 'transform' })
        res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' })
        return res.end(src)
      }
      if (Object.hasOwn(staticFiles, rawUrl)) {
        const file = staticFiles[rawUrl]
        const content = fs.readFileSync(path.join(base, file))
        const ext = path.extname(file).slice(1)
        const mime = { html: 'text/html', css: 'text/css', js: 'text/javascript' }[ext]
        res.writeHead(200, {
          'Content-Type': mime + '; charset=utf-8',
          'Cache-Control': 'no-store'
        })
        return res.end(content)
      }

      // Reject raw traversal or backslash attempts before URL parsing
      if (/(?:\.\.|\\|%2e|%2f|%5c)/i.test(rawUrl)) {
        return reply({ code: 'NOT_FOUND', message: '无此页面', issues: [] }, 404)
      }

      const parsedUrl = new URL(rawUrl, 'http://' + host)
      const pathname = parsedUrl.pathname

      // Binary object store routes: PUT/GET /projects/<id>/objects/<sha256>
      const objMatch = OBJECT_ROUTE_RE.exec(pathname)
      if (objMatch) {
        const [, projectId, sha256] = objMatch
        if (req.method === 'PUT') {
          const bytes = await readBodyBuffer(req, maxObjectBytes)
          const contentType = req.headers['content-type'] || 'application/octet-stream'
          const saved = await repo.putObject(projectId, sha256, bytes, contentType)
          return reply(saved, 200)
        }
        if (req.method === 'GET') {
          const obj = await repo.getObject(projectId, sha256)
          res.writeHead(200, {
            'Content-Type': obj.contentType,
            'Content-Length': String(obj.size),
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff'
          })
          return res.end(obj.bytes)
        }
        return reply({ code: 'METHOD_NOT_ALLOWED', message: '请求方法不支持', issues: [] }, 405)
      }

      // Project backup export route: GET /projects/<id>/backup?history=0|1
      const backupMatch = BACKUP_ROUTE_RE.exec(pathname)
      if (backupMatch) {
        if (req.method !== 'GET') {
          return reply({ code: 'METHOD_NOT_ALLOWED', message: '请求方法不支持', issues: [] }, 405)
        }
        const projectId = backupMatch[1]
        const historyParam = parsedUrl.searchParams.get('history')
        const includeHistory = historyParam !== '0' && historyParam !== 'false'
        const revParam = parsedUrl.searchParams.get('rev')
        let rev = true
        if (revParam !== null && revParam !== '') {
          const parsedRev = Number(revParam)
          if (!Number.isInteger(parsedRev) || parsedRev < 1) {
            return reply({ code: 'INVALID_REVISION', message: '无效的备份版本号', issues: [] }, 400)
          }
          rev = parsedRev
        }
        beginServerExport(projectId)
        try {
          const exported = await exportProjectBackup(repo, projectId, { includeHistory, rev })
          res.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(exported.zipBuffer.length),
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            'X-Backup-Format': exported.meta.format,
            'X-Backup-Source-Rev': String(exported.meta.sourceRev),
            'X-Backup-Bytes': String(exported.zipBuffer.length),
            'X-Backup-Filename': exported.filename
          })
          return res.end(exported.zipBuffer)
        } finally {
          endServerExport(projectId)
        }
      }

      // GC retention scan & pre-checked purge routes
      const gcScanMatch = GC_SCAN_ROUTE_RE.exec(pathname)
      const gcPurgeMatch = GC_PURGE_ROUTE_RE.exec(pathname)
      if (gcScanMatch || gcPurgeMatch) {
        if (req.method !== 'POST') {
          return reply({ code: 'METHOD_NOT_ALLOWED', message: '请求方法不支持', issues: [] }, 405)
        }
        const mediaType = String(req.headers['content-type'] || '')
          .split(';')[0]
          .trim()
          .toLowerCase()
        if (mediaType !== 'application/json') {
          return reply({ code: 'BAD_REQUEST', message: '请求类型错误', issues: [] }, 400)
        }
        const bodyBuf = await readBodyBuffer(req, MAX_JSON_BYTES)
        let payload
        try {
          payload = bodyBuf.length ? JSON.parse(bodyBuf.toString('utf8')) : {}
        } catch {
          return reply({ code: 'INVALID_JSON', message: '请求 JSON 格式无效', issues: [] }, 400)
        }
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
          return reply({ code: 'INVALID_PAYLOAD', message: '请求体必须是 JSON 对象', issues: [] }, 400)
        }
        const projectId = (gcScanMatch ?? gcPurgeMatch)[1]
        const serverHasActiveExport = (activeExportsByProject.get(projectId) ?? 0) > 0
        const gcOptions = {
          draftDoc: payload.draftDoc,
          draftChecked: payload.draftChecked,
          activeExportHashes: payload.activeExportHashes,
          scopeComplete: payload.scopeComplete,
          exportScopeComplete: serverHasActiveExport ? false : payload.exportScopeComplete,
          scanToken: payload.scanToken,
          hashes: payload.hashes
        }
        if (gcScanMatch) {
          const report = await repo.scanProjectObjectRetention(projectId, gcOptions)
          return reply(report, 200)
        }
        const purged = await repo.purgeUnusedObjects(projectId, gcOptions)
        return reply(purged, 200)
      }

      // Backup inspection & isolated restore routes
      if (pathname === '/projects/backup/inspect' || pathname === '/projects/backup/restore') {
        if (req.method !== 'POST') {
          return reply({ code: 'METHOD_NOT_ALLOWED', message: '请求方法不支持', issues: [] }, 405)
        }
        const zipBytes = await readBodyBuffer(req, maxBackupZipBytes)
        if (pathname === '/projects/backup/inspect') {
          const inspected = await inspectBackupZip(zipBytes, backupOptions)
          return reply(
            {
              ok: inspected.canRestore,
              canRestore: inspected.canRestore,
              summary: inspected.summary,
              missingObjects: inspected.missingObjects
            },
            200
          )
        }
        const restored = await restoreBackupZip(repo, zipBytes, backupOptions)
        return reply(restored, 200)
      }

      // Optional model adapter routes (N06): server-only API keys, explicit slice scope
      if (pathname === '/text/providers') {
        if (req.method !== 'GET') {
          return reply({ code: 'METHOD_NOT_ALLOWED', message: '请求方法不支持', issues: [] }, 405)
        }
        return reply(modelProvider.getStatus(), 200)
      }
      if (pathname === '/text/extract') {
        if (req.method !== 'POST') {
          return reply({ code: 'METHOD_NOT_ALLOWED', message: '请求方法不支持', issues: [] }, 405)
        }
        const mediaType = String(req.headers['content-type'] || '')
          .split(';')[0]
          .trim()
          .toLowerCase()
        if (mediaType !== 'application/json') {
          return reply({ code: 'BAD_REQUEST', message: '请求类型错误', issues: [] }, 400)
        }
        const bodyBuf = await readBodyBuffer(req, 256 * 1024)
        let payload
        try {
          payload = JSON.parse(bodyBuf.toString('utf8'))
        } catch {
          return reply({ code: 'INVALID_JSON', message: '请求 JSON 格式无效', issues: [] }, 400)
        }
        const abortCtrl = new AbortController()
        req.on('close', () => {
          if (!res.writableEnded) abortCtrl.abort('client_closed')
        })
        try {
          const result = await modelProvider.invoke(payload, { signal: abortCtrl.signal })
          return reply(result, 200)
        } catch (err) {
          if (err && typeof err.status === 'number' && typeof err.code === 'string') {
            return reply({ code: err.code, message: err.message, issues: [] }, err.status)
          }
          return reply({ code: 'EXTRACT_ERROR', message: '模型适配调用失败', issues: [] }, 502)
        }
      }

      if (pathname !== '/projects') {
        return reply({ code: 'NOT_FOUND', message: '无此页面', issues: [] }, 404)
      }

      if (req.method === 'GET') {
        return reply(await repo.listProjects(), 200)
      }

      const mediaType = String(req.headers['content-type'] || '')
        .split(';')[0]
        .trim()
        .toLowerCase()
      if (req.method !== 'POST' || mediaType !== 'application/json') {
        return reply({ code: 'BAD_REQUEST', message: '请求类型错误', issues: [] }, 400)
      }

      const bodyBuf = await readBodyBuffer(req, MAX_PROJECT_JSON_BYTES)
      let payload
      try {
        payload = JSON.parse(bodyBuf.toString('utf8'))
      } catch {
        return reply({ code: 'INVALID_JSON', message: '请求 JSON 格式无效', issues: [] }, 400)
      }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return reply({ code: 'INVALID_PAYLOAD', message: '请求体必须是 JSON 对象', issues: [] }, 400)
      }

      if (bodyBuf.length > MAX_JSON_BYTES && payload.data?.format !== 2) {
        throw new StorageError(413, 'PAYLOAD_TOO_LARGE', '内容过大', [
          { path: 'body', reason: 'payload_too_large' }
        ])
      }

      if (Object.hasOwn(payload, 'read') && payload.read !== undefined && payload.read !== false) {
        const result = await repo.readVersion(payload.id, payload.read)
        return reply(result, 200)
      }

      const saved = await repo.saveVersion({
        id: payload.id,
        rev: payload.rev,
        data: payload.data
      })
      return reply(saved, 200)
    } catch (err) {
      return replyError(err)
    }
  })

  server.repo = repo
  return server.listen(port, '127.0.0.1')
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const server = serve(path.join(base, 'projects'), 4178)
  server.on('listening', () => {
    const url = 'http://127.0.0.1:4178'
    console.log(url)
    if (process.argv.includes('--open')) spawn('explorer.exe', [url])
  })
}
