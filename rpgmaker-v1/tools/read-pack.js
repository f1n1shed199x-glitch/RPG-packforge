#!/usr/bin/env node
// Standalone PackForge Release Pack Reader & Verifier (`packforge-resource/2`)
//
// HARD CONSTRAINT (P08):
// - MUST NOT import any editor/application modules (`src/*`, `app.js`, `model.js`, `server.js`).
// - Uses ONLY Node.js built-ins + generic `jszip` against the public `packforge-resource/2` spec.
// - Validates raw ZIP Central Directory, manifest, SHA-256 digests, PNG pixels, transparent frames,
//   frame durations, and cross-references BEFORE writing a single file to `--out <emptyDir>`.
//
// CLI usage:
//   node tools/read-pack.js <zipPath> [--out <emptyDir>] [--character <charId>] [--event <eventId>] [--render] [--report <report.json>] [--json]

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { inflateSync, deflateSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'
import JSZip from 'jszip'

const SUPPORTED_FORMAT = 'packforge-resource/2'
const SHA256_RE = /^[a-f0-9]{64}$/
const EOCD_SIG = 0x06054b50
const CD_SIG = 0x02014b50
const LFH_SIG = 0x04034b50
const UNIX_FILE_TYPE_MASK = 0o170000
const UNIX_SYMLINK_TYPE = 0o120000
const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

const DEFAULT_MAX_ZIP_BYTES = 64 * 1024 * 1024
const DEFAULT_MAX_UNCOMPRESSED_BYTES = 128 * 1024 * 1024
const DEFAULT_MAX_ENTRY_BYTES = 32 * 1024 * 1024
const DEFAULT_MAX_ENTRIES = 2000
const DEFAULT_MAX_PNG_PIXELS = 64_000_000

const CRC_TABLE = new Uint32Array(256)
for (let n = 0; n < 256; n++) {
  let c = n
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
  CRC_TABLE[n] = c >>> 0
}

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

export class PackReadError extends Error {
  constructor(code, message, target = '$') {
    super(message)
    this.name = 'PackReadError'
    this.code = code
    this.target = target
  }
}

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

function validateRelativePath(rawName) {
  if (typeof rawName !== 'string' || rawName.length === 0) {
    throw new PackReadError('INVALID_PATH', '路径不能为空', String(rawName))
  }
  if (/[\x00-\x1f]/.test(rawName)) {
    throw new PackReadError('INVALID_PATH', `路径包含非法控制字符: ${rawName}`, rawName)
  }
  if (rawName.includes('\\')) {
    throw new PackReadError('INVALID_PATH', `路径禁止反斜杠: ${rawName}`, rawName)
  }
  if (rawName.startsWith('/')) {
    throw new PackReadError('INVALID_PATH', `路径禁止以 / 开头: ${rawName}`, rawName)
  }
  if (/^[A-Za-z]:/.test(rawName)) {
    throw new PackReadError('INVALID_PATH', `路径禁止包含盘符: ${rawName}`, rawName)
  }
  const isDir = rawName.endsWith('/')
  const trimmed = isDir ? rawName.slice(0, -1) : rawName
  if (!trimmed) {
    throw new PackReadError('INVALID_PATH', `路径包含空段: ${rawName}`, rawName)
  }
  for (const seg of trimmed.split('/')) {
    if (seg === '' || seg === '.' || seg === '..') {
      throw new PackReadError('INVALID_PATH', `路径包含非法段（空段、. 或 ..）: ${rawName}`, rawName)
    }
    if (seg.includes(':')) {
      throw new PackReadError('INVALID_PATH', `路径包含非法冒号: ${rawName}`, rawName)
    }
  }
  return { isDir, cleanPath: trimmed }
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

function scanRawZipCentralDirectory(buf, limits = {}) {
  const maxEntries = limits.maxEntries ?? DEFAULT_MAX_ENTRIES
  const maxEntryBytes = limits.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES
  const maxUncompressedBytes = limits.maxUncompressedBytes ?? DEFAULT_MAX_UNCOMPRESSED_BYTES

  if (!Buffer.isBuffer(buf) || buf.length < 22) {
    throw new PackReadError('INVALID_ZIP', '文件不是有效的 ZIP 压缩包', '$')
  }
  const eocdOffset = findEocdOffset(buf)
  if (eocdOffset < 0) {
    throw new PackReadError('INVALID_ZIP', 'ZIP 目录结构损坏或文件被截断', '$')
  }

  const diskNum = buf.readUInt16LE(eocdOffset + 4)
  const cdDisk = buf.readUInt16LE(eocdOffset + 6)
  const entryCount = buf.readUInt16LE(eocdOffset + 10)
  const cdSize = buf.readUInt32LE(eocdOffset + 12)
  const cdOffset = buf.readUInt32LE(eocdOffset + 16)

  if (diskNum !== 0 || cdDisk !== 0) {
    throw new PackReadError('INVALID_ZIP', '不支持分卷 ZIP 压缩包', '$')
  }
  if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new PackReadError('INVALID_ZIP', '不支持 ZIP64 压缩包', '$')
  }
  if (entryCount > maxEntries) {
    throw new PackReadError('ZIP_TOO_MANY_ENTRIES', `ZIP 条目数量超过上限 (${maxEntries})`, '$')
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new PackReadError('INVALID_ZIP', 'ZIP 中央目录边界越界', '$')
  }

  const entries = []
  const seenExact = new Set()
  const seenNormalized = new Map()
  let declaredTotal = 0
  let pos = cdOffset

  for (let i = 0; i < entryCount; i++) {
    if (pos + 46 > cdOffset + cdSize) {
      throw new PackReadError('INVALID_ZIP', 'ZIP 中央目录条目截断', '$')
    }
    if (buf.readUInt32LE(pos) !== CD_SIG) {
      throw new PackReadError('INVALID_ZIP', 'ZIP 中央目录签名无效', '$')
    }
    const flags = buf.readUInt16LE(pos + 8)
    const uncompressedSize = buf.readUInt32LE(pos + 24)
    const nameLen = buf.readUInt16LE(pos + 28)
    const extraLen = buf.readUInt16LE(pos + 30)
    const commentLen = buf.readUInt16LE(pos + 32)
    const extAttr = buf.readUInt32LE(pos + 38)
    const localHeaderOffset = buf.readUInt32LE(pos + 42)

    const nextPos = pos + 46 + nameLen + extraLen + commentLen
    if (nextPos > cdOffset + cdSize) {
      throw new PackReadError('INVALID_ZIP', 'ZIP 条目元信息越界', '$')
    }
    if (localHeaderOffset + 30 > cdOffset || buf.readUInt32LE(localHeaderOffset) !== LFH_SIG) {
      throw new PackReadError('INVALID_ZIP', 'ZIP 本地文件头损坏或越界', '$')
    }
    if ((flags & 0x01) !== 0) {
      throw new PackReadError('ZIP_ENCRYPTED', '不支持加密 ZIP 压缩包', '$')
    }

    const rawName = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8')
    const unixMode = (extAttr >>> 16) & UNIX_FILE_TYPE_MASK
    if (unixMode === UNIX_SYMLINK_TYPE) {
      throw new PackReadError('ZIP_SYMLINK_FORBIDDEN', `ZIP 禁止符号链接条目: ${rawName}`, rawName)
    }

    const checkedPath = validateRelativePath(rawName)
    if (seenExact.has(checkedPath.cleanPath)) {
      throw new PackReadError('ZIP_DUPLICATE_ENTRY', `ZIP 存在重复条目: ${checkedPath.cleanPath}`, checkedPath.cleanPath)
    }
    seenExact.add(checkedPath.cleanPath)

    const normKey = checkedPath.cleanPath.normalize('NFC').toLowerCase()
    if (seenNormalized.has(normKey)) {
      throw new PackReadError(
        'ZIP_CASE_COLLISION',
        `ZIP 存在大小写或规范化冲突路径: ${seenNormalized.get(normKey)} 与 ${checkedPath.cleanPath}`,
        checkedPath.cleanPath
      )
    }
    seenNormalized.set(normKey, checkedPath.cleanPath)

    if (!checkedPath.isDir) {
      if (uncompressedSize > maxEntryBytes) {
        throw new PackReadError('ZIP_ENTRY_TOO_LARGE', `ZIP 单文件超限: ${checkedPath.cleanPath}`, checkedPath.cleanPath)
      }
      declaredTotal += uncompressedSize
      if (declaredTotal > maxUncompressedBytes) {
        throw new PackReadError('ZIP_UNCOMPRESSED_TOO_LARGE', 'ZIP 解压总大小超过安全上限', checkedPath.cleanPath)
      }
      entries.push({ path: checkedPath.cleanPath, rawName, declaredSize: uncompressedSize })
    }

    pos = nextPos
  }

  return entries
}

function paethPredictor(a, b, c) {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  if (pb <= pc) return b
  return c
}

/**
 * Pure-Node standalone PNG decoder (supports standard non-interlaced 8-bit grayscale/RGB/indexed/GA/RGBA PNG).
 * Verifies PNG signature, chunk CRCs, zlib decompression, and unfilters scanlines into RGBA8.
 */
function decodePngStandalone(buf, targetPath) {
  if (!Buffer.isBuffer(buf) || buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIG)) {
    throw new PackReadError('INVALID_PNG', `PNG 签名无效或文件过短: ${targetPath}`, targetPath)
  }

  let pos = 8
  let ihdr = null
  let palette = null
  let trns = null
  const idatChunks = []
  let sawIend = false

  while (pos + 12 <= buf.length) {
    const len = buf.readUInt32BE(pos)
    const type = buf.subarray(pos + 4, pos + 8).toString('ascii')
    const dataStart = pos + 8
    const dataEnd = dataStart + len
    if (dataEnd + 4 > buf.length) {
      throw new PackReadError('CORRUPTED_PNG', `PNG 块截断 (${type}): ${targetPath}`, targetPath)
    }
    const storedCrc = buf.readUInt32BE(dataEnd)
    const actualCrc = crc32(buf.subarray(pos + 4, dataEnd))
    if (storedCrc !== actualCrc) {
      throw new PackReadError('CORRUPTED_PNG', `PNG 块 CRC 校验失败 (${type}): ${targetPath}`, targetPath)
    }
    const chunkData = buf.subarray(dataStart, dataEnd)

    if (type === 'IHDR') {
      if (len !== 13) throw new PackReadError('INVALID_PNG', `IHDR 长度无效: ${targetPath}`, targetPath)
      ihdr = {
        width: chunkData.readUInt32BE(0),
        height: chunkData.readUInt32BE(4),
        bitDepth: chunkData[8],
        colorType: chunkData[9],
        compression: chunkData[10],
        filter: chunkData[11],
        interlace: chunkData[12]
      }
    } else if (type === 'PLTE') {
      palette = chunkData
    } else if (type === 'tRNS') {
      trns = chunkData
    } else if (type === 'IDAT') {
      idatChunks.push(chunkData)
    } else if (type === 'IEND') {
      sawIend = true
      break
    }
    pos = dataEnd + 4
  }

  if (!ihdr || !sawIend || idatChunks.length === 0) {
    throw new PackReadError('CORRUPTED_PNG', `PNG 缺少必需块 (IHDR/IDAT/IEND): ${targetPath}`, targetPath)
  }
  const { width, height, bitDepth, colorType, interlace } = ihdr
  if (width <= 0 || height <= 0 || width * height > DEFAULT_MAX_PNG_PIXELS) {
    throw new PackReadError('INVALID_PNG', `PNG 尺寸无效或超限 (${width}x${height}): ${targetPath}`, targetPath)
  }
  if (bitDepth !== 8 || interlace !== 0) {
    throw new PackReadError('UNSUPPORTED_PNG', `暂仅支持非隔行 8-bit PNG: ${targetPath}`, targetPath)
  }

  const channelsByType = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }
  const bpp = channelsByType[colorType]
  if (!bpp) {
    throw new PackReadError('UNSUPPORTED_PNG', `不支持的 PNG 颜色类型 (${colorType}): ${targetPath}`, targetPath)
  }

  const stride = width * bpp
  const expectedRawLen = height * (1 + stride)
  let raw
  try {
    raw = inflateSync(Buffer.concat(idatChunks), { maxOutputLength: expectedRawLen + 64 })
  } catch {
    throw new PackReadError('CORRUPTED_PNG', `PNG IDAT 解压失败: ${targetPath}`, targetPath)
  }
  if (raw.length < expectedRawLen) {
    throw new PackReadError('CORRUPTED_PNG', `PNG 像素流长度不足: ${targetPath}`, targetPath)
  }

  const recon = new Uint8Array(height * stride)
  for (let y = 0; y < height; y++) {
    const filterType = raw[y * (1 + stride)]
    const srcOff = y * (1 + stride) + 1
    const dstOff = y * stride
    for (let x = 0; x < stride; x++) {
      const xVal = raw[srcOff + x]
      const a = x >= bpp ? recon[dstOff + x - bpp] : 0
      const b = y > 0 ? recon[dstOff - stride + x] : 0
      const c = (x >= bpp && y > 0) ? recon[dstOff - stride + x - bpp] : 0
      let v
      if (filterType === 0) v = xVal
      else if (filterType === 1) v = (xVal + a) & 0xff
      else if (filterType === 2) v = (xVal + b) & 0xff
      else if (filterType === 3) v = (xVal + ((a + b) >>> 1)) & 0xff
      else if (filterType === 4) v = (xVal + paethPredictor(a, b, c)) & 0xff
      else throw new PackReadError('CORRUPTED_PNG', `非法 PNG 滤波类型 (${filterType}): ${targetPath}`, targetPath)
      recon[dstOff + x] = v
    }
  }

  const rgba = new Uint8Array(width * height * 4)
  if (colorType === 6) {
    rgba.set(recon)
  } else if (colorType === 2) {
    for (let i = 0, j = 0; i < width * height; i++, j += 3) {
      rgba[i * 4] = recon[j]
      rgba[i * 4 + 1] = recon[j + 1]
      rgba[i * 4 + 2] = recon[j + 2]
      rgba[i * 4 + 3] = 255
    }
  } else if (colorType === 0) {
    for (let i = 0; i < width * height; i++) {
      const g = recon[i]
      rgba[i * 4] = g
      rgba[i * 4 + 1] = g
      rgba[i * 4 + 2] = g
      rgba[i * 4 + 3] = 255
    }
  } else if (colorType === 4) {
    for (let i = 0, j = 0; i < width * height; i++, j += 2) {
      const g = recon[j]
      rgba[i * 4] = g
      rgba[i * 4 + 1] = g
      rgba[i * 4 + 2] = g
      rgba[i * 4 + 3] = recon[j + 1]
    }
  } else if (colorType === 3) {
    if (!palette) throw new PackReadError('CORRUPTED_PNG', `索引 PNG 缺少 PLTE 块: ${targetPath}`, targetPath)
    for (let i = 0; i < width * height; i++) {
      const idx = recon[i]
      rgba[i * 4] = palette[idx * 3] ?? 0
      rgba[i * 4 + 1] = palette[idx * 3 + 1] ?? 0
      rgba[i * 4 + 2] = palette[idx * 3 + 2] ?? 0
      rgba[i * 4 + 3] = trns && idx < trns.length ? trns[idx] : 255
    }
  }

  return { width, height, rgba }
}

