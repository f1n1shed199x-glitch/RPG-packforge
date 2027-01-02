// Timeline & Plot Rules Release Pack Exporter (`packforge-resource/2`) + Legacy Diff Report (T03)
// Pure ESM compatible with both Node.js and native browser ES modules.
//
// Core T03 guarantees (01_共享约定.md Sections D & E, 工单/T03.md):
// 1. Strict whitelist-only public serialization: NEVER leaks `evidence`, `sources`, `candidates`,
//    `extensions`, private notes, or legacy `triggerDay` on `history` events.
// 2. `history` events NEVER output `trigger` or planned-only game fields.
// 3. Invalid planned rules (`INVALID_PERIOD_ZERO`, `INVALID_ANCHOR`, `DANGLING_CHARACTER`,
//    `SCRIPT_FORBIDDEN`, `HISTORY_HAS_TRIGGER`, or unresolved `待补` prerequisites) BLOCK release
//    of the affected planned event(s) with explicit IDs, fields, and reasons.
// 4. Legacy compatibility diff report NEVER fabricates missing legacy required fields.

import { DOCUMENT_FORMAT_V2 } from '../core/schema.js'
import { sha256Hex } from '../core/hash.js'
import {
  RELEASE_PACK_FORMAT,
  buildAssetReleasePackPlan,
  createAssetReleaseZip,
  sanitizePackSegment
} from './assets.js'
import { publicCharacterRecord } from './characters.js'
import { mapDependencies, publicMap } from './maps.js'
import {
  buildLegacyTimelineDiffReport,
  evaluateTimelineRules
} from '../timeline/rules.js'

const textEncoder = new TextEncoder()

function asciiCompare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

function sanitizePublicDatePoint(point) {
  if (!point || typeof point !== 'object') return undefined
  const out = {}
  if (Number.isInteger(point.year)) out.year = point.year
  if (Number.isInteger(point.month)) out.month = point.month
  if (Number.isInteger(point.day)) out.day = point.day
  if (Number.isInteger(point.hour)) out.hour = point.hour
  if (typeof point.calendar === 'string' && point.calendar.trim()) out.calendar = point.calendar.trim()
  return Object.keys(out).length ? out : undefined
}

function sanitizePublicTime(time) {
  if (!time || typeof time !== 'object') {
    return { type: 'unknown', raw: '不详', precision: 'unknown' }
  }
  const out = {
    type: String(time.type || 'unknown'),
    raw: String(time.raw || '不详')
  }
  if (typeof time.precision === 'string' && time.precision.trim()) {
    out.precision = time.precision.trim()
  }
  if (out.type === 'exact') {
    const date = sanitizePublicDatePoint(time.date)
    if (date) out.date = date
  } else if (out.type === 'range') {
    const start = sanitizePublicDatePoint(time.start)
    const end = sanitizePublicDatePoint(time.end)
    if (start) out.start = start
    if (end) out.end = end
  } else if (out.type === 'relative') {
    if (typeof time.anchorId === 'string' && time.anchorId.trim()) out.anchorId = time.anchorId.trim()
    if (typeof time.relation === 'string' && time.relation.trim()) out.relation = time.relation.trim()
    if (time.offset && typeof time.offset === 'object') {
      out.offset = {
        amount: time.offset.vague ? null : (Number.isInteger(time.offset.amount) ? time.offset.amount : null),
        unit: String(time.offset.unit || 'vague'),
        vague: Boolean(time.offset.vague)
      }
    }
  }
  return out
}

function sanitizePublicTrigger(trigger) {
  if (!trigger || typeof trigger !== 'object') return undefined
  const out = { mode: String(trigger.mode) }
  if (out.mode === 'fixed_day') {
    out.day = trigger.day
    if (typeof trigger.timeOfDay === 'string' && trigger.timeOfDay.trim()) {
      out.timeOfDay = trigger.timeOfDay.trim()
    }
  } else if (out.mode === 'recurring') {
    out.intervalDays = trigger.intervalDays
    if (Number.isInteger(trigger.startDay)) out.startDay = trigger.startDay
    if (Number.isInteger(trigger.maxRuns)) out.maxRuns = trigger.maxRuns
  } else if (out.mode === 'anchored') {
    out.anchorEventId = String(trigger.anchorEventId)
    if (Number.isInteger(trigger.offsetDays)) out.offsetDays = trigger.offsetDays
  }

  if (Array.isArray(trigger.conditions) && trigger.conditions.length > 0) {
    out.logic = trigger.logic === 'any' ? 'any' : 'all'
    out.conditions = trigger.conditions.map(c => {
      const item = {
        id: String(c.id),
        kind: String(c.kind),
        operator: String(c.operator)
      }
      if (c.targetId) item.targetId = String(c.targetId)
      if (c.key) item.key = String(c.key)
      if (c.value !== undefined) item.value = c.value
      return item
    })
  }
  return out
}

