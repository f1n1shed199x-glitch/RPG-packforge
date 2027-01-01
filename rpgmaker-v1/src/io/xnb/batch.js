import { preparePngAssetImport } from '../../assets/library.js'
import { applySlicePlanToDoc, computeSlicePlan } from '../../assets/slice.js'
import { MAX_PROJECT_JSON_BYTES, validateDocument } from '../../core/schema.js'
import { sha256Hex, decodeBase64ToBytes, encodeBase64 } from '../../core/hash.js'
import { tile } from '../../map/commands.js'
import { resolveSheets, savedDrafts } from './resolve.js'

function sheetFrames(doc, asset, sheet) {
  const plan = computeSlicePlan(asset.width, asset.height, {
    cellW: sheet.tileWidth, cellH: sheet.tileHeight,
    marginLeft: sheet.marginWidth, marginRight: sheet.marginWidth,
    marginTop: sheet.marginHeight, marginBottom: sheet.marginHeight,
    spacingX: sheet.spacingWidth, spacingY: sheet.spacingHeight
  })
  if (!plan.ok) throw new Error(sheet.imageSource + ' · 图集尺寸不匹配 · ' + plan.reason)
  if (plan.hasRemainder || plan.cols !== sheet.sheetWidth || plan.rows !== sheet.sheetHeight) {
    throw new Error(sheet.imageSource + ' · 图集尺寸不匹配，要求 ' + sheet.sheetWidth + '×' + sheet.sheetHeight + ' 格')
  }
  if (asset.frames?.length) {
    const frames = new Map(asset.frames.map(f => [f.x + ',' + f.y, f]))
    return plan.frames.map(p => {
      const frame = frames.get(p.x + ',' + p.y)
      if (!frame || frame.w !== p.w || frame.h !== p.h) throw new Error(sheet.imageSource + ' · 现有切片不匹配')
      return frame
    })
  }
  const sliced = applySlicePlanToDoc({ format: doc.format, assets: [asset], maps: [] }, asset.id, plan)
  if (!sliced.ok) throw new Error(sliced.reason)
  Object.assign(asset, sliced.asset, { kind: 'tileset' })
  return asset.frames
}

function materialize(doc, draft) {
  const { source, map } = draft
  const info = map.extensions.tbin
  const previous = savedDrafts(doc).find(d => d.map.id === map.id)
  const rows = resolveSheets(map, doc.assets, previous?.bindings)
  const frames = new Map()
  for (const { sheet, locations, asset } of rows) {
    if (!asset || sheet.missing) {
      const p = locations[0]
      const at = p ? p.layer + ' (' + p.x + ',' + p.y + ') · ' : ''
      throw new Error(at + '图集未绑定 · ' + sheet.imageSource)
    }
    frames.set(sheet.id, { asset, frames: sheetFrames(doc, asset, sheet) })
  }
  if (info.warps.length || info.actionSpots.length) throw new Error('传送或交互对象需要先处理')
  if (info.trailingBytes) throw new Error('含未知尾部数据，请保留草稿')
  for (const layer of map.layers) {
    for (const ref of layer.extensions.tbin.tiles) {
      const at = layer.name + ' (' + ref.x + ',' + ref.y + ') · '
      if (ref.kind !== 'static') throw new Error(at + '动画格暂不支持')
      const binding = frames.get(ref.sheetId)
      const frame = binding.frames[ref.tileIndex]
      if (!frame) throw new Error(at + '图块索引越界 · ' + ref.tileIndex)
      layer.cells[ref.y * map.width + ref.x] = tile(binding.asset, frame)
    }
  }
  info.source = source
  info.bindings = rows.map(row => ({ sheetId: row.sheet.id, assetId: row.asset.id, mode: row.mode }))
  doc.extensions.xnbDrafts = savedDrafts(doc).filter(d => d.map.id !== map.id)
  return map
}

