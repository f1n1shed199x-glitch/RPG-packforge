import { collisionResolver } from '../map/collision.js'
import { doorError } from '../map/entities.js'
import { validateDocument } from '../core/schema.js'
import { assertResolvedSheets } from '../io/xnb/resolve.js'

export function mapDependencies(doc, selectedIds) {
  const checked = validateDocument(doc)
  if (!checked.ok) throw new Error('工程结构无效 · ' + checked.issues[0].path)
  assertResolvedSheets(doc)
  const byId = new Map(doc.maps.map(m => [m.id, m]))
  const mapIds = new Set(selectedIds)
  const assetIds = new Set()
  const maps = []
  const characterIds = new Set()
  for (const id of mapIds) {
    const map = byId.get(id)
    if (!map) throw new Error('缺少地图 ' + id)
    maps.push(map)
    for (const layer of map.layers) {
      for (const cell of layer.cells) if (cell) assetIds.add(cell.assetId)
    }
    for (const obj of map.objects) {
      if (obj.spriteAssetId) assetIds.add(obj.spriteAssetId)
      if (obj.characterId) characterIds.add(obj.characterId)
      if (obj.kind === 'door') {
        if (doorError(doc, obj)) throw new Error('门 ' + obj.id + ' 的落点无效或被阻挡')
        mapIds.add(obj.targetMapId)
      }
    }
  }
  const characters = doc.characters.filter(ch => characterIds.has(ch.id)).map(ch => {
    const record = { id: ch.id, name: ch.name }
    for (const key of ['portraitId', 'spriteId']) {
      if (ch[key]) {
        record[key] = ch[key]
        assetIds.add(ch[key])
      }
    }
    return record
  })
  return { maps, assetIds, characters }
}

function publicObject(obj) {
  const { id, kind, x, y } = obj
  const result = { id, kind, x, y }
  for (const key of ['offsetX', 'offsetY', 'visible', 'spriteAssetId', 'spriteFrameId']) {
    if (obj[key] !== undefined && obj[key] !== null) result[key] = obj[key]
  }
  if (kind === 'anchor' || kind === 'hotspot') result.label = obj.label ?? ''
  if (kind === 'hotspot') {
    result.width = obj.width
    result.height = obj.height
  }
  if (kind === 'door') {
    result.targetMapId = obj.targetMapId
    result.targetX = obj.targetX
    result.targetY = obj.targetY
    if (obj.facing) result.facing = obj.facing
  }
  if (kind === 'tiled') {
    const original = obj.extensions?.tiled?.object
    result.pixelWidth = original?.width ?? 0
    result.pixelHeight = original?.height ?? 0
  }
  if (obj.characterId) result.characterId = obj.characterId
  return result
}

export function publicMap(doc, map) {
  const { id, name, width, height, tileWidth, tileHeight } = map
  const collision = collisionResolver(doc, map)
  const layers = map.layers.map(layer => ({
    id: layer.id, name: layer.name, visible: layer.visible, locked: layer.locked,
    occludes: Boolean(layer.occludes),
    cells: layer.cells.map(c => c ? {
      assetId: c.assetId, frameId: c.frameId, h: c.h, v: c.v, d: c.d
    } : null)
  }))
  return {
    id, name, width, height, tileWidth, tileHeight, layers,
    collision: map.collision.map((_, i) => collision(i)),
    objects: map.objects.map(publicObject)
  }
}