function parseUtf8JsonNoBom(buf, targetPath) {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    throw new PackReadError('UTF8_BOM_FORBIDDEN', `JSON 文件禁止携带 UTF-8 BOM: ${targetPath}`, targetPath)
  }
  try {
    return JSON.parse(buf.toString('utf8'))
  } catch {
    throw new PackReadError('INVALID_JSON', `JSON 解析失败: ${targetPath}`, targetPath)
  }
}

function assertWithinDir(baseDir, targetPath) {
  const resolvedBase = path.resolve(baseDir)
  const resolvedTarget = path.resolve(targetPath)
  if (resolvedTarget === resolvedBase || !resolvedTarget.startsWith(resolvedBase + path.sep)) {
    throw new PackReadError('PATH_TRAVERSAL', `写出路径越界: ${targetPath}`, targetPath)
  }
  return resolvedTarget
}

function analyzeFramePixels(rgba, imgW, frame) {
  let opaquePixels = 0
  let transparentPixels = 0
  for (let dy = 0; dy < frame.h; dy++) {
    const rowOff = (frame.y + dy) * imgW
    for (let dx = 0; dx < frame.w; dx++) {
      const a = rgba[(rowOff + frame.x + dx) * 4 + 3]
      if (a === 0) transparentPixels += 1
      else opaquePixels += 1
    }
  }
  const pixelAt = (px, py) => {
    const o = (py * imgW + px) * 4
    return [rgba[o], rgba[o + 1], rgba[o + 2], rgba[o + 3]]
  }
  return {
    transparent: opaquePixels === 0,
    opaquePixels,
    transparentPixels,
    sampleCorners: {
      topLeft: pixelAt(frame.x, frame.y),
      bottomRight: pixelAt(frame.x + frame.w - 1, frame.y + frame.h - 1)
    }
  }
}

/**
 * Verifies a `packforge-resource/2` ZIP buffer or file path strictly per public spec.
 * If `options.outDir` is supplied, extracts verified files ONLY after every check passes.
 */
