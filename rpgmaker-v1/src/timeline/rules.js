// Plot Rules Engine, History-to-Planned Draft Generation, Release Readiness Validation,
// and Legacy Format Compatibility Diff Report (T03).
// Pure ESM compatible with both Node.js and native browser ES modules.
//
// Core T03 invariants (01_共享约定.md Sections A, B, D, E & 工单/T03.md):
// 1. Historical events (`history`) and planned plot events (`planned`) are strictly independent:
//    - `history` NEVER carries triggers or game-runtime rules (`史实无触发器`).
//    - Authors may generate an independent `planned` draft linked from a `history` event without mutating the history.
// 2. Planned plot rules are purely declarative JSON (fixed_day, recurring, condition, anchored,
//    foreshadow, announcement, schedule overrides, aftermath). ZERO user script execution!
// 3. Missing prerequisites are marked `待补` (`pending`), while invalid rules (recurring period 0,
//    invalid/deleted/cyclic anchors, dangling characters, forbidden scripts) BLOCK release of that planned event.
// 4. Legacy format diff report NEVER fabricates `triggerDay` or missing legacy fields; it reports
//    every affected event ID, field, reason, and actionable option.

import { resolveTimeline } from './events.js'

export const TRIGGER_MODES = ['fixed_day', 'recurring', 'condition', 'anchored']
export const CONDITION_KINDS = ['flag', 'affinity', 'event_done', 'location', 'item', 'stat']
export const CONDITION_OPERATORS = ['eq', 'neq', 'gte', 'gt', 'lte', 'lt', 'has', 'not_has']
export const CONDITION_LOGICS = ['all', 'any']
export const ANNOUNCEMENT_CHANNELS = ['town', 'letter', 'rumor', 'system']

export const TRIGGER_MODE_LABELS = {
  fixed_day: '固定日',
  recurring: '周期触发',
  condition: '条件触发',
  anchored: '锚点触发'
}

export const CONDITION_KIND_LABELS = {
  flag: '剧情标记 (Flag)',
  affinity: '角色好感',
  event_done: '前置事件完成',
  location: '所在地图',
  item: '持有物品',
  stat: '数值属性'
}

export const CONDITION_OPERATOR_LABELS = {
  eq: '等于 (=)',
  neq: '不等于 (!=)',
  gte: '大于等于 (>=)',
  gt: '大于 (>)',
  lte: '小于等于 (<=)',
  lt: '小于 (<)',
  has: '拥有 / 为真',
  not_has: '未拥有 / 为假'
}

export const ANNOUNCEMENT_CHANNEL_LABELS = {
  town: '告示牌 / 城镇公告',
  letter: '信件',
  rumor: '传闻',
  system: '系统提示'
}

const FORBIDDEN_SCRIPT_KEYS = new Set([
  'script',
  'code',
  'eval',
  'js',
  'javascript',
  'expr',
  'expression',
  'fn',
  'func',
  'handler',
  'onTrigger',
  'customScript',
  'rawScript'
])

const isPlainObject = v => v !== null && typeof v === 'object' && !Array.isArray(v)

/**
 * Recursively detects any attempt to embed executable user scripts in event/rule objects.
 * Hard constraint: 不执行用户脚本.
 */
export function detectForbiddenScripts(value, basePath = 'event', seen = new WeakSet()) {
  const issues = []
  if (value === null || typeof value !== 'object') return issues
  if (seen.has(value)) return issues
  seen.add(value)

  if (Array.isArray(value)) {
    value.forEach((item, idx) => {
      issues.push(...detectForbiddenScripts(item, `${basePath}[${idx}]`, seen))
    })
    return issues
  }

  for (const [key, val] of Object.entries(value)) {
    const p = `${basePath}.${key}`
    if (FORBIDDEN_SCRIPT_KEYS.has(key)) {
      issues.push({
        path: p,
        field: p,
        code: 'SCRIPT_FORBIDDEN',
        reason: `禁止嵌入可执行脚本字段 ${key}（系统不执行用户脚本）`
      })
      continue
    }
    if (
      (key === 'kind' || key === 'mode' || key === 'type') &&
      typeof val === 'string' &&
      /^(?:script|js|javascript|eval|code)$/i.test(val.trim())
    ) {
      issues.push({
        path: p,
        field: p,
        code: 'SCRIPT_FORBIDDEN',
        reason: `禁止脚本类型规则 ${key}=${val}（仅支持声明式规则，不执行用户脚本）`
      })
      continue
    }
    if (val && typeof val === 'object') {
      issues.push(...detectForbiddenScripts(val, p, seen))
    }
  }
  return issues
}

function normalizeConditionItem(raw, idx = 0) {
  if (!isPlainObject(raw)) return null
  const id = typeof raw.id === 'string' && raw.id.trim()
    ? raw.id.trim()
    : `cond_${idx + 1}`
  const kind = typeof raw.kind === 'string' ? raw.kind.trim() : ''
  const operator = typeof raw.operator === 'string' && raw.operator.trim()
    ? raw.operator.trim()
    : 'eq'
  const out = { id, kind, operator }
  if (typeof raw.targetId === 'string' && raw.targetId.trim()) out.targetId = raw.targetId.trim()
  if (typeof raw.key === 'string' && raw.key.trim()) out.key = raw.key.trim()
  if (raw.value !== undefined && raw.value !== '') {
    if (typeof raw.value === 'boolean' || typeof raw.value === 'number' || typeof raw.value === 'string') {
      out.value = raw.value
    }
  }
  return out
}

