// Unified Asset Reference Query, Replacement Layout Comparison & Rebinding,
// Recoverable Trash & Object Retention Analysis (Pure ESM: Node + Browser)
//
// Core P07 guarantees:
// 1. Collects references across maps (layers & objects), characters (portrait & sprite),
//    and baselines (extensions.baselines / map.baseline) with exact source paths.
// 2. Replacement compares dimensions, slice layout, and frame count & previews rebinding
//    before applying; never silently drops unmapped frame references.
// 3. Asset removal only moves unreferenced assets to recoverable extensions.trash.
// 4. Bytes held by history, baselines, trash, drafts, or active export tasks are NEVER purgeable;
//    whenever scan scope is incomplete, permanent cleanup is strictly disabled.

import { BASELINE_FORMAT, DOCUMENT_FORMAT_V2, SHA256_RE, validateDocument, sourceRevisions } from './schema.js'

const isPlainObject = v => v !== null && typeof v === 'object' && !Array.isArray(v)

export const REFERENCE_KIND_LABELS = Object.freeze({
  map_layer: '地图图层',
  xnb_sheet: '地图草稿图集',
  map_object: '地图对象',
  character_portrait: '角色立绘',
  character_sprite: '角色精灵',
  baseline_asset: '基准素材',
  baseline_map_layer: '基准地图图层',
  baseline_map_object: '基准地图对象',
  baseline_character: '基准角色',
  asset_derived: '派生素材来源'
})

function collectBaselineReferencesForAsset(doc, assetId) {
  const refs = []
  const baselines = Array.isArray(doc?.extensions?.baselines) ? doc.extensions.baselines : []

  const scanMapLike = (mapObj, basePath, baselineId, baselineName) => {
    if (!isPlainObject(mapObj)) return
    const mapId = mapObj.id ?? 'map'
    const mapName = mapObj.name ?? mapId
    const width = Number.isInteger(mapObj.width) && mapObj.width > 0 ? mapObj.width : 1
    if (Array.isArray(mapObj.layers)) {
      for (const layer of mapObj.layers) {
        if (!isPlainObject(layer) || !Array.isArray(layer.cells)) continue
        const frameIdSet = new Set()
        const sampleCoords = []
        let count = 0
        for (let ci = 0; ci < layer.cells.length; ci++) {
          const cell = layer.cells[ci]
          if (cell && cell.assetId === assetId) {
            count += 1
            if (cell.frameId) frameIdSet.add(cell.frameId)
            if (sampleCoords.length < 8) {
              sampleCoords.push({
                index: ci,
                x: ci % width,
                y: Math.floor(ci / width),
                frameId: cell.frameId ?? null
              })
            }
          }
        }
        if (count > 0) {
          refs.push({
            kind: 'baseline_map_layer',
            category: 'baseline',
            baselineId,
            baselineName,
            mapId,
            mapName,
            layerId: layer.id ?? 'layer',
            layerName: layer.name ?? (layer.id ?? 'layer'),
            count,
            frameIds: Array.from(frameIdSet),
            sampleCoords,
            path: `${basePath}/maps/${mapId}/layers/${layer.id ?? 'layer'}/cells`
          })
        }
      }
    }
    if (Array.isArray(mapObj.objects)) {
      for (const obj of mapObj.objects) {
        if (obj && obj.spriteAssetId === assetId) {
          refs.push({
            kind: 'baseline_map_object',
            category: 'baseline',
            baselineId,
            baselineName,
            mapId,
            mapName,
            objectId: obj.id ?? 'object',
            objectKind: obj.kind ?? 'object',
            x: obj.x ?? 0,
            y: obj.y ?? 0,
            frameId: obj.spriteFrameId ?? null,
            frameIds: obj.spriteFrameId ? [obj.spriteFrameId] : [],
            count: 1,
            path: `${basePath}/maps/${mapId}/objects/${obj.id ?? 'object'}`
          })
        }
      }
    }
  }

  baselines.forEach((b, bi) => {
    if (!isPlainObject(b)) return
    const bid = typeof b.id === 'string' && b.id.trim() ? b.id : `baseline_${bi}`
    const bname = typeof b.name === 'string' && b.name.trim() ? b.name : bid
    const basePath = `extensions/baselines/${bid}`

    if (Array.isArray(b.assetIds) && b.assetIds.includes(assetId)) {
      refs.push({
        kind: 'baseline_asset',
        category: 'baseline',
        baselineId: bid,
        baselineName: bname,
        count: 1,
        frameIds: [],
        path: `${basePath}/assetIds/${assetId}`
      })
    }
    if (Array.isArray(b.assets)) {
      for (const ba of b.assets) {
        if (isPlainObject(ba) && ba.id === assetId) {
          refs.push({
            kind: 'baseline_asset',
            category: 'baseline',
            baselineId: bid,
            baselineName: bname,
            count: 1,
            frameIds: [],
            path: `${basePath}/assets/${assetId}`
          })
        }
      }
    }
    if (isPlainObject(b.map)) {
      scanMapLike(b.map, basePath, bid, bname)
    }
    if (Array.isArray(b.maps)) {
      for (const m of b.maps) scanMapLike(m, basePath, bid, bname)
    }
    if (Array.isArray(b.characters)) {
      for (const ch of b.characters) {
        if (!isPlainObject(ch)) continue
        const cid = ch.id ?? 'character'
        const cname = ch.name ?? cid
        if (ch.portraitId === assetId) {
          refs.push({
            kind: 'baseline_character',
            category: 'baseline',
            baselineId: bid,
            baselineName: bname,
            characterId: cid,
            characterName: cname,
            field: 'portraitId',
            count: 1,
            frameIds: [],
            path: `${basePath}/characters/${cid}/portraitId`
          })
        }
        if (ch.spriteId === assetId) {
          refs.push({
            kind: 'baseline_character',
            category: 'baseline',
            baselineId: bid,
            baselineName: bname,
            characterId: cid,
            characterName: cname,
            field: 'spriteId',
            count: 1,
            frameIds: [],
            path: `${basePath}/characters/${cid}/spriteId`
          })
        }
      }
    }
  })

  // Also inspect optional inline map.baseline snapshots
  if (Array.isArray(doc?.maps)) {
    for (const m of doc.maps) {
      if (isPlainObject(m) && isPlainObject(m.baseline)) {
        const bid = m.baseline.id || `${m.id}_baseline`
        const bname = m.baseline.name || `${m.name || m.id} 基准`
        scanMapLike(m.baseline, `maps/${m.id}/baseline`, bid, bname)
      }
    }
  }

  return refs
}

