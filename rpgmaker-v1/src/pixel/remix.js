// P05 Pixel Remix: Background Removal (Boundary 4-Connected & Global with Tolerance & Preview Mask),
// Exact RGBA Palette Extraction, Simultaneous Batch Recolor (Original-Pixel Mapping, Default Preserve Alpha),
// and Optional Preset Palettes (Never Auto-Applied)
// Works identically in Node ESM and native browser ESM without Node-only imports.

import { clampSelectionToDoc } from './selection.js'
import { rgbaToHex } from './tools.js'

function clampByte(n) {
  const v = Math.round(Number(n))
  if (!Number.isFinite(v)) return 0
  return Math.max(0, Math.min(255, v))
}

function normalizeRgba(rgba) {
  if (!rgba || rgba.length < 4) throw new Error('颜色必须为 4 分量 RGBA')
  return [clampByte(rgba[0]), clampByte(rgba[1]), clampByte(rgba[2]), clampByte(rgba[3])]
}

export function rgbaKey(rgba) {
  return `${clampByte(rgba[0])},${clampByte(rgba[1])},${clampByte(rgba[2])},${clampByte(rgba[3])}`
}

/**
 * Optional reference palettes — strictly opt-in presets, NEVER auto-applied to any image.
 */
export const OPTIONAL_PRESET_PALETTES = [
  {
    id: 'legacy_14',
    name: '经典 14 色参考预设（可选，不自动套用）',
    colors: [
      { name: '墨黑', hex: '#141824', rgba: [20, 24, 36, 255] },
      { name: '纯白', hex: '#f4f6f8', rgba: [244, 246, 248, 255] },
      { name: '暖肤', hex: '#ffcb96', rgba: [255, 203, 150, 255] },
      { name: '赭土', hex: '#ac673e', rgba: [172, 103, 62, 255] },
      { name: '砂黄', hex: '#e2b672', rgba: [226, 182, 114, 255] },
      { name: '亮金', hex: '#ffd875', rgba: [255, 216, 117, 255] },
      { name: '草绿', hex: '#7ab869', rgba: [122, 184, 105, 255] },
      { name: '深林', hex: '#328254', rgba: [50, 130, 84, 255] },
      { name: '清溪', hex: '#65c6cf', rgba: [101, 198, 207, 255] },
      { name: '深水', hex: '#3885ad', rgba: [56, 133, 173, 255] },
      { name: '靛蓝', hex: '#305eac', rgba: [48, 94, 172, 255] },
      { name: '绛紫', hex: '#98456c', rgba: [152, 69, 108, 255] },
      { name: '朱红', hex: '#d57445', rgba: [213, 116, 69, 255] },
      { name: '石灰', hex: '#8b9bb4', rgba: [139, 155, 180, 255] }
    ]
  }
]

/**
 * Checks whether an RGBA pixel matches targetRgba within Chebyshev per-channel RGB tolerance.
 * Fully transparent pixels (a === 0) are ignored by default so already-removed areas are not re-counted.
 */
export function colorMatchesTolerance(r, g, b, a, targetRgba, tolerance = 0, options = {}) {
  const includeTransparent = Boolean(options.includeTransparent)
  if (!includeTransparent && a === 0) return false
  const tol = clampByte(tolerance)
  const dr = Math.abs(r - targetRgba[0])
  const dg = Math.abs(g - targetRgba[1])
  const db = Math.abs(b - targetRgba[2])
  if (Math.max(dr, dg, db) > tol) return false
  if (options.matchAlpha) {
    return Math.abs(a - targetRgba[3]) <= tol
  }
  return true
}

/**
 * Computes a non-destructive background removal mask (Uint8Array of 0/1) without modifying pixelDoc.
 * - mode === 'boundary': strictly 4-connected BFS starting ONLY from outer perimeter pixels matching sampleColor.
 *   Enclosed interior pixels of the same color (e.g., white eyes inside a dark outline) remain untouched!
 * - mode === 'global': matches all non-transparent pixels within tolerance across the canvas (or selection).
 */
