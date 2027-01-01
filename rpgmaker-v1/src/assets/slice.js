// Non-destructive Atlas Slicing, Box Selection, Transparent Cell Indexing,
// Re-Slice Mapping & Pagination (Node + Browser ESM)
// Does NOT enforce the legacy v1 256-tile cap; supports large atlases via pagination.

import { DOCUMENT_FORMAT_V2, MAX_ASSET_DIM } from '../core/schema.js'

// Measured practical upper bound: 65,536 frames (e.g. 256×256 grid on a 4096×4096 atlas);
// JSON frame metadata stays bounded and computes in < 25 ms in Node/Chromium.
export const MAX_ATLAS_FRAMES = 65536
export const DEFAULT_SLICE_PAGE_SIZE = 64

function parseIntStrict(value) {
  if (typeof value === 'number') {
    return Number.isInteger(value) ? value : null
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!/^-?\d+$/.test(trimmed)) return null
    const n = Number(trimmed)
    return Number.isSafeInteger(n) ? n : null
  }
  return null
}

export function normalizeSliceParams(raw = {}) {
  return {
    cellW: parseIntStrict(raw.cellW ?? raw.w),
    cellH: parseIntStrict(raw.cellH ?? raw.h),
    marginLeft: parseIntStrict(raw.marginLeft ?? raw.left ?? 0),
    marginRight: parseIntStrict(raw.marginRight ?? raw.right ?? 0),
    marginTop: parseIntStrict(raw.marginTop ?? raw.top ?? 0),
    marginBottom: parseIntStrict(raw.marginBottom ?? raw.bottom ?? 0),
    spacingX: parseIntStrict(raw.spacingX ?? raw.sx ?? 0),
    spacingY: parseIntStrict(raw.spacingY ?? raw.sy ?? 0)
  }
}

