// Multi-Frame Walk-Cycle Sprite Management, Animation Timing & Clean Lossless Export
// Pure ESM (Node + Browser, zero Node-only imports).
// Hard constraints:
// 1. Onion-skin reference overlays are strictly display-only and NEVER baked into exported PNGs.
// 2. Missing directions are explicitly reported and NEVER filled with fabricated frames.
// 3. Reordering preserves every frame's immutable ID and metadata.

import { sha256Hex } from '../core/hash.js'
import { DOCUMENT_FORMAT_V2, validateDocument } from '../core/schema.js'
import {
  computeSlicePlan,
  analyzeTransparentFrames,
  extractFrameRgba,
  findReferencedFrameIds
} from '../assets/slice.js'
import { encodeRgbaToPng } from './document.js'

export const WALK_DIRECTIONS = ['down', 'left', 'right', 'up']

export const DIRECTION_LABELS = {
  down: '向下 (down)',
  left: '向左 (left)',
  right: '向右 (right)',
  up: '向上 (up)',
  unassigned: '未分配方向'
}

export const DEFAULT_WALK_DURATIONS_MS = [80, 120, 200]
export const MAX_FRAME_DURATION_MS = 600000

function isValidDirection(dir) {
  return dir === null || dir === undefined || dir === '' || WALK_DIRECTIONS.includes(dir)
}

function normalizeDirection(dir) {
  if (dir === null || dir === undefined || dir === '') return null
  const s = String(dir).trim().toLowerCase()
  return WALK_DIRECTIONS.includes(s) ? s : null
}

function parseNonNegInt(value) {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 0 ? value : null
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!/^\d+$/.test(trimmed)) return null
    const n = Number(trimmed)
    return Number.isSafeInteger(n) ? n : null
  }
  return null
}

function parseFiniteNum(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value.trim())
    return Number.isFinite(n) ? n : null
  }
  return null
}

function isRectAllTransparent(rgba, imgWidth, imgHeight, rect) {
  if (!rgba || rgba.length !== imgWidth * imgHeight * 4) return false
  for (let dy = 0; dy < rect.h; dy++) {
    let off = ((rect.y + dy) * imgWidth + rect.x) * 4 + 3
    for (let dx = 0; dx < rect.w; dx++) {
      if (rgba[off] !== 0) return false
      off += 4
    }
  }
  return true
}

function isPixelBufferAllTransparent(pixels) {
  if (!pixels || pixels.length < 4) return true
  for (let i = 3; i < pixels.length; i += 4) {
    if (pixels[i] !== 0) return false
  }
  return true
}

/**
 * Creates walk-cycle frame metadata from an existing slice plan or asset frames.
 * Only creates frames for rows/cells that actually exist; NEVER fabricates frames for missing directions.
 */
