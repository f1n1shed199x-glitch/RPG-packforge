// Map Visible-Range Renderer & Project/Map/Layer/Version Keyed Cache (M02)
// Pure ESM compatible with both Node.js and native browser ES modules.
//
// Core invariants (M02):
// 1. Draws strictly within the visible tile range computed by viewport.js.
// 2. Layer chunk cache is keyed by (projectId, mapId, layerId, contentVersion, chunkX, chunkY)
//    so switching projects with identically named/ID'd maps NEVER bleeds cached pixels.
// 3. Nearest-neighbor rendering (imageSmoothingEnabled = false) with DPR-aware backing store.
// 4. Hiding an upper layer immediately exposes lower layers without modifying map data.
// 5. Orthogonal Tiled flip/transpose transforms (d, h, v) applied in canonical order.

import {
  clampZoom,
  computeBackingSize,
  computeVisibleTileRange,
  getMapWorldPixelSize
} from './viewport.js'

export const DEFAULT_CHUNK_TILES = 32
export const DEFAULT_MAX_CACHE_ENTRIES = 64

function fnv1aUpdate(hash, str) {
  let h = hash >>> 0
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h
}

function deterministicFrameColor(frameId) {
  const paletteColors = ['#548c7a', '#6d82b0', '#b8834b', '#8d6aa6', '#4a98a8', '#b05d68']
  const str = String(frameId || '')
  let hash = 0
  for (let i = 0; i < str.length; i++) hash = (hash * 31 + str.charCodeAt(i)) | 0
  return paletteColors[Math.abs(hash) % paletteColors.length]
}

/**
 * Computes a deterministic content version string for a single layer based on
 * map dimensions, cell contents, and the current hashes / frame rects of referenced assets.
 */
export function computeLayerContentVersion(doc, map, layer, assetsReadyToken = '') {
  let h = 0x811c9dc5
  h = fnv1aUpdate(h, `${map.width}x${map.height}@${map.tileWidth}x${map.tileHeight}|${assetsReadyToken}|`)

  const assetById = new Map()
  for (const a of doc?.assets || []) {
    if (a && a.id) assetById.set(a.id, a)
  }

  const seenAssets = new Set()
  const cells = Array.isArray(layer?.cells) ? layer.cells : []
  h = fnv1aUpdate(h, `len:${cells.length}|`)
  for (let i = 0; i < cells.length; i++) {
    const c = cells[i]
    if (!c) continue
    h = fnv1aUpdate(h, `${i}:${c.assetId}/${c.frameId}/${c.h ? 1 : 0}${c.v ? 1 : 0}${c.d ? 1 : 0};`)
    if (!seenAssets.has(c.assetId)) {
      seenAssets.add(c.assetId)
      const asset = assetById.get(c.assetId)
      if (asset) {
        h = fnv1aUpdate(h, `A:${asset.id}:${asset.currentHash}:${asset.width}x${asset.height};`)
        for (const fr of asset.frames || []) {
          h = fnv1aUpdate(h, `F:${fr.id}:${fr.x},${fr.y},${fr.w},${fr.h};`)
        }
      }
    }
  }
  return `v_${(h >>> 0).toString(16).padStart(8, '0')}`
}

/**
 * Builds the canonical layer chunk cache key including project, map, layer, and content version.
 */
export function buildLayerCacheKey({ projectId, mapId, layerId, contentVersion, chunkX = 0, chunkY = 0 }) {
  const pid = String(projectId || 'anon')
  const mid = String(mapId || '')
  const lid = String(layerId || '')
  const ver = String(contentVersion || 'v0')
  return `${pid}::${mid}::${lid}::${ver}::${chunkX},${chunkY}`
}

/**
 * Builds the canonical project-scoped asset image cache key.
 */
export function buildAssetImageKey(projectId, sha256) {
  return `${String(projectId || 'anon')}::${String(sha256 || '')}`
}

/**
 * Creates an LRU offscreen chunk cache keyed strictly by (projectId, mapId, layerId, contentVersion, chunk).
 */
