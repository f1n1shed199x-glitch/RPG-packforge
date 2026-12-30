// PNG Asset Library & Byte-Exact Original Management (Node + Browser ESM)
// Validates PNG signature, chunk CRC-32, IHDR/IDAT/IEND framing, dimensions, alpha channel,
// and full decode; preserves original PNG bytes without 32px rescaling.

import { sha256Hex } from '../core/hash.js'
import { DOCUMENT_FORMAT_V2, MAX_ASSET_DIM, MAX_NAME_LEN, SHA256_RE } from '../core/schema.js'

export const MAX_PNG_BYTES = 16 * 1024 * 1024
export const MAX_IMAGE_PIXELS = 64_000_000

export const ASSET_CATEGORIES = Object.freeze([
  { id: 'tile', label: '单格图块' },
  { id: 'tileset', label: '图集' },
  { id: 'sprite', label: '角色精灵' },
  { id: 'portrait', label: '立绘头像' },
  { id: 'ui', label: '界面元素' },
  { id: 'other', label: '其他' }
])

const CATEGORY_LABEL_MAP = new Map(ASSET_CATEGORIES.map(c => [c.id, c.label]))

export function getCategoryLabel(kind) {
  return CATEGORY_LABEL_MAP.get(kind) ?? String(kind || '其他')
}

export function normalizeAssetKind(kind) {
  const k = typeof kind === 'string' ? kind.trim().toLowerCase() : ''
  if (!k || k.length > 64) return 'tile'
  return k
}

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const CRC_TABLE = new Uint32Array(256)
for (let n = 0; n < 256; n++) {
  let c = n
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
  CRC_TABLE[n] = c >>> 0
}