export function createWalkFramesFromSlices(input, options = {}) {
  const rowDirections = Array.isArray(options.rowDirections)
    ? options.rowDirections
    : WALK_DIRECTIONS
  const colDurationsMs = Array.isArray(options.colDurationsMs) && options.colDurationsMs.length > 0
    ? options.colDurationsMs
    : DEFAULT_WALK_DURATIONS_MS
  const renameByDirection = Boolean(options.renameByDirection)
  const idPrefix = typeof options.idPrefix === 'string' && options.idPrefix.trim()
    ? options.idPrefix.trim()
    : 'walk'

  let sourceFrames = []
  let imgWidth = input?.imageWidth ?? input?.width ?? 0
  let imgHeight = input?.imageHeight ?? input?.height ?? 0
  const rgba = options.rgba ?? null

  if (Array.isArray(input)) {
    sourceFrames = input
  } else if (input && Array.isArray(input.frames) && input.frames.length > 0) {
    sourceFrames = input.frames
  } else if (imgWidth > 0 && imgHeight > 0 && options.cellW && options.cellH) {
    const plan = computeSlicePlan(imgWidth, imgHeight, {
      cellW: options.cellW,
      cellH: options.cellH,
      marginLeft: options.marginLeft ?? 0,
      marginRight: options.marginRight ?? 0,
      marginTop: options.marginTop ?? 0,
      marginBottom: options.marginBottom ?? 0,
      spacingX: options.spacingX ?? 0,
      spacingY: options.spacingY ?? 0
    })
    if (!plan.ok) {
      return { ok: false, code: plan.code, reason: plan.reason }
    }
    const analyzed = rgba ? analyzeTransparentFrames(plan, rgba, imgWidth, imgHeight) : plan
    sourceFrames = analyzed.frames
  }

  if (sourceFrames.length === 0) {
    return {
      ok: false,
      code: 'NO_SOURCE_SLICES',
      reason: '当前素材尚无切片帧，请先设置格宽高或完成图集切片'
    }
  }

  const usedIds = new Set()
  const perDirCount = new Map()
  const frames = sourceFrames.map((fr, idx) => {
    const row = Number.isInteger(fr.row) ? fr.row : 0
    const col = Number.isInteger(fr.col) ? fr.col : idx

    const explicitDir = options.overwriteDirection
      ? normalizeDirection(rowDirections[row] ?? null)
      : (normalizeDirection(fr.direction) ?? normalizeDirection(rowDirections[row] ?? null))

    const dirSeqIdx = explicitDir ? (perDirCount.get(explicitDir) ?? 0) : idx
    if (explicitDir) perDirCount.set(explicitDir, dirSeqIdx + 1)

    let id = null
    if (!renameByDirection && typeof fr.id === 'string' && fr.id.trim() && !usedIds.has(fr.id.trim())) {
      id = fr.id.trim()
    } else {
      const base = explicitDir ? `${idPrefix}_${explicitDir}_${dirSeqIdx}` : `${idPrefix}_frame_${idx}`
      id = base
      let suffix = 1
      while (usedIds.has(id)) {
        id = `${base}_${suffix}`
        suffix += 1
      }
    }
    usedIds.add(id)

    const fallbackDuration = colDurationsMs[dirSeqIdx] ?? colDurationsMs[col] ?? colDurationsMs[colDurationsMs.length - 1] ?? 120
    const durationMs = options.overwriteDuration
      ? fallbackDuration
      : (Number.isInteger(fr.durationMs) && fr.durationMs > 0 ? fr.durationMs : fallbackDuration)

    const defaultAnchorX = options.anchorX !== undefined
      ? options.anchorX
      : (typeof fr.anchorX === 'number' && Number.isFinite(fr.anchorX) ? fr.anchorX : Math.floor(fr.w / 2))
    const defaultAnchorY = options.anchorY !== undefined
      ? options.anchorY
      : (typeof fr.anchorY === 'number' && Number.isFinite(fr.anchorY) ? fr.anchorY : fr.h)

    const transparent = rgba && imgWidth > 0 && imgHeight > 0
      ? isRectAllTransparent(rgba, imgWidth, imgHeight, fr)
      : Boolean(fr.transparent)

    return {
      id,
      index: idx,
      col,
      row,
      x: fr.x,
      y: fr.y,
      w: fr.w,
      h: fr.h,
      anchorX: defaultAnchorX,
      anchorY: defaultAnchorY,
      durationMs,
      direction: explicitDir,
      transparent
    }
  })

  const analysis = analyzeWalkDirections(frames)
  return {
    ok: true,
    frames,
    analysis,
    animation: {
      loop: options.loop !== undefined ? Boolean(options.loop) : true,
      directions: buildDirectionIdMap(frames),
      missingDirections: analysis.missingDirections
    }
  }
}

export function buildDirectionIdMap(frames) {
  const map = {}
  for (const dir of WALK_DIRECTIONS) {
    const ids = (Array.isArray(frames) ? frames : [])
      .filter(f => f && f.direction === dir)
      .map(f => f.id)
    if (ids.length > 0) {
      map[dir] = ids
    }
  }
  return map
}

/**
 * Inspects explicit direction metadata on frames.
 * Strictly reports missing directions and NEVER synthesizes or fabricates frames.
 */
