import { mapDependencies, publicMap } from '../export/maps.js'
import { computeSlicePlan } from '../assets/slice.js'
import { inspectPngBytes } from '../assets/library.js'
import { sha256Hex } from '../core/hash.js'

const encoder = new TextEncoder()
const json = data => encoder.encode(JSON.stringify(data, null, 2) + '\n')
const segment = id => sha256Hex(encoder.encode(id)).slice(0, 24)

function properties(original, updates) {
  const values = new Map((original ?? []).map(p => [p.name, p]))
  for (const [name, value] of Object.entries(updates)) {
    if (value === undefined) values.delete(name)
    else values.set(name, { name, type: typeof value === 'boolean' ? 'bool' : 'string', value })
  }
  return [...values.values()]
}

function makeTileset(asset, bytes, files) {
  const original = asset.extensions?.tiled?.descriptor ?? {}
  if (!bytes) throw new Error('缺少图集原件 ' + asset.id)
  const config = asset.sliceConfig
  const frames = asset.frames ?? []
  const first = frames[0] ?? { x: 0, y: 0, w: asset.width, h: asset.height }
  const margin = config?.marginLeft ?? original.margin ?? first.x
  const spacing = config?.spacingX ?? original.spacing ?? 0
  const geometry = computeSlicePlan(asset.width, asset.height, {
    cellW: first.w, cellH: first.h, marginLeft: margin, marginRight: margin,
    marginTop: margin, marginBottom: margin, spacingX: spacing, spacingY: spacing
  })
  if (!geometry.ok || (frames.length && geometry.totalFrames !== frames.length)) {
    throw new Error('图集 ' + asset.id + ' 无法表达为规则网格')
  }
  const byPosition = new Map(geometry.frames.map(f => [f.x + ',' + f.y, f]))
  const localIds = new Map()
  const tiles = []
  const originalTiles = new Map((original.tiles ?? []).map(t => [t.id, t]))
  for (const frame of frames) {
    const rect = byPosition.get(frame.x + ',' + frame.y)
    if (!rect || rect.w !== frame.w || rect.h !== frame.h) throw new Error('帧 ' + frame.id + ' 不符合图集网格')
    byPosition.delete(frame.x + ',' + frame.y)
    localIds.set(frame.id, rect.index)
    const prior = originalTiles.get(rect.index) ?? {}
    const props = properties(prior.properties, { solid: frame.solid, 'packforge.frameId': frame.id })
    if (props.length || originalTiles.has(rect.index)) tiles.push({ ...prior, id: rect.index, properties: props })
  }
  const info = inspectPngBytes(bytes)
  if (!info.ok || info.sha256 !== asset.currentHash || info.width !== asset.width || info.height !== asset.height) {
    throw new Error('图集 ' + asset.id + ' 的 PNG 缺失、摘要或尺寸不符')
  }
  const base = segment(asset.id)
  const source = 'tilesets/' + base + '.tsj'
  const image = base + '.png'
  const descriptor = {
    ...original, type: 'tileset', version: '1.10', name: asset.name, image,
    properties: properties(original.properties, { 'packforge.assetId': asset.id }),
    imagewidth: asset.width, imageheight: asset.height, margin, spacing,
    tilewidth: first.w, tileheight: first.h, tilecount: geometry.totalFrames,
    columns: geometry.cols, tiles: tiles.sort((a, b) => a.id - b.id)
  }
  delete descriptor.firstgid
  files.set('tilesets/' + image, bytes)
  files.set(source, json(descriptor))
  return { source, localIds, count: geometry.totalFrames }
}

function tiledObject(obj, map, id) {
  const original = obj.extensions?.tiled?.object ?? {}
  const x = obj.x * map.tileWidth + (obj.offsetX ?? 0)
  const y = obj.y * map.tileHeight + (obj.offsetY ?? 0)
  const width = obj.kind === 'hotspot' ? obj.width * map.tileWidth : original.width ?? 0
  const height = obj.kind === 'hotspot' ? obj.height * map.tileHeight : original.height ?? 0
  if (x + width > map.width * map.tileWidth || y + height > map.height * map.tileHeight) {
    throw new Error('对象 ' + obj.id + ' 超出地图边界')
  }
  const result = {
    ...original, id, x, y, width, height, name: obj.label ?? original.name ?? '',
    type: obj.kind === 'tiled' ? original.type ?? '' : obj.kind, visible: obj.visible !== false,
    properties: properties(original.properties, {
      'packforge.id': obj.id,
      'packforge.targetMapId': obj.targetMapId,
      'packforge.targetX': obj.targetX === undefined ? undefined : String(obj.targetX),
      'packforge.targetY': obj.targetY === undefined ? undefined : String(obj.targetY),
      'packforge.facing': obj.facing,
      'packforge.characterId': obj.characterId,
      'packforge.spriteAssetId': obj.spriteAssetId,
      'packforge.spriteFrameId': obj.spriteFrameId
    })
  }
  if (!width && !height) result.point = true
  else delete result.point
  return result
}