export function normalizePlannedTrigger(raw) {
  if (raw === null || raw === undefined) return undefined
  if (!isPlainObject(raw)) return undefined
  const mode = typeof raw.mode === 'string' ? raw.mode.trim() : ''
  if (!mode) return undefined

  const trigger = { mode }
  if (mode === 'fixed_day') {
    if (raw.day !== undefined && raw.day !== null && raw.day !== '') {
      trigger.day = Number(raw.day)
    } else {
      trigger.day = null
    }
    if (typeof raw.timeOfDay === 'string' && raw.timeOfDay.trim()) {
      trigger.timeOfDay = raw.timeOfDay.trim()
    }
  } else if (mode === 'recurring') {
    if (raw.intervalDays !== undefined && raw.intervalDays !== null && raw.intervalDays !== '') {
      trigger.intervalDays = Number(raw.intervalDays)
    } else {
      trigger.intervalDays = null
    }
    if (raw.startDay !== undefined && raw.startDay !== null && raw.startDay !== '') {
      trigger.startDay = Number(raw.startDay)
    }
    if (raw.maxRuns !== undefined && raw.maxRuns !== null && raw.maxRuns !== '') {
      trigger.maxRuns = Number(raw.maxRuns)
    }
  } else if (mode === 'anchored') {
    trigger.anchorEventId = typeof raw.anchorEventId === 'string' && raw.anchorEventId.trim()
      ? raw.anchorEventId.trim()
      : null
    if (raw.offsetDays !== undefined && raw.offsetDays !== null && raw.offsetDays !== '') {
      trigger.offsetDays = Number(raw.offsetDays)
    } else {
      trigger.offsetDays = 0
    }
  }

  const logic = CONDITION_LOGICS.includes(raw.logic) ? raw.logic : 'all'
  const conditions = Array.isArray(raw.conditions)
    ? raw.conditions.map((c, idx) => normalizeConditionItem(c, idx)).filter(Boolean)
    : []

  if (mode === 'condition' || conditions.length > 0) {
    trigger.logic = logic
    trigger.conditions = conditions
  }

  return trigger
}

export function normalizeForeshadow(raw) {
  if (!isPlainObject(raw)) return undefined
  const enabled = raw.enabled === undefined ? true : Boolean(raw.enabled)
  const text = typeof raw.text === 'string' ? raw.text.trim() : ''
  const speakerId = typeof raw.speakerId === 'string' && raw.speakerId.trim() ? raw.speakerId.trim() : undefined
  const mapId = typeof raw.mapId === 'string' && raw.mapId.trim() ? raw.mapId.trim() : undefined
  const leadDays = raw.leadDays !== undefined && raw.leadDays !== null && raw.leadDays !== ''
    ? Number(raw.leadDays)
    : undefined

  if (!enabled && !text && !speakerId && !mapId && leadDays === undefined) {
    return undefined
  }
  const out = { enabled, text }
  if (leadDays !== undefined) out.leadDays = leadDays
  if (speakerId) out.speakerId = speakerId
  if (mapId) out.mapId = mapId
  return out
}

export function normalizeAnnouncement(raw) {
  if (!isPlainObject(raw)) return undefined
  const enabled = raw.enabled === undefined ? true : Boolean(raw.enabled)
  const channel = typeof raw.channel === 'string' && raw.channel.trim() ? raw.channel.trim() : 'town'
  const title = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : undefined
  const text = typeof raw.text === 'string' ? raw.text.trim() : ''
  const leadDays = raw.leadDays !== undefined && raw.leadDays !== null && raw.leadDays !== ''
    ? Number(raw.leadDays)
    : undefined

  if (!enabled && !text && !title && leadDays === undefined) {
    return undefined
  }
  const out = { enabled, channel, text }
  if (title) out.title = title
  if (leadDays !== undefined) out.leadDays = leadDays
  return out
}

export function normalizeScheduleOverrides(rawList) {
  if (!Array.isArray(rawList) || !rawList.length) return undefined
  const out = []
  rawList.forEach((raw, idx) => {
    if (!isPlainObject(raw)) return
    const id = typeof raw.id === 'string' && raw.id.trim()
      ? raw.id.trim()
      : `ovr_${idx + 1}`
    const item = {
      id,
      characterId: typeof raw.characterId === 'string' ? raw.characterId.trim() : '',
      mapId: typeof raw.mapId === 'string' ? raw.mapId.trim() : '',
      anchorId: typeof raw.anchorId === 'string' ? raw.anchorId.trim() : '',
      startMinute: raw.startMinute !== undefined && raw.startMinute !== null && raw.startMinute !== ''
        ? Number(raw.startMinute)
        : 480,
      endMinute: raw.endMinute !== undefined && raw.endMinute !== null && raw.endMinute !== ''
        ? Number(raw.endMinute)
        : 720,
      priority: raw.priority !== undefined && raw.priority !== null && raw.priority !== ''
        ? Number(raw.priority)
        : 10
    }
    if (raw.day !== undefined && raw.day !== null && raw.day !== '') {
      item.day = Number(raw.day)
    }
    if (typeof raw.activityId === 'string' && raw.activityId.trim()) {
      item.activityId = raw.activityId.trim()
    }
    if (typeof raw.condition === 'string' && raw.condition.trim()) {
      item.condition = raw.condition.trim()
    }
    out.push(item)
  })
  return out.length ? out : undefined
}

export function normalizeAftermath(raw) {
  if (!isPlainObject(raw)) return undefined
  const summary = typeof raw.summary === 'string' && raw.summary.trim() ? raw.summary.trim() : undefined
  const setFlags = Array.isArray(raw.setFlags)
    ? raw.setFlags
        .filter(isPlainObject)
        .map(f => ({
          key: typeof f.key === 'string' ? f.key.trim() : '',
          value: f.value === undefined ? true : f.value
        }))
    : []
  const affinityChanges = Array.isArray(raw.affinityChanges)
    ? raw.affinityChanges
        .filter(isPlainObject)
        .map(a => ({
          characterId: typeof a.characterId === 'string' ? a.characterId.trim() : '',
          delta: a.delta !== undefined && a.delta !== null && a.delta !== '' ? Number(a.delta) : NaN
        }))
    : []
  const relationshipChanges = Array.isArray(raw.relationshipChanges)
    ? raw.relationshipChanges
        .filter(isPlainObject)
        .map(r => ({
          fromId: typeof r.fromId === 'string' ? r.fromId.trim() : '',
          targetId: typeof r.targetId === 'string' ? r.targetId.trim() : '',
          label: typeof r.label === 'string' ? r.label.trim() : ''
        }))
    : []
  const unlockEventIds = Array.isArray(raw.unlockEventIds)
    ? [...new Set(raw.unlockEventIds.filter(id => typeof id === 'string' && id.trim()).map(id => id.trim()))]
    : []

  if (!summary && !setFlags.length && !affinityChanges.length && !relationshipChanges.length && !unlockEventIds.length) {
    return undefined
  }
  const out = {}
  if (summary) out.summary = summary
  if (setFlags.length) out.setFlags = setFlags
  if (affinityChanges.length) out.affinityChanges = affinityChanges
  if (relationshipChanges.length) out.relationshipChanges = relationshipChanges
  if (unlockEventIds.length) out.unlockEventIds = unlockEventIds
  return out
}

