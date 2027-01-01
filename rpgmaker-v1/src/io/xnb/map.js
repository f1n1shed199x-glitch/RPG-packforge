import { sha256Hex, encodeBase64 } from '../../core/hash.js'
import { MAX_NAME_LEN } from '../../core/schema.js'
import { validateMapDimensions } from '../../map/document.js'

// Keep unresolved references outside the editable cells until the sheets and targets are bound.
export function mapDraft({ map: parsed, rawTbinBytes }, bytes, path, header, sha256) {
  const { width, height, tileWidth, tileHeight, sourceId, layers, tileSheets, warps, actionSpots } = parsed
  const dimensions = validateMapDimensions(width, height, tileWidth, tileHeight)
  if (!dimensions.ok) throw new Error(dimensions.reason)
  const count = width * height
  if (!layers.length || layers.length * count > 4_000_000) throw new Error('地图补齐后的图层总格数超限')
  const name = sourceId.trim().slice(0, MAX_NAME_LEN) || '未命名地图'
  const idHash = sha256Hex(rawTbinBytes)
  const map = {
    id: 'map_' + idHash.slice(0, 32), name, width, height, tileWidth, tileHeight,
    layers: [], collision: Array.from(parsed.solidGrid), objects: [],
    extensions: { tbin: {
      id: sourceId, description: parsed.description, properties: parsed.properties,
      trailingBytes: parsed.trailingBytes,
      isIndoor: parsed.isIndoor, tileSheets, warps, actionSpots
    } }
  }
  let staticCount = 0, animatedCount = 0
  for (const layer of layers) {
    const { tiles, ...metadata } = layer
    const refs = []
    tiles.forEach((tile, index) => {
      if (!tile) return
      const x = index % layer.width
      const y = Math.floor(index / layer.width)
      refs.push({ x, y, ...tile })
      if (tile.kind === 'static') staticCount++
      else animatedCount++
    })
    map.layers.push({
      id: 'layer_' + (map.layers.length + 1),
      name: layer.id.trim().slice(0, MAX_NAME_LEN) || '图层 ' + (map.layers.length + 1),
      visible: layer.visible, locked: false, cells: new Array(count).fill(null),
      extensions: { tbin: { ...metadata, tiles: refs } }
    })
  }
  const source = { path, sha256, container: header.extension, compression: header.compression ?? null }
  // Keep the original container intact, including unknown trailing fields and compression.
  source.base64 = encodeBase64(bytes)
  const draft = new TextEncoder().encode(JSON.stringify({ format: 'tbin-map-draft/1', source, map }))
  return {
    type: header.extension === 'tbin' ? 'tBIN 地图' : 'XNB 地图',
    width, height, id: name, layerCount: layers.length, sheets: tileSheets.map(s => s.imageSource),
    trailingBytes: parsed.trailingBytes,
    staticCount, animatedCount, warpCount: warps.length, draft
  }
}