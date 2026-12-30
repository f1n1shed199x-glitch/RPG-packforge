// Non-premultiplied RGBA8 Pixel Document, Lossless PNG Codec & Per-Stroke Diff History
// Works identically in Node ESM and native browser ESM without Node-only imports.

import { sha256Hex, encodeRgbaPngStored } from '../core/hash.js'
import { DOCUMENT_FORMAT_V2, MAX_ASSET_DIM } from '../core/schema.js'
import { inspectPngBytes, MAX_IMAGE_PIXELS } from '../assets/library.js'

export const MAX_PIXEL_HISTORY = 200

function clampByte(n) {
  const v = Math.round(Number(n))
  if (!Number.isFinite(v)) return 0
  return Math.max(0, Math.min(255, v))
}

function normalizeRgba(rgba) {
  if (!rgba || rgba.length < 4) throw new Error('像素颜色必须为 4 分量 RGBA')
  return [clampByte(rgba[0]), clampByte(rgba[1]), clampByte(rgba[2]), clampByte(rgba[3])]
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

async function inflateZlibStream(compressedBytes) {
  if (typeof DecompressionStream !== 'function') {
    throw new Error('当前运行环境不支持 DecompressionStream，无法无损解码 PNG')
  }
  const ds = new DecompressionStream('deflate')
  const writer = ds.writable.getWriter()
  const writePromise = writer.write(compressedBytes).then(() => writer.close())
  const readPromise = new Response(ds.readable).arrayBuffer()
  const [, ab] = await Promise.all([writePromise, readPromise])
  return new Uint8Array(ab)
}

function concatUint8Arrays(chunks) {
  let total = 0
  for (const c of chunks) total += c.byteLength
  const out = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) {
    out.set(c, offset)
    offset += c.byteLength
  }
  return out
}

/**
 * Decodes a PNG byte buffer into exact non-premultiplied RGBA8 pixels without
 * HTML5 Canvas premultiplied-alpha rounding loss.
 */
