import { bounds } from './brush.js'
import { createMapPatch, tile } from './commands.js'

export function atlasGrid(asset) {
  const xs = [...new Set(asset.frames.map(f => f.x))].sort((a, b) => a - b)
  const ys = [...new Set(asset.frames.map(f => f.y))].sort((a, b) => a - b)
  const cols = new Map(xs.map((x, i) => [x, i]))
  const rows = new Map(ys.map((y, i) => [y, i]))
  return asset.frames.map(frame => ({ frame, x: cols.get(frame.x), y: rows.get(frame.y) }))
}

export function atlasStamp(asset, start, end) {
  const rect = bounds(start, end)
  if (rect.width * rect.height > 1_000_000) throw new Error('图章过大')
  const cells = Array(rect.width * rect.height).fill(null)
  for (const { frame, x, y } of atlasGrid(asset)) {
    const col = x - rect.x, row = y - rect.y
    if (col >= 0 && row >= 0 && col < rect.width && row < rect.height && !frame.transparent) {
      cells[row * rect.width + col] = tile(asset, frame)
    }
  }
  return { width: rect.width, height: rect.height, layers: [{ cells }] }
}

export function mapStamp(map, active, start, end, all, assets) {
  const { x, y, width, height } = bounds(start, end)
  const transparent = new Map(assets.map(a => [a.id, new Set(a.frames?.filter(f => f.transparent).map(f => f.id))]))
  const layers = (all ? map.layers : [active]).map(layer => {
    const cells = []
    for (let row = y; row < y + height; row++) {
      const first = row * map.width + x
      for (const cell of layer.cells.slice(first, first + width)) {
        cells.push(cell && !transparent.get(cell.assetId)?.has(cell.frameId) ? { ...cell } : null)
      }
    }
    return { id: layer.id, cells }
  })
  return { width, height, layers }
}

export function flipStamp(stamp, axis) {
  const { width, height } = stamp
  const layers = stamp.layers.map(layer => {
    const cells = layer.cells.map((_, index) => {
      const x = index % width, y = Math.floor(index / width)
      const from = axis === 'h' ? y * width + width - 1 - x : (height - 1 - y) * width + x
      const cell = layer.cells[from]
      return cell && { ...cell, [axis]: !cell[axis] }
    })
    return { ...layer, cells }
  })
  return { ...stamp, layers }
}

export function pasteStamp({ map, layer, projectId }, stamp, point, overwrite) {
  const patch = createMapPatch(projectId, map)
  const targets = stamp.layers.length === 1 ? [layer] : map.layers
  if (targets.length !== stamp.layers.length) throw new Error('图层数量不同，请重新框选')
  if (targets.some(l => l.locked)) throw new Error('目标图层已锁定')
  let clipped = 0
  for (let i = 0; i < stamp.width * stamp.height; i++) {
    const x = point.x + i % stamp.width, y = point.y + Math.floor(i / stamp.width)
    if (x < 0 || y < 0 || x >= map.width || y >= map.height) {
      clipped++
      continue
    }
    stamp.layers.forEach(({ cells }, n) => {
      if (cells[i] || overwrite) patch.write(targets[n], x, y, cells[i])
    })
  }
  return { patch, clipped, targets }
}

export const directions = [[0, -1], [1, 0], [0, 1], [-1, 0]]

// Only explicitly assigned frames belong to this network. Masks use N/E/S/W = 1/2/4/8.
export function connect(map, layer, points, rules, erase, patch) {
  const members = new Set(rules.filter(Boolean).map(cell => cell.frameId))
  const assetId = rules.find(Boolean)?.assetId
  const affected = new Set()
  const belongs = cell => cell && cell.assetId === assetId && members.has(cell.frameId)
  function neighbors(index, visit) {
    const x = index % map.width, y = Math.floor(index / map.width)
    directions.forEach(([dx, dy], bit) => {
      const tx = x + dx, ty = y + dy
      if (tx >= 0 && ty >= 0 && tx < map.width && ty < map.height) visit(ty * map.width + tx, 1 << bit)
    })
  }
  for (const index of points) {
    affected.add(index)
    neighbors(index, neighbor => affected.add(neighbor))
  }
  const present = index => points.has(index) ? !erase : belongs(layer.cells[index])
  const missing = new Set()
  for (const index of affected) {
    const x = index % map.width, y = Math.floor(index / map.width)
    if (!present(index)) {
      if (points.has(index)) patch.write(layer, x, y, null)
      continue
    }
    let mask = 0
    neighbors(index, (neighbor, bit) => {
      if (present(neighbor)) mask |= bit
    })
    if (rules[mask]) patch.write(layer, x, y, rules[mask])
    else missing.add(mask)
  }
  return [...missing]
}