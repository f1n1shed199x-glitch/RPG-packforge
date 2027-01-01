import { collisionResolver, inside } from './collision.js'
import { scheduleReferences } from '../characters/schedule.js'
import { directions, objectNames, sceneIssues, saveObject, step } from './entities.js'

export function createScene({ context, inspect, update, locate, draw, hint }) {
  const $ = id => document.getElementById(id)
  const list = $('objectList')
  const dialog = $('objectDialog')
  const panel = $('scenePanel')
  let selected = null, walking = null, editing = null, currentMap = null
  const names = { up: '上', down: '下', left: '左', right: '右' }
  for (const id of ['doorFacing', 'reverseFacing']) {
    for (const direction of Object.keys(directions)) $(id).append(new Option(names[direction], direction))
  }

  function selectedObject() {
    return context().map?.objects.find(obj => obj.id === list.value)
  }

  function showCell() {
    const { doc, map, brush } = context()
    if (!map || !panel.open) return
    const cell = $('cellCollision')
    cell.disabled = !selected
    cell.value = selected ? map.collision[selected.index] ?? '' : ''
    $('sceneCell').textContent = selected ? '(' + selected.x + ', ' + selected.y + ')' : '未选中'
    $('collisionStatus').textContent = selected
      ? (collisionResolver(doc, map)(selected.index) ? '阻挡' : '可通行') + (cell.value ? ' · 单格覆盖' : ' · 继承')
      : '用查看工具选择地图格'
    const frame = doc.assets.find(a => a.id === brush?.assetId)?.frames?.find(f => f.id === brush.frameId)
    $('tileCollision').disabled = !frame
    $('tileCollision').value = typeof frame?.solid === 'boolean' ? String(Number(frame.solid)) : ''
  }

  function pick(point) {
    const { map } = context()
    selected = point && inside(map, point.x, point.y) ? { ...point, index: point.y * map.width + point.x } : null
    showCell()
  }

  function syncObject() {
    const obj = selectedObject()
    $('objectEdit').disabled = !obj || !['spawn', 'anchor', 'hotspot', 'door'].includes(obj.kind)
    $('objectLocate').disabled = $('objectRemove').disabled = !obj
    $('objectTarget').disabled = obj?.kind !== 'door'
  }

  function refresh() {
    const { map } = context()
    panel.hidden = !map
    if (!map) return
    if (map.id !== currentMap) {
      selected = null
      currentMap = map.id
    } else if (selected) {
      selected = inside(map, selected.x, selected.y)
        ? { ...selected, index: selected.y * map.width + selected.x }
        : null
    }
    const id = list.value
    list.replaceChildren(...map.objects.map(obj => new Option(
      (objectNames[obj.kind] ?? obj.kind) + ' · ' + (obj.label || obj.id) + ' (' + obj.x + ',' + obj.y + ')', obj.id
    )))
    if (map.objects.some(obj => obj.id === id)) list.value = id
    syncObject()
    $('walkStart').disabled = !map.objects.some(obj => obj.kind === 'spawn')
    $('sceneIssues').replaceChildren()
    showCell()
  }

  function stop() {
    walking = null
    $('walkPad').hidden = $('walkStop').hidden = true
    $('walkStatus').textContent = ''
    $('walkStart').hidden = false
  }

  function go(mapId, point, id) {
    const map = context().doc.maps.find(m => m.id === mapId)
    if (!map || !inside(map, point.x, point.y)) {
      hint('目标不存在或越界')
      return
    }
    locate(mapId, point)
    if (id) list.value = id
    syncObject()
    pick(point)
  }

  function check() {
    const { doc } = context()
    const view = $('sceneIssues')
    view.replaceChildren()
    const issues = sceneIssues(doc)
    if (!issues.length) view.textContent = '未发现错误或可达性警告'
    for (const issue of issues) {
      const button = document.createElement('button')
      button.dataset.level = issue.level
      const map = doc.maps.find(m => m.id === issue.mapId)
      button.textContent = (issue.level === 'warning' ? '警告' : '错误') + ' · ' + map.name + ' / ' +
        issue.objectId + ' (' + issue.x + ',' + issue.y + ') ' + issue.message
      button.onclick = () => {
        stop()
        go(issue.mapId, issue, issue.objectId)
      }
      view.append(button)
    }
  }

  function change(next) {
    stop()
    update(next)
    check()
  }

  panel.ontoggle = () => {
    if (panel.open) showCell()
    else stop()
    draw()
  }
  $('showCollision').onchange = draw
  $('cellCollision').onchange = () => {
    const { doc, map } = context()
    const value = $('cellCollision').value
    const collision = map.collision.slice()
    collision[selected.index] = value === '' ? null : Number(value)
    change({ ...doc, maps: doc.maps.map(m => m === map ? { ...m, collision } : m) })
  }
  $('tileCollision').onchange = () => {
    const { doc, brush } = context()
    const value = $('tileCollision').value
    const assets = doc.assets.map(asset => {
      if (asset.id !== brush.assetId) return asset
      const frames = asset.frames.map(frame => {
        if (frame.id !== brush.frameId) return frame
        const next = { ...frame }
        if (value === '') delete next.solid
        else next.solid = value === '1'
        return next
      })
      return { ...asset, frames }
    })
    change({ ...doc, assets })
  }
  list.onchange = syncObject
  $('sceneCheck').onclick = check
  $('objectLocate').onclick = () => {
    stop()
    go(currentMap, selectedObject(), list.value)
  }
  $('objectTarget').onclick = () => {
    stop()
    const obj = selectedObject()
    go(obj.targetMapId, { x: obj.targetX, y: obj.targetY })
  }
  $('objectRemove').onclick = () => {
    const { doc, map } = context()
    const refs = scheduleReferences(doc, map.id, list.value)
    if (refs.length) return hint('锚点仍被引用 · ' + refs.join('、'))
    const objects = map.objects.filter(obj => obj.id !== list.value)
    change({ ...doc, maps: doc.maps.map(m => m === map ? { ...m, objects } : m) })
  }

  function syncFields() {
    const kind = $('objectKind').value
    $('hotspotSize').hidden = kind !== 'hotspot'
    $('doorSettings').hidden = kind !== 'door'
    $('reverseChoice').hidden = Boolean(editing)
    $('reverseDirection').hidden = !$('doorReverse').checked
  }

  function open(obj) {
    const { doc, map } = context()
    editing = obj
    $('objectTitle').textContent = obj ? '属性 · ' + obj.id : '新增场景对象'
    $('objectKind').disabled = Boolean(obj)
    $('objectKind').value = obj?.kind ?? 'spawn'
    $('objectLabel').value = obj?.label ?? ''
    $('objectX').value = obj?.x ?? selected?.x ?? 0
    $('objectY').value = obj?.y ?? selected?.y ?? 0
    $('objectW').value = obj?.width ?? 1
    $('objectH').value = obj?.height ?? 1
    $('doorMap').replaceChildren(...doc.maps.map(m => new Option(m.name + ' · ' + m.id, m.id)))
    $('doorMap').value = obj?.targetMapId ?? doc.maps.find(m => m !== map)?.id ?? map.id
    $('doorX').value = obj?.targetX ?? 0
    $('doorY').value = obj?.targetY ?? 0
    $('doorFacing').value = obj?.facing ?? 'down'
    $('doorReverse').checked = false
    $('objectWarning').textContent = ''
    syncFields()
    dialog.showModal()
  }

  $('objectAdd').onclick = () => open(null)
  $('objectEdit').onclick = () => open(selectedObject())
  $('objectKind').onchange = $('doorReverse').onchange = syncFields
  $('objectCancel').onclick = () => dialog.close()
  $('objectApply').onclick = () => {
    const { doc, map } = context()
    const obj = {
      id: editing?.id ?? crypto.randomUUID(), kind: $('objectKind').value,
      x: $('objectX').valueAsNumber, y: $('objectY').valueAsNumber, label: $('objectLabel').value.trim()
    }
    if (obj.kind === 'anchor' && !obj.label) {
      $('objectWarning').textContent = '请输入锚点标签'
      return
    }
    if (obj.kind === 'hotspot') {
      obj.width = $('objectW').valueAsNumber
      obj.height = $('objectH').valueAsNumber
    }
    if (obj.kind === 'door') {
      obj.targetMapId = $('doorMap').value
      obj.targetX = $('doorX').valueAsNumber
      obj.targetY = $('doorY').valueAsNumber
      obj.facing = $('doorFacing').value
    }
    try {
      const next = saveObject(doc, map.id, obj, $('doorReverse').checked ? $('reverseFacing').value : null)
      dialog.close()
      change(next)
      list.value = obj.id
      syncObject()
    } catch (error) {
      $('objectWarning').textContent = error.message
    }
  }

  function move(direction) {
    if (!walking) return
    try {
      if (direction) walking = step(context().doc, walking, direction)
      go(walking.mapId, walking)
      $('walkStatus').textContent = context().map.name + ' (' + walking.x + ',' + walking.y + ') · 朝' + names[walking.facing]
    } catch (error) {
      $('walkStatus').textContent = error.message
    }
  }

  $('walkStart').onclick = () => {
    const { map, doc } = context()
    const spawn = selectedObject()?.kind === 'spawn' ? selectedObject() : map.objects.find(o => o.kind === 'spawn')
    if (!spawn) return
    if (collisionResolver(doc, map)(spawn.y * map.width + spawn.x)) {
      $('walkStatus').textContent = '出生点被阻挡'
      return
    }
    inspect()
    walking = { mapId: map.id, x: spawn.x, y: spawn.y, facing: 'down' }
    $('walkStart').hidden = true
    $('walkPad').hidden = $('walkStop').hidden = false
    move()
  }
  $('walkStop').onclick = () => {
    stop()
    draw()
  }
  for (const button of $('walkPad').children) button.onclick = () => move(button.dataset.step)
  return {
    refresh, pick, showCell, stop,
    reset() {
      stop()
      dialog.close()
      selected = currentMap = null
      panel.open = $('showCollision').checked = false
    },
    get actor() { return walking },
    get collision() {
      const { doc, map } = context()
      return panel.open && $('showCollision').checked && map ? collisionResolver(doc, map) : null
    }
  }
}