import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import JSZip from 'jszip'
import {
  UUID_RE,
  SHA256_RE,
  StorageError,
  sha256Buffer
} from './repository.js'
import { valid as validV1 } from '../../model.js'
import { validateDocument as validateV2, sourceRevisions } from '../core/schema.js'
import { collectDocumentHeldHashes } from '../core/references.js'

export const BACKUP_FORMAT = 'packforge-backup/1'
export const DEFAULT_MAX_BACKUP_ZIP_BYTES = 64 * 1024 * 1024
export const DEFAULT_MAX_UNCOMPRESSED_BYTES = 128 * 1024 * 1024
export const DEFAULT_MAX_ENTRY_BYTES = 32 * 1024 * 1024
export const DEFAULT_MAX_ZIP_ENTRIES = 1000

const EOCD_SIG = 0x06054b50
const CD_SIG = 0x02014b50
const LFH_SIG = 0x04034b50
const UNIX_FILE_TYPE_MASK = 0o170000
const UNIX_SYMLINK_TYPE = 0o120000

const HISTORY_PATH_RE = /^history\/([1-9]\d*)\.json$/
const OBJECT_PATH_RE = /^objects\/([a-f0-9]{64})$/

function validateAnyDoc(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, message: '工程内容必须是对象', issues: [{ path: '$', reason: 'document_must_be_object' }] }
  }
  if (data.format === 1) {
    if (!validV1(data)) {
      return { ok: false, message: 'v1 工程校验失败', issues: [{ path: '$', reason: 'invalid_v1_document' }] }
    }
    return { ok: true, format: 1 }
  }
  if (data.format === 2) {
    const res = validateV2(data)
    if (!res.ok) {
      return { ok: false, message: 'v2 工程结构校验失败', issues: res.issues }
    }
    return { ok: true, format: 2 }
  }
  return { ok: false, message: '不支持的工程格式版本', issues: [{ path: 'format', reason: 'unsupported_format' }] }
}

function validateZipEntryPath(rawName) {
  if (typeof rawName !== 'string' || rawName.length === 0) {
    return { ok: false, code: 'ZIP_INVALID_PATH', reason: 'empty_entry_name', message: 'ZIP 条目路径不能为空' }
  }
  if (/[\x00-\x1f]/.test(rawName)) {
    return { ok: false, code: 'ZIP_INVALID_PATH', reason: 'control_char_in_path', message: `ZIP 条目路径包含非法控制字符：${rawName}` }
  }
  if (rawName.includes('\\')) {
    return { ok: false, code: 'ZIP_INVALID_PATH', reason: 'backslash_forbidden', message: `ZIP 条目禁止使用反斜杠：${rawName}` }
  }
  if (rawName.startsWith('/')) {
    return { ok: false, code: 'ZIP_INVALID_PATH', reason: 'absolute_path_forbidden', message: `ZIP 条目禁止使用绝对路径：${rawName}` }
  }
  if (/^[A-Za-z]:/.test(rawName)) {
    return { ok: false, code: 'ZIP_INVALID_PATH', reason: 'drive_letter_forbidden', message: `ZIP 条目禁止包含盘符：${rawName}` }
  }
  const isDir = rawName.endsWith('/')
  const trimmed = isDir ? rawName.slice(0, -1) : rawName
  if (!trimmed) {
    return { ok: false, code: 'ZIP_INVALID_PATH', reason: 'empty_path_segment', message: 'ZIP 条目路径包含空段' }
  }
  const segments = trimmed.split('/')
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..') {
      return { ok: false, code: 'ZIP_INVALID_PATH', reason: 'unsafe_path_segment', message: `ZIP 条目包含非法路径段（空段、. 或 ..）：${rawName}` }
    }
    if (seg.includes(':')) {
      return { ok: false, code: 'ZIP_INVALID_PATH', reason: 'colon_in_segment', message: `ZIP 条目包含非法冒号：${rawName}` }
    }
  }
  return { ok: true, isDir, cleanPath: trimmed }
}

function findEocdOffset(buf) {
  const minOffset = Math.max(0, buf.length - 65557)
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      const commentLen = buf.readUInt16LE(i + 20)
      if (i + 22 + commentLen === buf.length) return i
    }
  }
  return -1
}

/**
 * Inspect raw ZIP Central Directory BEFORE JSZip parses/collapses duplicate names.
 * Enforces path rules, duplicate detection, case/NFC collision detection,
 * Unix symlink rejection, entry count and declared uncompressed size bounds.
 */
