import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { inflateSync } from 'node:zlib'
import { valid as validV1 } from '../../model.js'
import { validateDocument as validateV2, MAX_ASSET_DIM, sourceRevisions } from '../core/schema.js'
import { inspectPngBytes } from '../assets/library.js'
import { findUnusedSpriteSheets } from '../core/references.js'

export const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/
export const SHA256_RE = /^[a-f0-9]{64}$/
const REV_FILE_RE = /^([1-9]\d*)\.json$/

export const DEFAULT_MAX_OBJECT_BYTES = 16 * 1024 * 1024
export const MAX_IMAGE_PIXELS = 64_000_000
export const ALLOWED_OBJECT_MIME_TYPES = new Set([
  'image/png',
  'application/octet-stream',
  'text/plain',
  'application/json',
  'application/x-xnb'
])

export class StorageError extends Error {
  constructor(status, code, message, issues = [], meta = undefined) {
    super(message)
    this.name = 'StorageError'
    this.status = status
    this.code = code
    this.issues = issues
    this.meta = meta
  }

  toJSON() {
    const body = {
      code: this.code,
      message: this.message,
      issues: this.issues
    }
    if (this.meta && typeof this.meta === 'object') {
      Object.assign(body, this.meta)
    }
    return body
  }
}

export function sha256Buffer(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function isPngMagic(bytes) {
  return (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  )
}

function validatePngForStorage(bytes, maxBytes) {
  const inspected = inspectPngBytes(bytes, { maxBytes, maxDim: MAX_ASSET_DIM, maxPixels: MAX_IMAGE_PIXELS })
  if (!inspected.ok) return inspected
  try {
    const idatCombined = Buffer.concat(inspected.idatChunks.map(c => Buffer.from(c.buffer, c.byteOffset, c.byteLength)))
    // Enforce reasonable decompressed cap (~4 bytes/pixel * maxPixels + filter bytes)
    const maxInflated = Math.min(256 * 1024 * 1024, inspected.width * inspected.height * 8 + inspected.height + 64)
    inflateSync(idatCombined, { maxOutputLength: maxInflated })
  } catch {
    return { ok: false, code: 'CORRUPTED_PNG_IDAT', reason: 'PNG 像素数据流解压失败，文件可能已损坏' }
  }
  return inspected
}

function normalizeMime(contentType) {
  if (typeof contentType !== 'string' || !contentType.trim()) return ''
  return contentType.split(';')[0].trim().toLowerCase()
}

function validateAnyDocument(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return {
      ok: false,
      message: '工程内容必须是对象',
      issues: [{ path: '$', reason: 'document_must_be_object' }]
    }
  }
  if (data.format === 1) {
    if (!validV1(data)) {
      return {
        ok: false,
        message: '检查名称、台词与落点，出生点和角色须分开且可通行',
        issues: [{ path: '$', reason: 'invalid_v1_document' }]
      }
    }
    return { ok: true, format: 1 }
  }
  if (data.format === 2) {
    const res = validateV2(data)
    if (!res.ok) {
      return {
        ok: false,
        message: '工程 v2 结构校验失败',
        issues: res.issues
      }
    }
    return { ok: true, format: 2 }
  }
  return {
    ok: false,
    message: '不支持的工程格式版本',
    issues: [{ path: 'format', reason: 'unsupported_format_version' }]
  }
}

function assertWithin(baseDir, targetPath) {
  const resolvedBase = path.resolve(baseDir)
  const resolvedTarget = path.resolve(targetPath)
  if (resolvedTarget === resolvedBase || !resolvedTarget.startsWith(resolvedBase + path.sep)) {
    throw new StorageError(400, 'PATH_TRAVERSAL', '非法路径访问', [
      { path: 'path', reason: 'path_traversal' }
    ])
  }
  return resolvedTarget
}

async function unlinkQuiet(filePath) {
  try {
    await fsp.unlink(filePath)
  } catch {
    // ignore cleanup failure
  }
}

async function writeTempAndSync(tmpPath, data) {
  const handle = await fsp.open(tmpPath, 'wx')
  try {
    await handle.writeFile(data)
    await handle.sync()
  } finally {
    await handle.close()
  }
}

async function publishNoOverwrite(tmpPath, targetPath) {
  try {
    await fsp.link(tmpPath, targetPath)
    await unlinkQuiet(tmpPath)
  } catch (err) {
    if (err && err.code === 'EEXIST') {
      throw err
    }
    if (err && (err.code === 'EPERM' || err.code === 'EXDEV' || err.code === 'ENOTSUP')) {
      if (fs.existsSync(targetPath)) {
        const existsErr = new Error('Target already exists')
        existsErr.code = 'EEXIST'
        throw existsErr
      }
      await fsp.rename(tmpPath, targetPath)
      return
    }
    throw err
  }
}