function addMap(doc, item, replaceMaps) {
  const draft = item.saved ? structuredClone(item.saved) : JSON.parse(new TextDecoder().decode(item.result.draft))
  if (draft.source.sha256 !== item.result.originalHash ||
      sha256Hex(decodeBase64ToBytes(draft.source.base64)) !== item.result.originalHash) {
    throw new Error('地图原件摘要不符')
  }
  const matches = doc.maps.filter(m => m.id === draft.map.id || m.extensions?.tbin?.source?.path === item.path)
  if (matches.length > 1 || (matches.length && !matches[0].extensions?.tbin?.source)) {
    throw new Error('地图标识或来源冲突，请先处理重名项')
  }
  const old = matches[0]
  if (old && !replaceMaps) return { action: '跳过', reason: '已有地图 ' + old.name, mapId: old.id }
  const map = materialize(doc, draft)
  if (old) {
    map.id = old.id
    doc.maps[doc.maps.indexOf(old)] = map
  } else doc.maps.push(map)
  return { action: old ? '替换' : '新建', mapId: map.id, reason: map.name }
}

export async function prepareBatch(doc, items, projectId, { replaceMaps = false } = {}) {
  const next = structuredClone(doc)
  const objects = new Map()
  const entries = []
  const images = items.filter(item => item.result?.png)
  const prepared = await preparePngAssetImport(images.map(item => ({
    name: item.file.name, relativePath: item.path, bytes: item.result.png
  })), { kind: 'tile' })
  if (prepared.failed.length) throw new Error(prepared.failed[0].reason)
  for (const [index, item] of images.entries()) {
    const asset = prepared.assets[index]
    const inputHash = item.result.originalHash
    const existing = next.assets.find(a => a.source === item.path && a.sourceHash === asset.sourceHash &&
      (a.extensions?.conversion?.inputHash ?? a.sourceHash) === inputHash)
    const entry = { path: item.path, inputHash, assetId: existing?.id ?? asset.id, action: existing ? '复用' : '新建' }
    let originalBase64
    if (item.type === 'XNB 纹理' && !existing?.extensions?.conversion?.originalBase64) {
      const bytes = new Uint8Array(await item.file.arrayBuffer())
      if (sha256Hex(bytes) !== inputHash) throw new Error(item.path + ' · 原件已变化')
      originalBase64 = encodeBase64(bytes)
      if (existing) {
        existing.extensions = { ...existing.extensions, conversion: {
          ...existing.extensions?.conversion, inputHash, inputSize: item.size, type: item.type, originalBase64
        } }
      }
    }
    if (!existing) {
      const conversion = { inputHash, inputSize: item.size, type: item.type, compression: item.result.compression ?? null }
      if (originalBase64) conversion.originalBase64 = originalBase64
      asset.source = item.path
      asset.extensions = { conversion }
      next.assets.push(asset)
      objects.set(asset.sourceHash, item.result.png)
    }
    entries.push(entry)
  }
  const targets = new Set()
  for (const item of items) {
    if (item.result?.png) continue
    if (!item.result?.draft && !item.saved) {
      entries.push({ action: '跳过', path: item.path, reason: item.error || '已取消' })
      continue
    }
    const entry = { path: item.path, inputHash: item.result.originalHash }
    try {
      Object.assign(entry, addMap(next, item, replaceMaps))
      if (targets.has(entry.mapId)) throw new Error('同一批次包含重复地图')
      targets.add(entry.mapId)
    } catch (error) {
      Object.assign(entry, { action: '未解析', reason: error.message })
    }
    entries.push(entry)
  }
  const report = { entries, createdAt: new Date().toISOString() }
  next.extensions.xnbReports = [...(next.extensions.xnbReports ?? []), report]
  const unresolved = entries.some(e => e.action === '未解析')
  if (unresolved) return { report, ready: false }
  const issues = validateDocument(next).issues
  if (issues.length) throw new Error('工程校验失败 · ' + issues[0].path)
  const payload = { id: projectId, rev: Number.MAX_SAFE_INTEGER, data: next }
  if (new TextEncoder().encode(JSON.stringify(payload)).length > MAX_PROJECT_JSON_BYTES) {
    throw new Error('整批结果超过工程保存上限，请分批处理')
  }
  return { next, report, objects, ready: entries.some(e => ['新建', '替换'].includes(e.action)) }
}