/**
 * Schema-level structural check for T03 plot rule fields (invoked from `events.js` -> `schema.js`).
 * Enforces hard structural invariants while allowing draft `待补` / invalid-business-rule states
 * (like `intervalDays: 0`, missing anchor, or deleted character in aftermath/override) to be saved
 * as drafts and explicitly BLOCKED at publish time.
 */
export function plannedRuleSchemaIssues(evt, path = 'event') {
  const issues = []
  if (!isPlainObject(evt)) return issues

  // 1) Hard ban on executable scripts anywhere in the event
  for (const sc of detectForbiddenScripts(evt, path)) {
    issues.push({ path: sc.path, reason: 'script_forbidden' })
  }

  // 2) Hard separation: `history` MUST NEVER carry `trigger` or planned-only game rules
  if (evt.kind === 'history') {
    if (evt.trigger !== undefined && evt.trigger !== null) {
      issues.push({ path: `${path}.trigger`, reason: 'history_must_not_have_trigger' })
    }
    for (const forbidden of ['foreshadow', 'announcement', 'overrides', 'aftermath', 'sourceHistoryId']) {
      if (evt[forbidden] !== undefined && evt[forbidden] !== null) {
        issues.push({ path: `${path}.${forbidden}`, reason: 'history_must_not_have_planned_rules' })
      }
    }
    return issues
  }

  // 3) Structural type checks on `planned` fields
  if (evt.sourceHistoryId !== undefined && evt.sourceHistoryId !== null && typeof evt.sourceHistoryId !== 'string') {
    issues.push({ path: `${path}.sourceHistoryId`, reason: 'expected_string' })
  }
  if (evt.trigger !== undefined && evt.trigger !== null && !isPlainObject(evt.trigger)) {
    issues.push({ path: `${path}.trigger`, reason: 'expected_object' })
  }
  if (evt.foreshadow !== undefined && evt.foreshadow !== null && !isPlainObject(evt.foreshadow)) {
    issues.push({ path: `${path}.foreshadow`, reason: 'expected_object' })
  }
  if (evt.announcement !== undefined && evt.announcement !== null && !isPlainObject(evt.announcement)) {
    issues.push({ path: `${path}.announcement`, reason: 'expected_object' })
  }
  if (evt.overrides !== undefined && evt.overrides !== null && !Array.isArray(evt.overrides)) {
    issues.push({ path: `${path}.overrides`, reason: 'expected_array' })
  }
  if (evt.aftermath !== undefined && evt.aftermath !== null && !isPlainObject(evt.aftermath)) {
    issues.push({ path: `${path}.aftermath`, reason: 'expected_object' })
  }

  return issues
}

/**
 * Generates an independent `planned` plot draft derived from an existing `history` event.
 * - Never mutates the original `history` event or `doc`.
 * - Links `sourceHistoryId` and `causes: [historyEvent.id]` so provenance & causal relationships stay traceable.
 * - Initializes with `trigger: undefined` (marked `待补`) so the author explicitly configures plot rules.
 */
export function createPlannedDraftFromHistory(doc, historyEventId, overrides = {}) {
  const historyEvent = (doc?.events ?? []).find(e => e.id === historyEventId)
  if (!historyEvent) {
    throw new Error('找不到源史实事件')
  }
  if (historyEvent.kind !== 'history') {
    throw new Error('只能从史实事件生成关联剧情草稿')
  }

  const draftId = typeof overrides.id === 'string' && overrides.id.trim()
    ? overrides.id.trim()
    : `evt_${crypto.randomUUID()}`
  const title = typeof overrides.title === 'string' && overrides.title.trim()
    ? overrides.title.trim()
    : `${historyEvent.title}（剧情草稿）`

  const draft = {
    id: draftId,
    title,
    kind: 'planned',
    sourceHistoryId: historyEvent.id,
    time: overrides.time ?? {
      type: 'relative',
      raw: `承接「${historyEvent.title}」`,
      precision: 'vague',
      anchorId: historyEvent.id,
      relation: 'after',
      offset: { amount: null, unit: 'vague', vague: true }
    },
    participants: Array.isArray(overrides.participants)
      ? [...new Set(overrides.participants)]
      : [...(historyEvent.participants ?? [])],
    causes: Array.isArray(overrides.causes)
      ? [...new Set(overrides.causes)]
      : [historyEvent.id],
    effects: Array.isArray(overrides.effects) ? [...new Set(overrides.effects)] : [],
    evidence: Array.isArray(overrides.evidence) ? overrides.evidence.map(e => ({ ...e })) : []
  }

  if (overrides.mapId !== undefined) {
    if (overrides.mapId) draft.mapId = overrides.mapId
  } else if (historyEvent.mapId) {
    draft.mapId = historyEvent.mapId
  }

  if (overrides.locationText !== undefined) {
    if (overrides.locationText) draft.locationText = overrides.locationText
  } else if (historyEvent.locationText) {
    draft.locationText = historyEvent.locationText
  }

  if (overrides.trigger !== undefined) {
    const t = normalizePlannedTrigger(overrides.trigger)
    if (t) draft.trigger = t
  }
  if (overrides.foreshadow !== undefined) {
    const f = normalizeForeshadow(overrides.foreshadow)
    if (f) draft.foreshadow = f
  }
  if (overrides.announcement !== undefined) {
    const a = normalizeAnnouncement(overrides.announcement)
    if (a) draft.announcement = a
  }
  if (overrides.overrides !== undefined) {
    const o = normalizeScheduleOverrides(overrides.overrides)
    if (o) draft.overrides = o
  }
  if (overrides.aftermath !== undefined) {
    const af = normalizeAftermath(overrides.aftermath)
    if (af) draft.aftermath = af
  }

  return draft
}

/**
 * Evaluates a single event's plot rules, references, blocking errors, and `待补` prerequisites.
 */