export async function decodePngToRgba(inputBytes) {
  const bytes = inputBytes instanceof Uint8Array ? inputBytes : new Uint8Array(inputBytes)
  const info = inspectPngBytes(bytes)
  if (!info.ok) {
    throw new Error(info.reason || 'PNG 校验失败')
  }
  const interlace = bytes[28]
  if (interlace !== 0) {
    throw new Error('暂不支持交错（Adam7）PNG 解码')
  }
  if (info.bitDepth !== 8) {
    throw new Error(`暂不支持 ${info.bitDepth} 位深 PNG，仅支持 8 位通道 PNG`)
  }

  // Parse PLTE & tRNS if present
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let pos = 8
  let plte = null
  let trns = null
  while (pos + 12 <= bytes.byteLength) {
    const len = view.getUint32(pos, false)
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7])
    const data = bytes.subarray(pos + 8, pos + 8 + len)
    pos += 12 + len
    if (type === 'PLTE') plte = data
    else if (type === 'tRNS') trns = data
    else if (type === 'IEND') break
  }

  const channelsByColorType = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }
  const bpp = channelsByColorType[info.colorType]
  if (!bpp) {
    throw new Error(`不支持的 PNG 色彩类型 ${info.colorType}`)
  }

  const idat = concatUint8Arrays(info.idatChunks)
  const raw = await inflateZlibStream(idat)
  const { width, height } = info
  const stride = width * bpp
  const expectedRawLen = height * (1 + stride)
  if (raw.byteLength < expectedRawLen) {
    throw new Error('PNG 解压后的扫描行数据不完整')
  }

  const recon = new Uint8Array(height * stride)
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (1 + stride)]
    const rowIn = y * (1 + stride) + 1
    const rowOut = y * stride
    for (let x = 0; x < stride; x++) {
      const val = raw[rowIn + x]
      const a = x >= bpp ? recon[rowOut + x - bpp] : 0
      const b = y > 0 ? recon[rowOut - stride + x] : 0
      const c = (x >= bpp && y > 0) ? recon[rowOut - stride + x - bpp] : 0
      let out = val
      if (filter === 0) out = val
      else if (filter === 1) out = (val + a) & 0xff
      else if (filter === 2) out = (val + b) & 0xff
      else if (filter === 3) out = (val + ((a + b) >> 1)) & 0xff
      else if (filter === 4) out = (val + paethPredictor(a, b, c)) & 0xff
      else throw new Error(`无效的 PNG 扫描行滤波器 ${filter}`)
      recon[rowOut + x] = out
    }
  }

  const pixels = new Uint8Array(width * height * 4)
  const totalPixels = width * height

  if (info.colorType === 6) {
    pixels.set(recon)
  } else if (info.colorType === 2) {
    const tr = trns && trns.length >= 6 ? ((trns[0] << 8) | trns[1]) : -1
    const tg = trns && trns.length >= 6 ? ((trns[2] << 8) | trns[3]) : -1
    const tb = trns && trns.length >= 6 ? ((trns[4] << 8) | trns[5]) : -1
    for (let i = 0; i < totalPixels; i++) {
      const r = recon[i * 3]
      const g = recon[i * 3 + 1]
      const b = recon[i * 3 + 2]
      const a = (r === tr && g === tg && b === tb) ? 0 : 255
      pixels[i * 4] = r
      pixels[i * 4 + 1] = g
      pixels[i * 4 + 2] = b
      pixels[i * 4 + 3] = a
    }
  } else if (info.colorType === 0) {
    const tGray = trns && trns.length >= 2 ? ((trns[0] << 8) | trns[1]) : -1
    for (let i = 0; i < totalPixels; i++) {
      const g = recon[i]
      const a = g === tGray ? 0 : 255
      pixels[i * 4] = g
      pixels[i * 4 + 1] = g
      pixels[i * 4 + 2] = g
      pixels[i * 4 + 3] = a
    }
  } else if (info.colorType === 4) {
    for (let i = 0; i < totalPixels; i++) {
      const g = recon[i * 2]
      const a = recon[i * 2 + 1]
      pixels[i * 4] = g
      pixels[i * 4 + 1] = g
      pixels[i * 4 + 2] = g
      pixels[i * 4 + 3] = a
    }
  } else if (info.colorType === 3) {
    if (!plte) throw new Error('索引色 PNG 缺少 PLTE 调色板')
    for (let i = 0; i < totalPixels; i++) {
      const idx = recon[i]
      const po = idx * 3
      pixels[i * 4] = po + 2 < plte.length ? plte[po] : 0
      pixels[i * 4 + 1] = po + 2 < plte.length ? plte[po + 1] : 0
      pixels[i * 4 + 2] = po + 2 < plte.length ? plte[po + 2] : 0
      pixels[i * 4 + 3] = (trns && idx < trns.length) ? trns[idx] : 255
    }
  }

  return { width, height, pixels, info }
}

/**
 * Encodes non-premultiplied RGBA8 pixels into deterministic lossless PNG bytes.
 */
export function encodeRgbaToPng(width, height, pixels) {
  const buf = pixels instanceof Uint8Array ? pixels : new Uint8Array(pixels)
  return encodeRgbaPngStored(width, height, buf)
}

export function pngBytesToDataUrl(pngBytes) {
  const bytes = pngBytes instanceof Uint8Array ? pngBytes : new Uint8Array(pngBytes)
  if (typeof globalThis.btoa === 'function') {
    let bin = ''
    const chunk = 0x8000
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode(...bytes.subarray(i, Math.min(bytes.length, i + chunk)))
    }
    return 'data:image/png;base64,' + globalThis.btoa(bin)
  }
  return 'data:image/png;base64,' + Buffer.from(bytes).toString('base64')
}

