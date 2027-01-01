// Multi-map, Dimension Resize & Layer Document Operations (M01)
import { scheduleReferences } from '../characters/schedule.js'
// Pure ESM compatible with both Node.js and native browser ES modules.
//
// Core invariants (01_共享约定.md Section C & M01):
// 1. Row-major indexing i = y * width + x; NEVER assumes 20x14 or truncates 1D arrays.
// 2. All dimensions validated against MAX_MAP_DIM / MAX_MAP_CELLS BEFORE allocation.
// 3. Duplicate map assigns brand-new immutable IDs for map, layers, and objects so editing
//    the copy never mutates the original.
// 4. Hiding a layer never deletes or alters its cells.
// 5. Resize previews exact crop impact across layers, collision, objects, and incoming doors;
//    if any object (or incoming door target) would be cropped, caller MUST relocate it or cancel.

import {
  DOCUMENT_FORMAT_V2,
  MAX_MAP_DIM,
  MAX_MAP_CELLS,
  MAX_NAME_LEN,
  validateDocument
} from '../core/schema.js'

export const MAP_RESIZE_ANCHORS = [
  { id: 'top-left', label: '左上（保持左上角对齐）', h: 'left', v: 'top' },
  { id: 'top-center', label: '中上', h: 'center', v: 'top' },
  { id: 'top-right', label: '右上', h: 'right', v: 'top' },
  { id: 'middle-left', label: '左中', h: 'left', v: 'middle' },
  { id: 'center', label: '居中', h: 'center', v: 'middle' },
  { id: 'middle-right', label: '右中', h: 'right', v: 'middle' },
  { id: 'bottom-left', label: '左下', h: 'left', v: 'bottom' },
  { id: 'bottom-center', label: '中下', h: 'center', v: 'bottom' },
  { id: 'bottom-right', label: '右下', h: 'right', v: 'bottom' }
]

const ANCHOR_BY_ID = new Map(MAP_RESIZE_ANCHORS.map(a => [a.id, a]))

function makeUid(prefix) {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return `${prefix}_${globalThis.crypto.randomUUID()}`
  }
  const rand = Math.random().toString(16).slice(2) + Date.now().toString(16)
  return `${prefix}_${rand}`
}

export function cellIndex(width, x, y) {
  return y * width + x
}

export function indexToCoord(width, index) {
  return {
    x: index % width,
    y: Math.floor(index / width)
  }
}

export function validateMapDimensions(width, height, tileWidth = 16, tileHeight = 16) {
  const w = Number(width)
  const h = Number(height)
  const tw = Number(tileWidth)
  const th = Number(tileHeight)
  if (!Number.isInteger(w) || w < 1 || w > MAX_MAP_DIM) {
    return { ok: false, code: 'INVALID_WIDTH', reason: `地图宽度必须是 1 到 ${MAX_MAP_DIM} 的整数` }
  }
  if (!Number.isInteger(h) || h < 1 || h > MAX_MAP_DIM) {
    return { ok: false, code: 'INVALID_HEIGHT', reason: `地图高度必须是 1 到 ${MAX_MAP_DIM} 的整数` }
  }
  if (w * h > MAX_MAP_CELLS) {
    return {
      ok: false,
      code: 'MAP_CELL_LIMIT_EXCEEDED',
      reason: `地图总格数 ${w * h} 超过上限 ${MAX_MAP_CELLS}`
    }
  }
  if (!Number.isInteger(tw) || tw < 1 || tw > 1024) {
    return { ok: false, code: 'INVALID_TILE_SIZE', reason: '瓦片宽度必须是 1 到 1024 的整数' }
  }
  if (!Number.isInteger(th) || th < 1 || th > 1024) {
    return { ok: false, code: 'INVALID_TILE_SIZE', reason: '瓦片高度必须是 1 到 1024 的整数' }
  }
  return { ok: true, width: w, height: h, tileWidth: tw, tileHeight: th }
}

function assertV2Doc(doc) {
  if (!doc || doc.format !== DOCUMENT_FORMAT_V2 || !Array.isArray(doc.maps)) {
    return { ok: false, code: 'INVALID_DOCUMENT', reason: '当前工程不是 v2 格式，无法执行多地图操作' }
  }
  return null
}

