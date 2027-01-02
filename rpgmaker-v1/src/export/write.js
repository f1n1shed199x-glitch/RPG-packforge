// Formal Release Pack Writer, Pre-Download Self-Check & Structured Error Report (R02)
// Pure ESM compatible with both Node.js and native browser ES modules.
//
// Core R02 guarantees (工单/R02.md, docs/format.md & 01_共享约定.md Section E):
// 1. Writes `packforge-resource/2` in fixed canonical directory & ASCII path order, computing
//    exact UTF-8/PNG byte lengths, lowercase SHA-256 digests, format version, and entries.
// 2. All packed resource files use immutable ID-derived ASCII filenames; Chinese/Unicode stays
//    strictly in JSON display fields (`name`/`title`), so renaming NEVER alters IDs or paths.
// 3. Runs complete pre-download self-check AND post-ZIP readback verification before allowing
//    download; blocks with a structured error report on missing tiles/frames, wrong dimensions,
//    duplicate/colliding paths, partial/truncated writes, or manuscript/absolute-path leaks.
// 4. Provides `compareUnpackedPacks` which compares unpacked paths & SHA-256 digests while
//    explicitly ignoring ZIP entry timestamp differences.

import { DOCUMENT_FORMAT_V2, SHA256_RE } from '../core/schema.js'
import { sha256Hex, parsePngDimensions } from '../core/hash.js'
import { decodePngToRgba, encodeRgbaToPng } from '../pixel/document.js'
import { extractCleanFramePixels, readWalkAnimationFromAsset } from '../pixel/frames.js'
import { RELEASE_PACK_FORMAT, sanitizePackSegment } from './assets.js'
import { publicCharacterRecord } from './characters.js'
import { publicMap } from './maps.js'
import { publicEventRecord } from './timeline.js'
import { computeReleasePlan, isReleasePlanFresh } from './plan.js'

export const PACK_FORMAT = RELEASE_PACK_FORMAT
export const FIXED_ENTRY_ORDER = Object.freeze(['assets', 'maps', 'characters', 'events'])

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder('utf-8', { fatal: true })

const ASCII_FILENAME_RE = /^[a-z0-9._-]+$/
const WINDOWS_ABS_RE = /(?:^|[\s"'=])[A-Za-z]:[\\/]/
const UNC_ABS_RE = /^\\\\[^\\]+\\[^\\]+/
const POSIX_HOST_ABS_RE = /^\/(?:Users|home|root|var|tmp|etc|opt|mnt|app|srv|Volumes|private|proc|sys)\//
const FILE_URL_RE = /^file:\/\//i

const FORBIDDEN_JSON_KEYS = new Set([
  'sources',
  'evidence',
  'characterNotes',
  'lockedFields',
  'fieldEvidence',
  'fieldLabels',
  'extractionJobs',
  'baselines',
  'trash',
  'candidates',
  'apiKey',
  'secretKey',
  'accessToken',
  'sourcePath',
  'absolutePath'
])

function asciiCompare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

function makeError(code, category, message, { path = null, entityId = null, details = null } = {}) {
  const err = { code, severity: 'error', category, message }
  if (path !== null) err.path = path
  if (entityId !== null) err.entityId = entityId
  if (details !== null) err.details = details
  return err
}

function lookupBytes(assetBytesById, asset) {
  if (!assetBytesById || !asset) return null
  if (assetBytesById instanceof Map) {
    return assetBytesById.get(asset.id) ?? (asset.currentHash ? assetBytesById.get(asset.currentHash) : null) ?? null
  }
  if (typeof assetBytesById === 'object') {
    return assetBytesById[asset.id] ?? (asset.currentHash ? assetBytesById[asset.currentHash] : null) ?? null
  }
  return null
}

function isRectFullyTransparent(rgba, imgW, frame) {
  for (let dy = 0; dy < frame.h; dy++) {
    const rowOff = (frame.y + dy) * imgW
    for (let dx = 0; dx < frame.w; dx++) {
      if (rgba[(rowOff + frame.x + dx) * 4 + 3] !== 0) return false
    }
  }
  return true
}

function hasAnimationData(asset) {
  if (!asset || typeof asset !== 'object') return false
  if (asset.animation && typeof asset.animation === 'object') return true
  if (Array.isArray(asset.frames)) {
    return asset.frames.some(
      f => (typeof f?.direction === 'string' && f.direction.length > 0) || (Number.isFinite(f?.durationMs) && f.durationMs > 0)
    )
  }
  return false
}

/**
 * Validates that a pack-relative entry path complies with docs/format.md Section 1:
 * forward slashes only, no drive letters, no leading slash, no `.` / `..` / empty segments,
 * and ASCII-only ID filenames for resource files.
 */
export function validatePackEntryPath(relPath) {
  if (typeof relPath !== 'string' || !relPath.length) {
    return { ok: false, code: 'UNSAFE_PACK_PATH', reason: '包内文件路径为空' }
  }
  if (relPath.includes('\\') || relPath.includes('\0')) {
    return { ok: false, code: 'UNSAFE_PACK_PATH', reason: `非法路径分隔符或空字符: ${relPath}` }
  }
  if (/^[A-Za-z]:/.test(relPath) || relPath.startsWith('/')) {
    return { ok: false, code: 'UNSAFE_PACK_PATH', reason: `禁止绝对路径或盘符: ${relPath}` }
  }
  const segs = relPath.split('/')
  for (const seg of segs) {
    if (!seg || seg === '.' || seg === '..') {
      return { ok: false, code: 'UNSAFE_PACK_PATH', reason: `包含非法路径段: ${relPath}` }
    }
    if (!ASCII_FILENAME_RE.test(seg)) {
      return {
        ok: false,
        code: 'UNSAFE_PACK_PATH',
        reason: `资源路径必须为 ASCII ID 文件名（中文仅作显示名）: ${relPath}`
      }
    }
  }
  return { ok: true, normalized: relPath.normalize('NFC').toLowerCase() }
}

/**
 * Detects leaked host absolute paths (Windows drive, UNC, POSIX host dirs, file:// URLs).
 */
export function detectLocalAbsolutePath(str) {
  if (typeof str !== 'string' || !str.length) return false
  if (WINDOWS_ABS_RE.test(str)) return true
  if (UNC_ABS_RE.test(str)) return true
  if (POSIX_HOST_ABS_RE.test(str)) return true
  if (FILE_URL_RE.test(str)) return true
  return false
}

/**
 * Recursively scans a parsed JSON value for forbidden editor-private keys or host absolute paths.
 */
export function scanJsonForLeaks(value, filePath, errors, pointer = '') {
  if (value === null || value === undefined) return
  if (typeof value === 'string') {
    if (detectLocalAbsolutePath(value)) {
      errors.push(makeError('ABSOLUTE_PATH_LEAK', 'security', `检测到本机绝对路径泄露（${pointer || filePath}）`, {
        path: filePath,
        details: { field: pointer, sample: value.slice(0, 80) }
      }))
    }
    return
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      scanJsonForLeaks(value[i], filePath, errors, `${pointer}[${i}]`)
    }
    return
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      const nextPtr = pointer ? `${pointer}.${k}` : k
      if (FORBIDDEN_JSON_KEYS.has(k)) {
        errors.push(makeError('SOURCE_MANUSCRIPT_LEAK', 'security', `正式包禁止包含私有或原稿字段 "${k}"（${nextPtr}）`, {
          path: filePath,
          details: { field: nextPtr }
        }))
      }
      scanJsonForLeaks(v, filePath, errors, nextPtr)
    }
  }
}