function makeLayers(map, sets) {
  const original = map.extensions?.tiled?.layers ?? []
  const previous = new Map(original.map(l => [l.id, l]))
  let nextLayerId = Math.max(0, ...previous.keys()) + 1
  const assigned = new Set()
  const layers = map.layers.map(layer => {
    const prior = previous.get(layer.extensions?.tiled?.layerId) ?? {}
    if (prior.id && assigned.has(prior.id)) throw new Error('图层来源 ID 重复 ' + prior.id)
    assigned.add(prior.id)
    const data = layer.cells.map(cell => {
      if (!cell) return 0
      const set = sets.get(cell.assetId)
      const local = set?.localIds.get(cell.frameId)
      if (local === undefined) throw new Error('找不到瓦片帧 ' + cell.frameId)
      const flags = (cell.h ? 0x80000000 : 0) | (cell.v ? 0x40000000 : 0) | (cell.d ? 0x20000000 : 0)
      return ((set.firstgid + local) | flags) >>> 0
    })
    return {
      ...prior, id: prior.id ?? nextLayerId++, type: 'tilelayer', name: layer.name,
      x: 0, y: 0, width: map.width, height: map.height, visible: layer.visible,
      opacity: 1, locked: layer.locked, data,
      properties: properties(prior.properties, { occludes: Boolean(layer.occludes) })
    }
  })
  const groups = original.filter(l => l.type === 'objectgroup').map(l => ({ ...l, objects: [] }))
  const groupsById = new Map(groups.map(l => [l.id, l]))
  let nextObjectId = Math.max(0, ...map.objects.map(o => o.extensions?.tiled?.object?.id ?? 0)) + 1
  const assignedObjects = new Set()
  for (const obj of map.objects) {
    const prior = obj.extensions?.tiled
    if (!groups.length) groups.push({ id: nextLayerId++, type: 'objectgroup', name: 'Objects', visible: true, opacity: 1, x: 0, y: 0, objects: [] })
    const group = groupsById.get(prior?.layerId) ?? groups[0]
    const id = prior?.object?.id ?? nextObjectId++
    if (assignedObjects.has(id)) throw new Error('对象来源 ID 重复 ' + id)
    assignedObjects.add(id)
    group.objects.push(tiledObject(obj, map, id))
  }
  for (const group of groups) {
    const at = original.findIndex(l => l.id === group.id)
    if (at < 0) layers.push(group)
    else layers.splice(at, 0, group)
  }
  return { layers, nextLayerId, nextObjectId }
}

export function buildTiledPlan(doc, mapId, bytesByAsset) {
  const { maps, assetIds } = mapDependencies(doc, [mapId])
  const filesMap = new Map()
  const assets = new Map(doc.assets.map(asset => [asset.id, asset]))
  const definitions = new Map()
  for (const id of assetIds) {
    definitions.set(id, makeTileset(assets.get(id), bytesByAsset.get(id), filesMap))
  }
  for (const map of maps) {
    const tiled = map.extensions?.tiled
    const declared = new Map((tiled?.tilesets ?? []).map(s => [s.assetId, s.firstgid]))
    const needed = new Set()
    for (const layer of map.layers) for (const cell of layer.cells) if (cell) needed.add(cell.assetId)
    for (const obj of map.objects) if (obj.spriteAssetId) needed.add(obj.spriteAssetId)
    const order = [...needed].sort((a, b) => (declared.get(a) ?? Infinity) - (declared.get(b) ?? Infinity) ||
      (a < b ? -1 : a > b ? 1 : 0))
    let nextGid = 1
    const sets = new Map()
    for (const id of order) {
      const set = definitions.get(id)
      const firstgid = Math.max(nextGid, declared.get(id) ?? 1)
      nextGid = firstgid + set.count
      if (nextGid > 0x10000000) throw new Error('GID 超出 28 位范围')
      sets.set(id, { ...set, firstgid })
    }
    const original = tiled?.metadata ?? {}
    const output = {
      ...original, type: 'map', version: '1.10', name: map.name,
      orientation: 'orthogonal', renderorder: 'right-down', infinite: false,
      width: map.width, height: map.height, tilewidth: map.tileWidth, tileheight: map.tileHeight,
      tilesets: [...sets.values()].map(({ firstgid, source }) => ({ firstgid, source })),
      ...makeLayers(map, sets),
      properties: properties(original.properties, {
        'packforge.mapId': map.id,
        'packforge.collision': JSON.stringify(publicMap(doc, map).collision)
      })
    }
    filesMap.set('map_' + segment(map.id) + '.tmj', json(output))
  }
  return { filesMap, mapCount: maps.length, assetCount: assetIds.size }
}

export async function createTiledZip(plan, JSZipCtor) {
  const zip = new JSZipCtor()
  for (const name of [...plan.filesMap.keys()].sort()) zip.file(name, plan.filesMap.get(name))
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
}