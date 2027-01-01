import { editCharacter, mergeConflicts, mergePeople, registerPerson } from './registry.js'

const labels = { name: '姓名', role: '身份', aliases: '别名', relationships: '关系', age: '年龄', bio: '经历', stance: '立场' }
const describe = value => value == null ? '未填写' : typeof value === 'string' ? value : JSON.stringify(value)

function control(tag, text, parent) {
  const node = document.createElement(tag)
  node.textContent = text
  parent.append(node)
  return node
}

function button(parent, label, run) {
  const node = control('button', label, parent)
  node.type = 'button'
  node.onclick = run
  return node
}

function options(parent, values, title) {
  const node = control('select', '', parent)
  node.setAttribute('aria-label', title)
  for (const [value, label] of values) node.add(new Option(label, value))
  return node
}

function choosePerson(parent, people, title) {
  return options(parent, [['', '选择人物'], ...people.map(p => [p.id, p.name + ' · ' + p.id.slice(-8)])], title)
}

export function showRegistry(container, doc, source, text, commit) {
  container.replaceChildren()
  const message = control('p', '', container)
  message.setAttribute('role', 'status')
  function apply(change) {
    try {
      commit(change())
    } catch (error) {
      message.textContent = error.message
    }
  }
  const candidates = source?.candidates?.filter(c => c.kind === 'character') ?? []
  const people = candidates.filter(c => c.field === 'name')
  if (people.length) {
    const picker = options(container, people.map((c, i) => [c.entityId, (i + 1) + ' · ' + c.value +
      ' · ' + c.evidence[0].start]), '候选人物')
    picker.id = 'registryCandidate'
    const comparison = control('div', '', container)
    function compare() {
      comparison.replaceChildren()
      const group = candidates.filter(c => c.entityId === picker.value)
      const name = group.find(c => c.field === 'name')
      const action = options(comparison, [['create', '新建人物'], ['link', '链接既有'], ['alias', '作为别名'],
        ['defer', '暂缓'], ['reject', '拒绝']], '登记方式')
      action.id = 'registryAction'
      const target = choosePerson(comparison, doc.characters, '登记目标')
      target.id = 'registryTarget'
      if (name.decision === 'defer' || name.decision === 'reject') action.value = name.decision
      if (name.characterId) {
        action.value = 'link'
        action.disabled = target.disabled = true
        target.value = name.characterId
      }
      const rows = control('div', '', comparison)
      function refresh() {
        rows.replaceChildren()
        const linking = ['alias', 'link'].includes(action.value)
        target.hidden = !linking
        const person = linking ? doc.characters.find(c => c.id === target.value) : null
        const decisions = {}
        for (const c of group) {
          const row = control('div', '', rows)
          row.className = 'registry-row'
          const { start, end } = c.evidence[0]
          control('div', '[' + start + ', ' + end + ') ' + text.slice(start, end), row)
          const field = c.field === 'name' && action.value === 'alias' ? 'aliases' : c.field
          const current = person?.[field]
          control('div', '当前 · ' + describe(current), row)
          const equal = JSON.stringify(current) === JSON.stringify(c.value)
          control('div', labels[field] + ' · ' + describe(c.value) + ' · ' +
            (c.status === 'conflict' ? '待核实' : equal ? '相同' : current == null ? '新增' : '有差异'), row)
          const locked = person?.lockedFields?.includes(field)
          if (locked || c.status === 'accepted' || (c === name && action.value !== 'link') ||
              ['defer', 'reject'].includes(action.value)) {
            control('span', locked ? '已锁定' : c.status === 'accepted' ? '已接受' : '随登记方式处理', row)
            continue
          }
          const choice = options(row, [['defer', '暂缓'], ['accept', '接受'], ['reject', '拒绝']], labels[field])
          choice.dataset.field = field
          choice.value = c.status === 'rejected' ? 'reject' : c === name && equal ? 'accept' : 'defer'
          const decision = decisions[c.id] = { action: choice.value }
          const partner = field === 'relationships' ? choosePerson(row, doc.characters, '关系对象') : null
          if (partner) {
            partner.hidden = true
            partner.onchange = () => { decision.targetId = partner.value }
          }
          choice.onchange = () => {
            decision.action = choice.value
            if (partner) partner.hidden = choice.value !== 'accept'
          }
        }
        const save = button(rows, '确认登记', () => apply(() => registerPerson(doc, source.id, source.revision,
          picker.value, { action: action.value, targetId: target.value, decisions })))
        save.id = 'registryCommit'
        save.disabled = linking && !person
      }
      target.onchange = action.onchange = refresh
      refresh()
    }
    picker.onchange = compare
    compare()
  }

  if (!doc.characters.length) return
  control('h3', '已登记人物', container)
  const person = choosePerson(container, doc.characters, '已登记人物')
  person.id = 'registryPerson'
  const fields = control('div', '', container)
  person.onchange = () => {
    fields.replaceChildren()
    const item = doc.characters.find(c => c.id === person.value)
    if (!item) return
    const name = control('input', '', fields)
    name.value = item.name
    name.setAttribute('aria-label', '编辑姓名')
    name.disabled = item.lockedFields?.includes('name') ?? false
    button(fields, '保存姓名', () => apply(() => editCharacter(doc, item.id, { name: name.value }))).disabled = name.disabled
    const lock = options(fields, Object.entries(labels), '锁定字段')
    const toggle = button(fields, '', () => apply(() => editCharacter(doc, item.id,
      { field: lock.value, locked: !item.lockedFields?.includes(lock.value) })))
    lock.onchange = () => { toggle.textContent = item.lockedFields?.includes(lock.value) ? '解锁字段' : '锁定字段' }
    lock.onchange()
    if (doc.characters.length < 2) return
    const target = choosePerson(fields, doc.characters.filter(c => c.id !== item.id), '合并至')
    target.id = 'mergeTarget'
    const preview = control('div', '', fields)
    target.onchange = () => {
      preview.replaceChildren()
      const to = doc.characters.find(c => c.id === target.value)
      if (!to) return
      control('p', '将 ' + item.name + ' 合并至 ' + to.name + '，保留目标 ID，更新引用。', preview)
      const choices = {}
      for (const field of mergeConflicts(item, to)) {
        const label = control('label', labels[field] ?? field, preview)
        const select = options(label, [['', '选择保留值'], ['from', '原人物 · ' + describe(item[field])],
          ['to', '目标人物 · ' + describe(to[field])]], field)
        select.onchange = () => { choices[field] = select.value }
      }
      button(preview, '确认合并', () => apply(() => mergePeople(doc, item.id, to.id, choices))).id = 'mergeConfirm'
    }
  }
}