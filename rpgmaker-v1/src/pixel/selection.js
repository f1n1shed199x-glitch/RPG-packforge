// P04 Pixel Operations: 4-Connected Flood Fill, Rectangular Selection,
// Copy / Cut / Paste Preview with Explicit Overflow Choice (Expand vs Clip),
// Horizontal / Vertical Flip, and 90-Degree Rotation (CW / CCW)
// Works identically in Node ESM and native browser ESM without Node-only imports.

import { MAX_ASSET_DIM } from '../core/schema.js'
import { MAX_IMAGE_PIXELS } from '../assets/library.js'

function clampByte(n) {
  const v = Math.round(Number(n))
  if (!Number.isFinite(v)) return 0
  return Math.max(0, Math.min(255, v))
}

function normalizeRgba(rgba) {
  if (!rgba || rgba.length < 4) throw new Error('像素颜色必须为 4 分量 RGBA')
  return [clampByte(rgba[0]), clampByte(rgba[1]), clampByte(rgba[2]), clampByte(rgba[3])]
}

function rgbaEqual(pixels, offset, target) {
  return (
    pixels[offset] === target[0] &&
    pixels[offset + 1] === target[1] &&
    pixels[offset + 2] === target[2] &&
    pixels[offset + 3] === target[3]
  )
}

export function normalizeSelectionRect(x0, y0, x1, y1, width, height) {
  if (width < 1 || height < 1) return null
  const rx0 = Math.max(0, Math.min(width - 1, Math.min(Math.trunc(x0), Math.trunc(x1))))
  const ry0 = Math.max(0, Math.min(height - 1, Math.min(Math.trunc(y0), Math.trunc(y1))))
  const rx1 = Math.max(0, Math.min(width - 1, Math.max(Math.trunc(x0), Math.trunc(x1))))
  const ry1 = Math.max(0, Math.min(height - 1, Math.max(Math.trunc(y0), Math.trunc(y1))))
  return {
    x: rx0,
    y: ry0,
    w: rx1 - rx0 + 1,
    h: ry1 - ry0 + 1
  }
}

export function clampSelectionToDoc(rect, width, height) {
  if (!rect || rect.w < 1 || rect.h < 1 || width < 1 || height < 1) return null
  const x0 = Math.max(0, Math.min(width - 1, Math.trunc(rect.x)))
  const y0 = Math.max(0, Math.min(height - 1, Math.trunc(rect.y)))
  const x1 = Math.max(x0, Math.min(width - 1, Math.trunc(rect.x + rect.w - 1)))
  const y1 = Math.max(y0, Math.min(height - 1, Math.trunc(rect.y + rect.h - 1)))
  return { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 }
}

/**
 * 4-connected iterative flood fill (up/down/left/right ONLY; diagonal same-color pixels are NOT filled).
 * Commits as a single undoable transaction on pixelDoc.
 */
export function floodFill4Connected(pixelDoc, startX, startY, fillRgba, selectionRect = null) {
  const x0 = Math.trunc(startX)
  const y0 = Math.trunc(startY)
  if (!pixelDoc.inBounds(x0, y0)) {
    return { ok: false, filledCount: 0, reason: '起始点超出画布范围' }
  }

  let minX = 0
  let minY = 0
  let maxX = pixelDoc.width - 1
  let maxY = pixelDoc.height - 1
  if (selectionRect) {
    const sel = clampSelectionToDoc(selectionRect, pixelDoc.width, pixelDoc.height)
    if (sel) {
      if (x0 < sel.x || y0 < sel.y || x0 >= sel.x + sel.w || y0 >= sel.y + sel.h) {
        return { ok: false, filledCount: 0, reason: '起始点位于当前选区之外' }
      }
      minX = sel.x
      minY = sel.y
      maxX = sel.x + sel.w - 1
      maxY = sel.y + sel.h - 1
    }
  }

  const nextColor = normalizeRgba(fillRgba)
  const seedColor = pixelDoc.getPixel(x0, y0)
  if (
    seedColor[0] === nextColor[0] &&
    seedColor[1] === nextColor[1] &&
    seedColor[2] === nextColor[2] &&
    seedColor[3] === nextColor[3]
  ) {
    return { ok: true, filledCount: 0, committed: false }
  }

  const w = pixelDoc.width
  const h = pixelDoc.height
  const pixels = pixelDoc.pixels
  const visited = new Uint8Array(w * h)
  const queueX = new Int32Array(w * h)
  const queueY = new Int32Array(w * h)
  let head = 0
  let tail = 0

  visited[y0 * w + x0] = 1
  queueX[tail] = x0
  queueY[tail] = y0
  tail += 1

  pixelDoc.beginStroke('fill')
  let filledCount = 0
  while (head < tail) {
    const cx = queueX[head]
    const cy = queueY[head]
    head += 1

    pixelDoc.setStrokePixel(cx, cy, nextColor)
    filledCount += 1

    // Strictly 4-connected orthogonal neighbors: left, right, up, down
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
      if (visited[idx]) continue
      if (rgbaEqual(pixels, idx * 4, seedColor)) {
        visited[idx] = 1
        queueX[tail] = nx
        queueY[tail] = ny
        tail += 1
      }
    }
  }

  const commitRes = pixelDoc.commitStroke()
  return {
    ok: true,
    filledCount,
    committed: commitRes.committed,
    changedCount: commitRes.changedCount
  }
}

