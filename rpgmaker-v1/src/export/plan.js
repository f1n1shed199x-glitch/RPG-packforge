// Release Dependency Planner, Volume Estimator & Revision Lock (R01)
// Pure ESM compatible with both Node.js and native browser ES modules.
//
// Core R01 guarantees (工单/R01.md & 01_共享约定.md Sections B, C, D, E):
// 1. Starts from any selected assets, maps, characters, events, or combination and traverses
//    strong references by immutable ID until fixed point using a `visited` set (cycles such as
//    bidirectional doors are expanded at most ONCE).
// 2. Separates user-selected roots from auto-included items (with root-to-item pull reasons),
//    estimates output volume per category/file, surfaces optional toggles, and traces exact
//    root-to-missing paths when any dependency (e.g. deleted tileset or missing PNG bytes) breaks.
// 3. Always excludes `sources` (原文), secrets/keys (密钥), `history` (历史版本), and private
//    editor notes/metadata by default.
// 4. Locks the revision (`projectId`, `rev`, `editSeq`, `docHash`) at plan creation time; any
//    subsequent edit invalidates the old plan and forces regeneration before building a pack.

import { DOCUMENT_FORMAT_V2 } from '../core/schema.js'
import { sha256Hex } from '../core/hash.js'
import {
  RELEASE_ENTITY_KIND_LABELS,
  describeEntityNode,
  extractDirectStrongRefs
} from '../core/references.js'
import { doorError } from '../map/entities.js'
import { readWalkAnimationFromAsset } from '../pixel/frames.js'
import { evaluateTimelineRules } from '../timeline/rules.js'
import {
  RELEASE_PACK_FORMAT,
  buildAssetReleasePackPlan,
  createAssetReleaseZip,
  sanitizePackSegment
} from './assets.js'
import { publicCharacterRecord } from './characters.js'
import { publicMap } from './maps.js'
import { publicEventRecord } from './timeline.js'

const textEncoder = new TextEncoder()
const ENTITY_KINDS = ['event', 'character', 'map', 'asset']
let planSeqCounter = 0

export const DEFAULT_EXCLUDED_CATEGORIES = Object.freeze([
  Object.freeze({ id: 'sources', label: '原文库与证据摘录 (sources / evidence)', reason: '默认排除，绝不随发行包泄露原稿' }),
  Object.freeze({ id: 'secrets', label: '密钥与环境变量 (API keys / secrets)', reason: '密钥仅留存服务端环境，永不进入工程或发行包' }),
  Object.freeze({ id: 'history', label: '工程历史版本与基准 (history / baselines / trash)', reason: '仅发行当前锁定修订的公开快照' }),
  Object.freeze({ id: 'private_notes', label: '编辑者私有备注与工作流状态 (characterNotes / lockedFields / candidates / jobs)', reason: '仅经公开字段白名单输出' })
])

export const RELEASE_PLAN_OPTION_DEFS = Object.freeze([
  Object.freeze({ key: 'includeCharacterAssets', label: '携带人物头像与行走图 PNG', defaultValue: true }),
  Object.freeze({ key: 'includeAnimations', label: '包含行走动画方向与帧时长', defaultValue: true }),
  Object.freeze({ key: 'includeSingleFrames', label: '额外导出独立单帧 PNG (assets/frames/)', defaultValue: false }),
  Object.freeze({ key: 'includeScheduleMaps', label: '按人物日程自动带入日程地点地图', defaultValue: false }),
  Object.freeze({ key: 'includeRelatedCharacters', label: '按人物关系自动带入关联人物', defaultValue: false }),
  Object.freeze({ key: 'includeHiddenSecret', label: '包含人物隐秘字段 hiddenSecret（默认关闭）', defaultValue: false })
])

function asciiCompare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

function nodeKey(kind, id) {
  return `${kind}:${id}`
}

function canonicalStringify(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return '[' + value.map(canonicalStringify).join(',') + ']'
  }
  const keys = Object.keys(value).sort(asciiCompare)
  const parts = []
  for (const k of keys) {
    if (value[k] === undefined) continue
    parts.push(JSON.stringify(k) + ':' + canonicalStringify(value[k]))
  }
  return '{' + parts.join(',') + '}'
}

/**
 * Computes a deterministic SHA-256 fingerprint of a v2 document for revision locking.
 */
export function computeDocFingerprint(doc) {
  return sha256Hex(textEncoder.encode(canonicalStringify(doc ?? null)))
}

function formatStepLabel(step) {
  const kindLabel = RELEASE_ENTITY_KIND_LABELS[step.kind] ?? step.kind
  if (step.missing) {
    const tag = step.trashed ? '已入回收站/缺失' : '缺失'
    return `${tag}${kindLabel}(${step.id})`
  }
  const namePart = step.name && step.name !== step.id ? `「${step.name}」` : ''
  return `${kindLabel}${namePart}(${step.id})`
}

/**
 * Formats a dependency chain array into a readable arrow path string.
 */
export function formatDependencyPath(steps) {
  if (!Array.isArray(steps) || steps.length === 0) return ''
  let out = formatStepLabel(steps[0])
  for (let i = 1; i < steps.length; i++) {
    const s = steps[i]
    const viaText = s.field ? ` --[${s.field}]--> ` : ' → '
    out += viaText + formatStepLabel(s)
  }
  return out
}