export function evaluateEventRules(doc, evt, options = {}) {
  const charById = new Map((doc?.characters ?? []).map(c => [c.id, c]))
  const mapById = new Map((doc?.maps ?? []).map(m => [m.id, m]))
  const activityById = new Map((doc?.activities ?? []).map(a => [a.id, a]))
  const eventById = new Map((doc?.events ?? []).map(e => [e.id, e]))
  const resolvedTimeline = options.resolvedTimeline ?? resolveTimeline(doc?.events ?? [])
  const resolvedItem = resolvedTimeline.byId.get(evt?.id) ?? null

  const blockingIssues = []
  const pendingPrerequisites = []
  const referencedCharacterIds = new Set()
  const referencedMapIds = new Set()
  const referencedEventIds = new Set()

  const addBlock = (field, code, reason) => {
    blockingIssues.push({ eventId: evt?.id ?? 'unknown', field, code, reason })
  }
  const addPending = (field, code, reason) => {
    pendingPrerequisites.push({ eventId: evt?.id ?? 'unknown', field, code, reason })
  }

  if (!isPlainObject(evt) || typeof evt.id !== 'string' || !evt.id.trim()) {
    addBlock('$', 'INVALID_EVENT', '事件对象无效或缺少 ID')
    return {
      eventId: evt?.id ?? 'unknown',
      title: evt?.title ?? '',
      kind: evt?.kind ?? 'history',
      status: 'blocked',
      canPublish: false,
      hasTrigger: false,
      blockingIssues,
      pendingPrerequisites,
      referencedCharacterIds: [],
      referencedMapIds: [],
      referencedEventIds: []
    }
  }

  // 0) Hard ban on executable scripts
  for (const sc of detectForbiddenScripts(evt, `events[${evt.id}]`)) {
    addBlock(sc.field, sc.code, sc.reason)
  }

  // 1) Participants (dangling characters block release!)
  for (const pid of evt.participants ?? []) {
    if (!charById.has(pid)) {
      addBlock('participants', 'DANGLING_CHARACTER', `参与人物 ${pid} 不存在（悬空角色）`)
    } else {
      referencedCharacterIds.add(pid)
    }
  }

  // 2) Map reference
  if (evt.mapId) {
    if (!mapById.has(evt.mapId)) {
      addBlock('mapId', 'INVALID_ANCHOR', `关联地图 ${evt.mapId} 不存在`)
    } else {
      referencedMapIds.add(evt.mapId)
    }
  }

  // 3) Relative time anchor checks (missing/deleted anchor or cycle -> INVALID_ANCHOR)
  if (evt.time?.type === 'relative') {
    if (evt.time.anchorId) {
      referencedEventIds.add(evt.time.anchorId)
    }
    if (resolvedItem?.status === 'unresolved_missing_anchor') {
      addBlock('time.anchorId', 'INVALID_ANCHOR', `时间锚点无效或已删除（${evt.time.anchorId ?? '未指定'}）`)
    } else if (resolvedItem?.status === 'unresolved_cycle') {
      addBlock('time.anchorId', 'INVALID_ANCHOR', `时间锚点存在循环引用（${resolvedItem.cycleText ?? evt.time.anchorId}）`)
    } else if (evt.kind === 'planned' && resolvedItem?.status === 'unresolved_anchor_unknown') {
      addPending('time.anchorId', 'ANCHOR_TIME_UNKNOWN', '时间锚点事件时间不详，建议确认剧情触发前提')
    }
  }

  // 4) Causes & Effects references
  for (const cid of evt.causes ?? []) {
    if (!eventById.has(cid)) {
      addBlock('causes', 'MISSING_EVENT_REF', `前因事件 ${cid} 不存在`)
    } else {
      referencedEventIds.add(cid)
    }
  }
  for (const eid of evt.effects ?? []) {
    if (!eventById.has(eid)) {
      addBlock('effects', 'MISSING_EVENT_REF', `后果事件 ${eid} 不存在`)
    } else {
      referencedEventIds.add(eid)
    }
  }

  // 5) Strict history vs planned split
  if (evt.kind === 'history') {
    if (evt.trigger !== undefined && evt.trigger !== null) {
      addBlock('trigger', 'HISTORY_HAS_TRIGGER', '史实事件禁止携带触发器（史实与游戏剧情计划须保持独立）')
    }
    for (const forbidden of ['foreshadow', 'announcement', 'overrides', 'aftermath', 'sourceHistoryId']) {
      if (evt[forbidden] !== undefined && evt[forbidden] !== null) {
        addBlock(forbidden, 'HISTORY_HAS_PLANNED_RULE', `史实事件禁止配置剧情计划字段 ${forbidden}`)
      }
    }
    const status = blockingIssues.length ? 'blocked' : pendingPrerequisites.length ? 'pending' : 'ready'
    return {
      eventId: evt.id,
      title: evt.title,
      kind: 'history',
      status,
      canPublish: status === 'ready',
      hasTrigger: false,
      blockingIssues,
      pendingPrerequisites,
      referencedCharacterIds: [...referencedCharacterIds],
      referencedMapIds: [...referencedMapIds],
      referencedEventIds: [...referencedEventIds]
    }
  }

  // === Planned Event Rule Checks ===
  if (evt.sourceHistoryId) {
    const srcEvt = eventById.get(evt.sourceHistoryId)
    if (!srcEvt) {
      addBlock('sourceHistoryId', 'INVALID_ANCHOR', `关联的源史实事件 ${evt.sourceHistoryId} 不存在`)
    } else if (srcEvt.kind !== 'history') {
      addBlock('sourceHistoryId', 'INVALID_SOURCE_HISTORY', `源事件 ${evt.sourceHistoryId} 不是史实事件`)
    } else {
      referencedEventIds.add(evt.sourceHistoryId)
    }
  }

  // Trigger validation
  const trigger = evt.trigger
  if (!trigger || !isPlainObject(trigger) || !trigger.mode) {
    addPending('trigger', 'MISSING_TRIGGER', '缺少触发规则（请配置固定日、周期、条件或锚点触发）')
  } else {
    const mode = trigger.mode
    if (!TRIGGER_MODES.includes(mode)) {
      addBlock('trigger.mode', 'INVALID_TRIGGER_MODE', `不支持的触发模式：${mode}`)
    }

    if (mode === 'fixed_day') {
      if (trigger.day === null || trigger.day === undefined || trigger.day === '') {
        addPending('trigger.day', 'MISSING_FIXED_DAY', '固定日触发缺少具体天数（待补）')
      } else if (!Number.isInteger(trigger.day) || trigger.day <= 0) {
        addBlock('trigger.day', 'INVALID_FIXED_DAY', `固定日必须为正整数（当前值：${trigger.day}）`)
      }
    }

    if (mode === 'recurring') {
      if (trigger.intervalDays === null || trigger.intervalDays === undefined || trigger.intervalDays === '') {
        addPending('trigger.intervalDays', 'MISSING_PERIOD_DAYS', '周期触发缺少周期天数（待补）')
      } else if (trigger.intervalDays === 0) {
        addBlock('trigger.intervalDays', 'INVALID_PERIOD_ZERO', '周期不能为 0，已阻止该剧情发布')
      } else if (!Number.isInteger(trigger.intervalDays) || trigger.intervalDays < 0) {
        addBlock('trigger.intervalDays', 'INVALID_PERIOD', `周期天数必须为正整数（当前值：${trigger.intervalDays}）`)
      }
      if (trigger.startDay !== undefined && trigger.startDay !== null && trigger.startDay !== '') {
        if (!Number.isInteger(trigger.startDay) || trigger.startDay <= 0) {
          addBlock('trigger.startDay', 'INVALID_START_DAY', `起始日必须为正整数（当前值：${trigger.startDay}）`)
        }
      }
      if (trigger.maxRuns !== undefined && trigger.maxRuns !== null && trigger.maxRuns !== '') {
        if (!Number.isInteger(trigger.maxRuns) || trigger.maxRuns <= 0) {
          addBlock('trigger.maxRuns', 'INVALID_MAX_RUNS', `最大触发次数必须为正整数（当前值：${trigger.maxRuns}）`)
        }
      }
    }

    if (mode === 'anchored') {
      const aid = typeof trigger.anchorEventId === 'string' ? trigger.anchorEventId.trim() : ''
      if (!aid) {
        addPending('trigger.anchorEventId', 'MISSING_ANCHOR_PREREQUISITE', '锚点触发未选择锚点事件（待补）')
      } else if (aid === evt.id) {
        addBlock('trigger.anchorEventId', 'INVALID_ANCHOR', '触发锚点不能指向事件自身')
      } else if (!eventById.has(aid)) {
        addBlock('trigger.anchorEventId', 'INVALID_ANCHOR', `触发锚点事件 ${aid} 不存在或已删除（无效锚点）`)
      } else {
        const anchorRes = resolvedTimeline.byId.get(aid)
        if (anchorRes && (anchorRes.status === 'unresolved_missing_anchor' || anchorRes.status === 'unresolved_cycle')) {
          addBlock('trigger.anchorEventId', 'INVALID_ANCHOR', `触发锚点事件「${eventById.get(aid).title}」本身处于无效/循环状态`)
        } else {
          referencedEventIds.add(aid)
        }
      }
      if (trigger.offsetDays !== undefined && trigger.offsetDays !== null && trigger.offsetDays !== '') {
        if (!Number.isInteger(trigger.offsetDays) || trigger.offsetDays < 0) {
          addBlock('trigger.offsetDays', 'INVALID_ANCHOR_OFFSET', `锚点偏移天数必须为非负整数（当前值：${trigger.offsetDays}）`)
        }
      }
    }

    const conds = Array.isArray(trigger.conditions) ? trigger.conditions : []
    if (mode === 'condition' && conds.length === 0) {
      addPending('trigger.conditions', 'MISSING_PREREQUISITE_CONDITION', '条件触发缺少至少一条前提条件（待补）')
    }
    if (trigger.logic !== undefined && !CONDITION_LOGICS.includes(trigger.logic)) {
      addBlock('trigger.logic', 'INVALID_CONDITION', `不支持的条件组合逻辑：${trigger.logic}`)
    }

    conds.forEach((c, idx) => {
      const cp = `trigger.conditions[${idx}]`
      if (!isPlainObject(c)) {
        addBlock(cp, 'INVALID_CONDITION', '条件条目必须是对象')
        return
      }
      if (!CONDITION_KINDS.includes(c.kind)) {
        addBlock(`${cp}.kind`, 'INVALID_CONDITION', `不支持的条件类型：${c.kind || '空'}`)
        return
      }
      if (!CONDITION_OPERATORS.includes(c.operator)) {
        addBlock(`${cp}.operator`, 'INVALID_CONDITION', `不支持的比较运算符：${c.operator}`)
      }
      if (c.kind === 'flag' || c.kind === 'item' || c.kind === 'stat') {
        if (!c.key) {
          addPending(`${cp}.key`, 'MISSING_CONDITION_TARGET', `第 ${idx + 1} 条条件缺少键名（待补）`)
        }
      }
      if (c.kind === 'affinity') {
        if (!c.targetId) {
          addPending(`${cp}.targetId`, 'MISSING_CONDITION_TARGET', `第 ${idx + 1} 条好感条件缺少目标角色（待补）`)
        } else if (!charById.has(c.targetId)) {
          addBlock(`${cp}.targetId`, 'DANGLING_CHARACTER', `好感条件引用的角色 ${c.targetId} 不存在（悬空角色）`)
        } else {
          referencedCharacterIds.add(c.targetId)
        }
        if (c.value === undefined || c.value === '' || !Number.isFinite(Number(c.value))) {
          addPending(`${cp}.value`, 'MISSING_CONDITION_VALUE', `第 ${idx + 1} 条好感条件缺少数值阈值（待补）`)
        }
      }
      if (c.kind === 'event_done') {
        if (!c.targetId) {
          addPending(`${cp}.targetId`, 'MISSING_CONDITION_TARGET', `第 ${idx + 1} 条前置事件条件缺少目标事件（待补）`)
        } else if (!eventById.has(c.targetId)) {
          addBlock(`${cp}.targetId`, 'INVALID_ANCHOR', `条件引用的前置事件 ${c.targetId} 不存在（无效锚点）`)
        } else if (c.targetId === evt.id) {
          addBlock(`${cp}.targetId`, 'INVALID_ANCHOR', '前置事件条件不能引用事件自身')
        } else {
          referencedEventIds.add(c.targetId)
        }
      }
      if (c.kind === 'location') {
        if (!c.targetId) {
          addPending(`${cp}.targetId`, 'MISSING_CONDITION_TARGET', `第 ${idx + 1} 条地点条件缺少目标地图（待补）`)
        } else if (!mapById.has(c.targetId)) {
          addBlock(`${cp}.targetId`, 'INVALID_ANCHOR', `地点条件引用的地图 ${c.targetId} 不存在`)
        } else {
          referencedMapIds.add(c.targetId)
        }
      }
    })
  }

  // Foreshadow validation (伏笔)
  if (evt.foreshadow && isPlainObject(evt.foreshadow) && evt.foreshadow.enabled !== false) {
    const f = evt.foreshadow
    if (!f.text || !f.text.trim()) {
      addPending('foreshadow.text', 'MISSING_FORESHADOW_TEXT', '已启用伏笔但缺少伏笔内容（待补）')
    }
    if (f.leadDays !== undefined && (!Number.isInteger(f.leadDays) || f.leadDays < 0)) {
      addBlock('foreshadow.leadDays', 'INVALID_FORESHADOW', `伏笔提前天数必须为非负整数（当前值：${f.leadDays}）`)
    }
    if (f.speakerId) {
      if (!charById.has(f.speakerId)) {
        addBlock('foreshadow.speakerId', 'DANGLING_CHARACTER', `伏笔发言角色 ${f.speakerId} 不存在（悬空角色）`)
      } else {
        referencedCharacterIds.add(f.speakerId)
      }
    }
    if (f.mapId) {
      if (!mapById.has(f.mapId)) {
        addBlock('foreshadow.mapId', 'INVALID_ANCHOR', `伏笔关联地图 ${f.mapId} 不存在`)
      } else {
        referencedMapIds.add(f.mapId)
      }
    }
  }

  // Announcement validation (公告)
  if (evt.announcement && isPlainObject(evt.announcement) && evt.announcement.enabled !== false) {
    const a = evt.announcement
    if (!ANNOUNCEMENT_CHANNELS.includes(a.channel)) {
      addBlock('announcement.channel', 'INVALID_ANNOUNCEMENT', `不支持的公告渠道：${a.channel}`)
    }
    if (!a.text || !a.text.trim()) {
      addPending('announcement.text', 'MISSING_ANNOUNCEMENT_TEXT', '已启用公告但缺少公告正文（待补）')
    }
    if (a.leadDays !== undefined && (!Number.isInteger(a.leadDays) || a.leadDays < 0)) {
      addBlock('announcement.leadDays', 'INVALID_ANNOUNCEMENT', `公告提前天数必须为非负整数（当前值：${a.leadDays}）`)
    }
  }

  // Schedule Overrides validation (日程覆盖)
  if (Array.isArray(evt.overrides)) {
    evt.overrides.forEach((ovr, idx) => {
      const op = `overrides[${idx}]`
      if (!isPlainObject(ovr)) {
        addBlock(op, 'INVALID_OVERRIDE', '日程覆盖项必须是对象')
        return
      }
      if (!ovr.characterId) {
        addPending(`${op}.characterId`, 'MISSING_OVERRIDE_TARGET', `第 ${idx + 1} 条日程覆盖缺少目标角色（待补）`)
      } else if (!charById.has(ovr.characterId)) {
        addBlock(`${op}.characterId`, 'DANGLING_CHARACTER', `日程覆盖引用的角色 ${ovr.characterId} 不存在（悬空角色）`)
      } else {
        referencedCharacterIds.add(ovr.characterId)
      }

      if (!ovr.mapId) {
        addPending(`${op}.mapId`, 'MISSING_OVERRIDE_TARGET', `第 ${idx + 1} 条日程覆盖缺少目标地图（待补）`)
      } else if (!mapById.has(ovr.mapId)) {
        addBlock(`${op}.mapId`, 'INVALID_ANCHOR', `日程覆盖引用的地图 ${ovr.mapId} 不存在（无效锚点）`)
      } else {
        referencedMapIds.add(ovr.mapId)
        const targetMap = mapById.get(ovr.mapId)
        if (!ovr.anchorId) {
          addPending(`${op}.anchorId`, 'MISSING_OVERRIDE_TARGET', `第 ${idx + 1} 条日程覆盖缺少地图锚点（待补）`)
        } else if (!(targetMap.objects ?? []).some(o => o.kind === 'anchor' && o.id === ovr.anchorId)) {
          addBlock(`${op}.anchorId`, 'INVALID_ANCHOR', `日程覆盖引用的地图锚点 ${ovr.anchorId} 在地图「${targetMap.name}」中不存在（无效锚点）`)
        }
      }

      if (ovr.activityId && !activityById.has(ovr.activityId)) {
        addBlock(`${op}.activityId`, 'INVALID_OVERRIDE', `日程覆盖引用的活动 ${ovr.activityId} 不存在`)
      }

      if (ovr.day !== undefined && ovr.day !== null && (!Number.isInteger(ovr.day) || ovr.day < 0 || ovr.day > 6)) {
        addBlock(`${op}.day`, 'INVALID_OVERRIDE', `日程覆盖星期值无效（须为 0–6 或留空）`)
      }
      if (
        !Number.isInteger(ovr.startMinute) || ovr.startMinute < 0 || ovr.startMinute >= 1440 ||
        !Number.isInteger(ovr.endMinute) || ovr.endMinute < 0 || ovr.endMinute > 1440 ||
        ovr.startMinute === ovr.endMinute
      ) {
        addBlock(`${op}.startMinute`, 'INVALID_OVERRIDE', '日程覆盖起止分钟无效（须在 0–1440 内且起止不同）')
      }
      if (!Number.isSafeInteger(ovr.priority)) {
        addBlock(`${op}.priority`, 'INVALID_OVERRIDE', '日程覆盖优先级须为整数')
      }
    })
  }

  // Aftermath validation (事后影响)
  if (evt.aftermath && isPlainObject(evt.aftermath)) {
    const af = evt.aftermath
    for (const [idx, flag] of (af.setFlags ?? []).entries()) {
      if (!flag.key) {
        addPending(`aftermath.setFlags[${idx}].key`, 'MISSING_AFTERMATH_TARGET', `第 ${idx + 1} 条事后标记缺少键名（待补）`)
      }
    }
    for (const [idx, aff] of (af.affinityChanges ?? []).entries()) {
      if (!aff.characterId) {
        addPending(`aftermath.affinityChanges[${idx}].characterId`, 'MISSING_AFTERMATH_TARGET', `第 ${idx + 1} 条事后好感影响缺少角色（待补）`)
      } else if (!charById.has(aff.characterId)) {
        addBlock(`aftermath.affinityChanges[${idx}].characterId`, 'DANGLING_CHARACTER', `事后好感影响引用的角色 ${aff.characterId} 不存在（悬空角色）`)
      } else {
        referencedCharacterIds.add(aff.characterId)
      }
      if (!Number.isFinite(aff.delta)) {
        addBlock(`aftermath.affinityChanges[${idx}].delta`, 'INVALID_AFTERMATH', `第 ${idx + 1} 条事后好感变化量须为有效数字`)
      }
    }
    for (const [idx, rel] of (af.relationshipChanges ?? []).entries()) {
      if (!rel.fromId || !rel.targetId || !rel.label) {
        addPending(`aftermath.relationshipChanges[${idx}]`, 'MISSING_AFTERMATH_TARGET', `第 ${idx + 1} 条事后关系变化缺少角色或关系说明（待补）`)
      } else {
        if (!charById.has(rel.fromId)) {
          addBlock(`aftermath.relationshipChanges[${idx}].fromId`, 'DANGLING_CHARACTER', `事后关系源角色 ${rel.fromId} 不存在（悬空角色）`)
        } else {
          referencedCharacterIds.add(rel.fromId)
        }
        if (!charById.has(rel.targetId)) {
          addBlock(`aftermath.relationshipChanges[${idx}].targetId`, 'DANGLING_CHARACTER', `事后关系目标角色 ${rel.targetId} 不存在（悬空角色）`)
        } else {
          referencedCharacterIds.add(rel.targetId)
        }
        if (rel.fromId === rel.targetId) {
          addBlock(`aftermath.relationshipChanges[${idx}]`, 'INVALID_AFTERMATH', '事后关系变更不能指向同一角色自身')
        }
      }
    }
    for (const [idx, uid] of (af.unlockEventIds ?? []).entries()) {
      if (!eventById.has(uid)) {
        addBlock(`aftermath.unlockEventIds[${idx}]`, 'INVALID_ANCHOR', `事后解锁的事件 ${uid} 不存在`)
      } else if (uid === evt.id) {
        addBlock(`aftermath.unlockEventIds[${idx}]`, 'INVALID_ANCHOR', '事后解锁事件不能指向自身')
      } else {
        referencedEventIds.add(uid)
      }
    }
  }

  const status = blockingIssues.length > 0
    ? 'blocked'
    : pendingPrerequisites.length > 0
      ? 'pending'
      : 'ready'

  return {
    eventId: evt.id,
    title: evt.title,
    kind: 'planned',
    status,
    canPublish: status === 'ready',
    hasTrigger: Boolean(evt.trigger && evt.trigger.mode),
    blockingIssues,
    pendingPrerequisites,
    referencedCharacterIds: [...referencedCharacterIds],
    referencedMapIds: [...referencedMapIds],
    referencedEventIds: [...referencedEventIds]
  }
}

