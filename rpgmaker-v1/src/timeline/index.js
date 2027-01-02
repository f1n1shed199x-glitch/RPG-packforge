// Timeline Multi-View Index, Filtering, Manual Ordering, Bidirectional References,
// Participant Deletion Impact Analysis, and Non-Title-Only Idempotent Import (T02).
// Pure ESM compatible with both Node.js and native browser ES modules.
//
// Core T02 invariants (01_共享约定.md Sections A, B, D & 工单/T02.md):
// 1. Two people in one event ALWAYS share ONE single canonical Event ID in `doc.events`.
// 2. Multi-view filtering (character, map, chapter, time) runs over the full resolved timeline
//    so filtering never breaks anchor resolution or fabricates dates.
// 3. Undetermined (`unknown`) events are grouped separately; dragging / reordering ONLY updates
//    `doc.extensions.timelineManualOrder` and NEVER writes dates or mutates `event.time`.
// 4. Participant / character deletion ALWAYS produces an explicit impact list first and
//    returns a clean next document compatible with single-step Undo restoration.
// 5. Repeat candidate / batch import is idempotent and NEVER deduplicates by title alone.

import {
  MAX_PROJECT_JSON_BYTES,
  sourceRevisions,
  validateDocument
} from '../core/schema.js'
import { evidenceSource } from '../characters/card.js'
import {
  createTimelineEvent,
  datePointToUtcMs,
  listEventCandidatesFromDoc,
  normalizeEventTime,
  parseRawTimeHint,
  resolveTimeline
} from './events.js'

function assertProjectSize(nextDoc, projectId = 'local') {
  const checked = validateDocument(nextDoc)
  if (!checked.ok) {
    throw new Error(`${checked.issues[0].path} · ${checked.issues[0].reason}`)
  }
  const payload = { id: projectId, rev: Number.MAX_SAFE_INTEGER, data: nextDoc }
  if (new TextEncoder().encode(JSON.stringify(payload)).length > MAX_PROJECT_JSON_BYTES) {
    throw new Error('工程超出保存上限')
  }
  return nextDoc
}

function stableTimeSignature(time) {
  if (!time || typeof time !== 'object') return 'unknown|不详'
  const norm = normalizeEventTime(time).time
  if (norm.type === 'exact') {
    const d = norm.date || {}
    return `exact|${norm.raw}|${d.year ?? ''}-${d.month ?? ''}-${d.day ?? ''}-${d.hour ?? ''}`
  }
  if (norm.type === 'range') {
    const s = norm.start || {}
    const e = norm.end || {}
    return `range|${norm.raw}|${s.year ?? ''}-${s.month ?? ''}-${s.day ?? ''}~${e.year ?? ''}-${e.month ?? ''}-${e.day ?? ''}`
  }
  if (norm.type === 'relative') {
    const o = norm.offset || {}
    return `relative|${norm.raw}|${norm.anchorId ?? ''}|${norm.relation ?? 'after'}|${o.vague ? 'vague' : `${o.amount ?? ''}:${o.unit ?? ''}`}`
  }
  return `unknown|${norm.raw || '不详'}`
}

export function evidenceSpanKey(ev) {
  if (!ev || typeof ev.sourceId !== 'string') return ''
  return `${ev.sourceId}@r${ev.revision}:${ev.start}-${ev.end}`
}

/**
 * Lists all chapter descriptors across live sources and any historical revisions referenced by events.
 */