/**
 * Derives a canonical ID-based filename segment (never from Chinese display names).
 */
export function idFileSegment(entityId, fallback = 'item') {
  return sanitizePackSegment(entityId, fallback)
}

/**
 * Parses the raw ZIP Central Directory directly from bytes BEFORE JSZip collapses duplicate names.
 * Detects truncated/partial ZIPs, raw duplicate entry paths, and symlink entries.
 */
export function parseRawZipCentralDirectory(zipBytes) {
  const bytes = zipBytes instanceof Uint8Array ? zipBytes : new Uint8Array(zipBytes || 0)
  if (bytes.byteLength < 22 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
    return {
      ok: false,
      code: 'PARTIAL_WRITE',
      reason: 'ZIP 文件头不完整或文件已被截断',
      entries: []
    }
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)

  // Locate End of Central Directory (EOCD) signature 0x06054b50 from the tail
  const minOffset = Math.max(0, bytes.byteLength - 65557)
  let eocdOffset = -1
  for (let i = bytes.byteLength - 22; i >= minOffset; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i
      break
    }
  }
  if (eocdOffset < 0) {
    return {
      ok: false,
      code: 'PARTIAL_WRITE',
      reason: 'ZIP 中央目录结束标记缺失（疑似部分写入或截断）',
      entries: []
    }
  }

  const totalEntries = view.getUint16(eocdOffset + 10, true)
  const cdSize = view.getUint32(eocdOffset + 12, true)
  const cdOffset = view.getUint32(eocdOffset + 16, true)

  if (cdOffset + cdSize > eocdOffset) {
    return {
      ok: false,
      code: 'PARTIAL_WRITE',
      reason: 'ZIP 中央目录范围越界（疑似部分写入或截断）',
      entries: []
    }
  }

  const entries = []
  let pos = cdOffset
  for (let idx = 0; idx < totalEntries; idx++) {
    if (pos + 46 > cdOffset + cdSize || view.getUint32(pos, true) !== 0x02014b50) {
      return {
        ok: false,
        code: 'PARTIAL_WRITE',
        reason: `ZIP 中央目录第 ${idx + 1} 条记录损坏或不完整`,
        entries
      }
    }
    const crc32 = view.getUint32(pos + 16, true)
    const compressedSize = view.getUint32(pos + 20, true)
    const uncompressedSize = view.getUint32(pos + 24, true)
    const nameLen = view.getUint16(pos + 28, true)
    const extraLen = view.getUint16(pos + 30, true)
    const commentLen = view.getUint16(pos + 32, true)
    const externalAttr = view.getUint32(pos + 38, true)
    const localHeaderOffset = view.getUint32(pos + 42, true)

    const nameEnd = pos + 46 + nameLen
    if (nameEnd + extraLen + commentLen > cdOffset + cdSize) {
      return {
        ok: false,
        code: 'PARTIAL_WRITE',
        reason: 'ZIP 条目名称长度超出中央目录边界',
        entries
      }
    }
    const name = textDecoder.decode(bytes.subarray(pos + 46, nameEnd))
    const unixMode = (externalAttr >>> 16) & 0o170000
    const isSymlink = unixMode === 0o120000
    entries.push({
      name,
      crc32,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      isSymlink
    })
    pos = nameEnd + extraLen + commentLen
  }

  return { ok: true, entries }
}

/**
 * Full formal self-check on a list of `{ path, bytes }` entries (or `Map<string, Uint8Array>`).
 * Verifies directory contract, duplicate/colliding paths, manifest hashes/lengths, PNG dimensions,
 * map dimensions & tile references, character/event references, and leak prevention.
 */