export function computeBackgroundRemovalMask(pixelDoc, options = {}) {
  if (!pixelDoc || pixelDoc.width < 1 || pixelDoc.height < 1) {
    return { ok: false, code: 'INVALID_DOCUMENT', reason: '像素文档无效' }
  }
  const mode = options.mode === 'global' ? 'global' : 'boundary'
  const sampleColor = normalizeRgba(options.sampleColor || [255, 255, 255, 255])
  const tolerance = clampByte(options.tolerance ?? 0)
  const matchAlpha = Boolean(options.matchAlpha)

  const w = pixelDoc.width
  const h = pixelDoc.height
  const pixels = pixelDoc.pixels

  let minX = 0
  let minY = 0
  let maxX = w - 1
  let maxY = h - 1
  if (options.selectionRect) {
    const sel = clampSelectionToDoc(options.selectionRect, w, h)
    if (sel) {
      minX = sel.x
      minY = sel.y
      maxX = sel.x + sel.w - 1
      maxY = sel.y + sel.h - 1
    }
  }

  const mask = new Uint8Array(w * h)
  let matchCount = 0

  if (mode === 'global') {
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const idx = y * w + x
        const o = idx * 4
        if (colorMatchesTolerance(pixels[o], pixels[o + 1], pixels[o + 2], pixels[o + 3], sampleColor, tolerance, { matchAlpha })) {
          mask[idx] = 1
          matchCount += 1
        }
      }
    }
    return {
      ok: true,
      mode,
      sampleColor,
      tolerance,
      width: w,
      height: h,
      mask,
      matchCount
    }
  }

  // Boundary 4-connected BFS: seed strictly from outer edges of [minX..maxX, minY..maxY]
  const queueX = new Int32Array(w * h)
  const queueY = new Int32Array(w * h)
  let head = 0
  let tail = 0

  const trySeed = (x, y) => {
    const idx = y * w + x
    if (mask[idx]) return
    const o = idx * 4
    if (colorMatchesTolerance(pixels[o], pixels[o + 1], pixels[o + 2], pixels[o + 3], sampleColor, tolerance, { matchAlpha })) {
      mask[idx] = 1
      queueX[tail] = x
      queueY[tail] = y
      tail += 1
      matchCount += 1
    }
  }

  for (let x = minX; x <= maxX; x++) {
    trySeed(x, minY)
    trySeed(x, maxY)
  }
  for (let y = minY + 1; y < maxY; y++) {
    trySeed(minX, y)
    trySeed(maxX, y)
  }

  while (head < tail) {
    const cx = queueX[head]
    const cy = queueY[head]
    head += 1

    const neighbors = [
      [cx - 1, cy],
      [cx + 1, cy],
      [cx, cy - 1],
      [cx, cy + 1]
    ]
    for (let i = 0; i < 4; i++) {
      const nx = neighbors[i][0]
      const ny = neighbors[i][1]
      if (nx < minX || nx > maxX || ny < minY || ny > maxY) continue
      const idx = ny * w + nx
      if (mask[idx]) continue
      const o = idx * 4
      if (colorMatchesTolerance(pixels[o], pixels[o + 1], pixels[o + 2], pixels[o + 3], sampleColor, tolerance, { matchAlpha })) {
        mask[idx] = 1
        queueX[tail] = nx
        queueY[tail] = ny
        tail += 1
        matchCount += 1
      }
    }
  }

  return {
    ok: true,
    mode,
    sampleColor,
    tolerance,
    width: w,
    height: h,
    mask,
    matchCount
  }
}

/**
 * Applies background removal to pixelDoc as ONE single undoable stroke (matched pixels -> [0,0,0,0]).
 */
export function applyBackgroundRemoval(pixelDoc, options = {}) {
  const plan = computeBackgroundRemovalMask(pixelDoc, options)
  if (!plan.ok) return plan
  if (plan.matchCount === 0) {
    return { ok: true, committed: false, removedCount: 0, mode: plan.mode, mask: plan.mask }
  }

  const w = pixelDoc.width
  const h = pixelDoc.height
  pixelDoc.beginStroke(`bg_remove_${plan.mode}`)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (plan.mask[y * w + x]) {
        pixelDoc.setStrokePixel(x, y, [0, 0, 0, 0])
      }
    }
  }
  const res = pixelDoc.commitStroke()
  return {
    ok: true,
    mode: plan.mode,
    committed: res.committed,
    removedCount: res.changedCount,
    mask: plan.mask
  }
}

/**
 * Extracts exact non-premultiplied RGBA color counts from pixelDoc (sorted descending by count).
 * Fully transparent pixels (alpha === 0) are counted separately unless includeTransparent: true.
 */
export function extractPaletteByRgba(pixelDoc, options = {}) {
  if (!pixelDoc || pixelDoc.width < 1 || pixelDoc.height < 1) {
    return { entries: [], totalPixels: 0, nonTransparentPixels: 0, transparentCount: 0, uniqueColors: 0 }
  }
  const includeTransparent = Boolean(options.includeTransparent)
  const w = pixelDoc.width
  const h = pixelDoc.height
  const pixels = pixelDoc.pixels

  let minX = 0
  let minY = 0
  let maxX = w - 1
  let maxY = h - 1
  if (options.selectionRect) {
    const sel = clampSelectionToDoc(options.selectionRect, w, h)
    if (sel) {
      minX = sel.x
      minY = sel.y
      maxX = sel.x + sel.w - 1
      maxY = sel.y + sel.h - 1
    }
  }

  const counts = new Map()
  let totalPixels = 0
  let transparentCount = 0

  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      const o = (y * w + x) * 4
      const r = pixels[o]
      const g = pixels[o + 1]
      const b = pixels[o + 2]
      const a = pixels[o + 3]
      totalPixels += 1
      if (a === 0) {
        transparentCount += 1
        if (!includeTransparent) continue
      }
      const key = `${r},${g},${b},${a}`
      const existing = counts.get(key)
      if (existing) {
        existing.count += 1
      } else {
        counts.set(key, {
          key,
          rgba: [r, g, b, a],
          hex: rgbaToHex([r, g, b, a]),
          alpha: a,
          count: 1
        })
      }
    }
  }

  const entries = Array.from(counts.values()).sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count
    for (let i = 0; i < 4; i++) {
      if (a.rgba[i] !== b.rgba[i]) return a.rgba[i] - b.rgba[i]
    }
    return 0
  })

  return {
    entries,
    totalPixels,
    nonTransparentPixels: totalPixels - transparentCount,
    transparentCount,
    uniqueColors: entries.length
  }
}

