import { groups, updateCard } from './card.js'
import { scheduleEditor } from './schedule-panel.js'
import { createEvidenceReader } from './evidence.js'
import {
  analyzeCharacterDeletionImpact,
  deleteCharacterWithCleanup,
  getCharacterEvents
} from '../timeline/index.js'

function node(parent, tag, text = '') {
  const element = document.createElement(tag)
  element.textContent = text
  parent.append(element)
  return element
}

function button(parent, text, action) {
  const element = node(parent, 'button', text)
  element.type = 'button'
  element.onclick = action
  return element
}

function input(parent, label, value, type = 'text') {
  const element = node(parent, type === 'textarea' ? 'textarea' : 'input')
  if (type !== 'textarea') element.type = type
  element.setAttribute('aria-label', label)
  element.value = value ?? ''
  return element
}

function lines(value) {
  return value.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
}

function listEditor(parent, items, makeRow, createItem) {
  const list = node(parent, 'div')
  function add(item) {
    const row = node(list, 'div')
    const read = makeRow(row, item)
    row.readValue = read
    button(row, '移除', () => row.remove())
  }
  items.forEach(add)
  button(parent, '添加', () => add(createItem()))
  return () => Array.from(list.children, row => row.readValue())
}

function editor(box, type, label, value, doc) {
  if (type === 'relations') {
    return listEditor(box, value ?? [], (row, item) => {
      const target = node(row, 'select')
      target.setAttribute('aria-label', '关系目标')
      target.add(new Option('选择人物', ''))
      for (const person of doc.characters) target.add(new Option(person.name + ' · ' + person.id.slice(-8), person.id))
      target.value = item.targetId ?? ''
      const relation = input(row, '关系说明', item.label)
      return () => ({ ...item, targetId: target.value, label: relation.value })
    }, () => ({}))
  }
  if (type === 'axes') {
    return listEditor(box, value ?? [], (row, item) => {
      const name = input(row, '轴名', item.name)
      const low = input(row, '低值含义', item.lowLabel)
      const high = input(row, '高值含义', item.highLabel)
      const initial = input(row, '初值', item.initial, 'number')
      initial.min = 0
      initial.max = 100
      return () => ({ ...item, name: name.value, lowLabel: low.value, highLabel: high.value,
        initial: initial.value === '' ? undefined : Number(initial.value) })
    }, () => ({ id: 'axis_' + crypto.randomUUID() }))
  }
  if (type === 'gifts') {
    const controls = [['loved', '最爱'], ['liked', '喜欢'], ['disliked', '讨厌']].map(([key, title]) => {
      const element = input(node(box, 'label', title), title, value?.[key]?.join('\n'), 'textarea')
      return [key, element]
    })
    return () => ({ ...value, ...Object.fromEntries(controls.map(([key, element]) => [key, lines(element.value)])) })
  }
  const field = input(box, label, type === 'list' ? value?.join('\n') : value,
    type === 'list' || type === 'text' ? 'textarea' : type)
  if (type === 'list') field.placeholder = '每行一项'
  if (type === 'number') {
    field.min = -100
    field.max = 100
    return () => field.value === '' ? undefined : Number(field.value)
  }
  return () => type === 'list' ? lines(field.value) : field.value
}