function findMapIndex(doc, mapId) {
  return doc.maps.findIndex(m => m && m.id === mapId)
}

function sanitizeName(raw, fallback = '') {
  const s = String(raw ?? '').trim()
  if (!s) return fallback
  return s.slice(0, MAX_NAME_LEN)
}

/**
 * Computes (dx, dy) such that newX = oldX + dx, newY = oldY + dy for the chosen anchor.
 */
export function computeResizeOffset(oldW, oldH, newW, newH, anchorId = 'top-left') {
  const spec = ANCHOR_BY_ID.get(anchorId)
  if (!spec) {
    return { ok: false, code: 'INVALID_ANCHOR', reason: `不支持的尺寸调整锚点：${String(anchorId)}` }
  }
  let dx = 0
  if (spec.h === 'center') dx = Math.floor((newW - oldW) / 2)
  else if (spec.h === 'right') dx = newW - oldW

  let dy = 0
  if (spec.v === 'middle') dy = Math.floor((newH - oldH) / 2)
  else if (spec.v === 'bottom') dy = newH - oldH

  return { ok: true, anchor: spec.id, dx, dy }
}

/**
 * Creates a brand-new v2 map with one empty ground layer and appends it to doc.maps.
 */
export function createMapInDoc(doc, options = {}) {
  const docErr = assertV2Doc(doc)
  if (docErr) return docErr

  const name = sanitizeName(options.name)
  if (!name) {
    return { ok: false, code: 'INVALID_NAME', reason: '地图名称不能为空' }
  }

  const dims = validateMapDimensions(
    options.width ?? 20,
    options.height ?? 14,
    options.tileWidth ?? 16,
    options.tileHeight ?? 16
  )
  if (!dims.ok) return dims

  const layerName = sanitizeName(options.layerName, '地面')
  const totalCells = dims.width * dims.height
  const map = {
    id: options.id && typeof options.id === 'string' && !doc.maps.some(m => m.id === options.id)
      ? options.id
      : makeUid('map'),
    name,
    width: dims.width,
    height: dims.height,
    tileWidth: dims.tileWidth,
    tileHeight: dims.tileHeight,
    layers: [
      {
        id: makeUid('layer'),
        name: layerName,
        visible: true,
        locked: false,
        cells: new Array(totalCells).fill(null)
      }
    ],
    collision: new Array(totalCells).fill(null),
    objects: []
  }

  const nextDoc = structuredClone(doc)
  nextDoc.maps.push(map)
  return { ok: true, doc: nextDoc, map }
}

/**
 * Duplicates an existing map with brand-new immutable IDs for map, layers, and objects.
 * Modifying the duplicate never affects the original.
 */
export function duplicateMapInDoc(doc, mapId, options = {}) {
  const docErr = assertV2Doc(doc)
  if (docErr) return docErr

  const idx = findMapIndex(doc, mapId)
  if (idx < 0) {
    return { ok: false, code: 'MAP_NOT_FOUND', reason: `未找到地图：${String(mapId)}` }
  }

  const nextDoc = structuredClone(doc)
  const orig = nextDoc.maps[idx]
  const copy = structuredClone(orig)
  const newMapId = makeUid('map')
  copy.id = newMapId

  const desiredName = sanitizeName(options.name)
  if (desiredName) {
    copy.name = desiredName
  } else {
    const suffix = '（副本）'
    const base = orig.name.slice(0, MAX_NAME_LEN - suffix.length)
    copy.name = `${base}${suffix}`
  }

  // Re-issue unique IDs for all layers and objects so copy is completely decoupled from original
  copy.layers = (copy.layers || []).map(layer => ({
    ...layer,
    id: makeUid('layer')
  }))
  copy.objects = (copy.objects || []).map(obj => {
    const clonedObj = {
      ...obj,
      id: makeUid('obj')
    }
    if (clonedObj.kind === 'door' && clonedObj.targetMapId === orig.id) {
      clonedObj.targetMapId = newMapId
    }
    return clonedObj
  })

  nextDoc.maps.splice(idx + 1, 0, copy)
  return { ok: true, doc: nextDoc, map: copy }
}