function verifyMap(data, file, framesByAsset, mapBounds, characterIds) {
  const { width, height, tileWidth, tileHeight, layers, objects, collision } = data
  const length = width * height
  const fail = (reason, at = file) => { throw new PackReadError('INVALID_MAP', reason, at) }
  if (width > 4096 || height > 4096 || length > 1_000_000 ||
      ![tileWidth, tileHeight].every(n => Number.isInteger(n) && n > 0 && n <= 1024)) fail('地图尺寸超限')
  if (!Array.isArray(collision) || collision.length !== length || collision.some(v => v !== 0 && v !== 1)) {
    fail('碰撞数组必须逐格解析为 0 或 1')
  }
  if (!Array.isArray(layers) || !layers.length || !Array.isArray(objects)) fail('缺少图层或场景对象数组')
  const seen = new Set()
  for (const layer of layers) {
    if (!layer?.id || seen.has(layer.id) || typeof layer.visible !== 'boolean' ||
        !Array.isArray(layer.cells) || layer.cells.length !== length) fail('图层无效或格数不符')
    seen.add(layer.id)
    for (const [i, cell] of layer.cells.entries()) {
      if (cell === null) continue
      const at = file + '#' + layer.id + '[' + i + ']'
      if (!cell || !framesByAsset.get(cell.assetId)?.has(cell.frameId)) fail('瓦片引用缺失', at)
      if (![cell.h, cell.v, cell.d].every(v => typeof v === 'boolean')) fail('瓦片变换无效', at)
    }
  }
  seen.clear()
  for (const obj of objects) {
    if (!obj?.id || seen.has(obj.id) || !Number.isInteger(obj.x) || !Number.isInteger(obj.y) ||
        obj.x < 0 || obj.y < 0 || obj.x >= width || obj.y >= height) fail('对象重复或越界')
    seen.add(obj.id)
    if (obj.kind === 'hotspot' && (![obj.width, obj.height].every(n => Number.isInteger(n) && n > 0) ||
        obj.x + obj.width > width || obj.y + obj.height > height)) fail('热点范围越界', file + '#' + obj.id)
    if (obj.characterId && !characterIds.has(obj.characterId)) fail('人物引用缺失', file + '#' + obj.id)
    if (obj.spriteAssetId && (!framesByAsset.has(obj.spriteAssetId) ||
        (obj.spriteFrameId && !framesByAsset.get(obj.spriteAssetId).has(obj.spriteFrameId)))) {
      fail('精灵引用缺失', file + '#' + obj.id)
    }
    if (obj.kind === 'door') {
      const target = mapBounds.get(obj.targetMapId)
      if (!target) throw new PackReadError('DANGLING_REF', '目标地图不存在', file + '#' + obj.id)
      if (!Number.isInteger(obj.targetX) || !Number.isInteger(obj.targetY) || obj.targetX < 0 ||
          obj.targetY < 0 || obj.targetX >= target.width || obj.targetY >= target.height) {
        throw new PackReadError('DOOR_OUT_OF_BOUNDS', '门落点越界', file + '#' + obj.id)
      }
    }
  }
}

function sampleImageCorners(rgba, width, height) {
  const at = (x, y) => {
    const o = (y * width + x) * 4
    return [rgba[o], rgba[o + 1], rgba[o + 2], rgba[o + 3]]
  }
  return {
    topLeft: at(0, 0),
    topRight: at(width - 1, 0),
    bottomLeft: at(0, height - 1),
    bottomRight: at(width - 1, height - 1)
  }
}

function summarizeAlpha(rgba) {
  let transparentPixels = 0
  let semiTransparentPixels = 0
  let opaquePixels = 0
  for (let i = 3; i < rgba.length; i += 4) {
    const a = rgba[i]
    if (a === 0) transparentPixels += 1
    else if (a === 255) opaquePixels += 1
    else semiTransparentPixels += 1
  }
  return { transparentPixels, semiTransparentPixels, opaquePixels }
}

// Inverse sampling: undo the two axis flips, then transpose the normalized coordinates.
function compositeFrameOver(rgba, width, height, atlas, frame, x0, y0, drawW, drawH, { h = false, v = false, d = false } = {}) {
  for (let y = 0; y < drawH; y++) {
    const dy = y0 + y
    if (dy < 0 || dy >= height) continue
    for (let x = 0; x < drawW; x++) {
      const dx = x0 + x
      if (dx < 0 || dx >= width) continue
      const u = ((h ? drawW - 1 - x : x) + 0.5) / drawW
      const vCoord = ((v ? drawH - 1 - y : y) + 0.5) / drawH
      const sx = frame.x + Math.min(frame.w - 1, Math.floor((d ? vCoord : u) * frame.w))
      const sy = frame.y + Math.min(frame.h - 1, Math.floor((d ? u : vCoord) * frame.h))
      const source = 4 * (sy * atlas.width + sx)
      const dest = 4 * (dy * width + dx)
      const alpha = atlas.rgba[source + 3]
      if (!alpha) continue
      const remaining = rgba[dest + 3] * (255 - alpha) / 255
      for (let c = 0; c < 3; c++) {
        rgba[dest + c] = Math.round((atlas.rgba[source + c] * alpha + rgba[dest + c] * remaining) / (alpha + remaining))
      }
      rgba[dest + 3] = Math.round(alpha + remaining)
    }
  }
}

function selectCharacterFrame(ch, atlases, preferredDirection = null) {
  if (!ch) return null
  const wantDir = preferredDirection || ch.spriteDirection || null
  if (ch.spriteId && atlases.has(ch.spriteId)) {
    const atlas = atlases.get(ch.spriteId)
    const frames = [...atlas.frames.values()]
    const matched = (wantDir && frames.find(f => f.direction === wantDir)) || frames[0]
    if (matched) {
      return { assetId: ch.spriteId, atlas, frame: matched, direction: matched.direction ?? wantDir }
    }
  }
  if (ch.portraitId && atlases.has(ch.portraitId)) {
    const atlas = atlases.get(ch.portraitId)
    const first = [...atlas.frames.values()][0]
    if (first) {
      return { assetId: ch.portraitId, atlas, frame: first, direction: first.direction ?? wantDir }
    }
  }
  return null
}

function renderCharacterPixels(ch, atlases) {
  const picked = selectCharacterFrame(ch, atlases)
  if (!picked) return null
  const { assetId, atlas, frame, direction } = picked
  const rgba = Buffer.alloc(frame.w * frame.h * 4)
  for (let y = 0; y < frame.h; y++) {
    const srcOff = ((frame.y + y) * atlas.width + frame.x) * 4
    const dstOff = y * frame.w * 4
    rgba.set(atlas.rgba.subarray(srcOff, srcOff + frame.w * 4), dstOff)
  }
  return {
    width: frame.w,
    height: frame.h,
    rgba,
    assetId,
    frameId: frame.id,
    direction,
    corners: sampleImageCorners(rgba, frame.w, frame.h),
    alphaSummary: summarizeAlpha(rgba)
  }
}

function renderMapPixels(map, atlases, charactersById, file) {
  const width = map.width * map.tileWidth, height = map.height * map.tileHeight
  if (width * height > 16_000_000) throw new PackReadError('MAP_TOO_LARGE', '地图渲染超过 1600 万像素', file)
  const rgba = Buffer.alloc(width * height * 4)
  const layers = map.layers.filter(l => l.visible)
  const drawLayer = layer => {
    for (const [index, cell] of layer.cells.entries()) {
      if (!cell) continue
      const atlas = atlases.get(cell.assetId)
      const frame = atlas.frames.get(cell.frameId)
      const x0 = (index % map.width) * map.tileWidth
      const y0 = Math.floor(index / map.width) * map.tileHeight
      compositeFrameOver(rgba, width, height, atlas, frame, x0, y0, map.tileWidth, map.tileHeight, cell)
    }
  }

  for (const layer of layers.filter(l => !l.occludes)) drawLayer(layer)

  // Render scene objects / characters between base layers and occluding layers
  const renderedCharacters = []
  for (const obj of Array.isArray(map.objects) ? map.objects : []) {
    let picked = null
    const ch = obj.characterId ? charactersById.get(obj.characterId) : null
    if (obj.spriteAssetId && atlases.has(obj.spriteAssetId)) {
      const atlas = atlases.get(obj.spriteAssetId)
      const frame = (obj.spriteFrameId && atlas.frames.get(obj.spriteFrameId)) || [...atlas.frames.values()][0]
      if (frame) {
        picked = { assetId: obj.spriteAssetId, atlas, frame, direction: obj.facing ?? frame.direction ?? ch?.spriteDirection ?? null }
      }
    } else if (ch) {
      picked = selectCharacterFrame(ch, atlases, obj.facing ?? null)
    }
    if (!picked) continue
    const x0 = obj.x * map.tileWidth
    const y0 = obj.y * map.tileHeight
    compositeFrameOver(rgba, width, height, picked.atlas, picked.frame, x0, y0, map.tileWidth, map.tileHeight)
    renderedCharacters.push({
      objectId: obj.id,
      characterId: obj.characterId ?? null,
      name: obj.label ?? ch?.name ?? null,
      x: obj.x,
      y: obj.y,
      direction: picked.direction,
      assetId: picked.assetId,
      frameId: picked.frame.id
    })
  }

  for (const layer of layers.filter(l => l.occludes)) drawLayer(layer)

  return {
    width,
    height,
    rgba,
    corners: sampleImageCorners(rgba, width, height),
    alphaSummary: summarizeAlpha(rgba),
    renderedCharacters
  }
}

function encodePreview({ width, height, rgba }) {
  function chunk(kind, bytes) {
    const raw = Buffer.concat([Buffer.from(kind), bytes])
    const out = Buffer.alloc(raw.length + 8)
    out.writeUInt32BE(bytes.length)
    raw.copy(out, 4)
    out.writeUInt32BE(crc32(raw), out.length - 4)
    return out
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 6
  const stride = width * 4
  const rows = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y++) rgba.copy(rows, y * (stride + 1) + 1, y * stride, (y + 1) * stride)
  return Buffer.concat([PNG_SIG, chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))])
}