export function createMapRenderCache(options = {}) {
  const maxEntries = Number.isInteger(options.maxEntries) && options.maxEntries > 0
    ? options.maxEntries
    : DEFAULT_MAX_CACHE_ENTRIES
  const entries = new Map()
  // The editor replaces layer cell arrays and asset lists on every committed edit.
  // Reuse scans only while those immutable references and map dimensions are unchanged.
  const layerVersions = new WeakMap()
  function layerVersion(doc, map, layer, token) {
    const prior = layerVersions.get(layer.cells)
    if (prior && prior.assets === doc.assets && prior.map === map && prior.token === token) return prior.version
    const version = computeLayerContentVersion(doc, map, layer, token)
    layerVersions.set(layer.cells, { assets: doc.assets, map, token, version })
    return version
  }


  function get(key) {
    if (!entries.has(key)) return null
    const val = entries.get(key)
    // Touch LRU
    entries.delete(key)
    entries.set(key, val)
    return val
  }

  function set(key, value) {
    if (entries.has(key)) entries.delete(key)
    entries.set(key, value)
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next().value
      entries.delete(oldest)
    }
  }

  function clearProject(projectId) {
    const prefix = `${String(projectId || 'anon')}::`
    for (const k of Array.from(entries.keys())) {
      if (k.startsWith(prefix)) entries.delete(k)
    }
  }

  function clearAll() {
    entries.clear()
  }

  function keys() {
    return Array.from(entries.keys())
  }

  return {
    get,
    set,
    clearProject,
    clearAll,
    ...(options.immutableLayers ? { layerVersion } : {}),
    keys,
    get size() { return entries.size }
  }
}

/**
 * Draws a single tile cell into a 2D context at destination rectangle (dx, dy, dw, dh).
 * Supports orthogonal Tiled flags (d = anti-diagonal transpose, h = flipX, v = flipY).
 */
export function drawMapTileCell(ctx, cell, cellIndexVal, dx, dy, dw, dh, options = {}) {
  const assetById = options.assetById
  const resolveAssetImage = options.resolveAssetImage
  const drawFallbackTile = options.drawFallbackTile

  const asset = assetById?.get(cell.assetId) || null
  const frame = asset?.frames?.find(f => f && f.id === cell.frameId) || null
  const img = asset && typeof resolveAssetImage === 'function' ? resolveAssetImage(asset) : null

  ctx.save()
  ctx.imageSmoothingEnabled = false
  ctx.translate(dx + dw / 2, dy + dh / 2)

  // Canonical Tiled orthogonal transform order:
  // Apply horizontal/vertical flips and anti-diagonal transpose (swap X/Y)
  // Matrix: if d -> (x, y) => (y, x); then h -> x = -x; then v -> y = -y
  // Equivalent in Canvas2D (post-multiplied): scale(h?-1:1, v?-1:1) then if d: transform(0,1,1,0,0,0)
  if (cell.h || cell.v) {
    ctx.scale(cell.h ? -1 : 1, cell.v ? -1 : 1)
  }
  if (cell.d) {
    ctx.transform(0, 1, 1, 0, 0, 0)
  }

  const halfW = dw / 2
  const halfH = dh / 2

  if (img && frame && frame.w > 0 && frame.h > 0) {
    ctx.drawImage(
      img,
      frame.x,
      frame.y,
      frame.w,
      frame.h,
      -halfW,
      -halfH,
      dw,
      dh
    )
  } else if (typeof drawFallbackTile === 'function') {
    drawFallbackTile(ctx, cell, cellIndexVal, -halfW, -halfH, dw, dh)
  } else {
    ctx.fillStyle = deterministicFrameColor(cell.frameId)
    ctx.fillRect(-halfW, -halfH, dw, dh)
    ctx.strokeStyle = '#e7eced44'
    ctx.strokeRect(-halfW + 0.5, -halfH + 0.5, Math.max(1, dw - 1), Math.max(1, dh - 1))
  }

  ctx.restore()
}

function defaultCreateOffscreenCanvas(width, height) {
  if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    const c = document.createElement('canvas')
    c.width = width
    c.height = height
    return c
  }
  if (typeof OffscreenCanvas !== 'undefined') {
    return new OffscreenCanvas(width, height)
  }
  return null
}

/**
 * Renders a v2 map into a 2D canvas context strictly within the visible viewport range,
 * using project/map/layer/contentVersion-keyed offscreen chunks when canvas creation is available.
 */
