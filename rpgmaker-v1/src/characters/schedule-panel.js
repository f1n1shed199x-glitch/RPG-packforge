import { DAYS, scheduleIssues, effectiveSlot } from './schedule.js'
import { DIRECTION_LABELS, buildDirectionIdMap } from '../pixel/frames.js'

function element(parent, tag, text = '') {
  const node = document.createElement(tag)
  node.textContent = text
  parent.append(node)
  return node
}

function select(parent, label, items, value) {
  const node = element(element(parent, 'label', label), 'select')
  node.setAttribute('aria-label', label)
  for (const [id, title] of items) node.add(new Option(title, id))
  node.value = value ?? ''
  return node
}

function input(parent, label, type, value) {
  const node = element(element(parent, 'label', label), 'input')
  node.type = type
  node.setAttribute('aria-label', label)
  node.value = value ?? ''
  return node
}

function button(parent, name, run) {
  const control = element(parent, 'button', name)
  control.type = 'button'
  control.onclick = run
  return control
}

function clock(minutes) {
  if (!Number.isInteger(minutes)) return ''
  return String(Math.floor(minutes / 60)).padStart(2, '0') + ':' + String(minutes % 60).padStart(2, '0')
}

function minutes(value) {
  const [hours, mins] = value.split(':').map(Number)
  return hours * 60 + mins
}

function choice(items, label) {
  return [['', label], ...items.map(item => [item.id, (item.name || item.label || item.id) + ' · ' + item.id.slice(-6)])]
}

function appearance(parent, doc, person, projectId) {
  const section = element(parent, 'details')
  element(section, 'summary', '外观与方向动画')
  const assets = choice(doc.assets, '未绑定')
  const portrait = select(section, '头像', assets, person.portraitId)
  const sprite = select(section, '立绘', assets, person.spriteId)
  const direction = select(section, '方向动画', [], '')
  const preview = element(section, 'div')
  const url = asset => '/projects/' + encodeURIComponent(projectId) + '/objects/' + asset.currentHash
  function show() {
    preview.replaceChildren()
    for (const control of [portrait, sprite]) {
      const asset = doc.assets.find(a => a.id === control.value)
      if (asset) {
        const image = element(preview, 'img')
        image.src = url(asset)
        image.alt = asset.name
      }
    }
    const asset = doc.assets.find(a => a.id === sprite.value)
    const frames = asset?.frames?.filter(f => f.direction === direction.value) ?? []
    if (!direction.value || !frames.length) return
    const image = new Image()
    const canvas = element(preview, 'canvas')
    const ctx = canvas.getContext('2d')
    let index = 0
    function draw() {
      if (!canvas.isConnected) return
      const frame = frames[index]
      canvas.width = frame.w
      canvas.height = frame.h
      ctx.drawImage(image, frame.x, frame.y, frame.w, frame.h, 0, 0, frame.w, frame.h)
      if (frames.length > 1 && asset.animation?.loop === false && index === frames.length - 1) return
      if (frames.length > 1) {
        index = (index + 1) % frames.length
        setTimeout(draw, frame.durationMs || 120)
      }
    }
    image.onload = draw
    image.src = url(asset)
  }
  function directions(value) {
    const asset = doc.assets.find(a => a.id === sprite.value)
    const groups = buildDirectionIdMap(asset?.frames)
    direction.replaceChildren(new Option('静态', ''))
    for (const [key, frames] of Object.entries(groups)) {
      direction.add(new Option(DIRECTION_LABELS[key] + ' · ' + frames.length + ' 帧', key))
    }
    direction.value = value || ''
    show()
  }
  portrait.onchange = direction.onchange = show
  sprite.onchange = () => directions('')
  directions(person.spriteDirection)
  return () => ({ portraitId: portrait.value, spriteId: sprite.value, spriteDirection: direction.value })
}