/**
 * Collects all active references to a single assetId in a v2 document with explicit source paths.
 */
export function collectAssetReferences(doc, assetId) {
  const refs = []
  const derivedRefs = []
  if (!doc || doc.format !== DOCUMENT_FORMAT_V2 || !assetId) {
    return { assetId, references: refs, derivedRefs, totalCount: 0, blockingCount: 0, byCategory: { map: 0, character: 0, baseline: 0 } }
  }

  // 1) Maps (layers + objects)
  if (Array.isArray(doc.maps)) {
    for (const m of doc.maps) {
      if (!isPlainObject(m)) continue
      const mapId = m.id
      const mapName = m.name ?? mapId
      const width = Number.isInteger(m.width) && m.width > 0 ? m.width : 1
      if (Array.isArray(m.layers)) {
        for (const layer of m.layers) {
          if (!isPlainObject(layer) || !Array.isArray(layer.cells)) continue
          const frameIdSet = new Set()
          const sampleCoords = []
          let count = 0
          for (let ci = 0; ci < layer.cells.length; ci++) {
            const cell = layer.cells[ci]
            if (cell && cell.assetId === assetId) {
              count += 1
              if (cell.frameId) frameIdSet.add(cell.frameId)
              if (sampleCoords.length < 10) {
                sampleCoords.push({
                  index: ci,
                  x: ci % width,
                  y: Math.floor(ci / width),
                  frameId: cell.frameId ?? null
                })
              }
            }
          }
          if (count > 0) {
            refs.push({
              kind: 'map_layer',
              category: 'map',
              mapId,
              mapName,
              layerId: layer.id,
              layerName: layer.name ?? layer.id,
              count,
              frameIds: Array.from(frameIdSet),
              sampleCoords,
              path: `maps/${mapId}/layers/${layer.id}/cells`
            })
          }
        }
      }
      if (Array.isArray(m.objects)) {
        for (const obj of m.objects) {
          if (obj && obj.spriteAssetId === assetId) {
            refs.push({
              kind: 'map_object',
              category: 'map',
              mapId,
              mapName,
              objectId: obj.id,
              objectKind: obj.kind ?? 'object',
              x: obj.x ?? 0,
              y: obj.y ?? 0,
              frameId: obj.spriteFrameId ?? null,
              frameIds: obj.spriteFrameId ? [obj.spriteFrameId] : [],
              count: 1,
              path: `maps/${mapId}/objects/${obj.id}`
            })
          }
        }
      }
    }
  }

  for (const draft of doc.extensions?.xnbDrafts ?? []) {
    for (const binding of draft.bindings ?? []) {
      if (binding.assetId !== assetId) continue
      refs.push({
        kind: 'xnb_sheet', category: 'map', mapId: draft.map.id, mapName: draft.map.name,
        count: 1, frameIds: [], path: 'extensions/xnbDrafts/' + draft.map.id + '/bindings/' + binding.sheetId
      })
    }
  }

  // 2) Characters (portraitId & spriteId)
  if (Array.isArray(doc.characters)) {
    for (const ch of doc.characters) {
      if (!isPlainObject(ch)) continue
      const cid = ch.id
      const cname = ch.name ?? cid
      if (ch.portraitId === assetId) {
        refs.push({
          kind: 'character_portrait',
          category: 'character',
          characterId: cid,
          characterName: cname,
          field: 'portraitId',
          count: 1,
          frameIds: [],
          path: `characters/${cid}/portraitId`
        })
      }
      if (ch.spriteId === assetId) {
        refs.push({
          kind: 'character_sprite',
          category: 'character',
          characterId: cid,
          characterName: cname,
          field: 'spriteId',
          count: 1,
          frameIds: ch.spriteDirection ? (doc.assets.find(a => a.id === assetId)?.frames ?? [])
            .filter(f => f.direction === ch.spriteDirection).map(f => f.id) : [],
          path: `characters/${cid}/spriteId`
        })
      }
    }
  }

  // 3) Baselines (extensions.baselines & inline map.baseline)
  refs.push(...collectBaselineReferencesForAsset(doc, assetId))

  // 4) Informational derived-from links (does not block trashing original because derived copy owns its own hashes)
  if (Array.isArray(doc.assets)) {
    for (const a of doc.assets) {
      if (a && a.id !== assetId && a.derivedFrom === assetId) {
        derivedRefs.push({
          kind: 'asset_derived',
          category: 'derived',
          assetId: a.id,
          assetName: a.name ?? a.id,
          path: `assets/${a.id}/derivedFrom`
        })
      }
    }
  }

  const byCategory = {
    map: refs.filter(r => r.category === 'map').length,
    character: refs.filter(r => r.category === 'character').length,
    baseline: refs.filter(r => r.category === 'baseline').length
  }

  return {
    assetId,
    references: refs,
    derivedRefs,
    totalCount: refs.length,
    blockingCount: refs.length,
    byCategory
  }
}

/**
 * Collects reference summaries for every active asset in a v2 document.
 */
export function collectAllAssetReferences(doc) {
  const map = new Map()
  if (!doc || doc.format !== DOCUMENT_FORMAT_V2 || !Array.isArray(doc.assets)) return map
  for (const asset of doc.assets) {
    if (!asset?.id) continue
    map.set(asset.id, collectAssetReferences(doc, asset.id))
  }
  return map
}

