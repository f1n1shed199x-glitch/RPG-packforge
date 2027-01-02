// Timeline Events Engine: Historical, Relative, Range, and Unknown Events (T01)
// Pure ESM compatible with both Node.js and native browser ES modules.
//
// Core invariants (01_共享约定.md Section D & 工单/T01.md):
// 1. NEVER uses or requires legacy `triggerDay` on historical events.
// 2. Preserves verbatim original time phrasing (`time.raw`) at all times.
// 3. Parse/insertion order NEVER replaces chronological order.
// 4. Only computes provably determinable dates/ranges; never fabricates missing years or vague offsets
//    (e.g., "三月初" keeps month=3 without inventing a year; "数年后" keeps vague=true, amount=null).
// 5. Missing/unresolvable anchors transition cleanly to `unresolved_missing_anchor` / `unresolved_anchor_unknown` (待解).
// 6. Anchor cycles and cause/effect cycles are detected and reported with the COMPLETE chain (A -> B -> C -> A).

import { MAX_PROJECT_JSON_BYTES, validateDocument } from '../core/schema.js'
import { evidenceSource } from '../characters/card.js'
import {
  detectForbiddenScripts,
  normalizeAftermath,
  normalizeAnnouncement,
  normalizeForeshadow,
  normalizePlannedTrigger,
  normalizeScheduleOverrides,
  plannedRuleSchemaIssues
} from './rules.js'

export const EVENT_KINDS = ['history', 'planned']
export const TIME_TYPES = ['exact', 'range', 'relative', 'unknown']
export const TIME_PRECISIONS = ['year', 'month', 'day', 'hour', 'season', 'vague', 'unknown']
export const RELATIVE_DIRECTIONS = ['after', 'before', 'same']
export const OFFSET_UNITS = ['hour', 'day', 'week', 'month', 'year', 'vague']

export const TIME_TYPE_LABELS = {
  exact: '绝对时间',
  range: '时间区间',
  relative: '相对时间',
  unknown: '时间未知 / 不详'
}

export const PRECISION_LABELS = {
  year: '年',
  month: '月',
  day: '日',
  hour: '时',
  season: '季',
  vague: '模糊',
  unknown: '未知'
}

export const OFFSET_UNIT_LABELS = {
  hour: '小时',
  day: '天',
  week: '周',
  month: '个月',
  year: '年',
  vague: '模糊'
}

const CN_DIGITS = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10
}

function parseSmallCnNumber(str) {
  if (!str) return null
  if (/^\d+$/.test(str)) return Number(str)
  if (str === '十') return 10
  if (str.length === 1 && str in CN_DIGITS) return CN_DIGITS[str]
  if (str.length === 2 && str[0] === '十' && str[1] in CN_DIGITS) return 10 + CN_DIGITS[str[1]]
  if (str.length === 2 && str[1] === '十' && str[0] in CN_DIGITS) return CN_DIGITS[str[0]] * 10
  if (str.length === 3 && str[1] === '十' && str[0] in CN_DIGITS && str[2] in CN_DIGITS) {
    return CN_DIGITS[str[0]] * 10 + CN_DIGITS[str[2]]
  }
  return null
}

function pad2(n) {
  return String(n).padStart(2, '0')
}

function pad4(n) {
  if (n < 0) return '-' + String(Math.abs(n)).padStart(4, '0')
  return String(n).padStart(4, '0')
}

function isLeapYear(year) {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
}