/**
 * Evaluates a set of selected events (default: all events in `doc.events`) for release readiness.
 * Also detects cross-selection missing event dependencies (e.g., a planned event whose
 * `causes`/`effects`/`sourceHistoryId`/`trigger.anchorEventId`/`time.anchorId` points to an event
 * outside the selected set).
 */
export function evaluateTimelineRules(doc, selectedEventIds = null) {
  const events = Array.isArray(doc?.events) ? doc.events : []
  const resolvedTimeline = resolveTimeline(events)
  const selectedSet = Array.isArray(selectedEventIds)
    ? new Set(selectedEventIds)
    : new Set(events.map(e => e.id))

  const byEventId = new Map()
  const items = []
  const publishableIds = []
  const blockedIds = []
  const pendingIds = []
  const allBlockingIssues = []
  const allPendingPrerequisites = []

  for (const evt of events) {
    const evalItem = evaluateEventRules(doc, evt, { resolvedTimeline })
    byEventId.set(evt.id, evalItem)
    if (!selectedSet.has(evt.id)) continue
    items.push(evalItem)
    if (evalItem.status === 'ready') publishableIds.push(evt.id)
    else if (evalItem.status === 'blocked') blockedIds.push(evt.id)
    else pendingIds.push(evt.id)
    allBlockingIssues.push(...evalItem.blockingIssues)
    allPendingPrerequisites.push(...evalItem.pendingPrerequisites)
  }

  return {
    resolvedTimeline,
    byEventId,
    items,
    publishableIds,
    blockedIds,
    pendingIds,
    blockingIssues: allBlockingIssues,
    pendingPrerequisites: allPendingPrerequisites,
    canPublishAllSelected: items.length > 0 && blockedIds.length === 0 && pendingIds.length === 0,
    counts: {
      total: items.length,
      ready: publishableIds.length,
      pending: pendingIds.length,
      blocked: blockedIds.length,
      history: items.filter(i => i.kind === 'history').length,
      planned: items.filter(i => i.kind === 'planned').length
    }
  }
}