export function createProjectRepository(root, options = {}) {
  const rootDir = path.resolve(root)
  const maxObjectBytes = options.maxObjectBytes ?? DEFAULT_MAX_OBJECT_BYTES
  const hooks = options.hooks ?? {}
  fs.mkdirSync(rootDir, { recursive: true })

  // Per-project async FIFO serialization queues
  const locks = new Map()
  function withProjectLock(key, fn) {
    const prev = locks.get(key) ?? Promise.resolve()
    let release
    const gate = new Promise(resolve => {
      release = resolve
    })
    const tail = prev.then(() => gate)
    locks.set(key, tail)

    return prev.then(async () => {
      try {
        return await fn()
      } finally {
        release()
        if (locks.get(key) === tail) locks.delete(key)
      }
    })
  }

  function assertProjectId(id) {
    if (typeof id !== 'string' || !UUID_RE.test(id)) {
      throw new StorageError(400, 'INVALID_PROJECT_ID', '无效编号', [
        { path: 'id', reason: 'invalid_project_id' }
      ])
    }
    return assertWithin(rootDir, path.join(rootDir, id))
  }

  function assertObjectPath(id, sha256) {
    const dir = assertProjectId(id)
    if (typeof sha256 !== 'string' || !SHA256_RE.test(sha256)) {
      throw new StorageError(400, 'INVALID_HASH', '无效对象摘要', [
        { path: 'sha256', reason: 'invalid_sha256', entityId: id }
      ])
    }
    const objDir = assertWithin(dir, path.join(dir, 'objects'))
    const filePath = assertWithin(objDir, path.join(objDir, sha256))
    return { dir, objDir, filePath }
  }

  function assertVersionPath(id, rev) {
    const dir = assertProjectId(id)
    if (!Number.isInteger(rev) || rev < 1) {
      throw new StorageError(400, 'INVALID_REVISION', '无效的版本号', [
        { path: 'rev', reason: 'invalid_revision', entityId: id }
      ])
    }
    const filePath = assertWithin(dir, path.join(dir, `${rev}.json`))
    return { dir, filePath }
  }

  async function projectExists(id) {
    const dir = assertProjectId(id)
    try {
      const st = await fsp.stat(dir)
      return st.isDirectory()
    } catch {
      return false
    }
  }

  async function scanVersions(id) {
    const dir = assertProjectId(id)
    let entries
    try {
      entries = await fsp.readdir(dir)
    } catch (err) {
      if (err && err.code === 'ENOENT') return []
      throw err
    }
    const revs = []
    for (const name of entries) {
      const match = REV_FILE_RE.exec(name)
      if (match) revs.push(Number(match[1]))
    }
    revs.sort((a, b) => b - a)
    return revs
  }

  async function readAndParseVersion(id, rev) {
    const { filePath } = assertVersionPath(id, rev)
    let raw
    try {
      raw = await fsp.readFile(filePath, 'utf8')
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return { ok: false, missing: true, reason: 'missing_file' }
      }
      return { ok: false, missing: false, reason: 'read_error' }
    }
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      return { ok: false, missing: false, reason: 'invalid_json' }
    }
    const checked = validateAnyDocument(parsed)
    if (!checked.ok) {
      return { ok: false, missing: false, reason: 'invalid_document', issues: checked.issues }
    }
    return { ok: true, data: parsed }
  }

  async function inspectProjectVersions(id, versions) {
    const validVersions = []
    const damagedVersions = []
    let latestValidRev = null
    let latestValidDoc = null
    let headDoc = null

    for (const rev of versions) {
      const res = await readAndParseVersion(id, rev)
      if (res.ok) {
        validVersions.push(rev)
        if (latestValidRev === null) {
          latestValidRev = rev
          latestValidDoc = res.data
        }
        if (rev === versions[0]) headDoc = res.data
      } else {
        damagedVersions.push(rev)
      }
    }
    return { validVersions, damagedVersions, latestValidRev, latestValidDoc, headDoc }
  }

  async function putObjectUnlocked(id, expectedSha256, bytesInput, contentType = 'application/octet-stream') {
    const { dir, objDir, filePath } = assertObjectPath(id, expectedSha256)
    if (!(await projectExists(id))) {
      throw new StorageError(404, 'PROJECT_NOT_FOUND', '目标工程不存在，请先创建工程再上传素材', [
        { path: 'id', reason: 'project_not_found', entityId: id }
      ])
    }

    const mime = normalizeMime(contentType)
    if (!ALLOWED_OBJECT_MIME_TYPES.has(mime)) {
      throw new StorageError(415, 'UNSUPPORTED_MEDIA_TYPE', '不支持的二进制媒体类型', [
        { path: 'content-type', reason: 'unsupported_media_type', entityId: id }
      ])
    }

    const bytes = Buffer.isBuffer(bytesInput)
      ? bytesInput
      : bytesInput instanceof Uint8Array
        ? Buffer.from(bytesInput.buffer, bytesInput.byteOffset, bytesInput.byteLength)
        : null
    if (!bytes || bytes.length === 0) {
      throw new StorageError(400, 'EMPTY_OBJECT', '二进制内容不能为空', [
        { path: 'body', reason: 'empty_object', entityId: id }
      ])
    }
    if (bytes.length > maxObjectBytes) {
      throw new StorageError(413, 'PAYLOAD_TOO_LARGE', `二进制文件超出上限（${maxObjectBytes} 字节）`, [
        { path: 'body', reason: 'object_too_large', entityId: id }
      ])
    }

    if (mime === 'image/png') {
      const pngCheck = validatePngForStorage(bytes, maxObjectBytes)
      if (!pngCheck.ok) {
        const code = pngCheck.code === 'IMAGE_DIMENSION_EXCEEDED' ? 'IMAGE_DIMENSION_EXCEEDED' : 'INVALID_PNG'
        throw new StorageError(422, code, pngCheck.reason, [
          { path: 'body', reason: pngCheck.code.toLowerCase(), entityId: id }
        ])
      }
    }

    await fsp.mkdir(objDir, { recursive: true })
    const tmpPath = assertWithin(objDir, path.join(objDir, `.tmp-${randomUUID()}`))
    try {
      if (hooks.beforeWriteTemp) {
        await hooks.beforeWriteTemp({ kind: 'object', projectId: id, hash: expectedSha256, tmpPath, dir })
      }
      await writeTempAndSync(tmpPath, bytes)
      if (hooks.afterWriteTemp) {
        await hooks.afterWriteTemp({ kind: 'object', projectId: id, hash: expectedSha256, tmpPath, dir })
      }

      // Re-read temporary file from disk and verify SHA-256 before publishing
      const writtenBytes = await fsp.readFile(tmpPath)
      const actualSha256 = sha256Buffer(writtenBytes)
      if (actualSha256 !== expectedSha256) {
        await unlinkQuiet(tmpPath)
        throw new StorageError(422, 'HASH_MISMATCH', '二进制内容摘要与目标 SHA-256 不一致', [
          { path: 'sha256', reason: 'hash_mismatch', entityId: id }
        ], { expectedSha256, actualSha256 })
      }

      if (fs.existsSync(filePath)) {
        const existingBytes = await fsp.readFile(filePath)
        const existingHash = sha256Buffer(existingBytes)
        await unlinkQuiet(tmpPath)
        if (existingHash !== expectedSha256) {
          throw new StorageError(500, 'OBJECT_CORRUPTED', '已存在的二进制对象校验损坏，拒绝静默覆盖', [
            { path: `objects/${expectedSha256}`, reason: 'corrupted_existing_object', entityId: id }
          ])
        }
        return { id, sha256: expectedSha256, size: existingBytes.length, existed: true }
      }

      if (hooks.beforePublishObject) {
        await hooks.beforePublishObject({ projectId: id, hash: expectedSha256, tmpPath, targetPath: filePath })
      }
      try {
        await publishNoOverwrite(tmpPath, filePath)
      } catch (err) {
        if (err && err.code === 'EEXIST') {
          await unlinkQuiet(tmpPath)
          const existingBytes = await fsp.readFile(filePath)
          if (sha256Buffer(existingBytes) !== expectedSha256) {
            throw new StorageError(500, 'OBJECT_CORRUPTED', '已存在的二进制对象校验损坏', [
              { path: `objects/${expectedSha256}`, reason: 'corrupted_existing_object', entityId: id }
            ])
          }
          return { id, sha256: expectedSha256, size: existingBytes.length, existed: true }
        }
        throw err
      }

      return { id, sha256: expectedSha256, size: writtenBytes.length, existed: false }
    } catch (err) {
      if (!hooks.preserveTmpOnFailure) {
        await unlinkQuiet(tmpPath)
      }
      if (err instanceof StorageError) throw err
      throw new StorageError(500, 'IO_ERROR', '二进制对象写入失败，请检查磁盘空间与权限', [
        { path: `objects/${expectedSha256}`, reason: 'io_error', entityId: id }
      ])
    }
  }

  async function putObject(id, expectedSha256, bytesInput, contentType = 'application/octet-stream') {
    assertProjectId(id)
    return withProjectLock(id, () => putObjectUnlocked(id, expectedSha256, bytesInput, contentType))
  }

  async function getObject(id, sha256) {
    const { filePath } = assertObjectPath(id, sha256)
    if (!(await projectExists(id))) {
      throw new StorageError(404, 'PROJECT_NOT_FOUND', '工程不存在', [
        { path: 'id', reason: 'project_not_found', entityId: id }
      ])
    }
    let bytes
    try {
      bytes = await fsp.readFile(filePath)
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        throw new StorageError(404, 'OBJECT_NOT_FOUND', '找不到指定的二进制对象', [
          { path: `objects/${sha256}`, reason: 'object_not_found', entityId: id }
        ])
      }
      throw new StorageError(500, 'IO_ERROR', '读取二进制对象失败', [
        { path: `objects/${sha256}`, reason: 'io_error', entityId: id }
      ])
    }
    const actualSha256 = sha256Buffer(bytes)
    if (actualSha256 !== sha256) {
      throw new StorageError(500, 'OBJECT_CORRUPTED', '二进制对象摘要校验失败，文件可能已损坏', [
        { path: `objects/${sha256}`, reason: 'object_corrupted', entityId: id }
      ])
    }
    return {
      id,
      sha256,
      bytes,
      size: bytes.length,
      contentType: isPngMagic(bytes) ? 'image/png' : 'application/octet-stream'
    }
  }

  function isExternalOnlySource(src) {
    return Boolean(src && typeof src === 'object' && (src.storage === 'external' || src.externalOnly === true))
  }

  function collectExternalSourceRefs(doc) {
    if (!doc || doc.format !== 2 || !Array.isArray(doc.sources)) return []
    const refs = []
    for (const src of sourceRevisions(doc.sources)) {
      if (!isExternalOnlySource(src)) continue
      refs.push({
        kind: 'external_source',
        entityId: src.id,
        entityName: src.title ?? src.id,
        sourceId: src.id,
        sourceTitle: src.title ?? src.id,
        sha256: typeof src.hash === 'string' ? src.hash : null
      })
    }
    return refs
  }

  function collectReferencedObjectRefs(doc) {
    if (!doc || doc.format !== 2) return []
    const refs = []
    if (Array.isArray(doc.assets)) {
      for (const asset of doc.assets) {
        if (!asset || typeof asset !== 'object') continue
        const byHash = new Map()
        for (const field of ['sourceHash', 'currentHash']) {
          const h = asset[field]
          if (typeof h !== 'string' || !SHA256_RE.test(h)) continue
          if (!byHash.has(h)) byHash.set(h, [])
          byHash.get(h).push(field)
        }
        for (const [sha256, fields] of byHash.entries()) {
          refs.push({
            kind: 'asset',
            entityId: asset.id,
            entityName: asset.name ?? asset.id,
            assetId: asset.id,
            assetName: asset.name ?? asset.id,
            fields,
            sha256
          })
        }
      }
    }
    if (Array.isArray(doc.sources)) {
      for (const src of sourceRevisions(doc.sources)) {
        if (!src || typeof src !== 'object' || isExternalOnlySource(src)) continue
        const h = src.hash
        if (typeof h !== 'string' || !SHA256_RE.test(h)) continue
        const label = src.title ?? src.id
        refs.push({
          kind: 'source',
          entityId: src.id,
          entityName: label,
          sourceId: src.id,
          sourceTitle: label,
          assetId: src.id,
          assetName: `源文件「${label}」`,
          fields: ['hash'],
          sha256: h
        })
      }
    }
    if (Array.isArray(doc.extensions?.trash)) {
      for (const item of doc.extensions.trash) {
        if (!item || typeof item !== 'object') continue
        const byHash = new Map()
        for (const field of ['sourceHash', 'currentHash']) {
          const h = item[field]
          if (typeof h !== 'string' || !SHA256_RE.test(h)) continue
          if (!byHash.has(h)) byHash.set(h, [])
          byHash.get(h).push(field)
        }
        for (const [sha256, fields] of byHash.entries()) {
          const label = item.name ?? item.id
          refs.push({
            kind: 'trash',
            entityId: item.id,
            entityName: label,
            assetId: item.id,
            assetName: `回收站「${label}」`,
            fields,
            sha256
          })
        }
      }
    }
    if (Array.isArray(doc.extensions?.baselines)) {
      doc.extensions.baselines.forEach((b, bi) => {
        if (!b || typeof b !== 'object') return
        const bid = typeof b.id === 'string' && b.id.trim() ? b.id : `baseline_${bi}`
        const bname = typeof b.name === 'string' && b.name.trim() ? b.name : bid
        const byHash = new Map()
        const pushBaselineHash = (h, field) => {
          if (typeof h !== 'string' || !SHA256_RE.test(h)) return
          if (!byHash.has(h)) byHash.set(h, [])
          if (!byHash.get(h).includes(field)) byHash.get(h).push(field)
        }
        if (Array.isArray(b.assets)) {
          for (const ba of b.assets) {
            if (!ba || typeof ba !== 'object') continue
            pushBaselineHash(ba.sourceHash, 'sourceHash')
            pushBaselineHash(ba.currentHash, 'currentHash')
          }
        }
        if (Array.isArray(b.assetHashes)) {
          for (const h of b.assetHashes) {
            pushBaselineHash(h, 'assetHashes')
          }
        }
        for (const [sha256, fields] of byHash.entries()) {
          refs.push({
            kind: 'baseline',
            entityId: bid,
            entityName: bname,
            assetId: bid,
            assetName: `基准「${bname}」`,
            fields,
            sha256
          })
        }
      })
    }
    return refs
  }

  function formatMissingObjectsWarning(missingObjects) {
    if (!missingObjects || !missingObjects.length) return null
    const hasAsset = missingObjects.some(m => m.kind !== 'source')
    const hasSource = missingObjects.some(m => m.kind === 'source')
    const noun = hasAsset && hasSource
      ? '素材/源文件二进制文件'
      : hasSource
        ? '文字源文件二进制文件'
        : '素材二进制文件'
    const labels = missingObjects.map(m =>
      m.kind === 'source'
        ? `源文件「${m.entityName ?? m.sourceTitle ?? m.entityId}」`
        : (m.assetName ?? m.entityName ?? m.assetId)
    )
    return `缺少 ${missingObjects.length} 份${noun}：${labels.join('、')}`
  }

  async function verifyReferencedObjects(id, doc, rev = null) {
    const refs = collectReferencedObjectRefs(doc)
    if (!refs.length) return []
    const statusCache = new Map()
    const missing = []
    for (const ref of refs) {
      let check = statusCache.get(ref.sha256)
      if (!check) {
        const { filePath } = assertObjectPath(id, ref.sha256)
        try {
          const bytes = await fsp.readFile(filePath)
          check = sha256Buffer(bytes) === ref.sha256
            ? { ok: true }
            : { ok: false, reason: 'corrupted_object' }
        } catch (err) {
          check = err && err.code === 'ENOENT'
            ? { ok: false, reason: 'missing_object' }
            : { ok: false, reason: 'unreadable_object' }
        }
        statusCache.set(ref.sha256, check)
      }
      if (!check.ok) {
        missing.push({
          kind: ref.kind,
          ...(Number.isInteger(rev) ? { rev } : {}),
          entityId: ref.entityId,
          entityName: ref.entityName,
          assetId: ref.assetId,
          assetName: ref.assetName,
          ...(ref.sourceId ? { sourceId: ref.sourceId, sourceTitle: ref.sourceTitle } : {}),
          fields: ref.fields,
          sha256: ref.sha256,
          reason: check.reason
        })
      }
    }
    return missing
  }

  async function listProjects() {
    if (hooks.beforeListProjects) {
      try {
        await hooks.beforeListProjects()
      } catch (err) {
        if (err instanceof StorageError) throw err
        throw new StorageError(500, 'LIST_FAILED', '读取工程列表失败', [
          { path: 'projects', reason: 'list_failed' }
        ])
      }
    }
    let entries
    try {
      entries = await fsp.readdir(rootDir, { withFileTypes: true })
    } catch {
      throw new StorageError(500, 'IO_ERROR', '读取工程根目录失败', [
        { path: 'projects', reason: 'io_error' }
      ])
    }

    const ids = entries
      .filter(ent => ent.isDirectory() && UUID_RE.test(ent.name))
      .map(ent => ent.name)
      .sort()

    const results = []
    for (const id of ids) {
      const versions = await scanVersions(id)
      if (!versions.length) continue
      const headRev = versions[0]
      const { validVersions, damagedVersions, latestValidRev, latestValidDoc, headDoc } =
        await inspectProjectVersions(id, versions)

      const headDamaged = headDoc === null
      const refDoc = headDoc ?? latestValidDoc
      const refRev = headDoc ? headRev : latestValidRev
      const missingObjects = refDoc ? await verifyReferencedObjects(id, refDoc, refRev) : []
      const incomplete = missingObjects.length > 0
      const missingWarn = formatMissingObjectsWarning(missingObjects)

      let name
      let warning = null
      if (!headDamaged) {
        name = incomplete ? `${headDoc.name}（缺 ${missingObjects.length} 份素材）` : headDoc.name
        const parts = []
        if (damagedVersions.length) {
          parts.push(`已跳过 ${damagedVersions.length} 个损坏历史版本：${damagedVersions.map(v => 'v' + v).join('、')}`)
        }
        if (missingWarn) parts.push(missingWarn)
        warning = parts.length ? parts.join('；') : null
      } else if (latestValidDoc) {
        name = `${latestValidDoc.name}（最新 v${headRev} 损坏，可恢复 v${latestValidRev}）`
        warning = [
          `最新 v${headRev} 已损坏，已跳过坏版本，可恢复至 v${latestValidRev}`,
          missingWarn
        ].filter(Boolean).join('；')
      } else {
        name = `版本 v${headRev} 损坏，无可用历史版本`
        warning = `最新 v${headRev} 已损坏且无可用历史版本`
      }

      results.push({
        id,
        rev: headRev,
        headRev,
        latestValidRev,
        name,
        damaged: headDamaged,
        incomplete,
        missingObjects,
        warning,
        versions,
        validVersions,
        damagedVersions
      })
    }
    return results
  }

  async function readVersion(id, read) {
    assertProjectId(id)
    if (!(await projectExists(id))) {
      throw new StorageError(404, 'PROJECT_NOT_FOUND', '工程不存在', [
        { path: 'id', reason: 'project_not_found', entityId: id }
      ])
    }
    const versions = await scanVersions(id)
    if (!versions.length) {
      throw new StorageError(404, 'PROJECT_NOT_FOUND', '工程没有任何已提交版本', [
        { path: 'id', reason: 'empty_project', entityId: id }
      ])
    }

    const headRev = versions[0]
    let targetRev
    if (read === true) {
      targetRev = headRev
    } else if (Number.isInteger(read) && read >= 1) {
      if (!versions.includes(read)) {
        throw new StorageError(404, 'VERSION_NOT_FOUND', `找不到指定的版本 v${read}`, [
          { path: 'read', reason: 'version_not_found', entityId: id }
        ], { headRev, requestedRev: read, versions })
      }
      targetRev = read
    } else {
      throw new StorageError(400, 'INVALID_REVISION', '无效的历史版本号', [
        { path: 'read', reason: 'invalid_revision', entityId: id }
      ])
    }

    const { validVersions, damagedVersions, latestValidRev } = await inspectProjectVersions(id, versions)
    const loaded = await readAndParseVersion(id, targetRev)
    if (!loaded.ok) {
      throw new StorageError(
        422,
        'VERSION_CORRUPTED',
        latestValidRev
          ? `版本 v${targetRev} 文件已损坏，请从可用版本 v${latestValidRev} 恢复`
          : `版本 v${targetRev} 文件已损坏且无可用历史版本`,
        [{ path: `versions.${targetRev}`, reason: loaded.reason, entityId: id }],
        { headRev, requestedRev: targetRev, latestValidRev, versions, validVersions, damagedVersions }
      )
    }

    const missingObjects = await verifyReferencedObjects(id, loaded.data, targetRev)
    const warning = formatMissingObjectsWarning(missingObjects)

    return {
      id,
      rev: headRev,
      headRev,
      loadedRev: targetRev,
      data: loaded.data,
      versions,
      validVersions,
      damagedVersions,
      missingObjects,
      incomplete: missingObjects.length > 0,
      warning
    }
  }

  async function saveVersion({ id, rev, data, objects = [] }) {
    const isCreate = id === undefined
    if (!isCreate) assertProjectId(id)

    const checked = validateAnyDocument(data)
    if (!checked.ok) {
      throw new StorageError(422, 'INVALID_DOCUMENT', checked.message, checked.issues)
    }
    if (!Number.isInteger(rev) || rev < 0) {
      throw new StorageError(400, 'INVALID_REVISION', '无效的预期版本号', [
        { path: 'rev', reason: 'invalid_revision', entityId: id }
      ])
    }
    if (isCreate && rev !== 0) {
      throw new StorageError(409, 'CONFLICT', '新建工程的预期版本必须为 0', [
        { path: 'rev', reason: 'expected_zero_rev_on_create' }
      ], { headRev: 0, expectedRev: rev })
    }

    const projectId = isCreate ? randomUUID() : id
    const dir = assertProjectId(projectId)

    return withProjectLock(projectId, async () => {
      if (!isCreate && !(await projectExists(projectId))) {
        throw new StorageError(404, 'PROJECT_NOT_FOUND', '工程不存在，无法保存', [
          { path: 'id', reason: 'project_not_found', entityId: projectId }
        ])
      }

      const versions = isCreate ? [] : await scanVersions(projectId)
      const headRev = versions[0] ?? 0
      if (rev !== headRev) {
        throw new StorageError(
          409,
          'CONFLICT',
          '其他窗口已保存更新，请导出草稿后重新打开',
          [{ path: 'rev', reason: 'version_conflict', entityId: projectId }],
          { headRev, expectedRev: rev, versions }
        )
      }

      const nextRev = headRev + 1
      let createdDir = false
      if (isCreate) {
        await fsp.mkdir(dir, { recursive: false })
        createdDir = true
      }

      // Stage 1: Immutable binaries must be written to temp, verified by SHA-256, and published BEFORE version JSON.
      try {
        if (Array.isArray(objects) && objects.length > 0) {
          for (const obj of objects) {
            await putObjectUnlocked(
              projectId,
              obj.sha256,
              obj.bytes,
              obj.contentType ?? 'application/octet-stream'
            )
          }
        }
        // Verify ALL binary objects referenced by v2 assets and non-external sources exist and pass SHA-256 BEFORE publishing version JSON.
        const missingObjects = await verifyReferencedObjects(projectId, data, nextRev)
        if (missingObjects.length > 0) {
          throw new StorageError(
            422,
            'MISSING_REFERENCED_OBJECTS',
            `${formatMissingObjectsWarning(missingObjects)}，拒绝发布不完整版本`,
            missingObjects.map(m => ({
              path: m.kind === 'source'
                ? `sources.${m.entityId}.${m.fields[0]}`
                : m.kind === 'trash'
                  ? `extensions.trash.${m.entityId}.${m.fields[0]}`
                  : m.kind === 'baseline'
                    ? `extensions.baselines.${m.entityId}.${m.fields[0]}`
                    : `assets.${m.entityId}.${m.fields[0]}`,
              reason: m.reason,
              entityId: m.entityId,
              sha256: m.sha256
            })),
            { missingObjects }
          )
        }
      } catch (err) {
        if (createdDir) {
          await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
        }
        throw err
      }

      // Stage 2: Write version JSON to temp file, verify content digest/parse, then publish without overwriting existing files.
      const { filePath: targetPath } = assertVersionPath(projectId, nextRev)
      const tmpPath = assertWithin(dir, path.join(dir, `.tmp-v${nextRev}-${randomUUID()}`))
      const payloadText = JSON.stringify(data)
      const expectedPayloadHash = sha256Buffer(Buffer.from(payloadText, 'utf8'))

      try {
        if (hooks.beforeWriteTemp) {
          await hooks.beforeWriteTemp({ kind: 'version', projectId, rev: nextRev, tmpPath, targetPath })
        }
        await writeTempAndSync(tmpPath, payloadText)
        if (hooks.afterWriteTemp) {
          await hooks.afterWriteTemp({ kind: 'version', projectId, rev: nextRev, tmpPath, targetPath })
        }

        // Verify temporary JSON bytes digest before publishing
        const writtenBuf = await fsp.readFile(tmpPath)
        if (sha256Buffer(writtenBuf) !== expectedPayloadHash) {
          throw new StorageError(500, 'IO_ERROR', '临时版本文件摘要校验失败', [
            { path: `versions.${nextRev}`, reason: 'temp_digest_mismatch', entityId: projectId }
          ])
        }

        if (hooks.beforePublishVersion) {
          await hooks.beforePublishVersion({ projectId, rev: nextRev, tmpPath, targetPath })
        }

        await publishNoOverwrite(tmpPath, targetPath)
      } catch (err) {
        if (!hooks.preserveTmpOnFailure) {
          await unlinkQuiet(tmpPath)
        }
        if (createdDir) {
          await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
        }
        if (err && err.code === 'EEXIST') {
          throw new StorageError(
            409,
            'CONFLICT',
            '目标版本文件已存在，拒绝覆盖',
            [{ path: 'rev', reason: 'target_version_exists', entityId: projectId }],
            { headRev: nextRev, expectedRev: rev }
          )
        }
        if (err instanceof StorageError) throw err
        throw new StorageError(500, 'IO_ERROR', '读写失败，请检查工程文件与磁盘空间', [
          { path: `versions.${nextRev}`, reason: 'io_error', entityId: projectId }
        ])
      }

      const nextVersions = [nextRev, ...versions]
      const { validVersions, damagedVersions } = await inspectProjectVersions(projectId, nextVersions)
      return {
        id: projectId,
        rev: nextRev,
        headRev: nextRev,
        loadedRev: nextRev,
        data,
        versions: nextVersions,
        validVersions,
        damagedVersions,
        missingObjects: [],
        incomplete: false,
        warning: null
      }
    })
  }

  async function listDiskObjectHashes(id) {
    const dir = assertProjectId(id)
    const objDir = assertWithin(dir, path.join(dir, 'objects'))
    let entries
    try {
      entries = await fsp.readdir(objDir, { withFileTypes: true })
    } catch (err) {
      if (err && err.code === 'ENOENT') return []
      throw err
    }
    return entries
      .filter(ent => ent.isFile() && SHA256_RE.test(ent.name))
      .map(ent => ent.name)
      .sort()
  }

  async function scanProjectObjectRetentionUnlocked(id, options = {}) {
    if (!(await projectExists(id))) {
      throw new StorageError(404, 'PROJECT_NOT_FOUND', '工程不存在', [
        { path: 'id', reason: 'project_not_found', entityId: id }
      ])
    }

    const versions = await scanVersions(id)
    const validVersions = []
    const damagedVersions = []
    const historyDocs = []

    for (const rev of versions) {
      const res = await readAndParseVersion(id, rev)
      if (res.ok) {
        validVersions.push(rev)
        historyDocs.push({ rev, doc: res.data })
      } else {
        damagedVersions.push(rev)
      }
    }

    const incompleteReasons = []
    if (damagedVersions.length > 0) {
      incompleteReasons.push(
        `存在 ${damagedVersions.length} 个损坏或不可读历史版本（${damagedVersions.map(v => `v${v}`).join('、')}）`
      )
    }
    if (options.scopeComplete === false) {
      incompleteReasons.push('调用方标记扫描范围不完整')
    }
    if (options.exportScopeComplete === false) {
      incompleteReasons.push('存在进行中的导出任务或无法确认导出占用')
    }

    let validDraftDoc = null
    const hasDraftDoc = options.draftDoc !== undefined && options.draftDoc !== null
    if (options.draftChecked === false) {
      incompleteReasons.push('未确认当前草稿引用')
    } else if (hasDraftDoc) {
      const checkedDraft = validateAnyDocument(options.draftDoc)
      if (!checkedDraft.ok) {
        incompleteReasons.push('当前草稿校验失败，无法确认草稿引用')
      } else {
        validDraftDoc = options.draftDoc
      }
    } else if (options.draftChecked !== true) {
      incompleteReasons.push('未提供或未确认当前工作区草稿')
    }

    let activeExportHashes = []
    if (options.activeExportHashes !== undefined) {
      if (!Array.isArray(options.activeExportHashes)) {
        incompleteReasons.push('导出任务占用列表格式无效')
      } else {
        activeExportHashes = options.activeExportHashes
      }
    }

    const diskHashes = await listDiskObjectHashes(id)
    const report = findUnusedSpriteSheets({
      diskHashes,
      historyDocs,
      draftDoc: validDraftDoc,
      activeExportHashes,
      scanComplete: incompleteReasons.length === 0,
      incompleteReasons
    })

    const scanToken = sha256Buffer(
      Buffer.from(
        JSON.stringify({
          projectId: id,
          versions,
          damagedVersions,
          diskHashes: report.diskHashes,
          heldHashes: report.heldHashes,
          unusedHashes: report.unusedHashes,
          scanComplete: report.scanComplete
        }),
        'utf8'
      )
    )

    return {
      projectId: id,
      headRev: versions[0] ?? 0,
      versions,
      validVersions,
      damagedVersions,
      scanToken,
      ...report
    }
  }

  async function scanProjectObjectRetention(id, options = {}) {
    assertProjectId(id)
    return withProjectLock(id, () => scanProjectObjectRetentionUnlocked(id, options))
  }

  async function purgeUnusedObjects(id, options = {}) {
    assertProjectId(id)
    if (!Array.isArray(options.hashes) || options.hashes.length === 0) {
      throw new StorageError(400, 'INVALID_HASH_LIST', '请提供至少一个待清理对象摘要', [
        { path: 'hashes', reason: 'empty_hash_list', entityId: id }
      ])
    }
    const requestedHashes = []
    const seen = new Set()
    for (const h of options.hashes) {
      if (typeof h !== 'string' || !SHA256_RE.test(h)) {
        throw new StorageError(400, 'INVALID_HASH', '待清理对象摘要格式无效', [
          { path: 'hashes', reason: 'invalid_sha256', entityId: id }
        ])
      }
      if (!seen.has(h)) {
        seen.add(h)
        requestedHashes.push(h)
      }
    }

    return withProjectLock(id, async () => {
      // Mandatory fresh re-scan across all disk versions, trash, baselines, draft, and active export tasks
      const fresh = await scanProjectObjectRetentionUnlocked(id, options)
      if (!fresh.permanentCleanupEnabled) {
        throw new StorageError(
          409,
          'PERMANENT_CLEANUP_DISABLED',
          fresh.permanentCleanupReason,
          [{ path: 'gc', reason: 'permanent_cleanup_disabled', entityId: id }],
          {
            scanComplete: fresh.scanComplete,
            permanentCleanupEnabled: false,
            incompleteReasons: fresh.incompleteReasons,
            damagedVersions: fresh.damagedVersions
          }
        )
      }

      if (typeof options.scanToken !== 'string' || !SHA256_RE.test(options.scanToken)) {
        throw new StorageError(400, 'MISSING_SCAN_TOKEN', '清理前必须提供扫描令牌以执行重查', [
          { path: 'scanToken', reason: 'missing_scan_token', entityId: id }
        ])
      }

      const newlyHeld = requestedHashes.filter(
        h => Array.isArray(fresh.heldByHash[h]) && fresh.heldByHash[h].length > 0
      )
      if (newlyHeld.length > 0) {
        throw new StorageError(
          409,
          'OBJECT_STILL_HELD',
          '清理前重查发现对象仍被历史版本、基准、回收站、草稿或导出任务持有，已中止清理',
          newlyHeld.map(h => ({ path: `objects/${h}`, reason: 'object_still_held', sha256: h })),
          {
            newlyHeld,
            heldByHash: fresh.heldByHash,
            scanToken: fresh.scanToken
          }
        )
      }

      if (options.scanToken !== fresh.scanToken) {
        throw new StorageError(
          409,
          'RECHECK_FAILED_REFERENCES_CHANGED',
          '清理前重查发现工程引用或对象集已变化，已中止清理，请重新扫描',
          [{ path: 'scanToken', reason: 'scan_token_mismatch', entityId: id }],
          {
            expectedScanToken: options.scanToken,
            actualScanToken: fresh.scanToken
          }
        )
      }

      const unusedSet = new Set(fresh.unusedHashes)
      const notUnused = requestedHashes.filter(h => !unusedSet.has(h))
      if (notUnused.length > 0) {
        throw new StorageError(
          409,
          'OBJECT_NOT_UNUSED',
          '目标对象不在当前可清理集合中，已中止清理',
          notUnused.map(h => ({ path: `objects/${h}`, reason: 'object_not_unused', sha256: h })),
          { notUnused }
        )
      }

      const deletedHashes = []
      for (const h of requestedHashes) {
        const { filePath } = assertObjectPath(id, h)
        await fsp.unlink(filePath)
        deletedHashes.push(h)
      }

      return {
        ok: true,
        projectId: id,
        deletedHashes,
        remainingDiskCount: Math.max(0, fresh.diskHashes.length - deletedHashes.length)
      }
    })
  }

  return {
    rootDir,
    listProjects,
    readVersion,
    saveVersion,
    putObject,
    getObject,
    scanVersions,
    verifyReferencedObjects,
    collectReferencedObjectRefs,
    collectExternalSourceRefs,
    listDiskObjectHashes,
    scanProjectObjectRetention,
    purgeUnusedObjects
  }
}
