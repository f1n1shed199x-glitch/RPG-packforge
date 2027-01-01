import { validateDocument, MAX_NAME_LEN, sourceRevisions } from '../core/schema.js'

function verify(doc) {
  const checked = validateDocument(doc)
  if (!checked.ok) throw new Error('工程校验失败 · ' + checked.issues[0].path)
  return doc
}

function findCharacter(doc, id) {
  const person = doc.characters.find(c => c.id === id)
  if (!person) throw new Error('找不到目标人物')
  return person
}

function unlocked(person, field) {
  if (person.lockedFields?.includes(field)) throw new Error('字段已锁定，请先解锁 · ' + field)
}

export function editCharacter(doc, id, { name, field, locked }) {
  const next = structuredClone(doc)
  const person = findCharacter(next, id)
  if (name !== undefined) {
    unlocked(person, 'name')
    if (!name.trim() || name.length > MAX_NAME_LEN) throw new Error('姓名长度无效')
    person.name = name.trim()
  }
  if (field) {
    const locks = new Set(person.lockedFields ?? [])
    if (locked) locks.add(field)
    else locks.delete(field)
    person.lockedFields = [...locks]
  }
  return verify(next)
}

function accept(person, candidate, field, targetId) {
  const { value, evidence } = candidate
  unlocked(person, field)
  if (field === 'aliases') {
    const aliases = Array.isArray(value) ? value : [value]
    person.aliases = [...new Set([...(person.aliases ?? []), ...aliases])].filter(v => v !== person.name)
  } else if (field === 'relationships') {
    if (!targetId) throw new Error('请指定关系对象')
    person.relationships ??= []
    if (!person.relationships.some(r => r.targetId === targetId && r.label === value)) {
      person.relationships.push({ targetId, label: value })
    }
  } else person[field] = value
  person.fieldEvidence ??= {}
  person.fieldEvidence[field] ??= []
  person.fieldEvidence[field].push(...evidence)
  candidate.status = 'accepted'
  candidate.acceptedField = field
}

export function registerPerson(doc, sourceId, revision, entityId, { action, targetId, decisions = {} }) {
  const next = structuredClone(doc)
  const source = next.sources.find(s => s.id === sourceId && s.revision === revision)
  if (!source) throw new Error('原文修订已变化，请重新比对')
  const group = source.candidates?.filter(c => c.kind === 'character' && c.entityId === entityId) ?? []
  const name = group.find(c => c.field === 'name')
  if (!name) throw new Error('缺少姓名候选')
  const linked = name.characterId
  if (action === 'defer' || action === 'reject') {
    if (linked) throw new Error('此人已登记，请逐项处理候选')
    for (const c of group) {
      c.status = action === 'reject' ? 'rejected' : c.status === 'conflict' ? 'conflict' : 'pending'
      c.decision = action
    }
    return verify(next)
  }
  if (linked && (action !== 'link' || linked !== targetId)) throw new Error('已登记的人物不能重复创建')
  let person
  if (action === 'create') {
    person = { id: 'char_' + crypto.randomUUID(), name: name.value }
    next.characters.push(person)
  } else if (action === 'link' || action === 'alias') {
    person = findCharacter(next, targetId)
  } else throw new Error('请选择登记方式')
  const selected = new Set()
  for (const c of group) {
    c.characterId = person.id
    if (c.status === 'accepted') continue
    if (!['name', 'aliases', 'role', 'relationships', 'age', 'bio', 'stance'].includes(c.field)) {
      throw new Error('不支持的人物字段 · ' + c.field)
    }
    const choice = decisions[c.id]
    if (c === name && (action === 'create' || action === 'alias')) {
      accept(person, c, action === 'alias' ? 'aliases' : 'name')
    } else if (choice?.action === 'accept') {
      if (selected.has(c.field) && c.field !== 'aliases' && c.field !== 'relationships') {
        throw new Error('同一字段只能接受一项建议 · ' + c.field)
      }
      selected.add(c.field)
      if (c.field === 'relationships') findCharacter(next, choice.targetId)
      accept(person, c, c.field, choice.targetId)
    } else if (choice?.action === 'reject') c.status = 'rejected'
    else if (c === name && person.name === c.value && !person.lockedFields?.includes('name')) accept(person, c, 'name')
    else if (choice?.action === 'defer' && c.status !== 'conflict') c.status = 'pending'
    c.decision = c.status === 'accepted' ? 'accept' : c.status === 'rejected' ? 'reject' : 'defer'
  }
  return verify(next)
}