export function scanZipCentralDirectory(buf, limits = {}) {
  const maxEntries = limits.maxEntries ?? DEFAULT_MAX_ZIP_ENTRIES
  const maxEntryBytes = limits.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES
  const maxUncompressedBytes = limits.maxUncompressedBytes ?? DEFAULT_MAX_UNCOMPRESSED_BYTES

  if (!Buffer.isBuffer(buf) || buf.length < 22) {
    throw new StorageError(422, 'INVALID_ZIP', '文件不是有效的 ZIP 压缩包', [
      { path: '$', reason: 'zip_too_short' }
    ])
  }

  const eocdOffset = findEocdOffset(buf)
  if (eocdOffset < 0) {
    throw new StorageError(422, 'INVALID_ZIP', 'ZIP 目录结构损坏或文件被截断', [
      { path: '$', reason: 'missing_eocd' }
    ])
  }

  const diskNum = buf.readUInt16LE(eocdOffset + 4)
  const cdDisk = buf.readUInt16LE(eocdOffset + 6)
  const entryCount = buf.readUInt16LE(eocdOffset + 10)
  const cdSize = buf.readUInt32LE(eocdOffset + 12)
  const cdOffset = buf.readUInt32LE(eocdOffset + 16)

  if (diskNum !== 0 || cdDisk !== 0) {
    throw new StorageError(422, 'INVALID_ZIP', '不支持分卷 ZIP 压缩包', [
      { path: '$', reason: 'multidisk_zip_unsupported' }
    ])
  }
  if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new StorageError(422, 'INVALID_ZIP', '不支持 ZIP64 压缩包', [
      { path: '$', reason: 'zip64_unsupported' }
    ])
  }
  if (entryCount > maxEntries) {
    throw new StorageError(422, 'ZIP_TOO_MANY_ENTRIES', `ZIP 条目数量超出上限（${maxEntries}）`, [
      { path: '$', reason: 'zip_too_many_entries' }
    ])
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new StorageError(422, 'INVALID_ZIP', 'ZIP 中央目录边界越界或已损坏', [
      { path: '$', reason: 'cd_out_of_bounds' }
    ])
  }

  const entries = []
  const seenExact = new Set()
  const seenNormalized = new Map()
  let declaredTotalUncompressed = 0
  let pos = cdOffset

  for (let i = 0; i < entryCount; i++) {
    if (pos + 46 > cdOffset + cdSize) {
      throw new StorageError(422, 'INVALID_ZIP', 'ZIP 中央目录条目截断', [
        { path: '$', reason: 'cd_entry_truncated' }
      ])
    }
    if (buf.readUInt32LE(pos) !== CD_SIG) {
      throw new StorageError(422, 'INVALID_ZIP', 'ZIP 中央目录签名无效', [
        { path: '$', reason: 'invalid_cd_signature' }
      ])
    }
    const flags = buf.readUInt16LE(pos + 8)
    const compressedSize = buf.readUInt32LE(pos + 20)
    const uncompressedSize = buf.readUInt32LE(pos + 24)
    const nameLen = buf.readUInt16LE(pos + 28)
    const extraLen = buf.readUInt16LE(pos + 30)
    const commentLen = buf.readUInt16LE(pos + 32)
    const extAttr = buf.readUInt32LE(pos + 38)
    const localHeaderOffset = buf.readUInt32LE(pos + 42)

    const nextPos = pos + 46 + nameLen + extraLen + commentLen
    if (nextPos > cdOffset + cdSize) {
      throw new StorageError(422, 'INVALID_ZIP', 'ZIP 条目元信息越界', [
        { path: '$', reason: 'cd_entry_overflow' }
      ])
    }

    if (localHeaderOffset + 30 > cdOffset || buf.readUInt32LE(localHeaderOffset) !== LFH_SIG) {
      throw new StorageError(422, 'INVALID_ZIP', 'ZIP 本地文件头损坏或越界', [
        { path: '$', reason: 'invalid_local_header' }
      ])
    }

    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8')

    // Encrypted entry check
    if (flags & 0x01) {
      throw new StorageError(422, 'ZIP_ENCRYPTED_UNSUPPORTED', `不支持加密 ZIP 条目：${name}`, [
        { path: name, reason: 'encrypted_entry' }
      ])
    }

    // Unix symlink check in external file attributes upper 16 bits
    const unixMode = (extAttr >>> 16) & UNIX_FILE_TYPE_MASK
    if (unixMode === UNIX_SYMLINK_TYPE) {
      throw new StorageError(422, 'ZIP_SYMLINK_FORBIDDEN', `ZIP 禁止包含符号链接条目：${name}`, [
        { path: name, reason: 'symlink_forbidden' }
      ])
    }

    const pathCheck = validateZipEntryPath(name)
    if (!pathCheck.ok) {
      throw new StorageError(422, pathCheck.code, pathCheck.message, [
        { path: name, reason: pathCheck.reason }
      ])
    }

    if (seenExact.has(name)) {
      throw new StorageError(422, 'ZIP_DUPLICATE_ENTRY', `ZIP 存在重复条目：${name}`, [
        { path: name, reason: 'duplicate_entry' }
      ])
    }
    seenExact.add(name)

    const normKey = pathCheck.cleanPath.normalize('NFC').toLowerCase()
    const prevName = seenNormalized.get(normKey)
    if (prevName !== undefined) {
      throw new StorageError(
        422,
        'ZIP_PATH_COLLISION',
        `ZIP 条目存在大小写或规范化重名冲突：${prevName} 与 ${name}`,
        [{ path: name, reason: 'path_collision' }]
      )
    }
    seenNormalized.set(normKey, name)

    if (uncompressedSize > maxEntryBytes) {
      throw new StorageError(
        413,
        'ZIP_ENTRY_TOO_LARGE',
        `ZIP 单文件解压后超出上限（${maxEntryBytes} 字节）：${name}`,
        [{ path: name, reason: 'entry_too_large' }]
      )
    }
    declaredTotalUncompressed += uncompressedSize
    if (declaredTotalUncompressed > maxUncompressedBytes) {
      throw new StorageError(
        413,
        'ZIP_UNCOMPRESSED_TOO_LARGE',
        `ZIP 解压总大小超出上限（${maxUncompressedBytes} 字节）`,
        [{ path: name, reason: 'uncompressed_total_too_large' }]
      )
    }

    entries.push({
      name,
      cleanPath: pathCheck.cleanPath,
      isDir: pathCheck.isDir,
      compressedSize,
      uncompressedSize
    })
    pos = nextPos
  }

  return { entries, declaredTotalUncompressed }
}