/**
 * Projects a single Event through a strict public whitelist.
 * - `history` events NEVER emit `trigger`, `foreshadow`, `announcement`, `overrides`, `aftermath`, or `sourceHistoryId`.
 * - NEVER leaks `evidence`, `sources`, `candidates`, `extensions`, or editor-private notes.
 */
export function publicEventRecord(evt, {
  includedEventIds = null,
  includedCharacterIds = null,
  includedMapIds = null
} = {}) {
  if (!evt || typeof evt !== 'object') {
    throw new Error('无效的事件记录')
  }
  const filterEventRef = id => !includedEventIds || includedEventIds.has(id)
  const filterCharRef = id => !includedCharacterIds || includedCharacterIds.has(id)

  const out = {
    id: String(evt.id),
    title: String(evt.title),
    kind: evt.kind === 'planned' ? 'planned' : 'history',
    time: sanitizePublicTime(evt.time),
    participants: (Array.isArray(evt.participants) ? evt.participants : [])
      .filter(id => typeof id === 'string' && id.trim() && filterCharRef(id)),
    causes: (Array.isArray(evt.causes) ? evt.causes : [])
      .filter(id => typeof id === 'string' && id.trim() && filterEventRef(id)),
    effects: (Array.isArray(evt.effects) ? evt.effects : [])
      .filter(id => typeof id === 'string' && id.trim() && filterEventRef(id))
  }

  if (typeof evt.mapId === 'string' && evt.mapId.trim() && (!includedMapIds || includedMapIds.has(evt.mapId))) {
    out.mapId = evt.mapId.trim()
  }
  if (typeof evt.locationText === 'string' && evt.locationText.trim()) {
    out.locationText = evt.locationText.trim()
  }
  if (typeof evt.summary === 'string' && evt.summary.trim()) {
    out.summary = evt.summary.trim()
  }

  // HARD INVARIANT: history events NEVER carry triggers or planned-only game rules
  if (out.kind === 'history') {
    return out
  }

  if (typeof evt.sourceHistoryId === 'string' && evt.sourceHistoryId.trim() && filterEventRef(evt.sourceHistoryId)) {
    out.sourceHistoryId = evt.sourceHistoryId.trim()
  }
  const trigger = sanitizePublicTrigger(evt.trigger)
  if (trigger) out.trigger = trigger

  if (evt.foreshadow && typeof evt.foreshadow === 'object' && evt.foreshadow.enabled !== false && evt.foreshadow.text) {
    const f = { text: String(evt.foreshadow.text) }
    if (Number.isInteger(evt.foreshadow.leadDays)) f.leadDays = evt.foreshadow.leadDays
    if (evt.foreshadow.speakerId) f.speakerId = String(evt.foreshadow.speakerId)
    if (evt.foreshadow.mapId && (!includedMapIds || includedMapIds.has(evt.foreshadow.mapId))) {
      f.mapId = String(evt.foreshadow.mapId)
    }
    out.foreshadow = f
  }

  if (evt.announcement && typeof evt.announcement === 'object' && evt.announcement.enabled !== false && evt.announcement.text) {
    const a = {
      channel: String(evt.announcement.channel || 'town'),
      text: String(evt.announcement.text)
    }
    if (evt.announcement.title) a.title = String(evt.announcement.title)
    if (Number.isInteger(evt.announcement.leadDays)) a.leadDays = evt.announcement.leadDays
    out.announcement = a
  }

  if (Array.isArray(evt.overrides) && evt.overrides.length > 0) {
    out.overrides = evt.overrides.map(ovr => {
      const item = {
        id: String(ovr.id),
        characterId: String(ovr.characterId),
        mapId: String(ovr.mapId),
        anchorId: String(ovr.anchorId),
        startMinute: ovr.startMinute,
        endMinute: ovr.endMinute,
        priority: ovr.priority
      }
      if (Number.isInteger(ovr.day)) item.day = ovr.day
      if (ovr.activityId) item.activityId = String(ovr.activityId)
      if (ovr.condition) item.condition = String(ovr.condition)
      return item
    })
  }

  if (evt.aftermath && typeof evt.aftermath === 'object') {
    const af = {}
    if (evt.aftermath.summary) af.summary = String(evt.aftermath.summary)
    if (Array.isArray(evt.aftermath.setFlags) && evt.aftermath.setFlags.length) {
      af.setFlags = evt.aftermath.setFlags.map(f => ({ key: String(f.key), value: f.value }))
    }
    if (Array.isArray(evt.aftermath.affinityChanges) && evt.aftermath.affinityChanges.length) {
      af.affinityChanges = evt.aftermath.affinityChanges.map(a => ({
        characterId: String(a.characterId),
        delta: a.delta
      }))
    }
    if (Array.isArray(evt.aftermath.relationshipChanges) && evt.aftermath.relationshipChanges.length) {
      af.relationshipChanges = evt.aftermath.relationshipChanges.map(r => ({
        fromId: String(r.fromId),
        targetId: String(r.targetId),
        label: String(r.label)
      }))
    }
    if (Array.isArray(evt.aftermath.unlockEventIds) && evt.aftermath.unlockEventIds.length) {
      const unlocks = evt.aftermath.unlockEventIds.filter(filterEventRef)
      if (unlocks.length) af.unlockEventIds = unlocks
    }
    if (Object.keys(af).length) out.aftermath = af
  }

  return out
}