export async function readAndVerifyPack(zipInput, options = {}) {
  if (options.render && !options.outDir) throw new PackReadError('CLI_ARGS', '渲染需指定 --out 空目录')
  const maxZipBytes = options.maxZipBytes ?? DEFAULT_MAX_ZIP_BYTES
  const maxUncompressedBytes = options.maxUncompressedBytes ?? DEFAULT_MAX_UNCOMPRESSED_BYTES
  const maxEntryBytes = options.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES

  const zipBuf = Buffer.isBuffer(zipInput)
    ? zipInput
    : zipInput instanceof Uint8Array
      ? Buffer.from(zipInput.buffer, zipInput.byteOffset, zipInput.byteLength)
      : await fsp.readFile(String(zipInput))

  if (zipBuf.length === 0 || zipBuf.length > maxZipBytes) {
    throw new PackReadError('INVALID_ZIP_SIZE', `ZIP 文件大小异常 (${zipBuf.length} 字节)`, '$')
  }

  // 1) Raw Central Directory security & collision scan BEFORE JSZip collapses names
  const cdEntries = scanRawZipCentralDirectory(zipBuf, { maxEntries, maxEntryBytes, maxUncompressedBytes })
  const zip = await JSZip.loadAsync(zipBuf)

  // Decompress every entry with actual runtime byte-size enforcement
  const fileBuffers = new Map()
  let actualTotalBytes = 0
  for (const ent of cdEntries) {
    const zObj = zip.file(ent.rawName)
    if (!zObj) {
      throw new PackReadError('MISSING_ZIP_ENTRY', `无法读取 ZIP 条目: ${ent.path}`, ent.path)
    }
    const content = Buffer.from(await zObj.async('uint8array'))
    if (content.length > maxEntryBytes) {
      throw new PackReadError('ZIP_ENTRY_TOO_LARGE', `解压单文件超过上限: ${ent.path}`, ent.path)
    }
    actualTotalBytes += content.length
    if (actualTotalBytes > maxUncompressedBytes) {
      throw new PackReadError('ZIP_UNCOMPRESSED_TOO_LARGE', '解压总大小超过上限', ent.path)
    }
    fileBuffers.set(ent.path, content)
  }

  // 2) Verify manifest.json
  const manifestBuf = fileBuffers.get('manifest.json')
  if (!manifestBuf) {
    throw new PackReadError('MISSING_MANIFEST', '缺少根清单 manifest.json', 'manifest.json')
  }
  const manifest = parseUtf8JsonNoBom(manifestBuf, 'manifest.json')
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new PackReadError('INVALID_MANIFEST', 'manifest.json 必须是 JSON 对象', 'manifest.json')
  }
  if (manifest.format !== SUPPORTED_FORMAT) {
    const majorMatch = typeof manifest.format === 'string' && manifest.format.match(/^packforge-resource\/(\d+)$/)
    const msg = majorMatch && Number(majorMatch[1]) > 2
      ? `不支持未来主版本发行包格式: ${manifest.format}（当前仅支持 ${SUPPORTED_FORMAT}）`
      : `不支持的发行包格式: ${String(manifest.format)}（仅支持 ${SUPPORTED_FORMAT}）`
    throw new PackReadError('UNSUPPORTED_FORMAT', msg, 'manifest.json#format')
  }
  if (typeof manifest.name !== 'string' || !manifest.name.trim()) {
    throw new PackReadError('INVALID_MANIFEST', 'manifest.name 必须是非空字符串', 'manifest.json#name')
  }
  if (!manifest.entries || typeof manifest.entries !== 'object' || Array.isArray(manifest.entries)) {
    throw new PackReadError('INVALID_MANIFEST', 'manifest.entries 必须是对象', 'manifest.json#entries')
  }
  if (!Array.isArray(manifest.files)) {
    throw new PackReadError('INVALID_MANIFEST', 'manifest.files 必须是数组', 'manifest.json#files')
  }

  // 3) Verify every declared file in manifest.files (size + SHA-256) and reject undeclared files
  const declaredFileMap = new Map()
  let prevPath = null
  for (const f of manifest.files) {
    if (!f || typeof f !== 'object') {
      throw new PackReadError('INVALID_MANIFEST_FILE', 'manifest.files 条目必须是对象', 'manifest.json#files')
    }
    const checked = validateRelativePath(f.path)
    if (checked.isDir || checked.cleanPath === 'manifest.json') {
      throw new PackReadError('INVALID_MANIFEST_FILE', `manifest.files 包含非法路径: ${f.path}`, String(f.path))
    }
    if (declaredFileMap.has(checked.cleanPath)) {
      throw new PackReadError('DUPLICATE_MANIFEST_FILE', `manifest.files 存在重复路径: ${checked.cleanPath}`, checked.cleanPath)
    }
    if (prevPath !== null && checked.cleanPath < prevPath) {
      throw new PackReadError('UNSORTED_MANIFEST_FILES', `manifest.files 未按路径稳定排序: ${checked.cleanPath}`, checked.cleanPath)
    }
    prevPath = checked.cleanPath
    if (!Number.isInteger(f.size) || f.size < 0) {
      throw new PackReadError('INVALID_MANIFEST_FILE', `manifest.files 大小字段无效: ${checked.cleanPath}`, checked.cleanPath)
    }
    if (typeof f.sha256 !== 'string' || !SHA256_RE.test(f.sha256)) {
      throw new PackReadError('INVALID_MANIFEST_FILE', `manifest.files 摘要格式无效: ${checked.cleanPath}`, checked.cleanPath)
    }

    const actualBuf = fileBuffers.get(checked.cleanPath)
    if (!actualBuf) {
      throw new PackReadError('MISSING_DECLARED_FILE', `清单声明的文件缺失: ${checked.cleanPath}`, checked.cleanPath)
    }
    if (actualBuf.length !== f.size) {
      throw new PackReadError(
        'SIZE_MISMATCH',
        `文件大小与清单不符: ${checked.cleanPath}（期望 ${f.size}，实际 ${actualBuf.length}）`,
        checked.cleanPath
      )
    }
    const actualHash = sha256Hex(actualBuf)
    if (actualHash !== f.sha256) {
      throw new PackReadError(
        'SHA256_MISMATCH',
        `文件摘要校验失败（字节可能已被篡改）: ${checked.cleanPath}`,
        checked.cleanPath
      )
    }
    declaredFileMap.set(checked.cleanPath, { size: f.size, sha256: f.sha256, buffer: actualBuf })
  }

  for (const zipPath of fileBuffers.keys()) {
    if (zipPath === 'manifest.json') continue
    if (!declaredFileMap.has(zipPath)) {
      throw new PackReadError('UNDECLARED_FILE', `ZIP 包含未列入 manifest.files 的额外文件: ${zipPath}`, zipPath)
    }
  }

  // 4) Validate declared entries & inspect assets/PNGs/frames
  const counts = { assets: 0, maps: 0, characters: 0, events: 0 }
  const assetReports = []
  const assetReportById = new Map()
  const characterReports = []
  const characterSchedules = []
  const mapReports = []
  const eventReports = []
  const previews = new Map()
  const atlases = new Map()
  const assetIdSet = new Set()
  const assetFramesByAsset = new Map()
  const characterIdSet = new Set()
  const charactersById = new Map()
  const characterReportById = new Map()
  const characterLocationsById = new Map()
  const mapBoundsById = new Map()
  const mapAnchorsById = new Map()
  const mapMetaById = new Map()

  if (manifest.entries.assets !== undefined) {
    const idxPath = manifest.entries.assets
    const idxEntry = declaredFileMap.get(idxPath)
    if (!idxEntry) {
      throw new PackReadError('MISSING_ENTRY_FILE', `缺少素材索引文件: ${idxPath}`, idxPath)
    }
    const assetsArr = parseUtf8JsonNoBom(idxEntry.buffer, idxPath)
    if (!Array.isArray(assetsArr)) {
      throw new PackReadError('INVALID_INDEX', `${idxPath} 必须是数组`, idxPath)
    }
    counts.assets = assetsArr.length

    for (const a of assetsArr) {
      if (!a || typeof a !== 'object' || typeof a.id !== 'string' || !a.id.trim()) {
        throw new PackReadError('INVALID_ASSET', '素材记录缺少有效 id', idxPath)
      }
      if (assetIdSet.has(a.id)) {
        throw new PackReadError('DUPLICATE_ASSET_ID', `素材索引存在重复 ID: ${a.id}`, `${idxPath}#${a.id}`)
      }
      assetIdSet.add(a.id)

      if (typeof a.name !== 'string' || !a.name.trim()) {
        throw new PackReadError('INVALID_ASSET', `素材 ${a.id} 缺少名称`, `${idxPath}#${a.id}`)
      }
      const fileEntry = declaredFileMap.get(a.file)
      if (!fileEntry) {
        throw new PackReadError('MISSING_ASSET_FILE', `素材 ${a.id} 指向的 PNG 文件不在清单中: ${a.file}`, String(a.file))
      }

      const decoded = decodePngStandalone(fileEntry.buffer, a.file)
      if (decoded.width !== a.width || decoded.height !== a.height) {
        throw new PackReadError(
          'PNG_DIM_MISMATCH',
          `素材 ${a.id} PNG 实际尺寸 (${decoded.width}x${decoded.height}) 与索引 (${a.width}x${a.height}) 不符`,
          a.file
        )
      }

      if (!Array.isArray(a.frames)) {
        throw new PackReadError('INVALID_ASSET', `素材 ${a.id} 的 frames 必须是数组`, `${idxPath}#${a.id}`)
      }

      const frameIdSet = new Set()
      const frameReports = []
      const transparentFrameIds = []
      const durationsMs = []

      for (const fr of a.frames) {
        if (!fr || typeof fr !== 'object' || typeof fr.id !== 'string' || !fr.id.trim()) {
          throw new PackReadError('INVALID_FRAME', `素材 ${a.id} 存在无效帧 ID`, `${idxPath}#${a.id}`)
        }
        if (frameIdSet.has(fr.id)) {
          throw new PackReadError('DUPLICATE_FRAME_ID', `素材 ${a.id} 存在重复帧 ID: ${fr.id}`, `${idxPath}#${a.id}/${fr.id}`)
        }
        frameIdSet.add(fr.id)

        if (
          !Number.isInteger(fr.x) || !Number.isInteger(fr.y) ||
          !Number.isInteger(fr.w) || !Number.isInteger(fr.h) ||
          fr.x < 0 || fr.y < 0 || fr.w <= 0 || fr.h <= 0 ||
          fr.x + fr.w > decoded.width || fr.y + fr.h > decoded.height
        ) {
          throw new PackReadError('FRAME_OUT_OF_BOUNDS', `素材 ${a.id} 帧 ${fr.id} 坐标越界`, `${idxPath}#${a.id}/${fr.id}`)
        }
        if (typeof fr.durationMs !== 'number' || !Number.isFinite(fr.durationMs) || fr.durationMs < 0) {
          throw new PackReadError('INVALID_FRAME_DURATION', `素材 ${a.id} 帧 ${fr.id} 时长无效`, `${idxPath}#${a.id}/${fr.id}`)
        }

        const pxReport = analyzeFramePixels(decoded.rgba, decoded.width, fr)
        if (typeof fr.transparent === 'boolean' && fr.transparent !== pxReport.transparent) {
          throw new PackReadError(
            'TRANSPARENT_FLAG_MISMATCH',
            `素材 ${a.id} 帧 ${fr.id} 透明标记与实际像素不符（声明 ${fr.transparent}，实测 ${pxReport.transparent}）`,
            `${idxPath}#${a.id}/${fr.id}`
          )
        }
        if (pxReport.transparent) transparentFrameIds.push(fr.id)
        durationsMs.push(fr.durationMs)

        let singleFrameVerified = false
        if (fr.file !== undefined) {
          const singleEntry = declaredFileMap.get(fr.file)
          if (!singleEntry) {
            throw new PackReadError('MISSING_FRAME_FILE', `单帧 PNG 文件不在清单中: ${fr.file}`, String(fr.file))
          }
          const singleDecoded = decodePngStandalone(singleEntry.buffer, fr.file)
          if (singleDecoded.width !== fr.w || singleDecoded.height !== fr.h) {
            throw new PackReadError(
              'FRAME_PNG_DIM_MISMATCH',
              `单帧 PNG 尺寸与帧定义不符: ${fr.file}`,
              fr.file
            )
          }
          // Verify pixel-for-pixel match with parent sheet (ensures zero bleed / zero onion skin)
          for (let dy = 0; dy < fr.h; dy++) {
            const sheetRowOff = ((fr.y + dy) * decoded.width + fr.x) * 4
            const singleRowOff = dy * fr.w * 4
            for (let dx = 0; dx < fr.w * 4; dx++) {
              if (decoded.rgba[sheetRowOff + dx] !== singleDecoded.rgba[singleRowOff + dx]) {
                throw new PackReadError(
                  'FRAME_PIXEL_MISMATCH',
                  `单帧 PNG 像素与父图集区域不一致: ${fr.file}`,
                  fr.file
                )
              }
            }
          }
          singleFrameVerified = true
        }

        frameReports.push({
          id: fr.id,
          x: fr.x,
          y: fr.y,
          w: fr.w,
          h: fr.h,
          anchorX: fr.anchorX ?? 0,
          anchorY: fr.anchorY ?? 0,
          durationMs: fr.durationMs,
          direction: fr.direction ?? null,
          transparent: pxReport.transparent,
          opaquePixels: pxReport.opaquePixels,
          transparentPixels: pxReport.transparentPixels,
          sampleCorners: pxReport.sampleCorners,
          ...(fr.file ? { file: fr.file, fileSha256: declaredFileMap.get(fr.file).sha256, singleFrameVerified } : {})
        })
      }

      assetFramesByAsset.set(a.id, frameIdSet)
      if (options.render) atlases.set(a.id, { ...decoded, frames: new Map(a.frames.map(f => [f.id, f])) })
      const assetReport = {
        id: a.id,
        name: a.name,
        kind: a.kind ?? 'other',
        file: a.file,
        size: fileEntry.size,
        sha256: fileEntry.sha256,
        width: decoded.width,
        height: decoded.height,
        topLeftRgba: [decoded.rgba[0], decoded.rgba[1], decoded.rgba[2], decoded.rgba[3]],
        frameCount: frameReports.length,
        transparentFrameCount: transparentFrameIds.length,
        transparentFrameIds,
        durationsMs,
        animation: a.animation ?? null,
        frames: frameReports
      }
      assetReportById.set(a.id, assetReport)
      assetReports.push(assetReport)
    }
  }

  // Optional characters/index.json verification (public spec Section E)
  if (manifest.entries.characters !== undefined) {
    const cPath = manifest.entries.characters
    const cEntry = declaredFileMap.get(cPath)
    if (!cEntry) throw new PackReadError('MISSING_ENTRY_FILE', `缺少人物索引: ${cPath}`, cPath)
    const chars = parseUtf8JsonNoBom(cEntry.buffer, cPath)
    if (!Array.isArray(chars)) throw new PackReadError('INVALID_INDEX', `${cPath} 必须是数组`, cPath)
    counts.characters = chars.length
    for (const ch of chars) {
      if (!ch || typeof ch !== 'object' || typeof ch.id !== 'string' || !ch.id.trim()) {
        throw new PackReadError('INVALID_CHARACTER', '人物记录缺少有效 id', cPath)
      }
      if (characterIdSet.has(ch.id)) {
        throw new PackReadError('DUPLICATE_CHARACTER_ID', `人物索引存在重复 ID: ${ch.id}`, `${cPath}#${ch.id}`)
      }
      if (typeof ch.name !== 'string' || !ch.name.trim()) {
        throw new PackReadError('INVALID_CHARACTER', `人物 ${ch.id} 缺少有效姓名`, `${cPath}#${ch.id}`)
      }
      characterIdSet.add(ch.id)
      charactersById.set(ch.id, ch)
      if (!characterLocationsById.has(ch.id)) characterLocationsById.set(ch.id, [])
      if (ch.spriteDirection && !assetReportById.get(ch.spriteId)?.frames.some(f => f.direction === ch.spriteDirection)) {
        throw new PackReadError('DANGLING_REF', `人物 ${ch.id} 缺少方向帧 ${ch.spriteDirection}`, `${cPath}#${ch.id}`)
      }
      if (Array.isArray(ch.schedule)) {
        for (const slot of ch.schedule) {
          if (slot) characterSchedules.push({ characterId: ch.id, slot, path: `${cPath}#${ch.id}` })
        }
      }
      let portrait = null
      if (ch.portraitId) {
        const pAsset = assetReportById.get(ch.portraitId)
        if (!pAsset) {
          throw new PackReadError('DANGLING_REF', `人物 ${ch.id} 引用不存在的立绘: ${ch.portraitId}`, `${cPath}#${ch.id}`)
        }
        portrait = {
          id: pAsset.id,
          name: pAsset.name,
          file: pAsset.file,
          width: pAsset.width,
          height: pAsset.height,
          sha256: pAsset.sha256,
          topLeftRgba: pAsset.topLeftRgba
        }
      }
      let sprite = null
      if (ch.spriteId) {
        const sAsset = assetReportById.get(ch.spriteId)
        if (!sAsset) {
          throw new PackReadError('DANGLING_REF', `人物 ${ch.id} 引用不存在的精灵: ${ch.spriteId}`, `${cPath}#${ch.id}`)
        }
        sprite = {
          id: sAsset.id,
          name: sAsset.name,
          file: sAsset.file,
          width: sAsset.width,
          height: sAsset.height,
          sha256: sAsset.sha256,
          topLeftRgba: sAsset.topLeftRgba,
          frameCount: sAsset.frameCount,
          directions: sAsset.animation?.directions ?? [],
          spriteDirection: ch.spriteDirection ?? null
        }
      }
      let rendered = null
      if (options.render) {
        const charPixels = renderCharacterPixels(ch, atlases)
        if (charPixels) {
          const safeCharSeg = ch.id.toLowerCase().replace(/[^a-z0-9_-]+/g, '_') || `char_${characterReports.length}`
          let outPath = `rendered/characters/${safeCharSeg}.png`
          if (previews.has(outPath)) outPath = `rendered/characters/${safeCharSeg}_${characterReports.length}.png`
          if (fileBuffers.has(outPath)) throw new PackReadError('OUTPUT_CONFLICT', '角色渲染输出路径冲突', outPath)
          previews.set(outPath, encodePreview(charPixels))
          rendered = {
            file: outPath,
            width: charPixels.width,
            height: charPixels.height,
            assetId: charPixels.assetId,
            frameId: charPixels.frameId,
            direction: charPixels.direction,
            corners: charPixels.corners,
            alphaSummary: charPixels.alphaSummary,
            pixelSha256: sha256Hex(charPixels.rgba)
          }
        }
      }
      const chReport = {
        id: ch.id,
        name: ch.name,
        title: ch.title ?? null,
        role: ch.role ?? null,
        aliases: Array.isArray(ch.aliases) ? ch.aliases : [],
        bio: ch.bio ?? null,
        hasHiddenSecret: typeof ch.hiddenSecret === 'string' && ch.hiddenSecret.length > 0,
        portrait,
        sprite,
        ...(rendered ? { rendered } : {}),
        relationshipCount: Array.isArray(ch.relationships) ? ch.relationships.length : 0,
        scheduleCount: Array.isArray(ch.schedule) ? ch.schedule.length : 0
      }
      characterReportById.set(ch.id, chReport)
      characterReports.push(chReport)
    }
  }

  // Optional maps/index.json verification (supports mutual door loops via visited set)
  if (manifest.entries.maps !== undefined) {
    const mPath = manifest.entries.maps
    const mEntry = declaredFileMap.get(mPath)
    if (!mEntry) throw new PackReadError('MISSING_ENTRY_FILE', `缺少地图索引: ${mPath}`, mPath)
    const mapsIdx = parseUtf8JsonNoBom(mEntry.buffer, mPath)
    if (!Array.isArray(mapsIdx)) throw new PackReadError('INVALID_INDEX', `${mPath} 必须是数组`, mPath)
    counts.maps = mapsIdx.length

    const loadedMaps = new Map()
    for (const mi of mapsIdx) {
      if (!mi || typeof mi !== 'object' || !mi.id || !mi.file) {
        throw new PackReadError('INVALID_MAP_INDEX', '地图索引项缺少 id 或 file', mPath)
      }
      const mf = declaredFileMap.get(mi.file)
      if (!mf) throw new PackReadError('MISSING_MAP_FILE', `缺少地图文件: ${mi.file}`, mi.file)
      const mObj = parseUtf8JsonNoBom(mf.buffer, mi.file)
      if (!mObj || !Number.isInteger(mObj.width) || !Number.isInteger(mObj.height) || mObj.width <= 0 || mObj.height <= 0) {
        throw new PackReadError('INVALID_MAP', `地图尺寸无效: ${mi.file}`, mi.file)
      }
      if (mi.id !== mObj.id || loadedMaps.has(mi.id)) throw new PackReadError('INVALID_MAP_INDEX', '地图 ID 重复或与索引不符', mi.file)
      mapBoundsById.set(mi.id, { width: mObj.width, height: mObj.height })
      const anchorIds = new Set(
        (Array.isArray(mObj.objects) ? mObj.objects : [])
          .filter(o => o && o.kind === 'anchor' && typeof o.id === 'string')
          .map(o => o.id)
      )
      mapAnchorsById.set(mi.id, anchorIds)
      loadedMaps.set(mi.id, { file: mi.file, data: mObj })
    }

    for (const [id, { file, data }] of loadedMaps) {
      verifyMap(data, file, assetFramesByAsset, mapBoundsById, characterIdSet)
      const doors = data.objects
        .filter(o => o.kind === 'door')
        .map(o => ({ id: o.id, x: o.x, y: o.y, targetMapId: o.targetMapId, targetX: o.targetX, targetY: o.targetY, facing: o.facing ?? null }))
      const anchors = data.objects
        .filter(o => o.kind === 'anchor')
        .map(o => ({ id: o.id, x: o.x, y: o.y, label: o.label ?? null }))
      const spawnObj = data.objects.find(o => o.kind === 'spawn')
      const spawn = spawnObj ? { id: spawnObj.id, x: spawnObj.x, y: spawnObj.y } : null
      for (const obj of data.objects) {
        if (obj.characterId && characterLocationsById.has(obj.characterId)) {
          characterLocationsById.get(obj.characterId).push({
            mapId: id,
            mapName: data.name ?? id,
            source: 'scene_object',
            objectId: obj.id,
            x: obj.x,
            y: obj.y,
            facing: obj.facing ?? null
          })
        }
      }
      const item = {
        id,
        name: data.name ?? id,
        file,
        width: data.width,
        height: data.height,
        layerCount: data.layers.length,
        objectCount: data.objects.length,
        blockedCount: data.collision.filter(Boolean).length,
        doors,
        anchors,
        spawn
      }
      if (options.render) {
        const pixels = renderMapPixels(data, atlases, charactersById, file)
        const output = 'rendered/' + mapReports.length + '.png'
        if (fileBuffers.has(output)) throw new PackReadError('OUTPUT_CONFLICT', '渲染输出路径冲突', output)
        previews.set(output, encodePreview(pixels))
        item.renderedFile = output
        item.renderedWidth = pixels.width
        item.renderedHeight = pixels.height
        item.corners = pixels.corners
        item.alphaSummary = pixels.alphaSummary
        item.renderedCharacters = pixels.renderedCharacters
        item.pixelSha256 = sha256Hex(pixels.rgba)
      }
      mapMetaById.set(id, item)
      mapReports.push(item)
    }
  }

  for (const { characterId, slot, path: schedPath } of characterSchedules) {
    if (slot.mapId && !mapBoundsById.has(slot.mapId)) {
      throw new PackReadError('DANGLING_REF', `日程地图不存在: ${slot.mapId}`, schedPath)
    }
    if (slot.anchorId && !mapAnchorsById.get(slot.mapId)?.has(slot.anchorId)) {
      throw new PackReadError('DANGLING_REF', `日程锚点不存在: ${slot.anchorId}`, schedPath)
    }
    if (slot.mapId && characterId && characterLocationsById.has(characterId)) {
      const mMeta = mapMetaById.get(slot.mapId)
      const anchor = mMeta?.anchors?.find(a => a.id === slot.anchorId) ?? null
      characterLocationsById.get(characterId).push({
        mapId: slot.mapId,
        mapName: mMeta?.name ?? slot.mapId,
        source: 'schedule',
        anchorId: slot.anchorId ?? null,
        x: anchor?.x ?? null,
        y: anchor?.y ?? null
      })
    }
  }

  // Optional events/index.json verification (standalone T03 + Section E checks)
  if (manifest.entries.events !== undefined) {
    const ePath = manifest.entries.events
    const eEntry = declaredFileMap.get(ePath)
    if (!eEntry) throw new PackReadError('MISSING_ENTRY_FILE', `缺少事件索引: ${ePath}`, ePath)
    const eventsArr = parseUtf8JsonNoBom(eEntry.buffer, ePath)
    if (!Array.isArray(eventsArr)) throw new PackReadError('INVALID_INDEX', `${ePath} 必须是数组`, ePath)
    counts.events = eventsArr.length

    const FORBIDDEN_SCRIPT_KEYS = new Set([
      'script', 'code', 'eval', 'js', 'javascript', 'expr', 'expression', 'fn', 'func', 'handler', 'onTrigger', 'customScript', 'rawScript'
    ])
    const checkNoScripts = (val, at) => {
      if (!val || typeof val !== 'object') return
      if (Array.isArray(val)) {
        val.forEach((x, idx) => checkNoScripts(x, `${at}[${idx}]`))
        return
      }
      for (const [k, v] of Object.entries(val)) {
        if (FORBIDDEN_SCRIPT_KEYS.has(k)) {
          throw new PackReadError('SCRIPT_FORBIDDEN', `事件包含禁止的脚本字段: ${k}`, at)
        }
        if ((k === 'kind' || k === 'mode' || k === 'type') && typeof v === 'string' && /^(?:script|js|javascript|eval|code)$/i.test(v.trim())) {
          throw new PackReadError('SCRIPT_FORBIDDEN', `事件包含禁止的脚本类型: ${k}=${v}`, at)
        }
        if (v && typeof v === 'object') checkNoScripts(v, `${at}.${k}`)
      }
    }

    const eventById = new Map()
    for (const ev of eventsArr) {
      if (!ev || typeof ev !== 'object' || typeof ev.id !== 'string' || !ev.id.trim()) {
        throw new PackReadError('INVALID_EVENT', '事件记录缺少有效 id', ePath)
      }
      if (eventById.has(ev.id)) {
        throw new PackReadError('DUPLICATE_EVENT_ID', `事件索引存在重复 ID: ${ev.id}`, `${ePath}#${ev.id}`)
      }
      if (typeof ev.title !== 'string' || !ev.title.trim()) {
        throw new PackReadError('INVALID_EVENT', `事件 ${ev.id} 缺少有效标题`, `${ePath}#${ev.id}`)
      }
      if (ev.kind !== 'history' && ev.kind !== 'planned') {
        throw new PackReadError('INVALID_EVENT', `事件 ${ev.id} 的 kind 无效: ${String(ev.kind)}`, `${ePath}#${ev.id}`)
      }
      checkNoScripts(ev, `${ePath}#${ev.id}`)
      eventById.set(ev.id, ev)
    }

    for (const ev of eventsArr) {
      const at = `${ePath}#${ev.id}`
      if (ev.kind === 'history' && ev.trigger !== undefined && ev.trigger !== null) {
        throw new PackReadError('HISTORY_HAS_TRIGGER', `史实事件 ${ev.id} 禁止包含触发器`, at)
      }
      if (Array.isArray(ev.participants)) {
        for (const pid of ev.participants) {
          if (!characterIdSet.has(pid)) {
            throw new PackReadError('DANGLING_REF', `事件 ${ev.id} 引用不存在的人物: ${pid}`, at)
          }
        }
      }
      if (ev.mapId && !mapBoundsById.has(ev.mapId)) {
        throw new PackReadError('DANGLING_REF', `事件 ${ev.id} 引用不存在的地图: ${ev.mapId}`, at)
      }
      if (ev.time?.type === 'relative' && ev.time.anchorId) {
        if (!eventById.has(ev.time.anchorId)) {
          throw new PackReadError('INVALID_ANCHOR', `事件 ${ev.id} 的时间锚点不存在: ${ev.time.anchorId}`, at)
        }
        // Check anchor cycle with visited set
        const visited = new Set([ev.id])
        let cur = ev.time.anchorId
        while (cur) {
          if (visited.has(cur)) {
            throw new PackReadError('INVALID_ANCHOR', `事件 ${ev.id} 存在时间锚点循环引用`, at)
          }
          visited.add(cur)
          const nextEv = eventById.get(cur)
          cur = nextEv?.time?.type === 'relative' ? nextEv.time.anchorId : null
        }
      }
      for (const cid of Array.isArray(ev.causes) ? ev.causes : []) {
        if (!eventById.has(cid)) {
          throw new PackReadError('DANGLING_REF', `事件 ${ev.id} 的前因事件不存在: ${cid}`, at)
        }
      }
      for (const eid of Array.isArray(ev.effects) ? ev.effects : []) {
        if (!eventById.has(eid)) {
          throw new PackReadError('DANGLING_REF', `事件 ${ev.id} 的后果事件不存在: ${eid}`, at)
        }
      }
      if (ev.kind === 'planned') {
        if (ev.sourceHistoryId && !eventById.has(ev.sourceHistoryId)) {
          throw new PackReadError('DANGLING_REF', `剧情事件 ${ev.id} 引用的源史实不存在: ${ev.sourceHistoryId}`, at)
        }
        if (ev.trigger) {
          const tr = ev.trigger
          if (tr.mode === 'fixed_day' && (!Number.isInteger(tr.day) || tr.day <= 0)) {
            throw new PackReadError('INVALID_TRIGGER', `剧情事件 ${ev.id} 固定日无效`, at)
          }
          if (tr.mode === 'recurring' && (!Number.isInteger(tr.intervalDays) || tr.intervalDays <= 0)) {
            throw new PackReadError('INVALID_PERIOD_ZERO', `剧情事件 ${ev.id} 周期必须大于 0`, at)
          }
          if (tr.mode === 'anchored') {
            if (!tr.anchorEventId || tr.anchorEventId === ev.id || !eventById.has(tr.anchorEventId)) {
              throw new PackReadError('INVALID_ANCHOR', `剧情事件 ${ev.id} 的触发锚点无效: ${String(tr.anchorEventId)}`, at)
            }
          }
          for (const cond of Array.isArray(tr.conditions) ? tr.conditions : []) {
            if (cond.kind === 'affinity' && (!cond.targetId || !characterIdSet.has(cond.targetId))) {
              throw new PackReadError('DANGLING_REF', `剧情事件 ${ev.id} 的好感条件引用悬空角色: ${String(cond.targetId)}`, at)
            }
            if (cond.kind === 'event_done' && (!cond.targetId || !eventById.has(cond.targetId))) {
              throw new PackReadError('INVALID_ANCHOR', `剧情事件 ${ev.id} 的前置事件条件无效: ${String(cond.targetId)}`, at)
            }
            if (cond.kind === 'location' && (!cond.targetId || !mapBoundsById.has(cond.targetId))) {
              throw new PackReadError('DANGLING_REF', `剧情事件 ${ev.id} 的地点条件引用不存在地图: ${String(cond.targetId)}`, at)
            }
          }
        }
        if (ev.foreshadow?.speakerId && !characterIdSet.has(ev.foreshadow.speakerId)) {
          throw new PackReadError('DANGLING_REF', `剧情事件 ${ev.id} 伏笔发言人不存在: ${ev.foreshadow.speakerId}`, at)
        }
        if (ev.foreshadow?.mapId && !mapBoundsById.has(ev.foreshadow.mapId)) {
          throw new PackReadError('DANGLING_REF', `剧情事件 ${ev.id} 伏笔地图不存在: ${ev.foreshadow.mapId}`, at)
        }
        for (const ovr of Array.isArray(ev.overrides) ? ev.overrides : []) {
          if (!characterIdSet.has(ovr.characterId)) {
            throw new PackReadError('DANGLING_REF', `剧情事件 ${ev.id} 日程覆盖引用悬空角色: ${ovr.characterId}`, at)
          }
          if (!mapBoundsById.has(ovr.mapId)) {
            throw new PackReadError('DANGLING_REF', `剧情事件 ${ev.id} 日程覆盖引用不存在地图: ${ovr.mapId}`, at)
          }
          if (!mapAnchorsById.get(ovr.mapId)?.has(ovr.anchorId)) {
            throw new PackReadError('INVALID_ANCHOR', `剧情事件 ${ev.id} 日程覆盖引用无效地图锚点: ${ovr.anchorId}`, at)
          }
        }
        if (ev.aftermath && typeof ev.aftermath === 'object') {
          for (const aff of Array.isArray(ev.aftermath.affinityChanges) ? ev.aftermath.affinityChanges : []) {
            if (!characterIdSet.has(aff.characterId)) {
              throw new PackReadError('DANGLING_REF', `剧情事件 ${ev.id} 事后好感影响引用悬空角色: ${aff.characterId}`, at)
            }
          }
          for (const rel of Array.isArray(ev.aftermath.relationshipChanges) ? ev.aftermath.relationshipChanges : []) {
            if (!characterIdSet.has(rel.fromId) || !characterIdSet.has(rel.targetId)) {
              throw new PackReadError('DANGLING_REF', `剧情事件 ${ev.id} 事后关系影响引用悬空角色`, at)
            }
          }
          for (const uid of Array.isArray(ev.aftermath.unlockEventIds) ? ev.aftermath.unlockEventIds : []) {
            if (!eventById.has(uid)) {
              throw new PackReadError('INVALID_ANCHOR', `剧情事件 ${ev.id} 事后解锁事件不存在: ${uid}`, at)
            }
          }
        }
      }

      // Resolve event -> participants (characters) -> map locations
      const resolvedParticipants = (Array.isArray(ev.participants) ? ev.participants : []).map(pid => {
        const chRep = characterReportById.get(pid)
        const locs = characterLocationsById.get(pid) ?? []
        return {
          id: pid,
          name: chRep?.name ?? pid,
          role: chRep?.role ?? null,
          aliases: chRep?.aliases ?? [],
          portraitFile: chRep?.portrait?.file ?? null,
          spriteFile: chRep?.sprite?.file ?? null,
          spriteDirection: chRep?.sprite?.spriteDirection ?? null,
          renderedFile: chRep?.rendered?.file ?? null,
          mapLocations: locs
        }
      })
      const eventMapMeta = ev.mapId ? (mapMetaById.get(ev.mapId) ?? null) : null
      const locatedMapEntries = new Map()
      const addLocatedMap = (mapId, reason) => {
        const m = mapMetaById.get(mapId)
        if (!m) return
        if (!locatedMapEntries.has(mapId)) {
          locatedMapEntries.set(mapId, {
            mapId: m.id,
            name: m.name,
            file: m.file,
            width: m.width,
            height: m.height,
            layerCount: m.layerCount,
            renderedFile: m.renderedFile ?? null,
            doors: m.doors,
            anchors: m.anchors,
            spawn: m.spawn,
            reasons: []
          })
        }
        const entry = locatedMapEntries.get(mapId)
        if (!entry.reasons.includes(reason)) entry.reasons.push(reason)
      }
      if (eventMapMeta) addLocatedMap(eventMapMeta.id, 'event.mapId')
      for (const p of resolvedParticipants) {
        for (const loc of p.mapLocations) {
          addLocatedMap(loc.mapId, `participant:${p.id}:${loc.source}`)
        }
      }

      eventReports.push({
        id: ev.id,
        title: ev.title,
        kind: ev.kind,
        time: ev.time ?? null,
        hasTrigger: ev.trigger !== undefined && ev.trigger !== null,
        sourceHistoryId: ev.sourceHistoryId ?? null,
        participants: Array.isArray(ev.participants) ? ev.participants : [],
        mapId: ev.mapId ?? null,
        causes: Array.isArray(ev.causes) ? ev.causes : [],
        effects: Array.isArray(ev.effects) ? ev.effects : [],
        trigger: ev.trigger ?? null,
        foreshadow: ev.foreshadow ?? null,
        announcement: ev.announcement ?? null,
        overrides: Array.isArray(ev.overrides) ? ev.overrides : [],
        aftermath: ev.aftermath ?? null,
        resolution: {
          participants: resolvedParticipants,
          eventMap: eventMapMeta
            ? {
                id: eventMapMeta.id,
                name: eventMapMeta.name,
                file: eventMapMeta.file,
                width: eventMapMeta.width,
                height: eventMapMeta.height,
                layerCount: eventMapMeta.layerCount,
                renderedFile: eventMapMeta.renderedFile ?? null,
                doors: eventMapMeta.doors,
                anchors: eventMapMeta.anchors,
                spawn: eventMapMeta.spawn
              }
            : null,
          locatedMaps: [...locatedMapEntries.values()]
        }
      })
    }
  }

  let selectedCharacter = null
  if (options.characterId !== undefined && options.characterId !== null) {
    selectedCharacter = characterReports.find(c => c.id === options.characterId) || null
    if (!selectedCharacter) {
      throw new PackReadError('CHARACTER_NOT_FOUND', `包内找不到指定人物 ID: ${options.characterId}`, `characters#${options.characterId}`)
    }
  }

  let selectedEvent = null
  if (options.eventId !== undefined && options.eventId !== null) {
    selectedEvent = eventReports.find(e => e.id === options.eventId) || null
    if (!selectedEvent) {
      throw new PackReadError('EVENT_NOT_FOUND', `包内找不到指定事件 ID: ${options.eventId}`, `events#${options.eventId}`)
    }
  }

  const report = {
    ok: true,
    format: manifest.format,
    name: manifest.name,
    entries: manifest.entries,
    fileCount: manifest.files.length,
    manifestFiles: manifest.files,
    counts,
    assets: assetReports,
    characters: characterReports,
    ...(selectedCharacter ? { selectedCharacter } : {}),
    maps: mapReports,
    events: eventReports,
    ...(selectedEvent ? { selectedEvent } : {})
  }

  // 5) Extract files ONLY AFTER every check above succeeded
  if (options.outDir) {
    const outRoot = path.resolve(options.outDir)
    if (fs.existsSync(outRoot)) {
      const st = await fsp.stat(outRoot)
      if (!st.isDirectory()) {
        throw new PackReadError('OUT_NOT_DIRECTORY', `输出路径不是目录: ${outRoot}`, outRoot)
      }
      const existing = await fsp.readdir(outRoot)
      if (existing.length > 0) {
        throw new PackReadError('OUT_NOT_EMPTY', `输出目录非空，拒绝覆盖: ${outRoot}`, outRoot)
      }
    } else {
      await fsp.mkdir(outRoot, { recursive: true })
    }

    for (const [relPath, buf] of [...fileBuffers, ...previews]) {
      const dest = assertWithinDir(outRoot, path.join(outRoot, relPath))
      await fsp.mkdir(path.dirname(dest), { recursive: true })
      await fsp.writeFile(dest, buf)
    }
    report.extractedTo = outRoot
  }

  if (options.reportPath) {
    const rp = path.resolve(options.reportPath)
    await fsp.mkdir(path.dirname(rp), { recursive: true })
    await fsp.writeFile(rp, JSON.stringify(report, null, 2) + '\n', 'utf8')
    report.reportWrittenTo = rp
  }

  return report
}