export function createPixelDocument(width, height, initialPixels = null, meta = {}) {
  let w = Number(width)
  let h = Number(height)
  if (!Number.isInteger(w) || !Number.isInteger(h) || w < 1 || h < 1 || w > MAX_ASSET_DIM || h > MAX_ASSET_DIM || w * h > MAX_IMAGE_PIXELS) {
    throw new Error(`无效的像素画布尺寸：${width}×${height}`)
  }

  const expectedLen = w * h * 4
  let pixels = new Uint8Array(expectedLen)
  if (initialPixels) {
    if (initialPixels.length !== expectedLen) {
      throw new Error(`初始像素缓冲长度不匹配：期望 ${expectedLen}，实际 ${initialPixels.length}`)
    }
    pixels.set(initialPixels)
  }

  const sourceAssetId = meta.sourceAssetId ?? null
  const sourceHash = meta.sourceHash ?? null
  const maxHistory = Number.isInteger(meta.maxHistory) && meta.maxHistory >= 1 ? meta.maxHistory : MAX_PIXEL_HISTORY

  const undoStack = []
  const redoStack = []
  let activeStroke = null
  let revision = 0
  let savedRevision = 0

  function inBounds(x, y) {
    return Number.isInteger(x) && Number.isInteger(y) && x >= 0 && y >= 0 && x < w && y < h
  }

  function getPixel(x, y) {
    if (!inBounds(x, y)) return null
    const o = (y * w + x) * 4
    return [pixels[o], pixels[o + 1], pixels[o + 2], pixels[o + 3]]
  }

  function cancelStroke() {
    if (!activeStroke) return { canceled: false, revertedCount: 0 }
    let revertedCount = 0
    for (const [pixelIndex, before] of activeStroke.beforeMap.entries()) {
      const o = pixelIndex * 4
      pixels[o] = before[0]
      pixels[o + 1] = before[1]
      pixels[o + 2] = before[2]
      pixels[o + 3] = before[3]
      revertedCount += 1
    }
    activeStroke = null
    return { canceled: true, revertedCount }
  }

  function beginStroke(label = 'stroke') {
    if (activeStroke) {
      cancelStroke()
    }
    activeStroke = {
      label: String(label || 'stroke'),
      beforeMap: new Map()
    }
    return true
  }

  function setStrokePixel(x, y, rgba) {
    if (!activeStroke || !inBounds(x, y)) return false
    const next = normalizeRgba(rgba)
    const pixelIndex = y * w + x
    const o = pixelIndex * 4
    if (!activeStroke.beforeMap.has(pixelIndex)) {
      activeStroke.beforeMap.set(pixelIndex, [pixels[o], pixels[o + 1], pixels[o + 2], pixels[o + 3]])
    }
    pixels[o] = next[0]
    pixels[o + 1] = next[1]
    pixels[o + 2] = next[2]
    pixels[o + 3] = next[3]
    return true
  }

  function commitStroke() {
    if (!activeStroke) return { committed: false, changedCount: 0 }
    const { label, beforeMap } = activeStroke
    activeStroke = null
    const changes = []
    for (const [pixelIndex, before] of beforeMap.entries()) {
      const o = pixelIndex * 4
      const after = [pixels[o], pixels[o + 1], pixels[o + 2], pixels[o + 3]]
      if (before[0] !== after[0] || before[1] !== after[1] || before[2] !== after[2] || before[3] !== after[3]) {
        changes.push({
          index: pixelIndex,
          x: pixelIndex % w,
          y: Math.floor(pixelIndex / w),
          before,
          after
        })
      }
    }
    if (changes.length === 0) {
      return { committed: false, changedCount: 0 }
    }
    const entry = { type: 'diff', label, changes }
    undoStack.push(entry)
    if (undoStack.length > maxHistory) undoStack.shift()
    redoStack.length = 0
    revision += 1
    return { committed: true, changedCount: changes.length, entry }
  }

  function applyCanvasSnapshot(newWidth, newHeight, newPixels, label = 'transform') {
    const nw = Number(newWidth)
    const nh = Number(newHeight)
    if (!Number.isInteger(nw) || !Number.isInteger(nh) || nw < 1 || nh < 1 || nw > MAX_ASSET_DIM || nh > MAX_ASSET_DIM || nw * nh > MAX_IMAGE_PIXELS) {
      throw new Error(`无效的目标画布尺寸：${newWidth}×${newHeight}`)
    }
    const nextBuf = newPixels instanceof Uint8Array ? newPixels : new Uint8Array(newPixels)
    if (nextBuf.length !== nw * nh * 4) {
      throw new Error(`目标像素缓冲长度不匹配：期望 ${nw * nh * 4}，实际 ${nextBuf.length}`)
    }
    if (activeStroke) cancelStroke()

    if (nw === w && nh === h) {
      let same = true
      for (let i = 0; i < pixels.length; i++) {
        if (pixels[i] !== nextBuf[i]) {
          same = false
          break
        }
      }
      if (same) return { committed: false }
    }

    const entry = {
      type: 'snapshot',
      label: String(label || 'transform'),
      beforeWidth: w,
      beforeHeight: h,
      beforePixels: new Uint8Array(pixels),
      afterWidth: nw,
      afterHeight: nh,
      afterPixels: new Uint8Array(nextBuf)
    }
    w = nw
    h = nh
    pixels = new Uint8Array(nextBuf)
    undoStack.push(entry)
    if (undoStack.length > maxHistory) undoStack.shift()
    redoStack.length = 0
    revision += 1
    return { committed: true, entry }
  }

  function undo() {
    if (activeStroke) cancelStroke()
    if (!undoStack.length) return { ok: false }
    const entry = undoStack.pop()
    if (entry.type === 'snapshot') {
      w = entry.beforeWidth
      h = entry.beforeHeight
      pixels = new Uint8Array(entry.beforePixels)
    } else {
      for (const ch of entry.changes) {
        const o = ch.index * 4
        pixels[o] = ch.before[0]
        pixels[o + 1] = ch.before[1]
        pixels[o + 2] = ch.before[2]
        pixels[o + 3] = ch.before[3]
      }
    }
    redoStack.push(entry)
    revision += 1
    return { ok: true, entry }
  }

  function redo() {
    if (activeStroke) cancelStroke()
    if (!redoStack.length) return { ok: false }
    const entry = redoStack.pop()
    if (entry.type === 'snapshot') {
      w = entry.afterWidth
      h = entry.afterHeight
      pixels = new Uint8Array(entry.afterPixels)
    } else {
      for (const ch of entry.changes) {
        const o = ch.index * 4
        pixels[o] = ch.after[0]
        pixels[o + 1] = ch.after[1]
        pixels[o + 2] = ch.after[2]
        pixels[o + 3] = ch.after[3]
      }
    }
    undoStack.push(entry)
    revision += 1
    return { ok: true, entry }
  }

  function toPngBytes() {
    return encodeRgbaToPng(w, h, pixels)
  }

  return {
    get width() { return w },
    get height() { return h },
    get pixels() { return pixels },
    get sourceAssetId() { return sourceAssetId },
    get sourceHash() { return sourceHash },
    get revision() { return revision },
    get undoCount() { return undoStack.length },
    get redoCount() { return redoStack.length },
    inBounds,
    getPixel,
    clonePixels: () => new Uint8Array(pixels),
    hasActiveStroke: () => activeStroke !== null,
    beginStroke,
    setStrokePixel,
    commitStroke,
    cancelStroke,
    applyCanvasSnapshot,
    undo,
    redo,
    canUndo: () => undoStack.length > 0,
    canRedo: () => redoStack.length > 0,
    isDirty: () => revision !== savedRevision,
    markSaved: () => { savedRevision = revision },
    toPngBytes,
    toDataUrl: () => pngBytesToDataUrl(toPngBytes()),
    getHash: () => sha256Hex(toPngBytes())
  }
}