export function createCardPanel({ session, apply, onOpenEvent, confirmImpact, onStatus }) {
  const $ = id => document.getElementById(id)
  const dialog = $('cardDialog')
  const select = $('cardPerson')
  const eventsListEl = $('cardEventsList')
  const deleteBtn = $('cardDeleteBtn')
  const body = $('cardFields')
  const status = $('cardStatus')
  let task, draft, fields, readSchedule
  const active = () => task && session.canApplyJob(task.token, { requireSameRev: true, requireSameEditSeq: true })
  const reader = createEvidenceReader(session, active)

  function close() {
    reader.close()
    if (task) session.cancelJob(task.token)
    task = draft = null
    body.replaceChildren()
    if (eventsListEl) eventsListEl.replaceChildren()
    if (dialog?.open) dialog.close()
  }

  function renderRelatedEvents(doc, personId) {
    if (!eventsListEl) return
    eventsListEl.replaceChildren()
    const items = getCharacterEvents(doc, personId)
    if (!items.length) {
      const empty = node(eventsListEl, 'p', '暂无关联年表事件')
      empty.className = 't01-muted'
      return
    }
    for (const item of items) {
      const evt = item.event
      const row = node(eventsListEl, 'div')
      row.className = 't02-rel-event-row'
      row.dataset.eventId = evt.id

      const jumpBtn = button(row, `${evt.title} · ${item.displayText}`, () => {
        if (onOpenEvent) onOpenEvent(evt.id)
      })
      jumpBtn.className = 't02-link-chip t02-link-event'
      jumpBtn.dataset.jumpEventId = evt.id

      const metaBits = [`原文时间：${item.raw}`]
      const others = (evt.participants ?? [])
        .filter(pid => pid !== personId)
        .map(pid => doc.characters.find(c => c.id === pid)?.name ?? pid)
      if (others.length) metaBits.push(`同场：${others.join('、')}`)
      if (evt.mapId) {
        const m = doc.maps.find(mp => mp.id === evt.mapId)
        if (m) metaBits.push(`地图：${m.name}`)
      }
      const meta = node(row, 'span', metaBits.join(' ｜ '))
      meta.className = 't01-meta'

      for (let i = 0; i < (evt.evidence?.length ?? 0); i++) {
        const ref = evt.evidence[i]
        const srcBtn = button(row, `回原文 [${ref.start}, ${ref.end})`, () => reader.open(ref))
        srcBtn.className = 't02-link-chip t02-link-source'
        srcBtn.dataset.evidenceIndex = String(i)
      }
    }
  }

  function load() {
    const doc = session.state.doc
    const found = doc.characters.find(c => c.id === select.value)
    if (!found) return
    draft = structuredClone(found)
    body.replaceChildren()
    fields = []
    status.textContent = ''
    $('cardNote').value = doc.extensions.characterNotes?.[draft.id] ?? ''
    renderRelatedEvents(doc, draft.id)
    readSchedule = scheduleEditor(body, doc, draft, task.token.projectId)
    for (const [group, rows] of groups) {
      const section = node(body, 'details')
      section.open = group === '基本资料'
      node(section, 'summary', group)
      for (const [key, label, type] of rows) {
        const row = node(section, 'section')
        row.dataset.field = key
        const box = node(row, 'fieldset')
        node(box, 'legend', label)
        const read = editor(box, type, label, draft[key], doc)
        const tag = node(box, 'select')
        tag.setAttribute('aria-label', label + '标签')
        for (const [value, name] of [['', '未标注'], ['fact', '事实'], ['inferred', '推断']]) tag.add(new Option(name, value))
        tag.value = draft.fieldLabels?.[key] ?? ''
        const locked = draft.lockedFields?.includes(key)
        const initial = JSON.stringify(read())
        box.disabled = Boolean(locked)
        const lock = button(row, locked ? '解锁' : '锁定', () => {
          const locks = new Set(draft.lockedFields ?? [])
          if (locks.has(key)) locks.delete(key)
          else locks.add(key)
          draft.lockedFields = [...locks]
          lock.textContent = locks.has(key) ? '解锁' : '锁定'
          box.disabled = Boolean(locked) || locks.has(key)
          evidence()
          status.textContent = locked && !locks.has(key) ? '请先保存解锁状态，再重新打开人物卡编辑' : '请保存人物卡使锁定状态生效'
        })
        const links = node(row, 'div')
        function evidence() {
          links.replaceChildren()
          const entries = draft.fieldEvidence?.[key] ?? []
          entries.forEach((ref, i) => {
            const title = '证据 ' + (i + 1) + ' · 修订 ' + ref.revision + ' · [' + ref.start + ', ' + ref.end + ')'
            button(links, title, () => reader.open(ref))
            const remove = button(links, '移除证据', () => {
              entries.splice(i, 1)
              evidence()
            })
            remove.disabled = box.disabled
          })
          const add = button(links, '选择来源', () => reader.open(null, ref => {
            draft.fieldEvidence ??= {}
            draft.fieldEvidence[key] ??= []
            if (!entries.some(e => JSON.stringify(e) === JSON.stringify(ref))) draft.fieldEvidence[key].push(ref)
            evidence()
          }))
          add.disabled = box.disabled || !doc.sources.length
        }
        evidence()
        fields.push({ key, read, tag, locked, row, initial })
      }
    }
  }

  function open(characterId = null) {
    const doc = session.state.doc
    if (!doc || doc.format !== 2 || !doc.characters?.length) return
    close()
    task = session.beginJob('character-card')
    select.replaceChildren()
    for (const person of doc.characters) {
      select.add(new Option(person.name + ' · ' + person.id.slice(-8), person.id))
    }
    if (characterId && doc.characters.some(c => c.id === characterId)) {
      select.value = characterId
    }
    load()
    dialog.showModal()
  }

  $('cardOpen').onclick = () => open()
  select.onchange = load

  if (deleteBtn) {
    deleteBtn.onclick = async () => {
      if (!active() || !draft) {
        status.textContent = '工程已变化，请重新打开人物卡'
        return
      }
      try {
        const doc = session.state.doc
        const impact = analyzeCharacterDeletionImpact(doc, draft.id)
        const impactLines = []
        for (const ev of impact.events) {
          impactLines.push(
            `年表事件「${ev.title}」（原文时间：${ev.timeRaw}）将移除参与者「${impact.characterName}」${ev.willHaveZeroParticipants ? '（移除后该事件暂无参与者）' : ''}`
          )
        }
        for (const rel of impact.relationships) {
          impactLines.push(`人物「${rel.characterName}」的关系「${rel.label || '未标注'}」将移除对「${impact.characterName}」的指向`)
        }
        for (const obj of impact.mapObjects) {
          impactLines.push(`地图「${obj.mapName}」对象 (${obj.x}, ${obj.y}) 将清除人物绑定`)
        }
        for (const act of impact.activities) {
          impactLines.push(`活动「${act.title}」将移除或清理关联`)
        }
        for (const ref of impact.plannedRuleRefs ?? []) {
          impactLines.push(`计划剧情「${ref.title}」的${ref.fields.join('、')}引用了该人物（删除后将标记为悬空角色并阻止发布）`)
        }
        if (impact.candidateLinks > 0) {
          impactLines.push(`原文候选中 ${impact.candidateLinks} 条已关联记录将解除指向`)
        }
        if (!impactLines.length) {
          impactLines.push(`人物「${impact.characterName}」当前未被事件、关系、地图对象或活动引用`)
        }

        if (confirmImpact) {
          const ok = await confirmImpact({
            title: `删除人物影响清单 · ${impact.characterName}`,
            summary: `删除「${impact.characterName}」将影响 ${impact.events.length} 条年表事件、${impact.relationships.length} 条关系、${impact.mapObjects.length} 个地图对象（共 ${impact.totalImpacts} 处）。确认后可通过主界面「撤销」恢复。`,
            lines: impactLines,
            confirmText: '确认删除人物'
          })
          if (!ok || !active()) {
            status.textContent = '已取消删除人物'
            return
          }
        }

        const { doc: nextDoc } = deleteCharacterWithCleanup(doc, draft.id, task.token.projectId)
        const removedName = impact.characterName
        apply(nextDoc)
        close()
        if (onStatus) onStatus(`已删除人物「${removedName}」（已同步清理 ${impact.events.length} 条关联事件，可按撤销恢复）`)
      } catch (error) {
        status.textContent = error.message
      }
    }
  }

  $('cardSave').onclick = () => {
    if (!active()) {
      status.textContent = '工程已变化，请重新打开人物卡'
      return
    }
    const person = structuredClone(draft)
    for (const { key, read, tag, locked, initial } of fields) {
      if (locked) continue
      const value = read()
      if (JSON.stringify(value) !== initial) {
        if (value === undefined || value === '' || (Array.isArray(value) && !value.length)) delete person[key]
        else person[key] = value
      }
      if (tag.value) {
        person.fieldLabels ??= {}
        person.fieldLabels[key] = tag.value
      } else if (person.fieldLabels) delete person.fieldLabels[key]
    }
    try {
      const activities = readSchedule(person)
      apply(updateCard({ ...session.state.doc, activities }, person, $('cardNote').value, task.token.projectId))
      close()
    } catch (error) {
      status.textContent = error.message
      const field = fields.find(f => error.message.includes('.' + f.key))
      if (field) {
        field.row.closest('details').open = true
        field.row.scrollIntoView({ block: 'center' })
      }
    }
  }
  $('cardClose').onclick = dialog.oncancel = close
  return { open, close }
}