function isExternalOnlySource(src) {
  return Boolean(src && typeof src === 'object' && (src.storage === 'external' || src.externalOnly === true))
}

function collectExternalSources(doc) {
  if (!doc || doc.format !== 2 || !Array.isArray(doc.sources)) return []
  return sourceRevisions(doc.sources).filter(isExternalOnlySource)
}

function collectRequiredObjectRefs(doc) {
  if (!doc || doc.format !== 2) return []
  const refs = []
  for (const held of collectDocumentHeldHashes(doc)) {
    if (held.kind !== 'baseline') continue
    refs.push({
      kind: held.kind, entityId: held.entityId, entityName: held.label,
      assetId: held.entityId, assetName: held.label,
      fields: [held.path.split('/').at(-1)], sha256: held.sha256
    })
  }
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
      const title = src.title ?? src.id
      refs.push({
        kind: 'source',
        entityId: src.id,
        entityName: title,
        sourceId: src.id,
        sourceTitle: title,
        assetId: src.id,
        assetName: `源文件「${title}」`,
        fields: ['hash'],
        sha256: h
      })
    }
  }
  return refs
}

function formatMissingReportMessage(missingObjects, actionLabel) {
  const detail = missingObjects
    .map(m => `v${m.rev ?? '?'} ${m.kind === 'source' ? '源文件' : '素材'}「${m.entityName ?? m.assetName ?? m.entityId}」`)
    .join('、')
  return `缺少 ${missingObjects.length} 处引用的二进制对象（${detail}），${actionLabel}`
}

/**
 * Export an independent, verifiable project backup ZIP (`packforge-backup/1`).
 * Includes current project.json, all required referenced binary objects (assets + non-external sources)
 * across the exported document and every selected history revision, and optional history (`history/<rev>.json`).
 */