export async function createPixelDocumentFromPng(pngBytes, meta = {}) {
  const decoded = await decodePngToRgba(pngBytes)
  const sourceHash = meta.sourceHash ?? sha256Hex(pngBytes instanceof Uint8Array ? pngBytes : new Uint8Array(pngBytes))
  return createPixelDocument(decoded.width, decoded.height, decoded.pixels, {
    ...meta,
    sourceHash
  })
}

function generateDerivedAssetId() {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `asset_${globalThis.crypto.randomUUID()}`
  }
  const rand = Math.random().toString(16).slice(2, 10)
  return `asset_${Date.now().toString(16)}_${rand}`
}

/**
 * Non-destructive derive: creates a brand-new Asset entry in doc.assets[]
 * pointing to the edited PNG hash. The original asset & its sourceHash are untouched.
 */
export function deriveAssetCopyInDoc(doc, sourceAssetId, pngBytes, options = {}) {
  if (!doc || doc.format !== DOCUMENT_FORMAT_V2 || !Array.isArray(doc.assets)) {
    return { ok: false, code: 'INVALID_DOCUMENT', reason: '当前工程不是 v2 格式' }
  }
  const src = doc.assets.find(a => a.id === sourceAssetId)
  if (!src) {
    return { ok: false, code: 'ASSET_NOT_FOUND', reason: '找不到来源素材' }
  }
  const bytes = pngBytes instanceof Uint8Array ? pngBytes : new Uint8Array(pngBytes)
  const info = inspectPngBytes(bytes)
  if (!info.ok) {
    return { ok: false, code: info.code || 'INVALID_PNG', reason: info.reason || 'PNG 编码无效' }
  }
  const newHash = sha256Hex(bytes)
  const nextDoc = structuredClone(doc)
  const customName = typeof options.name === 'string' ? options.name.trim() : ''
  const derivedName = customName || `${src.name} (副本)`
  const newAsset = {
    id: generateDerivedAssetId(),
    name: derivedName,
    kind: src.kind || 'tile',
    sourceHash: newHash,
    currentHash: newHash,
    width: info.width,
    height: info.height,
    tags: Array.isArray(src.tags) ? [...src.tags] : [],
    source: src.source ? `${src.source}#derived` : `${derivedName}.png`,
    derivedFrom: src.id,
    derivedFromSourceHash: src.sourceHash,
    byteSize: bytes.byteLength,
    hasAlpha: info.hasAlpha,
    alphaMode: info.alphaMode,
    colorType: info.colorType,
    bitDepth: info.bitDepth,
    frames: []
  }
  nextDoc.assets.push(newAsset)
  return {
    ok: true,
    doc: nextDoc,
    asset: newAsset,
    objectHash: newHash,
    pngBytes: bytes
  }
}