function lookupByteSource(mapOrObj, asset) {
  if (!mapOrObj || !asset) return null
  if (mapOrObj instanceof Map) {
    if (mapOrObj.has(asset.id)) return mapOrObj.get(asset.id)
    if (asset.currentHash && mapOrObj.has(asset.currentHash)) return mapOrObj.get(asset.currentHash)
    return null
  }
  if (typeof mapOrObj === 'object') {
    if (Object.prototype.hasOwnProperty.call(mapOrObj, asset.id)) return mapOrObj[asset.id]
    if (asset.currentHash && Object.prototype.hasOwnProperty.call(mapOrObj, asset.currentHash)) {
      return mapOrObj[asset.currentHash]
    }
  }
  return null
}

function hasByteSourceKey(mapOrObj, asset) {
  if (!mapOrObj || !asset) return false
  if (mapOrObj instanceof Map) {
    return mapOrObj.has(asset.id) || (Boolean(asset.currentHash) && mapOrObj.has(asset.currentHash))
  }
  if (typeof mapOrObj === 'object') {
    return Object.prototype.hasOwnProperty.call(mapOrObj, asset.id) ||
      (Boolean(asset.currentHash) && Object.prototype.hasOwnProperty.call(mapOrObj, asset.currentHash))
  }
  return false
}

function normalizeSelection(selection = {}) {
  const uniq = arr => Array.isArray(arr)
    ? [...new Set(arr.filter(id => typeof id === 'string' && id.trim()).map(id => id.trim()))]
    : []
  return {
    assetIds: uniq(selection.assetIds),
    mapIds: uniq(selection.mapIds),
    characterIds: uniq(selection.characterIds),
    eventIds: uniq(selection.eventIds)
  }
}

function normalizeOptions(doc, options = {}) {
  return {
    packName: String(options.packName ?? doc?.name ?? '未命名发行包').trim(),
    includeCharacterAssets: options.includeCharacterAssets !== false,
    includeAnimations: options.includeAnimations !== false,
    includeSingleFrames: Boolean(options.includeSingleFrames),
    includeScheduleMaps: Boolean(options.includeScheduleMaps),
    includeRelatedCharacters: Boolean(options.includeRelatedCharacters),
    includeHiddenSecret: Boolean(options.includeHiddenSecret)
  }
}

/**
 * Computes a complete release dependency plan from any selection of assets, maps, characters,
 * and/or events, locking the current document revision (`projectId`, `rev`, `editSeq`, `docHash`).
 */
