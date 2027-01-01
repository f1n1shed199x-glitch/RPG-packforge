export function inside(map, x, y) {
  return Number.isInteger(x) && Number.isInteger(y) && x >= 0 && y >= 0 && x < map.width && y < map.height
}

// Visibility is an editing aid. Hiding a layer must not change walkability.
export function collisionResolver(doc, map) {
  const defaults = new Map(doc.assets.map(asset => [
    asset.id, new Map((asset.frames ?? []).map(frame => [frame.id, frame.solid]))
  ]))
  return index => {
    const override = map.collision[index]
    if (override === 0 || override === 1) return override
    for (let i = map.layers.length - 1; i >= 0; i--) {
      const cell = map.layers[i].cells[index]
      if (!cell) continue
      const solid = defaults.get(cell.assetId)?.get(cell.frameId)
      if (typeof solid === 'boolean') return Number(solid)
    }
    return 0
  }
}

export function reachableCells(map, collision, origins) {
  const seen = new Uint8Array(map.width * map.height)
  const queue = []
  function visit(index) {
    if (seen[index] || collision(index)) return
    seen[index] = 1
    queue.push(index)
  }
  for (const { x, y } of origins) {
    if (inside(map, x, y)) visit(y * map.width + x)
  }
  for (let i = 0; i < queue.length; i++) {
    const index = queue[i]
    const x = index % map.width
    if (x > 0) visit(index - 1)
    if (x + 1 < map.width) visit(index + 1)
    if (index >= map.width) visit(index - map.width)
    if (index + map.width < seen.length) visit(index + map.width)
  }
  return seen
}