function summarizeSliceLayout(asset) {
  const cfg = isPlainObject(asset?.sliceConfig) ? asset.sliceConfig : null
  const frames = Array.isArray(asset?.frames) ? asset.frames : []
  return {
    width: asset?.width ?? 0,
    height: asset?.height ?? 0,
    frameCount: frames.length,
    cellW: cfg?.cellW ?? frames[0]?.w ?? null,
    cellH: cfg?.cellH ?? frames[0]?.h ?? null,
    cols: cfg?.cols ?? null,
    rows: cfg?.rows ?? null,
    marginLeft: cfg?.marginLeft ?? 0,
    marginRight: cfg?.marginRight ?? 0,
    marginTop: cfg?.marginTop ?? 0,
    marginBottom: cfg?.marginBottom ?? 0,
    spacingX: cfg?.spacingX ?? 0,
    spacingY: cfg?.spacingY ?? 0
  }
}

/**
 * Compares slice layout and frame count between sourceAssetId and targetAssetId
 * and generates a deterministic frame rebinding preview before mutating any references.
 */
export function previewAssetReplacement(doc, sourceAssetId, targetAssetId, options = {}) {
  if (!doc || doc.format !== DOCUMENT_FORMAT_V2 || !Array.isArray(doc.assets)) {
    return { ok: false, code: 'INVALID_DOCUMENT', reason: '当前工程不是 v2 格式' }
  }
  if (!sourceAssetId || !targetAssetId) {
    return { ok: false, code: 'MISSING_ASSET_ID', reason: '请指定待替换素材与目标素材' }
  }
  if (sourceAssetId === targetAssetId) {
    return { ok: false, code: 'SAME_ASSET', reason: '目标素材不能与原素材相同' }
  }
  const sourceAsset = doc.assets.find(a => a.id === sourceAssetId)
  const targetAsset = doc.assets.find(a => a.id === targetAssetId)
  if (!sourceAsset) return { ok: false, code: 'SOURCE_NOT_FOUND', reason: '找不到原素材' }
  if (!targetAsset) return { ok: false, code: 'TARGET_NOT_FOUND', reason: '找不到目标素材' }

  const refReport = collectAssetReferences(doc, sourceAssetId)
  if (refReport.references.some(r => r.kind === 'xnb_sheet')) {
    return { ok: false, code: 'DRAFT_BINDING', reason: '请先在地图草稿中重新绑定图集' }
  }
  const includeBaselines = Boolean(options.includeBaselines)
  const frameOverrides = isPlainObject(options.frameOverrides) ? options.frameOverrides : {}

  const sourceLayout = summarizeSliceLayout(sourceAsset)
  const targetLayout = summarizeSliceLayout(targetAsset)
  const sourceFrames = Array.isArray(sourceAsset.frames) ? sourceAsset.frames : []
  const targetFrames = Array.isArray(targetAsset.frames) ? targetAsset.frames : []
  const targetById = new Map(targetFrames.map(f => [f.id, f]))

  const dimensionsMatch = sourceLayout.width === targetLayout.width && sourceLayout.height === targetLayout.height
  const frameCountMatch = sourceLayout.frameCount === targetLayout.frameCount
  const sliceLayoutMatch = (
    sourceLayout.cellW === targetLayout.cellW &&
    sourceLayout.cellH === targetLayout.cellH &&
    sourceLayout.cols === targetLayout.cols &&
    sourceLayout.rows === targetLayout.rows &&
    sourceLayout.marginLeft === targetLayout.marginLeft &&
    sourceLayout.marginRight === targetLayout.marginRight &&
    sourceLayout.marginTop === targetLayout.marginTop &&
    sourceLayout.marginBottom === targetLayout.marginBottom &&
    sourceLayout.spacingX === targetLayout.spacingX &&
    sourceLayout.spacingY === targetLayout.spacingY
  )

  const warnings = []
  if (!dimensionsMatch) {
    warnings.push(`尺寸不同：原图 ${sourceLayout.width}×${sourceLayout.height} → 目标 ${targetLayout.width}×${targetLayout.height}`)
  }
  if (!sliceLayoutMatch) {
    warnings.push(
      `切片布局不同：原 ${sourceLayout.cellW ?? '无'}×${sourceLayout.cellH ?? '无'}（${sourceLayout.cols ?? '-'}×${sourceLayout.rows ?? '-'}） → 目标 ${targetLayout.cellW ?? '无'}×${targetLayout.cellH ?? '无'}（${targetLayout.cols ?? '-'}×${targetLayout.rows ?? '-'}）`
    )
  }
  if (!frameCountMatch) {
    warnings.push(`帧数不同：原 ${sourceLayout.frameCount} 帧 → 目标 ${targetLayout.frameCount} 帧`)
  }

  const baselines = Array.isArray(doc.extensions?.baselines) ? doc.extensions.baselines : []
  const preserved = new Set(baselines.filter(b => b?.format === BASELINE_FORMAT).map(b => b.id))
  const shouldReplace = r => r.category !== 'baseline' || (includeBaselines && !preserved.has(r.baselineId))
  const targetRefs = refReport.references.filter(shouldReplace)
  const skippedBaselineRefs = refReport.references.filter(r => !shouldReplace(r))

  // Collect all distinct frameIds referenced by targetRefs
  const usedFrameIds = new Set()
  for (const r of targetRefs) {
    for (const fid of (r.frameIds || [])) {
      if (fid) usedFrameIds.add(fid)
    }
  }

  const frameMapping = []
  const unmappedFrameIds = []
  for (const oldFid of usedFrameIds) {
    const overrideId = frameOverrides[oldFid]
    if (overrideId && targetById.has(overrideId)) {
      frameMapping.push({
        sourceFrameId: oldFid,
        targetFrameId: overrideId,
        strategy: 'manual_override',
        ok: true
      })
      continue
    }
    if (targetById.has(oldFid)) {
      frameMapping.push({
        sourceFrameId: oldFid,
        targetFrameId: oldFid,
        strategy: 'exact_id',
        ok: true
      })
      continue
    }
    const oldFrame = sourceFrames.find(f => f.id === oldFid)
    let matched = null
    if (oldFrame && Number.isInteger(oldFrame.col) && Number.isInteger(oldFrame.row)) {
      matched = targetFrames.find(tf => tf.col === oldFrame.col && tf.row === oldFrame.row) || null
    }
    if (!matched && oldFrame && Number.isInteger(oldFrame.index) && targetFrames[oldFrame.index]) {
      matched = targetFrames[oldFrame.index]
    }
    if (!matched) {
      const oldIdx = sourceFrames.findIndex(f => f.id === oldFid)
      if (oldIdx >= 0 && targetFrames[oldIdx]) matched = targetFrames[oldIdx]
    }

    if (matched) {
      frameMapping.push({
        sourceFrameId: oldFid,
        targetFrameId: matched.id,
        strategy: 'layout_index_rebind',
        ok: true
      })
    } else if (targetAsset.frames === undefined) {
      // Target has no explicit frames array (single-image asset; schema only validates frameId if targetAsset.frames exists)
      frameMapping.push({
        sourceFrameId: oldFid,
        targetFrameId: oldFid,
        strategy: 'target_unframed',
        ok: true
      })
      warnings.push(`目标素材未定义切片帧，帧 ${oldFid} 将按原编号保留引用`)
    } else {
      frameMapping.push({
        sourceFrameId: oldFid,
        targetFrameId: null,
        strategy: 'unmapped',
        ok: false
      })
      unmappedFrameIds.push(oldFid)
    }
  }

  if (unmappedFrameIds.length > 0) {
    warnings.push(`有 ${unmappedFrameIds.length} 个被引用帧在目标素材中无对应帧：${unmappedFrameIds.join('、')}`)
  }
  if (skippedBaselineRefs.length > 0) {
    warnings.push(`保留 ${skippedBaselineRefs.length} 处基准快照引用未改写（基准保持历史原样）`)
  }

  const compatibility = unmappedFrameIds.length > 0
    ? 'incompatible'
    : (dimensionsMatch && sliceLayoutMatch && frameCountMatch ? 'exact_match' : 'compatible_rebind')

  return {
    ok: true,
    sourceAsset: { id: sourceAsset.id, name: sourceAsset.name, layout: sourceLayout },
    targetAsset: { id: targetAsset.id, name: targetAsset.name, layout: targetLayout },
    dimensionsMatch,
    sliceLayoutMatch,
    frameCountMatch,
    compatibility,
    canApply: unmappedFrameIds.length === 0,
    warnings,
    frameMapping,
    unmappedFrameIds,
    affectedReferences: targetRefs,
    skippedBaselineRefs,
    totalAffectedRefs: targetRefs.length
  }
}

