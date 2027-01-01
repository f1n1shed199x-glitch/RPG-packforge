import { sample } from '../map-sample.js'

export function mapWorkload() {
  const data = sample()
  const size = 128, length = size * size
  data.doc.name = 'M09 · 30 张地图'
  data.doc.maps = Array.from({ length: 30 }, (_, m) => ({
    id: 'map_' + m, name: '地图 ' + m, width: size, height: size, tileWidth: 16, tileHeight: 16,
    layers: Array.from({ length: 3 }, (_, l) => ({
      id: 'layer_' + l, name: '层 ' + l, visible: true, locked: false,
      cells: Array.from({ length }, (_, i) => {
        if (m && (i + l + m) % 32) return null
        return { assetId: 'atlas', frameId: 'frame_' + [0, 2, 3, 4, 5][(i + l + m) % 5], h: false, v: false, d: false }
      })
    })),
    collision: Array(length).fill(null), objects: []
  }))
  return data
}