export function analyzeWalkDirections(frames, requiredDirections = WALK_DIRECTIONS) {
  const list = Array.isArray(frames) ? frames : []
  const byDirection = {}
  for (const dir of requiredDirections) {
    byDirection[dir] = []
  }
  const unassigned = []
  const transparentFrameIds = []

  for (const fr of list) {
    if (!fr) continue
    if (fr.transparent) transparentFrameIds.push(fr.id)
    const dir = normalizeDirection(fr.direction)
    if (dir && Object.hasOwn(byDirection, dir)) {
      byDirection[dir].push(fr)
    } else {
      unassigned.push(fr)
    }
  }

  const presentDirections = requiredDirections.filter(dir => byDirection[dir].length > 0)
  const missingDirections = requiredDirections.filter(dir => byDirection[dir].length === 0)
  const warnings = missingDirections.length > 0
    ? [`缺少方向：${missingDirections.join('、')}（仅报告，不会生成虚假帧）`]
    : []

  return {
    totalFrames: list.length,
    byDirection,
    unassigned,
    presentDirections,
    missingDirections,
    transparentFrameIds,
    warnings
  }
}

/**
 * Updates metadata on a single frame strictly identified by its immutable ID.
 */
export function updateFrameMeta(frames, frameId, patch = {}) {
  const list = Array.isArray(frames) ? frames : []
  const idx = list.findIndex(f => f.id === frameId)
  if (idx < 0) {
    return { ok: false, code: 'FRAME_NOT_FOUND', reason: `找不到帧 ${frameId}` }
  }

  const cur = list[idx]
  const next = { ...cur }

  if (Object.hasOwn(patch, 'direction')) {
    if (!isValidDirection(patch.direction)) {
      return { ok: false, code: 'INVALID_DIRECTION', reason: `无效方向：${patch.direction}` }
    }
    next.direction = normalizeDirection(patch.direction)
  }

  if (Object.hasOwn(patch, 'durationMs')) {
    const d = parseNonNegInt(patch.durationMs)
    if (d === null || d > MAX_FRAME_DURATION_MS) {
      return {
        ok: false,
        code: 'INVALID_DURATION',
        reason: `持续毫秒必须为 0 到 ${MAX_FRAME_DURATION_MS} 之间的整数`
      }
    }
    next.durationMs = d
  }

  if (Object.hasOwn(patch, 'anchorX')) {
    const ax = parseFiniteNum(patch.anchorX)
    if (ax === null) {
      return { ok: false, code: 'INVALID_ANCHOR', reason: '锚点 X 必须为有限数字' }
    }
    next.anchorX = ax
  }

  if (Object.hasOwn(patch, 'anchorY')) {
    const ay = parseFiniteNum(patch.anchorY)
    if (ay === null) {
      return { ok: false, code: 'INVALID_ANCHOR', reason: '锚点 Y 必须为有限数字' }
    }
    next.anchorY = ay
  }

  if (Object.hasOwn(patch, 'transparent')) {
    next.transparent = Boolean(patch.transparent)
  }

  const updated = list.map((f, i) => (i === idx ? next : { ...f }))
  return { ok: true, frames: updated, frame: next }
}

/**
 * Reorders frames by moving sourceFrameId before or after targetFrameId.
 * Preserves every frame's ID, rect, anchor, durationMs, direction, and transparent flag.
 */
export function reorderFrameById(frames, sourceFrameId, targetFrameId, position = 'before') {
  const list = Array.isArray(frames) ? frames.map(f => ({ ...f })) : []
  if (sourceFrameId === targetFrameId) {
    return { ok: true, frames: reindexFrames(list), moved: false }
  }
  const srcIdx = list.findIndex(f => f.id === sourceFrameId)
  const dstIdx = list.findIndex(f => f.id === targetFrameId)
  if (srcIdx < 0 || dstIdx < 0) {
    return { ok: false, code: 'FRAME_NOT_FOUND', reason: '拖动排序的源帧或目标帧不存在' }
  }

  const [movedFrame] = list.splice(srcIdx, 1)
  const newTargetIdx = list.findIndex(f => f.id === targetFrameId)
  const insertAt = position === 'after' ? newTargetIdx + 1 : newTargetIdx
  list.splice(insertAt, 0, movedFrame)

  return {
    ok: true,
    frames: reindexFrames(list),
    moved: true,
    movedFrameId: movedFrame.id
  }
}