export function extractPixelBlock(pixelDoc, rect) {
  const sel = clampSelectionToDoc(rect, pixelDoc.width, pixelDoc.height)
  if (!sel) return null
  const out = new Uint8Array(sel.w * sel.h * 4)
  for (let row = 0; row < sel.h; row++) {
    const srcOff = ((sel.y + row) * pixelDoc.width + sel.x) * 4
    const dstOff = row * sel.w * 4
    out.set(pixelDoc.pixels.subarray(srcOff, srcOff + sel.w * 4), dstOff)
  }
  return {
    width: sel.w,
    height: sel.h,
    pixels: out,
    sourceRect: sel
  }
}

export function copySelectionFromDoc(pixelDoc, selectionRect) {
  if (!selectionRect) {
    return { ok: false, code: 'NO_SELECTION', reason: '请先框选需要复制的像素区域' }
  }
  const block = extractPixelBlock(pixelDoc, selectionRect)
  if (!block) {
    return { ok: false, code: 'INVALID_SELECTION', reason: '选区无效' }
  }
  return { ok: true, clipboard: block }
}

/**
 * Cut is an explicit, atomic transaction: copies selected block to clipboard
 * and clears the selected pixels to transparent [0, 0, 0, 0] in a single undoable step.
 */
export function cutSelectionFromDoc(pixelDoc, selectionRect) {
  if (!selectionRect) {
    return { ok: false, code: 'NO_SELECTION', reason: '请先框选需要剪切的像素区域' }
  }
  const block = extractPixelBlock(pixelDoc, selectionRect)
  if (!block) {
    return { ok: false, code: 'INVALID_SELECTION', reason: '选区无效' }
  }
  const { x, y, w, h } = block.sourceRect
  pixelDoc.beginStroke('cut')
  for (let dy = 0; dy < h; dy++) {
    for (let dx = 0; dx < w; dx++) {
      pixelDoc.setStrokePixel(x + dx, y + dy, [0, 0, 0, 0])
    }
  }
  const commitRes = pixelDoc.commitStroke()
  return {
    ok: true,
    clipboard: block,
    committed: commitRes.committed,
    changedCount: commitRes.changedCount
  }
}

/**
 * Inspects a paste target block against current canvas dimensions and reports
 * exact target bounds, overflowing pixel count, and expanded canvas bounds if expanded.
 */
export function inspectPasteBounds(docWidth, docHeight, targetX, targetY, blockWidth, blockHeight) {
  const x = Math.trunc(targetX)
  const y = Math.trunc(targetY)
  const w = Math.trunc(blockWidth)
  const h = Math.trunc(blockHeight)

  const clipX0 = Math.max(0, x)
  const clipY0 = Math.max(0, y)
  const clipX1 = Math.min(docWidth, x + w)
  const clipY1 = Math.min(docHeight, y + h)
  const inBoundsW = Math.max(0, clipX1 - clipX0)
  const inBoundsH = Math.max(0, clipY1 - clipY0)
  const totalPixels = w * h
  const inBoundsPixels = inBoundsW * inBoundsH
  const overflowPixels = totalPixels - inBoundsPixels

  const minX = Math.min(0, x)
  const minY = Math.min(0, y)
  const maxX = Math.max(docWidth, x + w)
  const maxY = Math.max(docHeight, y + h)
  const expandedWidth = maxX - minX
  const expandedHeight = maxY - minY
  const shiftX = -minX
  const shiftY = -minY

  const overflowLeft = Math.max(0, -x)
  const overflowTop = Math.max(0, -y)
  const overflowRight = Math.max(0, (x + w) - docWidth)
  const overflowBottom = Math.max(0, (y + h) - docHeight)

  return {
    targetRect: { x, y, w, h },
    inBoundsRect: inBoundsPixels > 0 ? { x: clipX0, y: clipY0, w: inBoundsW, h: inBoundsH } : null,
    totalPixels,
    inBoundsPixels,
    overflowPixels,
    hasOverflow: overflowPixels > 0,
    overflowSides: { left: overflowLeft, right: overflowRight, top: overflowTop, bottom: overflowBottom },
    expandedWidth,
    expandedHeight,
    shiftX,
    shiftY
  }
}

