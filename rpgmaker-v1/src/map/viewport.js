// Map Viewport & Coordinate Transforms (M02)
// Pure ESM compatible with both Node.js and native browser ES modules.
//
// Strictly separates four coordinate spaces without ever assuming fixed 640x448:
// 1. Screen / Client coordinates (clientX, clientY) & Canvas CSS rect (left, top, width, height)
// 2. Canvas CSS local coordinates (cssX, cssY) in [0, cssWidth) x [0, cssHeight)
// 3. Canvas backing-store device pixels (backingX, backingY) = (css * dpr)
// 4. World pixels (worldX, worldY) & Tile grid coordinates (tileX, tileY) in [0, map.width) x [0, map.height)

export const MIN_VIEWPORT_ZOOM = 0.25
export const MAX_VIEWPORT_ZOOM = 8
export const VIEWPORT_ZOOM_PRESETS = [0.5, 1, 2, 3, 4]

export function clampZoom(zoom) {
  const z = Number(zoom)
  if (!Number.isFinite(z) || z <= 0) return 1
  return Math.max(MIN_VIEWPORT_ZOOM, Math.min(MAX_VIEWPORT_ZOOM, z))
}

export function normalizeDpr(dpr) {
  const d = Number(dpr)
  if (!Number.isFinite(d) || d <= 0) return 1
  return Math.max(0.5, Math.min(8, d))
}

export function getMapWorldPixelSize(map) {
  if (!map || !Number.isInteger(map.width) || !Number.isInteger(map.height) || map.width < 1 || map.height < 1) {
    return { worldWidth: 0, worldHeight: 0, tileWidth: 16, tileHeight: 16 }
  }
  const tileWidth = Number.isInteger(map.tileWidth) && map.tileWidth > 0 ? map.tileWidth : 16
  const tileHeight = Number.isInteger(map.tileHeight) && map.tileHeight > 0 ? map.tileHeight : 16
  return {
    worldWidth: map.width * tileWidth,
    worldHeight: map.height * tileHeight,
    tileWidth,
    tileHeight
  }
}

export function createViewport(options = {}) {
  return {
    zoom: clampZoom(options.zoom ?? 1),
    panX: Number.isFinite(Number(options.panX)) ? Number(options.panX) : 0,
    panY: Number.isFinite(Number(options.panY)) ? Number(options.panY) : 0,
    showGrid: options.showGrid !== false
  }
}

/**
 * Computes canvas backing-store pixel dimensions from CSS size and devicePixelRatio.
 * Never mutates map logical dimensions.
 */
export function computeBackingSize(cssWidth, cssHeight, dpr = 1) {
  const safeDpr = normalizeDpr(dpr)
  const cw = Number.isFinite(Number(cssWidth)) && Number(cssWidth) > 0 ? Number(cssWidth) : 1
  const ch = Number.isFinite(Number(cssHeight)) && Number(cssHeight) > 0 ? Number(cssHeight) : 1
  return {
    cssWidth: cw,
    cssHeight: ch,
    dpr: safeDpr,
    backingWidth: Math.max(1, Math.round(cw * safeDpr)),
    backingHeight: Math.max(1, Math.round(ch * safeDpr))
  }
}

/**
 * Fits and centers a map cleanly inside the given CSS viewport dimensions.
 */
export function fitViewportToMap(map, cssWidth, cssHeight, options = {}) {
  const padding = Number.isFinite(Number(options.padding)) ? Math.max(0, Number(options.padding)) : 16
  const { worldWidth, worldHeight } = getMapWorldPixelSize(map)
  const cw = Number.isFinite(Number(cssWidth)) && Number(cssWidth) > 0 ? Number(cssWidth) : 1
  const ch = Number.isFinite(Number(cssHeight)) && Number(cssHeight) > 0 ? Number(cssHeight) : 1
  if (worldWidth <= 0 || worldHeight <= 0) {
    return createViewport({ zoom: 1, panX: 0, panY: 0, showGrid: options.showGrid })
  }
  const availW = Math.max(1, cw - padding * 2)
  const availH = Math.max(1, ch - padding * 2)
  const rawZoom = Math.min(availW / worldWidth, availH / worldHeight)
  const maxFitZoom = Number.isFinite(Number(options.maxFitZoom)) ? Number(options.maxFitZoom) : 4
  const zoom = clampZoom(Math.min(rawZoom, maxFitZoom))
  const panX = (cw - worldWidth * zoom) / 2
  const panY = (ch - worldHeight * zoom) / 2
  return createViewport({
    zoom,
    panX,
    panY,
    showGrid: options.showGrid
  })
}