/**
 * Moves a frame up (-1) or down (+1) within its direction group (or globally if directionFilter === 'all').
 */
export function moveFrameRelative(frames, frameId, delta, directionFilter = 'all') {
  const list = Array.isArray(frames) ? frames : []
  const filtered = directionFilter === 'all'
    ? list
    : list.filter(f => (directionFilter === 'unassigned' ? !f.direction : f.direction === directionFilter))
  const pos = filtered.findIndex(f => f.id === frameId)
  if (pos < 0) return { ok: false, code: 'FRAME_NOT_FOUND', reason: '找不到目标帧' }
  const targetPos = pos + (delta < 0 ? -1 : 1)
  if (targetPos < 0 || targetPos >= filtered.length) {
    return { ok: true, frames: list.map(f => ({ ...f })), moved: false }
  }
  const targetId = filtered[targetPos].id
  return reorderFrameById(list, frameId, targetId, delta < 0 ? 'before' : 'after')
}

/**
 * Duplicates a frame right after itself with a guaranteed unique new ID.
 * Original frame remains intact.
 */
export function duplicateFrameById(frames, frameId) {
  const list = Array.isArray(frames) ? frames.map(f => ({ ...f })) : []
  const idx = list.findIndex(f => f.id === frameId)
  if (idx < 0) {
    return { ok: false, code: 'FRAME_NOT_FOUND', reason: `找不到要复制的帧 ${frameId}` }
  }
  const usedIds = new Set(list.map(f => f.id))
  const orig = list[idx]
  let copyNum = 1
  let newId = `${orig.id}_copy_${copyNum}`
  while (usedIds.has(newId)) {
    copyNum += 1
    newId = `${orig.id}_copy_${copyNum}`
  }
  const clone = {
    ...orig,
    id: newId,
    duplicatedFrom: orig.id
  }
  list.splice(idx + 1, 0, clone)
  return {
    ok: true,
    frames: reindexFrames(list),
    duplicatedFrame: clone
  }
}

/**
 * Deletes a frame by ID without mutating IDs of remaining frames.
 */
export function deleteFrameById(frames, frameId) {
  const list = Array.isArray(frames) ? frames : []
  const idx = list.findIndex(f => f.id === frameId)
  if (idx < 0) {
    return { ok: false, code: 'FRAME_NOT_FOUND', reason: `找不到要删除的帧 ${frameId}` }
  }
  const removed = list[idx]
  const next = list.filter(f => f.id !== frameId).map(f => ({ ...f }))
  return {
    ok: true,
    frames: reindexFrames(next),
    removedFrame: removed
  }
}

function reindexFrames(frames) {
  return frames.map((f, i) => ({ ...f, index: i }))
}

/**
 * Returns the previous frame for semi-transparent onion-skin display.
 * Strictly a display helper — NEVER written into frame pixels or exported images.
 */
export function getPreviousOnionSkinFrame(frames, activeFrameId, options = {}) {
  const list = Array.isArray(frames) ? frames : []
  const active = list.find(f => f.id === activeFrameId)
  if (!active) return null
  const sameDirectionOnly = options.sameDirectionOnly !== false
  const scope = sameDirectionOnly
    ? list.filter(f => (f.direction ?? null) === (active.direction ?? null))
    : list
  const idx = scope.findIndex(f => f.id === activeFrameId)
  if (idx <= 0) return null
  return scope[idx - 1]
}

/**
 * Deterministic animation timing resolver for variable per-frame durations (e.g. 80/120/200 ms).
 */
