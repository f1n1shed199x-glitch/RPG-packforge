import { BASELINE_FORMAT, validateDocument } from '../core/schema.js'
import { cellsEqual } from './commands.js'
import { doorError, sceneIssues } from './entities.js'

export function mapBaselines(doc, mapId) {
  const entries = doc.extensions?.baselines
  return Array.isArray(entries) ? entries.filter(b => b?.format === BASELINE_FORMAT && b.mapId === mapId) : []
}

export function dimensionsDiffer(a, b) {
  return ['width', 'height', 'tileWidth', 'tileHeight'].some(key => a[key] !== b[key])
}

function dependencies(map) {
  const ids = new Set()
  for (const layer of map.layers) {
    for (const cell of layer.cells) if (cell) ids.add(cell.assetId)
  }
  for (const obj of map.objects) if (obj.spriteAssetId) ids.add(obj.spriteAssetId)
  return ids
}

export function createBaseline(doc, mapId, { projectId, version, editSeq, name }) {
  const map = doc.maps.find(m => m.id === mapId)
  if (!map || !projectId || !Number.isInteger(version) || version < 1) throw new Error('缺少工程、地图或版本')
  const entries = doc.extensions?.baselines ?? []
  if (!Array.isArray(entries)) throw new Error('基准列表格式无效')
  const ids = dependencies(map)
  const assets = doc.assets.filter(a => ids.has(a.id))
  if (assets.length !== ids.size) throw new Error('地图引用的素材缺失')
  const baseline = structuredClone({
    format: BASELINE_FORMAT, id: crypto.randomUUID(), name: name.trim() || map.name,
    projectId, version, editSeq, mapId, map, assets
  })
  return { ...doc, extensions: { ...doc.extensions, baselines: [...entries, baseline] } }
}

function fingerprint(asset) {
  return JSON.stringify([asset.sourceHash, asset.currentHash, asset.width, asset.height, asset.frames])
}

function restoreAssets(doc, baseline, map) {
  const assets = [...doc.assets]
  const original = new Map(baseline.assets.map(a => [a.id, a]))
  const remap = new Map()
  const restored = []
  const hashes = new Set()
  for (const id of dependencies(map)) {
    const saved = original.get(id)
    if (!saved) throw new Error('基准缺少素材 ' + id)
    hashes.add(saved.sourceHash)
    hashes.add(saved.currentHash)
    const current = assets.find(a => a.id === id)
    if (current && fingerprint(current) === fingerprint(saved)) continue
    // A revised atlas may still be used by other maps. Restore a separate copy in that case.
    const newId = current ? 'base_' + baseline.id + '_' + baseline.assets.indexOf(saved) : id
    const copy = assets.find(a => a.id === newId)
    if (copy && fingerprint(copy) !== fingerprint(saved)) throw new Error('基准素材 ID 冲突')
    if (!copy) {
      assets.push({ ...structuredClone(saved), id: newId })
      restored.push(saved.name)
    }
    if (newId !== id) remap.set(id, newId)
  }
  if (remap.size) {
    for (const layer of map.layers) {
      for (const cell of layer.cells) if (cell && remap.has(cell.assetId)) cell.assetId = remap.get(cell.assetId)
    }
    for (const obj of map.objects) if (remap.has(obj.spriteAssetId)) obj.spriteAssetId = remap.get(obj.spriteAssetId)
  }
  return { assets, restored, hashes }
}

function countDifferences(before, after, equal) {
  const width = Math.max(before.width, after.width)
  const height = Math.max(before.height, after.height)
  let count = 0
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const a = x < before.width && y < before.height ? before.cells[y * before.width + x] : undefined
      const b = x < after.width && y < after.height ? after.cells[y * after.width + x] : undefined
      if (a !== b && (a === undefined || b === undefined || !equal(a, b))) count++
    }
  }
  return count
}