const referenceKeys = new Set(['targetId', 'characterId', 'targetCharacterId', 'partnerId', 'npcId', 'speakerId', 'ownerId'])
const referenceLists = new Set(['participants', 'characterIds', 'targetIds', 'participantIds'])

function redirect(value, from, to) {
  if (!value || typeof value !== 'object') return
  for (const [key, child] of Object.entries(value)) {
    if (referenceKeys.has(key) && child === from) value[key] = to
    else if (referenceLists.has(key) && Array.isArray(child) && child.includes(from)) {
      value[key] = [...new Set(child.map(id => id === from ? to : id))]
    } else redirect(child, from, to)
  }
}

const combined = new Set(['id', 'name', 'aliases', 'relationships', 'schedule', 'fieldEvidence', 'lockedFields'])

export function mergeConflicts(from, to) {
  return Object.keys(from).filter(field => !combined.has(field) && to[field] != null &&
    from[field] != null && JSON.stringify(from[field]) !== JSON.stringify(to[field]))
}

export function mergePeople(doc, fromId, toId, choices = {}) {
  if (fromId === toId) throw new Error('请选择两位不同人物')
  const next = structuredClone(doc)
  const from = findCharacter(next, fromId)
  const to = findCharacter(next, toId)
  if (from.lockedFields?.length) throw new Error('请先解锁被合并人物的字段')
  const conflicts = mergeConflicts(from, to)
  for (const field of conflicts) {
    if (!['from', 'to'].includes(choices[field])) throw new Error('请确认冲突字段 · ' + field)
  }
  for (const [field, value] of Object.entries(from)) {
    if (combined.has(field) || value == null || (to[field] != null && choices[field] !== 'from')) continue
    if (['__proto__', 'constructor', 'prototype'].includes(field)) throw new Error('人物字段无效')
    unlocked(to, field)
    to[field] = value
  }
  const aliases = [...new Set([...(to.aliases ?? []), from.name, ...(from.aliases ?? [])])].filter(v => v !== to.name)
  if (aliases.length !== (to.aliases?.length ?? 0)) {
    unlocked(to, 'aliases')
    to.aliases = aliases
  }
  for (const field of ['relationships', 'schedule']) {
    if (from[field]?.length) {
      unlocked(to, field)
      to[field] = [...(to[field] ?? []), ...from[field]]
    }
  }
  for (const [field, evidence] of Object.entries(from.fieldEvidence ?? {})) {
    to.fieldEvidence ??= {}
    to.fieldEvidence[field] = [...(to.fieldEvidence[field] ?? []), ...evidence]
  }
  const notes = next.extensions.characterNotes
  if (notes?.[fromId]) {
    notes[toId] = [notes[toId], notes[fromId]].filter(Boolean).join('\n\n')
    delete notes[fromId]
  }
  next.characters = next.characters.filter(c => c.id !== fromId)
  for (const person of next.characters) {
    for (const field of ['relationships', 'schedule']) {
      if (!person[field]) continue
      const before = JSON.stringify(person[field])
      redirect(person[field], fromId, toId)
      if (JSON.stringify(person[field]) !== before) unlocked(person, field)
    }
  }
  for (const event of next.events) {
    if (event.participants.includes(fromId)) {
      event.participants = [...new Set(event.participants.map(id => id === fromId ? toId : id))]
    }
  }
  for (const map of next.maps) {
    for (const object of map.objects) {
      if (object.characterId === fromId) object.characterId = toId
    }
  }
  redirect(next.activities, fromId, toId)
  for (const source of sourceRevisions(next.sources)) {
    for (const candidate of source.candidates ?? []) {
      if (candidate.characterId === fromId) candidate.characterId = toId
    }
  }
  return verify(next)
}