export function resolvePlaybackFrameAtTime(sequenceFrames, elapsedMs, options = {}) {
  const list = Array.isArray(sequenceFrames) ? sequenceFrames : []
  const loop = options.loop !== undefined ? Boolean(options.loop) : true
  const fallbackDurationMs = Number.isInteger(options.fallbackDurationMs) && options.fallbackDurationMs > 0
    ? options.fallbackDurationMs
    : 100

  if (list.length === 0) {
    return {
      frame: null,
      index: -1,
      elapsedInFrameMs: 0,
      frameDurationMs: 0,
      totalDurationMs: 0,
      finished: true
    }
  }

  const durations = list.map(f => (Number.isInteger(f.durationMs) && f.durationMs > 0 ? f.durationMs : fallbackDurationMs))
  const totalDurationMs = durations.reduce((sum, d) => sum + d, 0)
  const rawElapsed = Math.max(0, Number(elapsedMs) || 0)

  if (!loop && rawElapsed >= totalDurationMs) {
    const lastIdx = list.length - 1
    return {
      frame: list[lastIdx],
      index: lastIdx,
      elapsedInFrameMs: durations[lastIdx],
      frameDurationMs: durations[lastIdx],
      totalDurationMs,
      finished: true
    }
  }

  const t = loop ? (rawElapsed % totalDurationMs) : rawElapsed
  let acc = 0
  for (let i = 0; i < list.length; i++) {
    const d = durations[i]
    if (t < acc + d || i === list.length - 1) {
      return {
        frame: list[i],
        index: i,
        elapsedInFrameMs: t - acc,
        frameDurationMs: d,
        totalDurationMs,
        finished: false
      }
    }
    acc += d
  }

  return {
    frame: list[0],
    index: 0,
    elapsedInFrameMs: 0,
    frameDurationMs: durations[0],
    totalDurationMs,
    finished: false
  }
}

/**
 * Extracts exact non-premultiplied RGBA8 pixels for a frame without any onion-skin overlay.
 */
export function extractCleanFramePixels(sheetRgba, sheetWidth, sheetHeight, frame, frameOverrides = null) {
  if (frameOverrides && typeof frameOverrides.get === 'function' && frameOverrides.has(frame.id)) {
    const override = frameOverrides.get(frame.id)
    if (override && override.length === frame.w * frame.h * 4) {
      return new Uint8Array(override)
    }
  }
  return extractFrameRgba(sheetRgba, sheetWidth, sheetHeight, frame)
}

/**
 * Exports a single frame as lossless non-premultiplied RGBA8 PNG.
 * Onion-skin references are NEVER included.
 */
export async function exportSingleFramePng(sheetRgba, sheetWidth, sheetHeight, frame, options = {}) {
  const pixels = extractCleanFramePixels(sheetRgba, sheetWidth, sheetHeight, frame, options.frameOverrides)
  const pngBytes = encodeRgbaToPng(frame.w, frame.h, pixels)
  const sha256 = await sha256Hex(pngBytes)
  const transparent = isPixelBufferAllTransparent(pixels)
  return {
    ok: true,
    pngBytes,
    pixels,
    width: frame.w,
    height: frame.h,
    sha256,
    onionSkinBaked: false,
    frame: {
      id: frame.id,
      direction: frame.direction ?? null,
      w: frame.w,
      h: frame.h,
      anchorX: frame.anchorX ?? 0,
      anchorY: frame.anchorY ?? 0,
      durationMs: frame.durationMs ?? 0,
      transparent
    }
  }
}

/**
 * Packs active frames into a clean lossless sprite sheet PNG and companion frame index JSON.
 * - Onion-skin reference overlays are NEVER baked into pixels.
 * - Missing directions are NEVER fabricated; they are reported in index.missingDirections & warnings.
 * - Every frame preserves its exact immutable ID, order, direction, anchor, durationMs, and transparent flag.
 */