/**
 * Atomically applies asset replacement & frame rebinding across maps, characters,
 * and (only if includeBaselines: true) baselines, then validates the resulting v2 document.
 */
export function applyAssetReplacement(doc, sourceAssetId, targetAssetId, options = {}) {
  const preview = previewAssetReplacement(doc, sourceAssetId, targetAssetId, options)
  if (!preview.ok) return preview
  if (preview.unmappedFrameIds.length > 0) {
    return {
      ok: false,
      code: 'UNMAPPED_FRAMES',
      reason: `替换中止：目标素材缺少 ${preview.unmappedFrameIds.length} 个对应帧（${preview.unmappedFrameIds.join('、')}），请先补齐切片或调整目标素材`,
      preview
    }
  }

  const frameMap = new Map(preview.frameMapping.map(m => [m.sourceFrameId, m.targetFrameId]))
  const mapFrameId = fid => (fid && frameMap.has(fid) ? frameMap.get(fid) : fid)
  const includeBaselines = Boolean(options.includeBaselines)

  const next = structuredClone(doc)
  let replacedCells = 0
  let replacedObjects = 0
  let replacedCharacters = 0
  let replacedBaselines = 0

  const rebindMapLike = (m, isBaseline) => {
    if (!isPlainObject(m)) return
    if (Array.isArray(m.layers)) {
      for (const layer of m.layers) {
        if (!isPlainObject(layer) || !Array.isArray(layer.cells)) continue
        for (const cell of layer.cells) {
          if (cell && cell.assetId === sourceAssetId) {
            cell.assetId = targetAssetId
            if (cell.frameId) cell.frameId = mapFrameId(cell.frameId)
            if (isBaseline) replacedBaselines += 1
            else replacedCells += 1
          }
        }
      }
    }
    if (Array.isArray(m.objects)) {
      for (const obj of m.objects) {
        if (obj && obj.spriteAssetId === sourceAssetId) {
          obj.spriteAssetId = targetAssetId
          if (obj.spriteFrameId) obj.spriteFrameId = mapFrameId(obj.spriteFrameId)
          if (isBaseline) replacedBaselines += 1
          else replacedObjects += 1
        }
      }
    }
  }

  if (Array.isArray(next.maps)) {
    for (const m of next.maps) {
      rebindMapLike(m, false)
      if (includeBaselines && isPlainObject(m.baseline)) {
        rebindMapLike(m.baseline, true)
      }
    }
  }

  if (Array.isArray(next.characters)) {
    for (const ch of next.characters) {
      if (!isPlainObject(ch)) continue
      if (ch.portraitId === sourceAssetId) {
        ch.portraitId = targetAssetId
        replacedCharacters += 1
      }
      if (ch.spriteId === sourceAssetId) {
        ch.spriteId = targetAssetId
        replacedCharacters += 1
      }
    }
  }

  if (includeBaselines && Array.isArray(next.extensions?.baselines)) {
    for (const b of next.extensions.baselines) {
      if (!isPlainObject(b) || b.format === BASELINE_FORMAT) continue
      if (Array.isArray(b.assetIds)) {
        b.assetIds = b.assetIds.map(id => {
          if (id === sourceAssetId) {
            replacedBaselines += 1
            return targetAssetId
          }
          return id
        })
      }
      if (isPlainObject(b.map)) rebindMapLike(b.map, true)
      if (Array.isArray(b.maps)) {
        for (const m of b.maps) rebindMapLike(m, true)
      }
      if (Array.isArray(b.characters)) {
        for (const ch of b.characters) {
          if (!isPlainObject(ch)) continue
          if (ch.portraitId === sourceAssetId) { ch.portraitId = targetAssetId; replacedBaselines += 1 }
          if (ch.spriteId === sourceAssetId) { ch.spriteId = targetAssetId; replacedBaselines += 1 }
        }
      }
    }
  }

  const validation = validateDocument(next)
  if (!validation.ok) {
    return {
      ok: false,
      code: 'SCHEMA_VALIDATION_FAILED',
      reason: `替换后工程校验失败：${validation.issues.map(i => `${i.path}(${i.reason})`).join('; ')}`,
      issues: validation.issues,
      preview
    }
  }

  const remaining = collectAssetReferences(next, sourceAssetId)
  return {
    ok: true,
    doc: next,
    preview,
    replacedCells,
    replacedObjects,
    replacedCharacters,
    replacedBaselines,
    remainingReferences: remaining.references
  }
}