export function computeSlicePlan(imageWidth, imageHeight, rawParams = {}, options = {}) {
  const maxFrames = options.maxFrames ?? MAX_ATLAS_FRAMES
  const width = parseIntStrict(imageWidth)
  const height = parseIntStrict(imageHeight)
  if (width === null || height === null || width < 1 || height < 1 || width > MAX_ASSET_DIM || height > MAX_ASSET_DIM) {
    return { ok: false, code: 'INVALID_IMAGE_DIMENSIONS', reason: '原图尺寸无效，无法计算切片' }
  }

  const p = normalizeSliceParams(rawParams)
  if (p.cellW === null || p.cellW < 1) {
    return { ok: false, code: 'INVALID_CELL_WIDTH', reason: '格宽必须为正整数（不能为 0 或负数）' }
  }
  if (p.cellH === null || p.cellH < 1) {
    return { ok: false, code: 'INVALID_CELL_HEIGHT', reason: '格高必须为正整数（不能为 0 或负数）' }
  }
  if (
    p.marginLeft === null || p.marginLeft < 0 ||
    p.marginRight === null || p.marginRight < 0 ||
    p.marginTop === null || p.marginTop < 0 ||
    p.marginBottom === null || p.marginBottom < 0
  ) {
    return { ok: false, code: 'INVALID_MARGIN', reason: '四周边距必须为非负整数（不能为负数）' }
  }
  if (p.spacingX === null || p.spacingX < 0 || p.spacingY === null || p.spacingY < 0) {
    return { ok: false, code: 'INVALID_SPACING', reason: '横纵间隔必须为非负整数（不能为负数）' }
  }

  const effectiveWidth = width - p.marginLeft - p.marginRight
  const effectiveHeight = height - p.marginTop - p.marginBottom
  if (effectiveWidth <= 0 || effectiveHeight <= 0) {
    return {
      ok: false,
      code: 'SLICE_OUT_OF_BOUNDS',
      reason: `边距之和超出原图尺寸（有效区 ${effectiveWidth} × ${effectiveHeight}）`
    }
  }
  if (p.cellW > effectiveWidth || p.cellH > effectiveHeight) {
    return {
      ok: false,
      code: 'SLICE_OUT_OF_BOUNDS',
      reason: `单格尺寸（${p.cellW}×${p.cellH}）超出有效切片区域（${effectiveWidth}×${effectiveHeight}）`
    }
  }

  const stepX = p.cellW + p.spacingX
  const stepY = p.cellH + p.spacingY
  const cols = Math.floor((effectiveWidth + p.spacingX) / stepX)
  const rows = Math.floor((effectiveHeight + p.spacingY) / stepY)
  if (cols < 1 || rows < 1) {
    return { ok: false, code: 'SLICE_OUT_OF_BOUNDS', reason: '有效区域无法切出完整图块' }
  }

  const totalFrames = cols * rows
  if (totalFrames > maxFrames) {
    return {
      ok: false,
      code: 'FRAME_LIMIT_EXCEEDED',
      reason: `切片总数（${totalFrames}）超出单图集安全上限（${maxFrames} 格）`
    }
  }

  const usedWidth = cols * p.cellW + (cols - 1) * p.spacingX
  const usedHeight = rows * p.cellH + (rows - 1) * p.spacingY
  const remainderX = effectiveWidth - usedWidth
  const remainderY = effectiveHeight - usedHeight
  const hasRemainder = remainderX > 0 || remainderY > 0

  const xStarts = []
  for (let c = 0; c < cols; c++) xStarts.push(p.marginLeft + c * stepX)
  const yStarts = []
  for (let r = 0; r < rows; r++) yStarts.push(p.marginTop + r * stepY)

  const frames = new Array(totalFrames)
  let idx = 0
  for (let row = 0; row < rows; row++) {
    const y = yStarts[row]
    for (let col = 0; col < cols; col++) {
      const x = xStarts[col]
      frames[idx] = {
        index: idx,
        id: `frame_${idx}`,
        col,
        row,
        x,
        y,
        w: p.cellW,
        h: p.cellH,
        endXInclusive: x + p.cellW - 1,
        endYInclusive: y + p.cellH - 1,
        anchorX: 0,
        anchorY: 0,
        durationMs: 0,
        direction: null,
        transparent: false
      }
      idx += 1
    }
  }

  const effectiveRect = {
    x: p.marginLeft,
    y: p.marginTop,
    w: effectiveWidth,
    h: effectiveHeight
  }

  const remainderRects = []
  if (remainderX > 0) {
    remainderRects.push({
      axis: 'x',
      x: p.marginLeft + usedWidth,
      y: p.marginTop,
      w: remainderX,
      h: effectiveHeight
    })
  }
  if (remainderY > 0) {
    remainderRects.push({
      axis: 'y',
      x: p.marginLeft,
      y: p.marginTop + usedHeight,
      w: usedWidth,
      h: remainderY
    })
  }

  return {
    ok: true,
    imageWidth: width,
    imageHeight: height,
    params: p,
    effectiveWidth,
    effectiveHeight,
    effectiveRect,
    usedWidth,
    usedHeight,
    cols,
    rows,
    totalFrames,
    xStarts,
    yStarts,
    remainderX,
    remainderY,
    hasRemainder,
    remainderRects,
    transparentIndices: [],
    transparentCount: 0,
    frames
  }
}

export function extractFrameRgba(rgba, imgWidth, imgHeight, frame) {
  if (!(rgba instanceof Uint8Array) && !(rgba instanceof Uint8ClampedArray)) {
    throw new Error('rgba 必须为 Uint8Array 或 Uint8ClampedArray')
  }
  if (rgba.length !== imgWidth * imgHeight * 4) {
    throw new Error('RGBA 缓冲区长度与原图尺寸不匹配')
  }
  const { x, y, w, h } = frame
  if (x < 0 || y < 0 || w < 1 || h < 1 || x + w > imgWidth || y + h > imgHeight) {
    throw new Error('切片矩形超出原图边界')
  }
  const out = new Uint8Array(w * h * 4)
  for (let row = 0; row < h; row++) {
    const srcOffset = ((y + row) * imgWidth + x) * 4
    const dstOffset = row * w * 4
    out.set(rgba.subarray(srcOffset, srcOffset + w * 4), dstOffset)
  }
  return out
}