/**
 * Commits a floating paste block to pixelDoc as ONE single undoable transaction.
 * When any target pixel overflows the canvas, overflowMode MUST be explicitly
 * 'expand' or 'clip'; silent default truncation is strictly forbidden.
 */
export function commitPasteToDoc(pixelDoc, pasteBlock, targetX, targetY, options = {}) {
  if (!pasteBlock || !pasteBlock.pixels || pasteBlock.width < 1 || pasteBlock.height < 1) {
    return { ok: false, code: 'EMPTY_CLIPBOARD', reason: '没有可粘贴的像素内容' }
  }
  const x = Math.trunc(targetX)
  const y = Math.trunc(targetY)
  const bw = pasteBlock.width
  const bh = pasteBlock.height
  const bounds = inspectPasteBounds(pixelDoc.width, pixelDoc.height, x, y, bw, bh)

  if (bounds.hasOverflow && options.overflowMode !== 'expand' && options.overflowMode !== 'clip') {
    return {
      ok: false,
      code: 'PASTE_OVERFLOW_CONFIRMATION_REQUIRED',
      reason: `粘贴目标超出画布 ${bounds.overflowPixels} 像素，请明确选择「扩画布并完整粘贴」或「裁剪超出部分并粘贴」`,
      bounds
    }
  }

  const label = options.label || 'paste'
  const skipTransparent = Boolean(options.skipTransparent)

  if (bounds.hasOverflow && options.overflowMode === 'expand') {
    const newW = bounds.expandedWidth
    const newH = bounds.expandedHeight
    if (newW > MAX_ASSET_DIM || newH > MAX_ASSET_DIM || newW * newH > MAX_IMAGE_PIXELS) {
      return { ok: false, code: 'EXPAND_LIMIT_EXCEEDED', reason: `扩展后的画布尺寸（${newW}×${newH}）超出上限` }
    }
    const nextPixels = new Uint8Array(newW * newH * 4)
    // Copy existing canvas shifted by (shiftX, shiftY)
    for (let row = 0; row < pixelDoc.height; row++) {
      const srcOff = row * pixelDoc.width * 4
      const dstOff = ((row + bounds.shiftY) * newW + bounds.shiftX) * 4
      nextPixels.set(pixelDoc.pixels.subarray(srcOff, srcOff + pixelDoc.width * 4), dstOff)
    }
    // Composite pasted block at (x + shiftX, y + shiftY)
    const dstStartX = x + bounds.shiftX
    const dstStartY = y + bounds.shiftY
    for (let row = 0; row < bh; row++) {
      for (let col = 0; col < bw; col++) {
        const sOff = (row * bw + col) * 4
        if (skipTransparent && pasteBlock.pixels[sOff + 3] === 0) continue
        const dOff = ((dstStartY + row) * newW + (dstStartX + col)) * 4
        nextPixels[dOff] = pasteBlock.pixels[sOff]
        nextPixels[dOff + 1] = pasteBlock.pixels[sOff + 1]
        nextPixels[dOff + 2] = pasteBlock.pixels[sOff + 2]
        nextPixels[dOff + 3] = pasteBlock.pixels[sOff + 3]
      }
    }
    const snapRes = pixelDoc.applyCanvasSnapshot(newW, newH, nextPixels, label)
    return {
      ok: true,
      mode: 'expand',
      committed: snapRes.committed,
      bounds,
      selectionRect: { x: dstStartX, y: dstStartY, w: bw, h: bh }
    }
  }

  // Either fits cleanly or user explicitly chose 'clip'
  pixelDoc.beginStroke(label)
  for (let row = 0; row < bh; row++) {
    const dy = y + row
    if (dy < 0 || dy >= pixelDoc.height) continue
    for (let col = 0; col < bw; col++) {
      const dx = x + col
      if (dx < 0 || dx >= pixelDoc.width) continue
      const sOff = (row * bw + col) * 4
      if (skipTransparent && pasteBlock.pixels[sOff + 3] === 0) continue
      pixelDoc.setStrokePixel(dx, dy, [
        pasteBlock.pixels[sOff],
        pasteBlock.pixels[sOff + 1],
        pasteBlock.pixels[sOff + 2],
        pasteBlock.pixels[sOff + 3]
      ])
    }
  }
  const commitRes = pixelDoc.commitStroke()
  return {
    ok: true,
    mode: bounds.hasOverflow ? 'clip' : 'in_bounds',
    committed: commitRes.committed,
    changedCount: commitRes.changedCount,
    bounds,
    selectionRect: bounds.inBoundsRect
  }
}

