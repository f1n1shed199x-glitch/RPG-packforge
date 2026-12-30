// Pixel Editor Tools: Brush, Eraser (alpha=0), Right-Click Eyedropper,
// Bresenham Line Interpolation, Nearest-Neighbor View & Exact Coordinate Mapping
// Works identically in Node ESM and native browser ESM.

export const PIXEL_TOOLS = ['brush', 'eraser', 'eyedropper', 'fill', 'select']

function clampByte(n) {
  const v = Math.round(Number(n))
  if (!Number.isFinite(v)) return 0
  return Math.max(0, Math.min(255, v))
}

export function parseHexColor(hex, alpha = 255) {
  const s = String(hex || '').trim().replace(/^#/, '')
  let r = 0, g = 0, b = 0
  if (/^[0-9a-fA-F]{6}$/.test(s)) {
    r = parseInt(s.slice(0, 2), 16)
    g = parseInt(s.slice(2, 4), 16)
    b = parseInt(s.slice(4, 6), 16)
  } else if (/^[0-9a-fA-F]{3}$/.test(s)) {
    r = parseInt(s[0] + s[0], 16)
    g = parseInt(s[1] + s[1], 16)
    b = parseInt(s[2] + s[2], 16)
  }
  return [r, g, b, clampByte(alpha)]
}

export function rgbaToHex(rgba) {
  const r = clampByte(rgba[0]).toString(16).padStart(2, '0')
  const g = clampByte(rgba[1]).toString(16).padStart(2, '0')
  const b = clampByte(rgba[2]).toString(16).padStart(2, '0')
  return `#${r}${g}${b}`
}

/**
 * Exact integer Bresenham line algorithm between (x0, y0) and (x1, y1) inclusive.
 * Ensures fast diagonal strokes never leave gaps.
 */
export function bresenhamLine(x0, y0, x1, y1) {
  let ix0 = Math.trunc(x0)
  let iy0 = Math.trunc(y0)
  const ix1 = Math.trunc(x1)
  const iy1 = Math.trunc(y1)

  const points = []
  const dx = Math.abs(ix1 - ix0)
  const dy = Math.abs(iy1 - iy0)
  const sx = ix0 < ix1 ? 1 : -1
  const sy = iy0 < iy1 ? 1 : -1
  let err = dx - dy

  while (true) {
    points.push({ x: ix0, y: iy0 })
    if (ix0 === ix1 && iy0 === iy1) break
    const e2 = err * 2
    if (e2 > -dy) {
      err -= dy
      ix0 += sx
    }
    if (e2 < dx) {
      err += dx
      iy0 += sy
    }
  }
  return points
}

/**
 * Maps client pointer coordinates relative to canvas bounding rect onto exact
 * integer pixel coordinates at 1x, 8x, or arbitrary non-integer CSS display sizes.
 */
export function clientPointToPixel(clientX, clientY, rect, width, height) {
  if (!rect || rect.width <= 0 || rect.height <= 0 || width < 1 || height < 1) {
    return { x: -1, y: -1, inside: false }
  }
  const relX = clientX - rect.left
  const relY = clientY - rect.top
  if (relX < 0 || relY < 0 || relX >= rect.width || relY >= rect.height) {
    return { x: -1, y: -1, inside: false }
  }
  const x = Math.min(width - 1, Math.max(0, Math.floor((relX * width) / rect.width)))
  const y = Math.min(height - 1, Math.max(0, Math.floor((relY * height) / rect.height)))
  return { x, y, inside: true }
}

export function createPixelToolController(pixelDoc, initial = {}) {
  const state = {
    tool: PIXEL_TOOLS.includes(initial.tool) ? initial.tool : 'brush',
    color: Array.isArray(initial.color) && initial.color.length === 4
      ? initial.color.map(clampByte)
      : parseHexColor(initial.hex || '#ffac58', initial.alpha ?? 255),
    zoom: Number(initial.zoom) > 0 ? Number(initial.zoom) : 8,
    showGrid: initial.showGrid !== undefined ? Boolean(initial.showGrid) : true,
    lastPoint: null
  }

  function activeRgba() {
    return state.tool === 'eraser' ? [0, 0, 0, 0] : [...state.color]
  }

  function pickColor(x, y) {
    const px = pixelDoc.getPixel(x, y)
    if (!px) return { ok: false, rgba: null, hex: null, alpha: null }
    state.color = [...px]
    return {
      ok: true,
      x,
      y,
      rgba: [...px],
      hex: rgbaToHex(px),
      alpha: px[3]
    }
  }

  function pointerDown(pt, options = {}) {
    const button = options.button ?? 0
    if (!pt || !pt.inside) return { action: 'ignore' }

    // Right-click ALWAYS triggers eyedropper without mutating pixels or history
    if (button === 2 || state.tool === 'eyedropper') {
      const picked = pickColor(pt.x, pt.y)
      return { action: 'eyedropper', ...picked }
    }
    if (button !== 0) return { action: 'ignore' }

    pixelDoc.beginStroke(state.tool)
    const rgba = activeRgba()
    pixelDoc.setStrokePixel(pt.x, pt.y, rgba)
    state.lastPoint = { x: pt.x, y: pt.y }
    return { action: 'paint', points: [{ x: pt.x, y: pt.y }], rgba }
  }

  function pointerMove(pt) {
    if (!pixelDoc.hasActiveStroke()) return { action: 'noop', points: [] }
    if (!pt || !pt.inside) return { action: 'outside', points: [] }

    const rgba = activeRgba()
    const from = state.lastPoint || { x: pt.x, y: pt.y }
    const points = bresenhamLine(from.x, from.y, pt.x, pt.y)
    for (const p of points) {
      pixelDoc.setStrokePixel(p.x, p.y, rgba)
    }
    state.lastPoint = { x: pt.x, y: pt.y }
    return { action: 'paint', points, rgba }
  }

  function pointerUp() {
    state.lastPoint = null
    if (!pixelDoc.hasActiveStroke()) return { action: 'noop', committed: false, changedCount: 0 }
    const res = pixelDoc.commitStroke()
    return { action: 'commit', ...res }
  }

  function cancelActiveStroke() {
    state.lastPoint = null
    const res = pixelDoc.cancelStroke()
    return { action: 'cancel', ...res }
  }

  return {
    get state() { return state },
    setTool(tool) {
      if (PIXEL_TOOLS.includes(tool)) state.tool = tool
    },
    setColor(rgba) {
      if (Array.isArray(rgba) && rgba.length === 4) state.color = rgba.map(clampByte)
    },
    setHexColor(hex, alpha = state.color[3]) {
      state.color = parseHexColor(hex, alpha)
    },
    setAlpha(alpha) {
      state.color = [state.color[0], state.color[1], state.color[2], clampByte(alpha)]
    },
    setZoom(zoom) {
      const z = Number(zoom)
      if (Number.isFinite(z) && z > 0 && z <= 64) state.zoom = z
    },
    setShowGrid(flag) {
      state.showGrid = Boolean(flag)
    },
    pickColor,
    pointerDown,
    pointerMove,
    pointerUp,
    cancelActiveStroke
  }
}

/**
 * Renders PixelDocument onto a display <canvas> with checkerboard + nearest-neighbor
 * scaling + optional pixel grid. Display canvas is strictly a view, never the data source.
 */
export function renderPixelDocumentToCanvas(canvas, pixelDoc, options = {}) {
  if (!canvas || !pixelDoc) return
  const zoom = Number(options.zoom) > 0 ? Number(options.zoom) : 8
  const showGrid = Boolean(options.showGrid)
  const w = pixelDoc.width
  const h = pixelDoc.height
  const targetW = Math.max(1, Math.round(w * zoom))
  const targetH = Math.max(1, Math.round(h * zoom))

  if (canvas.width !== targetW) canvas.width = targetW
  if (canvas.height !== targetH) canvas.height = targetH
  if (options.cssWidth !== undefined) {
    canvas.style.width = typeof options.cssWidth === 'number' ? `${options.cssWidth}px` : String(options.cssWidth)
  } else {
    canvas.style.width = `${targetW}px`
  }
  if (options.cssHeight !== undefined) {
    canvas.style.height = typeof options.cssHeight === 'number' ? `${options.cssHeight}px` : String(options.cssHeight)
  } else {
    canvas.style.height = `${targetH}px`
  }
  canvas.style.imageRendering = 'pixelated'

  const ctx = canvas.getContext('2d')
  if (!ctx) return
  ctx.imageSmoothingEnabled = false

  // 1) Checkerboard background (clearly shows transparent alpha=0 pixels)
  const checker = Math.max(1, zoom >= 4 ? Math.max(4, Math.floor(zoom / 2)) : Math.max(1, Math.floor(zoom)))
  for (let y = 0; y < targetH; y += checker) {
    for (let x = 0; x < targetW; x += checker) {
      ctx.fillStyle = ((Math.floor(x / checker) + Math.floor(y / checker)) % 2 === 0) ? '#22313f' : '#2e4154'
      ctx.fillRect(x, y, checker, checker)
    }
  }

  // 1b) Optional semi-transparent onion-skin previous frame reference (strictly display-only; NEVER modifies pixelDoc.pixels)
  if (
    options.onionSkinPixels &&
    options.onionSkinPixels.length > 0 &&
    (options.onionSkinWidth || w) > 0 &&
    (options.onionSkinHeight || h) > 0
  ) {
    const ow = options.onionSkinWidth || w
    const oh = options.onionSkinHeight || h
    if (options.onionSkinPixels.length === ow * oh * 4) {
      const onionOff = document.createElement('canvas')
      onionOff.width = ow
      onionOff.height = oh
      const onionCtx = onionOff.getContext('2d')
      if (onionCtx) {
        const onionImg = new ImageData(new Uint8ClampedArray(options.onionSkinPixels), ow, oh)
        onionCtx.putImageData(onionImg, 0, 0)
        const opacity = Number.isFinite(Number(options.onionSkinOpacity))
          ? Math.max(0.05, Math.min(0.95, Number(options.onionSkinOpacity)))
          : 0.35
        ctx.save()
        ctx.globalAlpha = opacity
        ctx.imageSmoothingEnabled = false
        ctx.drawImage(onionOff, 0, 0, ow, oh, 0, 0, Math.round(ow * zoom), Math.round(oh * zoom))
        ctx.restore()
      }
    }
  }

  // 2) Draw exact RGBA8 pixels from preview buffer (if recolor preview active) or pixelDoc.pixels via 1:1 offscreen ImageData
  const sourcePixels = (
    options.recolorPreviewPixels &&
    options.recolorPreviewPixels.length === w * h * 4
  ) ? options.recolorPreviewPixels : pixelDoc.pixels

  const off = document.createElement('canvas')
  off.width = w
  off.height = h
  const og = off.getContext('2d')
  if (og) {
    const imgData = new ImageData(new Uint8ClampedArray(sourcePixels), w, h)
    og.putImageData(imgData, 0, 0)
    ctx.drawImage(off, 0, 0, w, h, 0, 0, targetW, targetH)
  }

  // 2a) Optional anchor crosshair overlay (display-only)
  if (options.anchorMarker && Number.isFinite(options.anchorMarker.x) && Number.isFinite(options.anchorMarker.y)) {
    const ax = Math.round(options.anchorMarker.x * zoom) + 0.5
    const ay = Math.round(options.anchorMarker.y * zoom) + 0.5
    ctx.save()
    ctx.strokeStyle = '#ffdf6b'
    ctx.lineWidth = 1.5
    ctx.beginPath()
    ctx.moveTo(ax - 7, ay)
    ctx.lineTo(ax + 7, ay)
    ctx.moveTo(ax, ay - 7)
    ctx.lineTo(ax, ay + 7)
    ctx.stroke()
    ctx.fillStyle = '#ff6b6b'
    ctx.fillRect(ax - 2, ay - 2, 4, 4)
    ctx.restore()
  }

  // 2b) Optional background-removal preview mask overlay (red/magenta tint on matched pixels)
  if (options.bgMaskPreview && options.bgMaskPreview.mask && options.bgMaskPreview.mask.length === w * h) {
    const mask = options.bgMaskPreview.mask
    ctx.save()
    ctx.fillStyle = 'rgba(255, 68, 128, 0.52)'
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (!mask[y * w + x]) continue
        const rx = Math.round(x * zoom)
        const ry = Math.round(y * zoom)
        const rw = Math.max(1, Math.round((x + 1) * zoom) - rx)
        const rh = Math.max(1, Math.round((y + 1) * zoom) - ry)
        ctx.fillRect(rx, ry, rw, rh)
      }
    }
    ctx.restore()
  }

  // 3) Crisp pixel grid lines when zoomed in enough
  if (showGrid && zoom >= 4) {
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)'
    ctx.lineWidth = 1
    ctx.beginPath()
    for (let x = 1; x < w; x++) {
      const gx = Math.round(x * zoom) + 0.5
      ctx.moveTo(gx, 0)
      ctx.lineTo(gx, targetH)
    }
    for (let y = 1; y < h; y++) {
      const gy = Math.round(y * zoom) + 0.5
      ctx.moveTo(0, gy)
      ctx.lineTo(targetW, gy)
    }
    ctx.stroke()
  }

  // 4) Optional floating paste preview (renders preview pixels + target boundary + overflow indicators)
  if (options.pastePreview && options.pastePreview.pixels && options.pastePreview.width > 0 && options.pastePreview.height > 0) {
    const pv = options.pastePreview
    const pvOff = document.createElement('canvas')
    pvOff.width = pv.width
    pvOff.height = pv.height
    const pvg = pvOff.getContext('2d')
    if (pvg) {
      const pvImg = new ImageData(new Uint8ClampedArray(pv.pixels), pv.width, pv.height)
      pvg.putImageData(pvImg, 0, 0)
      ctx.save()
      ctx.imageSmoothingEnabled = false
      ctx.drawImage(
        pvOff,
        0, 0, pv.width, pv.height,
        Math.round(pv.x * zoom), Math.round(pv.y * zoom),
        Math.round(pv.width * zoom), Math.round(pv.height * zoom)
      )
      ctx.restore()
    }

    const px0 = Math.round(pv.x * zoom)
    const py0 = Math.round(pv.y * zoom)
    const pw = Math.round(pv.width * zoom)
    const ph = Math.round(pv.height * zoom)
    const hasOverflow = pv.x < 0 || pv.y < 0 || pv.x + pv.width > w || pv.y + pv.height > h

    ctx.save()
    ctx.lineWidth = 2
    ctx.strokeStyle = '#0b141c'
    ctx.strokeRect(px0 + 0.5, py0 + 0.5, Math.max(1, pw - 1), Math.max(1, ph - 1))
    ctx.setLineDash([5, 3])
    ctx.strokeStyle = hasOverflow ? '#ff9f43' : '#52e0a5'
    ctx.strokeRect(px0 + 0.5, py0 + 0.5, Math.max(1, pw - 1), Math.max(1, ph - 1))
    ctx.setLineDash([])

    // Highlight overflowing canvas borders in red so overflowing pixels are unmistakably indicated
    if (hasOverflow) {
      ctx.fillStyle = 'rgba(255, 107, 107, 0.85)'
      const bar = Math.max(3, Math.min(6, Math.floor(zoom / 2)))
      if (pv.x < 0) ctx.fillRect(0, Math.max(0, py0), bar, Math.min(targetH, py0 + ph) - Math.max(0, py0))
      if (pv.x + pv.width > w) ctx.fillRect(targetW - bar, Math.max(0, py0), bar, Math.min(targetH, py0 + ph) - Math.max(0, py0))
      if (pv.y < 0) ctx.fillRect(Math.max(0, px0), 0, Math.min(targetW, px0 + pw) - Math.max(0, px0), bar)
      if (pv.y + pv.height > h) ctx.fillRect(Math.max(0, px0), targetH - bar, Math.min(targetW, px0 + pw) - Math.max(0, px0), bar)
    }
    ctx.restore()
  }

  // 5) Optional rectangular selection border
  if (options.selectionRect && options.selectionRect.w > 0 && options.selectionRect.h > 0) {
    const sel = options.selectionRect
    const sx = Math.round(sel.x * zoom)
    const sy = Math.round(sel.y * zoom)
    const sw = Math.round(sel.w * zoom)
    const sh = Math.round(sel.h * zoom)
    ctx.save()
    ctx.lineWidth = 1.5
    ctx.strokeStyle = '#0b141c'
    ctx.strokeRect(sx + 0.5, sy + 0.5, Math.max(1, sw - 1), Math.max(1, sh - 1))
    ctx.setLineDash([4, 4])
    ctx.strokeStyle = '#53d2ff'
    ctx.strokeRect(sx + 0.5, sy + 0.5, Math.max(1, sw - 1), Math.max(1, sh - 1))
    ctx.setLineDash([])
    ctx.restore()
  }
}
