import { sha256Hex } from '../core/hash.js'

const fields = new Map([
  ['姓名', 'name'], ['名字', 'name'], ['别名', 'aliases'], ['乳名', 'aliases'], ['昵称', 'aliases'],
  ['职业', 'role'], ['身份', 'role'], ['关系', 'relationships'], ['事件', 'event'], ['标题', 'title'],
  ['年龄', 'age'], ['经历', 'bio'], ['立场', 'stance']
])
const fieldLine = /^\s*(?:[-*]\s+)?(?:\*\*)?([^：:\r\n]{1,24})[：:](?:\*\*)?\s*(.*?)\s*$/u
const person = /^([\p{Script=Han}]{1,12}?)(?:另有一位同名的|的)([\p{Script=Han}]{1,6})[，,](?:(?:乳名|别名)([\p{Script=Han}]{1,12})[，,])?是([\p{Script=Han}]{1,12})[。！？]?$/u
const correction = /^(?:[^：:]{1,24}[：:])?([\p{Script=Han}]{2,18})实为([\p{Script=Han}]{1,12})[，,]并非([\p{Script=Han}]{1,12})[。！？]?$/u

export function extractCandidates(source, text, offset = 0) {
  const candidates = [], notes = [], people = new Map()
  const { id: sourceId, revision } = source
  let entityId
  const key = (start, end, kind, field) => sha256Hex(JSON.stringify([sourceId, revision, offset + start, offset + end, kind, field]))
  function add(kind, field, value, start, end, entity, status = 'pending') {
    const evidence = [{ sourceId, revision, start: offset + start, end: offset + end }]
    const candidate = { id: key(start, end, kind, field), kind, field, value, origin: 'explicit', evidence, status }
    if (entity) candidate.entityId = entity
    candidates.push(candidate)
    return candidate
  }

  function character(name, start, end) {
    const id = key(start, end, 'character', 'name')
    add('character', 'name', name, start, end, id)
    return id
  }

  function note(start, end) {
    const last = notes.at(-1)
    if (last && end - last.start <= 1200 && !text.slice(last.end, start).trim()) last.end = end
    else notes.push({ start, end })
  }

  function narrative(line, offset) {
    for (const match of line.matchAll(/[^。！？]+[。！？]?/gu)) {
      const sentence = match[0].trim()
      if (!sentence) continue
      const start = offset + match.index + match[0].indexOf(sentence)
      const end = start + sentence.length
      const identified = sentence.match(person)
      if (identified) {
        const [, place, name, alias, role] = identified
        const id = character(name, start, end)
        if (alias) add('character', 'aliases', [alias], start, end, id)
        const claim = add('character', 'role', role, start, end, id)
        const reference = place + name
        const identity = JSON.stringify([reference, role])
        people.set(identity, people.has(identity) ? null : claim)
        continue
      }
      const contrary = sentence.match(correction)
      if (contrary) {
        const [, reference, value, denied] = contrary
        const claim = people.get(JSON.stringify([reference, denied]))
        if (claim && value !== denied) {
          claim.status = 'conflict'
          const claimStart = start + sentence.lastIndexOf(reference)
          if (claimStart > start) note(start, claimStart)
          add('character', 'role', value, claimStart, end, claim.entityId, 'conflict')
          continue
        }
      }
      note(start, end)
    }
  }

  for (const match of text.matchAll(/[^\r\n]+/gu)) {
    const line = match[0]
    const start = match.index, end = start + line.length
    const heading = line.match(/^ {0,3}#{1,6}\s+(.+)$/u)
    if (heading) {
      entityId = undefined
      add('heading', 'title', heading[1].trim(), start, end)
      continue
    }
    const pair = line.match(fieldLine)
    const field = pair && fields.get(pair[1].trim().replace(/\*\*$/, ''))
    if (!field || !pair[2]) {
      if (pair && !line.match(correction)) note(start, end)
      else narrative(line, start)
      continue
    }
    const value = pair[2]
    if (field === 'name') entityId = character(value, start, end)
    else if (field === 'event' || field === 'title') {
      if (field === 'title') entityId = undefined
      add(field === 'event' ? 'event' : 'heading', field, value, start, end)
    } else if (entityId) {
      const content = field === 'aliases' ? value.split(/[、，,；;]/u).map(s => s.trim()).filter(Boolean) : value
      if (!content.length) {
        notes.push({ start, end })
        continue
      }
      add('character', field, content, start, end, entityId)
    } else notes.push({ start, end })
  }
  return { candidates, notes }
}

export function mergeCandidates(source, candidates) {
  const byId = new Map((source.candidates ?? []).map(c => [c.id, c]))
  for (const candidate of candidates) {
    if (!byId.has(candidate.id)) byId.set(candidate.id, candidate)
  }
  return [...byId.values()]
}