/**
 * Lists recoverable trashed assets stored in doc.extensions.trash.
 */
export function listTrashedAssets(doc) {
  if (!doc || doc.format !== DOCUMENT_FORMAT_V2) return []
  return Array.isArray(doc.extensions?.trash) ? doc.extensions.trash.filter(isPlainObject) : []
}

/**
 * Moves an unreferenced asset into recoverable doc.extensions.trash.
 * NEVER permanently deletes binary bytes; refuses if ANY active map/character/baseline reference exists.
 */
export function moveAssetToTrash(doc, assetId, options = {}) {
  if (!doc || doc.format !== DOCUMENT_FORMAT_V2 || !Array.isArray(doc.assets)) {
    return { ok: false, code: 'INVALID_DOCUMENT', reason: '当前工程不是 v2 格式', references: [] }
  }
  const idx = doc.assets.findIndex(a => a.id === assetId)
  if (idx < 0) {
    return { ok: false, code: 'ASSET_NOT_FOUND', reason: '找不到指定素材条目', references: [] }
  }
  const refReport = collectAssetReferences(doc, assetId)
  if (refReport.blockingCount > 0) {
    const samplePaths = refReport.references.slice(0, 4).map(r => r.path).join('、')
    return {
      ok: false,
      code: 'ASSET_STILL_REFERENCED',
      reason: `该素材仍被 ${refReport.blockingCount} 处引用（${samplePaths}），请先移除或替换引用后再移入回收站`,
      references: refReport.references,
      byCategory: refReport.byCategory
    }
  }

  const next = structuredClone(doc)
  const [removed] = next.assets.splice(idx, 1)
  if (!isPlainObject(next.extensions)) next.extensions = {}
  const prevTrash = Array.isArray(next.extensions.trash) ? next.extensions.trash.filter(t => t?.id !== removed.id) : []
  const trashedEntry = {
    ...removed,
    trashedAt: options.trashedAt || new Date().toISOString(),
    originalIndex: idx
  }
  next.extensions.trash = [trashedEntry, ...prevTrash]

  const validation = validateDocument(next)
  if (!validation.ok) {
    return {
      ok: false,
      code: 'SCHEMA_VALIDATION_FAILED',
      reason: '移入回收站后工程校验失败',
      issues: validation.issues,
      references: []
    }
  }

  return {
    ok: true,
    doc: next,
    trashed: trashedEntry,
    references: []
  }
}

/**
 * Restores a trashed asset from doc.extensions.trash back into doc.assets.
 */
export function restoreAssetFromTrash(doc, assetId) {
  if (!doc || doc.format !== DOCUMENT_FORMAT_V2 || !Array.isArray(doc.assets)) {
    return { ok: false, code: 'INVALID_DOCUMENT', reason: '当前工程不是 v2 格式' }
  }
  const trash = listTrashedAssets(doc)
  const idx = trash.findIndex(t => t.id === assetId)
  if (idx < 0) {
    return { ok: false, code: 'TRASH_ITEM_NOT_FOUND', reason: '回收站中找不到该素材' }
  }
  if (doc.assets.some(a => a.id === assetId)) {
    return { ok: false, code: 'DUPLICATE_ASSET_ID', reason: '素材库中已存在同 ID 素材，无法重复还原' }
  }

  const next = structuredClone(doc)
  const [entry] = next.extensions.trash.splice(idx, 1)
  const { trashedAt, originalIndex, ...restoredAsset } = entry
  const insertAt = Number.isInteger(originalIndex) && originalIndex >= 0 && originalIndex <= next.assets.length
    ? originalIndex
    : next.assets.length
  next.assets.splice(insertAt, 0, restoredAsset)

  const validation = validateDocument(next)
  if (!validation.ok) {
    return {
      ok: false,
      code: 'SCHEMA_VALIDATION_FAILED',
      reason: '还原素材后工程校验失败',
      issues: validation.issues
    }
  }

  return {
    ok: true,
    doc: next,
    restored: restoredAsset
  }
}

/**
 * Collects every SHA-256 object hash held by a single v2 document across:
 * active assets, recoverable trash, baselines, and managed non-external sources.
 */