/**
 * Renames a map without changing its immutable ID.
 */
export function renameMapInDoc(doc, mapId, newName) {
  const docErr = assertV2Doc(doc)
  if (docErr) return docErr

  const idx = findMapIndex(doc, mapId)
  if (idx < 0) {
    return { ok: false, code: 'MAP_NOT_FOUND', reason: `未找到地图：${String(mapId)}` }
  }

  const cleaned = sanitizeName(newName)
  if (!cleaned) {
    return { ok: false, code: 'INVALID_NAME', reason: '地图名称不能为空' }
  }

  const nextDoc = structuredClone(doc)
  nextDoc.maps[idx].name = cleaned
  return { ok: true, doc: nextDoc, map: nextDoc.maps[idx] }
}

/**
 * Deletes a map only if no other map's doors or events reference it.
 */
export function deleteMapInDoc(doc, mapId) {
  const docErr = assertV2Doc(doc)
  if (docErr) return docErr

  const idx = findMapIndex(doc, mapId)
  if (idx < 0) {
    return { ok: false, code: 'MAP_NOT_FOUND', reason: `未找到地图：${String(mapId)}` }
  }

  const refs = scheduleReferences(doc, mapId)
  for (const m of doc.maps) {
    if (!m || m.id === mapId) continue
    for (const obj of m.objects || []) {
      if (obj?.kind === 'door' && obj.targetMapId === mapId) {
        refs.push(`地图「${m.name}」门 ${obj.id}`)
      }
    }
  }
  for (const ev of doc.events || []) {
    if (ev?.mapId === mapId) {
      refs.push(`事件「${ev.title || ev.id}」`)
    }
  }
  if (refs.length > 0) {
    return {
      ok: false,
      code: 'MAP_REFERENCED',
      reason: `该地图仍被 ${refs.length} 处引用（${refs.join('、')}），请先解除引用`,
      refs
    }
  }

  const nextDoc = structuredClone(doc)
  const [removed] = nextDoc.maps.splice(idx, 1)
  return { ok: true, doc: nextDoc, removed }
}

// ─── Layer Operations (layers are ordered bottom -> top) ───

export function addLayerToMap(doc, mapId, options = {}) {
  const docErr = assertV2Doc(doc)
  if (docErr) return docErr

  const idx = findMapIndex(doc, mapId)
  if (idx < 0) {
    return { ok: false, code: 'MAP_NOT_FOUND', reason: `未找到地图：${String(mapId)}` }
  }

  const nextDoc = structuredClone(doc)
  const map = nextDoc.maps[idx]
  const totalCells = map.width * map.height
  const defaultName = `图层 ${map.layers.length + 1}`
  const name = sanitizeName(options.name, defaultName)
  const layer = {
    id: makeUid('layer'),
    name,
    visible: options.visible !== false,
    locked: Boolean(options.locked),
    cells: new Array(totalCells).fill(null)
  }

  if (Number.isInteger(options.insertIndex) && options.insertIndex >= 0 && options.insertIndex <= map.layers.length) {
    map.layers.splice(options.insertIndex, 0, layer)
  } else {
    map.layers.push(layer)
  }

  return { ok: true, doc: nextDoc, map, layer }
}

export function renameLayerInMap(doc, mapId, layerId, newName) {
  const docErr = assertV2Doc(doc)
  if (docErr) return docErr

  const idx = findMapIndex(doc, mapId)
  if (idx < 0) return { ok: false, code: 'MAP_NOT_FOUND', reason: `未找到地图：${String(mapId)}` }

  const cleaned = sanitizeName(newName)
  if (!cleaned) return { ok: false, code: 'INVALID_NAME', reason: '图层名称不能为空' }

  const nextDoc = structuredClone(doc)
  const map = nextDoc.maps[idx]
  const layer = map.layers.find(l => l.id === layerId)
  if (!layer) return { ok: false, code: 'LAYER_NOT_FOUND', reason: `未找到图层：${String(layerId)}` }

  layer.name = cleaned
  return { ok: true, doc: nextDoc, map, layer }
}

/**
 * Sets layer visibility WITHOUT deleting or altering any cell data.
 */