export function daysInMonth(year, month) {
  const table = [0, 31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  return table[month] ?? 31
}

export function sanitizeDatePoint(rawPoint) {
  if (!rawPoint || typeof rawPoint !== 'object') return null
  const out = {}
  if (Number.isInteger(rawPoint.year)) out.year = rawPoint.year
  if (Number.isInteger(rawPoint.month)) out.month = rawPoint.month
  if (Number.isInteger(rawPoint.day)) out.day = rawPoint.day
  if (Number.isInteger(rawPoint.hour)) out.hour = rawPoint.hour
  if (typeof rawPoint.calendar === 'string' && rawPoint.calendar.trim()) {
    out.calendar = rawPoint.calendar.trim()
  }
  if (!('year' in out) && !('month' in out) && !('day' in out) && !('hour' in out)) {
    return null
  }
  return out
}

export function validateDatePoint(point, path) {
  const issues = []
  if (!point || typeof point !== 'object') return issues
  if (point.year !== undefined && (!Number.isInteger(point.year) || point.year < -99999 || point.year > 99999)) {
    issues.push({ path: `${path}.year`, reason: 'invalid_year' })
  }
  if (point.month !== undefined && (!Number.isInteger(point.month) || point.month < 1 || point.month > 12)) {
    issues.push({ path: `${path}.month`, reason: 'invalid_month' })
  }
  if (point.day !== undefined) {
    const maxDay = Number.isInteger(point.year) && Number.isInteger(point.month)
      ? daysInMonth(point.year, point.month)
      : 31
    if (!Number.isInteger(point.day) || point.day < 1 || point.day > maxDay) {
      issues.push({ path: `${path}.day`, reason: 'invalid_day' })
    }
  }
  if (point.hour !== undefined && (!Number.isInteger(point.hour) || point.hour < 0 || point.hour > 23)) {
    issues.push({ path: `${path}.hour`, reason: 'invalid_hour' })
  }
  return issues
}

export function formatDatePoint(point) {
  if (!point || typeof point !== 'object') return ''
  const hasY = Number.isInteger(point.year)
  const hasM = Number.isInteger(point.month)
  const hasD = Number.isInteger(point.day)
  const hasH = Number.isInteger(point.hour)
  if (hasY && hasM && hasD && hasH) {
    return `${pad4(point.year)}-${pad2(point.month)}-${pad2(point.day)} ${pad2(point.hour)}:00`
  }
  if (hasY && hasM && hasD) {
    return `${pad4(point.year)}-${pad2(point.month)}-${pad2(point.day)}`
  }
  if (hasY && hasM) {
    return `${pad4(point.year)}-${pad2(point.month)}`
  }
  if (hasY) {
    return `${pad4(point.year)}年`
  }
  if (hasM && hasD) {
    return `${point.month}月${point.day}日（年份未定）`
  }
  if (hasM) {
    return `${point.month}月（年份未定）`
  }
  if (hasH) {
    return `${pad2(point.hour)}:00（日期未定）`
  }
  return ''
}

export function datePointToUtcMs(point, boundary = 'start') {
  if (!point || !Number.isInteger(point.year)) return null
  const y = point.year
  const hasM = Number.isInteger(point.month)
  const hasD = Number.isInteger(point.day)
  const hasH = Number.isInteger(point.hour)
  const m = hasM ? point.month : (boundary === 'end' ? 12 : 1)
  const d = hasD ? point.day : (boundary === 'end' ? daysInMonth(y, m) : 1)
  const h = hasH ? point.hour : (boundary === 'end' ? 23 : 0)
  const min = boundary === 'end' ? 59 : 0
  const sec = boundary === 'end' ? 59 : 0
  const dt = new Date(0)
  dt.setUTCFullYear(y, m - 1, d)
  dt.setUTCHours(h, min, sec, 0)
  return dt.getTime()
}

export function datePointPrecision(point) {
  if (!point || typeof point !== 'object') return 'unknown'
  if (Number.isInteger(point.year) && Number.isInteger(point.month) && Number.isInteger(point.day) && Number.isInteger(point.hour)) {
    return 'hour'
  }
  if (Number.isInteger(point.year) && Number.isInteger(point.month) && Number.isInteger(point.day)) {
    return 'day'
  }
  if (Number.isInteger(point.year) && Number.isInteger(point.month)) {
    return 'month'
  }
  if (Number.isInteger(point.year)) {
    return 'year'
  }
  if (Number.isInteger(point.month)) {
    return 'month'
  }
  return 'unknown'
}

export function addOffsetToDatePoint(basePoint, offset, relation = 'after') {
  if (!basePoint || !Number.isInteger(basePoint.year)) return null
  if (!offset || offset.vague || !Number.isInteger(offset.amount) || !offset.unit || offset.unit === 'vague') {
    return null
  }
  const sign = relation === 'before' ? -1 : relation === 'same' ? 0 : 1
  const delta = sign * offset.amount
  if (delta === 0) {
    return { ...basePoint }
  }

  const unit = offset.unit
  const hasM = Number.isInteger(basePoint.month)
  const hasD = Number.isInteger(basePoint.day)
  const hasH = Number.isInteger(basePoint.hour)

  if (unit === 'year') {
    const next = { ...basePoint, year: basePoint.year + delta }
    if (hasM && hasD) {
      next.day = Math.min(basePoint.day, daysInMonth(next.year, basePoint.month))
    }
    return next
  }
  if (unit === 'month') {
    if (!hasM) return null
    const totalMonths = basePoint.year * 12 + (basePoint.month - 1) + delta
    const year = Math.floor(totalMonths / 12)
    const month = ((totalMonths % 12) + 12) % 12 + 1
    const next = { ...basePoint, year, month }
    if (hasD) next.day = Math.min(basePoint.day, daysInMonth(year, month))
    return next
  }
  if (unit === 'day' || unit === 'week') {
    if (!hasM || !hasD) return null
    const dayDelta = unit === 'week' ? delta * 7 : delta
    const dt = new Date(0)
    dt.setUTCFullYear(basePoint.year, basePoint.month - 1, basePoint.day + dayDelta)
    dt.setUTCHours(hasH ? basePoint.hour : 0, 0, 0, 0)
    const next = {
      year: dt.getUTCFullYear(),
      month: dt.getUTCMonth() + 1,
      day: dt.getUTCDate()
    }
    if (hasH) next.hour = dt.getUTCHours()
    if (basePoint.calendar) next.calendar = basePoint.calendar
    return next
  }
  if (unit === 'hour') {
    if (!hasM || !hasD || !hasH) return null
    const dt = new Date(0)
    dt.setUTCFullYear(basePoint.year, basePoint.month - 1, basePoint.day)
    dt.setUTCHours(basePoint.hour + delta, 0, 0, 0)
    const next = {
      year: dt.getUTCFullYear(),
      month: dt.getUTCMonth() + 1,
      day: dt.getUTCDate(),
      hour: dt.getUTCHours()
    }
    if (basePoint.calendar) next.calendar = basePoint.calendar
    return next
  }
  return null
}

/**
 * Pure heuristic helper for UI/candidate prefill. Always preserves exact `raw` string,
 * and NEVER invents years or converts vague offsets (e.g. "数年后") into fake integers.
 */
export function parseRawTimeHint(rawInput) {
  const raw = String(rawInput ?? '').trim()
  if (!raw || /^(不详|未知|时间不详|待考|未定|无明确时间)$/u.test(raw)) {
    return {
      type: 'unknown',
      raw: raw || '不详',
      precision: 'unknown'
    }
  }

  // Range: 2026-03-01 ~ 2026-03-10 or 2026-03-01至2026-03-10 or 2026年3月1日-2026年3月5日
  const rangeSplit = raw.split(/\s*(?:~|～|至|到|—|–)\s*/u)
  if (rangeSplit.length === 2 && rangeSplit[0] && rangeSplit[1]) {
    const left = parseRawTimeHint(rangeSplit[0])
    const right = parseRawTimeHint(rangeSplit[1])
    if (left.type === 'exact' && right.type === 'exact' && left.date && right.date) {
      return {
        type: 'range',
        raw,
        precision: left.precision,
        start: left.date,
        end: right.date
      }
    }
  }

  // Explicit ISO-like date: YYYY-MM-DD( HH:mm)?
  const isoMatch = raw.match(/^(-?\d{1,5})-(\d{1,2})(?:-(\d{1,2}))?(?:[ T](\d{1,2})(?::\d{2})?)?$/u)
  if (isoMatch) {
    const date = { year: Number(isoMatch[1]), month: Number(isoMatch[2]) }
    if (isoMatch[3] !== undefined) date.day = Number(isoMatch[3])
    if (isoMatch[4] !== undefined) date.hour = Number(isoMatch[4])
    return {
      type: 'exact',
      raw,
      precision: datePointPrecision(date),
      date
    }
  }

  // Chinese explicit date: 2026年3月1日 / 2026年3月 / 2026年
  const cnDate = raw.match(/^(\d{1,5})年(?:(\d{1,2})月)?(?:(\d{1,2})[日号])?(?:(\d{1,2})[时点])?$/u)
  if (cnDate) {
    const date = { year: Number(cnDate[1]) }
    if (cnDate[2] !== undefined) date.month = Number(cnDate[2])
    if (cnDate[3] !== undefined) date.day = Number(cnDate[3])
    if (cnDate[4] !== undefined) date.hour = Number(cnDate[4])
    return {
      type: 'exact',
      raw,
      precision: datePointPrecision(date),
      date
    }
  }

  // Partial Chinese month without year (e.g. "三月初", "三月中旬", "3月15日") — NEVER fabricate year!
  const cnMonthOnly = raw.match(/^([一二三四五六七八九十\d]{1,3})月(?:(初|中旬|下旬|底)|([一二三四五六七八九十\d]{1,3})[日号])?$/u)
  if (cnMonthOnly) {
    const month = parseSmallCnNumber(cnMonthOnly[1])
    if (month >= 1 && month <= 12) {
      const date = { month }
      let precision = 'month'
      if (cnMonthOnly[3]) {
        const day = parseSmallCnNumber(cnMonthOnly[3])
        if (day >= 1 && day <= 31) {
          date.day = day
          precision = 'day'
        }
      }
      return {
        type: 'exact',
        raw,
        precision,
        date
      }
    }
  }

  // Exact relative: 次日 / 第二天 / 翌日 / 同日 / 当天 / 前一日
  if (/^(次日|翌日|第二天|隔日)$/u.test(raw)) {
    return {
      type: 'relative',
      raw,
      precision: 'day',
      anchorId: null,
      relation: 'after',
      offset: { amount: 1, unit: 'day', vague: false }
    }
  }
  if (/^(前一日|前一天|昨日)$/u.test(raw)) {
    return {
      type: 'relative',
      raw,
      precision: 'day',
      anchorId: null,
      relation: 'before',
      offset: { amount: 1, unit: 'day', vague: false }
    }
  }
  if (/^(同日|当日|当天|同时)$/u.test(raw)) {
    return {
      type: 'relative',
      raw,
      precision: 'day',
      anchorId: null,
      relation: 'same',
      offset: { amount: 0, unit: 'day', vague: false }
    }
  }

  // Numeric relative: 3天后 / 两天前 / 2年后 / 1个月后 / 4小时后
  const numRel = raw.match(/^([一二两三四五六七八九十\d]{1,3})(?:个)?(小时|天|日|周|月|年)(后|之后|以后|前|之前|以前)$/u)
  if (numRel) {
    const amount = parseSmallCnNumber(numRel[1])
    const unitMap = { 小时: 'hour', 天: 'day', 日: 'day', 周: 'week', 月: 'month', 年: 'year' }
    const unit = unitMap[numRel[2]] ?? 'vague'
    const relation = /前/u.test(numRel[3]) ? 'before' : 'after'
    if (amount !== null && amount >= 0) {
      return {
        type: 'relative',
        raw,
        precision: unit === 'week' ? 'day' : unit,
        anchorId: null,
        relation,
        offset: { amount, unit, vague: false }
      }
    }
  }

  // Vague relative: 数年后 / 数日后 / 几月前 / 不久后 / 许久之后 — NEVER fabricate a number!
  const vagueRel = raw.match(/^(?:数|几|多|很多|若干)(?:个)?(小时|天|日|周|月|年)?(后|之后|以后|前|之前|以前)$/u)
  if (vagueRel) {
    const unitMap = { 小时: 'hour', 天: 'day', 日: 'day', 周: 'week', 月: 'month', 年: 'year' }
    const unit = vagueRel[1] ? (unitMap[vagueRel[1]] ?? 'vague') : 'vague'
    const relation = /前/u.test(vagueRel[2]) ? 'before' : 'after'
    return {
      type: 'relative',
      raw,
      precision: 'vague',
      anchorId: null,
      relation,
      offset: { amount: null, unit, vague: true }
    }
  }
  if (/^(不久|稍|许久|良久|后来|此后|此前|随后)(?:之|以)?(后|前)?$/u.test(raw)) {
    const relation = /前/u.test(raw) ? 'before' : 'after'
    return {
      type: 'relative',
      raw,
      precision: 'vague',
      anchorId: null,
      relation,
      offset: { amount: null, unit: 'vague', vague: true }
    }
  }

  return {
    type: 'unknown',
    raw,
    precision: 'unknown'
  }
}

/**
 * Normalizes and validates an Event time object (returns { time, issues }).
 */
export function normalizeEventTime(rawTime, path = 'time') {
  const issues = []
  if (!rawTime || typeof rawTime !== 'object' || Array.isArray(rawTime)) {
    issues.push({ path, reason: 'invalid_time_object' })
    return { time: { type: 'unknown', raw: '不详', precision: 'unknown' }, issues }
  }

  const type = TIME_TYPES.includes(rawTime.type) ? rawTime.type : null
  if (!type) {
    issues.push({ path: `${path}.type`, reason: 'invalid_time_type' })
  }
  const raw = typeof rawTime.raw === 'string' ? rawTime.raw.trim() : ''
  if (!raw) {
    issues.push({ path: `${path}.raw`, reason: 'missing_raw_time' })
  }

  let precision = rawTime.precision
  if (precision !== undefined && !TIME_PRECISIONS.includes(precision)) {
    issues.push({ path: `${path}.precision`, reason: 'invalid_precision' })
  }

  if (type === 'exact') {
    const hasDateProp = rawTime.date !== undefined && rawTime.date !== null
    const date = hasDateProp ? sanitizeDatePoint(rawTime.date) : null
    if (hasDateProp) {
      if (!date) issues.push({ path: `${path}.date`, reason: 'missing_exact_date' })
      else issues.push(...validateDatePoint(date, `${path}.date`))
    }
    const finalPrecision = TIME_PRECISIONS.includes(precision) ? precision : datePointPrecision(date)
    return {
      time: {
        type: 'exact',
        raw: raw || formatDatePoint(date) || '未填',
        precision: finalPrecision,
        ...(date ? { date } : {})
      },
      issues
    }
  }

  if (type === 'range') {
    const hasStartProp = rawTime.start !== undefined && rawTime.start !== null
    const hasEndProp = rawTime.end !== undefined && rawTime.end !== null
    const start = hasStartProp ? sanitizeDatePoint(rawTime.start) : null
    const end = hasEndProp ? sanitizeDatePoint(rawTime.end) : null
    if (hasStartProp) {
      if (!start) issues.push({ path: `${path}.start`, reason: 'missing_range_start' })
      else issues.push(...validateDatePoint(start, `${path}.start`))
    }
    if (hasEndProp) {
      if (!end) issues.push({ path: `${path}.end`, reason: 'missing_range_end' })
      else issues.push(...validateDatePoint(end, `${path}.end`))
    }

    if (start && end) {
      const startMs = datePointToUtcMs(start, 'start')
      const endMs = datePointToUtcMs(end, 'end')
      if (startMs !== null && endMs !== null && endMs < startMs) {
        issues.push({ path: `${path}.end`, reason: 'range_end_before_start' })
      } else if (
        startMs === null && endMs === null &&
        Number.isInteger(start.month) && Number.isInteger(end.month)
      ) {
        const sKey = start.month * 100 + (start.day ?? 1)
        const eKey = end.month * 100 + (end.day ?? 31)
        if (eKey < sKey) issues.push({ path: `${path}.end`, reason: 'range_end_before_start' })
      }
    }

    const finalPrecision = TIME_PRECISIONS.includes(precision) ? precision : datePointPrecision(start)
    return {
      time: {
        type: 'range',
        raw: raw || `${formatDatePoint(start)} ~ ${formatDatePoint(end)}`,
        precision: finalPrecision,
        ...(start ? { start } : {}),
        ...(end ? { end } : {})
      },
      issues
    }
  }

  if (type === 'relative') {
    const anchorId = typeof rawTime.anchorId === 'string' && rawTime.anchorId.trim()
      ? rawTime.anchorId.trim()
      : null
    const relation = RELATIVE_DIRECTIONS.includes(rawTime.relation) ? rawTime.relation : 'after'
    const rawOff = rawTime.offset && typeof rawTime.offset === 'object' ? rawTime.offset : {}
    const vague = Boolean(rawOff.vague || rawOff.amount === null || rawOff.amount === undefined || rawOff.amount === '')
    let amount = null
    if (!vague) {
      const n = Number(rawOff.amount)
      if (!Number.isInteger(n) || n < 0 || n > 100000) {
        issues.push({ path: `${path}.offset.amount`, reason: 'invalid_offset_amount' })
      } else {
        amount = n
      }
    }
    const unit = rawOff.unit && OFFSET_UNITS.includes(rawOff.unit)
      ? rawOff.unit
      : (vague ? 'vague' : 'day')
    const finalPrecision = TIME_PRECISIONS.includes(precision)
      ? precision
      : (vague ? 'vague' : (unit === 'week' ? 'day' : unit))
    return {
      time: {
        type: 'relative',
        raw: raw || '相对时间',
        precision: finalPrecision,
        anchorId,
        relation,
        offset: { amount, unit, vague }
      },
      issues
    }
  }

  return {
    time: {
      type: 'unknown',
      raw: raw || '不详',
      precision: TIME_PRECISIONS.includes(precision) ? precision : 'unknown'
    },
    issues
  }
}

/**
 * Validates a single Event's time & T01-specific fields (called by schema.js as well as events.js).
 */
export function timelineEventIssues(event, path = 'event') {
  const issues = []
  if (!event || typeof event !== 'object' || Array.isArray(event)) {
    return [{ path, reason: 'expected_object' }]
  }
  if (event.time !== undefined) {
    const { issues: tIssues } = normalizeEventTime(event.time, `${path}.time`)
    issues.push(...tIssues)
  }
  if (event.locationText !== undefined && typeof event.locationText !== 'string') {
    issues.push({ path: `${path}.locationText`, reason: 'expected_string' })
  }
  for (const listKey of ['causes', 'effects']) {
    if (event[listKey] !== undefined) {
      if (!Array.isArray(event[listKey]) || !event[listKey].every(x => typeof x === 'string' && x.trim().length > 0)) {
        issues.push({ path: `${path}.${listKey}`, reason: 'expected_string_array' })
      }
    }
  }
  if (event.evidence !== undefined) {
    if (!Array.isArray(event.evidence)) {
      issues.push({ path: `${path}.evidence`, reason: 'expected_array' })
    } else {
      event.evidence.forEach((ev, i) => {
        if (
          !ev || typeof ev !== 'object' ||
          typeof ev.sourceId !== 'string' || !ev.sourceId.trim() ||
          !Number.isInteger(ev.revision) || ev.revision < 1 ||
          !Number.isInteger(ev.start) || ev.start < 0 ||
          !Number.isInteger(ev.end) || ev.end <= ev.start
        ) {
          issues.push({ path: `${path}.evidence[${i}]`, reason: 'invalid_evidence_range' })
        }
      })
    }
  }
  issues.push(...plannedRuleSchemaIssues(event, path))
  return issues
}

/**
 * Creates a clean, normalized Event record without legacy `triggerDay`.
 * - `history` events NEVER carry triggers or planned-only game rules.
 * - `planned` events preserve normalized `sourceHistoryId`, `trigger`, `foreshadow`,
 *   `announcement`, `overrides`, and `aftermath`.
 */
export function createTimelineEvent(input = {}) {
  const id = typeof input.id === 'string' && input.id.trim()
    ? input.id.trim()
    : `evt_${crypto.randomUUID()}`
  const title = typeof input.title === 'string' ? input.title.trim() : ''
  const kind = EVENT_KINDS.includes(input.kind) ? input.kind : 'history'
  const { time } = normalizeEventTime(input.time ?? { type: 'unknown', raw: '不详', precision: 'unknown' })
  const participants = [...new Set(
    (Array.isArray(input.participants) ? input.participants : [])
      .filter(v => typeof v === 'string' && v.trim())
  )]
  const causes = [...new Set(
    (Array.isArray(input.causes) ? input.causes : [])
      .filter(v => typeof v === 'string' && v.trim() && v !== id)
  )]
  const effects = [...new Set(
    (Array.isArray(input.effects) ? input.effects : [])
      .filter(v => typeof v === 'string' && v.trim() && v !== id)
  )]
  const evidence = (Array.isArray(input.evidence) ? input.evidence : [])
    .filter(ev => ev && typeof ev.sourceId === 'string')
    .map(ev => ({
      sourceId: ev.sourceId,
      revision: Number(ev.revision),
      start: Number(ev.start),
      end: Number(ev.end)
    }))

  const event = {
    id,
    title,
    kind,
    time,
    participants,
    causes,
    effects,
    evidence
  }
  if (typeof input.mapId === 'string' && input.mapId.trim()) {
    event.mapId = input.mapId.trim()
  }
  if (typeof input.locationText === 'string' && input.locationText.trim()) {
    event.locationText = input.locationText.trim()
  }
  if (typeof input.summary === 'string' && input.summary.trim()) {
    event.summary = input.summary.trim()
  }

  if (kind === 'planned') {
    if (typeof input.sourceHistoryId === 'string' && input.sourceHistoryId.trim() && input.sourceHistoryId.trim() !== id) {
      event.sourceHistoryId = input.sourceHistoryId.trim()
    }
    const trigger = normalizePlannedTrigger(input.trigger)
    if (trigger) event.trigger = trigger
    const foreshadow = normalizeForeshadow(input.foreshadow)
    if (foreshadow) event.foreshadow = foreshadow
    const announcement = normalizeAnnouncement(input.announcement)
    if (announcement) event.announcement = announcement
    const overrides = normalizeScheduleOverrides(input.overrides)
    if (overrides) event.overrides = overrides
    const aftermath = normalizeAftermath(input.aftermath)
    if (aftermath) event.aftermath = aftermath
  }

  return event
}

/**
 * Inserts or updates an Event inside a v2 document with full validation (including evidence bounds).
 * Never mutates the input document.
 */
export function upsertTimelineEvent(doc, inputEvent, projectId = 'local') {
  const scriptIssues = detectForbiddenScripts(inputEvent, 'event')
  if (scriptIssues.length) {
    throw new Error(scriptIssues[0].reason)
  }
  if ((inputEvent?.kind ?? 'history') === 'history' && inputEvent?.trigger !== undefined && inputEvent?.trigger !== null) {
    throw new Error('史实事件禁止配置触发器（请独立创建计划剧情事件）')
  }

  const candidate = createTimelineEvent(inputEvent)
  if (!candidate.title) throw new Error('请填写事件标题')

  const { issues: tIssues } = normalizeEventTime(candidate.time, 'time')
  if (tIssues.length) {
    throw new Error(`事件时间无效：${tIssues[0].path} · ${tIssues[0].reason}`)
  }

  // Validate evidence references against live & historical sources
  for (const ev of candidate.evidence) {
    evidenceSource(doc, ev)
  }

  const exists = doc.events.some(e => e.id === candidate.id)
  const events = exists
    ? doc.events.map(e => (e.id === candidate.id ? candidate : e))
    : [...doc.events, candidate]

  const next = { ...doc, events }
  const checked = validateDocument(next)
  if (!checked.ok) {
    throw new Error(`${checked.issues[0].path} · ${checked.issues[0].reason}`)
  }
  const payload = { id: projectId, rev: Number.MAX_SAFE_INTEGER, data: next }
  if (new TextEncoder().encode(JSON.stringify(payload)).length > MAX_PROJECT_JSON_BYTES) {
    throw new Error('工程超出保存上限')
  }
  return { doc: next, event: candidate }
}

/**
 * Removes an Event by ID. Dependent events referencing it as `time.anchorId` are NOT destroyed;
 * their anchorId stays intact so `resolveTimeline` automatically transitions them to `待解` (`unresolved_missing_anchor`).
 * Cleans up `causes`/`effects` references pointing to the removed event.
 */
export function removeTimelineEvent(doc, eventId, projectId = 'local') {
  if (!doc.events.some(e => e.id === eventId)) {
    throw new Error('事件不存在')
  }
  const events = doc.events
    .filter(e => e.id !== eventId)
    .map(e => {
      const nextCauses = Array.isArray(e.causes) ? e.causes.filter(id => id !== eventId) : e.causes
      const nextEffects = Array.isArray(e.effects) ? e.effects.filter(id => id !== eventId) : e.effects
      if (nextCauses === e.causes && nextEffects === e.effects) return e
      return { ...e, causes: nextCauses, effects: nextEffects }
    })
  const prevOrder = doc.extensions?.timelineManualOrder
  const nextExtensions = Array.isArray(prevOrder) && prevOrder.includes(eventId)
    ? { ...doc.extensions, timelineManualOrder: prevOrder.filter(id => id !== eventId) }
    : doc.extensions
  const next = { ...doc, events, extensions: nextExtensions }
  const checked = validateDocument(next)
  if (!checked.ok) {
    throw new Error(`${checked.issues[0].path} · ${checked.issues[0].reason}`)
  }
  const payload = { id: projectId, rev: Number.MAX_SAFE_INTEGER, data: next }
  if (new TextEncoder().encode(JSON.stringify(payload)).length > MAX_PROJECT_JSON_BYTES) {
    throw new Error('工程超出保存上限')
  }
  return next
}

/**
 * Detects directed cycles in an arbitrary adjacency map (used for causes/effects chains).
 * Returns unique complete cycles as arrays of IDs `[a, b, ..., a]`.
 */
function findDirectedCycles(ids, getNeighbors) {
  const color = new Map() // 0/undefined=unvisited, 1=visiting, 2=done
  const stack = []
  const cycles = []
  const seenSignatures = new Set()

  function canonicalCycleSig(chain) {
    // chain ends with chain[0] repeated
    const body = chain.slice(0, -1)
    if (!body.length) return ''
    let best = null
    for (let i = 0; i < body.length; i++) {
      const rot = [...body.slice(i), ...body.slice(0, i)].join('->')
      if (best === null || rot < best) best = rot
    }
    return best
  }

  function dfs(u) {
    color.set(u, 1)
    stack.push(u)
    for (const v of getNeighbors(u)) {
      if (color.get(v) === 1) {
        const startIdx = stack.indexOf(v)
        const chain = [...stack.slice(startIdx), v]
        const sig = canonicalCycleSig(chain)
        if (sig && !seenSignatures.has(sig)) {
          seenSignatures.add(sig)
          cycles.push(chain)
        }
      } else if (!color.get(v)) {
        dfs(v)
      }
    }
    stack.pop()
    color.set(u, 2)
  }

  for (const id of ids) {
    if (!color.get(id)) dfs(id)
  }
  return cycles
}

/**
 * Resolves all events in a timeline strictly by semantic time and anchor graph.
 *
 * Guarantees:
 * - Parse/insertion order NEVER replaces chronological order.
 * - Computes ONLY provably determinable dates/ranges (never invents years or vague offsets).
 * - Transitions missing/broken anchors to `pendingResolution` (`待解`).
 * - Reports anchor cycles & causal cycles with their COMPLETE chain (`A → B → C → A`).
 */
export function resolveTimeline(events = []) {
  const list = Array.isArray(events) ? events : []
  const byId = new Map()
  for (const evt of list) {
    if (evt && typeof evt.id === 'string') byId.set(evt.id, evt)
  }

  const labelOf = id => {
    const e = byId.get(id)
    return e?.title ? `${e.title}` : id
  }
  const formatChain = chain => chain.map(labelOf).join(' → ')

  const resolvedById = new Map()
  const anchorCycleMap = new Map() // signature -> chain

  function registerAnchorCycle(chain) {
    const body = chain.slice(0, -1)
    let best = null
    for (let i = 0; i < body.length; i++) {
      const rot = [...body.slice(i), ...body.slice(0, i)].join('->')
      if (best === null || rot < best) best = rot
    }
    if (best && !anchorCycleMap.has(best)) {
      anchorCycleMap.set(best, chain)
    }
  }

  function resolveOne(id, stack = []) {
    if (resolvedById.has(id)) return resolvedById.get(id)

    const evt = byId.get(id)
    if (!evt) return null
    const time = evt.time ?? { type: 'unknown', raw: '不详', precision: 'unknown' }

    // 1) Unknown
    if (time.type === 'unknown') {
      const res = {
        eventId: id,
        event: evt,
        timeType: 'unknown',
        raw: time.raw || '不详',
        precision: time.precision || 'unknown',
        status: 'unknown',
        group: 'unknown',
        computable: false,
        resolvedDate: null,
        resolvedRange: null,
        sortStartMs: null,
        sortEndMs: null,
        anchorDepth: 0,
        anchorChain: [id],
        cycleChain: null,
        cycleText: null,
        missingAnchorId: null,
        displayText: `不详（原文：${time.raw || '不详'}）`,
        reason: '时间未定，不推算具体日期'
      }
      resolvedById.set(id, res)
      return res
    }

    // 2) Exact
    if (time.type === 'exact') {
      const date = sanitizeDatePoint(time.date)
      const startMs = datePointToUtcMs(date, 'start')
      const endMs = datePointToUtcMs(date, 'end')
      const formatted = formatDatePoint(date)
      if (startMs !== null) {
        const res = {
          eventId: id,
          event: evt,
          timeType: 'exact',
          raw: time.raw,
          precision: time.precision || datePointPrecision(date),
          status: 'resolved',
          group: 'ordered',
          computable: true,
          resolvedDate: date,
          resolvedRange: null,
          sortStartMs: startMs,
          sortEndMs: endMs,
          anchorDepth: 0,
          anchorChain: [id],
          cycleChain: null,
          cycleText: null,
          missingAnchorId: null,
          displayText: formatted,
          reason: null
        }
        resolvedById.set(id, res)
        return res
      }
      // Partial calendar date (e.g. "三月初" without year) — NEVER invent a year!
      const res = {
        eventId: id,
        event: evt,
        timeType: 'exact',
        raw: time.raw,
        precision: time.precision || datePointPrecision(date),
        status: 'partial',
        group: 'relativeOnly',
        computable: false,
        resolvedDate: date,
        resolvedRange: null,
        sortStartMs: null,
        sortEndMs: null,
        anchorDepth: 0,
        anchorChain: [id],
        rootAnchorId: id,
        relativeStep: 0,
        cycleChain: null,
        cycleText: null,
        missingAnchorId: null,
        displayText: formatted ? `${formatted}（原文：${time.raw}）` : `部分日期（原文：${time.raw}）`,
        reason: '缺少具体年份，仅保留可确定的月/日部分，不补年份'
      }
      resolvedById.set(id, res)
      return res
    }

    // 3) Range
    if (time.type === 'range') {
      const start = sanitizeDatePoint(time.start)
      const end = sanitizeDatePoint(time.end)
      const startMs = datePointToUtcMs(start, 'start')
      const endMs = datePointToUtcMs(end, 'end')
      const text = `${formatDatePoint(start)} ~ ${formatDatePoint(end)}`
      if (startMs !== null && endMs !== null && endMs >= startMs) {
        const res = {
          eventId: id,
          event: evt,
          timeType: 'range',
          raw: time.raw,
          precision: time.precision || datePointPrecision(start),
          status: 'resolved',
          group: 'ordered',
          computable: true,
          resolvedDate: null,
          resolvedRange: { start, end },
          sortStartMs: startMs,
          sortEndMs: endMs,
          anchorDepth: 0,
          anchorChain: [id],
          cycleChain: null,
          cycleText: null,
          missingAnchorId: null,
          displayText: text,
          reason: null
        }
        resolvedById.set(id, res)
        return res
      }
      const res = {
        eventId: id,
        event: evt,
        timeType: 'range',
        raw: time.raw,
        precision: time.precision || 'vague',
        status: 'partial',
        group: 'relativeOnly',
        computable: false,
        resolvedDate: null,
        resolvedRange: start || end ? { start, end } : null,
        sortStartMs: null,
        sortEndMs: null,
        anchorDepth: 0,
        anchorChain: [id],
        rootAnchorId: id,
        relativeStep: 0,
        cycleChain: null,
        cycleText: null,
        missingAnchorId: null,
        displayText: `${text}（原文：${time.raw}）`,
        reason: '区间缺少完整年份边界，不补全未给出部分'
      }
      resolvedById.set(id, res)
      return res
    }

    // 4) Relative (anchored to another Event)
    const anchorId = typeof time.anchorId === 'string' && time.anchorId.trim() ? time.anchorId.trim() : null
    const relation = RELATIVE_DIRECTIONS.includes(time.relation) ? time.relation : 'after'
    const offset = time.offset ?? { amount: null, unit: 'vague', vague: true }

    // Missing anchor -> 待解
    if (!anchorId || !byId.has(anchorId)) {
      const res = {
        eventId: id,
        event: evt,
        timeType: 'relative',
        raw: time.raw,
        precision: time.precision || 'vague',
        status: 'unresolved_missing_anchor',
        group: 'pendingResolution',
        computable: false,
        resolvedDate: null,
        resolvedRange: null,
        sortStartMs: null,
        sortEndMs: null,
        anchorDepth: 0,
        anchorChain: [id],
        cycleChain: null,
        cycleText: null,
        missingAnchorId: anchorId,
        displayText: `待解 · 缺少锚点（原文：${time.raw}）`,
        reason: anchorId
          ? `缺少锚点事件（${anchorId} 不存在或已删除），已转为待解`
          : '未指定锚点事件，已转为待解'
      }
      resolvedById.set(id, res)
      return res
    }

    // Cycle check: if anchorId is already in active DFS stack -> COMPLETE cycle chain!
    const nextStack = [...stack, id]
    const cycleStart = nextStack.indexOf(anchorId)
    if (cycleStart !== -1) {
      const cycleChain = [...nextStack.slice(cycleStart), anchorId]
      registerAnchorCycle(cycleChain)
      const cycleText = formatChain(cycleChain)
      return {
        eventId: id,
        event: evt,
        timeType: 'relative',
        raw: time.raw,
        precision: time.precision || 'vague',
        status: 'unresolved_cycle',
        group: 'pendingResolution',
        computable: false,
        resolvedDate: null,
        resolvedRange: null,
        sortStartMs: null,
        sortEndMs: null,
        anchorDepth: 0,
        anchorChain: cycleChain,
        cycleChain,
        cycleText,
        missingAnchorId: null,
        displayText: `待解 · 循环引用（${cycleText}）`,
        reason: `时间锚点循环引用：${cycleText}`
      }
    }

    const anchorRes = resolveOne(anchorId, nextStack)

    // Propagate cycle from anchor
    if (anchorRes.status === 'unresolved_cycle') {
      // If `id` itself is part of anchorRes.cycleChain, keep the exact cycleChain; otherwise show `id` depending on cycle
      const inCycle = anchorRes.cycleChain.includes(id)
      const chain = anchorRes.cycleChain
      const cycleText = anchorRes.cycleText
      const res = {
        eventId: id,
        event: evt,
        timeType: 'relative',
        raw: time.raw,
        precision: time.precision || 'vague',
        status: 'unresolved_cycle',
        group: 'pendingResolution',
        computable: false,
        resolvedDate: null,
        resolvedRange: null,
        sortStartMs: null,
        sortEndMs: null,
        anchorDepth: 0,
        anchorChain: inCycle ? chain : [id, ...chain],
        cycleChain: chain,
        cycleText,
        missingAnchorId: null,
        displayText: `待解 · 循环引用（${cycleText}）`,
        reason: inCycle
          ? `时间锚点循环引用：${cycleText}`
          : `所引用锚点存在循环引用：${cycleText}`
      }
      // Only memoize once we're not inside an active cycle frame that needs full propagation
      if (stack.length === 0 || !inCycle) resolvedById.set(id, res)
      return res
    }

    // Anchor is missing or unknown -> 待解
    if (anchorRes.status === 'unresolved_missing_anchor' || anchorRes.status === 'unresolved_anchor_unknown' || anchorRes.status === 'unknown') {
      const status = anchorRes.status === 'unresolved_missing_anchor'
        ? 'unresolved_missing_anchor'
        : 'unresolved_anchor_unknown'
      const res = {
        eventId: id,
        event: evt,
        timeType: 'relative',
        raw: time.raw,
        precision: time.precision || 'vague',
        status,
        group: 'pendingResolution',
        computable: false,
        resolvedDate: null,
        resolvedRange: null,
        sortStartMs: null,
        sortEndMs: null,
        anchorDepth: anchorRes.anchorDepth + 1,
        anchorChain: [...anchorRes.anchorChain, id],
        cycleChain: null,
        cycleText: null,
        missingAnchorId: anchorRes.missingAnchorId ?? null,
        displayText: `待解 · 锚点未定（原文：${time.raw}）`,
        reason: anchorRes.status === 'unknown'
          ? `锚点事件「${labelOf(anchorId)}」时间不详，无法推算，已转为待解`
          : `锚点事件「${labelOf(anchorId)}」处于待解状态（${anchorRes.reason}）`
      }
      resolvedById.set(id, res)
      return res
    }

    // Anchor is computable (resolved exact date) AND offset is non-vague integer -> compute exact date!
    const isVagueOffset = Boolean(offset.vague || offset.amount === null || offset.amount === undefined || offset.unit === 'vague')
    if (anchorRes.computable && anchorRes.resolvedDate && !isVagueOffset) {
      const computed = addOffsetToDatePoint(anchorRes.resolvedDate, offset, relation)
      if (computed) {
        const startMs = datePointToUtcMs(computed, 'start')
        const endMs = datePointToUtcMs(computed, 'end')
        const formatted = formatDatePoint(computed)
        const res = {
          eventId: id,
          event: evt,
          timeType: 'relative',
          raw: time.raw,
          precision: datePointPrecision(computed),
          status: 'resolved',
          group: 'ordered',
          computable: true,
          resolvedDate: computed,
          resolvedRange: null,
          sortStartMs: startMs,
          sortEndMs: endMs,
          anchorDepth: anchorRes.anchorDepth + 1,
          anchorChain: [...anchorRes.anchorChain, id],
          cycleChain: null,
          cycleText: null,
          missingAnchorId: null,
          displayText: `${formatted}（由「${labelOf(anchorId)}」+「${time.raw}」推算）`,
          reason: null
        }
        resolvedById.set(id, res)
        return res
      }
    }

    // Anchor is computable range AND offset is non-vague -> compute shifted range!
    if (anchorRes.computable && anchorRes.resolvedRange && !isVagueOffset) {
      const shiftedStart = addOffsetToDatePoint(anchorRes.resolvedRange.start, offset, relation)
      const shiftedEnd = addOffsetToDatePoint(anchorRes.resolvedRange.end, offset, relation)
      if (shiftedStart && shiftedEnd) {
        const startMs = datePointToUtcMs(shiftedStart, 'start')
        const endMs = datePointToUtcMs(shiftedEnd, 'end')
        const res = {
          eventId: id,
          event: evt,
          timeType: 'relative',
          raw: time.raw,
          precision: datePointPrecision(shiftedStart),
          status: 'resolved',
          group: 'ordered',
          computable: true,
          resolvedDate: null,
          resolvedRange: { start: shiftedStart, end: shiftedEnd },
          sortStartMs: startMs,
          sortEndMs: endMs,
          anchorDepth: anchorRes.anchorDepth + 1,
          anchorChain: [...anchorRes.anchorChain, id],
          cycleChain: null,
          cycleText: null,
          missingAnchorId: null,
          displayText: `${formatDatePoint(shiftedStart)} ~ ${formatDatePoint(shiftedEnd)}（由「${labelOf(anchorId)}」推算）`,
          reason: null
        }
        resolvedById.set(id, res)
        return res
      }
    }

    // Otherwise: ONLY partial/relative ordering is determinable!
    // e.g., "数年后" after "2026-03-02", or "次日" after "三月初" (no year).
    // NEVER fabricate a year or fake exact date!
    const boundHint = anchorRes.resolvedDate
      ? formatDatePoint(anchorRes.resolvedDate)
      : anchorRes.resolvedRange
        ? `${formatDatePoint(anchorRes.resolvedRange.start)} ~ ${formatDatePoint(anchorRes.resolvedRange.end)}`
        : anchorRes.raw
    const dirWord = relation === 'before' ? '早于' : relation === 'same' ? '同期于' : '晚于'
    const earliestAfter = relation === 'after' && anchorRes.resolvedDate ? formatDatePoint(anchorRes.resolvedDate) : null
    const latestBefore = relation === 'before' && anchorRes.resolvedDate ? formatDatePoint(anchorRes.resolvedDate) : null
    const rootAnchorId = anchorRes.rootAnchorId ?? anchorRes.anchorChain[0] ?? anchorId
    const relDirSign = relation === 'before' ? -1 : relation === 'same' ? 0 : 1
    const relativeStep = (anchorRes.relativeStep ?? 0) + relDirSign

    const res = {
      eventId: id,
      event: evt,
      timeType: 'relative',
      raw: time.raw,
      precision: time.precision || 'vague',
      status: isVagueOffset ? 'partial' : 'relative_only',
      group: 'relativeOnly',
      computable: false,
      resolvedDate: null,
      resolvedRange: null,
      earliestAfter,
      latestBefore,
      sortStartMs: null,
      sortEndMs: null,
      anchorDepth: anchorRes.anchorDepth + 1,
      anchorChain: [...anchorRes.anchorChain, id],
      rootAnchorId,
      relativeStep,
      cycleChain: null,
      cycleText: null,
      missingAnchorId: null,
      displayText: `仅可定相对序：${dirWord}「${labelOf(anchorId)}」（${boundHint}）· 原文「${time.raw}」`,
      reason: isVagueOffset
        ? `偏移量模糊（${time.raw}），仅确定${dirWord}「${labelOf(anchorId)}」，不推算具体年份或日期`
        : `锚点「${labelOf(anchorId)}」精度不足以推算完整日期，仅保留相对先后关系`
    }
    resolvedById.set(id, res)
    return res
  }

  for (const evt of list) {
    if (!evt?.id) continue
    const res = resolveOne(evt.id, [])
    if (!resolvedById.has(evt.id)) resolvedById.set(evt.id, res)
  }

  // Detect cause/effect directed cycles (`causes`: cause -> evt; `effects`: evt -> effect)
  const causalEdges = new Map()
  const addEdge = (from, to) => {
    if (!byId.has(from) || !byId.has(to)) return
    let set = causalEdges.get(from)
    if (!set) {
      set = new Set()
      causalEdges.set(from, set)
    }
    set.add(to)
  }
  const missingCausalRefs = []
  for (const evt of list) {
    for (const cId of evt.causes ?? []) {
      if (!byId.has(cId)) {
        missingCausalRefs.push({ eventId: evt.id, field: 'causes', targetId: cId })
      } else {
        addEdge(cId, evt.id)
      }
    }
    for (const eId of evt.effects ?? []) {
      if (!byId.has(eId)) {
        missingCausalRefs.push({ eventId: evt.id, field: 'effects', targetId: eId })
      } else {
        addEdge(evt.id, eId)
      }
    }
  }
  const causalCyclesRaw = findDirectedCycles([...byId.keys()], id => causalEdges.get(id) ?? [])
  const causalCycles = causalCyclesRaw.map(chain => ({
    kind: 'causal',
    chain,
    labels: chain.map(labelOf),
    text: formatChain(chain),
    message: `前因后果循环引用：${formatChain(chain)}`
  }))

  const anchorCycles = [...anchorCycleMap.values()].map(chain => ({
    kind: 'anchor',
    chain,
    labels: chain.map(labelOf),
    text: formatChain(chain),
    message: `时间锚点循环引用：${formatChain(chain)}`
  }))

  // Group and sort STRICTLY by chronological time (NEVER by parse/insertion order!)
  const ordered = []
  const relativeOnly = []
  const pendingResolution = []
  const unknown = []

  for (const res of resolvedById.values()) {
    if (res.group === 'ordered') ordered.push(res)
    else if (res.group === 'relativeOnly') relativeOnly.push(res)
    else if (res.group === 'pendingResolution') pendingResolution.push(res)
    else unknown.push(res)
  }

  // Deterministic chronological sort: startMs asc -> endMs asc -> anchorDepth asc -> id asc
  ordered.sort((a, b) => {
    if (a.sortStartMs !== b.sortStartMs) return a.sortStartMs - b.sortStartMs
    if (a.sortEndMs !== b.sortEndMs) return a.sortEndMs - b.sortEndMs
    if (a.anchorDepth !== b.anchorDepth) return a.anchorDepth - b.anchorDepth
    return a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0
  })

  // Sort relativeOnly by rootAnchor chronological time (if root is dated) -> rootAnchorId -> relativeStep -> anchorDepth -> id
  relativeOnly.sort((a, b) => {
    const rootA = resolvedById.get(a.rootAnchorId)
    const rootB = resolvedById.get(b.rootAnchorId)
    const msA = rootA?.sortStartMs ?? Number.MAX_SAFE_INTEGER
    const msB = rootB?.sortStartMs ?? Number.MAX_SAFE_INTEGER
    if (msA !== msB) return msA - msB
    const rA = a.rootAnchorId ?? ''
    const rB = b.rootAnchorId ?? ''
    if (rA !== rB) return rA < rB ? -1 : 1
    if ((a.relativeStep ?? 0) !== (b.relativeStep ?? 0)) return (a.relativeStep ?? 0) - (b.relativeStep ?? 0)
    if (a.anchorDepth !== b.anchorDepth) return a.anchorDepth - b.anchorDepth
    return a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0
  })

  pendingResolution.sort((a, b) => (a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0))
  unknown.sort((a, b) => (a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0))

  const issues = []
  for (const c of anchorCycles) {
    issues.push({ code: 'ANCHOR_CYCLE', eventIds: c.chain.slice(0, -1), chain: c.chain, message: c.message })
  }
  for (const c of causalCycles) {
    issues.push({ code: 'CAUSAL_CYCLE', eventIds: c.chain.slice(0, -1), chain: c.chain, message: c.message })
  }
  for (const p of pendingResolution) {
    if (p.status === 'unresolved_missing_anchor') {
      issues.push({ code: 'MISSING_ANCHOR', eventId: p.eventId, missingAnchorId: p.missingAnchorId, message: `「${labelOf(p.eventId)}」${p.reason}` })
    } else if (p.status === 'unresolved_anchor_unknown') {
      issues.push({ code: 'ANCHOR_UNKNOWN', eventId: p.eventId, message: `「${labelOf(p.eventId)}」${p.reason}` })
    }
  }
  for (const m of missingCausalRefs) {
    issues.push({
      code: 'MISSING_CAUSAL_EVENT',
      eventId: m.eventId,
      targetId: m.targetId,
      message: `「${labelOf(m.eventId)}」的${m.field === 'causes' ? '前因' : '后果'}引用了不存在的事件 ${m.targetId}`
    })
  }

  return {
    byId: resolvedById,
    ordered,
    relativeOnly,
    pendingResolution,
    unknown,
    cycles: [...anchorCycles, ...causalCycles],
    anchorCycles,
    causalCycles,
    issues,
    counts: {
      total: list.length,
      ordered: ordered.length,
      relativeOnly: relativeOnly.length,
      pendingResolution: pendingResolution.length,
      unknown: unknown.length,
      cycles: anchorCycles.length + causalCycles.length
    }
  }
}

/**
 * Extracts event candidates from `doc.sources[].candidates` (`kind === 'event'`)
 * and parses suggested time hints while preserving exact raw phrasing and UTF-16 evidence.
 */
export function listEventCandidatesFromDoc(doc) {
  const out = []
  for (const src of doc?.sources ?? []) {
    for (const cand of src.candidates ?? []) {
      if (cand.kind !== 'event') continue
      const rawValue = typeof cand.value === 'string' ? cand.value.trim() : ''
      if (!rawValue) continue
      // Try extracting leading time expression (e.g. "三月初，..." / "次日，..." / "数年后，...")
      const leadMatch = rawValue.match(/^([^，,。！？\s]{1,18})[，,]/u)
      const timeRaw = leadMatch ? leadMatch[1].trim() : ''
      const timeHint = timeRaw ? parseRawTimeHint(timeRaw) : { type: 'unknown', raw: '不详', precision: 'unknown' }
      out.push({
        candidateId: cand.id,
        sourceId: src.id,
        sourceTitle: src.title,
        revision: src.revision,
        title: rawValue.slice(0, 80),
        rawSentence: rawValue,
        timeHint,
        status: cand.status,
        origin: cand.origin,
        evidence: Array.isArray(cand.evidence) ? cand.evidence.map(e => ({ ...e })) : []
      })
    }
  }
  return out
}