export async function exportPackedSpriteSheet(sheetRgba, sheetWidth, sheetHeight, frames, options = {}) {
  const list = Array.isArray(frames) ? frames : []
  if (list.length === 0) {
    return { ok: false, code: 'NO_FRAMES_TO_EXPORT', reason: '没有可导出的帧' }
  }

  const analysis = analyzeWalkDirections(list)
  const loop = options.loop !== undefined ? Boolean(options.loop) : true
  const layout = options.layout === 'strip' ? 'strip' : 'by-direction'
  const sheetFile = typeof options.sheetFile === 'string' && options.sheetFile.trim()
    ? options.sheetFile.trim()
    : 'sheet.png'

  // Build rows strictly from PRESENT directions (never allocate rows or fake frames for missing directions)
  const rows = []
  if (layout === 'strip') {
    rows.push({ direction: null, frames: list })
  } else {
    for (const dir of WALK_DIRECTIONS) {
      if (analysis.byDirection[dir].length > 0) {
        rows.push({ direction: dir, frames: analysis.byDirection[dir] })
      }
    }
    if (analysis.unassigned.length > 0) {
      rows.push({ direction: null, frames: analysis.unassigned })
    }
  }

  // Compute exact tight sheet dimensions
  let packedWidth = 0
  let packedHeight = 0
  const rowMetrics = rows.map(row => {
    let rw = 0
    let rh = 0
    for (const fr of row.frames) {
      rw += fr.w
      if (fr.h > rh) rh = fr.h
    }
    if (rw > packedWidth) packedWidth = rw
    const yOffset = packedHeight
    packedHeight += rh
    return { ...row, width: rw, height: rh, yOffset }
  })

  if (packedWidth < 1 || packedHeight < 1) {
    return { ok: false, code: 'INVALID_PACKED_DIMENSIONS', reason: '拼表尺寸无效' }
  }

  const packedPixels = new Uint8Array(packedWidth * packedHeight * 4)
  const exportedFrames = []
  const directionsIndex = {}
  let globalOrder = 0

  for (const row of rowMetrics) {
    let cursorX = 0
    for (let dirOrder = 0; dirOrder < row.frames.length; dirOrder++) {
      const fr = row.frames[dirOrder]
      const cleanPixels = extractCleanFramePixels(sheetRgba, sheetWidth, sheetHeight, fr, options.frameOverrides)
      const transparent = isPixelBufferAllTransparent(cleanPixels)

      // Exact byte-for-byte blit (zero interpolation, zero onion skin)
      for (let py = 0; py < fr.h; py++) {
        const srcOff = py * fr.w * 4
        const dstOff = ((row.yOffset + py) * packedWidth + cursorX) * 4
        packedPixels.set(cleanPixels.subarray(srcOff, srcOff + fr.w * 4), dstOff)
      }

      const dir = normalizeDirection(fr.direction)
      if (dir) {
        if (!directionsIndex[dir]) directionsIndex[dir] = []
        directionsIndex[dir].push(fr.id)
      }

      exportedFrames.push({
        id: fr.id,
        order: globalOrder,
        direction: dir,
        directionOrder: dirOrder,
        x: cursorX,
        y: row.yOffset,
        w: fr.w,
        h: fr.h,
        anchorX: fr.anchorX ?? 0,
        anchorY: fr.anchorY ?? 0,
        durationMs: fr.durationMs ?? 0,
        transparent
      })

      cursorX += fr.w
      globalOrder += 1
    }
  }

  const pngBytes = encodeRgbaToPng(packedWidth, packedHeight, packedPixels)
  const sheetSha256 = await sha256Hex(pngBytes)

  const index = {
    format: 'packforge-spritesheet/1',
    assetId: options.assetId ?? null,
    assetName: options.assetName ?? null,
    sheetFile,
    sheetWidth: packedWidth,
    sheetHeight: packedHeight,
    sheetSha256,
    loop,
    onionSkinBaked: false,
    directions: directionsIndex,
    presentDirections: analysis.presentDirections,
    missingDirections: analysis.missingDirections,
    warnings: analysis.warnings,
    frames: exportedFrames
  }

  return {
    ok: true,
    pngBytes,
    pixels: packedPixels,
    width: packedWidth,
    height: packedHeight,
    sha256: sheetSha256,
    index,
    indexJson: JSON.stringify(index, null, 2)
  }
}

/**
 * Persists walk-cycle frame order, directions, anchors, durations, and loop flag onto a v2 asset
 * without altering the read-only sourceHash.
 */