function diff(current, next) {
  const layers = new Map(current.layers.map(l => [l.id, l]))
  const layerChanges = []
  for (const layer of next.layers) {
    const old = layers.get(layer.id)
    const count = old
      ? countDifferences({ ...current, cells: old.cells }, { ...next, cells: layer.cells }, cellsEqual)
      : layer.cells.length
    if (count || !old || layer.name !== old.name || layer.locked !== old.locked ||
        layer.visible !== old.visible || layer.occludes !== old.occludes) {
      layerChanges.push({ id: layer.id, name: layer.name, count, action: old ? '修改' : '新增' })
    }
    layers.delete(layer.id)
  }
  for (const layer of layers.values()) {
    layerChanges.push({ id: layer.id, name: layer.name, count: layer.cells.length, action: '移除' })
  }
  const objects = new Map(current.objects.map(o => [o.id, o]))
  const objectChanges = []
  for (const obj of next.objects) {
    const old = objects.get(obj.id)
    if (!old || JSON.stringify(old) !== JSON.stringify(obj)) {
      objectChanges.push({ id: obj.id, action: old ? '修改' : '新增' })
    }
    objects.delete(obj.id)
  }
  for (const id of objects.keys()) objectChanges.push({ id, action: '移除' })
  const collision = countDifferences({ ...current, cells: current.collision }, { ...next, cells: next.collision }, Object.is)
  const oldIds = dependencies(current), nextIds = dependencies(next)
  return {
    layerChanges, objectChanges, collision,
    changedCells: layerChanges.reduce((sum, l) => sum + l.count, 0),
    added: [...nextIds].filter(id => !oldIds.has(id)),
    removed: [...oldIds].filter(id => !nextIds.has(id))
  }
}

export function previewBaseline(doc, mapId, baselineId, layerId = null) {
  const current = doc.maps.find(m => m.id === mapId)
  const baseline = mapBaselines(doc, mapId).find(b => b.id === baselineId)
  if (!current || !baseline || baseline.map?.id !== mapId) throw new Error('地图 ID 不匹配或基准不存在')
  const saved = baseline.map
  if (!Array.isArray(baseline.assets) || !Array.isArray(saved.layers) || !Array.isArray(saved.objects)) {
    throw new Error('基准格式无效')
  }
  const resized = dimensionsDiffer(saved, current)
  if (layerId !== null && resized) throw new Error('尺寸不同，只能明确选择整图恢复')
  const selected = structuredClone(layerId === null ? saved : saved.layers.find(l => l.id === layerId))
  if (!selected) throw new Error('基准中没有该图层')
  const destination = current.layers.find(l => l.id === layerId)
  if (layerId !== null && (!destination || destination.locked)) throw new Error('目标图层不存在或已锁定')
  const scope = layerId === null ? selected : { layers: [selected], objects: [] }
  const { assets, restored, hashes } = restoreAssets(doc, baseline, scope)
  const next = layerId === null ? selected : {
    ...current, layers: current.layers.map(l => l === destination ? selected : l)
  }
  const result = { ...doc, assets, maps: doc.maps.map(m => m === current ? next : m) }
  const incoming = []
  for (const map of doc.maps) {
    if (map === current) continue
    for (const obj of map.objects) {
      if (obj.kind !== 'door' || obj.targetMapId !== mapId) continue
      const error = doorError(result, obj)
      if (error) throw new Error('入站门 ' + map.name + ' / ' + obj.id + ' 落点越界或被阻挡')
      incoming.push(map.name + ' / ' + obj.id)
    }
  }
  const checked = validateDocument(result)
  if (!checked.ok) throw new Error('恢复后引用或结构无效 · ' + checked.issues[0].path)
  const issues = sceneIssues(result).filter(i => i.mapId === mapId)
  const error = issues.find(i => i.level === 'error')
  if (error) throw new Error(error.objectId + ' · ' + error.message)
  return {
    result, resized, incoming, restored, hashes, warnings: issues, ...diff(current, next),
    changed: JSON.stringify(current) !== JSON.stringify(next) || Boolean(restored.length)
  }
}