function parseCliArgs(argv) {
  let zipPath = null
  let outDir = null
  let reportPath = null
  let characterId = null
  let eventId = null
  let jsonMode = false
  let render = false

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--out') {
      outDir = argv[++i]
      if (!outDir) throw new PackReadError('CLI_ARGS', '--out 缺少目录参数', '--out')
    } else if (arg === '--report') {
      reportPath = argv[++i]
      if (!reportPath) throw new PackReadError('CLI_ARGS', '--report 缺少输出路径参数', '--report')
    } else if (arg === '--character') {
      characterId = argv[++i]
      if (!characterId) throw new PackReadError('CLI_ARGS', '--character 缺少人物 ID 参数', '--character')
    } else if (arg === '--event') {
      eventId = argv[++i]
      if (!eventId) throw new PackReadError('CLI_ARGS', '--event 缺少事件 ID 参数', '--event')
    } else if (arg === '--render') {
      render = true
    } else if (arg === '--json') {
      jsonMode = true
    } else if (!arg.startsWith('-') && !zipPath) {
      zipPath = arg
    } else {
      throw new PackReadError('CLI_ARGS', `未知参数: ${arg}`, arg)
    }
  }
  if (!zipPath) {
    throw new PackReadError('CLI_ARGS', '用法: node tools/read-pack.js <zip路径> [--out <空目录>] [--character <人物ID>] [--event <事件ID>] [--render] [--report <报告.json>] [--json]', '$')
  }
  return { zipPath, outDir, reportPath, characterId, eventId, jsonMode, render }
}