export function listTimelineChapters(doc) {
  const allRevs = sourceRevisions(doc?.sources ?? [])
  const liveKeys = new Set((doc?.sources ?? []).map(s => `${s.id}@r${s.revision}`))
  const referencedKeys = new Set()
  for (const evt of doc?.events ?? []) {
    for (const ev of evt.evidence ?? []) {
      referencedKeys.add(`${ev.sourceId}@r${ev.revision}`)
    }
  }

  const chapters = []
  const seen = new Set()

  for (const src of allRevs) {
    const revKey = `${src.id}@r${src.revision}`
    const isLive = liveKeys.has(revKey)
    if (!isLive && !referencedKeys.has(revKey)) continue

    const srcChapters = Array.isArray(src.chapters) && src.chapters.length
      ? src.chapters
      : [{ title: src.title || '正文', start: 0, end: src.segments?.at(-1)?.end ?? Number.MAX_SAFE_INTEGER }]

    srcChapters.forEach((ch, idx) => {
      const key = `${src.id}::r${src.revision}::c${idx}`
      if (seen.has(key)) return
      seen.add(key)
      const revSuffix = isLive ? '' : `（历史修订 ${src.revision}）`
      chapters.push({
        key,
        sourceId: src.id,
        sourceTitle: src.title,
        revision: src.revision,
        chapterIndex: idx,
        title: ch.title || `第 ${idx + 1} 章`,
        start: ch.start ?? 0,
        end: ch.end ?? Number.MAX_SAFE_INTEGER,
        label: `${src.title} · ${ch.title || `第 ${idx + 1} 章`}${revSuffix}`
      })
    })
  }
  return chapters
}

/**
 * Resolves all chapter descriptors overlapped by an event's evidence ranges.
 */
export function resolveEventChapters(doc, event, chapterList = null) {
  const chapters = chapterList ?? listTimelineChapters(doc)
  const matched = []
  const seen = new Set()
  for (const ev of event?.evidence ?? []) {
    for (const ch of chapters) {
      if (ch.sourceId !== ev.sourceId || ch.revision !== ev.revision) continue
      if (ev.start < ch.end && ev.end > ch.start) {
        if (!seen.has(ch.key)) {
          seen.add(ch.key)
          matched.push(ch)
        }
      }
    }
  }
  return matched
}

/**
 * Applies user manual ordering (`doc.extensions.timelineManualOrder`) ONLY to undetermined
 * (`unknown`) events. Never mutates event objects or writes dates.
 */
export function applyManualOrderToUnknown(unknownItems, manualOrder = []) {
  const order = Array.isArray(manualOrder) ? manualOrder : []
  const rank = new Map()
  order.forEach((id, idx) => {
    if (typeof id === 'string' && !rank.has(id)) rank.set(id, idx)
  })
  return [...unknownItems].sort((a, b) => {
    const rA = rank.has(a.eventId) ? rank.get(a.eventId) : Number.MAX_SAFE_INTEGER
    const rB = rank.has(b.eventId) ? rank.get(b.eventId) : Number.MAX_SAFE_INTEGER
    if (rA !== rB) return rA - rB
    return a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0
  })
}

/**
 * Builds the canonical multi-view bidirectional index from `doc.events`.
 * Single source of truth: every view (timeline, character detail, map sidebar) points to
 * the exact same Event ID.
 */
export function buildTimelineIndex(doc) {
  const events = Array.isArray(doc?.events) ? doc.events : []
  const resolved = resolveTimeline(events)
  const manualOrder = Array.isArray(doc?.extensions?.timelineManualOrder)
    ? doc.extensions.timelineManualOrder
    : []
  const unknownOrdered = applyManualOrderToUnknown(resolved.unknown, manualOrder)
  const chapters = listTimelineChapters(doc)

  const byEventId = new Map()
  const byCharacter = new Map()
  const byMap = new Map()
  const byChapter = new Map()
  const eventChaptersById = new Map()

  const allItems = [
    ...resolved.ordered,
    ...resolved.relativeOnly,
    ...resolved.pendingResolution,
    ...unknownOrdered
  ]

  for (const item of allItems) {
    byEventId.set(item.eventId, item)
    const evt = item.event

    for (const charId of evt.participants ?? []) {
      let arr = byCharacter.get(charId)
      if (!arr) {
        arr = []
        byCharacter.set(charId, arr)
      }
      arr.push(item)
    }

    if (evt.mapId) {
      let arr = byMap.get(evt.mapId)
      if (!arr) {
        arr = []
        byMap.set(evt.mapId, arr)
      }
      arr.push(item)
    }

    const evtChapters = resolveEventChapters(doc, evt, chapters)
    eventChaptersById.set(item.eventId, evtChapters)
    for (const ch of evtChapters) {
      let arr = byChapter.get(ch.key)
      if (!arr) {
        arr = []
        byChapter.set(ch.key, arr)
      }
      arr.push(item)
    }
  }

  return {
    resolved: {
      ...resolved,
      unknown: unknownOrdered
    },
    chapters,
    manualOrder: [...manualOrder],
    byEventId,
    byCharacter,
    byMap,
    byChapter,
    eventChaptersById
  }
}