/**
 * Inspects selected events for release readiness, transitive character/map/asset dependencies,
 * per-event blockers/pending prerequisites, and legacy compatibility diffs.
 */
export function inspectTimelineRelease(doc, options = {}) {
  const allEvents = Array.isArray(doc?.events) ? doc.events : []
  const selectedIds = Array.isArray(options.selectedEventIds)
    ? [...new Set(options.selectedEventIds)]
    : allEvents.map(e => e.id)
  const selectedSet = new Set(selectedIds)
  const includeMaps = options.includeMaps !== false
  const includeAssets = options.includeAssets !== false

  const evaluation = evaluateTimelineRules(doc, selectedIds)
  const selectionIssues = []

  // Check hard cross-event dependencies that are outside the current selection
  for (const evt of allEvents) {
    if (!selectedSet.has(evt.id)) continue
    const hardEventDeps = []
    if (evt.time?.type === 'relative' && evt.time.anchorId) {
      hardEventDeps.push({ field: 'time.anchorId', id: evt.time.anchorId, label: '时间锚点事件' })
    }
    if (evt.kind === 'planned') {
      if (evt.trigger?.mode === 'anchored' && evt.trigger.anchorEventId) {
        hardEventDeps.push({ field: 'trigger.anchorEventId', id: evt.trigger.anchorEventId, label: '触发锚点事件' })
      }
      for (const [idx, c] of (evt.trigger?.conditions ?? []).entries()) {
        if (c?.kind === 'event_done' && c.targetId) {
          hardEventDeps.push({ field: `trigger.conditions[${idx}].targetId`, id: c.targetId, label: '前置条件事件' })
        }
      }
    }
    for (const dep of hardEventDeps) {
      if (!selectedSet.has(dep.id) && allEvents.some(e => e.id === dep.id)) {
        selectionIssues.push({
          eventId: evt.id,
          field: dep.field,
          code: 'UNSELECTED_ANCHOR_EVENT',
          reason: `事件「${evt.title}」的${dep.label}（${dep.id}）未勾选纳入本次发行，请勾选该事件`
        })
      }
    }
  }

  const requiredCharacterIds = new Set()
  const requiredMapIds = new Set()
  for (const item of evaluation.items) {
    for (const cid of item.referencedCharacterIds) requiredCharacterIds.add(cid)
    for (const mid of item.referencedMapIds) requiredMapIds.add(mid)
  }

  // If maps are included, pull in transitive door maps, map NPCs, and map tile/sprite assets
  const requiredAssetIds = new Set()
  const mapDepIssues = []
  let resolvedMapIds = [...requiredMapIds]
  if (includeMaps && requiredMapIds.size > 0) {
    try {
      const mDeps = mapDependencies(doc, [...requiredMapIds])
      resolvedMapIds = mDeps.maps.map(m => m.id)
      for (const ch of mDeps.characters) requiredCharacterIds.add(ch.id)
      if (includeAssets) {
        for (const aid of mDeps.assetIds) requiredAssetIds.add(aid)
      }
    } catch (err) {
      mapDepIssues.push({
        eventId: evaluation.items.find(i => i.referencedMapIds.length)?.eventId ?? 'maps',
        field: 'mapId',
        code: 'INVALID_MAP_DEPENDENCY',
        reason: err?.message || String(err)
      })
    }
  }

  if (includeAssets) {
    const assetById = new Map((doc?.assets ?? []).map(a => [a.id, a]))
    for (const cid of requiredCharacterIds) {
      const ch = (doc?.characters ?? []).find(c => c.id === cid)
      if (!ch) continue
      if (ch.portraitId && assetById.has(ch.portraitId)) requiredAssetIds.add(ch.portraitId)
      if (ch.spriteId && assetById.has(ch.spriteId)) requiredAssetIds.add(ch.spriteId)
    }
  }

  const allBlockingIssues = [...evaluation.blockingIssues, ...selectionIssues, ...mapDepIssues]
  const allPending = [...evaluation.pendingPrerequisites]
  const ready = evaluation.items.length > 0 && allBlockingIssues.length === 0 && allPending.length === 0
  const legacyDiffReport = buildLegacyTimelineDiffReport(doc, selectedIds)

  return {
    ready,
    selectedEventIds: selectedIds,
    evaluation,
    blockingIssues: allBlockingIssues,
    pendingPrerequisites: allPending,
    requiredCharacterIds: [...requiredCharacterIds],
    requiredMapIds: includeMaps ? resolvedMapIds : [],
    requiredAssetIds: includeAssets ? [...requiredAssetIds] : [],
    legacyDiffReport
  }
}