async function runCli() {
  try {
    const args = parseCliArgs(process.argv.slice(2))
    const report = await readAndVerifyPack(args.zipPath, {
      outDir: args.outDir,
      reportPath: args.reportPath,
      characterId: args.characterId,
      eventId: args.eventId,
      render: args.render
    })
    if (args.jsonMode) {
      process.stdout.write(JSON.stringify(report, null, 2) + '\n')
    } else {
      const lines = [
        `[OK] ${report.format} · ${report.name}`,
        `清单文件数: ${report.fileCount} | 素材: ${report.counts.assets} | 地图: ${report.counts.maps} | 人物: ${report.counts.characters} | 事件: ${report.counts.events}`
      ]
      for (const a of report.assets) {
        lines.push(
          `- ${a.id} (${a.name}) -> ${a.file} | ${a.width}x${a.height} | sha256=${a.sha256.slice(0, 12)} | frames=${a.frameCount} | transparent=${a.transparentFrameCount} [${a.transparentFrameIds.join(',')}] | durations=[${a.durationsMs.join(',')}]`
        )
      }
      const charsToPrint = report.selectedCharacter ? [report.selectedCharacter] : report.characters
      for (const ch of charsToPrint) {
        const pInfo = ch.portrait ? `${ch.portrait.file} (${ch.portrait.width}x${ch.portrait.height})` : '无'
        const sInfo = ch.sprite ? `${ch.sprite.file} (${ch.sprite.width}x${ch.sprite.height}, ${ch.sprite.frameCount}帧)` : '无'
        const rInfo = ch.rendered ? ` | 渲染=${ch.rendered.file}` : ''
        const rolePart = ch.role ? ` · ${ch.role}` : ''
        lines.push(`- [人物] ${ch.id} (${ch.name}${rolePart}) | 头像=${pInfo} | 行走图=${sInfo}${rInfo}`)
      }
      const eventsToPrint = report.selectedEvent ? [report.selectedEvent] : (report.events ?? [])
      for (const ev of eventsToPrint) {
        const trigInfo = ev.kind === 'history' ? '无触发器' : (ev.trigger?.mode ?? '未配置')
        const relInfo = `前因=[${ev.causes.join(',')}] 后果=[${ev.effects.join(',')}]`
        const afInfo = ev.aftermath ? `事后影响=${JSON.stringify(ev.aftermath)}` : '无事后影响'
        const pNames = (ev.resolution?.participants ?? []).map(p => `${p.id}(${p.name})`).join(',') || '无'
        const mNames = (ev.resolution?.locatedMaps ?? []).map(m => `${m.mapId}(${m.name})`).join(',') || '无'
        lines.push(`- [事件/${ev.kind}] ${ev.id} (${ev.title}) | 参与=[${pNames}] | 定位地图=[${mNames}] | 触发=${trigInfo} | ${relInfo} | ${afInfo}`)
      }
      if (report.extractedTo) lines.push(`已安全解包至: ${report.extractedTo}`)
      if (report.reportWrittenTo) lines.push(`像素报告已写入: ${report.reportWrittenTo}`)
      process.stdout.write(lines.join('\n') + '\n')
    }
    process.exit(0)
  } catch (err) {
    const code = err instanceof PackReadError ? err.code : 'READ_PACK_ERROR'
    const target = err instanceof PackReadError ? err.target : '$'
    const message = err?.message || String(err)
    if (process.argv.includes('--json')) {
      process.stderr.write(JSON.stringify({ ok: false, code, target, message }, null, 2) + '\n')
    } else {
      process.stderr.write(`[ERROR] ${code} (${target}): ${message}\n`)
    }
    process.exit(1)
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  runCli()
}