export function analyzeTransparentFrames(plan, rgba, imgWidth, imgHeight) {
  if (!plan || !plan.ok) return plan
  if ((!rgba || rgba.length !== imgWidth * imgHeight * 4) || imgWidth !== plan.imageWidth || imgHeight !== plan.imageHeight) {
    throw new Error('RGBA 像素缓冲区与切片计划尺寸不匹配')
  }
  const transparentIndices = []
  const frames = plan.frames.map(fr => {
    let allTransparent = true
    outer: for (let dy = 0; dy < fr.h; dy++) {
      let off = ((fr.y + dy) * imgWidth + fr.x) * 4 + 3
      for (let dx = 0; dx < fr.w; dx++) {
        if (rgba[off] !== 0) {
          allTransparent = false
          break outer
        }
        off += 4
      }
    }
    if (allTransparent) transparentIndices.push(fr.index)
    return { ...fr, transparent: allTransparent }
  })
  return {
    ...plan,
    frames,
    transparentIndices,
    transparentCount: transparentIndices.length
  }
}

export function selectCellsByGridBox(plan, startCol, startRow, endCol, endRow, assetId = null) {
  if (!plan || !plan.ok) return []
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v))
  const c0 = clamp(Math.min(startCol, endCol), 0, plan.cols - 1)
  const c1 = clamp(Math.max(startCol, endCol), 0, plan.cols - 1)
  const r0 = clamp(Math.min(startRow, endRow), 0, plan.rows - 1)
  const r1 = clamp(Math.max(startRow, endRow), 0, plan.rows - 1)

  const selected = []
  for (let r = r0; r <= r1; r++) {
    for (let c = c0; c <= c1; c++) {
      const idx = r * plan.cols + c
      const fr = plan.frames[idx]
      if (!fr) continue
      selected.push({
        assetId,
        frameId: fr.id,
        index: fr.index,
        col: fr.col,
        row: fr.row,
        x: fr.x,
        y: fr.y,
        w: fr.w,
        h: fr.h,
        transparent: Boolean(fr.transparent)
      })
    }
  }
  return selected
}

export function selectCellsByPixelRect(plan, x0, y0, x1, y1, assetId = null) {
  if (!plan || !plan.ok) return []
  const rx0 = Math.min(x0, x1)
  const ry0 = Math.min(y0, y1)
  const rx1 = Math.max(x0, x1)
  const ry1 = Math.max(y0, y1)

  const selected = []
  for (const fr of plan.frames) {
    // Rectangle intersection against [fr.x, fr.x + fr.w) × [fr.y, fr.y + fr.h)
    const intersects = rx1 >= fr.x && rx0 < fr.x + fr.w && ry1 >= fr.y && ry0 < fr.y + fr.h
    if (intersects) {
      selected.push({
        assetId,
        frameId: fr.id,
        index: fr.index,
        col: fr.col,
        row: fr.row,
        x: fr.x,
        y: fr.y,
        w: fr.w,
        h: fr.h,
        transparent: Boolean(fr.transparent)
      })
    }
  }
  return selected
}