/**
 * Generates an honest compatibility diff report comparing v2 events against legacy
 * `TimelineEventSchema` (which required `triggerDay` on every record and lacked v2 semantics).
 *
 * HARD CONSTRAINT (T03):
 * - NEVER fabricates `triggerDay`, missing years, or synthetic defaults to satisfy legacy required fields!
 * - Always reports affected event ID, field, reason, and actionable options.
 */
export function buildLegacyTimelineDiffReport(doc, selectedEventIds = null) {
  const allEvents = Array.isArray(doc?.events) ? doc.events : []
  const selectedSet = Array.isArray(selectedEventIds)
    ? new Set(selectedEventIds)
    : new Set(allEvents.map(e => e.id))
  const events = allEvents.filter(e => selectedSet.has(e.id))

  const items = []
  let compatibleCount = 0
  let totalDiffs = 0

  for (const evt of events) {
    const diffs = []
    const legacyMapped = {
      id: evt.id,
      title: evt.title
    }

    // 1) Legacy required `triggerDay` — NEVER fabricate!
    if (evt.kind === 'history') {
      diffs.push({
        eventId: evt.id,
        field: 'triggerDay',
        severity: 'missing_required',
        reason: '史实事件无游戏触发器，绝不用虚构天数补足旧格式必填字段 triggerDay',
        options: [
          '使用 packforge-resource/2 发行年表（原生支持史实无触发器）',
          '若需游戏内触发，请从该史实另行生成独立的计划剧情草稿并配置固定日',
          '在外部接收端升级读取 events/index.json 的 kind=history 字段'
        ]
      })
    } else if (evt.trigger?.mode === 'fixed_day' && Number.isInteger(evt.trigger.day) && evt.trigger.day > 0) {
      // Genuine lossless mapping: author explicitly configured fixed_day!
      legacyMapped.triggerDay = evt.trigger.day
    } else if (evt.trigger?.mode === 'recurring') {
      diffs.push({
        eventId: evt.id,
        field: 'triggerDay',
        severity: 'missing_required',
        reason: '周期触发剧情不对应单一固定天数，不虚构旧格式 triggerDay',
        options: [
          '保持 packforge-resource/2 输出 trigger.mode=recurring 与 intervalDays',
          '若目标仅支持单日触发，请在剧情编辑中手工改为固定日模式'
        ]
      })
      diffs.push({
        eventId: evt.id,
        field: 'trigger.intervalDays',
        severity: 'unsupported_capability',
        reason: '旧格式 TimelineEventSchema 不支持周期触发（recurring / intervalDays）',
        options: ['升级消费端读取 v2 trigger 字段', '在外部适配器中单独实现周期调度']
      })
    } else if (evt.trigger?.mode === 'condition') {
      diffs.push({
        eventId: evt.id,
        field: 'triggerDay',
        severity: 'missing_required',
        reason: '条件触发剧情无固定日期，不虚构旧格式 triggerDay',
        options: ['保持 packforge-resource/2 输出声明式 trigger.conditions', '若确需按日触发请手工补充固定日']
      })
      diffs.push({
        eventId: evt.id,
        field: 'trigger.conditions',
        severity: 'unsupported_capability',
        reason: '旧格式不支持声明式前置条件集合',
        options: ['升级消费端读取 v2 trigger.conditions']
      })
    } else if (evt.trigger?.mode === 'anchored') {
      diffs.push({
        eventId: evt.id,
        field: 'triggerDay',
        severity: 'missing_required',
        reason: '锚点触发剧情依赖前置事件，不虚构旧格式 triggerDay',
        options: ['保持 packforge-resource/2 输出 trigger.anchorEventId 与 offsetDays']
      })
    } else {
      diffs.push({
        eventId: evt.id,
        field: 'triggerDay',
        severity: 'missing_required',
        reason: '计划剧情尚未配置触发规则（待补），不虚构旧格式 triggerDay',
        options: ['先在年表面板补全触发规则后再发行']
      })
    }

    // 2) Rich time semantics vs legacy day number
    if (evt.time && (evt.time.type === 'relative' || evt.time.type === 'range' || evt.time.type === 'unknown' || (evt.time.type === 'exact' && !Number.isInteger(evt.time.date?.year)))) {
      diffs.push({
        eventId: evt.id,
        field: 'time',
        severity: 'unsupported_capability',
        reason: `旧格式不支持 ${evt.time.type} / 部分历法语义时间（原文「${evt.time.raw ?? '不详'}」），不补全年份或天数`,
        options: ['在 packforge-resource/2 中保留 time.raw 与语义结构']
      })
    }

    // 3) Additional conditions on non-condition triggers
    if (evt.kind === 'planned' && evt.trigger && evt.trigger.mode !== 'condition' && (evt.trigger.conditions?.length ?? 0) > 0) {
      diffs.push({
        eventId: evt.id,
        field: 'trigger.conditions',
        severity: 'unsupported_capability',
        reason: `包含 ${evt.trigger.conditions.length} 条附加声明式前置条件，旧格式无对应字段`,
        options: ['使用 packforge-resource/2 完整保留 trigger.conditions']
      })
    }

    // 4) Foreshadow / Announcement / Overrides / Aftermath / Causes & Effects
    if (evt.foreshadow && evt.foreshadow.enabled !== false) {
      diffs.push({
        eventId: evt.id,
        field: 'foreshadow',
        severity: 'unsupported_capability',
        reason: '旧格式不支持伏笔（foreshadow）配置',
        options: ['使用 packforge-resource/2 发行，或由新消费端读取 foreshadow']
      })
    }
    if (evt.announcement && evt.announcement.enabled !== false) {
      diffs.push({
        eventId: evt.id,
        field: 'announcement',
        severity: 'unsupported_capability',
        reason: '旧格式不支持公告（announcement）配置',
        options: ['使用 packforge-resource/2 发行，或由新消费端读取 announcement']
      })
    }
    if (Array.isArray(evt.overrides) && evt.overrides.length > 0) {
      diffs.push({
        eventId: evt.id,
        field: 'overrides',
        severity: 'unsupported_capability',
        reason: `包含 ${evt.overrides.length} 条角色日程覆盖（overrides），旧格式无对应结构`,
        options: ['使用 packforge-resource/2 发行并由日程调度器读取 overrides']
      })
    }
    if (evt.aftermath && isPlainObject(evt.aftermath)) {
      diffs.push({
        eventId: evt.id,
        field: 'aftermath',
        severity: 'unsupported_capability',
        reason: '包含结构化事后影响（aftermath：标记/好感/关系/解锁），旧格式无对应字段',
        options: ['使用 packforge-resource/2 发行并由独立读取器/消费端读取 aftermath']
      })
    }
    if ((evt.causes?.length ?? 0) > 0 || (evt.effects?.length ?? 0) > 0 || evt.sourceHistoryId) {
      diffs.push({
        eventId: evt.id,
        field: 'causes/effects',
        severity: 'unsupported_capability',
        reason: '旧格式不支持事件前因/后果与史实派生关联链',
        options: ['使用 packforge-resource/2 完整保留 causes、effects 与 sourceHistoryId']
      })
    }

    if (diffs.length === 0) compatibleCount += 1
    totalDiffs += diffs.length

    items.push({
      eventId: evt.id,
      title: evt.title,
      kind: evt.kind,
      compatible: diffs.length === 0,
      legacyMapped,
      diffs
    })
  }

  return {
    targetFormat: 'legacy-timeline-v1',
    sourceFormat: 'packforge-resource/2',
    fabricatedFieldsCount: 0,
    summary: {
      totalEvents: events.length,
      compatibleCount,
      diffEventCount: events.length - compatibleCount,
      totalDiffs
    },
    items
  }
}