export function flipBlockHorizontal(width, height, pixels) {
  const out = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const src = (y * width + x) * 4
      const dst = (y * width + (width - 1 - x)) * 4
      out[dst] = pixels[src]
      out[dst + 1] = pixels[src + 1]
      out[dst + 2] = pixels[src + 2]
      out[dst + 3] = pixels[src + 3]
    }
  }
  return { width, height, pixels: out }
}

export function flipBlockVertical(width, height, pixels) {
  const out = new Uint8Array(width * height * 4)
  const stride = width * 4
  for (let y = 0; y < height; y++) {
    const srcOff = y * stride
    const dstOff = (height - 1 - y) * stride
    out.set(pixels.subarray(srcOff, srcOff + stride), dstOff)
  }
  return { width, height, pixels: out }
}

/**
 * Exact 90-degree clockwise rotation: (x, y) -> (height - 1 - y, x), output size (height × width).
 * Matches F3 asym_3x2.png -> 2×3 expected.json exactly; 4 rotations restore original byte-for-byte.
 */
export function rotateBlockCw90(width, height, pixels) {
  const newW = height
  const newH = width
  const out = new Uint8Array(newW * newH * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const nx = height - 1 - y
      const ny = x
      const src = (y * width + x) * 4
      const dst = (ny * newW + nx) * 4
      out[dst] = pixels[src]
      out[dst + 1] = pixels[src + 1]
      out[dst + 2] = pixels[src + 2]
      out[dst + 3] = pixels[src + 3]
    }
  }
  return { width: newW, height: newH, pixels: out }
}

/**
 * Exact 90-degree counter-clockwise rotation: (x, y) -> (y, width - 1 - x), output size (height × width).
 */
export function rotateBlockCcw90(width, height, pixels) {
  const newW = height
  const newH = width
  const out = new Uint8Array(newW * newH * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const nx = y
      const ny = width - 1 - x
      const src = (y * width + x) * 4
      const dst = (ny * newW + nx) * 4
      out[dst] = pixels[src]
      out[dst + 1] = pixels[src + 1]
      out[dst + 2] = pixels[src + 2]
      out[dst + 3] = pixels[src + 3]
    }
  }
  return { width: newW, height: newH, pixels: out }
}

/**
 * Applies flip/rotate transform to either the active selection or the entire canvas.
 * - Whole-canvas transforms commit as one single undoable transaction (90° rotation swaps width & height).
 * - Selection flip H/V commits in-place as one single undoable transaction.
 * - Selection 90° rotation checks target bounds at (sel.x, sel.y) with size (sel.h × sel.w); if it overflows
 *   the canvas, requires explicit overflowMode ('expand' | 'clip') and NEVER silently truncates.
 */