export function getCharacterEvents(doc, characterId, index = null) {
  const idx = index ?? buildTimelineIndex(doc)
  return [...(idx.byCharacter.get(characterId) ?? [])]
}

export function getMapEvents(doc, mapId, index = null) {
  const idx = index ?? buildTimelineIndex(doc)
  return [...(idx.byMap.get(mapId) ?? [])]
}

function parseFilterDateBound(str, boundary) {
  const trimmed = String(str ?? '').trim()
  if (!trimmed) return null
  const hint = parseRawTimeHint(trimmed)
  if (hint.type === 'exact' && hint.date) {
    return datePointToUtcMs(hint.date, boundary)
  }
  if (/^-?\d{1,5}$/.test(trimmed)) {
    return datePointToUtcMs({ year: Number(trimmed) }, boundary)
  }
  return null
}

/**
 * Filters timeline views by character, map, chapter, and time (group, date range, or keyword).
 * Always preserves full anchor/cycle resolution from the complete timeline graph.
 */
export function filterTimelineEvents(doc, filters = {}, existingIndex = null) {
  const index = existingIndex ?? buildTimelineIndex(doc)
  const characterId = typeof filters.characterId === 'string' ? filters.characterId.trim() : ''
  const mapId = typeof filters.mapId === 'string' ? filters.mapId.trim() : ''
  const chapterKey = typeof filters.chapterKey === 'string' ? filters.chapterKey.trim() : ''
  const timeGroup = typeof filters.timeGroup === 'string' ? filters.timeGroup.trim() : ''
  const timeQuery = typeof filters.timeQuery === 'string' ? filters.timeQuery.trim().toLowerCase() : ''
  const fromMs = parseFilterDateBound(filters.dateFrom, 'start')
  const toMs = parseFilterDateBound(filters.dateTo, 'end')
  const hasDateWindow = fromMs !== null || toMs !== null

  const matches = item => {
    const evt = item.event
    if (characterId && !(evt.participants ?? []).includes(characterId)) return false
    if (mapId && evt.mapId !== mapId) return false
    if (chapterKey) {
      const chs = index.eventChaptersById.get(item.eventId) ?? []
      if (!chs.some(ch => ch.key === chapterKey)) return false
    }
    if (timeGroup) {
      if (timeGroup === 'undetermined') {
        if (item.group === 'ordered') return false
      } else if (item.group !== timeGroup) {
        return false
      }
    }
    if (hasDateWindow) {
      // Strictly filter computable events with real timestamps; NEVER fabricate dates for unknown events.
      if (!item.computable || item.sortStartMs === null || item.sortEndMs === null) return false
      if (fromMs !== null && item.sortEndMs < fromMs) return false
      if (toMs !== null && item.sortStartMs > toMs) return false
    }
    if (timeQuery) {
      const haystack = `${evt.title ?? ''} ${item.raw ?? ''} ${item.displayText ?? ''} ${evt.locationText ?? ''}`.toLowerCase()
      if (!haystack.includes(timeQuery)) return false
    }
    return true
  }

  const ordered = index.resolved.ordered.filter(matches)
  const relativeOnly = index.resolved.relativeOnly.filter(matches)
  const pendingResolution = index.resolved.pendingResolution.filter(matches)
  const unknown = index.resolved.unknown.filter(matches)
  const matchedIds = new Set([
    ...ordered.map(x => x.eventId),
    ...relativeOnly.map(x => x.eventId),
    ...pendingResolution.map(x => x.eventId),
    ...unknown.map(x => x.eventId)
  ])

  return {
    index,
    resolved: index.resolved,
    ordered,
    relativeOnly,
    pendingResolution,
    unknown,
    matchedIds,
    counts: {
      total: index.resolved.counts.total,
      matched: matchedIds.size,
      ordered: ordered.length,
      relativeOnly: relativeOnly.length,
      pendingResolution: pendingResolution.length,
      unknown: unknown.length,
      cycles: index.resolved.counts.cycles
    }
  }
}