export function setLayerVisibility(doc, mapId, layerId, visible) {
  const docErr = assertV2Doc(doc)
  if (docErr) return docErr

  const idx = findMapIndex(doc, mapId)
  if (idx < 0) return { ok: false, code: 'MAP_NOT_FOUND', reason: `未找到地图：${String(mapId)}` }

  const nextDoc = structuredClone(doc)
  const map = nextDoc.maps[idx]
  const layer = map.layers.find(l => l.id === layerId)
  if (!layer) return { ok: false, code: 'LAYER_NOT_FOUND', reason: `未找到图层：${String(layerId)}` }

  layer.visible = Boolean(visible)
  return { ok: true, doc: nextDoc, map, layer }
}

export function setLayerLocked(doc, mapId, layerId, locked) {
  const docErr = assertV2Doc(doc)
  if (docErr) return docErr

  const idx = findMapIndex(doc, mapId)
  if (idx < 0) return { ok: false, code: 'MAP_NOT_FOUND', reason: `未找到地图：${String(mapId)}` }

  const nextDoc = structuredClone(doc)
  const map = nextDoc.maps[idx]
  const layer = map.layers.find(l => l.id === layerId)
  if (!layer) return { ok: false, code: 'LAYER_NOT_FOUND', reason: `未找到图层：${String(layerId)}` }

  layer.locked = Boolean(locked)
  return { ok: true, doc: nextDoc, map, layer }
}

export function reorderLayerInMap(doc, mapId, layerId, targetIndex) {
  const docErr = assertV2Doc(doc)
  if (docErr) return docErr

  const idx = findMapIndex(doc, mapId)
  if (idx < 0) return { ok: false, code: 'MAP_NOT_FOUND', reason: `未找到地图：${String(mapId)}` }

  const nextDoc = structuredClone(doc)
  const map = nextDoc.maps[idx]
  const fromIdx = map.layers.findIndex(l => l.id === layerId)
  if (fromIdx < 0) return { ok: false, code: 'LAYER_NOT_FOUND', reason: `未找到图层：${String(layerId)}` }

  const clampedTarget = Math.max(0, Math.min(map.layers.length - 1, Math.trunc(targetIndex)))
  if (clampedTarget === fromIdx) {
    return { ok: true, doc: nextDoc, map, layer: map.layers[fromIdx], moved: false }
  }
  const [layer] = map.layers.splice(fromIdx, 1)
  map.layers.splice(clampedTarget, 0, layer)
  return { ok: true, doc: nextDoc, map, layer, moved: true }
}

export function moveLayerRelative(doc, mapId, layerId, delta) {
  const docErr = assertV2Doc(doc)
  if (docErr) return docErr

  const idx = findMapIndex(doc, mapId)
  if (idx < 0) return { ok: false, code: 'MAP_NOT_FOUND', reason: `未找到地图：${String(mapId)}` }

  const map = doc.maps[idx]
  const fromIdx = map.layers.findIndex(l => l.id === layerId)
  if (fromIdx < 0) return { ok: false, code: 'LAYER_NOT_FOUND', reason: `未找到图层：${String(layerId)}` }
  return reorderLayerInMap(doc, mapId, layerId, fromIdx + delta)
}

export function deleteLayerFromMap(doc, mapId, layerId) {
  const docErr = assertV2Doc(doc)
  if (docErr) return docErr

  const idx = findMapIndex(doc, mapId)
  if (idx < 0) return { ok: false, code: 'MAP_NOT_FOUND', reason: `未找到地图：${String(mapId)}` }

  const nextDoc = structuredClone(doc)
  const map = nextDoc.maps[idx]
  if (map.layers.length <= 1) {
    return { ok: false, code: 'LAST_LAYER_REQUIRED', reason: '地图至少需保留 1 个图层，无法删除最后一个图层' }
  }
  const li = map.layers.findIndex(l => l.id === layerId)
  if (li < 0) return { ok: false, code: 'LAYER_NOT_FOUND', reason: `未找到图层：${String(layerId)}` }

  const [removed] = map.layers.splice(li, 1)
  return { ok: true, doc: nextDoc, map, removed }
}

// ─── Row-by-Row Resize with Crop Impact Preview & Mandatory Object Relocation ───