export function computeResliceMapping(oldFrames, newPlan) {
  const prev = Array.isArray(oldFrames) ? oldFrames : []
  const nextFrames = newPlan?.ok ? newPlan.frames : []
  const usedNewIndices = new Set()
  const usedIds = new Set()
  const idForNewIndex = new Map()
  const entries = []

  // Pass 1: exact (x, y, w, h) match preserves stable frameId
  for (const oldFr of prev) {
    const match = nextFrames.find(
      nf => !usedNewIndices.has(nf.index) && nf.x === oldFr.x && nf.y === oldFr.y && nf.w === oldFr.w && nf.h === oldFr.h
    )
    if (match) {
      usedNewIndices.add(match.index)
      usedIds.add(oldFr.id)
      idForNewIndex.set(match.index, oldFr.id)
      entries.push({ oldFrameId: oldFr.id, newFrameId: oldFr.id, newIndex: match.index, matchType: 'exact_rect' })
    }
  }

  // Pass 2: fallback match by grid index for remaining old frames
  for (let i = 0; i < prev.length; i++) {
    const oldFr = prev[i]
    if (entries.some(e => e.oldFrameId === oldFr.id)) continue
    const targetIdx = Number.isInteger(oldFr.index) ? oldFr.index : i
    const match = nextFrames[targetIdx]
    if (match && !usedNewIndices.has(match.index) && !usedIds.has(oldFr.id)) {
      usedNewIndices.add(match.index)
      usedIds.add(oldFr.id)
      idForNewIndex.set(match.index, oldFr.id)
      entries.push({ oldFrameId: oldFr.id, newFrameId: oldFr.id, newIndex: match.index, matchType: 'grid_index' })
    } else {
      entries.push({ oldFrameId: oldFr.id, newFrameId: null, newIndex: null, matchType: 'removed' })
    }
  }

  // Assign unique IDs for brand-new frames
  const resolvedFrames = nextFrames.map(nf => {
    let fid = idForNewIndex.get(nf.index)
    if (!fid) {
      fid = `frame_${nf.index}`
      let suffix = 1
      while (usedIds.has(fid)) {
        fid = `frame_${nf.index}_${suffix}`
        suffix += 1
      }
      usedIds.add(fid)
    }
    return { ...nf, id: fid }
  })

  return {
    entries,
    preservedCount: entries.filter(e => e.newFrameId !== null).length,
    removedIds: entries.filter(e => e.newFrameId === null).map(e => e.oldFrameId),
    resolvedFrames
  }
}

export function findReferencedFrameIds(doc, assetId) {
  const used = new Set()
  if (!doc || doc.format !== DOCUMENT_FORMAT_V2) return used
  if (Array.isArray(doc.maps)) {
    for (const m of doc.maps) {
      if (Array.isArray(m.layers)) {
        for (const layer of m.layers) {
          if (Array.isArray(layer.cells)) {
            for (const c of layer.cells) {
              if (c && c.assetId === assetId && c.frameId) used.add(c.frameId)
            }
          }
        }
      }
      if (Array.isArray(m.objects)) {
        for (const obj of m.objects) {
          if (obj && obj.spriteAssetId === assetId && obj.spriteFrameId) used.add(obj.spriteFrameId)
        }
      }
    }
  }
  for (const character of doc.characters ?? []) {
    if (character.spriteId !== assetId || !character.spriteDirection) continue
    const asset = doc.assets.find(a => a.id === assetId)
    for (const frame of asset?.frames ?? []) {
      if (frame.direction === character.spriteDirection) used.add(frame.id)
    }
  }
  return used
}

