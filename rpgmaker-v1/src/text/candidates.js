import { extractCandidates, mergeCandidates } from './offline.js'

const labels = {
  name: '姓名', aliases: '别名', role: '身份', relationships: '关系', event: '事件',
  title: '标题', age: '年龄', bio: '经历', stance: '立场'
}

export function previewCandidates(container, source, text, apply) {
  const { candidates, notes } = extractCandidates(source, text)
  const merged = mergeCandidates(source, candidates)
  const added = merged.length - (source.candidates?.length ?? 0)
  const names = new Map()
  const saved = new Map((source.candidates ?? []).map(c => [c.id, c]))
  const overview = document.createElement('p')
  const people = candidates.filter(c => c.field === 'name')
  people.forEach((person, i) => names.set(person.entityId, (i + 1) + ' · ' + person.value))
  overview.textContent = people.length + ' 位人物 · ' + candidates.length + ' 项候选 · 新增 ' + added +
    ' · 待整理 ' + notes.length + ' 处'
  const previous = source.history?.at(-1)
  if (previous?.candidates?.length) {
    overview.textContent += ' · 新修订，上一版有 ' + previous.candidates.length + ' 项候选'
  }
  const list = document.createElement('div')
  list.className = 'candidate-list'
  function row(label, start, end) {
    const item = document.createElement('article')
    const title = document.createElement('strong')
    title.textContent = label + ' · [' + start + ', ' + end + ')'
    const quote = document.createElement('div')
    quote.textContent = text.slice(start, end)
    item.append(title, quote)
    list.append(item)
  }
  for (const candidate of candidates) {
    const { start, end } = candidate.evidence[0]
    const name = names.get(candidate.entityId)
    const status = saved.get(candidate.id)?.status ?? candidate.status
    const value = Array.isArray(candidate.value) ? candidate.value.join('、') : candidate.value
    row((name ? name + ' · ' : '') + labels[candidate.field] + ' · ' + value +
      ({ conflict: ' · 待核实', rejected: ' · 已拒绝', accepted: ' · 已接受' }[status] ?? ''), start, end)
  }
  const remaining = document.createElement('details')
  const summary = document.createElement('summary')
  summary.textContent = '待整理原文 · ' + notes.length + ' 处'
  remaining.append(summary)
  let index = 0
  const more = document.createElement('button')
  more.type = 'button'
  more.textContent = '显示更多'
  function showNotes() {
    const endIndex = Math.min(notes.length, index + 30)
    for (; index < endIndex; index++) {
      const { start, end } = notes[index]
      const line = document.createElement('p')
      line.textContent = '[' + start + ', ' + end + ') ' + text.slice(start, end)
      remaining.insertBefore(line, more)
    }
    more.hidden = index === notes.length
  }
  remaining.append(more)
  remaining.ontoggle = () => { if (remaining.open && !index) showNotes() }
  more.onclick = showNotes
  const save = document.createElement('button')
  save.id = 'candidateSave'
  save.type = 'button'
  save.textContent = '保存候选'
  save.disabled = !added
  save.onclick = () => apply({ ...source, candidates: merged })
  const cancel = document.createElement('button')
  cancel.id = 'candidateCancel'
  cancel.type = 'button'
  cancel.textContent = '关闭预览'
  cancel.onclick = () => container.replaceChildren()
  container.replaceChildren(overview, list, remaining, save, cancel)
}