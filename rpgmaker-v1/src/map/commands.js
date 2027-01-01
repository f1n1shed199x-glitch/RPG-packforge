import { cellIndex } from './document.js'

export function cellsEqual(a, b) {
  if (a === b) return true
  if (!a || !b) return false
  return a.assetId === b.assetId && a.frameId === b.frameId &&
    Boolean(a.h) === Boolean(b.h) && Boolean(a.v) === Boolean(b.v) && Boolean(a.d) === Boolean(b.d)
}

export function tile(asset, frame) {
  return { assetId: asset.id, frameId: frame.id, h: false, v: false, d: false }
}

// A gesture owns one sparse patch per layer. Reads include earlier edits in this gesture.
export function createMapPatch(projectId, map) {
  const layers = new Map()
  function read(layer, index) {
    const change = layers.get(layer.id)?.get(index)
    return change ? change.after : layer.cells[index]
  }
  function write(layer, x, y, after) {
    if (layer.locked) throw new Error('图层已锁定')
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= map.width || y >= map.height) return
    const index = cellIndex(map.width, x, y)
    if (!layers.has(layer.id)) layers.set(layer.id, new Map())
    const patch = layers.get(layer.id)
    const before = layer.cells[index]
    if (cellsEqual(before, after)) patch.delete(index)
    else patch.set(index, { index, before, after })
  }
  function command() {
    return {
      projectId, mapId: map.id, width: map.width, height: map.height,
      layers: Array.from(layers, ([layerId, patch]) => ({ layerId, changes: [...patch.values()] }))
        .filter(layer => layer.changes.length)
    }
  }
  return { read, write, command, layers }
}

export function applyMapCommand(doc, projectId, command, reverse = false) {
  const map = doc.maps.find(m => m.id === command.mapId)
  if (command.projectId !== projectId || !map || map.width !== command.width || map.height !== command.height) {
    throw new Error('工程或地图已变化')
  }
  const patches = new Map(command.layers.map(p => [p.layerId, p.changes]))
  const assets = new Map(doc.assets.map(asset => [asset.id, new Set((asset.frames ?? []).map(f => f.id))]))
  const layers = map.layers.map(layer => {
    const changes = patches.get(layer.id)
    if (!changes) return layer
    patches.delete(layer.id)
    const cells = layer.cells.slice()
    for (const { index, before, after } of changes) {
      const value = reverse ? before : after
      if (!Number.isInteger(index) || index < 0 || index >= cells.length ||
          !cellsEqual(cells[index], reverse ? after : before)) throw new Error('地图内容已变化')
      if (value !== null && !assets.get(value.assetId)?.has(value.frameId)) throw new Error('瓦片引用已失效')
      cells[index] = value
    }
    return { ...layer, cells }
  })
  if (patches.size) throw new Error('图层已变化')
  return { ...doc, maps: doc.maps.map(m => m === map ? { ...map, layers } : m) }
}