export function collectDocumentHeldHashes(doc, scope = 'current', rev = null) {
  const entries = []
  if (!doc || doc.format !== DOCUMENT_FORMAT_V2) return entries

  const pushHash = (sha256, kind, entityId, label, path) => {
    if (typeof sha256 !== 'string' || !SHA256_RE.test(sha256)) return
    entries.push({
      sha256,
      scope,
      ...(Number.isInteger(rev) ? { rev } : {}),
      kind,
      entityId,
      label,
      path
    })
  }

  // 1) Active assets
  if (Array.isArray(doc.assets)) {
    for (const a of doc.assets) {
      if (!isPlainObject(a)) continue
      const label = a.name ?? a.id
      pushHash(a.sourceHash, 'asset', a.id, label, `assets/${a.id}/sourceHash`)
      if (a.currentHash !== a.sourceHash) {
        pushHash(a.currentHash, 'asset', a.id, label, `assets/${a.id}/currentHash`)
      }
    }
  }

  // 2) Recoverable trash (bytes MUST stay protected so trashed assets can always be restored)
  for (const t of listTrashedAssets(doc)) {
    const label = t.name ?? t.id
    pushHash(t.sourceHash, 'trash', t.id, `回收站「${label}」`, `extensions/trash/${t.id}/sourceHash`)
    if (t.currentHash !== t.sourceHash) {
      pushHash(t.currentHash, 'trash', t.id, `回收站「${label}」`, `extensions/trash/${t.id}/currentHash`)
    }
  }

  // 3) Baselines (bytes held by baselines MUST never be purged)
  const baselines = Array.isArray(doc.extensions?.baselines) ? doc.extensions.baselines : []
  baselines.forEach((b, bi) => {
    if (!isPlainObject(b)) return
    const bid = typeof b.id === 'string' && b.id.trim() ? b.id : `baseline_${bi}`
    const bname = typeof b.name === 'string' && b.name.trim() ? b.name : bid
    if (Array.isArray(b.assets)) {
      for (const ba of b.assets) {
        if (!isPlainObject(ba)) continue
        pushHash(ba.sourceHash, 'baseline', bid, `基准「${bname}」`, `extensions/baselines/${bid}/assets/${ba.id ?? 'asset'}/sourceHash`)
        if (ba.currentHash !== ba.sourceHash) {
          pushHash(ba.currentHash, 'baseline', bid, `基准「${bname}」`, `extensions/baselines/${bid}/assets/${ba.id ?? 'asset'}/currentHash`)
        }
      }
    }
    if (Array.isArray(b.assetHashes)) {
      for (const h of b.assetHashes) {
        pushHash(h, 'baseline', bid, `基准「${bname}」`, `extensions/baselines/${bid}/assetHashes`)
      }
    }
  })

  // 4) Non-external managed text sources
  if (Array.isArray(doc.sources)) {
    for (const s of sourceRevisions(doc.sources)) {
      if (!isPlainObject(s)) continue
      if (s.storage === 'external' || s.externalOnly === true) continue
      pushHash(s.hash, 'source', s.id, `源文件「${s.title ?? s.id}」`, `sources/${s.id}/hash`)
    }
  }

  return entries
}

/**
 * Pure object retention & unused sprite sheet scanner (replaces legacy findUnusedSpriteSheets).
 * Enforces:
 * - History, baselines, trash, draft, and active export tasks all retain their object bytes.
 * - Whenever scanComplete is false (e.g., damaged history version, missing draft check, or
 *   unknown export jobs), permanentCleanupEnabled is strictly false.
 */
export function findUnusedSpriteSheets({
  diskHashes = [],
  historyDocs = [],
  draftDoc = null,
  activeExportHashes = [],
  scanComplete = true,
  incompleteReasons = []
} = {}) {
  const heldByHash = new Map()
  const recordHolder = entry => {
    if (!entry || typeof entry.sha256 !== 'string' || !SHA256_RE.test(entry.sha256)) return
    if (!heldByHash.has(entry.sha256)) heldByHash.set(entry.sha256, [])
    heldByHash.get(entry.sha256).push(entry)
  }

  for (const h of historyDocs) {
    if (!h || !h.doc) continue
    const entries = collectDocumentHeldHashes(h.doc, 'history', h.rev)
    for (const e of entries) recordHolder(e)
  }

  if (draftDoc) {
    const entries = collectDocumentHeldHashes(draftDoc, 'draft', null)
    for (const e of entries) recordHolder(e)
  }

  for (const raw of activeExportHashes) {
    const sha256 = typeof raw === 'string' ? raw : raw?.sha256
    const jobId = typeof raw === 'object' && raw?.jobId ? raw.jobId : 'export'
    if (typeof sha256 === 'string' && SHA256_RE.test(sha256)) {
      recordHolder({
        sha256,
        scope: 'export_task',
        kind: 'export_task',
        entityId: jobId,
        label: `导出任务(${jobId})`,
        path: `exportJobs/${jobId}`
      })
    }
  }

  const normalizedDisk = Array.from(new Set(diskHashes.filter(h => typeof h === 'string' && SHA256_RE.test(h)))).sort()
  const unusedHashes = normalizedDisk.filter(h => !heldByHash.has(h))
  const isComplete = Boolean(scanComplete) && incompleteReasons.length === 0
  const permanentCleanupEnabled = isComplete

  return {
    diskHashes: normalizedDisk,
    heldHashes: Array.from(heldByHash.keys()).sort(),
    heldByHash: Object.fromEntries(heldByHash.entries()),
    unusedHashes,
    scanComplete: isComplete,
    permanentCleanupEnabled,
    incompleteReasons: [...incompleteReasons],
    permanentCleanupReason: permanentCleanupEnabled
      ? '扫描范围完整（已覆盖全部历史版本、基准、回收站、当前草稿与导出任务）'
      : `扫描范围不全，已关闭永久清理：${incompleteReasons.join('；') || '存在未扫描作用域'}`
  }
}

export const RELEASE_ENTITY_KIND_LABELS = Object.freeze({
  asset: '素材',
  map: '地图',
  character: '人物',
  event: '事件'
})

/**
 * Looks up an entity (`asset` | `map` | `character` | `event`) by immutable ID in a v2 document.
 */
