export const DAYS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日']
export const DIRECTIONS = ['down', 'left', 'right', 'up']

export function splitSlot(slot) {
  const { day, startMinute: start, endMinute: end } = slot
  if (!Number.isInteger(day) || day < 0 || day > 6 || !Number.isInteger(start) ||
      !Number.isInteger(end) || start < 0 || start >= 1440 || end < 0 || end > 1440 || start === end) {
    throw new Error('日期或时间无效，起止时间须不同')
  }
  if (end > start) return [{ day, start, end }]
  const pieces = [{ day, start, end: 1440 }]
  if (end) pieces.push({ day: (day + 1) % 7, start: 0, end })
  return pieces
}

export function scheduleIssues(doc, slots) {
  const issues = [], ranges = new Map()
  const ids = new Set()
  for (const [index, slot] of slots.entries()) {
    const fail = (field, reason) => issues.push({ path: '[' + index + '].' + field, reason })
    if (typeof slot?.id !== 'string' || !slot.id.trim() || ids.has(slot.id)) fail('id', '日程标识缺失或重复')
    ids.add(slot?.id)
    if (!slot) continue
    const map = doc.maps.find(m => m.id === slot.mapId)
    if (!map) fail('mapId', '地图不存在')
    else if (!map.objects.some(o => o.kind === 'anchor' && o.id === slot.anchorId)) fail('anchorId', '锚点不存在')
    if (!doc.activities.some(a => a?.id && a.id === slot.activityId)) fail('activityId', '活动不存在')
    const override = slot.condition !== undefined
    if (override && (typeof slot.condition !== 'string' || !slot.condition.trim() || !Number.isSafeInteger(slot.priority))) {
      fail('condition', '条件覆盖须填写条件和整数优先级')
    }
    try {
      for (const piece of splitSlot(slot)) {
        const key = piece.day + '/' + (override ? slot.priority : 'normal')
        if (!ranges.has(key)) ranges.set(key, [])
        ranges.get(key).push({ ...piece, index })
      }
    } catch (error) {
      fail('startMinute', error.message)
    }
  }
  for (const pieces of ranges.values()) {
    pieces.sort((a, b) => a.start - b.start)
    let previous = pieces[0]
    for (const part of pieces.slice(1)) {
      if (part.start < previous.end) {
        issues.push({ path: '[' + part.index + '].startMinute',
          reason: DAYS[part.day] + ' 与第 ' + (previous.index + 1) + ' 项时间冲突' })
      }
      if (part.end > previous.end) previous = part
    }
  }
  return issues
}

export function effectiveSlot(slots, day, minute, conditions = []) {
  const matches = slots.filter(slot => (!slot.condition || conditions.includes(slot.condition)) &&
    splitSlot(slot).some(p => p.day === day && p.start <= minute && minute < p.end))
  const priority = slot => slot.condition ? slot.priority : -Infinity
  matches.sort((a, b) => priority(b) - priority(a))
  if (matches.length > 1 && priority(matches[0]) === priority(matches[1])) throw new Error('同优先级日程冲突')
  return matches[0] ?? null
}

export function scheduleReferences(doc, mapId, anchorId) {
  const refs = []
  for (const person of doc.characters ?? []) {
    for (const slot of person.schedule ?? []) {
      if (slot?.mapId === mapId && (anchorId === undefined || slot.anchorId === anchorId)) {
        refs.push('人物「' + person.name + '」日程 ' + slot.id)
      }
    }
  }
  return refs
}