export function scheduleEditor(parent, doc, person, projectId) {
  const readAppearance = appearance(parent, doc, person, projectId)
  const section = element(parent, 'details')
  element(section, 'summary', '日程与条件覆盖')
  const activities = doc.activities.slice()
  const legacy = (person.schedule ?? []).filter(slot => !('startMinute' in slot) && !('endMinute' in slot))
  const controls = []
  const name = input(section, '新活动', 'text')
  const message = element(section, 'p')
  message.setAttribute('role', 'status')
  button(section, '添加活动', () => {
    const title = name.value.trim()
    if (!title) return
    const item = { id: 'activity_' + crypto.randomUUID(), name: title }
    activities.push(item)
    for (const { activity } of controls) activity.add(new Option(title, item.id))
    name.value = ''
    message.textContent = '已添加活动 · ' + title
  })
  const days = DAYS.map((day, i) => [i, day])
  const maps = choice(doc.maps, '选择地图')
  const groups = [element(section, 'fieldset'), element(section, 'fieldset')]
  function add(slot, override) {
    const row = element(groups[Number(override)], 'div')
    row.className = 'schedule-row'
    const day = select(row, '星期', days, slot.day ?? 0)
    const start = input(row, '开始', 'time', clock(slot.startMinute))
    const end = input(row, '结束', 'time', clock(slot.endMinute === 1440 ? 0 : slot.endMinute))
    const map = select(row, '地图', maps, slot.mapId)
    const anchor = select(row, '锚点', [], '')
    const activity = select(row, '活动', choice(activities, '选择活动'), slot.activityId)
    function anchors(value) {
      const current = doc.maps.find(m => m.id === map.value)
      anchor.replaceChildren()
      for (const [key, title] of choice(current?.objects.filter(o => o.kind === 'anchor') ?? [], '选择锚点')) {
        anchor.add(new Option(title, key))
      }
      anchor.value = value ?? ''
      activity.disabled = !anchor.value
    }
    map.onchange = () => { anchors(''); activity.value = '' }
    anchor.onchange = () => { activity.disabled = !anchor.value }
    anchors(slot.anchorId)
    const condition = override && input(row, '条件', 'text', slot.condition)
    const priority = override && input(row, '优先级', 'number', slot.priority)
    const read = () => ({
      ...slot, day: Number(day.value), startMinute: minutes(start.value),
      endMinute: slot.endMinute === 1440 && end.value === '00:00' ? 1440 : minutes(end.value),
      mapId: map.value, anchorId: anchor.value, activityId: activity.value,
      ...(override ? { condition: condition.value.trim(), priority: priority.value === '' ? null : Number(priority.value) } : {})
    })
    const item = { row, activity, read }
    controls.push(item)
    button(row, '移除', () => {
      controls.splice(controls.indexOf(item), 1)
      row.remove()
    })
  }
  for (const [index, group] of groups.entries()) {
    element(group, 'legend', index ? '条件覆盖' : '普通日程')
    button(group, index ? '添加覆盖' : '添加日程', () => add({ id: 'slot_' + crypto.randomUUID() }, index === 1))
  }
  if (legacy.length) element(section, 'p', '保留 ' + legacy.length + ' 项旧格式日程')
  for (const slot of person.schedule ?? []) {
    if (!legacy.includes(slot)) add(slot, slot.condition !== undefined)
  }
  const day = select(section, '预览星期', days, 0)
  const time = input(section, '预览时间', 'time', '08:00')
  const conditions = input(section, '生效条件', 'text')
  conditions.placeholder = '多个条件用逗号分隔'
  function readSlots() {
    const slots = controls.map(item => item.read())
    const issues = scheduleIssues({ ...doc, activities }, slots)
    if (issues.length) {
      const { path, reason } = issues[0]
      const index = Number(path.match(/\d+/)[0])
      section.open = true
      controls[index].row.scrollIntoView({ block: 'center' })
      throw new Error('日程第 ' + (index + 1) + ' 项 · ' + reason)
    }
    return slots
  }
  button(section, '预览日程', () => {
    try {
      const slots = readSlots()
      if (!time.value) throw new Error('请选择预览时间')
      const slot = effectiveSlot(slots, Number(day.value), minutes(time.value), conditions.value.split(/[,，]/).map(s => s.trim()))
      if (!slot) message.textContent = '此时无日程'
      else {
        const map = doc.maps.find(m => m.id === slot.mapId)
        const anchor = map.objects.find(o => o.id === slot.anchorId)
        const activity = activities.find(a => a.id === slot.activityId)
        message.textContent = [slot.condition || '普通日程', map.name, anchor.label || anchor.id, activity.name || activity.id].join(' · ')
      }
    } catch (error) {
      message.textContent = error.message
    }
  })
  return next => {
    const values = readAppearance()
    for (const [key, value] of Object.entries(values)) {
      if (value) next[key] = value
      else delete next[key]
    }
    const slots = readSlots()
    if (slots.length || next.schedule) next.schedule = [...legacy, ...slots]
    return activities
  }
}