export function describeEntityNode(doc, kind, id) {
  if (!doc || doc.format !== DOCUMENT_FORMAT_V2 || !id) {
    return { kind, id: String(id ?? ''), name: String(id ?? ''), exists: false, entity: null, trashed: false }
  }
  if (kind === 'asset') {
    const entity = (doc.assets ?? []).find(a => a && a.id === id) || null
    const trashed = !entity && listTrashedAssets(doc).some(t => t && t.id === id)
    return { kind, id, name: entity?.name ?? id, exists: Boolean(entity), entity, trashed }
  }
  if (kind === 'map') {
    const entity = (doc.maps ?? []).find(m => m && m.id === id) || null
    return { kind, id, name: entity?.name ?? id, exists: Boolean(entity), entity, trashed: false }
  }
  if (kind === 'character') {
    const entity = (doc.characters ?? []).find(c => c && c.id === id) || null
    return { kind, id, name: entity?.name ?? id, exists: Boolean(entity), entity, trashed: false }
  }
  if (kind === 'event') {
    const entity = (doc.events ?? []).find(e => e && e.id === id) || null
    return { kind, id, name: entity?.title ?? id, exists: Boolean(entity), entity, trashed: false }
  }
  return { kind, id: String(id), name: String(id), exists: false, entity: null, trashed: false }
}

/**
 * Extracts direct outgoing strong-reference edges from a single v2 entity by immutable ID.
 * Used by `src/export/plan.js` (R01) to compute transitive closure with visited deduplication
 * and root-to-missing dependency paths.
 */