/**
 * Explicit replace: updates ONLY asset.currentHash while strictly preserving
 * asset.sourceHash (the read-only original PNG remains immutable on disk).
 */
export function replaceAssetCurrentInDoc(doc, assetId, pngBytes, options = {}) {
  if (!options.confirmed) {
    return { ok: false, code: 'REPLACE_CONFIRMATION_REQUIRED', reason: '明确替换当前图前必须经过用户确认' }
  }
  if (!doc || doc.format !== DOCUMENT_FORMAT_V2 || !Array.isArray(doc.assets)) {
    return { ok: false, code: 'INVALID_DOCUMENT', reason: '当前工程不是 v2 格式' }
  }
  const idx = doc.assets.findIndex(a => a.id === assetId)
  if (idx < 0) {
    return { ok: false, code: 'ASSET_NOT_FOUND', reason: '找不到目标素材' }
  }
  const bytes = pngBytes instanceof Uint8Array ? pngBytes : new Uint8Array(pngBytes)
  const info = inspectPngBytes(bytes)
  if (!info.ok) {
    return { ok: false, code: info.code || 'INVALID_PNG', reason: info.reason || 'PNG 编码无效' }
  }
  const newHash = sha256Hex(bytes)
  const nextDoc = structuredClone(doc)
  const target = nextDoc.assets[idx]
  const immutableSourceHash = target.sourceHash
  // NEVER modify target.sourceHash — read-only original PNG stays intact!
  target.currentHash = newHash
  target.width = info.width
  target.height = info.height
  target.byteSize = bytes.byteLength
  target.hasAlpha = info.hasAlpha
  target.alphaMode = info.alphaMode
  target.colorType = info.colorType
  target.bitDepth = info.bitDepth
  return {
    ok: true,
    doc: nextDoc,
    asset: target,
    objectHash: newHash,
    sourceHash: immutableSourceHash,
    pngBytes: bytes
  }
}