export function computeReleasePlan(doc, params = {}) {
  const selection = normalizeSelection(params.selection)
  const options = normalizeOptions(doc, params.options)
  const lockInput = params.revisionLock && typeof params.revisionLock === 'object' ? params.revisionLock : {}
  const assetBytesById = params.assetBytesById ?? null
  const assetSizesById = params.assetSizesById ?? null
  const missingAssetByteIds = new Set(Array.isArray(params.missingAssetByteIds) ? params.missingAssetByteIds : [])

  planSeqCounter += 1
  const lock = Object.freeze({
    planId: `rplan_${planSeqCounter}_${Date.now().toString(36)}`,
    projectId: lockInput.projectId ?? null,
    rev: Number.isInteger(lockInput.rev) ? lockInput.rev : 0,
    editSeq: Number.isInteger(lockInput.editSeq) ? lockInput.editSeq : 0,
    dirty: Boolean(lockInput.dirty),
    docHash: typeof lockInput.docHash === 'string' && lockInput.docHash.length === 64
      ? lockInput.docHash
      : computeDocFingerprint(doc),
    createdAt: new Date().toISOString()
  })

  if (!doc || doc.format !== DOCUMENT_FORMAT_V2) {
    return {
      ok: false,
      canBuild: false,
      code: 'INVALID_DOCUMENT',
      reason: '当前工程不是 v2 格式，无法计算发行依赖计划',
      lock,
      selection,
      options,
      excludedDefaults: DEFAULT_EXCLUDED_CATEGORIES,
      selected: [],
      autoIncluded: [],
      resolved: { assets: [], maps: [], characters: [], events: [] },
      traversal: { visitedKeys: [], visitCounts: {}, cycleEdges: [], edgeCount: 0 },
      missingDependencies: [],
      blockingIssues: [{ code: 'INVALID_DOCUMENT', reason: '当前工程不是 v2 格式' }],
      warnings: [],
      volume: {
        totalBytes: 0,
        exactBytes: 0,
        estimatedBytes: 0,
        hasUnknownSizes: false,
        byCategory: { assets: 0, maps: 0, characters: 0, events: 0, manifest: 0 },
        files: []
      }
    }
  }

  const missingDependencies = []
  const blockingIssues = []
  const warnings = []

  const totalSelectedCount =
    selection.eventIds.length +
    selection.characterIds.length +
    selection.mapIds.length +
    selection.assetIds.length

  if (!options.packName) {
    blockingIssues.push({
      code: 'EMPTY_PACK_NAME',
      field: 'packName',
      reason: '发行包名称不能为空'
    })
  }

  const visited = new Set()
  const visitCounts = new Map()
  const originByKey = new Map() // key -> 'selected' | 'auto'
  const parentByKey = new Map() // key -> { fromKey, relation, label, field } | null
  const nodeMetaByKey = new Map() // key -> { kind, id, name, entity }
  const cycleEdges = []
  const queue = []
  let edgeCount = 0

  const reconstructPath = (fromKey, tailStep = null) => {
    const chain = []
    let cursor = fromKey
    const guard = new Set()
    while (cursor && !guard.has(cursor)) {
      guard.add(cursor)
      const meta = nodeMetaByKey.get(cursor)
      const edge = parentByKey.get(cursor)
      chain.unshift({
        kind: meta?.kind ?? cursor.split(':')[0],
        id: meta?.id ?? cursor.slice(cursor.indexOf(':') + 1),
        name: meta?.name ?? cursor,
        via: edge?.relation ?? null,
        label: edge?.label ?? null,
        field: edge?.field ?? null,
        missing: false
      })
      cursor = edge?.fromKey ?? null
    }
    if (tailStep) chain.push(tailStep)
    return chain
  }

  const enqueueRoot = (kind, id) => {
    const key = nodeKey(kind, id)
    if (visited.has(key)) return
    const info = describeEntityNode(doc, kind, id)
    if (!info.exists) {
      const tail = {
        kind,
        id,
        name: id,
        missing: true,
        trashed: info.trashed,
        via: 'selection',
        field: 'selection'
      }
      const path = [tail]
      missingDependencies.push({
        code: `MISSING_${kind.toUpperCase()}`,
        missingKind: kind,
        missingId: id,
        trashed: info.trashed,
        path,
        pathText: formatDependencyPath(path),
        reason: `选中的${RELEASE_ENTITY_KIND_LABELS[kind]}(${id})不存在${info.trashed ? '（已移入回收站）' : ''}`
      })
      return
    }
    visited.add(key)
    originByKey.set(key, 'selected')
    parentByKey.set(key, null)
    nodeMetaByKey.set(key, info)
    queue.push(key)
  }

  // Deterministic root order: events -> characters -> maps -> assets
  for (const id of selection.eventIds) enqueueRoot('event', id)
  for (const id of selection.characterIds) enqueueRoot('character', id)
  for (const id of selection.mapIds) enqueueRoot('map', id)
  for (const id of selection.assetIds) enqueueRoot('asset', id)

  const missingDedupe = new Set()
  const pushMissing = item => {
    const sig = `${item.code}|${item.missingKind}|${item.missingId}|${item.pathText}`
    if (missingDedupe.has(sig)) return
    missingDedupe.add(sig)
    missingDependencies.push(item)
  }

  // Breadth-first strong-reference expansion; every visited entity is expanded AT MOST ONCE
  while (queue.length > 0) {
    const currentKey = queue.shift()
    const current = nodeMetaByKey.get(currentKey)
    if (!current || !current.entity) continue

    visitCounts.set(currentKey, (visitCounts.get(currentKey) ?? 0) + 1)

    const edges = extractDirectStrongRefs(doc, current.kind, current.entity, {
      includeCharacterAssets: options.includeCharacterAssets,
      includeScheduleMaps: options.includeScheduleMaps,
      includeRelatedCharacters: options.includeRelatedCharacters
    })

    for (const edge of edges) {
      edgeCount += 1
      const targetKey = nodeKey(edge.toKind, edge.toId)
      const targetInfo = describeEntityNode(doc, edge.toKind, edge.toId)

      if (!targetInfo.exists) {
        const tail = {
          kind: edge.toKind,
          id: edge.toId,
          name: edge.toId,
          missing: true,
          trashed: targetInfo.trashed,
          via: edge.relation,
          label: edge.label,
          field: edge.field
        }
        const path = reconstructPath(currentKey, tail)
        const pathText = formatDependencyPath(path)
        pushMissing({
          code: `MISSING_${edge.toKind.toUpperCase()}`,
          missingKind: edge.toKind,
          missingId: edge.toId,
          trashed: targetInfo.trashed,
          fromKind: current.kind,
          fromId: current.id,
          relation: edge.relation,
          field: edge.field,
          path,
          pathText,
          reason: `缺少依赖${RELEASE_ENTITY_KIND_LABELS[edge.toKind]}(${edge.toId})${targetInfo.trashed ? '（已移入回收站）' : ''}：${pathText}`
        })
        continue
      }

      // Edge-specific structural integrity checks on existing target
      if (edge.relation === 'map_door' && edge.doorObject) {
        const dErr = doorError(doc, edge.doorObject)
        if (dErr) {
          const tail = {
            kind: 'map',
            id: targetInfo.id,
            name: targetInfo.name,
            missing: false,
            via: edge.relation,
            label: edge.label,
            field: edge.field
          }
          const path = reconstructPath(currentKey, tail)
          const pathText = formatDependencyPath(path)
          blockingIssues.push({
            code: 'INVALID_DOOR',
            entityKind: 'map',
            entityId: current.id,
            field: edge.field,
            path,
            pathText,
            reason: `传送门 ${edge.doorObject.id} 落点无效或被阻挡（${dErr}）：${pathText}`
          })
        }
      }

      if (edge.toKind === 'asset' && Array.isArray(edge.frameIds) && edge.frameIds.length > 0) {
        const targetFrames = targetInfo.entity.frames
        if (Array.isArray(targetFrames)) {
          const frameSet = new Set(targetFrames.map(f => f?.id).filter(Boolean))
          for (const fid of edge.frameIds) {
            if (!frameSet.has(fid)) {
              const path = reconstructPath(currentKey, {
                kind: 'asset',
                id: targetInfo.id,
                name: targetInfo.name,
                missing: false,
                via: edge.relation,
                field: edge.field
              })
              path.push({
                kind: 'frame',
                id: fid,
                name: fid,
                missing: true,
                via: 'asset_frame',
                field: `frames/${fid}`
              })
              const pathText = formatDependencyPath(path)
              pushMissing({
                code: 'MISSING_FRAME',
                missingKind: 'frame',
                missingId: fid,
                assetId: targetInfo.id,
                fromKind: current.kind,
                fromId: current.id,
                field: edge.field,
                path,
                pathText,
                reason: `图集「${targetInfo.name}」(${targetInfo.id}) 缺少被引用帧 ${fid}：${pathText}`
              })
            }
          }
        }
      }

      if (options.includeAnimations && edge.relation === 'character_sprite' && edge.spriteDirection) {
        const walkInfo = readWalkAnimationFromAsset(targetInfo.entity)
        if (!walkInfo.presentDirections.includes(edge.spriteDirection)) {
          const path = reconstructPath(currentKey, {
            kind: 'asset',
            id: targetInfo.id,
            name: targetInfo.name,
            missing: false,
            via: edge.relation,
            field: edge.field
          })
          const pathText = formatDependencyPath(path)
          blockingIssues.push({
            code: 'MISSING_SPRITE_DIRECTION',
            entityKind: 'character',
            entityId: current.id,
            field: 'spriteDirection',
            path,
            pathText,
            reason: `人物「${current.name}」设定方向 ${edge.spriteDirection} 在精灵「${targetInfo.name}」中无对应帧：${pathText}`
          })
        }
      }

      if (edge.toKind === 'map' && edge.anchorId) {
        const anchors = (targetInfo.entity.objects ?? []).filter(o => o && o.kind === 'anchor').map(o => o.id)
        if (!anchors.includes(edge.anchorId)) {
          const path = reconstructPath(currentKey, {
            kind: 'map',
            id: targetInfo.id,
            name: targetInfo.name,
            missing: false,
            via: edge.relation,
            field: edge.field
          })
          path.push({
            kind: 'anchor',
            id: edge.anchorId,
            name: edge.anchorId,
            missing: true,
            via: 'map_anchor',
            field: `objects/${edge.anchorId}`
          })
          const pathText = formatDependencyPath(path)
          pushMissing({
            code: 'MISSING_MAP_ANCHOR',
            missingKind: 'anchor',
            missingId: edge.anchorId,
            mapId: targetInfo.id,
            fromKind: current.kind,
            fromId: current.id,
            field: edge.field,
            path,
            pathText,
            reason: `地图「${targetInfo.name}」(${targetInfo.id}) 缺少锚点 ${edge.anchorId}：${pathText}`
          })
        }
      }

      if (visited.has(targetKey)) {
        // Already visited (e.g. bidirectional door B -> A, shared tileset, or shared character): NEVER re-enqueue!
        cycleEdges.push({
          from: currentKey,
          to: targetKey,
          relation: edge.relation,
          field: edge.field
        })
        continue
      }

      visited.add(targetKey)
      originByKey.set(targetKey, 'auto')
      parentByKey.set(targetKey, {
        fromKey: currentKey,
        relation: edge.relation,
        label: edge.label,
        field: edge.field
      })
      nodeMetaByKey.set(targetKey, targetInfo)
      queue.push(targetKey)
    }
  }

  // Collect resolved entities preserving deterministic document order
  const includedIdsByKind = {
    asset: new Set(),
    map: new Set(),
    character: new Set(),
    event: new Set()
  }
  for (const key of visited) {
    const meta = nodeMetaByKey.get(key)
    if (meta && includedIdsByKind[meta.kind]) {
      includedIdsByKind[meta.kind].add(meta.id)
    }
  }

  const resolvedAssets = (doc.assets ?? []).filter(a => includedIdsByKind.asset.has(a.id))
  const resolvedMaps = (doc.maps ?? []).filter(m => includedIdsByKind.map.has(m.id))
  const resolvedCharacters = (doc.characters ?? []).filter(c => includedIdsByKind.character.has(c.id))
  const resolvedEvents = (doc.events ?? []).filter(e => includedIdsByKind.event.has(e.id))

  // Check asset binary availability when caller provided assetBytesById or missingAssetByteIds
  for (const asset of resolvedAssets) {
    const key = nodeKey('asset', asset.id)
    const explicitMissing = missingAssetByteIds.has(asset.id) || (asset.currentHash && missingAssetByteIds.has(asset.currentHash))
    const bytesChecked = assetBytesById !== null
    const rawBytes = bytesChecked ? lookupByteSource(assetBytesById, asset) : null
    const missingBytes = explicitMissing || (bytesChecked && (!rawBytes || rawBytes.byteLength === 0))
    if (missingBytes) {
      const path = reconstructPath(key, {
        kind: 'object',
        id: asset.currentHash || asset.id,
        name: `objects/${asset.currentHash || asset.id}`,
        missing: true,
        via: 'asset_bytes',
        field: 'currentHash'
      })
      const pathText = formatDependencyPath(path)
      pushMissing({
        code: 'MISSING_ASSET_BYTES',
        missingKind: 'asset_bytes',
        missingId: asset.id,
        sha256: asset.currentHash ?? null,
        path,
        pathText,
        reason: `素材「${asset.name}」(${asset.id}) 缺少 PNG 字节文件：${pathText}`
      })
    }
  }

  // Check unresolved XNB drafts referencing any included map
  for (const draft of (doc.extensions?.xnbDrafts ?? [])) {
    if (!draft?.map?.id || !includedIdsByKind.map.has(draft.map.id)) continue
    const unresolved = (draft.bindings ?? []).filter(b => !b.assetId)
    if (unresolved.length > 0) {
      blockingIssues.push({
        code: 'UNRESOLVED_XNB_SHEETS',
        entityKind: 'map',
        entityId: draft.map.id,
        field: 'extensions.xnbDrafts',
        reason: `地图「${draft.map.name ?? draft.map.id}」仍有 ${unresolved.length} 张未绑定的 XNB 图集草稿`
      })
    }
  }

  // Check T03 planned event rules for all included events
  if (resolvedEvents.length > 0) {
    const evalResult = evaluateTimelineRules(doc, resolvedEvents.map(e => e.id))
    for (const issue of evalResult.blockingIssues) {
      const path = reconstructPath(nodeKey('event', issue.eventId))
      blockingIssues.push({
        ...issue,
        entityKind: 'event',
        entityId: issue.eventId,
        path,
        pathText: formatDependencyPath(path)
      })
    }
    for (const pend of evalResult.pendingPrerequisites) {
      const path = reconstructPath(nodeKey('event', pend.eventId))
      blockingIssues.push({
        ...pend,
        entityKind: 'event',
        entityId: pend.eventId,
        pending: true,
        path,
        pathText: formatDependencyPath(path),
        reason: `待补前提阻止发布：${pend.reason}`
      })
    }
  }

  // Check optional warnings (e.g., unselected relationship targets, dirty unsaved draft)
  if (lock.dirty) {
    warnings.push({
      code: 'UNSAVED_DRAFT_LOCKED',
      reason: `当前工程存在未保存修改，计划已锁定编辑序号 #${lock.editSeq}（基于版本 v${lock.rev}）；继续编辑将使本计划失效`
    })
  }
  for (const ch of resolvedCharacters) {
    for (const rel of (ch.relationships ?? [])) {
      if (rel?.targetId && !includedIdsByKind.character.has(rel.targetId)) {
        warnings.push({
          code: 'EXTERNAL_RELATIONSHIP_FILTERED',
          entityId: ch.id,
          reason: `人物「${ch.name}」的关系目标 ${rel.targetId} 未纳入本次发行，导出时仅保留包内关系`
        })
      }
    }
  }

  // Build selected vs autoIncluded item summaries with pull paths
  const selectedItems = []
  const autoIncludedItems = []
  const pushSummaryItem = (kind, entity) => {
    const key = nodeKey(kind, entity.id)
    const origin = originByKey.get(key)
    const path = reconstructPath(key)
    const entry = {
      kind,
      kindLabel: RELEASE_ENTITY_KIND_LABELS[kind],
      id: entity.id,
      name: kind === 'event' ? entity.title : entity.name,
      origin,
      path,
      pathText: formatDependencyPath(path)
    }
    if (origin === 'selected') selectedItems.push(entry)
    else autoIncludedItems.push(entry)
  }
  for (const e of resolvedEvents) pushSummaryItem('event', e)
  for (const c of resolvedCharacters) pushSummaryItem('character', c)
  for (const m of resolvedMaps) pushSummaryItem('map', m)
  for (const a of resolvedAssets) pushSummaryItem('asset', a)

  // Estimate output volume per file and per category
  const volumeFiles = []
  const byCategory = { assets: 0, maps: 0, characters: 0, events: 0, manifest: 0 }
  let exactBytes = 0
  let estimatedBytes = 0
  let hasUnknownSizes = false

  if (resolvedAssets.length > 0) {
    const usedNorm = new Set(['manifest.json', 'assets/index.json'])
    const allocAssetPath = rawId => {
      const base = sanitizePackSegment(rawId, 'item')
      let cand = `assets/${base}.png`
      let n = cand.normalize('NFC').toLowerCase()
      let c = 2
      while (usedNorm.has(n)) {
        cand = `assets/${base}_${c}.png`
        n = cand.normalize('NFC').toLowerCase()
        c += 1
      }
      usedNorm.add(n)
      return cand
    }

    const indexPreview = []
    for (const asset of resolvedAssets) {
      const relPath = allocAssetPath(asset.id)
      const bytesObj = assetBytesById ? lookupByteSource(assetBytesById, asset) : null
      const sizeOverride = assetSizesById && hasByteSourceKey(assetSizesById, asset)
        ? Number(lookupByteSource(assetSizesById, asset))
        : null
      let byteLen = null
      let exact = false
      if (bytesObj && Number.isFinite(bytesObj.byteLength)) {
        byteLen = bytesObj.byteLength
        exact = true
      } else if (Number.isFinite(sizeOverride) && sizeOverride >= 0) {
        byteLen = sizeOverride
        exact = true
      } else if (Number.isFinite(asset.byteLength) && asset.byteLength > 0) {
        byteLen = asset.byteLength
        exact = true
      } else {
        // Fallback estimate for PNG size when binary bytes haven't been loaded yet
        byteLen = Math.max(128, Math.round((asset.width || 16) * (asset.height || 16) * 0.65) + 96)
        exact = false
        hasUnknownSizes = true
      }
      volumeFiles.push({ path: relPath, category: 'assets', bytes: byteLen, exact, entityId: asset.id })
      byCategory.assets += byteLen
      if (exact) exactBytes += byteLen
      else estimatedBytes += byteLen

      if (options.includeSingleFrames && Array.isArray(asset.frames) && asset.frames.length > 0) {
        const assetSeg = sanitizePackSegment(asset.id, 'asset')
        for (const f of asset.frames) {
          const fPath = `assets/frames/${assetSeg}/${sanitizePackSegment(f.id, 'frame')}.png`
          const fEst = Math.max(96, Math.round((f.w || 16) * (f.h || 16) * 0.65) + 72)
          volumeFiles.push({ path: fPath, category: 'assets', bytes: fEst, exact: false, entityId: asset.id })
          byCategory.assets += fEst
          estimatedBytes += fEst
          hasUnknownSizes = true
        }
      }

      indexPreview.push({
        id: asset.id,
        name: asset.name,
        kind: asset.kind,
        file: relPath,
        width: asset.width,
        height: asset.height,
        frames: Array.isArray(asset.frames) ? asset.frames.length : 1
      })
    }

    const idxBytes = textEncoder.encode(JSON.stringify(indexPreview, null, 2) + '\n').byteLength
    volumeFiles.push({ path: 'assets/index.json', category: 'assets', bytes: idxBytes, exact: false })
    byCategory.assets += idxBytes
    estimatedBytes += idxBytes
  }

  if (resolvedMaps.length > 0) {
    const mapIndex = []
    for (const m of resolvedMaps) {
      const relPath = `maps/${sanitizePackSegment(m.id, 'map')}.json`
      let mBytes = 0
      let exact = true
      try {
        mBytes = textEncoder.encode(JSON.stringify(publicMap(doc, m), null, 2) + '\n').byteLength
      } catch {
        mBytes = textEncoder.encode(JSON.stringify({ id: m.id, name: m.name, width: m.width, height: m.height })).byteLength
        exact = false
        hasUnknownSizes = true
      }
      volumeFiles.push({ path: relPath, category: 'maps', bytes: mBytes, exact, entityId: m.id })
      byCategory.maps += mBytes
      if (exact) exactBytes += mBytes
      else estimatedBytes += mBytes
      mapIndex.push({ id: m.id, name: m.name, file: relPath })
    }
    const idxBytes = textEncoder.encode(JSON.stringify(mapIndex, null, 2) + '\n').byteLength
    volumeFiles.push({ path: 'maps/index.json', category: 'maps', bytes: idxBytes, exact: true })
    byCategory.maps += idxBytes
    exactBytes += idxBytes
  }

  if (resolvedCharacters.length > 0) {
    const pubChars = resolvedCharacters.map(ch => publicCharacterRecord(ch, {
      includeAssets: options.includeCharacterAssets && resolvedAssets.length > 0,
      includeAnimations: options.includeAnimations,
      includedMapIds: includedIdsByKind.map,
      activities: doc.activities,
      includeHiddenSecret: options.includeHiddenSecret,
      includedCharacterIds: includedIdsByKind.character
    }))
    const cBytes = textEncoder.encode(JSON.stringify(pubChars, null, 2) + '\n').byteLength
    volumeFiles.push({ path: 'characters/index.json', category: 'characters', bytes: cBytes, exact: true })
    byCategory.characters += cBytes
    exactBytes += cBytes
  }

  if (resolvedEvents.length > 0) {
    const pubEvents = resolvedEvents.map(evt => publicEventRecord(evt, {
      includedEventIds: includedIdsByKind.event,
      includedCharacterIds: includedIdsByKind.character,
      includedMapIds: includedIdsByKind.map
    }))
    const eBytes = textEncoder.encode(JSON.stringify(pubEvents, null, 2) + '\n').byteLength
    volumeFiles.push({ path: 'events/index.json', category: 'events', bytes: eBytes, exact: true })
    byCategory.events += eBytes
    exactBytes += eBytes
  }

  if (volumeFiles.length > 0) {
    const manifestEst = 180 + volumeFiles.length * 115
    volumeFiles.push({ path: 'manifest.json', category: 'manifest', bytes: manifestEst, exact: false })
    byCategory.manifest += manifestEst
    estimatedBytes += manifestEst
  }

  volumeFiles.sort((a, b) => asciiCompare(a.path, b.path))
  const totalBytes = exactBytes + estimatedBytes

  const hasSelection = totalSelectedCount > 0
  if (!hasSelection) {
    blockingIssues.push({
      code: 'EMPTY_SELECTION',
      reason: '请至少选择 1 项素材、地图、人物或事件以计算发行依赖'
    })
  }

  const canBuild = hasSelection && missingDependencies.length === 0 && blockingIssues.length === 0

  return {
    ok: true,
    canBuild,
    lock,
    selection,
    options,
    availableOptions: RELEASE_PLAN_OPTION_DEFS,
    excludedDefaults: DEFAULT_EXCLUDED_CATEGORIES,
    selected: selectedItems,
    autoIncluded: autoIncludedItems,
    resolved: {
      assets: resolvedAssets.map(a => ({ id: a.id, name: a.name, kind: a.kind, width: a.width, height: a.height, currentHash: a.currentHash })),
      maps: resolvedMaps.map(m => ({ id: m.id, name: m.name, width: m.width, height: m.height })),
      characters: resolvedCharacters.map(c => ({ id: c.id, name: c.name, portraitId: c.portraitId ?? null, spriteId: c.spriteId ?? null })),
      events: resolvedEvents.map(e => ({ id: e.id, title: e.title, kind: e.kind }))
    },
    resolvedIds: {
      assetIds: resolvedAssets.map(a => a.id),
      mapIds: resolvedMaps.map(m => m.id),
      characterIds: resolvedCharacters.map(c => c.id),
      eventIds: resolvedEvents.map(e => e.id)
    },
    traversal: {
      visitedKeys: [...visited],
      visitCounts: Object.fromEntries(visitCounts.entries()),
      cycleEdges,
      edgeCount
    },
    missingDependencies,
    blockingIssues,
    warnings,
    volume: {
      totalBytes,
      exactBytes,
      estimatedBytes,
      hasUnknownSizes,
      byCategory,
      files: volumeFiles
    }
  }
}