export function extractDirectStrongRefs(doc, kind, entity, options = {}) {
  const edges = []
  if (!doc || doc.format !== DOCUMENT_FORMAT_V2 || !isPlainObject(entity)) return edges

  const includeCharacterAssets = options.includeCharacterAssets !== false
  const includeScheduleMaps = Boolean(options.includeScheduleMaps)
  const includeRelatedCharacters = Boolean(options.includeRelatedCharacters)

  if (kind === 'event') {
    for (const [idx, cid] of (Array.isArray(entity.participants) ? entity.participants : []).entries()) {
      if (typeof cid === 'string' && cid.trim()) {
        edges.push({
          toKind: 'character',
          toId: cid.trim(),
          relation: 'event_participant',
          label: '参与人物',
          field: `participants[${idx}]`
        })
      }
    }
    if (typeof entity.mapId === 'string' && entity.mapId.trim()) {
      edges.push({
        toKind: 'map',
        toId: entity.mapId.trim(),
        relation: 'event_map',
        label: '发生地图',
        field: 'mapId'
      })
    }
    if (entity.time?.type === 'relative' && typeof entity.time.anchorId === 'string' && entity.time.anchorId.trim()) {
      edges.push({
        toKind: 'event',
        toId: entity.time.anchorId.trim(),
        relation: 'event_time_anchor',
        label: '相对时间锚点',
        field: 'time.anchorId'
      })
    }
    if (entity.kind === 'planned') {
      if (entity.trigger?.mode === 'anchored' && typeof entity.trigger.anchorEventId === 'string' && entity.trigger.anchorEventId.trim()) {
        edges.push({
          toKind: 'event',
          toId: entity.trigger.anchorEventId.trim(),
          relation: 'planned_trigger_anchor',
          label: '触发锚点事件',
          field: 'trigger.anchorEventId'
        })
      }
      for (const [idx, cond] of (Array.isArray(entity.trigger?.conditions) ? entity.trigger.conditions : []).entries()) {
        if (!isPlainObject(cond) || typeof cond.targetId !== 'string' || !cond.targetId.trim()) continue
        if (cond.kind === 'event_done') {
          edges.push({
            toKind: 'event',
            toId: cond.targetId.trim(),
            relation: 'planned_condition_event',
            label: '前置完成事件',
            field: `trigger.conditions[${idx}].targetId`
          })
        } else if (cond.kind === 'affinity') {
          edges.push({
            toKind: 'character',
            toId: cond.targetId.trim(),
            relation: 'planned_condition_character',
            label: '条件好感人物',
            field: `trigger.conditions[${idx}].targetId`
          })
        }
      }
      if (isPlainObject(entity.foreshadow) && entity.foreshadow.enabled !== false) {
        if (typeof entity.foreshadow.speakerId === 'string' && entity.foreshadow.speakerId.trim()) {
          edges.push({
            toKind: 'character',
            toId: entity.foreshadow.speakerId.trim(),
            relation: 'planned_foreshadow_speaker',
            label: '伏笔说话人',
            field: 'foreshadow.speakerId'
          })
        }
        if (typeof entity.foreshadow.mapId === 'string' && entity.foreshadow.mapId.trim()) {
          edges.push({
            toKind: 'map',
            toId: entity.foreshadow.mapId.trim(),
            relation: 'planned_foreshadow_map',
            label: '伏笔地点地图',
            field: 'foreshadow.mapId'
          })
        }
      }
      for (const [idx, ovr] of (Array.isArray(entity.overrides) ? entity.overrides : []).entries()) {
        if (!isPlainObject(ovr)) continue
        if (typeof ovr.characterId === 'string' && ovr.characterId.trim()) {
          edges.push({
            toKind: 'character',
            toId: ovr.characterId.trim(),
            relation: 'planned_override_character',
            label: '日程覆盖人物',
            field: `overrides[${idx}].characterId`
          })
        }
        if (typeof ovr.mapId === 'string' && ovr.mapId.trim()) {
          edges.push({
            toKind: 'map',
            toId: ovr.mapId.trim(),
            relation: 'planned_override_map',
            label: '日程覆盖地图',
            field: `overrides[${idx}].mapId`,
            anchorId: typeof ovr.anchorId === 'string' && ovr.anchorId.trim() ? ovr.anchorId.trim() : null
          })
        }
      }
      if (isPlainObject(entity.aftermath)) {
        for (const [idx, aff] of (Array.isArray(entity.aftermath.affinityChanges) ? entity.aftermath.affinityChanges : []).entries()) {
          if (isPlainObject(aff) && typeof aff.characterId === 'string' && aff.characterId.trim()) {
            edges.push({
              toKind: 'character',
              toId: aff.characterId.trim(),
              relation: 'planned_aftermath_affinity',
              label: '事后好感人物',
              field: `aftermath.affinityChanges[${idx}].characterId`
            })
          }
        }
        for (const [idx, rel] of (Array.isArray(entity.aftermath.relationshipChanges) ? entity.aftermath.relationshipChanges : []).entries()) {
          if (!isPlainObject(rel)) continue
          if (typeof rel.fromId === 'string' && rel.fromId.trim()) {
            edges.push({
              toKind: 'character',
              toId: rel.fromId.trim(),
              relation: 'planned_aftermath_rel_from',
              label: '事后关系来源人物',
              field: `aftermath.relationshipChanges[${idx}].fromId`
            })
          }
          if (typeof rel.targetId === 'string' && rel.targetId.trim()) {
            edges.push({
              toKind: 'character',
              toId: rel.targetId.trim(),
              relation: 'planned_aftermath_rel_target',
              label: '事后关系目标人物',
              field: `aftermath.relationshipChanges[${idx}].targetId`
            })
          }
        }
      }
    }
    return edges
  }

  if (kind === 'character') {
    if (includeCharacterAssets) {
      if (typeof entity.portraitId === 'string' && entity.portraitId.trim()) {
        edges.push({
          toKind: 'asset',
          toId: entity.portraitId.trim(),
          relation: 'character_portrait',
          label: '头像立绘',
          field: 'portraitId'
        })
      }
      if (typeof entity.spriteId === 'string' && entity.spriteId.trim()) {
        edges.push({
          toKind: 'asset',
          toId: entity.spriteId.trim(),
          relation: 'character_sprite',
          label: '行走图精灵',
          field: 'spriteId',
          spriteDirection: typeof entity.spriteDirection === 'string' && entity.spriteDirection.trim() ? entity.spriteDirection.trim() : null
        })
      }
    }
    if (includeScheduleMaps) {
      for (const [idx, item] of (Array.isArray(entity.schedule) ? entity.schedule : []).entries()) {
        if (isPlainObject(item) && typeof item.mapId === 'string' && item.mapId.trim()) {
          edges.push({
            toKind: 'map',
            toId: item.mapId.trim(),
            relation: 'character_schedule_map',
            label: '日程地点地图',
            field: `schedule[${idx}].mapId`,
            anchorId: typeof item.anchorId === 'string' && item.anchorId.trim() ? item.anchorId.trim() : null
          })
        }
      }
    }
    if (includeRelatedCharacters) {
      for (const [idx, rel] of (Array.isArray(entity.relationships) ? entity.relationships : []).entries()) {
        if (isPlainObject(rel) && typeof rel.targetId === 'string' && rel.targetId.trim()) {
          edges.push({
            toKind: 'character',
            toId: rel.targetId.trim(),
            relation: 'character_relationship',
            label: '关联人物',
            field: `relationships[${idx}].targetId`
          })
        }
      }
    }
    return edges
  }

  if (kind === 'map') {
    const width = Number.isInteger(entity.width) && entity.width > 0 ? entity.width : 1
    // Aggregate unique (assetId) per map while preserving first cell coordinate and all referenced frameIds
    const layerAssets = new Map() // assetId -> { layerId, layerName, x, y, frameIds: Set }
    for (const layer of (Array.isArray(entity.layers) ? entity.layers : [])) {
      if (!isPlainObject(layer) || !Array.isArray(layer.cells)) continue
      for (let ci = 0; ci < layer.cells.length; ci++) {
        const cell = layer.cells[ci]
        if (!cell || typeof cell.assetId !== 'string' || !cell.assetId.trim()) continue
        const aid = cell.assetId.trim()
        if (!layerAssets.has(aid)) {
          layerAssets.set(aid, {
            layerId: layer.id ?? 'layer',
            layerName: layer.name ?? layer.id ?? 'layer',
            x: ci % width,
            y: Math.floor(ci / width),
            frameIds: new Set()
          })
        }
        if (typeof cell.frameId === 'string' && cell.frameId.trim()) {
          layerAssets.get(aid).frameIds.add(cell.frameId.trim())
        }
      }
    }
    for (const [aid, info] of layerAssets.entries()) {
      edges.push({
        toKind: 'asset',
        toId: aid,
        relation: 'map_layer_tileset',
        label: `图层图集(${info.layerName})`,
        field: `layers/${info.layerId}/cells(${info.x},${info.y})`,
        frameIds: [...info.frameIds]
      })
    }

    for (const obj of (Array.isArray(entity.objects) ? entity.objects : [])) {
      if (!isPlainObject(obj)) continue
      const oid = obj.id ?? 'object'
      if (typeof obj.spriteAssetId === 'string' && obj.spriteAssetId.trim()) {
        edges.push({
          toKind: 'asset',
          toId: obj.spriteAssetId.trim(),
          relation: 'map_object_sprite',
          label: `场景对象贴图(${oid})`,
          field: `objects/${oid}/spriteAssetId`,
          frameIds: typeof obj.spriteFrameId === 'string' && obj.spriteFrameId.trim() ? [obj.spriteFrameId.trim()] : []
        })
      }
      if (typeof obj.characterId === 'string' && obj.characterId.trim()) {
        edges.push({
          toKind: 'character',
          toId: obj.characterId.trim(),
          relation: 'map_object_character',
          label: `场景人物(${oid})`,
          field: `objects/${oid}/characterId`
        })
      }
      if (obj.kind === 'door' && typeof obj.targetMapId === 'string' && obj.targetMapId.trim()) {
        edges.push({
          toKind: 'map',
          toId: obj.targetMapId.trim(),
          relation: 'map_door',
          label: `传送门(${oid})`,
          field: `objects/${oid}/targetMapId`,
          doorObject: obj
        })
      }
    }
    return edges
  }

  return edges
}