/**
 * Zooms while keeping the world point beneath (focusCssX, focusCssY) fixed on screen.
 */
export function zoomViewportAt(vp, targetZoom, focusCssX, focusCssY) {
  const prevZoom = clampZoom(vp?.zoom ?? 1)
  const nextZoom = clampZoom(targetZoom)
  const fx = Number.isFinite(Number(focusCssX)) ? Number(focusCssX) : 0
  const fy = Number.isFinite(Number(focusCssY)) ? Number(focusCssY) : 0
  const worldX = (fx - (vp?.panX ?? 0)) / prevZoom
  const worldY = (fy - (vp?.panY ?? 0)) / prevZoom
  return {
    ...createViewport(vp),
    zoom: nextZoom,
    panX: fx - worldX * nextZoom,
    panY: fy - worldY * nextZoom
  }
}

/**
 * Pans viewport by CSS pixel deltas.
 */
export function panViewport(vp, deltaCssX, deltaCssY) {
  const dx = Number.isFinite(Number(deltaCssX)) ? Number(deltaCssX) : 0
  const dy = Number.isFinite(Number(deltaCssY)) ? Number(deltaCssY) : 0
  const base = createViewport(vp)
  return {
    ...base,
    panX: base.panX + dx,
    panY: base.panY + dy
  }
}

/**
 * Converts Canvas CSS local coordinates to World pixels.
 */
export function cssToWorld(vp, cssX, cssY) {
  const z = clampZoom(vp?.zoom ?? 1)
  return {
    worldX: (cssX - (vp?.panX ?? 0)) / z,
    worldY: (cssY - (vp?.panY ?? 0)) / z
  }
}

/**
 * Converts World pixels to Canvas CSS local coordinates.
 */
export function worldToCss(vp, worldX, worldY) {
  const z = clampZoom(vp?.zoom ?? 1)
  return {
    cssX: worldX * z + (vp?.panX ?? 0),
    cssY: worldY * z + (vp?.panY ?? 0)
  }
}

/**
 * Converts Canvas backing-store device pixels to Canvas CSS local coordinates.
 */
export function backingToCss(backingX, backingY, dpr = 1) {
  const safeDpr = normalizeDpr(dpr)
  return {
    cssX: backingX / safeDpr,
    cssY: backingY / safeDpr
  }
}

/**
 * Converts Canvas CSS local coordinates to Canvas backing-store device pixels.
 */
export function cssToBacking(cssX, cssY, dpr = 1) {
  const safeDpr = normalizeDpr(dpr)
  return {
    backingX: cssX * safeDpr,
    backingY: cssY * safeDpr
  }
}

/**
 * Returns the CSS rectangle occupied by tile (tileX, tileY).
 */
export function tileToCssRect(vp, map, tileX, tileY) {
  const { tileWidth, tileHeight } = getMapWorldPixelSize(map)
  const z = clampZoom(vp?.zoom ?? 1)
  const origin = worldToCss(vp, tileX * tileWidth, tileY * tileHeight)
  return {
    x: origin.cssX,
    y: origin.cssY,
    width: tileWidth * z,
    height: tileHeight * z
  }
}

/**
 * Returns the exact CSS center point of tile (tileX, tileY).
 */
export function tileCenterToCss(vp, map, tileX, tileY) {
  const rect = tileToCssRect(vp, map, tileX, tileY)
  return {
    cssX: rect.x + rect.width / 2,
    cssY: rect.y + rect.height / 2
  }
}

/**
 * Picks a tile coordinate from Canvas CSS local coordinates.
 * Returns null if the point is outside the canvas viewport rect OR outside the map grid.
 */