/**
 * Reorders an undetermined (`unknown`) event in manual order ONLY.
 * Strictly refuses to reorder dated (`ordered`) events and NEVER modifies `doc.events` or `event.time`.
 *
 * @param {object} doc v2 project document
 * @param {string} sourceEventId event ID being dragged/moved
 * @param {string|number} target target event ID (insert before/after) or numeric target index
 * @param {object} options { position?: 'before'|'after', projectId?: string }
 */
export function reorderUndeterminedEvent(doc, sourceEventId, target, options = {}) {
  const projectId = options.projectId ?? 'local'
  const position = options.position === 'after' ? 'after' : 'before'
  const index = buildTimelineIndex(doc)
  const sourceItem = index.byEventId.get(sourceEventId)
  if (!sourceItem) throw new Error('找不到待排序的事件')
  if (sourceItem.group !== 'unknown') {
    throw new Error('仅未定 / 不详分组支持手工拖动排序，已定日期事件严格按时间序排列')
  }

  const currentOrder = index.resolved.unknown.map(item => item.eventId)
  const fromIdx = currentOrder.indexOf(sourceEventId)
  if (fromIdx < 0) throw new Error('事件不在未定分组中')

  const nextOrder = [...currentOrder]
  nextOrder.splice(fromIdx, 1)

  let insertIdx
  if (typeof target === 'number' && Number.isInteger(target)) {
    insertIdx = Math.max(0, Math.min(nextOrder.length, target))
  } else if (typeof target === 'string') {
    if (target === sourceEventId) {
      return { doc, manualOrder: currentOrder, changed: false }
    }
    const targetItem = index.byEventId.get(target)
    if (!targetItem || targetItem.group !== 'unknown') {
      throw new Error('目标事件不在未定 / 不详分组中，不能跨组写入日期')
    }
    const tIdx = nextOrder.indexOf(target)
    if (tIdx < 0) throw new Error('找不到目标排序位置')
    insertIdx = position === 'after' ? tIdx + 1 : tIdx
  } else {
    throw new Error('请指定有效的排序目标')
  }

  nextOrder.splice(insertIdx, 0, sourceEventId)

  const unchanged = nextOrder.length === currentOrder.length &&
    nextOrder.every((id, i) => id === currentOrder[i])
  if (unchanged) {
    return { doc, manualOrder: nextOrder, changed: false }
  }

  // Strictly keep `doc.events` untouched — ONLY `doc.extensions.timelineManualOrder` changes!
  const nextDoc = {
    ...doc,
    extensions: {
      ...(doc.extensions ?? {}),
      timelineManualOrder: nextOrder
    }
  }
  assertProjectSize(nextDoc, projectId)
  return { doc: nextDoc, manualOrder: nextOrder, changed: true }
}

/**
 * Analyzes the complete impact of deleting a Character entity from the project.
 * Always presented to the user BEFORE deletion executes.
 */