export async function exportProjectBackup(repo, projectId, options = {}) {
  const includeHistory = options.includeHistory !== false
  const targetRead = options.rev ?? true

  const loaded = await repo.readVersion(projectId, targetRead)

  const selectedRevs = [{ rev: loaded.loadedRev, doc: loaded.data, isCurrent: true }]
  const historyEntries = []
  if (includeHistory) {
    const sortedValid = [...(loaded.validVersions || [])]
      .filter(r => r <= loaded.loadedRev)
      .sort((a, b) => a - b)
    for (const rev of sortedValid) {
      const hist = rev === loaded.loadedRev ? loaded : await repo.readVersion(projectId, rev)
      historyEntries.push({ rev, doc: hist.data })
      if (rev !== loaded.loadedRev) {
        selectedRevs.push({ rev, doc: hist.data, isCurrent: false })
      }
    }
  }

  // Strictly verify EVERY required asset and non-external source object across current doc + selected history
  const objectBytesMap = new Map()
  const objectStatusCache = new Map()
  const missingObjects = []
  const seenMissingKeys = new Set()

  for (const item of selectedRevs) {
    for (const ref of collectRequiredObjectRefs(item.doc)) {
      let status = objectStatusCache.get(ref.sha256)
      if (!status) {
        try {
          const obj = await repo.getObject(projectId, ref.sha256)
          objectBytesMap.set(ref.sha256, obj.bytes)
          status = { ok: true }
        } catch (err) {
          if (err instanceof StorageError && (err.code === 'OBJECT_NOT_FOUND' || err.code === 'OBJECT_CORRUPTED')) {
            status = {
              ok: false,
              reason: err.code === 'OBJECT_CORRUPTED' ? 'corrupted_object' : 'missing_object'
            }
          } else {
            throw err
          }
        }
        objectStatusCache.set(ref.sha256, status)
      }
      if (!status.ok) {
        const dedupeKey = `${item.rev}:${ref.kind}:${ref.entityId}:${ref.sha256}`
        if (!seenMissingKeys.has(dedupeKey)) {
          seenMissingKeys.add(dedupeKey)
          missingObjects.push({
            rev: item.rev,
            kind: ref.kind,
            entityId: ref.entityId,
            entityName: ref.entityName,
            assetId: ref.assetId,
            assetName: ref.assetName,
            ...(ref.sourceId ? { sourceId: ref.sourceId, sourceTitle: ref.sourceTitle } : {}),
            fields: ref.fields,
            sha256: ref.sha256,
            reason: status.reason
          })
        }
      }
    }
  }

  if (missingObjects.length > 0) {
    throw new StorageError(
      422,
      'MISSING_REFERENCED_OBJECTS',
      formatMissingReportMessage(missingObjects, '禁止导出不完整备份'),
      missingObjects.map(m => ({
        path: `v${m.rev}.${m.kind === 'source' ? 'sources' : m.kind === 'baseline' ? 'extensions.baselines' : 'assets'}.${m.entityId}.${m.fields[0]}`,
        reason: m.reason,
        entityId: m.entityId,
        rev: m.rev,
        sha256: m.sha256
      })),
      { missingObjects }
    )
  }

  const zip = new JSZip()
  const manifestFiles = []

  const addFile = (relPath, dataBuf) => {
    const buf = Buffer.isBuffer(dataBuf) ? dataBuf : Buffer.from(dataBuf, 'utf8')
    zip.file(relPath, buf, { binary: true })
    manifestFiles.push({
      path: relPath,
      size: buf.length,
      sha256: sha256Buffer(buf)
    })
  }

  // 1. Current document (`project.json`)
  const projectJsonBuf = Buffer.from(JSON.stringify(loaded.data, null, 2) + '\n', 'utf8')
  addFile('project.json', projectJsonBuf)

  // 2. Deduplicated binary objects (`objects/<sha256>`)
  for (const [sha256, bytes] of objectBytesMap.entries()) {
    addFile(`objects/${sha256}`, bytes)
  }

  // 3. Optional history revisions (`history/<rev>.json`)
  const historyRevs = []
  for (const entry of historyEntries) {
    const histBuf = Buffer.from(JSON.stringify(entry.doc, null, 2) + '\n', 'utf8')
    addFile(`history/${entry.rev}.json`, histBuf)
    historyRevs.push(entry.rev)
  }

  manifestFiles.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))

  const allSourcesCount = loaded.data.format === 2 && Array.isArray(loaded.data.sources) ? loaded.data.sources.length : 0
  const externalSourceCount = collectExternalSources(loaded.data).length
  const bundledSourceCount = allSourcesCount - externalSourceCount

  const backupMeta = {
    format: BACKUP_FORMAT,
    createdAt: new Date().toISOString(),
    sourceProjectId: projectId,
    sourceRev: loaded.loadedRev,
    sourceFormat: loaded.data.format,
    name: loaded.data.name,
    includeHistory: historyRevs.length > 0,
    historyRevs,
    objectCount: objectBytesMap.size,
    sourceCount: allSourcesCount,
    bundledSourceCount,
    externalSourceCount,
    files: manifestFiles
  }

  zip.file('backup.json', Buffer.from(JSON.stringify(backupMeta, null, 2) + '\n', 'utf8'), { binary: true })

  const zipBuffer = await zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 }
  })

  return {
    zipBuffer,
    meta: backupMeta,
    filename: `packforge-backup-v${loaded.loadedRev}.zip`
  }
}

/**
 * Validate and inspect a backup ZIP without mutating any project directory.
 * Rejects release packs, malformed archives, hash mismatches, and ZIP path/size attacks.
 */
