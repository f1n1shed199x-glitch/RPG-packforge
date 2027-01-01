import { collisionResolver, inside, reachableCells } from './collision.js'

export const directions = { up: [0, -1], right: [1, 0], down: [0, 1], left: [-1, 0] }
export const objectNames = { spawn: '出生点', anchor: '锚点', hotspot: '热点', door: '门', npc: '人物' }
const messages = {
  object_out_of_bounds: '对象越界', hotspot_out_of_bounds: '热点范围越界',
  target_map_missing: '目标地图不存在', target_out_of_bounds: '落点越界',
  target_blocked: '落点被阻挡', source_blocked: '所在格被阻挡',
  duplicate_door: '同格有多扇门', unreachable: '从出生点无法走到这里'
}

export function doorError(doc, door) {
  const target = doc.maps.find(m => m.id === door.targetMapId)
  if (!target) return 'target_map_missing'
  if (!inside(target, door.targetX, door.targetY)) return 'target_out_of_bounds'
  const blocked = collisionResolver(doc, target)
  if (blocked(door.targetY * target.width + door.targetX)) return 'target_blocked'
}

export function sceneIssues(doc) {
  const issues = []
  for (const map of doc.maps) {
    const collision = collisionResolver(doc, map)
    const spawns = map.objects.filter(obj => obj.kind === 'spawn')
    const reachable = spawns.length ? reachableCells(map, collision, spawns) : null
    const doors = new Set()
    for (const obj of map.objects) {
      const index = obj.y * map.width + obj.x
      const report = code => issues.push({
        code, level: code === 'unreachable' ? 'warning' : 'error',
        mapId: map.id, objectId: obj.id, x: obj.x, y: obj.y, message: messages[code]
      })
      if (!inside(map, obj.x, obj.y)) {
        report('object_out_of_bounds')
        continue
      }
      if (obj.kind === 'hotspot' && (!Number.isInteger(obj.width) || !Number.isInteger(obj.height) ||
          obj.width < 1 || obj.height < 1 || !inside(map, obj.x + obj.width - 1, obj.y + obj.height - 1))) {
        report('hotspot_out_of_bounds')
      }
      if (obj.kind === 'door') {
        if (doors.has(index)) report('duplicate_door')
        doors.add(index)
        const error = doorError(doc, obj)
        if (error) report(error)
      }
      if (obj.kind === 'door' || obj.kind === 'spawn') {
        if (collision(index)) report('source_blocked')
        else if (reachable && !reachable[index]) report('unreachable')
      }
    }
  }
  return issues
}

export function step(doc, position, direction) {
  const map = doc.maps.find(m => m.id === position.mapId)
  if (!map || !inside(map, position.x, position.y)) throw new Error('当前位置无效')
  const [dx, dy] = directions[direction]
  const x = position.x + dx, y = position.y + dy
  if (!inside(map, x, y)) throw new Error('地图边界')
  if (collisionResolver(doc, map)(y * map.width + x)) throw new Error('该格被阻挡')
  const doors = map.objects.filter(obj => obj.kind === 'door' && obj.x === x && obj.y === y)
  if (!doors.length) return { mapId: map.id, x, y, facing: direction }
  if (doors.length > 1) throw new Error(messages.duplicate_door)
  const door = doors[0]
  const error = doorError(doc, door)
  if (error) throw new Error(messages[error])
  // A landing is not a second movement. A door there fires only when entered again.
  return { mapId: door.targetMapId, x: door.targetX, y: door.targetY, facing: door.facing ?? direction }
}

export function saveObject(doc, mapId, object, reverseFacing) {
  const map = doc.maps.find(m => m.id === mapId)
  if (!map) throw new Error('地图不存在')
  const existing = map.objects.find(o => o.id === object.id)
  const add = (target, entry) => {
    const index = target.objects.findIndex(o => o.id === entry.id)
    const objects = target.objects.slice()
    if (index < 0) objects.push(entry)
    else objects[index] = entry
    return { ...target, objects }
  }
  let maps = doc.maps.map(m => m === map ? add(m, { ...existing, ...object }) : m)
  const changed = new Map([[mapId, new Set([object.id])]])
  if (reverseFacing && object.kind === 'door') {
    const reverse = {
      id: crypto.randomUUID(), kind: 'door', x: object.targetX, y: object.targetY,
      targetMapId: mapId, targetX: object.x, targetY: object.y, facing: reverseFacing
    }
    if (!changed.has(object.targetMapId)) changed.set(object.targetMapId, new Set())
    changed.get(object.targetMapId).add(reverse.id)
    maps = maps.map(m => m.id === object.targetMapId ? add(m, reverse) : m)
  }
  const next = { ...doc, maps }
  const issue = sceneIssues(next).find(i => changed.get(i.mapId)?.has(i.objectId) && i.level === 'error')
  if (issue) throw new Error(issue.message)
  return next
}