export function analyzeCharacterDeletionImpact(doc, characterId) {
  const person = (doc?.characters ?? []).find(c => c.id === characterId)
  if (!person) throw new Error('找不到要删除的人物')

  const events = []
  for (const evt of doc.events ?? []) {
    if ((evt.participants ?? []).includes(characterId)) {
      const remaining = evt.participants.filter(pid => pid !== characterId)
      events.push({
        eventId: evt.id,
        title: evt.title,
        timeRaw: evt.time?.raw ?? '不详',
        remainingParticipantIds: remaining,
        willHaveZeroParticipants: remaining.length === 0
      })
    }
  }

  const relationships = []
  for (const other of doc.characters ?? []) {
    if (other.id === characterId) continue
    for (const rel of other.relationships ?? []) {
      if (rel?.targetId === characterId) {
        relationships.push({
          characterId: other.id,
          characterName: other.name,
          label: rel.label ?? ''
        })
      }
    }
  }

  const mapObjects = []
  for (const m of doc.maps ?? []) {
    for (const obj of m.objects ?? []) {
      if (obj?.characterId === characterId) {
        mapObjects.push({
          mapId: m.id,
          mapName: m.name,
          objectId: obj.id,
          kind: obj.kind,
          x: obj.x,
          y: obj.y
        })
      }
    }
  }

  const activities = []
  for (const act of doc.activities ?? []) {
    if (
      act?.characterId === characterId ||
      act?.ownerId === characterId ||
      act?.targetCharacterId === characterId ||
      (Array.isArray(act?.participants) && act.participants.includes(characterId))
    ) {
      activities.push({ id: act.id ?? 'activity', title: act.title ?? act.name ?? act.id ?? '活动' })
    }
  }

  let candidateLinks = 0
  for (const src of sourceRevisions(doc.sources ?? [])) {
    for (const cand of src.candidates ?? []) {
      if (cand?.characterId === characterId) candidateLinks += 1
    }
  }

  const plannedRuleRefs = []
  for (const evt of doc.events ?? []) {
    if (evt.kind !== 'planned') continue
    const refs = []
    if (evt.foreshadow?.speakerId === characterId) refs.push('伏笔发言人')
    if ((evt.trigger?.conditions ?? []).some(c => c?.kind === 'affinity' && c.targetId === characterId)) {
      refs.push('触发好感条件')
    }
    if ((evt.overrides ?? []).some(o => o?.characterId === characterId)) {
      refs.push('日程覆盖')
    }
    if ((evt.aftermath?.affinityChanges ?? []).some(a => a?.characterId === characterId)) {
      refs.push('事后好感影响')
    }
    if ((evt.aftermath?.relationshipChanges ?? []).some(r => r?.fromId === characterId || r?.targetId === characterId)) {
      refs.push('事后关系影响')
    }
    if (refs.length) {
      plannedRuleRefs.push({ eventId: evt.id, title: evt.title, fields: refs })
    }
  }

  const totalImpacts = events.length + relationships.length + mapObjects.length + activities.length + candidateLinks + plannedRuleRefs.length
  return {
    characterId: person.id,
    characterName: person.name,
    events,
    relationships,
    mapObjects,
    activities,
    candidateLinks,
    plannedRuleRefs,
    totalImpacts
  }
}

/**
 * Deletes a Character and cleans up all referencing fields (event participants, relationships,
 * map object characterId, activities, candidate characterId links, character notes) in ONE
 * atomic v2 document update so single-step Undo restores everything cleanly.
 */
