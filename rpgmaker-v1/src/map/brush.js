import { cellsEqual } from './commands.js'

export function line(from, to, visit) {
  let { x, y } = from
  const dx = Math.abs(to.x - x), dy = -Math.abs(to.y - y)
  const sx = Math.sign(to.x - x), sy = Math.sign(to.y - y)
  let error = dx + dy
  while (true) {
    visit(x, y)
    if (x === to.x && y === to.y) return
    const twice = 2 * error
    if (twice >= dy) { error += dy; x += sx }
    if (twice <= dx) { error += dx; y += sy }
  }
}

export function bounds(a, b) {
  return {
    x: Math.min(a.x, b.x), y: Math.min(a.y, b.y),
    width: Math.abs(a.x - b.x) + 1, height: Math.abs(a.y - b.y) + 1
  }
}

export function rectangle(a, b, visit) {
  const r = bounds(a, b)
  for (let y = r.y; y < r.y + r.height; y++) {
    for (let x = r.x; x < r.x + r.width; x++) visit(x, y)
  }
}

export function fill(map, layer, start, value, patch) {
  const original = layer.cells[start.index]
  if (cellsEqual(original, value)) return
  const queue = [start.index]
  const seen = new Uint8Array(layer.cells.length)
  function enqueue(index) {
    if (!seen[index] && cellsEqual(layer.cells[index], original)) {
      seen[index] = 1
      queue.push(index)
    }
  }
  seen[start.index] = 1
  for (let i = 0; i < queue.length; i++) {
    const index = queue[i]
    const x = index % map.width, y = Math.floor(index / map.width)
    patch.write(layer, x, y, value)
    if (x) enqueue(index - 1)
    if (x + 1 < map.width) enqueue(index + 1)
    if (y) enqueue(index - map.width)
    if (y + 1 < map.height) enqueue(index + map.width)
  }
}