export function selfCheckFormalPack(entriesInput) {
  const errors = []
  const warnings = []

  const rawList = entriesInput instanceof Map
    ? Array.from(entriesInput.entries()).map(([p, b]) => ({ path: p, bytes: b }))
    : Array.isArray(entriesInput)
      ? entriesInput
      : []

  if (rawList.length === 0) {
    errors.push(makeError('PARTIAL_WRITE', 'structure', '发行包文件列表为空'))
    return { ok: false, checkedFileCount: 0, totalBytes: 0, entries: {}, files: [], errors, warnings }
  }

  // 1) Path safety & duplicate / case / NFC collision detection BEFORE collapsing into a Map
  const fileByPath = new Map()
  const seenNormalized = new Map() // norm -> original path
  let totalBytes = 0

  for (const item of rawList) {
    const relPath = item?.path
    const pCheck = validatePackEntryPath(relPath)
    if (!pCheck.ok) {
      errors.push(makeError(pCheck.code, 'path', pCheck.reason, { path: String(relPath ?? '') }))
      continue
    }
    if (fileByPath.has(relPath)) {
      errors.push(makeError('DUPLICATE_PATH', 'path', `包内存在重复路径: ${relPath}`, { path: relPath }))
      continue
    }
    if (seenNormalized.has(pCheck.normalized)) {
      const other = seenNormalized.get(pCheck.normalized)
      errors.push(makeError('PATH_CASE_COLLISION', 'path', `包内存在大小写或规范化冲突路径: ${relPath} 与 ${other}`, {
        path: relPath,
        details: { conflictWith: other }
      }))
      continue
    }
    seenNormalized.set(pCheck.normalized, relPath)

    if (!(item.bytes instanceof Uint8Array)) {
      errors.push(makeError('PARTIAL_WRITE', 'integrity', `文件字节缺失或未完成写入: ${relPath}`, { path: relPath }))
      continue
    }
    fileByPath.set(relPath, item.bytes)
    totalBytes += item.bytes.byteLength
  }

  // 2) Manifest check (must exist, UTF-8 without BOM, valid format/entries/files)
  const manifestBytes = fileByPath.get('manifest.json')
  if (!manifestBytes || manifestBytes.byteLength === 0) {
    errors.push(makeError('PARTIAL_WRITE', 'manifest', '缺少根清单 manifest.json 或内容为空', { path: 'manifest.json' }))
    return { ok: false, checkedFileCount: fileByPath.size, totalBytes, entries: {}, files: [], errors, warnings }
  }
  if (manifestBytes.byteLength >= 3 && manifestBytes[0] === 0xef && manifestBytes[1] === 0xbb && manifestBytes[2] === 0xbf) {
    errors.push(makeError('INVALID_MANIFEST', 'manifest', 'manifest.json 不得包含 UTF-8 BOM', { path: 'manifest.json' }))
  }

  let manifest = null
  try {
    manifest = JSON.parse(textDecoder.decode(manifestBytes))
  } catch {
    errors.push(makeError('PARTIAL_WRITE', 'manifest', 'manifest.json JSON 解析失败（疑似部分写入）', { path: 'manifest.json' }))
    return { ok: false, checkedFileCount: fileByPath.size, totalBytes, entries: {}, files: [], errors, warnings }
  }

  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    errors.push(makeError('INVALID_MANIFEST', 'manifest', 'manifest.json 必须是 JSON 对象', { path: 'manifest.json' }))
    return { ok: false, checkedFileCount: fileByPath.size, totalBytes, entries: {}, files: [], errors, warnings }
  }
  if (manifest.format !== PACK_FORMAT) {
    errors.push(makeError('UNSUPPORTED_FORMAT', 'manifest', `清单版本不受支持: ${String(manifest.format)}`, { path: 'manifest.json' }))
  }
  if (typeof manifest.name !== 'string' || !manifest.name.trim()) {
    errors.push(makeError('INVALID_MANIFEST', 'manifest', 'manifest.name 不能为空', { path: 'manifest.json' }))
  }
  scanJsonForLeaks(manifest, 'manifest.json', errors)

  // Check manifest.entries keys & canonical order
  const entriesObj = manifest.entries
  if (!entriesObj || typeof entriesObj !== 'object' || Array.isArray(entriesObj) || Object.keys(entriesObj).length === 0) {
    errors.push(makeError('INVALID_MANIFEST', 'manifest', 'manifest.entries 不能为空', { path: 'manifest.json' }))
  } else {
    const keys = Object.keys(entriesObj)
    for (const k of keys) {
      if (!FIXED_ENTRY_ORDER.includes(k)) {
        errors.push(makeError('INVALID_MANIFEST', 'manifest', `未知的入口类别: ${k}`, { path: 'manifest.json' }))
      } else if (entriesObj[k] !== `${k}/index.json`) {
        errors.push(makeError('INVALID_MANIFEST', 'manifest', `入口 ${k} 必须指向 ${k}/index.json`, { path: 'manifest.json' }))
      }
    }
  }

  // 3) Verify manifest.files sorting, completeness, exact sizes, and exact SHA-256 digests
  const manifestFiles = Array.isArray(manifest.files) ? manifest.files : []
  if (!Array.isArray(manifest.files) || manifestFiles.length === 0) {
    errors.push(makeError('INVALID_MANIFEST', 'manifest', 'manifest.files 必须为非空数组', { path: 'manifest.json' }))
  }

  const declaredPaths = new Set()
  let prevPath = null
  for (const entry of manifestFiles) {
    const fp = entry?.path
    if (typeof fp !== 'string' || !fp) {
      errors.push(makeError('INVALID_MANIFEST', 'manifest', 'manifest.files 存在空路径条目', { path: 'manifest.json' }))
      continue
    }
    if (fp === 'manifest.json') {
      errors.push(makeError('INVALID_MANIFEST', 'manifest', 'manifest.json 不得出现在 manifest.files 中', { path: fp }))
      continue
    }
    if (declaredPaths.has(fp)) {
      errors.push(makeError('DUPLICATE_PATH', 'manifest', `manifest.files 中出现重复路径: ${fp}`, { path: fp }))
      continue
    }
    if (prevPath !== null && asciiCompare(prevPath, fp) >= 0) {
      errors.push(makeError('UNSORTED_MANIFEST_FILES', 'manifest', `manifest.files 未按 ASCII 稳定顺序排列: ${prevPath} -> ${fp}`, { path: fp }))
    }
    prevPath = fp
    declaredPaths.add(fp)

    const bytes = fileByPath.get(fp)
    if (!bytes) {
      errors.push(makeError('PARTIAL_WRITE', 'integrity', `清单声明的文件缺失（疑似部分写入）: ${fp}`, { path: fp }))
      continue
    }
    if (!Number.isInteger(entry.size) || bytes.byteLength !== entry.size) {
      errors.push(makeError('PARTIAL_WRITE', 'integrity', `文件长度与清单不符（期望 ${entry.size} B，实际 ${bytes.byteLength} B）: ${fp}`, {
        path: fp,
        details: { expectedSize: entry.size, actualSize: bytes.byteLength }
      }))
    }
    const actualSha = sha256Hex(bytes)
    if (typeof entry.sha256 !== 'string' || !SHA256_RE.test(entry.sha256) || actualSha !== entry.sha256) {
      errors.push(makeError('HASH_MISMATCH', 'integrity', `文件 SHA-256 摘要不符: ${fp}`, {
        path: fp,
        details: { expectedSha256: entry.sha256, actualSha256: actualSha }
      }))
    }
  }

  for (const fp of fileByPath.keys()) {
    if (fp === 'manifest.json') continue
    if (!declaredPaths.has(fp)) {
      errors.push(makeError('UNDECLARED_FILE', 'integrity', `包内存在未在 manifest.files 中声明的多余文件: ${fp}`, { path: fp }))
    }
  }

  if (entriesObj && typeof entriesObj === 'object') {
    for (const [cat, idxPath] of Object.entries(entriesObj)) {
      if (typeof idxPath === 'string' && !declaredPaths.has(idxPath)) {
        errors.push(makeError('PARTIAL_WRITE', 'manifest', `入口 ${cat} 声明的索引文件 ${idxPath} 缺失`, { path: idxPath }))
      }
    }
  }

  const parseJsonFile = relPath => {
    const b = fileByPath.get(relPath)
    if (!b) return null
    if (b.byteLength >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) {
      errors.push(makeError('INVALID_JSON', 'structure', `${relPath} 不得包含 UTF-8 BOM`, { path: relPath }))
    }
    try {
      const parsed = JSON.parse(textDecoder.decode(b))
      scanJsonForLeaks(parsed, relPath, errors)
      return parsed
    } catch {
      errors.push(makeError('PARTIAL_WRITE', 'integrity', `${relPath} JSON 解析失败（疑似部分写入）`, { path: relPath }))
      return null
    }
  }

  // 4) Assets & PNG dimension verification
  const assetById = new Map()
  const assetFramesById = new Map()
  if (entriesObj?.assets) {
    const assetsIndex = parseJsonFile(entriesObj.assets)
    if (!Array.isArray(assetsIndex)) {
      errors.push(makeError('INVALID_INDEX', 'assets', 'assets/index.json 必须为数组', { path: entriesObj.assets }))
    } else {
      for (const a of assetsIndex) {
        if (!a || typeof a.id !== 'string' || !a.id) {
          errors.push(makeError('INVALID_ASSET', 'assets', '素材索引项缺少有效 id', { path: entriesObj.assets }))
          continue
        }
        if (assetById.has(a.id)) {
          errors.push(makeError('DUPLICATE_ID', 'assets', `素材索引存在重复 ID: ${a.id}`, { path: entriesObj.assets, entityId: a.id }))
          continue
        }
        assetById.set(a.id, a)
        const pngBytes = fileByPath.get(a.file)
        if (!pngBytes) {
          errors.push(makeError('PARTIAL_WRITE', 'assets', `素材 ${a.id} 指向的 PNG 文件缺失: ${a.file}`, { path: a.file, entityId: a.id }))
          continue
        }
        const dims = parsePngDimensions(pngBytes)
        if (!dims) {
          errors.push(makeError('INVALID_PNG_DIMENSIONS', 'assets', `素材 ${a.id} 不是有效 PNG 文件: ${a.file}`, { path: a.file, entityId: a.id }))
        } else if (dims.width !== a.width || dims.height !== a.height) {
          errors.push(makeError(
            'INVALID_PNG_DIMENSIONS',
            'assets',
            `素材 ${a.id} 尺寸错误：元数据声明 ${a.width}×${a.height}，实际 PNG 为 ${dims.width}×${dims.height}`,
            { path: a.file, entityId: a.id, details: { expected: [a.width, a.height], actual: [dims.width, dims.height] } }
          ))
        }
        const fSet = new Set()
        for (const f of (Array.isArray(a.frames) ? a.frames : [])) {
          if (!f || typeof f.id !== 'string' || !f.id) continue
          fSet.add(f.id)
          if (
            !Number.isInteger(f.x) || !Number.isInteger(f.y) ||
            !Number.isInteger(f.w) || !Number.isInteger(f.h) ||
            f.x < 0 || f.y < 0 || f.w <= 0 || f.h <= 0 ||
            (dims && (f.x + f.w > dims.width || f.y + f.h > dims.height))
          ) {
            errors.push(makeError('INVALID_PNG_DIMENSIONS', 'assets', `素材 ${a.id} 帧 ${f.id} 矩形越界`, { path: a.file, entityId: a.id }))
          }
          if (f.file) {
            const fBytes = fileByPath.get(f.file)
            if (!fBytes) {
              errors.push(makeError('PARTIAL_WRITE', 'assets', `单帧 PNG 缺失: ${f.file}`, { path: f.file, entityId: a.id }))
            } else {
              const fDims = parsePngDimensions(fBytes)
              if (!fDims || fDims.width !== f.w || fDims.height !== f.h) {
                errors.push(makeError('INVALID_PNG_DIMENSIONS', 'assets', `单帧 PNG ${f.file} 尺寸与帧定义 ${f.w}×${f.h} 不符`, { path: f.file, entityId: a.id }))
              }
            }
          }
        }
        assetFramesById.set(a.id, fSet)
      }
    }
  }

  // 5) Maps dimension, cell length, tile asset/frame, and door integrity verification
  const mapById = new Map()
  if (entriesObj?.maps) {
    const mapsIndex = parseJsonFile(entriesObj.maps)
    if (!Array.isArray(mapsIndex)) {
      errors.push(makeError('INVALID_INDEX', 'maps', 'maps/index.json 必须为数组', { path: entriesObj.maps }))
    } else {
      for (const entry of mapsIndex) {
        if (!entry || typeof entry.id !== 'string' || !entry.file) {
          errors.push(makeError('INVALID_MAP', 'maps', '地图索引项缺少 id 或 file', { path: entriesObj.maps }))
          continue
        }
        const m = parseJsonFile(entry.file)
        if (!m || typeof m !== 'object') continue
        mapById.set(entry.id, { entry, map: m })

        if (!Number.isInteger(m.width) || m.width <= 0 || !Number.isInteger(m.height) || m.height <= 0 ||
            !Number.isInteger(m.tileWidth) || m.tileWidth <= 0 || !Number.isInteger(m.tileHeight) || m.tileHeight <= 0) {
          errors.push(makeError('INVALID_MAP_DIMENSIONS', 'maps', `地图 ${entry.id} 宽高或瓦片尺寸非法`, { path: entry.file, entityId: entry.id }))
          continue
        }
        const expectedLen = m.width * m.height
        if (!Array.isArray(m.collision) || m.collision.length !== expectedLen) {
          errors.push(makeError('INVALID_CELL_LENGTH', 'maps', `地图 ${entry.id} 碰撞数组长度应为 ${expectedLen}，实际为 ${m.collision?.length}`, { path: entry.file, entityId: entry.id }))
        }
        for (const layer of (Array.isArray(m.layers) ? m.layers : [])) {
          if (!Array.isArray(layer?.cells) || layer.cells.length !== expectedLen) {
            errors.push(makeError('INVALID_CELL_LENGTH', 'maps', `地图 ${entry.id} 图层 ${layer?.id} 格子数量应为 ${expectedLen}，实际为 ${layer?.cells?.length}`, { path: entry.file, entityId: entry.id }))
            continue
          }
          for (let ci = 0; ci < layer.cells.length; ci++) {
            const cell = layer.cells[ci]
            if (!cell) continue
            if (!assetById.has(cell.assetId)) {
              errors.push(makeError('MISSING_TILE_ASSET', 'maps', `地图 ${entry.id} 图层 ${layer.id} 格(${ci % m.width},${Math.floor(ci / m.width)}) 引用缺失图集 ${cell.assetId}`, { path: entry.file, entityId: entry.id }))
              break
            }
            if (cell.frameId && !assetFramesById.get(cell.assetId)?.has(cell.frameId)) {
              errors.push(makeError('MISSING_TILE_FRAME', 'maps', `地图 ${entry.id} 图层 ${layer.id} 引用缺失图块帧 ${cell.assetId}:${cell.frameId}`, { path: entry.file, entityId: entry.id }))
              break
            }
          }
        }
      }

      // Check map doors after all maps are loaded
      for (const [mid, { entry, map: m }] of mapById.entries()) {
        for (const obj of (Array.isArray(m.objects) ? m.objects : [])) {
          if (obj?.spriteAssetId && !assetById.has(obj.spriteAssetId)) {
            errors.push(makeError('MISSING_TILE_ASSET', 'maps', `地图 ${mid} 对象 ${obj.id} 引用缺失贴图 ${obj.spriteAssetId}`, { path: entry.file, entityId: mid }))
          }
          if (obj?.kind === 'door') {
            const target = mapById.get(obj.targetMapId)?.map
            if (!target) {
              errors.push(makeError('MISSING_DOOR_TARGET', 'maps', `地图 ${mid} 门 ${obj.id} 目标地图 ${obj.targetMapId} 不在包内`, { path: entry.file, entityId: mid }))
            } else if (
              !Number.isInteger(obj.targetX) || !Number.isInteger(obj.targetY) ||
              obj.targetX < 0 || obj.targetX >= target.width ||
              obj.targetY < 0 || obj.targetY >= target.height ||
              target.collision?.[obj.targetY * target.width + obj.targetX] === 1
            ) {
              errors.push(makeError('INVALID_DOOR', 'maps', `地图 ${mid} 门 ${obj.id} 落点越界或被阻挡`, { path: entry.file, entityId: mid }))
            }
          }
        }
      }
    }
  }

  // 6) Characters check
  const charById = new Map()
  if (entriesObj?.characters) {
    const chars = parseJsonFile(entriesObj.characters)
    if (!Array.isArray(chars)) {
      errors.push(makeError('INVALID_INDEX', 'characters', 'characters/index.json 必须为数组', { path: entriesObj.characters }))
    } else {
      for (const ch of chars) {
        if (!ch || typeof ch.id !== 'string' || !ch.id) continue
        charById.set(ch.id, ch)
        const sprite = assetById.get(ch.spriteId)
        if (ch.spriteDirection && (!Array.isArray(sprite?.frames) || !sprite.frames.some(f => f?.direction === ch.spriteDirection))) {
          errors.push(makeError('DANGLING_REF', 'characters', `人物 ${ch.id} 缺少方向帧 ${ch.spriteDirection}`,
            { path: entriesObj.characters, entityId: ch.id }))
        }
        for (const slot of Array.isArray(ch.schedule) ? ch.schedule : []) {
          if (!slot) continue
          const map = mapById.get(slot.mapId)?.map
          if (slot.mapId && !map) {
            errors.push(makeError('DANGLING_REF', 'characters', `人物 ${ch.id} 日程地图 ${slot.mapId} 不在包内`,
              { path: entriesObj.characters, entityId: ch.id }))
          }
          if (slot.anchorId && !map?.objects?.some(o => o.kind === 'anchor' && o.id === slot.anchorId)) {
            errors.push(makeError('DANGLING_REF', 'characters', `人物 ${ch.id} 日程锚点 ${slot.anchorId} 不在包内`,
              { path: entriesObj.characters, entityId: ch.id }))
          }
        }
        if (ch.portraitId && !assetById.has(ch.portraitId)) {
          errors.push(makeError('DANGLING_REF', 'characters', `人物 ${ch.id} 立绘 ${ch.portraitId} 不在包内`, { path: entriesObj.characters, entityId: ch.id }))
        }
        if (ch.spriteId && !assetById.has(ch.spriteId)) {
          errors.push(makeError('DANGLING_REF', 'characters', `人物 ${ch.id} 精灵 ${ch.spriteId} 不在包内`, { path: entriesObj.characters, entityId: ch.id }))
        }
      }
    }
  }

  // 7) Events check
  if (entriesObj?.events) {
    const events = parseJsonFile(entriesObj.events)
    if (!Array.isArray(events)) {
      errors.push(makeError('INVALID_INDEX', 'events', 'events/index.json 必须为数组', { path: entriesObj.events }))
    } else {
      for (const ev of events) {
        if (!ev || typeof ev.id !== 'string' || !ev.id) continue
        if (ev.kind === 'history' && ev.trigger !== undefined) {
          errors.push(makeError('HISTORY_HAS_TRIGGER', 'events', `史实事件 ${ev.id} 禁止携带 trigger`, { path: entriesObj.events, entityId: ev.id }))
        }
        for (const pid of (Array.isArray(ev.participants) ? ev.participants : [])) {
          if (!charById.has(pid)) {
            errors.push(makeError('DANGLING_REF', 'events', `事件 ${ev.id} 参与人物 ${pid} 不在包内`, { path: entriesObj.events, entityId: ev.id }))
          }
        }
        if (ev.mapId && !mapById.has(ev.mapId)) {
          errors.push(makeError('DANGLING_REF', 'events', `事件 ${ev.id} 地图 ${ev.mapId} 不在包内`, { path: entriesObj.events, entityId: ev.id }))
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    checkedFileCount: fileByPath.size,
    totalBytes,
    entries: manifest?.entries ?? {},
    files: manifestFiles,
    errors,
    warnings
  }
}

/**
 * Post-ZIP readback self-check: parses the raw ZIP central directory BEFORE JSZip collapses
 * duplicate entries, unpacks every entry, runs `selfCheckFormalPack`, and verifies exact match
 * against `expectedManifest` (detecting partial/truncated writes).
 */
export async function verifyWrittenZip(zipBytes, expectedManifest = null, JSZipCtor = null) {
  const errors = []
  const cd = parseRawZipCentralDirectory(zipBytes)
  if (!cd.ok) {
    errors.push(makeError(cd.code, 'zip', cd.reason))
    return { ok: false, errors, rawEntryCount: 0, selfCheck: null }
  }

  // Raw ZIP duplicate/collision/symlink check BEFORE JSZip loads
  const rawNames = new Set()
  const rawNormalized = new Map()
  for (const e of cd.entries) {
    if (e.isSymlink) {
      errors.push(makeError('UNSAFE_PACK_PATH', 'zip', `ZIP 包含符号链接条目: ${e.name}`, { path: e.name }))
    }
    if (rawNames.has(e.name)) {
      errors.push(makeError('DUPLICATE_PATH', 'zip', `ZIP 中央目录存在重复路径: ${e.name}`, { path: e.name }))
      continue
    }
    rawNames.add(e.name)
    const norm = e.name.normalize('NFC').toLowerCase()
    if (rawNormalized.has(norm)) {
      errors.push(makeError('PATH_CASE_COLLISION', 'zip', `ZIP 中央目录存在路径冲突: ${e.name} 与 ${rawNormalized.get(norm)}`, { path: e.name }))
    } else {
      rawNormalized.set(norm, e.name)
    }
  }
  if (errors.length > 0) {
    return { ok: false, errors, rawEntryCount: cd.entries.length, selfCheck: null }
  }

  const Ctor = JSZipCtor || globalThis.JSZip
  if (typeof Ctor !== 'function') {
    errors.push(makeError('MISSING_JSZIP', 'zip', '缺少 ZIP 解析库'))
    return { ok: false, errors, rawEntryCount: cd.entries.length, selfCheck: null }
  }

  let zip
  try {
    zip = await Ctor.loadAsync(zipBytes)
  } catch (err) {
    errors.push(makeError('PARTIAL_WRITE', 'zip', `ZIP 解压自检失败（疑似部分写入）: ${err?.message || String(err)}`))
    return { ok: false, errors, rawEntryCount: cd.entries.length, selfCheck: null }
  }

  const unpackedEntries = []
  for (const raw of cd.entries) {
    if (raw.name.endsWith('/')) continue
    const fileObj = zip.file(raw.name)
    if (!fileObj) {
      errors.push(makeError('PARTIAL_WRITE', 'zip', `ZIP 条目无法读回: ${raw.name}`, { path: raw.name }))
      continue
    }
    try {
      const content = await fileObj.async('uint8array')
      if (content.byteLength !== raw.uncompressedSize) {
        errors.push(makeError('PARTIAL_WRITE', 'zip', `ZIP 条目解压长度与中央目录不符: ${raw.name}`, { path: raw.name }))
      }
      unpackedEntries.push({ path: raw.name, bytes: content })
    } catch (err) {
      errors.push(makeError('PARTIAL_WRITE', 'zip', `ZIP 条目读取失败（部分写入）: ${raw.name} · ${err?.message || String(err)}`, { path: raw.name }))
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors, rawEntryCount: cd.entries.length, selfCheck: null }
  }

  const selfCheck = selfCheckFormalPack(unpackedEntries)
  errors.push(...selfCheck.errors)

  if (expectedManifest && selfCheck.ok) {
    const expMap = new Map(expectedManifest.files.map(f => [f.path, f]))
    const actMap = new Map(selfCheck.files.map(f => [f.path, f]))
    if (expMap.size !== actMap.size) {
      errors.push(makeError('PARTIAL_WRITE', 'zip', `读回文件数 (${actMap.size}) 与预期 (${expMap.size}) 不符`))
    }
    for (const [p, ef] of expMap.entries()) {
      const af = actMap.get(p)
      if (!af || af.size !== ef.size || af.sha256 !== ef.sha256) {
        errors.push(makeError('PARTIAL_WRITE', 'zip', `读回 ZIP 文件与写入清单不一致: ${p}`, { path: p }))
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    rawEntryCount: cd.entries.length,
    selfCheck
  }
}

/**
 * Formal R02 pack writer:
 * 1. Validates revision freshness & R01 plan completeness.
 * 2. Generates deterministic files in fixed directory/ASCII order using immutable ID filenames.
 * 3. Runs pre-ZIP `selfCheckFormalPack` AND post-ZIP `verifyWrittenZip`.
 * 4. ONLY permits download (`canDownload: true`) when ALL checks pass cleanly.
 */
export async function writeFormalReleasePack(plan, doc, assetBytesById = new Map(), options = {}) {
  const errors = []
  const warnings = []

  if (!plan || !plan.lock) {
    const err = makeError('INVALID_PLAN', 'plan', '缺少有效的发行依赖计划')
    return {
      ok: false,
      canDownload: false,
      zipBytes: null,
      filename: null,
      errors: [err],
      warnings,
      report: { format: PACK_FORMAT, ok: false, errors: [err], warnings }
    }
  }

  if (!doc || doc.format !== DOCUMENT_FORMAT_V2) {
    const err = makeError('INVALID_DOCUMENT', 'plan', '当前工程不是 v2 格式')
    return {
      ok: false,
      canDownload: false,
      zipBytes: null,
      filename: null,
      errors: [err],
      warnings,
      report: { format: PACK_FORMAT, ok: false, errors: [err], warnings }
    }
  }

  const currentState = options.currentState
    ? { ...options.currentState, doc: options.currentState.doc ?? doc }
    : { projectId: plan.lock.projectId, rev: plan.lock.rev, editSeq: plan.lock.editSeq, doc }

  const freshness = isReleasePlanFresh(plan, currentState)
  if (!freshness.fresh) {
    const err = makeError('STALE_RELEASE_PLAN', 'lock', freshness.reason, {
      details: { changedFields: freshness.changedFields }
    })
    return {
      ok: false,
      canDownload: false,
      zipBytes: null,
      filename: null,
      errors: [err],
      warnings,
      report: { format: PACK_FORMAT, ok: false, lock: plan.lock, errors: [err], warnings }
    }
  }

  const verifiedPlan = computeReleasePlan(doc, {
    selection: plan.selection,
    options: plan.options,
    revisionLock: plan.lock,
    assetBytesById
  })

  if (!verifiedPlan.canBuild) {
    for (const m of verifiedPlan.missingDependencies) {
      errors.push(makeError(
        m.code === 'MISSING_ASSET' ? 'MISSING_TILE_ASSET' : m.code === 'MISSING_FRAME' ? 'MISSING_TILE_FRAME' : m.code,
        'dependency',
        m.reason,
        { path: m.pathText, entityId: m.missingId }
      ))
    }
    for (const b of verifiedPlan.blockingIssues) {
      errors.push(makeError(b.code, 'dependency', b.reason, { path: b.pathText ?? b.field ?? null, entityId: b.entityId ?? null }))
    }
    return {
      ok: false,
      canDownload: false,
      zipBytes: null,
      filename: null,
      plan: verifiedPlan,
      errors,
      warnings,
      report: { format: PACK_FORMAT, ok: false, lock: plan.lock, errors, warnings }
    }
  }

  const packName = verifiedPlan.options.packName
  const assetIds = verifiedPlan.resolvedIds.assetIds
  const mapIds = verifiedPlan.resolvedIds.mapIds
  const characterIds = verifiedPlan.resolvedIds.characterIds
  const eventIds = verifiedPlan.resolvedIds.eventIds

  // Pre-validate map dimensions, cell lengths, and ID path uniqueness before writing
  const assetById = new Map((doc.assets ?? []).map(a => [a.id, a]))
  const mapById = new Map((doc.maps ?? []).map(m => [m.id, m]))
  const usedNormPaths = new Map([['manifest.json', 'manifest.json']])

  const reserveUniquePath = (relPath, entityId) => {
    const pCheck = validatePackEntryPath(relPath)
    if (!pCheck.ok) {
      errors.push(makeError(pCheck.code, 'path', pCheck.reason, { path: relPath, entityId }))
      return false
    }
    if (usedNormPaths.has(pCheck.normalized)) {
      const existing = usedNormPaths.get(pCheck.normalized)
      const code = existing === relPath ? 'DUPLICATE_PATH' : 'PATH_CASE_COLLISION'
      errors.push(makeError(code, 'path', `实体 ${entityId} 生成的文件路径与已有路径冲突: ${relPath} ↔ ${existing}`, {
        path: relPath,
        entityId
      }))
      return false
    }
    usedNormPaths.set(pCheck.normalized, relPath)
    return true
  }

  const rawEntries = [] // Array<{ path, bytes }>
  const entries = {}

  // 1) Assets (ID-based filenames; validate PNG header & frame rects)
  const publicAssets = []
  const publicAssetFrames = new Map()
  if (assetIds.length > 0) {
    reserveUniquePath('assets/index.json', 'assets/index.json')
    const includeSingleFrames = Boolean(verifiedPlan.options.includeSingleFrames)
    const includeAnimations = verifiedPlan.options.includeAnimations !== false

    for (const aid of assetIds) {
      const asset = assetById.get(aid)
      if (!asset) {
        errors.push(makeError('MISSING_TILE_ASSET', 'assets', `找不到素材元数据: ${aid}`, { entityId: aid }))
        continue
      }
      const raw = lookupBytes(assetBytesById, asset)
      if (!raw || raw.byteLength === 0) {
        errors.push(makeError('PARTIAL_WRITE', 'assets', `素材「${asset.name}」(${asset.id}) 缺少 PNG 字节`, { entityId: asset.id }))
        continue
      }
      const pngBytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw)
      const dims = parsePngDimensions(pngBytes)
      if (!dims || dims.width !== asset.width || dims.height !== asset.height) {
        errors.push(makeError(
          'INVALID_PNG_DIMENSIONS',
          'assets',
          `素材「${asset.name}」(${asset.id}) PNG 头尺寸（${dims ? `${dims.width}×${dims.height}` : '无效PNG'}）与元数据声明（${asset.width}×${asset.height}）不符`,
          { entityId: asset.id }
        ))
        continue
      }

      const assetSeg = idFileSegment(asset.id, 'asset')
      const relPath = `assets/${assetSeg}.png`
      if (!reserveUniquePath(relPath, asset.id)) continue
      rawEntries.push({ path: relPath, bytes: pngBytes })

      let decoded
      try {
        decoded = await decodePngToRgba(pngBytes)
      } catch (err) {
        errors.push(makeError('INVALID_PNG_DIMENSIONS', 'assets', `素材 ${asset.id} PNG 解码失败: ${err?.message || String(err)}`, { path: relPath, entityId: asset.id }))
        continue
      }
      if (decoded.width !== asset.width || decoded.height !== asset.height) {
        errors.push(makeError('INVALID_PNG_DIMENSIONS', 'assets', `素材 ${asset.id} 解码尺寸与元数据不符`, { path: relPath, entityId: asset.id }))
        continue
      }

      const sourceFrames = Array.isArray(asset.frames) && asset.frames.length > 0
        ? asset.frames
        : [{
            id: `${assetSeg}_0`,
            x: 0,
            y: 0,
            w: asset.width,
            h: asset.height,
            anchorX: 0,
            anchorY: 0,
            durationMs: 0,
            direction: null
          }]

      const publicFrames = []
      const frameSet = new Set()
      for (const f of sourceFrames) {
        if (
          !Number.isInteger(f.x) || !Number.isInteger(f.y) ||
          !Number.isInteger(f.w) || !Number.isInteger(f.h) ||
          f.x < 0 || f.y < 0 || f.w <= 0 || f.h <= 0 ||
          f.x + f.w > asset.width || f.y + f.h > asset.height
        ) {
          errors.push(makeError('INVALID_PNG_DIMENSIONS', 'assets', `素材 ${asset.id} 帧 ${f.id} 矩形越界`, { path: relPath, entityId: asset.id }))
          continue
        }
        const transparent = isRectFullyTransparent(decoded.pixels, decoded.width, f)
        const direction = includeAnimations && typeof f.direction === 'string' && f.direction.trim()
          ? f.direction.trim()
          : null
        const durationMs = includeAnimations && Number.isFinite(f.durationMs) && f.durationMs >= 0
          ? Math.round(f.durationMs)
          : 0
        const frameEntry = {
          id: String(f.id),
          x: f.x,
          y: f.y,
          w: f.w,
          h: f.h,
          anchorX: Number.isFinite(f.anchorX) ? f.anchorX : 0,
          anchorY: Number.isFinite(f.anchorY) ? f.anchorY : 0,
          durationMs,
          direction,
          transparent
        }
        if (includeSingleFrames) {
          const cleanPixels = extractCleanFramePixels(decoded.pixels, decoded.width, decoded.height, f)
          const framePng = encodeRgbaToPng(f.w, f.h, cleanPixels)
          const framePath = `assets/frames/${assetSeg}/${idFileSegment(f.id, 'frame')}.png`
          if (reserveUniquePath(framePath, `${asset.id}:${f.id}`)) {
            rawEntries.push({ path: framePath, bytes: framePng })
            frameEntry.file = framePath
          }
        }
        publicFrames.push(frameEntry)
        frameSet.add(frameEntry.id)
      }

      const assetRecord = {
        id: String(asset.id),
        name: String(asset.name),
        kind: String(asset.kind || 'other'),
        file: relPath,
        width: asset.width,
        height: asset.height,
        frames: publicFrames
      }
      if (includeAnimations && hasAnimationData(asset)) {
        const walkInfo = readWalkAnimationFromAsset(asset)
        assetRecord.animation = {
          loop: Boolean(walkInfo.loop),
          directions: walkInfo.presentDirections.filter(dir => publicFrames.some(pf => pf.direction === dir))
        }
      }
      publicAssets.push(assetRecord)
      publicAssetFrames.set(asset.id, frameSet)
    }

    if (publicAssets.length > 0) {
      rawEntries.push({
        path: 'assets/index.json',
        bytes: textEncoder.encode(JSON.stringify(publicAssets, null, 2) + '\n')
      })
      entries.assets = 'assets/index.json'
    }
  }

  // 2) Maps (ID-based filenames; strict dimension, cell length, and tile frame verification)
  const publicMapsIndex = []
  const mapSet = new Set(mapIds)
  if (mapIds.length > 0) {
    reserveUniquePath('maps/index.json', 'maps/index.json')
    for (const mid of mapIds) {
      const m = mapById.get(mid)
      if (!m) {
        errors.push(makeError('MISSING_MAP', 'maps', `找不到地图: ${mid}`, { entityId: mid }))
        continue
      }
      if (!Number.isInteger(m.width) || m.width <= 0 || !Number.isInteger(m.height) || m.height <= 0 ||
          !Number.isInteger(m.tileWidth) || m.tileWidth <= 0 || !Number.isInteger(m.tileHeight) || m.tileHeight <= 0) {
        errors.push(makeError('INVALID_MAP_DIMENSIONS', 'maps', `地图「${m.name}」(${m.id}) 尺寸非法`, { entityId: m.id }))
        continue
      }
      const expectedLen = m.width * m.height
      if (!Array.isArray(m.collision) || m.collision.length !== expectedLen) {
        errors.push(makeError('INVALID_CELL_LENGTH', 'maps', `地图「${m.name}」(${m.id}) 碰撞数组长度与 ${m.width}×${m.height} 不符`, { entityId: m.id }))
        continue
      }
      let mapBroken = false
      for (const layer of (Array.isArray(m.layers) ? m.layers : [])) {
        if (!Array.isArray(layer?.cells) || layer.cells.length !== expectedLen) {
          errors.push(makeError('INVALID_CELL_LENGTH', 'maps', `地图「${m.name}」图层 ${layer?.id} 格子长度与 ${m.width}×${m.height} 不符`, { entityId: m.id }))
          mapBroken = true
          continue
        }
        for (const cell of layer.cells) {
          if (!cell) continue
          if (!publicAssetFrames.has(cell.assetId)) {
            errors.push(makeError('MISSING_TILE_ASSET', 'maps', `地图「${m.name}」(${m.id}) 缺少瓦片图集 ${cell.assetId}`, { entityId: m.id }))
            mapBroken = true
            break
          }
          if (cell.frameId && !publicAssetFrames.get(cell.assetId).has(cell.frameId)) {
            errors.push(makeError('MISSING_TILE_FRAME', 'maps', `地图「${m.name}」(${m.id}) 缺少瓦片帧 ${cell.assetId}:${cell.frameId}`, { entityId: m.id }))
            mapBroken = true
            break
          }
        }
      }
      if (mapBroken) continue

      const relPath = `maps/${idFileSegment(m.id, 'map')}.json`
      if (!reserveUniquePath(relPath, m.id)) continue
      const mData = publicMap(doc, m)
      rawEntries.push({
        path: relPath,
        bytes: textEncoder.encode(JSON.stringify(mData, null, 2) + '\n')
      })
      publicMapsIndex.push({ id: String(m.id), name: String(m.name), file: relPath })
    }

    if (publicMapsIndex.length > 0) {
      rawEntries.push({
        path: 'maps/index.json',
        bytes: textEncoder.encode(JSON.stringify(publicMapsIndex, null, 2) + '\n')
      })
      entries.maps = 'maps/index.json'
    }
  }

  // 3) Characters (strict public whitelist)
  const charSet = new Set(characterIds)
  let publicCharacters = []
  if (characterIds.length > 0) {
    reserveUniquePath('characters/index.json', 'characters/index.json')
    publicCharacters = (doc.characters ?? [])
      .filter(ch => charSet.has(ch.id))
      .map(ch => publicCharacterRecord(ch, {
        includeAssets: verifiedPlan.options.includeCharacterAssets && publicAssets.length > 0,
        includeAnimations: verifiedPlan.options.includeAnimations,
        includedMapIds: mapSet,
        activities: doc.activities,
        includeHiddenSecret: verifiedPlan.options.includeHiddenSecret,
        includedCharacterIds: charSet
      }))
    rawEntries.push({
      path: 'characters/index.json',
      bytes: textEncoder.encode(JSON.stringify(publicCharacters, null, 2) + '\n')
    })
    entries.characters = 'characters/index.json'
  }

  // 4) Events (strict public whitelist)
  const eventSet = new Set(eventIds)
  let publicEvents = []
  if (eventIds.length > 0) {
    reserveUniquePath('events/index.json', 'events/index.json')
    publicEvents = (doc.events ?? [])
      .filter(evt => eventSet.has(evt.id))
      .map(evt => publicEventRecord(evt, {
        includedEventIds: eventSet,
        includedCharacterIds: charSet,
        includedMapIds: mapSet
      }))
    rawEntries.push({
      path: 'events/index.json',
      bytes: textEncoder.encode(JSON.stringify(publicEvents, null, 2) + '\n')
    })
    entries.events = 'events/index.json'
  }

  if (errors.length > 0) {
    return {
      ok: false,
      canDownload: false,
      zipBytes: null,
      filename: null,
      plan: verifiedPlan,
      errors,
      warnings,
      report: { format: PACK_FORMAT, ok: false, lock: plan.lock, errors, warnings }
    }
  }

  // Sort non-manifest entries strictly by ASCII path and build canonical manifest.json
  rawEntries.sort((a, b) => asciiCompare(a.path, b.path))
  const orderedEntries = {}
  for (const key of FIXED_ENTRY_ORDER) {
    if (entries[key]) orderedEntries[key] = entries[key]
  }
  const manifestFiles = rawEntries.map(item => ({
    path: item.path,
    size: item.bytes.byteLength,
    sha256: sha256Hex(item.bytes)
  }))

  const manifest = {
    format: PACK_FORMAT,
    name: packName,
    entries: orderedEntries,
    files: manifestFiles
  }
  const manifestBytes = textEncoder.encode(JSON.stringify(manifest, null, 2) + '\n')

  let finalEntries = [{ path: 'manifest.json', bytes: manifestBytes }, ...rawEntries]
  if (typeof options.transformEntries === 'function') {
    finalEntries = options.transformEntries(finalEntries, manifest)
  }

  // Pre-ZIP formal self-check (MUST pass before creating ZIP or permitting download)
  const selfCheck = selfCheckFormalPack(finalEntries)
  if (!selfCheck.ok) {
    return {
      ok: false,
      canDownload: false,
      zipBytes: null,
      filename: null,
      manifest,
      plan: verifiedPlan,
      selfCheck,
      errors: selfCheck.errors,
      warnings: [...warnings, ...selfCheck.warnings],
      report: {
        format: PACK_FORMAT,
        ok: false,
        lock: plan.lock,
        entries: orderedEntries,
        files: manifestFiles,
        errors: selfCheck.errors,
        warnings: [...warnings, ...selfCheck.warnings]
      }
    }
  }

  // Generate ZIP in deterministic ASCII path order
  const Ctor = options.JSZip || globalThis.JSZip
  if (typeof Ctor !== 'function') {
    const err = makeError('MISSING_JSZIP', 'zip', '缺少 ZIP 打包库')
    return {
      ok: false,
      canDownload: false,
      zipBytes: null,
      filename: null,
      manifest,
      selfCheck,
      errors: [err],
      warnings,
      report: { format: PACK_FORMAT, ok: false, lock: plan.lock, errors: [err], warnings }
    }
  }

  const zip = new Ctor()
  const sortedForZip = [...finalEntries].sort((a, b) => asciiCompare(a.path, b.path))
  const entryDate = options.zipDate instanceof Date ? options.zipDate : new Date()
  for (const item of sortedForZip) {
    zip.file(item.path, item.bytes, { date: entryDate })
  }

  let zipBytes = await zip.generateAsync({
    type: 'uint8array',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 }
  })
  if (typeof options.transformZipBytes === 'function') {
    zipBytes = options.transformZipBytes(zipBytes, manifest)
  }

  // Post-ZIP readback self-check (catches truncated/partial ZIP writes & raw duplicate paths)
  const zipCheck = await verifyWrittenZip(zipBytes, manifest, Ctor)
  if (!zipCheck.ok) {
    return {
      ok: false,
      canDownload: false,
      zipBytes: null,
      filename: null,
      manifest,
      plan: verifiedPlan,
      selfCheck,
      zipCheck,
      errors: zipCheck.errors,
      warnings,
      report: {
        format: PACK_FORMAT,
        ok: false,
        lock: plan.lock,
        entries: orderedEntries,
        files: manifestFiles,
        errors: zipCheck.errors,
        warnings
      }
    }
  }

  // Derive downloadable ZIP filename from immutable projectId/pack ID-safe slug
  const safeBase = sanitizePackSegment(plan.lock.projectId || packName, 'release-pack')
  const filename = `${safeBase}.packforge-v2.zip`

  const summary = {
    format: PACK_FORMAT,
    name: packName,
    entries: orderedEntries,
    assetCount: publicAssets.length,
    mapCount: publicMapsIndex.length,
    characterCount: publicCharacters.length,
    eventCount: publicEvents.length,
    fileCount: manifestFiles.length,
    unpackedBytes: selfCheck.totalBytes,
    zipBytes: zipBytes.byteLength
  }

  return {
    ok: true,
    canDownload: true,
    zipBytes,
    filename,
    manifest,
    plan: verifiedPlan,
    lock: plan.lock,
    selfCheck,
    zipCheck,
    summary,
    errors: [],
    warnings,
    report: {
      format: PACK_FORMAT,
      ok: true,
      canDownload: true,
      filename,
      lock: plan.lock,
      summary,
      entries: orderedEntries,
      files: manifestFiles,
      errors: [],
      warnings
    }
  }
}

/**
 * Unpacks two ZIP buffers and compares all unpacked file paths and SHA-256 digests.
 * Explicitly ignores ZIP entry timestamps/headers so timestamp differences are NEVER treated
 * as content errors (工单/R02.md constraint).
 */
export async function compareUnpackedPacks(zipBytesA, zipBytesB, JSZipCtor = null) {
  const Ctor = JSZipCtor || globalThis.JSZip
  const checkA = await verifyWrittenZip(zipBytesA, null, Ctor)
  const checkB = await verifyWrittenZip(zipBytesB, null, Ctor)
  if (!checkA.ok || !checkB.ok) {
    return {
      ok: false,
      contentEqual: false,
      identicalPaths: false,
      identicalDigests: false,
      rawZipBytesEqual: false,
      errors: [...checkA.errors, ...checkB.errors],
      diffs: []
    }
  }

  const unpackDigests = async bytes => {
    const zip = await Ctor.loadAsync(bytes)
    const out = new Map()
    const names = Object.keys(zip.files).filter(n => !zip.files[n].dir).sort(asciiCompare)
    for (const name of names) {
      const content = await zip.file(name).async('uint8array')
      out.set(name, { path: name, size: content.byteLength, sha256: sha256Hex(content) })
    }
    return out
  }

  const mapA = await unpackDigests(zipBytesA)
  const mapB = await unpackDigests(zipBytesB)
  const allPaths = Array.from(new Set([...mapA.keys(), ...mapB.keys()])).sort(asciiCompare)
  const diffs = []

  for (const p of allPaths) {
    const a = mapA.get(p)
    const b = mapB.get(p)
    if (!a) diffs.push({ path: p, kind: 'only_in_b', b })
    else if (!b) diffs.push({ path: p, kind: 'only_in_a', a })
    else if (a.size !== b.size || a.sha256 !== b.sha256) diffs.push({ path: p, kind: 'content_diff', a, b })
  }

  const bytesA = zipBytesA instanceof Uint8Array ? zipBytesA : new Uint8Array(zipBytesA)
  const bytesB = zipBytesB instanceof Uint8Array ? zipBytesB : new Uint8Array(zipBytesB)
  const rawZipBytesEqual = bytesA.byteLength === bytesB.byteLength && sha256Hex(bytesA) === sha256Hex(bytesB)
  const identicalPaths = diffs.every(d => d.kind !== 'only_in_a' && d.kind !== 'only_in_b')
  const identicalDigests = diffs.length === 0

  return {
    ok: true,
    contentEqual: identicalPaths && identicalDigests,
    identicalPaths,
    identicalDigests,
    rawZipBytesEqual,
    filesA: Array.from(mapA.values()),
    filesB: Array.from(mapB.values()),
    diffs
  }
}