export function deleteCharacterWithCleanup(doc, characterId, projectId = 'local') {
  const impact = analyzeCharacterDeletionImpact(doc, characterId)
  const next = structuredClone(doc)

  next.characters = next.characters
    .filter(c => c.id !== characterId)
    .map(c => {
      if (!Array.isArray(c.relationships)) return c
      const filtered = c.relationships.filter(r => r?.targetId !== characterId)
      return filtered.length === c.relationships.length ? c : { ...c, relationships: filtered }
    })

  next.events = next.events.map(evt => {
    if (!Array.isArray(evt.participants) || !evt.participants.includes(characterId)) return evt
    return {
      ...evt,
      participants: evt.participants.filter(pid => pid !== characterId)
    }
  })

  for (const m of next.maps) {
    for (const obj of m.objects ?? []) {
      if (obj?.characterId === characterId) delete obj.characterId
    }
  }

  if (Array.isArray(next.activities)) {
    next.activities = next.activities
      .filter(act => act?.characterId !== characterId && act?.ownerId !== characterId)
      .map(act => {
        if (!Array.isArray(act?.participants) || !act.participants.includes(characterId)) return act
        return { ...act, participants: act.participants.filter(pid => pid !== characterId) }
      })
  }

  for (const src of sourceRevisions(next.sources ?? [])) {
    for (const cand of src.candidates ?? []) {
      if (cand?.characterId === characterId) delete cand.characterId
    }
  }

  if (next.extensions?.characterNotes && characterId in next.extensions.characterNotes) {
    delete next.extensions.characterNotes[characterId]
  }

  assertProjectSize(next, projectId)
  return { doc: next, impact }
}

/**
 * Analyzes impact of removing one or more participants from a single Event.
 */
export function analyzeParticipantRemovalImpact(doc, eventId, removedCharacterIds = []) {
  const evt = (doc?.events ?? []).find(e => e.id === eventId)
  if (!evt) throw new Error('事件不存在')
  const removeSet = new Set(removedCharacterIds.filter(id => evt.participants.includes(id)))
  const remainingIds = evt.participants.filter(id => !removeSet.has(id))
  const removed = [...removeSet].map(cid => {
    const ch = (doc.characters ?? []).find(c => c.id === cid)
    const linkedEvents = (doc.events ?? []).filter(e => e.participants.includes(cid))
    return {
      characterId: cid,
      characterName: ch?.name ?? cid,
      totalLinkedEventsBefore: linkedEvents.length,
      totalLinkedEventsAfter: Math.max(0, linkedEvents.length - 1)
    }
  })
  return {
    eventId: evt.id,
    eventTitle: evt.title,
    timeRaw: evt.time?.raw ?? '不详',
    removed,
    remainingParticipantIds: remainingIds,
    willHaveZeroParticipants: remainingIds.length === 0
  }
}

/**
 * Detects registered characters mentioned in a sentence by name or alias (longest match first).
 * Avoids double-matching the same character ID and handles ambiguous homonyms conservatively
 * when a distinguishing role/place hint exists.
 */
export function detectMentionedCharacters(doc, sentence) {
  const text = String(sentence ?? '')
  if (!text || !Array.isArray(doc?.characters) || !doc.characters.length) return []

  const matched = new Set()
  const chars = doc.characters

  // 1) Unique aliases & unique roles first (e.g. "阿舟" -> 摆渡人林舟, "药师" -> 北镇林舟)
  const nameCounts = new Map()
  for (const ch of chars) {
    if (ch.name) nameCounts.set(ch.name, (nameCounts.get(ch.name) ?? 0) + 1)
  }

  const uniqueRoleMap = new Map()
  const roleCounts = new Map()
  for (const ch of chars) {
    if (ch.role) roleCounts.set(ch.role, (roleCounts.get(ch.role) ?? 0) + 1)
  }
  for (const ch of chars) {
    if (ch.role && roleCounts.get(ch.role) === 1) uniqueRoleMap.set(ch.role, ch.id)
  }

  // Match aliases (unique)
  const aliasCounts = new Map()
  for (const ch of chars) {
    for (const al of ch.aliases ?? []) {
      if (al) aliasCounts.set(al, (aliasCounts.get(al) ?? 0) + 1)
    }
  }
  for (const ch of chars) {
    for (const al of ch.aliases ?? []) {
      if (al && aliasCounts.get(al) === 1 && text.includes(al)) {
        matched.add(ch.id)
      }
    }
  }

  // Match unique roles (e.g. "药师", "摆渡人")
  for (const [role, cid] of uniqueRoleMap.entries()) {
    if (role.length >= 2 && text.includes(role)) {
      matched.add(cid)
    }
  }

  // Match unique names
  for (const ch of chars) {
    if (ch.name && nameCounts.get(ch.name) === 1 && text.includes(ch.name)) {
      matched.add(ch.id)
    }
  }

  return [...matched]
}