/**
 * Verifies whether a previously computed release plan still matches the current editor revision.
 * Any project switch, rev change, editSeq increment, or document content change invalidates it.
 */
export function isReleasePlanFresh(plan, currentState = {}) {
  if (!plan || !plan.lock) {
    return { fresh: false, reason: '缺少有效的发行计划锁定信息', changedFields: ['lock'] }
  }
  const changed = []
  const lock = plan.lock
  if ('projectId' in currentState && currentState.projectId !== lock.projectId) {
    changed.push('projectId')
  }
  if (Number.isInteger(currentState.rev) && currentState.rev !== lock.rev) {
    changed.push('rev')
  }
  if (Number.isInteger(currentState.editSeq) && currentState.editSeq !== lock.editSeq) {
    changed.push('editSeq')
  }
  if (currentState.doc) {
    const curHash = computeDocFingerprint(currentState.doc)
    if (curHash !== lock.docHash) {
      changed.push('docHash')
    }
  }
  if (changed.length > 0) {
    return {
      fresh: false,
      changedFields: changed,
      reason: `工程在生成计划后发生编辑或切换（变更：${changed.join('、')}），旧发行计划已失效，请重新生成`
    }
  }
  return { fresh: true, changedFields: [], reason: null }
}

/**
 * Builds a unified `packforge-resource/2` release pack strictly from a fresh, unblocked R01 plan.
 * - Rejects stale plans (`STALE_RELEASE_PLAN`).
 * - Rejects plans with any missing dependency or blocking issue (NEVER produces a success pack).
 * - Uses strict public whitelists only: excludes sources, secrets/keys, history, and private notes.
 */