export async function inspectBackupZip(zipInput, limits = {}) {
  const maxZipBytes = limits.maxZipBytes ?? DEFAULT_MAX_BACKUP_ZIP_BYTES
  const maxEntryBytes = limits.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES
  const maxUncompressedBytes = limits.maxUncompressedBytes ?? DEFAULT_MAX_UNCOMPRESSED_BYTES

  const zipBuffer = Buffer.isBuffer(zipInput)
    ? zipInput
    : zipInput instanceof Uint8Array
      ? Buffer.from(zipInput.buffer, zipInput.byteOffset, zipInput.byteLength)
      : null

  if (!zipBuffer || zipBuffer.length === 0) {
    throw new StorageError(400, 'EMPTY_BACKUP', '备份文件内容不能为空', [
      { path: 'body', reason: 'empty_backup' }
    ])
  }
  if (zipBuffer.length > maxZipBytes) {
    throw new StorageError(413, 'PAYLOAD_TOO_LARGE', `备份文件大小超出上限（${maxZipBytes} 字节）`, [
      { path: 'body', reason: 'backup_too_large' }
    ])
  }

  // Step 1: Raw Central Directory security scan BEFORE JSZip collapses entries
  const cdScan = scanZipCentralDirectory(zipBuffer, limits)
  const fileEntries = cdScan.entries.filter(e => !e.isDir)

  // Step 2: Load with JSZip
  let zip
  try {
    zip = await JSZip.loadAsync(zipBuffer)
  } catch {
    throw new StorageError(422, 'INVALID_ZIP', '无法解析 ZIP 压缩包，文件可能已损坏', [
      { path: '$', reason: 'jszip_load_failed' }
    ])
  }

  const fileNames = new Set(fileEntries.map(e => e.name))

  // Helper: read entry with actual decompressed size enforcement (guards against spoofed CD headers)
  let actualTotalUncompressed = 0
  const readEntryBytes = async name => {
    const entry = zip.file(name)
    if (!entry) {
      throw new StorageError(422, 'BACKUP_FILE_MISSING', `备份包缺少文件：${name}`, [
        { path: name, reason: 'missing_file' }
      ])
    }
    let bytes
    try {
      bytes = await entry.async('nodebuffer')
    } catch {
      throw new StorageError(422, 'INVALID_ZIP', `备份包条目解压失败，文件可能已损坏：${name}`, [
        { path: name, reason: 'inflate_failed' }
      ])
    }
    if (bytes.length > maxEntryBytes) {
      throw new StorageError(413, 'ZIP_ENTRY_TOO_LARGE', `ZIP 单文件实际解压大小超出上限：${name}`, [
        { path: name, reason: 'actual_entry_too_large' }
      ])
    }
    actualTotalUncompressed += bytes.length
    if (actualTotalUncompressed > maxUncompressedBytes) {
      throw new StorageError(413, 'ZIP_UNCOMPRESSED_TOO_LARGE', 'ZIP 实际解压总大小超出上限', [
        { path: name, reason: 'actual_uncompressed_total_too_large' }
      ])
    }
    return bytes
  }

  // Step 3: Explicitly reject release packs (`manifest.json` / `packforge-resource/*`)
  if (fileNames.has('manifest.json')) {
    let isRelease = false
    try {
      const mBytes = await readEntryBytes('manifest.json')
      const manifest = JSON.parse(mBytes.toString('utf8'))
      if (manifest && typeof manifest.format === 'string' && manifest.format.startsWith('packforge-resource/')) {
        isRelease = true
      }
    } catch {
      // Even unreadable manifest.json in root is not a valid backup
    }
    throw new StorageError(
      422,
      'RELEASE_PACK_NOT_RESTORABLE',
      isRelease
        ? '禁止将发行资源包 ZIP 当作可恢复工程导入，请选择工程备份 ZIP'
        : '检测到发行清单 manifest.json，该 ZIP 不是可恢复的工程备份包',
      [{ path: 'manifest.json', reason: 'release_pack_not_restorable' }]
    )
  }

  if (!fileNames.has('backup.json')) {
    throw new StorageError(422, 'INVALID_BACKUP', '备份包缺少 backup.json，不是有效的工程备份', [
      { path: 'backup.json', reason: 'missing_backup_manifest' }
    ])
  }

  const backupJsonBuf = await readEntryBytes('backup.json')
  let meta
  try {
    meta = JSON.parse(backupJsonBuf.toString('utf8'))
  } catch {
    throw new StorageError(422, 'INVALID_BACKUP', 'backup.json 不是有效的 JSON', [
      { path: 'backup.json', reason: 'invalid_json' }
    ])
  }

  if (!meta || typeof meta !== 'object' || Array.isArray(meta) || meta.format !== BACKUP_FORMAT) {
    throw new StorageError(422, 'UNSUPPORTED_BACKUP_FORMAT', `不支持的工程备份格式：${meta?.format ?? '未知'}`, [
      { path: 'backup.json', reason: 'unsupported_backup_format' }
    ])
  }
  if (!Number.isInteger(meta.sourceRev) || meta.sourceRev < 1) {
    throw new StorageError(422, 'INVALID_BACKUP', 'backup.json 缺少合法来源版本号 sourceRev', [
      { path: 'backup.json', reason: 'invalid_source_rev' }
    ])
  }
  if (meta.sourceFormat !== 1 && meta.sourceFormat !== 2) {
    throw new StorageError(422, 'INVALID_BACKUP', 'backup.json 的 sourceFormat 必须是 1 或 2', [
      { path: 'backup.json', reason: 'invalid_source_format' }
    ])
  }
  if (typeof meta.name !== 'string' || !meta.name.trim()) {
    throw new StorageError(422, 'INVALID_BACKUP', 'backup.json 缺少工程名称', [
      { path: 'backup.json', reason: 'invalid_name' }
    ])
  }
  if (!Array.isArray(meta.files) || meta.files.length === 0) {
    throw new StorageError(422, 'INVALID_BACKUP', 'backup.json 缺少文件清单 files', [
      { path: 'backup.json', reason: 'missing_files_list' }
    ])
  }

  // Step 4: Cross-check declared files vs actual archive entries
  const declaredByPath = new Map()
  for (const item of meta.files) {
    if (
      !item ||
      typeof item !== 'object' ||
      typeof item.path !== 'string' ||
      !Number.isInteger(item.size) ||
      item.size < 0 ||
      typeof item.sha256 !== 'string' ||
      !SHA256_RE.test(item.sha256)
    ) {
      throw new StorageError(422, 'INVALID_BACKUP', 'backup.json 文件清单项格式无效', [
        { path: String(item?.path ?? 'backup.json'), reason: 'invalid_manifest_entry' }
      ])
    }
    const allowed =
      item.path === 'project.json' ||
      OBJECT_PATH_RE.test(item.path) ||
      HISTORY_PATH_RE.test(item.path)
    if (!allowed) {
      throw new StorageError(422, 'BACKUP_UNEXPECTED_FILE', `备份包包含未允许的文件路径：${item.path}`, [
        { path: item.path, reason: 'unexpected_backup_file' }
      ])
    }
    if (declaredByPath.has(item.path)) {
      throw new StorageError(422, 'INVALID_BACKUP', `backup.json 清单存在重复路径：${item.path}`, [
        { path: item.path, reason: 'duplicate_manifest_entry' }
      ])
    }
    declaredByPath.set(item.path, item)
  }

  if (!declaredByPath.has('project.json')) {
    throw new StorageError(422, 'BACKUP_FILE_MISSING', '备份包清单缺少 project.json', [
      { path: 'project.json', reason: 'missing_project_json' }
    ])
  }

  for (const actualName of fileNames) {
    if (actualName === 'backup.json') continue
    if (!declaredByPath.has(actualName)) {
      throw new StorageError(422, 'BACKUP_EXTRA_FILE', `备份包包含未在清单登记的额外文件：${actualName}`, [
        { path: actualName, reason: 'undeclared_extra_file' }
      ])
    }
  }

  // Step 5: Read & verify SHA-256 + byte length of every declared file
  let projectDoc = null
  let projectBytes = null
  const objects = new Map()
  const historyDocs = new Map()

  for (const [relPath, entry] of declaredByPath.entries()) {
    if (!fileNames.has(relPath)) {
      throw new StorageError(422, 'BACKUP_FILE_MISSING', `备份包缺少清单声明的文件：${relPath}`, [
        { path: relPath, reason: 'missing_declared_file' }
      ])
    }
    const bytes = await readEntryBytes(relPath)
    if (bytes.length !== entry.size) {
      throw new StorageError(
        422,
        'BACKUP_SIZE_MISMATCH',
        `备份文件大小不匹配：${relPath}（期望 ${entry.size}，实际 ${bytes.length}）`,
        [{ path: relPath, reason: 'size_mismatch' }]
      )
    }
    const actualSha = sha256Buffer(bytes)
    if (actualSha !== entry.sha256) {
      throw new StorageError(
        422,
        'BACKUP_HASH_MISMATCH',
        `备份文件 SHA-256 校验失败，内容可能被篡改或损坏：${relPath}`,
        [{ path: relPath, reason: 'sha256_mismatch' }]
      )
    }

    if (relPath === 'project.json') {
      let parsed
      try {
        parsed = JSON.parse(bytes.toString('utf8'))
      } catch {
        throw new StorageError(422, 'INVALID_DOCUMENT', '备份中的 project.json 不是有效 JSON', [
          { path: 'project.json', reason: 'invalid_json' }
        ])
      }
      const checked = validateAnyDoc(parsed)
      if (!checked.ok) {
        throw new StorageError(422, 'INVALID_DOCUMENT', `备份中的 project.json 校验失败：${checked.message}`, checked.issues)
      }
      if (parsed.format !== meta.sourceFormat) {
        throw new StorageError(422, 'INVALID_BACKUP', 'backup.json 的 sourceFormat 与 project.json 不一致', [
          { path: 'project.json', reason: 'source_format_mismatch' }
        ])
      }
      projectDoc = parsed
      projectBytes = bytes
      continue
    }

    const objMatch = OBJECT_PATH_RE.exec(relPath)
    if (objMatch) {
      const expectedHash = objMatch[1]
      if (actualSha !== expectedHash) {
        throw new StorageError(
          422,
          'BACKUP_HASH_MISMATCH',
          `对象文件内容与路径摘要不一致：${relPath}`,
          [{ path: relPath, reason: 'object_path_hash_mismatch' }]
        )
      }
      objects.set(expectedHash, bytes)
      continue
    }

    const histMatch = HISTORY_PATH_RE.exec(relPath)
    if (histMatch) {
      const rev = Number(histMatch[1])
      let parsed
      try {
        parsed = JSON.parse(bytes.toString('utf8'))
      } catch {
        throw new StorageError(422, 'INVALID_DOCUMENT', `备份中的历史版本 ${relPath} 不是有效 JSON`, [
          { path: relPath, reason: 'invalid_json' }
        ])
      }
      const checked = validateAnyDoc(parsed)
      if (!checked.ok) {
        throw new StorageError(422, 'INVALID_DOCUMENT', `备份中的历史版本 ${relPath} 校验失败`, checked.issues)
      }
      historyDocs.set(rev, { doc: parsed, bytes })
    }
  }

  // Step 6: Verify ALL required objects (assets + non-external sources) referenced by project.json AND every history/<rev>.json
  const missingObjects = []
  const seenMissingKeys = new Set()
  const docsToCheck = [{ rev: meta.sourceRev, doc: projectDoc }]
  const historyRevs = [...historyDocs.keys()].sort((a, b) => a - b)
  for (const rev of historyRevs) {
    docsToCheck.push({ rev, doc: historyDocs.get(rev).doc })
  }

  for (const item of docsToCheck) {
    for (const ref of collectRequiredObjectRefs(item.doc)) {
      if (!objects.has(ref.sha256)) {
        const key = `${item.rev}:${ref.kind}:${ref.entityId}:${ref.sha256}`
        if (seenMissingKeys.has(key)) continue
        seenMissingKeys.add(key)
        missingObjects.push({
          rev: item.rev,
          kind: ref.kind,
          entityId: ref.entityId,
          entityName: ref.entityName,
          assetId: ref.assetId,
          assetName: ref.assetName,
          ...(ref.sourceId ? { sourceId: ref.sourceId, sourceTitle: ref.sourceTitle } : {}),
          fields: ref.fields,
          sha256: ref.sha256,
          reason: 'missing_object_in_backup'
        })
      }
    }
  }

  const allSourcesCount = projectDoc.format === 2 && Array.isArray(projectDoc.sources) ? projectDoc.sources.length : 0
  const externalSourceCount = collectExternalSources(projectDoc).length
  const bundledSourceCount = allSourcesCount - externalSourceCount

  const summary = {
    format: BACKUP_FORMAT,
    name: projectDoc.name,
    sourceProjectId: typeof meta.sourceProjectId === 'string' ? meta.sourceProjectId : null,
    sourceRev: meta.sourceRev,
    sourceFormat: projectDoc.format,
    createdAt: typeof meta.createdAt === 'string' ? meta.createdAt : null,
    includeHistory: historyRevs.length > 0,
    historyRevs,
    historyCount: historyRevs.length,
    objectCount: objects.size,
    sourceCount: allSourcesCount,
    bundledSourceCount,
    externalSourceCount,
    fileCount: declaredByPath.size,
    missingCount: missingObjects.length,
    zipBytes: zipBuffer.length,
    totalBytes: actualTotalUncompressed
  }

  return {
    canRestore: missingObjects.length === 0,
    summary,
    missingObjects,
    projectDoc,
    projectBytes,
    objects,
    historyDocs
  }
}