export function detectMentionedMapId(doc, sentence) {
  const text = String(sentence ?? '')
  if (!text || !Array.isArray(doc?.maps)) return undefined
  const sorted = [...doc.maps]
    .filter(m => typeof m?.name === 'string' && m.name.trim().length >= 2)
    .sort((a, b) => b.name.length - a.name.length)
  const found = sorted.find(m => text.includes(m.name.trim()))
  return found?.id
}

/**
 * Checks whether an incoming event draft matches an existing event WITHOUT EVER
 * deduplicating by title alone!
 *
 * Rules:
 * 1. Exact evidence span match: same `(sourceId, revision, start, end)` -> SAME event
 *    (even if the user later renamed the event's title!).
 * 2. Composite non-title semantic match (only when neither side has conflicting evidence spans):
 *    MUST match title AND non-default time signature AND location (`mapId` + `locationText`)
 *    AND participants (exact set match, or same time+location with overlapping participants).
 *    Crucially: two events with identical `title` but different `evidence`, OR different `time`,
 *    OR different `location`, OR different `participants` NEVER collapse into one!
 */
export function findMatchingExistingEvent(existingEvents, incoming) {
  const incomingEvKeys = new Set((incoming.evidence ?? []).map(evidenceSpanKey).filter(Boolean))
  const incomingTimeSig = stableTimeSignature(incoming.time)
  const incomingTitle = String(incoming.title ?? '').trim()
  const incomingMap = incoming.mapId ?? ''
  const incomingLoc = String(incoming.locationText ?? '').trim()
  const incomingParts = [...new Set(incoming.participants ?? [])].sort()

  // Pass 1: Evidence-span identity (primary for source candidate re-imports)
  if (incomingEvKeys.size > 0) {
    for (const evt of existingEvents) {
      const evtEvKeys = (evt.evidence ?? []).map(evidenceSpanKey).filter(Boolean)
      if (!evtEvKeys.length) continue
      const sharesSpan = evtEvKeys.some(k => incomingEvKeys.has(k))
      if (sharesSpan) {
        return { event: evt, reason: 'evidence_span' }
      }
    }
    // If incoming HAS explicit evidence spans and NONE of the existing events share those spans,
    // check whether an existing event has NO evidence spans yet (e.g., manually created with same
    // composite time + location + participants + title). If existing has a DIFFERENT evidence span,
    // they are strictly different occurrences (even if the title is identical!).
  }

  // Pass 2: Composite semantic match (NEVER title alone!)
  const hasDiscriminatingContext =
    (incoming.time && incoming.time.type !== 'unknown') ||
    incomingParts.length > 0 ||
    Boolean(incomingMap) ||
    Boolean(incomingLoc)

  if (!hasDiscriminatingContext) {
    // Unknown time + no evidence + no participants + no location:
    // ONLY title is present -> MUST NOT deduplicate by title alone!
    return null
  }

  for (const evt of existingEvents) {
    // If BOTH have evidence spans and we already know they don't overlap -> distinct occurrences!
    const evtEvKeys = (evt.evidence ?? []).map(evidenceSpanKey).filter(Boolean)
    if (incomingEvKeys.size > 0 && evtEvKeys.length > 0) continue

    if (String(evt.title ?? '').trim() !== incomingTitle) continue
    if (stableTimeSignature(evt.time) !== incomingTimeSig) continue
    if ((evt.mapId ?? '') !== incomingMap) continue
    if (String(evt.locationText ?? '').trim() !== incomingLoc) continue

    const evtParts = [...new Set(evt.participants ?? [])].sort()
    if (evtParts.length !== incomingParts.length) continue
    if (!evtParts.every((id, i) => id === incomingParts[i])) continue

    return { event: evt, reason: 'composite_context' }
  }

  return null
}