function clampCoord(val, maxExclusive) {
  return Math.max(0, Math.min(maxExclusive - 1, val))
}

/**
 * Computes exact crop impact before resizing a map.
 * Never modifies doc; reports cropped tiles per layer, cropped collision entries,
 * objects that would fall outside the new bounds, and incoming doors from any map
 * whose target coordinates would fall outside the new bounds.
 */
export function previewMapResize(doc, mapId, options = {}) {
  const docErr = assertV2Doc(doc)
  if (docErr) return docErr

  const idx = findMapIndex(doc, mapId)
  if (idx < 0) return { ok: false, code: 'MAP_NOT_FOUND', reason: `未找到地图：${String(mapId)}` }

  const map = doc.maps[idx]
  const dims = validateMapDimensions(options.width, options.height, map.tileWidth, map.tileHeight)
  if (!dims.ok) return dims

  const offset = computeResizeOffset(map.width, map.height, dims.width, dims.height, options.anchor || 'top-left')
  if (!offset.ok) return offset

  const { dx, dy, anchor } = offset
  const oldW = map.width
  const oldH = map.height
  const newW = dims.width
  const newH = dims.height

  // Count cropped tiles row-by-row for every layer
  let croppedTileCount = 0
  const croppedByLayer = []
  for (const layer of map.layers || []) {
    let layerCropped = 0
    const cells = layer.cells || []
    for (let y = 0; y < oldH; y++) {
      const ny = y + dy
      const rowOff = y * oldW
      for (let x = 0; x < oldW; x++) {
        const cell = cells[rowOff + x]
        if (cell === null || cell === undefined) continue
        const nx = x + dx
        if (nx < 0 || nx >= newW || ny < 0 || ny >= newH) {
          layerCropped += 1
        }
      }
    }
    croppedTileCount += layerCropped
    croppedByLayer.push({
      layerId: layer.id,
      layerName: layer.name,
      croppedTileCount: layerCropped
    })
  }

  // Count cropped explicit collision entries (0 or 1; null is inherited)
  let croppedCollisionCount = 0
  const colArr = map.collision || []
  for (let y = 0; y < oldH; y++) {
    const ny = y + dy
    const rowOff = y * oldW
    for (let x = 0; x < oldW; x++) {
      const v = colArr[rowOff + x]
      if (v === null || v === undefined) continue
      const nx = x + dx
      if (nx < 0 || nx >= newW || ny < 0 || ny >= newH) {
        croppedCollisionCount += 1
      }
    }
  }

  // Check all objects on this map
  const croppedObjects = []
  const survivingObjects = []
  for (const obj of map.objects || []) {
    const shiftedX = obj.x + dx
    const shiftedY = obj.y + dy
    const maxX = newW - (obj.kind === 'hotspot' ? obj.width : 1)
    const maxY = newH - (obj.kind === 'hotspot' ? obj.height : 1)
    if (shiftedX < 0 || shiftedX > maxX || shiftedY < 0 || shiftedY > maxY) {
      croppedObjects.push({
        id: obj.id,
        kind: obj.kind,
        oldX: obj.x,
        oldY: obj.y,
        shiftedX,
        shiftedY,
        maxX, maxY,
        suggestedX: clampCoord(shiftedX, maxX + 1),
        suggestedY: clampCoord(shiftedY, maxY + 1)
      })
    } else {
      survivingObjects.push({
        id: obj.id,
        kind: obj.kind,
        oldX: obj.x,
        oldY: obj.y,
        newX: shiftedX,
        newY: shiftedY
      })
    }
  }

  // Check incoming doors (from other maps or self) targeting this mapId
  const affectedIncomingDoors = []
  for (const otherMap of doc.maps) {
    if (!otherMap) continue
    for (const obj of otherMap.objects || []) {
      if (obj?.kind !== 'door' || obj.targetMapId !== mapId) continue
      const shiftedTargetX = obj.targetX + dx
      const shiftedTargetY = obj.targetY + dy
      if (shiftedTargetX < 0 || shiftedTargetX >= newW || shiftedTargetY < 0 || shiftedTargetY >= newH) {
        affectedIncomingDoors.push({
          sourceMapId: otherMap.id,
          sourceMapName: otherMap.name,
          doorId: obj.id,
          oldTargetX: obj.targetX,
          oldTargetY: obj.targetY,
          shiftedTargetX,
          shiftedTargetY,
          suggestedTargetX: clampCoord(shiftedTargetX, newW),
          suggestedTargetY: clampCoord(shiftedTargetY, newH)
        })
      }
    }
  }

  const requiresObjectRelocation = croppedObjects.length > 0 || affectedIncomingDoors.length > 0
  const hasCropImpact = croppedTileCount > 0 || croppedCollisionCount > 0 || requiresObjectRelocation

  return {
    ok: true,
    mapId: map.id,
    mapName: map.name,
    oldWidth: oldW,
    oldHeight: oldH,
    newWidth: newW,
    newHeight: newH,
    anchor,
    dx,
    dy,
    unchanged: oldW === newW && oldH === newH,
    croppedTileCount,
    croppedByLayer,
    croppedCollisionCount,
    croppedObjects,
    survivingObjects,
    affectedIncomingDoors,
    requiresObjectRelocation,
    hasCropImpact
  }
}