export function transformPixelDoc(pixelDoc, kind, selectionRect = null, options = {}) {
  const validKinds = ['flipH', 'flipV', 'rotateCw90', 'rotateCcw90']
  if (!validKinds.includes(kind)) {
    return { ok: false, code: 'INVALID_TRANSFORM', reason: `不支持的变换类型：${kind}` }
  }

  const transformFn = {
    flipH: flipBlockHorizontal,
    flipV: flipBlockVertical,
    rotateCw90: rotateBlockCw90,
    rotateCcw90: rotateBlockCcw90
  }[kind]

  if (!selectionRect) {
    const transformed = transformFn(pixelDoc.width, pixelDoc.height, pixelDoc.pixels)
    const snapRes = pixelDoc.applyCanvasSnapshot(transformed.width, transformed.height, transformed.pixels, kind)
    return {
      ok: true,
      scope: 'canvas',
      width: transformed.width,
      height: transformed.height,
      committed: snapRes.committed,
      selectionRect: null
    }
  }

  const sel = clampSelectionToDoc(selectionRect, pixelDoc.width, pixelDoc.height)
  if (!sel) return { ok: false, code: 'INVALID_SELECTION', reason: '选区无效' }
  const block = extractPixelBlock(pixelDoc, sel)
  const transformed = transformFn(block.width, block.height, block.pixels)

  // Check if transformed selection overflows canvas
  const bounds = inspectPasteBounds(pixelDoc.width, pixelDoc.height, sel.x, sel.y, transformed.width, transformed.height)
  if (bounds.hasOverflow && options.overflowMode !== 'expand' && options.overflowMode !== 'clip') {
    return {
      ok: false,
      code: 'TRANSFORM_OVERFLOW_CONFIRMATION_REQUIRED',
      reason: `选区旋转后超出画布 ${bounds.overflowPixels} 像素，请明确选择「扩画布」或「裁剪超出部分」`,
      bounds,
      transformedBlock: transformed,
      targetX: sel.x,
      targetY: sel.y
    }
  }

  if (bounds.hasOverflow && options.overflowMode === 'expand') {
    const newW = bounds.expandedWidth
    const newH = bounds.expandedHeight
    if (newW > MAX_ASSET_DIM || newH > MAX_ASSET_DIM || newW * newH > MAX_IMAGE_PIXELS) {
      return { ok: false, code: 'EXPAND_LIMIT_EXCEEDED', reason: `扩展后的画布尺寸（${newW}×${newH}）超出上限` }
    }
    const nextPixels = new Uint8Array(newW * newH * 4)
    for (let row = 0; row < pixelDoc.height; row++) {
      const srcOff = row * pixelDoc.width * 4
      const dstOff = ((row + bounds.shiftY) * newW + bounds.shiftX) * 4
      nextPixels.set(pixelDoc.pixels.subarray(srcOff, srcOff + pixelDoc.width * 4), dstOff)
    }
    // Clear old selection area first
    for (let dy = 0; dy < sel.h; dy++) {
      for (let dx = 0; dx < sel.w; dx++) {
        const o = ((sel.y + bounds.shiftY + dy) * newW + (sel.x + bounds.shiftX + dx)) * 4
        nextPixels[o] = 0; nextPixels[o + 1] = 0; nextPixels[o + 2] = 0; nextPixels[o + 3] = 0
      }
    }
    // Write transformed block
    const dstX = sel.x + bounds.shiftX
    const dstY = sel.y + bounds.shiftY
    for (let row = 0; row < transformed.height; row++) {
      for (let col = 0; col < transformed.width; col++) {
        const sOff = (row * transformed.width + col) * 4
        const dOff = ((dstY + row) * newW + (dstX + col)) * 4
        nextPixels[dOff] = transformed.pixels[sOff]
        nextPixels[dOff + 1] = transformed.pixels[sOff + 1]
        nextPixels[dOff + 2] = transformed.pixels[sOff + 2]
        nextPixels[dOff + 3] = transformed.pixels[sOff + 3]
      }
    }
    const snapRes = pixelDoc.applyCanvasSnapshot(newW, newH, nextPixels, `selection_${kind}`)
    return {
      ok: true,
      scope: 'selection',
      mode: 'expand',
      width: newW,
      height: newH,
      committed: snapRes.committed,
      selectionRect: { x: dstX, y: dstY, w: transformed.width, h: transformed.height }
    }
  }

  // Fits cleanly or explicit 'clip': clear old selection rect & write transformed pixels in ONE stroke
  pixelDoc.beginStroke(`selection_${kind}`)
  for (let dy = 0; dy < sel.h; dy++) {
    for (let dx = 0; dx < sel.w; dx++) {
      pixelDoc.setStrokePixel(sel.x + dx, sel.y + dy, [0, 0, 0, 0])
    }
  }
  for (let row = 0; row < transformed.height; row++) {
    const dy = sel.y + row
    if (dy < 0 || dy >= pixelDoc.height) continue
    for (let col = 0; col < transformed.width; col++) {
      const dx = sel.x + col
      if (dx < 0 || dx >= pixelDoc.width) continue
      const sOff = (row * transformed.width + col) * 4
      pixelDoc.setStrokePixel(dx, dy, [
        transformed.pixels[sOff],
        transformed.pixels[sOff + 1],
        transformed.pixels[sOff + 2],
        transformed.pixels[sOff + 3]
      ])
    }
  }
  const commitRes = pixelDoc.commitStroke()
  return {
    ok: true,
    scope: 'selection',
    mode: bounds.hasOverflow ? 'clip' : 'in_bounds',
    width: pixelDoc.width,
    height: pixelDoc.height,
    committed: commitRes.committed,
    changedCount: commitRes.changedCount,
    selectionRect: bounds.inBoundsRect
  }
}