export function cssToTile(vp, map, cssX, cssY, viewportCssWidth, viewportCssHeight) {
  if (!map || !Number.isInteger(map.width) || !Number.isInteger(map.height)) return null
  if (!Number.isFinite(cssX) || !Number.isFinite(cssY)) return null
  if (!Number.isFinite(viewportCssWidth) || !Number.isFinite(viewportCssHeight)) return null
  if (viewportCssWidth <= 0 || viewportCssHeight <= 0) return null

  // Outside the canvas CSS box -> no target
  if (cssX < 0 || cssX >= viewportCssWidth || cssY < 0 || cssY >= viewportCssHeight) {
    return null
  }

  const { tileWidth, tileHeight } = getMapWorldPixelSize(map)
  const { worldX, worldY } = cssToWorld(vp, cssX, cssY)
  const x = Math.floor(worldX / tileWidth)
  const y = Math.floor(worldY / tileHeight)

  // Outside the map logical bounds -> no target
  if (x < 0 || x >= map.width || y < 0 || y >= map.height) {
    return null
  }

  return {
    x,
    y,
    index: y * map.width + x,
    worldX,
    worldY
  }
}

/**
 * Picks a tile coordinate from browser pointer clientX/clientY and canvas getBoundingClientRect().
 * Returns null when pointer is outside canvas or outside map bounds.
 */
export function clientToTile(vp, map, clientX, clientY, rect) {
  if (!rect || !Number.isFinite(rect.left) || !Number.isFinite(rect.top)) return null
  if (!Number.isFinite(rect.width) || !Number.isFinite(rect.height) || rect.width <= 0 || rect.height <= 0) {
    return null
  }
  const cssX = clientX - rect.left
  const cssY = clientY - rect.top
  return cssToTile(vp, map, cssX, cssY, rect.width, rect.height)
}

/**
 * Picks a tile coordinate from Canvas backing-store device pixels and devicePixelRatio.
 * Demonstrates exact invariance under DPR 1, 2, etc.
 */
export function backingPixelToTile(vp, map, backingX, backingY, cssWidth, cssHeight, dpr = 1) {
  const { cssX, cssY } = backingToCss(backingX, backingY, dpr)
  return cssToTile(vp, map, cssX, cssY, cssWidth, cssHeight)
}

/**
 * Computes the inclusive tile coordinate bounds visible inside [0, cssWidth) x [0, cssHeight).
 * Used to cull drawing strictly to the visible range.
 */
export function computeVisibleTileRange(vp, map, cssWidth, cssHeight) {
  if (!map || !Number.isInteger(map.width) || !Number.isInteger(map.height) || map.width < 1 || map.height < 1) {
    return { empty: true, minX: 0, maxX: -1, minY: 0, maxY: -1, count: 0 }
  }
  if (!Number.isFinite(cssWidth) || !Number.isFinite(cssHeight) || cssWidth <= 0 || cssHeight <= 0) {
    return { empty: true, minX: 0, maxX: -1, minY: 0, maxY: -1, count: 0 }
  }
  const { tileWidth, tileHeight } = getMapWorldPixelSize(map)
  const topLeft = cssToWorld(vp, 0, 0)
  const bottomRight = cssToWorld(vp, cssWidth, cssHeight)

  const rawMinX = Math.floor(topLeft.worldX / tileWidth)
  const rawMinY = Math.floor(topLeft.worldY / tileHeight)
  // Subtract tiny epsilon from right/bottom exclusive edge so an exact boundary doesn't pull an extra offscreen tile
  const eps = 1e-6
  const rawMaxX = Math.floor((bottomRight.worldX - eps) / tileWidth)
  const rawMaxY = Math.floor((bottomRight.worldY - eps) / tileHeight)

  const minX = Math.max(0, rawMinX)
  const minY = Math.max(0, rawMinY)
  const maxX = Math.min(map.width - 1, rawMaxX)
  const maxY = Math.min(map.height - 1, rawMaxY)

  if (minX > maxX || minY > maxY) {
    return { empty: true, minX: 0, maxX: -1, minY: 0, maxY: -1, count: 0 }
  }

  return {
    empty: false,
    minX,
    maxX,
    minY,
    maxY,
    count: (maxX - minX + 1) * (maxY - minY + 1)
  }
}

/**
 * Picks next zoom preset step (direction > 0 zooms in, direction < 0 zooms out).
 */
export function stepZoom(currentZoom, direction) {
  const z = clampZoom(currentZoom)
  if (direction > 0) {
    for (const p of VIEWPORT_ZOOM_PRESETS) {
      if (p > z + 0.01) return p
    }
    return clampZoom(z * 1.25)
  }
  for (let i = VIEWPORT_ZOOM_PRESETS.length - 1; i >= 0; i--) {
    if (VIEWPORT_ZOOM_PRESETS[i] < z - 0.01) return VIEWPORT_ZOOM_PRESETS[i]
  }
  return clampZoom(z / 1.25)
}