function crc32Range(bytes, start, end) {
  let c = 0xffffffff
  for (let i = start; i < end; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

function isValidPngBitDepth(colorType, bitDepth) {
  switch (colorType) {
    case 0: return bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8 || bitDepth === 16
    case 2: return bitDepth === 8 || bitDepth === 16
    case 3: return bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8
    case 4: return bitDepth === 8 || bitDepth === 16
    case 6: return bitDepth === 8 || bitDepth === 16
    default: return false
  }
}

export function hasPngSignature(bytesInput) {
  const bytes = bytesInput instanceof Uint8Array ? bytesInput : new Uint8Array(bytesInput || 0)
  if (bytes.length < 8) return false
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return false
  }
  return true
}

export function inspectPngBytes(bytesInput, options = {}) {
  const maxBytes = options.maxBytes ?? MAX_PNG_BYTES
  const maxDim = options.maxDim ?? MAX_ASSET_DIM
  const maxPixels = options.maxPixels ?? MAX_IMAGE_PIXELS
  const bytes = bytesInput instanceof Uint8Array
    ? bytesInput
    : (bytesInput instanceof ArrayBuffer ? new Uint8Array(bytesInput) : null)

  if (!bytes || bytes.length === 0) {
    return { ok: false, code: 'EMPTY_FILE', reason: '文件内容为空' }
  }
  if (bytes.length > maxBytes) {
    return { ok: false, code: 'FILE_TOO_LARGE', reason: `PNG 文件超出大小上限（${maxBytes} 字节）` }
  }
  if (!hasPngSignature(bytes)) {
    return { ok: false, code: 'INVALID_PNG_SIGNATURE', reason: '非 PNG 文件或文件头签名无效（拒绝改扩展名入库）' }
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let offset = 8
  let sawIhdr = false
  let sawPlte = false
  let sawIdat = false
  let sawTrns = false
  let sawIend = false
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = 0
  const idatChunks = []

  while (offset < bytes.length) {
    if (offset + 12 > bytes.length) {
      return { ok: false, code: 'TRUNCATED_PNG', reason: 'PNG 文件已截断（块头不完整）' }
    }
    const len = view.getUint32(offset, false)
    const next = offset + 12 + len
    if (len > 0x7fffffff || next > bytes.length) {
      return { ok: false, code: 'TRUNCATED_PNG', reason: 'PNG 文件已截断（数据块长度超出文件末尾）' }
    }

    let type = ''
    for (let i = 0; i < 4; i++) {
      const ch = bytes[offset + 4 + i]
      const isAlpha = (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122)
      if (!isAlpha) {
        return { ok: false, code: 'INVALID_PNG_CHUNK', reason: 'PNG 数据块类型非法' }
      }
      type += String.fromCharCode(ch)
    }

    const expectedCrc = view.getUint32(offset + 8 + len, false)
    const actualCrc = crc32Range(bytes, offset + 4, offset + 8 + len)
    if (actualCrc !== expectedCrc) {
      return { ok: false, code: 'CORRUPTED_PNG_CRC', reason: `PNG 数据块 ${type} CRC 校验失败，文件可能已损坏` }
    }

    if (offset === 8) {
      if (type !== 'IHDR' || len !== 13) {
        return { ok: false, code: 'INVALID_PNG_IHDR', reason: 'PNG 首个数据块必须为 13 字节 IHDR' }
      }
      width = view.getUint32(offset + 8, false)
      height = view.getUint32(offset + 12, false)
      bitDepth = bytes[offset + 16]
      colorType = bytes[offset + 17]
      const compression = bytes[offset + 18]
      const filter = bytes[offset + 19]
      const interlace = bytes[offset + 20]

      if (width < 1 || height < 1 || width > maxDim || height > maxDim || width * height > maxPixels) {
        return { ok: false, code: 'IMAGE_DIMENSION_EXCEEDED', reason: `PNG 尺寸无效或超出上限（${width}×${height}）` }
      }
      if (!isValidPngBitDepth(colorType, bitDepth) || compression !== 0 || filter !== 0 || (interlace !== 0 && interlace !== 1)) {
        return { ok: false, code: 'INVALID_PNG_IHDR', reason: 'PNG IHDR 色彩或编码参数无效' }
      }
      sawIhdr = true
    } else if (type === 'IHDR') {
      return { ok: false, code: 'INVALID_PNG_IHDR', reason: 'PNG 包含重复的 IHDR 块' }
    } else if (type === 'PLTE') {
      if (len === 0 || len % 3 !== 0 || len > 768) {
        return { ok: false, code: 'INVALID_PNG_PLTE', reason: 'PNG 调色板 PLTE 长度无效' }
      }
      sawPlte = true
    } else if (type === 'tRNS') {
      sawTrns = true
    } else if (type === 'IDAT') {
      sawIdat = true
      idatChunks.push(bytes.subarray(offset + 8, offset + 8 + len))
    } else if (type === 'IEND') {
      if (len !== 0) {
        return { ok: false, code: 'INVALID_PNG_IEND', reason: 'PNG IEND 块长度必须为 0' }
      }
      sawIend = true
      offset = next
      break
    }

    offset = next
  }

  if (!sawIhdr || !sawIend) {
    return { ok: false, code: 'TRUNCATED_PNG', reason: 'PNG 缺少完整 IHDR/IEND 结束标记（文件可能已截断）' }
  }
  if (offset !== bytes.length) {
    return { ok: false, code: 'TRAILING_PNG_DATA', reason: 'PNG IEND 之后存在多余未声明字节' }
  }
  if (!sawIdat) {
    return { ok: false, code: 'MISSING_PNG_IDAT', reason: 'PNG 缺少像素数据块 IDAT' }
  }
  if (colorType === 3 && !sawPlte) {
    return { ok: false, code: 'MISSING_PNG_PLTE', reason: '索引色 PNG 缺少调色板 PLTE 块' }
  }

  const hasAlpha = colorType === 4 || colorType === 6 || sawTrns
  const alphaMode = colorType === 6
    ? 'rgba'
    : colorType === 4
      ? 'gray-alpha'
      : sawTrns
        ? 'trns'
        : 'opaque'

  return {
    ok: true,
    width,
    height,
    bitDepth,
    colorType,
    hasAlpha,
    alphaMode,
    hasTRNS: sawTrns,
    byteSize: bytes.byteLength,
    sha256: sha256Hex(bytes),
    idatChunks
  }
}

export function normalizeRelativeSourcePath(rawPath, fallbackName = 'unnamed.png') {
  const input = typeof rawPath === 'string' && rawPath.trim() ? rawPath.trim() : String(fallbackName || 'unnamed.png').trim()
  // Strip Windows drive letters (e.g. C:\), UNC prefixes, and normalize slashes
  let cleaned = input.replace(/\\/g, '/').replace(/^[a-zA-Z]:\/+/, '').replace(/^\/+/, '')
  const segments = cleaned
    .split('/')
    .map(seg => seg.trim())
    .filter(seg => seg && seg !== '.' && seg !== '..')
  if (!segments.length) {
    const fb = String(fallbackName || 'unnamed.png').replace(/\\/g, '/').split('/').pop()?.trim()
    return fb || 'unnamed.png'
  }
  return segments.join('/').slice(0, 400)
}

export function deriveAssetDisplayName(relativePath, fallbackName = '未命名素材') {
  const normalized = normalizeRelativeSourcePath(relativePath, fallbackName)
  const base = normalized.split('/').pop() || fallbackName
  const stem = /\.png$/i.test(base) && base.length > 4 ? base.slice(0, -4) : base
  const trimmed = stem.trim()
  if (!trimmed) return '未命名素材'
  return trimmed.slice(0, MAX_NAME_LEN)
}

export function normalizeTags(tagsInput) {
  let rawList = []
  if (Array.isArray(tagsInput)) {
    rawList = tagsInput
  } else if (typeof tagsInput === 'string') {
    rawList = tagsInput.split(/[,，;；\n]+/)
  }
  const seen = new Set()
  const out = []
  for (const item of rawList) {
    if (typeof item !== 'string') continue
    const t = item.trim().slice(0, 64)
    if (!t || seen.has(t)) continue
    seen.add(t)
    out.push(t)
  }
  return out
}

export function createStableAssetId(idFactory) {
  if (typeof idFactory === 'function') return String(idFactory())
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `asset_${globalThis.crypto.randomUUID()}`
  }
  const rand = Array.from({ length: 16 }, () => Math.floor(Math.random() * 256).toString(16).padStart(2, '0')).join('')
  return `asset_${rand}`
}

async function defaultBrowserDecodePng(bytes, info) {
  if (typeof globalThis.createImageBitmap !== 'function') {
    return { ok: true, width: info.width, height: info.height }
  }
  let bmp
  try {
    bmp = await globalThis.createImageBitmap(new Blob([bytes], { type: 'image/png' }))
  } catch {
    return { ok: false, code: 'PNG_DECODE_FAILED', reason: 'PNG 像素解码失败，文件数据已损坏' }
  }
  try {
    if (bmp.width !== info.width || bmp.height !== info.height) {
      return {
        ok: false,
        code: 'PNG_DIMENSION_MISMATCH',
        reason: `PNG 解码尺寸（${bmp.width}×${bmp.height}）与文件头（${info.width}×${info.height}）不一致`
      }
    }
    return { ok: true, width: bmp.width, height: bmp.height }
  } finally {
    if (typeof bmp.close === 'function') bmp.close()
  }
}

export async function preparePngAssetImport(items, options = {}) {
  const kind = normalizeAssetKind(options.kind || 'tile')
  const baseTags = normalizeTags(options.tags || [])
  const decodePng = typeof options.decodePng === 'function' ? options.decodePng : defaultBrowserDecodePng
  const existingHashes = new Set(options.existingHashes || [])

  const succeeded = []
  const failed = []
  const objects = new Map() // sha256 -> Uint8Array (deduplicated exact original bytes)
  const reusedHashes = new Set()

  const list = Array.from(items || [])
  for (const item of list) {
    const rawName = item?.name || item?.file?.name || 'unnamed.png'
    const rawRel = item?.relativePath || item?.webkitRelativePath || item?.file?.webkitRelativePath || rawName
    const relativePath = normalizeRelativeSourcePath(rawRel, rawName)

    let bytes
    try {
      if (item?.bytes instanceof Uint8Array) {
        bytes = item.bytes
      } else if (item?.bytes instanceof ArrayBuffer) {
        bytes = new Uint8Array(item.bytes)
      } else if (item?.file && typeof item.file.arrayBuffer === 'function') {
        bytes = new Uint8Array(await item.file.arrayBuffer())
      } else if (typeof item?.arrayBuffer === 'function') {
        bytes = new Uint8Array(await item.arrayBuffer())
      } else {
        failed.push({ name: rawName, relativePath, code: 'UNREADABLE_FILE', reason: '无法读取文件字节' })
        continue
      }
    } catch {
      failed.push({ name: rawName, relativePath, code: 'READ_FAILED', reason: '读取文件失败' })
      continue
    }

    const inspected = inspectPngBytes(bytes, options)
    if (!inspected.ok) {
      failed.push({
        name: rawName,
        relativePath,
        code: inspected.code,
        reason: inspected.reason
      })
      continue
    }

    let decoded
    try {
      decoded = await decodePng(bytes, inspected)
    } catch (err) {
      decoded = { ok: false, code: 'PNG_DECODE_FAILED', reason: err?.message || 'PNG 像素解码失败' }
    }
    if (!decoded || !decoded.ok) {
      failed.push({
        name: rawName,
        relativePath,
        code: decoded?.code || 'PNG_DECODE_FAILED',
        reason: decoded?.reason || 'PNG 像素解码失败'
      })
      continue
    }

    const sha256 = inspected.sha256
    const reused = existingHashes.has(sha256) || objects.has(sha256)
    if (reused) reusedHashes.add(sha256)
    if (!objects.has(sha256)) {
      objects.set(sha256, bytes)
    }
    existingHashes.add(sha256)

    const asset = {
      id: createStableAssetId(options.idFactory),
      name: deriveAssetDisplayName(relativePath, rawName),
      kind,
      source: relativePath,
      sourceHash: sha256,
      currentHash: sha256,
      width: inspected.width,
      height: inspected.height,
      byteSize: inspected.byteSize,
      hasAlpha: inspected.hasAlpha,
      alphaMode: inspected.alphaMode,
      colorType: inspected.colorType,
      bitDepth: inspected.bitDepth,
      tags: [...baseTags]
    }

    succeeded.push({ asset, reused, relativePath, sha256, byteSize: inspected.byteSize })
  }

  return {
    succeeded,
    failed,
    assets: succeeded.map(s => s.asset),
    objects,
    reusedHashes: Array.from(reusedHashes)
  }
}

export function appendAssetsToDoc(doc, newAssets) {
  if (!doc || doc.format !== DOCUMENT_FORMAT_V2) {
    throw new Error('仅支持向 v2 工程文档登记素材库条目')
  }
  const next = structuredClone(doc)
  if (!Array.isArray(next.assets)) next.assets = []
  for (const a of newAssets) {
    next.assets.push(structuredClone(a))
  }
  return next
}

export function updateAssetMetadata(doc, assetId, patch = {}) {
  if (!doc || doc.format !== DOCUMENT_FORMAT_V2 || !Array.isArray(doc.assets)) {
    return { ok: false, reason: '当前工程不是 v2 格式', doc: null }
  }
  const idx = doc.assets.findIndex(a => a.id === assetId)
  if (idx < 0) {
    return { ok: false, reason: '找不到指定素材条目', doc: null }
  }
  const next = structuredClone(doc)
  const target = next.assets[idx]

  if (patch.name !== undefined) {
    const trimmed = typeof patch.name === 'string' ? patch.name.trim() : ''
    if (!trimmed || trimmed.length > MAX_NAME_LEN) {
      return { ok: false, reason: `素材名称须为 1–${MAX_NAME_LEN} 个字符`, doc: null }
    }
    target.name = trimmed
  }
  if (patch.kind !== undefined) {
    target.kind = normalizeAssetKind(patch.kind)
  }
  if (patch.tags !== undefined) {
    target.tags = normalizeTags(patch.tags)
  }
  // Immutable identity & byte-exact hashes are NEVER overwritten by metadata edits
  return { ok: true, doc: next, asset: target }
}

export function findAssetReferences(doc, assetId) {
  const refs = []
  if (!doc || doc.format !== DOCUMENT_FORMAT_V2) return refs
  if (Array.isArray(doc.maps)) {
    for (const m of doc.maps) {
      if (Array.isArray(m.layers)) {
        for (const layer of m.layers) {
          if (Array.isArray(layer.cells)) {
            let count = 0
            for (const c of layer.cells) {
              if (c && c.assetId === assetId) count += 1
            }
            if (count > 0) {
              refs.push({ kind: 'map_layer', mapId: m.id, layerId: layer.id, count })
            }
          }
        }
      }
      if (Array.isArray(m.objects)) {
        for (const obj of m.objects) {
          if (obj && obj.spriteAssetId === assetId) {
            refs.push({ kind: 'map_object', mapId: m.id, objectId: obj.id })
          }
        }
      }
    }
  }
  if (Array.isArray(doc.characters)) {
    for (const ch of doc.characters) {
      if (ch.portraitId === assetId) refs.push({ kind: 'character_portrait', characterId: ch.id })
      if (ch.spriteId === assetId) refs.push({ kind: 'character_sprite', characterId: ch.id })
    }
  }
  return refs
}

export function removeAssetFromDoc(doc, assetId) {
  if (!doc || doc.format !== DOCUMENT_FORMAT_V2 || !Array.isArray(doc.assets)) {
    return { ok: false, reason: '当前工程不是 v2 格式', refs: [] }
  }
  const idx = doc.assets.findIndex(a => a.id === assetId)
  if (idx < 0) {
    return { ok: false, reason: '找不到指定素材条目', refs: [] }
  }
  const refs = findAssetReferences(doc, assetId)
  if (refs.length > 0) {
    return {
      ok: false,
      reason: `该素材仍被 ${refs.length} 处地图或人物引用，无法直接移除`,
      refs
    }
  }
  const next = structuredClone(doc)
  const [removed] = next.assets.splice(idx, 1)
  return { ok: true, doc: next, removed, refs: [] }
}

export function filterAssets(assets, { query = '', kind = 'all', tag = '' } = {}) {
  if (!Array.isArray(assets)) return []
  const q = String(query || '').trim().toLowerCase()
  const k = String(kind || 'all').trim().toLowerCase()
  const t = String(tag || '').trim().toLowerCase()

  return assets.filter(asset => {
    if (!asset || typeof asset !== 'object') return false
    if (k && k !== 'all' && String(asset.kind || '').toLowerCase() !== k) return false
    if (t) {
      const tags = Array.isArray(asset.tags) ? asset.tags : []
      if (!tags.some(x => String(x).toLowerCase() === t)) return false
    }
    if (q) {
      const haystack = [
        asset.name,
        asset.source,
        asset.id,
        asset.kind,
        getCategoryLabel(asset.kind),
        asset.sourceHash,
        ...(Array.isArray(asset.tags) ? asset.tags : [])
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
      if (!haystack.includes(q)) return false
    }
    return true
  })
}

export async function uploadProjectObjects(projectId, objectsMap, { signal, fetchImpl = globalThis.fetch } = {}) {
  if (!projectId) throw new Error('当前工程尚未保存编号，无法上传二进制素材')
  const results = []
  for (const [sha256, bytes] of objectsMap.entries()) {
    if (!SHA256_RE.test(sha256)) throw new Error(`无效的对象摘要：${sha256}`)
    const contentType = hasPngSignature(bytes) ? 'image/png' : 'application/octet-stream'
    const res = await fetchImpl(`/projects/${encodeURIComponent(projectId)}/objects/${sha256}`, {
      method: 'PUT',
      headers: { 'Content-Type': contentType },
      body: bytes,
      signal
    })
    let payload = null
    try {
      payload = await res.json()
    } catch {
      payload = null
    }
    if (!res.ok) {
      const msg = typeof payload === 'string' ? payload : (payload?.message || `上传对象失败（HTTP ${res.status}）`)
      throw new Error(msg)
    }
    results.push({ sha256, existed: Boolean(payload?.existed), size: payload?.size ?? bytes.byteLength })
  }
  return results
}

export async function fetchProjectAssetBytes(projectId, sha256, { signal, fetchImpl = globalThis.fetch } = {}) {
  if (!projectId || !SHA256_RE.test(sha256)) {
    throw new Error('工程编号或素材摘要无效')
  }
  const res = await fetchImpl(`/projects/${encodeURIComponent(projectId)}/objects/${sha256}`, { signal })
  if (res.status !== 200) {
    throw new Error(`读取素材原件失败（HTTP ${res.status}）`)
  }
  const bytes = new Uint8Array(await res.arrayBuffer())
  if (bytes.byteLength === 0) {
    throw new Error('读取到的素材原件为空（0 字节）')
  }
  const actualHash = sha256Hex(bytes)
  if (actualHash !== sha256) {
    throw new Error('素材原件 SHA-256 校验不一致，文件可能已损坏')
  }
  return bytes
}