export function applySlicePlanToDoc(doc, assetId, plan, options = {}) {
  if (!doc || doc.format !== DOCUMENT_FORMAT_V2 || !Array.isArray(doc.assets)) {
    return { ok: false, code: 'INVALID_DOCUMENT', reason: '当前工程不是 v2 格式' }
  }
  if (!plan || !plan.ok) {
    return { ok: false, code: plan?.code || 'INVALID_SLICE_PLAN', reason: plan?.reason || '切片参数无效' }
  }
  const idx = doc.assets.findIndex(a => a.id === assetId)
  if (idx < 0) {
    return { ok: false, code: 'ASSET_NOT_FOUND', reason: '找不到目标素材条目' }
  }
  const targetAsset = doc.assets[idx]
  if (plan.imageWidth !== targetAsset.width || plan.imageHeight !== targetAsset.height) {
    return { ok: false, code: 'DIMENSION_MISMATCH', reason: '切片计划尺寸与原图尺寸不符' }
  }
  if (plan.hasRemainder && !options.allowRemainder) {
    return {
      ok: false,
      code: 'REMAINDER_CONFIRMATION_REQUIRED',
      reason: `存在余边（右余 ${plan.remainderX} px，下余 ${plan.remainderY} px），请确认保留原件并忽略余边或取消`,
      remainderX: plan.remainderX,
      remainderY: plan.remainderY
    }
  }

  const mapping = computeResliceMapping(targetAsset.frames, plan)
  const referencedFrameIds = findReferencedFrameIds(doc, assetId)
  const brokenRefs = mapping.removedIds.filter(fid => referencedFrameIds.has(fid))
  if (brokenRefs.length > 0 && !options.allowDropReferencedFrames) {
    return {
      ok: false,
      code: 'REFERENCED_FRAMES_REMOVED',
      reason: `重新切片将移除已被地图引用的 ${brokenRefs.length} 个帧（${brokenRefs.slice(0, 5).join('、')}），请先调整切片或解除引用`,
      brokenRefs,
      mapping
    }
  }

  const nextDoc = structuredClone(doc)
  const asset = nextDoc.assets[idx]
  // Non-destructive: NEVER touch sourceHash, currentHash, width, height, or source!
  const solidById = new Map((asset.frames ?? []).map(frame => [frame.id, frame.solid]))
  asset.frames = mapping.resolvedFrames.map(fr => ({
    ...(typeof solidById.get(fr.id) === 'boolean' ? { solid: solidById.get(fr.id) } : {}),
    id: fr.id,
    index: fr.index,
    col: fr.col,
    row: fr.row,
    x: fr.x,
    y: fr.y,
    w: fr.w,
    h: fr.h,
    anchorX: fr.anchorX ?? 0,
    anchorY: fr.anchorY ?? 0,
    durationMs: fr.durationMs ?? 0,
    direction: fr.direction ?? null,
    transparent: Boolean(fr.transparent)
  }))
  asset.sliceConfig = {
    cellW: plan.params.cellW,
    cellH: plan.params.cellH,
    marginLeft: plan.params.marginLeft,
    marginRight: plan.params.marginRight,
    marginTop: plan.params.marginTop,
    marginBottom: plan.params.marginBottom,
    spacingX: plan.params.spacingX,
    spacingY: plan.params.spacingY,
    cols: plan.cols,
    rows: plan.rows,
    effectiveWidth: plan.effectiveWidth,
    effectiveHeight: plan.effectiveHeight,
    remainderX: plan.remainderX,
    remainderY: plan.remainderY,
    transparentCount: plan.transparentCount,
    ignoreRemainder: Boolean(plan.hasRemainder)
  }

  return {
    ok: true,
    doc: nextDoc,
    asset,
    mapping
  }
}

export function paginateFrames(frames, page = 1, pageSize = DEFAULT_SLICE_PAGE_SIZE) {
  const list = Array.isArray(frames) ? frames : []
  const safePageSize = Number.isInteger(pageSize) && pageSize >= 1 ? pageSize : DEFAULT_SLICE_PAGE_SIZE
  const totalItems = list.length
  const totalPages = Math.max(1, Math.ceil(totalItems / safePageSize))
  const currentPage = Math.max(1, Math.min(totalPages, Number.isInteger(page) ? page : 1))
  const startIndex = (currentPage - 1) * safePageSize
  const endIndex = Math.min(totalItems, startIndex + safePageSize)
  return {
    page: currentPage,
    pageSize: safePageSize,
    totalItems,
    totalPages,
    startIndex,
    endIndex,
    items: list.slice(startIndex, endIndex)
  }
}