export async function buildReleasePackFromPlan(plan, doc, assetBytesById = new Map(), currentState = null) {
  if (!plan || !plan.lock) {
    return { ok: false, code: 'INVALID_PLAN', reason: '缺少有效的发行依赖计划' }
  }

  const stateToCheck = currentState
    ? { ...currentState, doc: currentState.doc ?? doc }
    : { projectId: plan.lock.projectId, rev: plan.lock.rev, editSeq: plan.lock.editSeq, doc }

  const freshness = isReleasePlanFresh(plan, stateToCheck)
  if (!freshness.fresh) {
    return {
      ok: false,
      code: 'STALE_RELEASE_PLAN',
      reason: freshness.reason,
      changedFields: freshness.changedFields,
      plan
    }
  }

  // Re-verify with concrete asset bytes so deleted/missing disk objects also produce exact root->missing paths
  const verifiedPlan = computeReleasePlan(doc, {
    selection: plan.selection,
    options: plan.options,
    revisionLock: plan.lock,
    assetBytesById
  })

  if (!verifiedPlan.canBuild) {
    const firstMissing = verifiedPlan.missingDependencies[0]
    const firstBlock = verifiedPlan.blockingIssues[0]
    const primary = firstMissing || firstBlock || { code: 'PLAN_BLOCKED', reason: '发行计划存在阻塞项，无法生成发行包' }
    return {
      ok: false,
      code: primary.code,
      reason: primary.reason,
      path: primary.path ?? null,
      pathText: primary.pathText ?? null,
      missingDependencies: verifiedPlan.missingDependencies,
      blockingIssues: verifiedPlan.blockingIssues,
      plan: verifiedPlan
    }
  }

  const packName = verifiedPlan.options.packName
  const assetIds = verifiedPlan.resolvedIds.assetIds
  const mapIds = verifiedPlan.resolvedIds.mapIds
  const characterIds = verifiedPlan.resolvedIds.characterIds
  const eventIds = verifiedPlan.resolvedIds.eventIds

  const rawFiles = new Map()
  const entries = {}
  let publicAssets = []
  const publicMapsIndex = []
  let publicCharacters = []
  let publicEvents = []

  // 1) Assets
  if (assetIds.length > 0) {
    const assetPlan = await buildAssetReleasePackPlan(doc, assetBytesById, {
      packName,
      selectedAssetIds: assetIds,
      includeAtlas: true,
      includeSingleFrames: verifiedPlan.options.includeSingleFrames,
      includeAnimations: verifiedPlan.options.includeAnimations
    })
    if (!assetPlan.ok) {
      return {
        ...assetPlan,
        plan: verifiedPlan
      }
    }
    for (const [filePath, bytes] of assetPlan.filesMap.entries()) {
      if (filePath === 'manifest.json') continue
      rawFiles.set(filePath, bytes)
    }
    publicAssets = assetPlan.assetsIndex
    entries.assets = 'assets/index.json'
  }

  // 2) Maps
  const mapSet = new Set(mapIds)
  if (mapIds.length > 0) {
    const usedMapPaths = new Set()
    for (const mid of mapIds) {
      const m = doc.maps.find(item => item.id === mid)
      if (!m) {
        return { ok: false, code: 'MISSING_MAP', reason: `找不到地图 ${mid}`, plan: verifiedPlan }
      }
      let safeId = sanitizePackSegment(m.id, 'map')
      let relPath = `maps/${safeId}.json`
      let c = 2
      while (usedMapPaths.has(relPath.toLowerCase())) {
        relPath = `maps/${safeId}_${c}.json`
        c += 1
      }
      usedMapPaths.add(relPath.toLowerCase())
      const mData = publicMap(doc, m)
      rawFiles.set(relPath, textEncoder.encode(JSON.stringify(mData, null, 2) + '\n'))
      publicMapsIndex.push({ id: m.id, name: m.name, file: relPath })
    }
    rawFiles.set('maps/index.json', textEncoder.encode(JSON.stringify(publicMapsIndex, null, 2) + '\n'))
    entries.maps = 'maps/index.json'
  }

  // 3) Characters (strict whitelist; hiddenSecret OFF by default)
  const charSet = new Set(characterIds)
  if (characterIds.length > 0) {
    publicCharacters = doc.characters
      .filter(ch => charSet.has(ch.id))
      .map(ch => publicCharacterRecord(ch, {
        includeAssets: verifiedPlan.options.includeCharacterAssets && publicAssets.length > 0,
        includeAnimations: verifiedPlan.options.includeAnimations,
        includedMapIds: mapSet,
        activities: doc.activities,
        includeHiddenSecret: verifiedPlan.options.includeHiddenSecret,
        includedCharacterIds: charSet
      }))
    rawFiles.set('characters/index.json', textEncoder.encode(JSON.stringify(publicCharacters, null, 2) + '\n'))
    entries.characters = 'characters/index.json'
  }

  // 4) Events (strict whitelist; history has zero triggers; zero evidence/sources)
  const eventSet = new Set(eventIds)
  if (eventIds.length > 0) {
    publicEvents = doc.events
      .filter(evt => eventSet.has(evt.id))
      .map(evt => publicEventRecord(evt, {
        includedEventIds: eventSet,
        includedCharacterIds: charSet,
        includedMapIds: mapSet
      }))
    rawFiles.set('events/index.json', textEncoder.encode(JSON.stringify(publicEvents, null, 2) + '\n'))
    entries.events = 'events/index.json'
  }

  // 5) Sorted manifest.files with exact byte lengths & SHA-256
  const sortedPaths = Array.from(rawFiles.keys()).sort(asciiCompare)
  const manifestFiles = sortedPaths.map(filePath => {
    const bytes = rawFiles.get(filePath)
    return {
      path: filePath,
      size: bytes.byteLength,
      sha256: sha256Hex(bytes)
    }
  })

  const manifest = {
    format: RELEASE_PACK_FORMAT,
    name: packName,
    entries,
    files: manifestFiles
  }
  const manifestBytes = textEncoder.encode(JSON.stringify(manifest, null, 2) + '\n')

  const filesMap = new Map()
  filesMap.set('manifest.json', manifestBytes)
  for (const p of sortedPaths) {
    filesMap.set(p, rawFiles.get(p))
  }

  return {
    ok: true,
    lock: plan.lock,
    plan: verifiedPlan,
    manifest,
    assetsIndex: publicAssets,
    mapsIndex: publicMapsIndex,
    charactersIndex: publicCharacters,
    eventsIndex: publicEvents,
    filesMap,
    summary: {
      format: RELEASE_PACK_FORMAT,
      name: packName,
      assetCount: publicAssets.length,
      mapCount: publicMapsIndex.length,
      characterCount: publicCharacters.length,
      eventCount: publicEvents.length,
      fileCount: manifestFiles.length,
      totalBytes: manifestBytes.byteLength + manifestFiles.reduce((acc, f) => acc + f.size, 0)
    }
  }
}

/**
 * Packages a built R01 release pack into a verified ZIP buffer.
 */
export async function createPlannedReleaseZip(built, JSZipCtor) {
  const res = await createAssetReleaseZip(built, JSZipCtor)
  if (!res.ok) return res
  const safeBase = sanitizePackSegment(built.manifest.name, 'release-pack')
  return {
    ...res,
    filename: `${safeBase}.release-pack.zip`
  }
}

/**
 * Formats byte sizes for human-readable display in the release wizard.
 */
export function formatBytes(bytes) {
  const n = Number(bytes) || 0
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(2)} MB`
}
