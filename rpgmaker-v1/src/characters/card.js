import { validateDocument, sourceRevisions, MAX_PROJECT_JSON_BYTES } from '../core/schema.js'

export const groups = [
  ['基本资料', [['name', '姓名'], ['title', '称号'], ['role', '身份'], ['aliases', '别名', 'list'],
    ['age', '年龄'], ['stance', '立场']]],
  ['经历与口吻', [['bio', '经历', 'text'], ['speechStyle', '口吻', 'text']]],
  ['隐秘与问候', [['hiddenSecret', '隐秘', 'text'], ['greetings', '问候', 'list']]],
  ['关系', [['relationships', '关系', 'relations']]],
  ['好感与礼物', [['initialAffinity', '初始好感', 'number'], ['giftPreferences', '礼物', 'gifts']]],
  ['心理轴', [['psychAxes', '心理轴', 'axes']]],
  ['个人世界书', [['personalWorldBook', '条目', 'list']]]
]
const fields = new Set(groups.flatMap(([, rows]) => rows.map(([key]) => key)))

export function evidenceSource(doc, evidence) {
  const source = sourceRevisions(doc.sources).find(s => s.id === evidence.sourceId && s.revision === evidence.revision)
  const length = source?.segments?.at(-1)?.end
  if (!source || !Number.isSafeInteger(length) || !Number.isSafeInteger(evidence.start) || !Number.isSafeInteger(evidence.end) ||
      evidence.start < 0 || evidence.start >= evidence.end || evidence.end > length) {
    throw new Error('证据来源或范围无效')
  }
  return source
}

export function evidenceRange(text, start, end) {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end > text.length || end <= start) {
    throw new Error('请选择原文片段')
  }
  for (const pos of [start, end]) {
    if (/[\uDC00-\uDFFF]/.test(text[pos] ?? '') || text.slice(pos - 1, pos + 1) === '\r\n') {
      throw new Error('证据边界不能切开字符或换行')
    }
  }
  return { start, end }
}

export function updateCard(doc, person, note, projectId) {
  const old = doc.characters.find(c => c.id === person.id)
  if (!old) throw new Error('人物不存在')
  for (const key of old.lockedFields ?? []) {
    const changed = JSON.stringify([old[key], old.fieldEvidence?.[key], old.fieldLabels?.[key]]) !==
      JSON.stringify([person[key], person.fieldEvidence?.[key], person.fieldLabels?.[key]])
    if (changed) throw new Error('字段已锁定，请先单独解锁 · ' + key)
  }
  for (const [field, entries] of Object.entries(person.fieldEvidence ?? {})) {
    if (fields.has(field)) entries.forEach(e => evidenceSource(doc, e))
  }
  const notes = { ...doc.extensions.characterNotes }
  if (note) notes[person.id] = note
  else delete notes[person.id]
  const next = { ...doc, characters: doc.characters.map(c => c === old ? person : c),
    extensions: { ...doc.extensions, characterNotes: notes } }
  const issues = validateDocument(next).issues
  if (issues.length) throw new Error(issues[0].path + ' · ' + issues[0].reason)
  const payload = { id: projectId, rev: Number.MAX_SAFE_INTEGER, data: next }
  if (new TextEncoder().encode(JSON.stringify(payload)).length > MAX_PROJECT_JSON_BYTES) throw new Error('工程超出保存上限')
  return next
}