/**
 * Applies a row-by-row anchor-based resize to a map.
 *
 * Hard constraint (M01):
 * - NEVER truncates 1D arrays; copies every layer's cells and collision row-by-row using (dx, dy).
 * - If any object (or incoming door target) would be cropped out of bounds, refuses unless
 *   explicit valid coordinates are provided in `objectRelocations` / `incomingDoorRelocations`
 *   (or caller explicitly passes `autoClampObjects: true`).
 */
export function applyMapResize(doc, mapId, options = {}) {
  const preview = previewMapResize(doc, mapId, options)
  if (!preview.ok) return preview

  const { oldWidth, oldHeight, newWidth, newHeight, dx, dy } = preview
  const objectRelocations = options.objectRelocations && typeof options.objectRelocations === 'object'
    ? options.objectRelocations
    : null
  const incomingDoorRelocations = options.incomingDoorRelocations && typeof options.incomingDoorRelocations === 'object'
    ? options.incomingDoorRelocations
    : null
  const autoClampObjects = Boolean(options.autoClampObjects)

  // Verify every cropped object has a valid explicit relocation (or explicit auto-clamp)
  const resolvedObjectCoords = new Map()
  const missingRelocations = []
  for (const co of preview.croppedObjects) {
    const manual = objectRelocations?.[co.id]
    if (manual && Number.isInteger(manual.x) && Number.isInteger(manual.y)) {
      if (manual.x < 0 || manual.x > co.maxX || manual.y < 0 || manual.y > co.maxY) {
        return {
          ok: false,
          code: 'INVALID_OBJECT_RELOCATION',
          reason: `对象 ${co.id} 的重定位坐标 (${manual.x}, ${manual.y}) 超出新地图范围 ${newWidth}×${newHeight}`,
          entityId: co.id
        }
      }
      resolvedObjectCoords.set(co.id, { x: manual.x, y: manual.y })
    } else if (autoClampObjects && co.maxX >= 0 && co.maxY >= 0) {
      resolvedObjectCoords.set(co.id, { x: co.suggestedX, y: co.suggestedY })
    } else {
      missingRelocations.push(co)
    }
  }

  if (missingRelocations.length > 0) {
    return {
      ok: false,
      code: 'OBJECTS_WOULD_BE_CROPPED',
      reason: `缩图将裁掉 ${missingRelocations.length} 个场景对象（${missingRelocations.map(o => `${o.id}@(${o.oldX},${o.oldY})`).join('、')}），请先重定位对象或取消调整`,
      croppedObjects: missingRelocations,
      preview
    }
  }

  // Verify every cropped incoming door target has a valid relocation (or explicit auto-clamp)
  const resolvedIncomingCoords = new Map()
  const missingDoorRelocations = []
  for (const cd of preview.affectedIncomingDoors) {
    const key = `${cd.sourceMapId}:${cd.doorId}`
    const manual = incomingDoorRelocations?.[key] ?? incomingDoorRelocations?.[cd.doorId]
    if (manual && Number.isInteger(manual.x) && Number.isInteger(manual.y)) {
      if (manual.x < 0 || manual.x >= newWidth || manual.y < 0 || manual.y >= newHeight) {
        return {
          ok: false,
          code: 'INVALID_DOOR_RELOCATION',
          reason: `入站门 ${cd.doorId} 的重定位落点 (${manual.x}, ${manual.y}) 超出新地图范围 ${newWidth}×${newHeight}`,
          entityId: cd.doorId
        }
      }
      resolvedIncomingCoords.set(key, { x: manual.x, y: manual.y })
    } else if (autoClampObjects) {
      resolvedIncomingCoords.set(key, { x: cd.suggestedTargetX, y: cd.suggestedTargetY })
    } else {
      missingDoorRelocations.push(cd)
    }
  }

  if (missingDoorRelocations.length > 0) {
    return {
      ok: false,
      code: 'INCOMING_DOORS_WOULD_BE_CROPPED',
      reason: `缩图将导致 ${missingDoorRelocations.length} 扇入站门落点越界，请先重定位落点或取消调整`,
      affectedIncomingDoors: missingDoorRelocations,
      preview
    }
  }

  const nextDoc = structuredClone(doc)
  const map = nextDoc.maps.find(m => m.id === mapId)
  const newTotal = newWidth * newHeight

  // Row-by-row copy for EVERY layer
  for (const layer of map.layers) {
    const oldCells = layer.cells
    const nextCells = new Array(newTotal).fill(null)
    for (let oldY = 0; oldY < oldHeight; oldY++) {
      const newY = oldY + dy
      if (newY < 0 || newY >= newHeight) continue
      const oldRowOff = oldY * oldWidth
      const newRowOff = newY * newWidth
      for (let oldX = 0; oldX < oldWidth; oldX++) {
        const newX = oldX + dx
        if (newX < 0 || newX >= newWidth) continue
        nextCells[newRowOff + newX] = oldCells[oldRowOff + oldX]
      }
    }
    layer.cells = nextCells
  }

  // Row-by-row copy for collision array
  const oldCollision = map.collision
  const nextCollision = new Array(newTotal).fill(null)
  for (let oldY = 0; oldY < oldHeight; oldY++) {
    const newY = oldY + dy
    if (newY < 0 || newY >= newHeight) continue
    const oldRowOff = oldY * oldWidth
    const newRowOff = newY * newWidth
    for (let oldX = 0; oldX < oldWidth; oldX++) {
      const newX = oldX + dx
      if (newX < 0 || newX >= newWidth) continue
      nextCollision[newRowOff + newX] = oldCollision[oldRowOff + oldX]
    }
  }
  map.collision = nextCollision

  // Relocate / shift objects on this map
  for (const obj of map.objects) {
    const relocated = resolvedObjectCoords.get(obj.id)
    if (relocated) {
      obj.x = relocated.x
      obj.y = relocated.y
    } else {
      obj.x += dx
      obj.y += dy
    }
  }

  // Update incoming door targets across all maps so anchor shifts keep exact landing tiles
  for (const otherMap of nextDoc.maps) {
    if (!otherMap) continue
    for (const obj of otherMap.objects || []) {
      if (obj?.kind !== 'door' || obj.targetMapId !== mapId) continue
      const key = `${otherMap.id}:${obj.id}`
      const relocated = resolvedIncomingCoords.get(key)
      if (relocated) {
        obj.targetX = relocated.x
        obj.targetY = relocated.y
      } else {
        obj.targetX += dx
        obj.targetY += dy
      }
    }
  }

  map.width = newWidth
  map.height = newHeight

  const checked = validateDocument(nextDoc)
  if (!checked.ok) {
    return {
      ok: false,
      code: 'VALIDATION_FAILED_AFTER_RESIZE',
      reason: `尺寸调整后文档校验失败：${checked.issues[0]?.path || '$'} (${checked.issues[0]?.reason || 'invalid'})`,
      issues: checked.issues
    }
  }

  return {
    ok: true,
    doc: nextDoc,
    map,
    preview,
    relocatedObjectCount: resolvedObjectCoords.size,
    relocatedIncomingDoorCount: resolvedIncomingCoords.size
  }
}