/**
 * Builds a verified in-memory `packforge-resource/2` timeline release pack plan.
 * Refuses to build if ANY selected event has blocking issues (period 0, invalid anchor,
 * dangling character, history with trigger, script forbidden) or unresolved `待补` prerequisites.
 */
export async function buildTimelineReleasePackPlan(doc, assetBytesById = new Map(), options = {}) {
  if (!doc || doc.format !== DOCUMENT_FORMAT_V2 || !Array.isArray(doc.events)) {
    return { ok: false, code: 'INVALID_DOCUMENT', reason: '当前工程不是 v2 格式，无法发行年表包' }
  }

  const packName = String(options.packName ?? doc.name ?? '未命名年表包').trim()
  if (!packName) {
    return { ok: false, code: 'EMPTY_PACK_NAME', reason: '发行包名称不能为空' }
  }

  const includeMaps = options.includeMaps !== false
  const includeAssets = options.includeAssets !== false
  const includeHiddenSecret = Boolean(options.includeHiddenSecret)
  const selectedIds = Array.isArray(options.selectedEventIds)
    ? [...new Set(options.selectedEventIds)]
    : doc.events.map(e => e.id)

  if (!selectedIds.length) {
    return { ok: false, code: 'NO_EVENTS_SELECTED', reason: '请至少选择 1 条事件后再发行年表包' }
  }

  const inspection = inspectTimelineRelease(doc, {
    selectedEventIds: selectedIds,
    includeMaps,
    includeAssets
  })

  if (inspection.blockingIssues.length > 0) {
    const first = inspection.blockingIssues[0]
    return {
      ok: false,
      code: first.code,
      reason: first.reason,
      eventId: first.eventId,
      field: first.field,
      issues: inspection.blockingIssues,
      pendingPrerequisites: inspection.pendingPrerequisites,
      inspection
    }
  }

  if (inspection.pendingPrerequisites.length > 0) {
    const first = inspection.pendingPrerequisites[0]
    return {
      ok: false,
      code: first.code,
      reason: `存在待补前提，阻止发布：${first.reason}`,
      eventId: first.eventId,
      field: first.field,
      issues: inspection.pendingPrerequisites,
      pendingPrerequisites: inspection.pendingPrerequisites,
      inspection
    }
  }

  const selectedSet = new Set(selectedIds)
  const charSet = new Set(inspection.requiredCharacterIds)
  const mapSet = new Set(inspection.requiredMapIds)

  const rawFiles = new Map()
  const entries = {}
  let publicAssets = []

  // 1) Assets (only if referenced & enabled)
  if (includeAssets && inspection.requiredAssetIds.length > 0) {
    const assetPlan = await buildAssetReleasePackPlan(doc, assetBytesById, {
      packName,
      selectedAssetIds: inspection.requiredAssetIds,
      includeAtlas: true,
      includeSingleFrames: false,
      includeAnimations: true
    })
    if (!assetPlan.ok) {
      return { ...assetPlan, inspection }
    }
    for (const [filePath, bytes] of assetPlan.filesMap.entries()) {
      if (filePath === 'manifest.json') continue
      rawFiles.set(filePath, bytes)
    }
    publicAssets = assetPlan.assetsIndex
    entries.assets = 'assets/index.json'
  }

  // 2) Characters (only referenced characters; strict whitelist; hiddenSecret OFF by default)
  const publicCharacters = (doc.characters ?? [])
    .filter(c => charSet.has(c.id))
    .map(c => publicCharacterRecord(c, {
      includeAssets: includeAssets && publicAssets.length > 0,
      includedMapIds: mapSet,
      activities: doc.activities,
      includeHiddenSecret,
      includedCharacterIds: charSet
    }))
  if (publicCharacters.length > 0) {
    rawFiles.set('characters/index.json', textEncoder.encode(JSON.stringify(publicCharacters, null, 2) + '\n'))
    entries.characters = 'characters/index.json'
  }

  // 3) Maps (only referenced maps; no fake maps!)
  const publicMapsIndex = []
  if (includeMaps && inspection.requiredMapIds.length > 0) {
    for (const mid of inspection.requiredMapIds) {
      const m = doc.maps.find(item => item.id === mid)
      if (!m) continue
      const safeId = sanitizePackSegment(m.id, 'map')
      const relPath = `maps/${safeId}.json`
      const mData = publicMap(doc, m)
      rawFiles.set(relPath, textEncoder.encode(JSON.stringify(mData, null, 2) + '\n'))
      publicMapsIndex.push({ id: m.id, name: m.name, file: relPath })
    }
    if (publicMapsIndex.length > 0) {
      rawFiles.set('maps/index.json', textEncoder.encode(JSON.stringify(publicMapsIndex, null, 2) + '\n'))
      entries.maps = 'maps/index.json'
    }
  }

  // 4) Events (strict whitelist: history has ZERO triggers; planned carries rules, causes, effects, aftermath)
  const publicEvents = doc.events
    .filter(e => selectedSet.has(e.id))
    .map(e => publicEventRecord(e, {
      includedEventIds: selectedSet,
      includedCharacterIds: charSet,
      includedMapIds: includeMaps ? mapSet : new Set()
    }))
  rawFiles.set('events/index.json', textEncoder.encode(JSON.stringify(publicEvents, null, 2) + '\n'))
  entries.events = 'events/index.json'

  // 5) Sorted manifest.files with SHA-256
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
    manifest,
    eventsIndex: publicEvents,
    charactersIndex: publicCharacters,
    mapsIndex: publicMapsIndex,
    assetsIndex: publicAssets,
    filesMap,
    inspection,
    summary: {
      format: RELEASE_PACK_FORMAT,
      name: packName,
      eventCount: publicEvents.length,
      historyCount: publicEvents.filter(e => e.kind === 'history').length,
      plannedCount: publicEvents.filter(e => e.kind === 'planned').length,
      characterCount: publicCharacters.length,
      mapCount: publicMapsIndex.length,
      assetCount: publicAssets.length,
      fileCount: manifestFiles.length
    }
  }
}

/**
 * Generates a verified ZIP buffer from a timeline release pack plan.
 */
export async function createTimelineReleaseZip(plan, JSZipCtor) {
  const built = await createAssetReleaseZip(plan, JSZipCtor)
  if (!built.ok) return built
  const safeBase = sanitizePackSegment(plan.manifest.name, 'timeline-pack')
  return {
    ...built,
    filename: `${safeBase}.timeline-pack.zip`
  }
}