/**
 * Computes a non-destructive simultaneous batch recolor preview without mutating pixelDoc.
 * EVERY pixel is matched strictly against its ORIGINAL RGBA value before any rule applies:
 * thus running A -> B and B -> C together guarantees original A becomes B and original B becomes C!
 * By default (preserveAlpha !== false), original alpha is preserved on every replaced pixel.
 */
export function computeBatchRecolorPreview(pixelDoc, mappings = [], options = {}) {
  if (!pixelDoc || pixelDoc.width < 1 || pixelDoc.height < 1) {
    return { ok: false, code: 'INVALID_DOCUMENT', reason: '像素文档无效' }
  }
  const defaultPreserveAlpha = options.preserveAlpha !== false
  const w = pixelDoc.width
  const h = pixelDoc.height
  const orig = pixelDoc.pixels
  const out = new Uint8Array(orig)
  const changedMask = new Uint8Array(w * h)

  const normalizedRules = []
  const exactMap = new Map()
  for (let i = 0; i < mappings.length; i++) {
    const m = mappings[i]
    if (!m || !m.fromRgba || !m.toRgba) continue
    const fromRgba = normalizeRgba(m.fromRgba)
    const toRgba = normalizeRgba(m.toRgba)
    const preserveAlpha = m.preserveAlpha !== undefined ? Boolean(m.preserveAlpha) : defaultPreserveAlpha
    const key = rgbaKey(fromRgba)
    const rule = { index: i, key, fromRgba, toRgba, preserveAlpha }
    normalizedRules.push(rule)
    // First rule defined for the same original source RGBA wins
    if (!exactMap.has(key)) {
      exactMap.set(key, rule)
    }
  }

  let minX = 0
  let minY = 0
  let maxX = w - 1
  let maxY = h - 1
  if (options.selectionRect) {
    const sel = clampSelectionToDoc(options.selectionRect, w, h)
    if (sel) {
      minX = sel.x
      minY = sel.y
      maxX = sel.x + sel.w - 1
      maxY = sel.y + sel.h - 1
    }
  }

  let changedCount = 0
  const ruleMatchCounts = new Array(mappings.length).fill(0)

  if (exactMap.size > 0) {
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const idx = y * w + x
        const o = idx * 4
        const r = orig[o]
        const g = orig[o + 1]
        const b = orig[o + 2]
        const a = orig[o + 3]
        const rule = exactMap.get(`${r},${g},${b},${a}`)
        if (!rule) continue

        const nr = rule.toRgba[0]
        const ng = rule.toRgba[1]
        const nb = rule.toRgba[2]
        const na = rule.preserveAlpha ? a : rule.toRgba[3]
        ruleMatchCounts[rule.index] += 1

        if (nr !== r || ng !== g || nb !== b || na !== a) {
          out[o] = nr
          out[o + 1] = ng
          out[o + 2] = nb
          out[o + 3] = na
          changedMask[idx] = 1
          changedCount += 1
        }
      }
    }
  }

  return {
    ok: true,
    width: w,
    height: h,
    pixels: out,
    changedMask,
    changedCount,
    ruleMatchCounts
  }
}

/**
 * Applies simultaneous batch recolor as ONE single undoable transaction on pixelDoc.
 */
export function applyBatchRecolor(pixelDoc, mappings = [], options = {}) {
  const preview = computeBatchRecolorPreview(pixelDoc, mappings, options)
  if (!preview.ok) return preview
  if (preview.changedCount === 0) {
    return { ok: true, committed: false, changedCount: 0, ruleMatchCounts: preview.ruleMatchCounts }
  }

  const w = pixelDoc.width
  const h = pixelDoc.height
  pixelDoc.beginStroke('batch_recolor')
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = y * w + x
      if (!preview.changedMask[idx]) continue
      const o = idx * 4
      pixelDoc.setStrokePixel(x, y, [
        preview.pixels[o],
        preview.pixels[o + 1],
        preview.pixels[o + 2],
        preview.pixels[o + 3]
      ])
    }
  }
  const res = pixelDoc.commitStroke()
  return {
    ok: true,
    committed: res.committed,
    changedCount: res.changedCount,
    ruleMatchCounts: preview.ruleMatchCounts
  }
}