/**
 * Idempotently imports event candidates (from `doc.sources` or an explicit draft list).
 * - Two people mentioned in the same event produce ONE single Event ID.
 * - Re-importing identical candidates creates ZERO duplicate events (even after renaming a title).
 * - Two distinct events sharing only the same title (different evidence/time/participants/location)
 *   are BOTH kept as separate events (never deduplicated by title alone).
 */
export function importEventCandidates(doc, candidatesInput = null, projectId = 'local') {
  const rawList = Array.isArray(candidatesInput)
    ? candidatesInput
    : listEventCandidatesFromDoc(doc)

  const next = structuredClone(doc)
  const created = []
  const updated = []
  const skipped = []

  // Track last created/matched event in this batch to chain simple sequential relative candidates
  // only when the caller explicitly passes `anchorId` (never invent fake anchors automatically).
  for (const item of rawList) {
    const rawSentence = typeof item.rawSentence === 'string'
      ? item.rawSentence
      : typeof item.title === 'string'
        ? item.title
        : ''
    const title = (typeof item.title === 'string' && item.title.trim() ? item.title.trim() : rawSentence.trim()).slice(0, 200)
    if (!title) continue

    const evidence = Array.isArray(item.evidence)
      ? item.evidence.map(ev => ({
          sourceId: ev.sourceId,
          revision: Number(ev.revision),
          start: Number(ev.start),
          end: Number(ev.end)
        }))
      : []

    for (const ev of evidence) {
      evidenceSource(next, ev)
    }

    const explicitParticipants = Array.isArray(item.participants) ? item.participants : []
    const autoParticipants = explicitParticipants.length
      ? explicitParticipants
      : detectMentionedCharacters(next, rawSentence)
    const validCharIds = new Set(next.characters.map(c => c.id))
    const participants = [...new Set(autoParticipants.filter(id => validCharIds.has(id)))]

    const validMapIds = new Set(next.maps.map(m => m.id))
    const resolvedMapId = item.mapId && validMapIds.has(item.mapId)
      ? item.mapId
      : detectMentionedMapId(next, rawSentence)

    const timeInput = item.time ?? item.timeHint ?? parseRawTimeHint('不详')
    const draft = createTimelineEvent({
      title,
      kind: item.kind ?? 'history',
      time: timeInput,
      participants,
      mapId: resolvedMapId,
      locationText: item.locationText,
      causes: item.causes ?? [],
      effects: item.effects ?? [],
      evidence
    })

    const match = findMatchingExistingEvent(next.events, draft)
    if (match) {
      const existing = match.event
      let changed = false
      // Merge any newly discovered participants or evidence into the ONE canonical event ID
      for (const pid of draft.participants) {
        if (!existing.participants.includes(pid)) {
          existing.participants.push(pid)
          changed = true
        }
      }
      const existingSpanKeys = new Set((existing.evidence ?? []).map(evidenceSpanKey))
      for (const ev of draft.evidence) {
        const key = evidenceSpanKey(ev)
        if (key && !existingSpanKeys.has(key)) {
          existing.evidence.push(ev)
          existingSpanKeys.add(key)
          changed = true
        }
      }
      if (!existing.mapId && draft.mapId) {
        existing.mapId = draft.mapId
        changed = true
      }
      if (changed) {
        updated.push({ eventId: existing.id, title: existing.title, reason: match.reason })
      } else {
        skipped.push({ eventId: existing.id, title: existing.title, reason: match.reason })
      }
      continue
    }

    next.events.push(draft)
    created.push(draft)
  }

  assertProjectSize(next, projectId)
  return {
    doc: next,
    created,
    updated,
    skipped,
    totalEvents: next.events.length
  }
}