export function applyWalkFramesToDoc(doc, assetId, frames, animationConfig = {}, options = {}) {
  if (!doc || doc.format !== DOCUMENT_FORMAT_V2 || !Array.isArray(doc.assets)) {
    return { ok: false, code: 'INVALID_DOCUMENT', reason: '当前工程不是 v2 格式' }
  }
  const idx = doc.assets.findIndex(a => a.id === assetId)
  if (idx < 0) {
    return { ok: false, code: 'ASSET_NOT_FOUND', reason: '找不到目标素材条目' }
  }
  const targetAsset = doc.assets[idx]
  if (!Array.isArray(frames)) {
    return { ok: false, code: 'INVALID_FRAMES', reason: '帧列表必须为数组' }
  }

  // Check if deleting any frame referenced by maps
  const newIdSet = new Set(frames.map(f => f.id))
  const referencedFrameIds = findReferencedFrameIds(doc, assetId)
  const brokenRefs = []
  for (const refId of referencedFrameIds) {
    if (!newIdSet.has(refId)) brokenRefs.push(refId)
  }
  if (brokenRefs.length > 0 && !options.allowDropReferencedFrames) {
    return {
      ok: false,
      code: 'REFERENCED_FRAMES_REMOVED',
      reason: `删除操作会移除已被地图引用的 ${brokenRefs.length} 个帧（${brokenRefs.slice(0, 5).join('、')}），请先解除引用`,
      brokenRefs
    }
  }

  const nextDoc = structuredClone(doc)
  const asset = nextDoc.assets[idx]
  const normalizedFrames = frames.map((fr, i) => ({
    id: String(fr.id),
    index: i,
    col: Number.isInteger(fr.col) ? fr.col : i,
    row: Number.isInteger(fr.row) ? fr.row : 0,
    x: fr.x,
    y: fr.y,
    w: fr.w,
    h: fr.h,
    anchorX: typeof fr.anchorX === 'number' && Number.isFinite(fr.anchorX) ? fr.anchorX : 0,
    anchorY: typeof fr.anchorY === 'number' && Number.isFinite(fr.anchorY) ? fr.anchorY : 0,
    durationMs: Number.isInteger(fr.durationMs) && fr.durationMs >= 0 ? fr.durationMs : 0,
    direction: normalizeDirection(fr.direction),
    transparent: Boolean(fr.transparent)
  }))

  const analysis = analyzeWalkDirections(normalizedFrames)
  asset.frames = normalizedFrames
  asset.animation = {
    loop: animationConfig.loop !== undefined ? Boolean(animationConfig.loop) : true,
    directions: buildDirectionIdMap(normalizedFrames),
    presentDirections: analysis.presentDirections,
    missingDirections: analysis.missingDirections
  }

  const validation = validateDocument(nextDoc)
  if (!validation.ok) {
    return {
      ok: false,
      code: 'SCHEMA_VALIDATION_FAILED',
      reason: `工程帧元数据校验失败：${validation.issues.map(i => `${i.path}(${i.reason})`).join('; ')}`,
      issues: validation.issues
    }
  }

  return {
    ok: true,
    doc: nextDoc,
    asset,
    analysis
  }
}

/**
 * Reads back saved walk-cycle state from a v2 asset consistently across save/reopen/restore.
 */
export function readWalkAnimationFromAsset(asset) {
  const frames = Array.isArray(asset?.frames) ? asset.frames.map((f, i) => ({
    id: f.id,
    index: Number.isInteger(f.index) ? f.index : i,
    col: Number.isInteger(f.col) ? f.col : i,
    row: Number.isInteger(f.row) ? f.row : 0,
    x: f.x,
    y: f.y,
    w: f.w,
    h: f.h,
    anchorX: typeof f.anchorX === 'number' && Number.isFinite(f.anchorX) ? f.anchorX : 0,
    anchorY: typeof f.anchorY === 'number' && Number.isFinite(f.anchorY) ? f.anchorY : 0,
    durationMs: Number.isInteger(f.durationMs) && f.durationMs >= 0 ? f.durationMs : 0,
    direction: normalizeDirection(f.direction),
    transparent: Boolean(f.transparent)
  })) : []

  const analysis = analyzeWalkDirections(frames)
  const loop = asset?.animation?.loop !== undefined ? Boolean(asset.animation.loop) : true

  return {
    frames,
    loop,
    directions: buildDirectionIdMap(frames),
    presentDirections: analysis.presentDirections,
    missingDirections: analysis.missingDirections,
    warnings: analysis.warnings,
    analysis
  }
}