async function writeVerifiedFile(targetPath, bytes) {
  const handle = await fsp.open(targetPath, 'wx')
  try {
    await handle.writeFile(bytes)
    await handle.sync()
  } finally {
    await handle.close()
  }
  const readBack = await fsp.readFile(targetPath)
  if (sha256Buffer(readBack) !== sha256Buffer(bytes)) {
    throw new StorageError(500, 'IO_ERROR', `恢复写入校验失败：${path.basename(targetPath)}`, [
      { path: path.basename(targetPath), reason: 'write_verify_failed' }
    ])
  }
}

/**
 * Restore a validated backup ZIP into an isolated staging directory first,
 * then atomically commit under a freshly allocated project UUID.
 * Broken or incomplete backups never leave behind partial project directories.
 */
export async function restoreBackupZip(repo, zipInput, options = {}) {
  const inspected = await inspectBackupZip(zipInput, options)

  if (!inspected.canRestore) {
    throw new StorageError(
      422,
      'MISSING_REFERENCED_OBJECTS',
      formatMissingReportMessage(inspected.missingObjects, '禁止恢复不完整工程'),
      inspected.missingObjects.map(m => ({
        path: `v${m.rev}.${m.kind === 'source' ? 'sources' : m.kind === 'baseline' ? 'extensions.baselines' : 'assets'}.${m.entityId}.${m.fields[0]}`,
        reason: m.reason,
        entityId: m.entityId,
        rev: m.rev,
        sha256: m.sha256
      })),
      { missingObjects: inspected.missingObjects, summary: inspected.summary }
    )
  }

  let newProjectId = randomUUID()
  while (newProjectId === inspected.summary.sourceProjectId || fs.existsSync(path.join(repo.rootDir, newProjectId))) {
    newProjectId = randomUUID()
  }
  if (!UUID_RE.test(newProjectId)) {
    throw new StorageError(500, 'INTERNAL_ERROR', '新工程编号生成异常', [])
  }

  const stagingDir = path.join(repo.rootDir, `.staging-${randomUUID()}`)
  const targetDir = path.join(repo.rootDir, newProjectId)

  await fsp.mkdir(stagingDir, { recursive: false })
  try {
    // 1. Stage binary objects first and verify every hash on disk
    const stagingObjectsDir = path.join(stagingDir, 'objects')
    if (inspected.objects.size > 0) {
      await fsp.mkdir(stagingObjectsDir, { recursive: false })
      for (const [sha256, bytes] of inspected.objects.entries()) {
        if (!SHA256_RE.test(sha256)) {
          throw new StorageError(422, 'INVALID_HASH', '非法对象摘要', [{ path: `objects/${sha256}`, reason: 'invalid_hash' }])
        }
        await writeVerifiedFile(path.join(stagingObjectsDir, sha256), bytes)
      }
    }

    // 2. Stage version JSON files
    const stagedVersions = []
    if (inspected.historyDocs.size > 0) {
      const revs = [...inspected.historyDocs.keys()].sort((a, b) => a - b)
      for (const rev of revs) {
        const entry = inspected.historyDocs.get(rev)
        const canonical = Buffer.from(JSON.stringify(entry.doc), 'utf8')
        await writeVerifiedFile(path.join(stagingDir, `${rev}.json`), canonical)
        stagedVersions.push({ rev, doc: entry.doc })
      }
      // If head revision in history does not equal project.json, append project.json as next revision
      const maxHistRev = revs[revs.length - 1]
      const headHistStr = JSON.stringify(inspected.historyDocs.get(maxHistRev).doc)
      const projStr = JSON.stringify(inspected.projectDoc)
      if (headHistStr !== projStr) {
        await writeVerifiedFile(path.join(stagingDir, `${maxHistRev + 1}.json`), Buffer.from(projStr, 'utf8'))
        stagedVersions.push({ rev: maxHistRev + 1, doc: inspected.projectDoc })
      }
    } else {
      const canonical = Buffer.from(JSON.stringify(inspected.projectDoc), 'utf8')
      await writeVerifiedFile(path.join(stagingDir, '1.json'), canonical)
      stagedVersions.push({ rev: 1, doc: inspected.projectDoc })
    }

    // 3. Re-verify every staged version's required asset/source objects exist on disk and match SHA-256 before commit
    const verifiedHashes = new Set()
    for (const item of stagedVersions) {
      for (const ref of collectRequiredObjectRefs(item.doc)) {
        if (verifiedHashes.has(ref.sha256)) continue
        const objPath = path.join(stagingObjectsDir, ref.sha256)
        let diskBytes
        try {
          diskBytes = await fsp.readFile(objPath)
        } catch {
          throw new StorageError(
            422,
            'MISSING_REFERENCED_OBJECTS',
            `暂存恢复核验失败：v${item.rev} 缺少${ref.kind === 'source' ? '源文件' : '素材'}「${ref.entityName}」`,
            [{ path: `objects/${ref.sha256}`, reason: 'staging_object_missing', entityId: ref.entityId, rev: item.rev }]
          )
        }
        if (sha256Buffer(diskBytes) !== ref.sha256) {
          throw new StorageError(
            422,
            'BACKUP_HASH_MISMATCH',
            `暂存恢复核验失败：对象 ${ref.sha256} 摘要不一致`,
            [{ path: `objects/${ref.sha256}`, reason: 'staging_hash_mismatch', entityId: ref.entityId, rev: item.rev }]
          )
        }
        verifiedHashes.add(ref.sha256)
      }
    }

    if (options.hooks?.beforeCommitRestore) {
      await options.hooks.beforeCommitRestore({ stagingDir, targetDir, newProjectId })
    }

    // 4. Atomic commit into rootDir under new UUID
    await fsp.rename(stagingDir, targetDir)
  } catch (err) {
    await fsp.rm(stagingDir, { recursive: true, force: true }).catch(() => {})
    if (err instanceof StorageError) throw err
    throw new StorageError(500, 'RESTORE_FAILED', '恢复工程备份失败，已清理暂存目录', [
      { path: '$', reason: 'restore_io_failed' }
    ])
  }

  const loaded = await repo.readVersion(newProjectId, true)
  return {
    ...loaded,
    backup: inspected.summary
  }
}