export function renderMapViewport(ctx, options = {}) {
  const {
    projectId = 'anon',
    doc,
    map,
    viewport,
    cssWidth,
    cssHeight,
    dpr = 1,
    cache = null,
    chunkTiles = DEFAULT_CHUNK_TILES,
    resolveAssetImage = null,
    assetsReadyToken = '',
    drawFallbackTile = null,
    drawObject = null,
    actor = null,
    collision = null,
    hoverTile = null,
    preview = null,
    createOffscreenCanvas = defaultCreateOffscreenCanvas
  } = options

  const backing = computeBackingSize(cssWidth, cssHeight, dpr)
  const zoom = clampZoom(viewport?.zoom ?? 1)
  const panX = Number.isFinite(Number(viewport?.panX)) ? Number(viewport.panX) : 0
  const panY = Number.isFinite(Number(viewport?.panY)) ? Number(viewport.panY) : 0
  const showGrid = viewport?.showGrid !== false

  // Reset transform cleanly to DPR scale (CSS pixel coordinates -> backing pixels)
  if (typeof ctx.setTransform === 'function') {
    ctx.setTransform(backing.dpr, 0, 0, backing.dpr, 0, 0)
  }
  ctx.imageSmoothingEnabled = false
  ctx.clearRect(0, 0, backing.cssWidth, backing.cssHeight)
  ctx.fillStyle = '#15202b'
  ctx.fillRect(0, 0, backing.cssWidth, backing.cssHeight)

  if (!map || !Number.isInteger(map.width) || !Number.isInteger(map.height)) {
    return {
      drawnLayers: 0,
      drawnChunks: 0,
      drawnTiles: 0,
      cacheHits: 0,
      cacheMisses: 0,
      cacheKeys: [],
      visibleRange: { empty: true, minX: 0, maxX: -1, minY: 0, maxY: -1, count: 0 },
      backing
    }
  }

  const { worldWidth, worldHeight, tileWidth, tileHeight } = getMapWorldPixelSize(map)
  const mapCssX = panX
  const mapCssY = panY
  const mapCssW = worldWidth * zoom
  const mapCssH = worldHeight * zoom

  // Map backdrop & crisp outer boundary
  ctx.fillStyle = '#1b2834'
  ctx.fillRect(mapCssX, mapCssY, mapCssW, mapCssH)
  ctx.strokeStyle = '#385266'
  ctx.lineWidth = 1
  ctx.strokeRect(mapCssX + 0.5, mapCssY + 0.5, Math.max(1, mapCssW - 1), Math.max(1, mapCssH - 1))

  const visibleRange = computeVisibleTileRange(viewport, map, backing.cssWidth, backing.cssHeight)
  const stats = {
    drawnLayers: 0,
    drawnChunks: 0,
    drawnTiles: 0,
    cacheHits: 0,
    cacheMisses: 0,
    cacheKeys: [],
    visibleRange,
    backing
  }

  if (visibleRange.empty) {
    return stats
  }

  const assetById = new Map()
  for (const a of doc?.assets || []) {
    if (a && a.id) assetById.set(a.id, a)
  }

  const visibleLayers = Array.isArray(map.layers) ? map.layers.filter(l => l && l.visible) : []
  const minChunkX = Math.floor(visibleRange.minX / chunkTiles)
  const maxChunkX = Math.floor(visibleRange.maxX / chunkTiles)
  const minChunkY = Math.floor(visibleRange.minY / chunkTiles)
  const maxChunkY = Math.floor(visibleRange.maxY / chunkTiles)

  const tileCssW = tileWidth * zoom
  const tileCssH = tileHeight * zoom
  // Keep relative order within each group, with actors between the two groups.
  const ordered = [...visibleLayers.filter(l => !l.occludes), ...visibleLayers.filter(l => l.occludes)]
  let objectsDrawn = false
  for (const layer of ordered) {
    if (layer.occludes && !objectsDrawn) {
      renderObjects()
      objectsDrawn = true
    }
    const edits = preview?.layers.get(layer.id)
    if (!Array.isArray(layer.cells)) continue
    stats.drawnLayers += 1

    const changedChunks = new Set()
    if (edits?.size) {
      for (const index of edits.keys()) {
        const cx = Math.floor((index % map.width) / chunkTiles)
        const cy = Math.floor(Math.floor(index / map.width) / chunkTiles)
        changedChunks.add(cx + ',' + cy)
      }
    }
    const contentVersion = cache?.layerVersion
      ? cache.layerVersion(doc, map, layer, assetsReadyToken)
      : computeLayerContentVersion(doc, map, layer, assetsReadyToken)

    for (let cy = minChunkY; cy <= maxChunkY; cy++) {
      const startY = cy * chunkTiles
      const endY = Math.min(map.height, startY + chunkTiles)
      const tilesH = endY - startY

      for (let cx = minChunkX; cx <= maxChunkX; cx++) {
        const startX = cx * chunkTiles
        const endX = Math.min(map.width, startX + chunkTiles)
        const tilesW = endX - startX

        const chunkKey = buildLayerCacheKey({
          projectId,
          mapId: map.id,
          layerId: layer.id,
          contentVersion,
          chunkX: cx,
          chunkY: cy
        })
        stats.cacheKeys.push(chunkKey)

        const cacheable = cache && !changedChunks.has(cx + ',' + cy)
        let chunkEntry = cacheable ? cache.get(chunkKey) : null
        if (chunkEntry) {
          stats.cacheHits += 1
        } else {
          stats.cacheMisses += 1
          const chunkPxW = tilesW * tileWidth
          const chunkPxH = tilesH * tileHeight
          const off = typeof createOffscreenCanvas === 'function'
            ? createOffscreenCanvas(chunkPxW, chunkPxH)
            : null

          if (off) {
            const offCtx = off.getContext('2d')
            offCtx.imageSmoothingEnabled = false
            offCtx.clearRect(0, 0, chunkPxW, chunkPxH)
            let nonEmptyCount = 0
            for (let ty = startY; ty < endY; ty++) {
              const rowOff = ty * map.width
              for (let tx = startX; tx < endX; tx++) {
                const idx = rowOff + tx
                const cell = edits?.has(idx) ? edits.get(idx).after : layer.cells[idx]
                if (!cell) continue
                nonEmptyCount += 1
                drawMapTileCell(
                  offCtx,
                  cell,
                  idx,
                  (tx - startX) * tileWidth,
                  (ty - startY) * tileHeight,
                  tileWidth,
                  tileHeight,
                  { assetById, resolveAssetImage, drawFallbackTile }
                )
              }
            }
            chunkEntry = { canvas: off, nonEmptyCount, chunkPxW, chunkPxH }
            if (cacheable) cache.set(chunkKey, chunkEntry)
          } else {
            // Direct visible-tile draw path (for headless/mock 2D contexts without offscreen canvas)
            const drawMinY = Math.max(startY, visibleRange.minY)
            const drawMaxY = Math.min(endY - 1, visibleRange.maxY)
            const drawMinX = Math.max(startX, visibleRange.minX)
            const drawMaxX = Math.min(endX - 1, visibleRange.maxX)
            for (let ty = drawMinY; ty <= drawMaxY; ty++) {
              const rowOff = ty * map.width
              for (let tx = drawMinX; tx <= drawMaxX; tx++) {
                const idx = rowOff + tx
                const cell = edits?.has(idx) ? edits.get(idx).after : layer.cells[idx]
                if (!cell) continue
                stats.drawnTiles += 1
                drawMapTileCell(
                  ctx,
                  cell,
                  idx,
                  panX + tx * tileWidth * zoom,
                  panY + ty * tileHeight * zoom,
                  tileWidth * zoom,
                  tileHeight * zoom,
                  { assetById, resolveAssetImage, drawFallbackTile }
                )
              }
            }
            stats.drawnChunks += 1
            continue
          }
        }

        if (chunkEntry && chunkEntry.nonEmptyCount > 0) {
          ctx.imageSmoothingEnabled = false
          ctx.drawImage(
            chunkEntry.canvas,
            panX + startX * tileWidth * zoom,
            panY + startY * tileHeight * zoom,
            chunkEntry.chunkPxW * zoom,
            chunkEntry.chunkPxH * zoom
          )
          stats.drawnTiles += chunkEntry.nonEmptyCount
        }
        stats.drawnChunks += 1
      }
    }
  }

  if (!objectsDrawn) renderObjects()
  if (collision) {
    ctx.save()
    for (let y = visibleRange.minY; y <= visibleRange.maxY; y++) {
      for (let x = visibleRange.minX; x <= visibleRange.maxX; x++) {
        const index = y * map.width + x
        const blocked = collision(index)
        if (!blocked && map.collision[index] === null) continue
        ctx.fillStyle = blocked ? '#fd565877' : '#55e3ac55'
        ctx.fillRect(panX + x * tileCssW, panY + y * tileCssH, tileCssW, tileCssH)
      }
    }
    ctx.restore()
  }

  // Optional grid overlay strictly within visible tile range
  if (showGrid && tileCssW >= 4 && tileCssH >= 4) {
    ctx.save()
    ctx.strokeStyle = '#122e3788'
    ctx.lineWidth = 1
    ctx.beginPath()
    const yTop = panY + visibleRange.minY * tileCssH
    const yBot = panY + (visibleRange.maxY + 1) * tileCssH
    for (let gx = visibleRange.minX; gx <= visibleRange.maxX + 1; gx++) {
      const px = Math.round(panX + gx * tileCssW) + 0.5
      ctx.moveTo(px, yTop)
      ctx.lineTo(px, yBot)
    }
    const xLeft = panX + visibleRange.minX * tileCssW
    const xRight = panX + (visibleRange.maxX + 1) * tileCssW
    for (let gy = visibleRange.minY; gy <= visibleRange.maxY + 1; gy++) {
      const py = Math.round(panY + gy * tileCssH) + 0.5
      ctx.moveTo(xLeft, py)
      ctx.lineTo(xRight, py)
    }
    ctx.stroke()
    ctx.restore()
  }

  function renderObjects() {
    for (const obj of map.objects ?? []) {
      if (!obj || obj.visible === false) continue
      const original = obj.kind === 'tiled' ? obj.extensions?.tiled?.object : null
      const width = obj.kind === 'hotspot' ? obj.width : (original?.width || map.tileWidth) / map.tileWidth
      const height = obj.kind === 'hotspot' ? obj.height : (original?.height || map.tileHeight) / map.tileHeight
      if (obj.x + width <= visibleRange.minX || obj.x > visibleRange.maxX ||
          obj.y + height <= visibleRange.minY || obj.y > visibleRange.maxY) continue
      const ox = panX + obj.x * tileCssW + (obj.offsetX ?? 0) * zoom
      const oy = panY + obj.y * tileCssH + (obj.offsetY ?? 0) * zoom
      if (typeof drawObject === 'function') {
        drawObject(ctx, obj, ox, oy, tileCssW * width, tileCssH * height)
      } else if (obj.kind === 'door') {
        ctx.save()
        ctx.fillStyle = '#ffd875aa'
        ctx.strokeStyle = '#ffd875'
        ctx.fillRect(ox + 1, oy + 1, Math.max(2, tileCssW - 2), Math.max(2, tileCssH - 2))
        ctx.strokeRect(ox + 0.5, oy + 0.5, Math.max(2, tileCssW - 1), Math.max(2, tileCssH - 1))
        ctx.restore()
      } else {
        ctx.save()
        ctx.fillStyle = obj.kind === 'spawn' ? '#4fb3ffaa' : '#ff6fa5aa'
        ctx.strokeStyle = obj.kind === 'spawn' ? '#8fd0ff' : '#ffa7c8'
        ctx.fillRect(ox + 2, oy + 2, Math.max(2, tileCssW - 4), Math.max(2, tileCssH - 4))
        ctx.strokeRect(ox + 1.5, oy + 1.5, Math.max(2, tileCssW - 3), Math.max(2, tileCssH - 3))
        ctx.restore()
      }
    }
    if (actor && drawObject) {
      drawObject(ctx, { ...actor, kind: 'player' }, panX + actor.x * tileCssW, panY + actor.y * tileCssH, tileCssW, tileCssH)
    }
  }

  if (preview?.selection) {
    const { x, y, width, height } = preview.selection
    ctx.save()
    ctx.strokeStyle = '#85e0be'
    ctx.lineWidth = 2
    ctx.strokeRect(panX + x * tileCssW, panY + y * tileCssH, width * tileCssW, height * tileCssH)
    ctx.restore()
  }

  // Hover highlight indicator (pure UI overlay, never touches map data)
  if (
    hoverTile &&
    Number.isInteger(hoverTile.x) &&
    Number.isInteger(hoverTile.y) &&
    hoverTile.x >= visibleRange.minX &&
    hoverTile.x <= visibleRange.maxX &&
    hoverTile.y >= visibleRange.minY &&
    hoverTile.y <= visibleRange.maxY
  ) {
    const hx = panX + hoverTile.x * tileCssW
    const hy = panY + hoverTile.y * tileCssH
    ctx.save()
    ctx.strokeStyle = '#85e0be'
    ctx.lineWidth = 2
    ctx.strokeRect(hx + 1, hy + 1, Math.max(1, tileCssW - 2), Math.max(1, tileCssH - 2))
    ctx.restore()
  }

  return stats
}
