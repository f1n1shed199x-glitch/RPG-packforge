import { W, H, create, walk, valid, isValidTile, resolveTool, applyTool } from './model.js'
import {
  createEditorSession,
  validateAnyProjectDoc,
  describeV2ReadOnlySummary,
  getEditableFieldsFromDoc,
  applyEditableField
} from './src/ui/session.js'
import {
  exportProjectBackupZip,
  inspectProjectBackupZip,
  restoreProjectBackupZip,
  renderBackupSummary,
  formatByteSize
} from './src/ui/projects.js'
import {
  getCategoryLabel,
  inspectPngBytes,
  preparePngAssetImport,
  appendAssetsToDoc,
  updateAssetMetadata,
  removeAssetFromDoc,
  filterAssets,
  uploadProjectObjects,
  fetchProjectAssetBytes
} from './src/assets/library.js'
import {
  DEFAULT_SLICE_PAGE_SIZE,
  computeSlicePlan,
  analyzeTransparentFrames,
  selectCellsByPixelRect,
  computeResliceMapping,
  applySlicePlanToDoc,
  paginateFrames
} from './src/assets/slice.js'
import {
  decodePngToRgba,
  createPixelDocument,
  createPixelDocumentFromPng,
  deriveAssetCopyInDoc,
  replaceAssetCurrentInDoc
} from './src/pixel/document.js'
import {
  parseHexColor,
  rgbaToHex,
  clientPointToPixel,
  createPixelToolController,
  renderPixelDocumentToCanvas
} from './src/pixel/tools.js'
import {
  normalizeSelectionRect,
  clampSelectionToDoc,
  floodFill4Connected,
  copySelectionFromDoc,
  cutSelectionFromDoc,
  inspectPasteBounds,
  commitPasteToDoc,
  transformPixelDoc
} from './src/pixel/selection.js'
import {
  OPTIONAL_PRESET_PALETTES,
  computeBackgroundRemovalMask,
  applyBackgroundRemoval,
  extractPaletteByRgba,
  computeBatchRecolorPreview,
  applyBatchRecolor
} from './src/pixel/remix.js'
import {
  WALK_DIRECTIONS,
  DIRECTION_LABELS,
  createWalkFramesFromSlices,
  analyzeWalkDirections,
  updateFrameMeta,
  reorderFrameById,
  moveFrameRelative,
  duplicateFrameById,
  deleteFrameById,
  getPreviousOnionSkinFrame,
  resolvePlaybackFrameAtTime,
  extractCleanFramePixels,
  exportSingleFramePng,
  exportPackedSpriteSheet,
  applyWalkFramesToDoc,
  readWalkAnimationFromAsset
} from './src/pixel/frames.js'
import { migrateV1 } from './src/core/migrate.js'
import { createEmptyDocumentV2 } from './src/core/schema.js'
import {
  REFERENCE_KIND_LABELS,
  collectAssetReferences,
  previewAssetReplacement,
  applyAssetReplacement,
  listTrashedAssets,
  moveAssetToTrash,
  restoreAssetFromTrash,
  collectDocumentHeldHashes
} from './src/core/references.js'
import {
  describeExportableAssets,
  buildAssetReleasePackPlan,
  createAssetReleaseZip
} from './src/export/assets.js'
import {
  createMapInDoc,
  duplicateMapInDoc,
  renameMapInDoc,
  deleteMapInDoc,
  addLayerToMap,
  renameLayerInMap,
  setLayerVisibility,
  setLayerLocked,
  moveLayerRelative,
  deleteLayerFromMap,
  previewMapResize,
  applyMapResize
} from './src/map/document.js'
import {
  VIEWPORT_ZOOM_PRESETS,
  clampZoom,
  normalizeDpr,
  createViewport,
  computeBackingSize,
  fitViewportToMap,
  zoomViewportAt,
  panViewport,
  clientToTile,
  stepZoom
} from './src/map/viewport.js'
import {
  buildAssetImageKey,
  createMapRenderCache,
  renderMapViewport
} from './src/map/render.js'

import { createMapTools } from './src/map/tools.js'
import { createScene } from './src/map/scene.js'
import { createBaselinePanel } from './src/map/baseline-panel.js'
import { createTiledPanel } from './src/io/tiled-panel.js'
import { createScanPanel } from './src/io/xnb/panel.js'
import { createSourcePanel } from './src/text/panel.js'
import { createCardPanel } from './src/characters/panel.js'
import { createCharacterPackPanel } from './src/characters/pack-panel.js'
import { createEvidenceReader } from './src/characters/evidence.js'
import { createTimelinePanel } from './src/timeline/panel.js'
import { createTimelineReleasePanel } from './src/timeline/release-panel.js'
import { createReleaseWizardPanel } from './src/export/wizard-panel.js'
import { getMapEvents } from './src/timeline/index.js'
import { buildTiledPlan, createTiledZip } from './src/io/tiled-write.js'
import { mapDependencies } from './src/export/maps.js'
import { assertResolvedSheets } from './src/io/xnb/resolve.js'

const $ = id => document.getElementById(id)
const map = $('map')
const ctx = map.getContext('2d')

const session = createEditorSession(create('苇岸渡口', true))
let switching = false
let switchSeq = 0
let loadWarning = ''
let inFlightSavePromise = null
let selectedAssetId = null
let selectedMapId = null
let selectedLayerId = null
const mapTools = createMapTools({
  canvas: map, draw, hint: message => hint(message),
  getImage: asset => resolveV2AssetImage(session.state.projectId, asset),
  context() {
    const doc = currentDoc()
    const active = getActiveV2Map(doc)
    return { doc, map: active, layer: active?.layers.find(l => l.id === selectedLayerId), projectId: session.state.projectId }
  },
  commit(command) {
    try {
      if (session.recordMapCommand(command)) {
        renderAssetLibrary()
        markDirtyStatus()
      } else draw()
    } catch (error) {
      hint(error.message)
      draw()
    }
  }
})
const scene = createScene({
  draw, hint: message => hint(message),
  inspect: () => mapTools.inspect(),
  context() {
    const doc = currentDoc()
    return { doc, map: getActiveV2Map(doc), brush: mapTools.brush }
  },
  update(next) {
    record(currentDoc(), next)
    render()
  },
  locate(mapId, point) {
    mapTools.inspect()
    if (selectedMapId !== mapId) {
      selectedMapId = mapId
      selectedLayerId = null
      renderMapWorkbench()
      draw()
    }
    const active = getActiveV2Map(currentDoc())
    const { cssWidth, cssHeight } = getV2CanvasCssSize()
    const { zoom } = v2Viewport
    v2Viewport = {
      ...v2Viewport,
      panX: cssWidth / 2 - (point.x + 0.5) * active.tileWidth * zoom,
      panY: cssHeight / 2 - (point.y + 0.5) * active.tileHeight * zoom
    }
    v2PickedTile = v2HoverTile = point
    draw()
  }
})
const baselines = createBaselinePanel({
  session,
  activeMap: () => getActiveV2Map(currentDoc()),
  update(next) {
    record(currentDoc(), next)
    render()
  }
})
const tiled = createTiledPanel({
  session,
  apply(next, mapId) {
    selectedMapId = mapId
    selectedLayerId = null
    record(currentDoc(), next)
    render()
    hint('已导入 Tiled 地图和图集，请保存工程')
  }
})
let cancelImpactDialog = () => {}
function confirmImpactDialog({ title, summary, lines = [], confirmText = '确认执行' }) {
  cancelImpactDialog()
  return new Promise(resolve => {
    const dlg = $('impactConfirmDialog')
    if (!dlg) { resolve(true); return }
    $('impactConfirmTitle').textContent = title || '确认影响清单'
    $('impactConfirmSummary').textContent = summary || ''
    const listEl = $('impactConfirmList')
    listEl.replaceChildren()
    for (const line of lines) {
      const li = document.createElement('li')
      li.textContent = line
      listEl.append(li)
    }
    $('impactConfirmOk').textContent = confirmText || '确认执行'
    let settled = false
    const finish = ok => {
      if (settled) return
      settled = true
      $('impactConfirmOk').onclick = null
      $('impactConfirmCancel').onclick = null
      dlg.oncancel = null
      cancelImpactDialog = () => {}
      if (dlg.open) dlg.close()
      resolve(ok)
    }
    cancelImpactDialog = () => finish(false)
    $('impactConfirmOk').onclick = () => finish(true)
    $('impactConfirmCancel').onclick = () => finish(false)
    dlg.oncancel = e => { e.preventDefault(); finish(false) }
    dlg.showModal()
  })
}
const mapEvidenceReader = createEvidenceReader(session, () => Boolean(isV2() && session.state.projectId))

const cardPanel = createCardPanel({
  session,
  apply(next) {
    record(currentDoc(), next)
    render()
  },
  onOpenEvent(eventId) {
    cardPanel.close()
    timelinePanel.open({ eventId, resetFilters: true })
  },
  confirmImpact: confirmImpactDialog,
  onStatus: text => say(text)
})
const sourcePanel = createSourcePanel({
  session,
  apply(next) {
    record(currentDoc(), next)
    render()
  }
})
const scanner = createScanPanel({
  session,
  download,
  applyBatch({ next, report }) {
    record(currentDoc(), next)
    const entry = report.entries.find(e => e.mapId && e.action !== '跳过')
    if (entry) {
      selectedMapId = entry.mapId
      selectedLayerId = null
    }
    selectedAssetId = report.entries.find(e => e.assetId)?.assetId ?? selectedAssetId
    render()
    setLibReport('整批导入完成，请保存工程。转换报告见批量扫描窗口。')
  },
  edit(id) {
    selectedAssetId = id
    render()
    openPixelEditorForSelectedAsset()
  },
  locate(id) {
    selectedMapId = id
    selectedLayerId = null
    render()
  },
  applyBindings(next) {
    record(currentDoc(), next)
    render()
    setLibReport('已更新地图草稿与图集绑定，请保存工程')
  },
  apply(next, assets) {
    selectedAssetId = assets[0].id
    record(currentDoc(), next)
    render()
    setLibReport('扫描导入 ' + assets.length + ' 项素材，请保存工程')
  }
})
let libReportState = { text: '', hasError: false }
let player = null
let tool = { kind: 'tile', tile: 1 }
let stroke = null
const activeExportJobs = new Map()
const charPackPanel = createCharacterPackPanel({
  session,
  activeExportJobs,
  download: (blob, filename) => download(blob, filename),
  onStatus: text => say(text),
  onHint: text => hint(text),
  openCardDialog: () => $('cardOpen')?.click(),
  getJSZip: () => JSZip
})
if ($('charPackOpen')) $('charPackOpen').onclick = () => charPackPanel.open()
if ($('cardExportPackBtn')) {
  $('cardExportPackBtn').onclick = () => {
    cardPanel.close()
    charPackPanel.open()
  }
}
if ($('sourceToCardBtn')) {
  $('sourceToCardBtn').onclick = () => {
    sourcePanel.close()
    $('cardOpen')?.click()
  }
}
const timelineReleasePanel = createTimelineReleasePanel({
  session,
  activeExportJobs,
  download: (blob, filename) => download(blob, filename),
  onStatus: text => say(text),
  onHint: text => hint(text),
  getJSZip: () => JSZip
})
const releaseWizardPanel = createReleaseWizardPanel({
  session,
  activeExportJobs,
  download: (blob, filename) => download(blob, filename),
  onStatus: text => say(text),
  onHint: text => hint(text),
  getJSZip: () => JSZip
})
if ($('releaseWizardOpenBtn')) {
  $('releaseWizardOpenBtn').onclick = () => releaseWizardPanel.open()
}
const timelinePanel = createTimelinePanel({
  session,
  apply(next) {
    record(currentDoc(), next)
    render()
  },
  onStatus: text => say(text),
  onOpenCharacter(characterId) {
    timelinePanel.close()
    cardPanel.open(characterId)
  },
  onFocusMap(mapId) {
    timelinePanel.close()
    selectedMapId = mapId
    selectedLayerId = null
    render()
    const targetMap = getActiveV2Map(currentDoc())
    if (targetMap) hint(`已定位至关联地图「${targetMap.name}」`)
  },
  onOpenRelease() {
    timelineReleasePanel.open()
  },
  confirmImpact: confirmImpactDialog
})
if ($('timelineOpen')) $('timelineOpen').onclick = () => timelinePanel.open()
if ($('sourceToTimelineBtn')) {
  $('sourceToTimelineBtn').onclick = () => {
    sourcePanel.close()
    timelinePanel.open()
  }
}

// M02: v2 viewport & project-scoped render caches (strictly UI state, never mutates map data)
let v2Viewport = createViewport({ zoom: 1, panX: 0, panY: 0, showGrid: true })
let v2ViewportMapKey = null
let v2HoverTile = null
let v2PickedTile = null
let v2SpaceDown = false
let v2PanDrag = null
const v2RenderCache = createMapRenderCache({ maxEntries: 64, immutableLayers: true })
const v2AssetImages = new Map()

function getActiveExportHashes() {
  const out = []
  for (const [jobId, hashSet] of activeExportJobs.entries()) {
    for (const sha256 of hashSet) {
      out.push({ sha256, jobId })
    }
  }
  return out
}

const say = s => { $('status').textContent = s }
const hint = s => { $('hint').textContent = s }
const currentDoc = () => session.state.doc
const isV1 = () => currentDoc()?.format === 1
const isV2 = () => currentDoc()?.format === 2

const images = new Map()

function tile(c, n, i = 0) {
  const doc = currentDoc()
  if (n >= 8 && doc?.format === 1) {
    const img = images.get(doc.tiles[n - 8])
    if (img?.naturalWidth) {
      c.imageSmoothingEnabled = false
      c.drawImage(img, 0, 0, 32, 32)
    }
    return
  }
  const r = (x, y, w, h, color) => { c.fillStyle = color; c.fillRect(x, y, w, h) }
  if (n < 6) r(0, 0, 32, 32, ['#7ab869', '#e2b672', '#3885ad', '#6ba963', '#326f97', '#7ab869'][n] || '#334451')
  if (n < 6) {
    for (let k = 0; k < 4; k++) {
      r((i * 7 + k * 13) % 26, (i * 17 + k * 9) % 29, n === 2 ? 6 : 3, 2, n === 2 ? '#65c6cf' : n === 1 ? '#c5955b' : '#fff2')
    }
  }
  if (n === 3) {
    r(4, 24, 24, 6, '#487e53')
    r(13, 19, 6, 11, '#855337')
    for (let j = 0; j < 4; j++) {
      r(2 + j * 3, 18 - j * 5, 28 - j * 6, 7, '#185448')
      r(3 + j * 3, 15 - j * 5, 24 - j * 6, 6, j === 3 ? '#90cb63' : '#328254')
    }
  }
  if (n === 4) {
    for (let x = 0; x < 32; x += 8) { r(x, 2, 7, 28, '#ac673e'); r(x, 4, 7, 20, '#dc9955') }
    for (const y of [2, 26]) r(0, y, 32, 3, '#77442d')
  }
  if (n === 5) {
    for (const [x, y] of [[6, 8], [21, 16], [11, 24]]) {
      r(x - 2, y, 7, 3, '#fff1d5')
      r(x, y - 2, 3, 7, '#ffdda4')
      r(x, y, 3, 3, '#d57445')
    }
  }
  if (n >= 6) {
    r(6, 26, 20, 4, '#20363465')
    r(10, 23, 4, 6, '#352e41')
    r(18, 23, 4, 6, '#352e41')
    r(8, 15, 16, 10, n === 6 ? '#305eac' : '#98456c')
    r(9, 6, 14, 11, '#ffcb96')
    r(6, 4, 20, 6, '#44304b')
    r(9, 1, 14, 4, '#654665')
    for (const x of [12, 19]) r(x, 11, 2, 3, '#342740')
    r(8, 17, 16, 2, '#ffd875')
  }
}

function getActiveV2Map(doc) {
  if (!doc || doc.format !== 2 || !Array.isArray(doc.maps) || doc.maps.length === 0) return null
  if (selectedMapId) {
    const found = doc.maps.find(m => m && m.id === selectedMapId)
    if (found) return found
  }
  return doc.maps[0]
}

function deterministicFrameColor(frameId) {
  const paletteColors = ['#548c7a', '#6d82b0', '#b8834b', '#8d6aa6', '#4a98a8', '#b05d68']
  const str = String(frameId || '')
  let hash = 0
  for (let i = 0; i < str.length; i++) hash = (hash * 31 + str.charCodeAt(i)) | 0
  return paletteColors[Math.abs(hash) % paletteColors.length]
}

function resolveV2AssetImage(projectId, asset) {
  if (!projectId || !asset?.currentHash) return null
  const key = buildAssetImageKey(projectId, asset.currentHash)
  const existing = v2AssetImages.get(key)
  if (existing) {
    return existing.status === 'loaded' ? existing.img : null
  }
  const img = new Image()
  const entry = { status: 'loading', img, projectId, sha256: asset.currentHash }
  v2AssetImages.set(key, entry)
  img.onload = () => {
    entry.status = 'loaded'
    mapTools.refreshImages()
    if (session.state.projectId === projectId && isV2()) {
      draw()
    }
  }
  img.onerror = () => {
    entry.status = 'error'
  }
  img.src = `/projects/${encodeURIComponent(projectId)}/objects/${asset.currentHash}`
  return null
}

function getV2CanvasCssSize() {
  const rect = map.getBoundingClientRect()
  const cssWidth = rect.width > 0 ? rect.width : (map.clientWidth > 0 ? map.clientWidth : 640)
  const cssHeight = rect.height > 0 ? rect.height : (map.clientHeight > 0 ? map.clientHeight : 448)
  return { cssWidth, cssHeight, rect }
}

function syncV2CanvasBacking() {
  const { cssWidth, cssHeight } = getV2CanvasCssSize()
  const dpr = normalizeDpr(window.devicePixelRatio || 1)
  const backing = computeBackingSize(cssWidth, cssHeight, dpr)
  if (map.width !== backing.backingWidth) map.width = backing.backingWidth
  if (map.height !== backing.backingHeight) map.height = backing.backingHeight
  return backing
}

function syncV2ViewportToolbar() {
  const bar = $('v2ViewportBar')
  if (!bar) return
  bar.hidden = !isV2()
  const sel = $('vpZoomSelect')
  if (sel) {
    const z = clampZoom(v2Viewport.zoom)
    const presetMatch = VIEWPORT_ZOOM_PRESETS.find(p => Math.abs(p - z) < 0.005)
    let customOpt = sel.querySelector('option[data-custom="1"]')
    if (presetMatch !== undefined) {
      if (customOpt) customOpt.remove()
      sel.value = String(presetMatch)
    } else {
      if (!customOpt) {
        customOpt = document.createElement('option')
        customOpt.dataset.custom = '1'
        sel.append(customOpt)
      }
      const rounded = Number(z.toFixed(4))
      customOpt.value = String(rounded)
      customOpt.textContent = `${Math.round(z * 100)}%`
      sel.value = customOpt.value
    }
  }
  const cur = $('vpCursor')
  if (cur) {
    cur.textContent = v2HoverTile ? `格 (${v2HoverTile.x}, ${v2HoverTile.y})` : '无目标'
  }
}

function computeLoadedAssetsToken(projectId, doc, activeMap) {
  if (!projectId || !doc || !activeMap) return 'none'
  const assetById = new Map((doc.assets || []).map(a => [a.id, a]))
  const hashes = new Set()
  let ready = true
  for (const layer of activeMap.layers || []) {
    if (!layer || !layer.visible || !Array.isArray(layer.cells)) continue
    for (const cell of layer.cells) {
      if (!cell) continue
      const asset = assetById.get(cell.assetId)
      if (!asset?.currentHash) continue
      const key = buildAssetImageKey(projectId, asset.currentHash)
      const entry = v2AssetImages.get(key)
      if (entry && entry.status === 'loaded') {
        hashes.add(asset.currentHash.slice(0, 12))
      } else {
        ready = false
        // Trigger image fetch early so PNG tiles decode promptly
        resolveV2AssetImage(projectId, asset)
      }
    }
  }
  map.dataset.assetsReady = String(ready)
  return Array.from(hashes).sort().join(',') || 'fallback'
}

function drawV2ReadOnlyPreview(doc) {
  map.classList.add('v2-viewport-canvas')
  const backing = syncV2CanvasBacking()
  const activeMap = getActiveV2Map(doc)
  if (!activeMap) {
    ctx.setTransform(backing.dpr, 0, 0, backing.dpr, 0, 0)
    ctx.clearRect(0, 0, backing.cssWidth, backing.cssHeight)
    ctx.fillStyle = '#15202b'
    ctx.fillRect(0, 0, backing.cssWidth, backing.cssHeight)
    if ($('mapDim')) $('mapDim').textContent = 'v2 无地图'
    ctx.fillStyle = '#94aab8'
    ctx.font = '15px system-ui'
    ctx.fillText('v2 工程（暂无地图，可在右侧多地图管理新建地图）', 24, 42)
    v2HoverTile = null
    v2PickedTile = null
    map.dataset.assetsReady = 'true'
    map.dataset.vpZoom = String(v2Viewport.zoom)
    map.dataset.vpPanX = String(v2Viewport.panX)
    map.dataset.vpPanY = String(v2Viewport.panY)
    map.dataset.vpDpr = String(backing.dpr)
    map.dataset.hoverTile = ''
    map.dataset.pickedTile = ''
    syncV2ViewportToolbar()
    return
  }

  const projectId = session.state.projectId || 'anon'
  const mapKey = `${projectId}::${activeMap.id}`
  if (v2ViewportMapKey !== mapKey) {
    v2Viewport = fitViewportToMap(activeMap, backing.cssWidth, backing.cssHeight, {
      showGrid: $('grid').checked
    })
    v2ViewportMapKey = mapKey
    v2HoverTile = null
    v2PickedTile = null
  }
  v2Viewport = { ...v2Viewport, showGrid: $('grid').checked }

  if ($('mapDim')) {
    $('mapDim').textContent = `${activeMap.name} · ${activeMap.width} × ${activeMap.height} · ${activeMap.layers.length} 层`
  }

  const assetsReadyToken = computeLoadedAssetsToken(projectId, doc, activeMap)
  const stats = renderMapViewport(ctx, {
    projectId,
    doc,
    map: activeMap,
    viewport: v2Viewport,
    cssWidth: backing.cssWidth,
    cssHeight: backing.cssHeight,
    dpr: backing.dpr,
    cache: v2RenderCache,
    resolveAssetImage: asset => resolveV2AssetImage(projectId, asset),
    assetsReadyToken,
    drawFallbackTile: (c, cell, idx, dx, dy, dw, dh) => {
      const terrainMatch = /^frame_terrain_([0-5])$/.exec(cell.frameId || '')
      if (terrainMatch) {
        c.save()
        c.translate(dx, dy)
        c.scale(dw / 32, dh / 32)
        tile(c, Number(terrainMatch[1]), idx)
        c.restore()
      } else {
        c.fillStyle = deterministicFrameColor(cell.frameId)
        c.fillRect(dx, dy, dw, dh)
        c.strokeStyle = '#e7eced44'
        c.strokeRect(dx + 0.5, dy + 0.5, Math.max(1, dw - 1), Math.max(1, dh - 1))
      }
    },
    actor: scene.actor,
    collision: scene.collision,
    drawObject: (c, obj, ox, oy, tw, th) => {
      if (obj.kind === 'player') {
        c.save()
        c.translate(ox + tw / 2, oy + th / 2)
        c.rotate({ up: 0, right: Math.PI / 2, down: Math.PI, left: -Math.PI / 2 }[obj.facing])
        c.fillStyle = '#ffffff'
        c.strokeStyle = '#162331'
        c.beginPath()
        c.moveTo(0, -th * 0.4)
        c.lineTo(tw * 0.35, th * 0.35)
        c.lineTo(-tw * 0.35, th * 0.35)
        c.closePath()
        c.fill()
        c.stroke()
        c.restore()
      } else if (obj.kind === 'anchor' || obj.kind === 'hotspot' || obj.kind === 'tiled') {
        c.save()
        c.strokeStyle = obj.kind === 'anchor' ? '#ffb6e0' : '#85e0be'
        c.fillStyle = obj.kind === 'anchor' ? '#ffb6e066' : '#85e0be44'
        c.fillRect(ox, oy, tw, th)
        c.strokeRect(ox + 1, oy + 1, tw - 2, th - 2)
        c.restore()
      }
      if (obj.kind === 'spawn' || obj.kind === 'npc') {
        c.save()
        c.translate(ox, oy)
        c.scale(tw / 32, th / 32)
        tile(c, obj.kind === 'spawn' ? 6 : 7)
        c.restore()
      } else if (obj.kind === 'door') {
        c.save()
        c.fillStyle = '#ffd875aa'
        c.strokeStyle = '#ffd875'
        c.fillRect(ox + 1, oy + 1, Math.max(2, tw - 2), Math.max(2, th - 2))
        c.strokeRect(ox + 0.5, oy + 0.5, Math.max(2, tw - 1), Math.max(2, th - 1))
        c.restore()
      }
    },
    preview: mapTools.preview,
    hoverTile: v2HoverTile
  })

  map.dataset.vpZoom = String(v2Viewport.zoom)
  map.dataset.vpPanX = String(v2Viewport.panX)
  map.dataset.vpPanY = String(v2Viewport.panY)
  map.dataset.vpDpr = String(backing.dpr)
  map.dataset.hoverTile = v2HoverTile ? `${v2HoverTile.x},${v2HoverTile.y}` : ''
  map.dataset.pickedTile = v2PickedTile ? `${v2PickedTile.x},${v2PickedTile.y}` : ''
  scene.showCell()
  map.dataset.undoCount = String(session.state.past.length)
  map.dataset.redoCount = String(session.state.future.length)
  map.dataset.drawnTiles = String(stats.drawnTiles)
  map.dataset.cacheSize = String(v2RenderCache.size)
  map.dataset.cacheHits = String(stats.cacheHits)
  map.dataset.cacheMisses = String(stats.cacheMisses)
  map.dataset.cacheKeys = stats.cacheKeys.join('|')
  syncV2ViewportToolbar()
}

function updateControls() {
  const inPlay = player !== null
  const v2ReadOnly = isV2()
  const snap = session.getSnapshot()

  $('undo').disabled = !snap.canUndo || inPlay || switching
  $('redo').disabled = !snap.canRedo || inPlay || switching
  $('save').disabled = snap.saveInFlight || inPlay || switching
  $('projects').disabled = inPlay || switching
  $('add').disabled = inPlay || switching
  $('importBtn').disabled = inPlay || switching
  $('exportBtn').disabled = inPlay || switching
  if ($('backupBtn')) {
    $('backupBtn').disabled = inPlay || switching || !session.state.projectId
    const revLabel = session.state.rev ? `v${session.state.rev}` : '未保存'
    $('backupBtn').textContent = (session.isDirty() || snap.saveInFlight)
      ? `备份 ZIP（草稿未保存 · 已存 ${revLabel}）`
      : `备份 ZIP（${revLabel}）`
  }
  if ($('restoreBackupBtn')) $('restoreBackupBtn').disabled = inPlay || switching
  $('history').disabled = inPlay || switching
  $('restore').disabled = inPlay || switching || !$('history').options.length
  $('grid').disabled = inPlay

  // v1-only map/pixel tools disabled in play mode or v2 read-only mode
  const disableV1Tools = inPlay || switching || v2ReadOnly
  $('pick').disabled = disableV1Tools
  $('size').disabled = disableV1Tools
  $('edit').disabled = disableV1Tools
  $('bundle').disabled = disableV1Tools
  $('play').disabled = switching || v2ReadOnly
  for (const b of document.querySelectorAll('#tools button, #objects button, #custom button')) {
    b.disabled = disableV1Tools
  }

  $('cardOpen').hidden = !isV2()
  $('cardOpen').disabled = inPlay || switching || !session.state.projectId || snap.saveInFlight || !currentDoc().characters?.length
  if ($('charPackOpen')) {
    $('charPackOpen').hidden = !isV2()
    $('charPackOpen').disabled = inPlay || switching || !session.state.projectId || snap.saveInFlight || !currentDoc().characters?.length
  }
  if ($('sourceToCardBtn')) {
    $('sourceToCardBtn').hidden = !currentDoc().characters?.length
  }
  if ($('timelineOpen')) {
    $('timelineOpen').hidden = !isV2()
    $('timelineOpen').disabled = inPlay || switching || !session.state.projectId || snap.saveInFlight
  }
  if ($('releaseWizardOpenBtn')) {
    $('releaseWizardOpenBtn').hidden = !isV2()
    $('releaseWizardOpenBtn').disabled = inPlay || switching || !session.state.projectId || snap.saveInFlight
  }
  releaseWizardPanel.notifyEditorStateChanged()
  $('sourceOpen').hidden = !isV2()
  $('sourceOpen').disabled = inPlay || switching || !session.state.projectId || snap.saveInFlight
  $('scanOpen').hidden = !isV2()
  $('scanOpen').disabled = inPlay || switching || !session.state.projectId || snap.saveInFlight
  if ($('libImportBtn')) $('libImportBtn').disabled = inPlay || switching || !session.state.projectId
  if ($('libImportKind')) $('libImportKind').disabled = inPlay || switching
  if ($('libSearch')) $('libSearch').disabled = inPlay || switching
  if ($('libFilterKind')) $('libFilterKind').disabled = inPlay || switching
  if ($('libTrashBtn')) $('libTrashBtn').disabled = inPlay || switching || !isV2()
  if ($('libExportPackBtn')) $('libExportPackBtn').disabled = inPlay || switching || !isV2()
  if ($('assetSaveMetaBtn')) $('assetSaveMetaBtn').disabled = inPlay || switching || !selectedAssetId
  if ($('assetSliceBtn')) $('assetSliceBtn').disabled = inPlay || switching || !selectedAssetId || !isV2()
  if ($('assetPixelEditBtn')) $('assetPixelEditBtn').disabled = inPlay || switching || !selectedAssetId || !isV2()
  if ($('assetWalkAnimBtn')) $('assetWalkAnimBtn').disabled = inPlay || switching || !selectedAssetId || !isV2()
  if ($('assetRefsBtn')) $('assetRefsBtn').disabled = inPlay || switching || !selectedAssetId || !isV2()
  if ($('assetDownloadBtn')) $('assetDownloadBtn').disabled = inPlay || switching || !selectedAssetId
  if ($('assetRemoveBtn')) $('assetRemoveBtn').disabled = inPlay || switching || !selectedAssetId

  const hasV2Map = isV2() && Boolean(getActiveV2Map(currentDoc()))
  if ($('v2MapSelect')) $('v2MapSelect').disabled = inPlay || switching || !hasV2Map
  $('tiledOpen').disabled = inPlay || switching || !isV2() || snap.saveInFlight
  $('mapExportMenu').hidden = !hasV2Map
  if ($('v2MapNewBtn')) $('v2MapNewBtn').disabled = inPlay || switching || !isV2()
  if ($('v2MapDupBtn')) $('v2MapDupBtn').disabled = inPlay || switching || !hasV2Map
  if ($('v2MapRenameBtn')) $('v2MapRenameBtn').disabled = inPlay || switching || !hasV2Map
  if ($('v2MapResizeBtn')) $('v2MapResizeBtn').disabled = inPlay || switching || !hasV2Map
  if ($('v2MapDeleteBtn')) $('v2MapDeleteBtn').disabled = inPlay || switching || !hasV2Map
  if ($('v2LayerAddBtn')) $('v2LayerAddBtn').disabled = inPlay || switching || !hasV2Map
  if ($('vpZoomOut')) $('vpZoomOut').disabled = inPlay || switching || !hasV2Map
  if ($('vpZoomIn')) $('vpZoomIn').disabled = inPlay || switching || !hasV2Map
  if ($('vpZoomSelect')) $('vpZoomSelect').disabled = inPlay || switching || !hasV2Map
  if ($('vpFit')) $('vpFit').disabled = inPlay || switching || !hasV2Map

  const fields = getEditableFieldsFromDoc(currentDoc())
  $('name').disabled = inPlay || switching
  $('actor').disabled = inPlay || switching
  $('line').disabled = inPlay || switching
  $('actor').readOnly = !fields.actorEditable
  $('line').readOnly = !fields.lineEditable

  const notice = $('v2Notice')
  if (notice) {
    if (v2ReadOnly) {
      notice.hidden = false
      notice.textContent = describeV2ReadOnlySummary(currentDoc()) + (loadWarning ? ` · 警告：${loadWarning}` : '')
    } else if (loadWarning) {
      notice.hidden = false
      notice.textContent = `警告：${loadWarning}`
    } else {
      notice.hidden = true
      notice.textContent = ''
    }
  }
}

function draw() {
  const doc = currentDoc()
  if (doc?.format === 2) {
    drawV2ReadOnlyPreview(doc)
    updateControls()
    return
  }
  delete map.dataset.assetsReady
  map.classList.remove('v2-viewport-canvas', 'is-pan-ready', 'is-panning')
  if ($('v2ViewportBar')) $('v2ViewportBar').hidden = true
  if (map.width !== 640) map.width = 640
  if (map.height !== 448) map.height = 448
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.imageSmoothingEnabled = false
  if ($('mapDim')) $('mapDim').textContent = `${W} × ${H}`
  doc.cells.forEach((n, i) => {
    ctx.save()
    ctx.translate((i % W) * 32, Math.floor(i / W) * 32)
    tile(ctx, n, i)
    if (i === doc.npc) tile(ctx, 7)
    if (i === (player ?? doc.start)) tile(ctx, 6)
    if (player === null && $('grid').checked) {
      ctx.strokeStyle = '#122e3733'
      ctx.strokeRect(0.5, 0.5, 32, 32)
    }
    ctx.restore()
  })
  updateControls()
}

const names = ['草地', '小径', '河水', '松树', '木桥', '野花', '出生点', '角色']
names.forEach((s, n) => {
  const b = document.createElement('button')
  const c = document.createElement('canvas')
  c.width = c.height = 32
  tile(c.getContext('2d'), n)
  b.append(c, s)
  if (n < 6) { b.dataset.toolKind = 'tile'; b.dataset.tile = String(n) }
  else b.dataset.toolKind = n === 6 ? 'spawn' : 'npc'
  $(n < 6 ? 'tools' : 'objects').append(b)
  b.onclick = () => choose(n)
})

function syncActiveTool() {
  document.querySelectorAll('#tools button,#objects button,#custom button').forEach(b => {
    const active = b.dataset.toolKind === tool.kind && (tool.kind !== 'tile' || Number(b.dataset.tile) === tool.tile)
    b.classList.toggle('active', active)
  })
}

function toolLabel(t) {
  if (t.kind === 'spawn') return names[6]
  if (t.kind === 'npc') return names[7]
  return names[t.tile] ?? ('图块 ' + t.tile)
}

function choose(input) {
  if (!isV1()) return false
  const next = resolveTool(input, currentDoc().tiles.length)
  if (!next) { if (player === null) hint('无效工具，已拒绝切换'); return false }
  tool = next
  syncActiveTool()
  if (player === null) hint('当前工具 · ' + toolLabel(tool))
  return true
}
choose(1)

function palette() {
  const el = $('custom')
  el.replaceChildren()
  if (!isV1()) {
    syncActiveTool()
    return
  }
  const doc = currentDoc()
  doc.tiles.forEach((src, i) => {
    let img = images.get(src)
    if (!img) { img = new Image(); images.set(src, img); img.onload = draw; img.src = src }
    const b = document.createElement('button')
    b.title = '图块 ' + (i + 8)
    b.dataset.toolKind = 'tile'
    b.dataset.tile = String(i + 8)
    b.append(img.cloneNode())
    b.onclick = () => choose({ kind: 'tile', tile: i + 8 })
    el.append(b)
  })
  if (tool.kind === 'tile' && !isValidTile(tool.tile, doc.tiles.length)) choose(1)
  else syncActiveTool()
}

function setLibReport(text, hasError = false) {
  libReportState = { text: text || '', hasError: Boolean(hasError) }
  const box = $('libReport')
  if (!box) return
  if (!libReportState.text) {
    box.hidden = true
    box.textContent = ''
    box.classList.remove('has-error')
    return
  }
  box.hidden = false
  box.textContent = libReportState.text
  box.classList.toggle('has-error', libReportState.hasError)
}

function renderAssetInspector() {
  const panel = $('assetInspector')
  if (!panel) return
  const doc = currentDoc()
  const assets = doc?.format === 2 && Array.isArray(doc.assets) ? doc.assets : []
  const asset = assets.find(a => a.id === selectedAssetId) || null
  if (!asset) {
    selectedAssetId = null
    panel.hidden = true
    return
  }
  panel.hidden = false
  $('assetNameInput').value = asset.name ?? ''
  const kindSel = $('assetKindInput')
  if (kindSel) {
    const hasOption = Array.from(kindSel.options).some(o => o.value === asset.kind)
    if (!hasOption && asset.kind) {
      kindSel.append(new Option(getCategoryLabel(asset.kind), asset.kind))
    }
    kindSel.value = asset.kind || 'tile'
  }
  $('assetTagsInput').value = Array.isArray(asset.tags) ? asset.tags.join(', ') : ''

  const dl = $('assetMetaInfo')
  dl.replaceChildren()
  const rows = [
    ['ID', asset.id],
    ['尺寸', `${asset.width} × ${asset.height} px`],
    ['透明通道', asset.hasAlpha === false ? '无透明通道' : (asset.hasAlpha === true ? `含透明通道（${asset.alphaMode || 'alpha'}）` : '未知')],
    ['来源路径', asset.source || '—'],
    ['原始摘要', asset.sourceHash || '—']
  ]
  if (asset.currentHash && asset.currentHash !== asset.sourceHash) {
    rows.push(['当前摘要', asset.currentHash])
  }
  if (asset.derivedFrom) {
    rows.push(['派生来源', asset.derivedFrom])
  }
  if (Number.isInteger(asset.byteSize)) {
    rows.splice(3, 0, ['原件大小', formatByteSize(asset.byteSize)])
  }
  if (Array.isArray(asset.frames) && asset.frames.length > 0) {
    const transCount = asset.frames.filter(f => f.transparent).length
    const gridInfo = asset.sliceConfig ? `${asset.sliceConfig.cols}×${asset.sliceConfig.rows} · ` : ''
    rows.push(['图集切片', `${gridInfo}共 ${asset.frames.length} 格（透明占号 ${transCount} 格）`])
    const walkInfo = readWalkAnimationFromAsset(asset)
    if (asset.animation || walkInfo.presentDirections.length > 0) {
      const dirText = walkInfo.presentDirections.length > 0 ? walkInfo.presentDirections.join('/') : '无方向'
      const missText = walkInfo.missingDirections.length > 0 ? ` · 缺 ${walkInfo.missingDirections.join('/')}` : ''
      rows.push(['行走动画', `${dirText}${missText} · ${walkInfo.loop ? '循环' : '单次'}`])
    }
  }
  const refReport = collectAssetReferences(doc, asset.id)
  if (refReport.totalCount === 0) {
    rows.push(['引用情况', '未被地图 / 角色 / 基准引用（可移入回收站）'])
  } else {
    rows.push([
      '引用情况',
      `被引用 ${refReport.totalCount} 处（地图 ${refReport.byCategory.map} / 角色 ${refReport.byCategory.character} / 基准 ${refReport.byCategory.baseline}）`
    ])
  }
  for (const [label, value] of rows) {
    const dt = document.createElement('dt')
    dt.textContent = label
    const dd = document.createElement('dd')
    dd.textContent = String(value)
    dl.append(dt, dd)
  }
}

function renderAssetLibrary() {
  const listEl = $('assetList')
  if (!listEl) return
  const doc = currentDoc()
  const allAssets = doc?.format === 2 && Array.isArray(doc.assets) ? doc.assets : []
  if ($('libCount')) $('libCount').textContent = String(allAssets.length)
  if ($('libTrashBtn')) {
    const trashCount = doc?.format === 2 ? listTrashedAssets(doc).length : 0
    $('libTrashBtn').textContent = `回收站 (${trashCount})`
  }

  if (selectedAssetId && !allAssets.some(a => a.id === selectedAssetId)) {
    selectedAssetId = null
  }

  const query = $('libSearch')?.value || ''
  const kind = $('libFilterKind')?.value || 'all'
  const filtered = filterAssets(allAssets, { query, kind })

  listEl.replaceChildren()
  if (!allAssets.length) {
    const empty = document.createElement('div')
    empty.className = 'asset-empty'
    empty.textContent = doc?.format === 2
      ? '暂无 PNG 素材，点击上方按钮可多选导入原件。'
      : '导入 PNG 原件后将自动以 v2 格式保存原件字节。'
    listEl.append(empty)
    renderAssetInspector()
    return
  }

  if (!filtered.length) {
    const empty = document.createElement('div')
    empty.className = 'asset-empty'
    empty.textContent = '没有匹配当前搜索或分类的素材。'
    listEl.append(empty)
    renderAssetInspector()
    return
  }

  const projectId = session.state.projectId
  for (const asset of filtered) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'asset-item' + (asset.id === selectedAssetId ? ' active' : '')
    btn.dataset.assetId = asset.id
    btn.dataset.sourceHash = asset.sourceHash
    btn.dataset.assetKind = asset.kind

    const thumb = document.createElement('img')
    thumb.className = 'asset-thumb'
    thumb.alt = asset.name
    if (projectId && asset.currentHash) {
      thumb.src = `/projects/${encodeURIComponent(projectId)}/objects/${asset.currentHash}`
    }

    const body = document.createElement('span')
    body.className = 'asset-item-body'

    const title = document.createElement('span')
    title.className = 'asset-item-name'
    title.textContent = asset.name

    const sub = document.createElement('span')
    sub.className = 'asset-item-sub'
    const alphaLabel = asset.hasAlpha === false ? '不透明' : 'Alpha'
    const sourceText = asset.source ? ` · ${asset.source}` : ''
    sub.textContent = `${getCategoryLabel(asset.kind)} · ${asset.width}×${asset.height} · ${alphaLabel}${sourceText} · #${asset.sourceHash.slice(0, 8)}`

    body.append(title, sub)
    btn.append(thumb, body)
    btn.onclick = () => {
      if (pixelEditor.doc) closePixelEditor()
      selectedAssetId = asset.id
      renderAssetLibrary()
      updateControls()
    }
    listEl.append(btn)
  }

  renderAssetInspector()
}

function render() {
  scene.stop()
  palette()
  renderAssetLibrary()
  renderMapWorkbench()
  const fields = getEditableFieldsFromDoc(currentDoc())
  $('name').value = fields.name
  $('actor').value = fields.actor
  $('line').value = fields.line
  draw()
}

function markDirtyStatus() {
  say('有未保存修改')
  draw()
}

function record(before, after = null) {
  session.recordMutation(before, after)
  markDirtyStatus()
}

for (const k of ['name', 'actor', 'line']) {
  $(k).oninput = () => {
    if (player !== null || switching) return
    if (isV2()) mapTools.cancel()
    const before = structuredClone(currentDoc())
    const next = applyEditableField(before, k, $(k).value)
    record(before, next)
  }
}

$('undo').onclick = () => {
  if (player !== null || stroke || switching) return
  if (!session.undo()) return
  render()
  markDirtyStatus()
}

$('redo').onclick = () => {
  if (player !== null || stroke || switching) return
  if (!session.redo()) return
  render()
  markDirtyStatus()
}

$('grid').onchange = draw

function index(e) {
  const r = map.getBoundingClientRect()
  const x = Math.floor(W * (e.clientX - r.left) / r.width)
  const y = Math.floor(H * (e.clientY - r.top) / r.height)
  return x < 0 || x >= W || y < 0 || y >= H ? -1 : y * W + x
}

function paint(e) {
  if (!stroke || !isV1()) return
  const i = index(e)
  if (i < 0) return
  if (applyTool(currentDoc(), tool, i)) draw()
}

function finishStroke() {
  if (!stroke) return
  const before = stroke
  stroke = null
  if (JSON.stringify(before) !== JSON.stringify(currentDoc())) record(before)
}

function endV2PanDrag() {
  if (!v2PanDrag) return
  v2PanDrag = null
  map.classList.remove('is-panning')
}

map.oncontextmenu = e => e.preventDefault()
map.onpointerdown = e => {
  if (player !== null || switching) return
  if (isV2()) {
    const activeMap = getActiveV2Map(currentDoc())
    if (!activeMap) return
    if ((v2SpaceDown && e.button === 0) || e.button === 1) {
      e.preventDefault()
      map.setPointerCapture(e.pointerId)
      v2PanDrag = { pointerId: e.pointerId, lastClientX: e.clientX, lastClientY: e.clientY }
      map.classList.add('is-panning')
      return
    }
    const pick = clientToTile(v2Viewport, activeMap, e.clientX, e.clientY, map.getBoundingClientRect())
    v2HoverTile = pick
    v2PickedTile = pick
    scene.stop()
    scene.pick(pick)
    if (mapTools.start(e, pick)) {
      draw()
      return
    }
    draw()
    if (pick) {
      hint(`已拾取格 (${pick.x}, ${pick.y}) · 索引 ${pick.index}`)
    } else {
      hint('画布外或地图范围外 · 无目标')
    }
    return
  }
  if (stroke || !isV1()) return
  if (e.button === 2) { const i = index(e); if (i >= 0) choose(currentDoc().cells[i]); return }
  if (e.button !== 0) return
  map.setPointerCapture(e.pointerId)
  stroke = structuredClone(currentDoc())
  paint(e)
}
map.onpointermove = e => {
  if (isV2()) {
    if (player !== null || switching) return
    const activeMap = getActiveV2Map(currentDoc())
    if (!activeMap) return
    if (v2PanDrag && e.pointerId === v2PanDrag.pointerId) {
      const dx = e.clientX - v2PanDrag.lastClientX
      const dy = e.clientY - v2PanDrag.lastClientY
      v2PanDrag.lastClientX = e.clientX
      v2PanDrag.lastClientY = e.clientY
      v2Viewport = panViewport(v2Viewport, dx, dy)
      draw()
      return
    }
    const nextHover = clientToTile(v2Viewport, activeMap, e.clientX, e.clientY, map.getBoundingClientRect())
    const prevKey = v2HoverTile ? `${v2HoverTile.x},${v2HoverTile.y}` : ''
    const nextKey = nextHover ? `${nextHover.x},${nextHover.y}` : ''
    mapTools.move(e, nextHover)
    v2HoverTile = nextHover
    if (prevKey !== nextKey) {
      draw()
    } else {
      syncV2ViewportToolbar()
    }
    return
  }
  paint(e)
}
map.onpointerup = e => {
  if (isV2() && !v2PanDrag) {
    const active = getActiveV2Map(currentDoc())
    if (active) mapTools.finish(e, clientToTile(v2Viewport, active, e.clientX, e.clientY, map.getBoundingClientRect()))
    return
  }
  if (v2PanDrag && e.pointerId === v2PanDrag.pointerId) {
    endV2PanDrag()
    return
  }
  finishStroke()
}
function cancelMapGesture() {
  mapTools.cancel()
  if (isV2()) draw()
}
window.addEventListener('blur', cancelMapGesture)
map.onpointercancel = () => {
  cancelMapGesture()
  if (v2PanDrag) {
    endV2PanDrag()
    return
  }
  if (!stroke) return
  session.state.doc = stroke
  stroke = null
  draw()
}
map.onlostpointercapture = () => {
  cancelMapGesture()
  if (v2PanDrag) {
    endV2PanDrag()
    return
  }
  finishStroke()
}
map.addEventListener('pointerleave', () => {
  if (!isV2() || v2PanDrag) return
  if (v2HoverTile !== null) {
    v2HoverTile = null
    draw()
  }
})
map.addEventListener('wheel', e => {
  if (!isV2() || player !== null || switching) return
  const activeMap = getActiveV2Map(currentDoc())
  if (!activeMap) return
  e.preventDefault()
  const rect = map.getBoundingClientRect()
  const focusCssX = e.clientX - rect.left
  const focusCssY = e.clientY - rect.top
  const factor = e.deltaY < 0 ? 1.25 : (1 / 1.25)
  v2Viewport = zoomViewportAt(v2Viewport, v2Viewport.zoom * factor, focusCssX, focusCssY)
  v2HoverTile = clientToTile(v2Viewport, activeMap, e.clientX, e.clientY, rect)
  draw()
}, { passive: false })

function formatApiError(err) {
  if (err instanceof TypeError) return '网络断开或服务不可达，请重试保存'
  return err?.message || '请求失败'
}

async function api(body, signal) {
  const init = body
    ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal }
    : { signal }
  const r = await fetch('/projects', init)
  const data = await r.json()
  if (!r.ok) throw Error(typeof data === 'string' ? data : (data?.message || '请求失败'))
  return data
}

function options(el, list) {
  el.replaceChildren(...list.map(([label, v]) => new Option(label, v)))
}

function syncHistorySelect(versions, damagedVersions = []) {
  const damagedSet = new Set(damagedVersions || [])
  options($('history'), versions.map(v => ['版本 ' + v + (damagedSet.has(v) ? '（损坏）' : ''), v]))
}

async function refreshProjectList(selectedId, signal) {
  const list = await api(undefined, signal)
  options($('projects'), list.map(p => [p.name, p.id]))
  if (selectedId) $('projects').value = selectedId
  return list
}

async function openLoadedProject(result) {
  if (stroke) {
    stroke = null
  }
  if (player !== null) {
    player = null
    $('play').textContent = '▶ 试玩'
  }
  loadWarning = result?.incomplete && result?.warning ? result.warning : ''
  selectedAssetId = null
  scanner.reset()
  sourcePanel.close()
  cardPanel.close()
  charPackPanel.close()
  timelinePanel.close()
  timelineReleasePanel.close()
  releaseWizardPanel.resetForProjectSwitch()
  mapEvidenceReader.close()
  cancelImpactDialog()
  tiled.reset()
  baselines.reset()
  scene.reset()
  mapTools.reset()
  selectedMapId = null
  selectedLayerId = null
  v2ViewportMapKey = null
  v2HoverTile = null
  v2PickedTile = null
  v2SpaceDown = false
  v2PanDrag = null
  map.classList.remove('is-pan-ready', 'is-panning')
  closeSliceDialog()
  closePixelEditor()
  closeWalkAnimDialog()
  closeAssetRefDialog()
  closeAssetTrashDialog()
  closeAssetPackDialog()
  closeAllMapDialogs()
  setLibReport('')
  if ($('libSearch')) $('libSearch').value = ''
  if ($('libFilterKind')) $('libFilterKind').value = 'all'
  const snap = session.openProject(result)
  charPackPanel.captureBaselineIfNeeded(snap.projectId, currentDoc())
  if (snap.projectId && !Array.from($('projects').options).some(o => o.value === snap.projectId)) {
    $('projects').append(new Option(currentDoc()?.name || snap.projectId, snap.projectId))
  }
  if (snap.projectId) $('projects').value = snap.projectId
  syncHistorySelect(snap.versions, snap.damagedVersions)
  render()
  if (isV1()) choose(1)
  else hint(describeV2ReadOnlySummary(currentDoc()))
  if (loadWarning) {
    say('已载入 · v' + snap.rev + '（' + loadWarning + '）')
  } else {
    say('已保存 · v' + snap.rev)
  }
  try {
    await refreshProjectList(snap.projectId)
  } catch (err) {
    if (session.state.projectId === snap.projectId) {
      say('已保存 · v' + snap.rev + '（列表刷新失败：' + formatApiError(err) + '）')
    }
  }
}

async function saveCurrentProject() {
  if (session.state.saveInFlight || player !== null || stroke || switching) return false
  const checked = validateAnyProjectDoc(currentDoc())
  if (!checked.ok) {
    say('未保存 · ' + checked.reason)
    return false
  }

  const saveJob = session.beginSave()
  updateControls()
  const runSave = (async () => {
    try {
      const res = await api(saveJob.payload, saveJob.signal)
      const outcome = session.completeSave(saveJob.token, res)
      if (!outcome.applied) return false

      syncHistorySelect(outcome.versions, outcome.damagedVersions)
      updateControls()
      let listError = null
      try {
        await refreshProjectList(session.state.projectId)
      } catch (err) {
        listError = err
      }

      // Re-check project identity after list refresh
      if (session.state.projectId !== res.id) return false
      if (session.isDirty()) {
        say('已保存 v' + outcome.rev + '，仍有未保存修改')
      } else if (listError) {
        say('已保存 · v' + outcome.rev + '（列表刷新失败：' + formatApiError(listError) + '）')
      } else {
        say('已保存 · v' + outcome.rev)
      }
      return true
    } catch (err) {
      session.failSave(saveJob.token)
      updateControls()
      if (saveJob.signal.aborted) return false
      say('未保存 · ' + formatApiError(err))
      return false
    } finally {
      if (inFlightSavePromise === runSave) inFlightSavePromise = null
    }
  })()
  inFlightSavePromise = runSave
  return runSave
}

function askSwitchAction(actionLabel) {
  return new Promise(resolve => {
    const dlg = $('switchDialog')
    $('switchMsg').textContent = `当前工程有未保存修改，${actionLabel}前请选择处理方式：`
    let settled = false
    const finish = choice => {
      if (settled) return
      settled = true
      $('switchSave').onclick = null
      $('switchDiscard').onclick = null
      $('switchCancel').onclick = null
      dlg.oncancel = null
      if (dlg.open) dlg.close()
      resolve(choice)
    }
    $('switchSave').onclick = () => finish('save')
    $('switchDiscard').onclick = () => finish('discard')
    $('switchCancel').onclick = () => finish('cancel')
    dlg.oncancel = e => { e.preventDefault(); finish('cancel') }
    dlg.showModal()
  })
}

async function guardUnsavedChanges(actionLabel) {
  if (!session.state.projectId || !session.isDirty()) return true
  const choice = await askSwitchAction(actionLabel)
  if (choice === 'cancel') return false
  if (choice === 'discard') return true
  if (inFlightSavePromise) await inFlightSavePromise
  if (!session.isDirty()) return true
  const ok = await saveCurrentProject()
  return ok && !session.isDirty()
}

async function runProjectTransition(actionLabel, fn) {
  if (player !== null || stroke || switching) return false
  if (!(await guardUnsavedChanges(actionLabel))) return false
  const mySwitch = ++switchSeq
  scanner.reset()
  sourcePanel.close()
  cardPanel.close()
  charPackPanel.close()
  timelinePanel.close()
  timelineReleasePanel.close()
  releaseWizardPanel.resetForProjectSwitch()
  mapEvidenceReader.close()
  cancelImpactDialog()
  tiled.reset()
  switching = true
  updateControls()
  try {
    const result = await fn()
    if (mySwitch !== switchSeq) return false
    switching = false
    if (result) await openLoadedProject(result)
    else updateControls()
    return true
  } catch (err) {
    if (mySwitch === switchSeq) {
      say(formatApiError(err))
    }
    return false
  } finally {
    if (mySwitch === switchSeq) {
      switching = false
      updateControls()
    }
  }
}

$('save').onclick = () => { saveCurrentProject() }

$('projects').onchange = e => {
  const targetId = e.target.value
  e.target.value = session.state.projectId ?? ''
  if (!targetId || targetId === session.state.projectId) return
  runProjectTransition('切换工程', () => api({ id: targetId, read: true }))
}

$('restore').onclick = async () => {
  if (player !== null || stroke || switching) return
  const targetRev = Number($('history').value)
  if (!Number.isInteger(targetRev) || targetRev < 1) return
  const job = session.beginJob('restore')
  try {
    const old = await api({ id: session.state.projectId, read: targetRev }, job.signal)
    if (!session.canApplyJob(job.token)) return
    const checked = validateAnyProjectDoc(old.data)
    if (!checked.ok) throw Error('版本不可用：' + checked.reason)
    const before = structuredClone(currentDoc())
    session.replaceDocWithoutHistoryReset(before, old.data)
    render()
    say('已载入历史 v' + (old.loadedRev ?? targetRev) + ' 为草稿（待保存）')
  } catch (err) {
    if (session.canApplyJob(job.token)) say(formatApiError(err))
  } finally {
    session.endJob(job.token)
  }
}

$('add').onclick = () => {
  if (player !== null || switching) return
  $('dialog').showModal()
}
$('cancel').onclick = () => $('dialog').close()
$('form').onsubmit = e => {
  e.preventDefault()
  const title = $('title').value
  const demo = $('demo').checked
  const asV2 = Boolean($('newV2')?.checked)
  $('dialog').close()
  const nextDoc = asV2 ? createEmptyDocumentV2(title.trim() || '未命名工程') : create(title, demo)
  runProjectTransition('新建工程', () => api({ rev: 0, data: nextDoc }))
}

function download(blob, name) {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 5000)
}

$('exportBtn').onclick = () => {
  try {
    assertResolvedSheets(currentDoc())
    download(new Blob([JSON.stringify(currentDoc())]), 'project.json')
  } catch (error) {
    say('工程导出失败 · ' + formatApiError(error))
  }
}
$('importBtn').onclick = () => { if (player === null && !switching) $('file').click() }
$('file').onchange = async e => {
  const f = e.target.files[0]
  e.target.value = ''
  if (!f) return
  let parsed
  try {
    parsed = JSON.parse(await f.text())
  } catch {
    say('导入失败：JSON 格式无效')
    return
  }
  const checked = validateAnyProjectDoc(parsed)
  if (!checked.ok) {
    say('导入失败：' + checked.reason)
    return
  }
  runProjectTransition('导入工程', () => api({ rev: 0, data: parsed }))
}

function askBackupRestoreConfirm(report) {
  return new Promise(resolve => {
    const dlg = $('backupRestoreDialog')
    renderBackupSummary($('backupSummary'), report)
    $('confirmBackupRestore').disabled = !report.canRestore
    let settled = false
    const finish = confirmed => {
      if (settled) return
      settled = true
      $('confirmBackupRestore').onclick = null
      $('cancelBackupRestore').onclick = null
      dlg.oncancel = null
      if (dlg.open) dlg.close()
      resolve(confirmed)
    }
    $('confirmBackupRestore').onclick = () => finish(true)
    $('cancelBackupRestore').onclick = () => finish(false)
    dlg.oncancel = e => { e.preventDefault(); finish(false) }
    dlg.showModal()
  })
}

function askBackupDraftAction(savedRev, saveInFlight) {
  return new Promise(resolve => {
    const dlg = $('backupDraftDialog')
    $('backupDraftMsg').textContent = saveInFlight
      ? `当前正在保存更新（已保存版本 v${savedRev}），且仍有未落盘修改。建议保存完成后备份最新草稿，或明确选择仅备份已保存旧版 v${savedRev}：`
      : `当前已保存版本为 v${savedRev}，您有未保存修改尚未写入新版本。请选择处理方式：`
    $('backupDraftOld').textContent = `仅备份已保存旧版 v${savedRev}`
    let settled = false
    const finish = choice => {
      if (settled) return
      settled = true
      $('backupDraftSave').onclick = null
      $('backupDraftOld').onclick = null
      $('backupDraftCancel').onclick = null
      dlg.oncancel = null
      if (dlg.open) dlg.close()
      resolve(choice)
    }
    $('backupDraftSave').onclick = () => finish('save')
    $('backupDraftOld').onclick = () => finish('old')
    $('backupDraftCancel').onclick = () => finish('cancel')
    dlg.oncancel = e => { e.preventDefault(); finish('cancel') }
    dlg.showModal()
  })
}

if ($('backupBtn')) {
  $('backupBtn').onclick = async () => {
    if (player !== null || switching || !session.state.projectId) return

    const hasDraft = session.isDirty() || session.state.saveInFlight || Boolean(inFlightSavePromise)
    let exportRev = session.state.rev
    let exportedOldOnly = false

    if (hasDraft) {
      const savedRevAtPrompt = session.state.rev
      const choice = await askBackupDraftAction(
        savedRevAtPrompt,
        session.state.saveInFlight || Boolean(inFlightSavePromise)
      )
      if (choice === 'cancel') return
      if (choice === 'old') {
        exportedOldOnly = true
        exportRev = savedRevAtPrompt
      } else {
        // Save-then-backup: wait for any in-flight save, save remaining draft, and abort on ANY failure or new edit
        if (inFlightSavePromise) {
          const prevOk = await inFlightSavePromise
          if (!prevOk) return
        }
        if (session.isDirty()) {
          const ok = await saveCurrentProject()
          if (!ok) {
            // saveCurrentProject already reported the conflict/write failure; never fall back to exporting the old version
            return
          }
        }
        if (session.isDirty() || session.state.saveInFlight) {
          say('保存期间产生了新修改，已中止备份；请保存最新草稿后再导出')
          return
        }
        exportRev = session.state.rev
      }
    }

    const job = session.beginJob('backup-export')
    const exportHashSet = new Set(collectDocumentHeldHashes(currentDoc(), 'export_task').map(e => e.sha256))
    activeExportJobs.set(job.token, exportHashSet)
    try {
      const { blob, filename, sourceRev, size } = await exportProjectBackupZip(session.state.projectId, {
        includeHistory: true,
        rev: exportRev,
        signal: job.signal
      })
      if (!session.canApplyJob(job.token)) return
      download(blob, filename)
      if (exportedOldOnly) {
        hint(`已单独导出已保存旧版 v${sourceRev} 备份 ZIP（不含未保存草稿，${size} B）`)
      } else {
        hint(`已导出已保存版本 v${sourceRev} 独立工程备份 ZIP（${size} B）`)
      }
    } catch (err) {
      if (session.canApplyJob(job.token)) say('备份导出失败：' + formatApiError(err))
    } finally {
      activeExportJobs.delete(job.token)
      session.endJob(job.token)
    }
  }
}

if ($('restoreBackupBtn') && $('backupFile')) {
  $('restoreBackupBtn').onclick = () => { if (player === null && !switching) $('backupFile').click() }
  $('backupFile').onchange = async e => {
    const f = e.target.files[0]
    e.target.value = ''
    if (!f || player !== null || switching) return
    let report
    try {
      report = await inspectProjectBackupZip(f)
    } catch (err) {
      say('备份校验失败：' + formatApiError(err))
      return
    }
    const confirmed = await askBackupRestoreConfirm(report)
    if (!confirmed || !report.canRestore) return
    await runProjectTransition('恢复备份工程', () => restoreProjectBackupZip(f))
  }
}

window.onbeforeunload = e => {
  if (session.isDirty()) {
    e.preventDefault()
    e.returnValue = true
  }
}

$('play').onclick = () => {
  if (!isV1() || switching) return
  const doc = currentDoc()
  player = player === null ? doc.start : null
  $('play').textContent = player === null ? '▶ 试玩' : '退出试玩'
  hint(player === null ? '编辑模式' : '方向键移动，靠近角色按空格对话')
  draw()
  $('play').blur()
}

window.onkeydown = e => {
  if (switching) return
  const activeTag = document.activeElement?.tagName
  const inTextField = activeTag === 'INPUT' || activeTag === 'TEXTAREA'

  if (player === null) {
    if ($('pixel')?.open) {
      if (!inTextField && e.ctrlKey && e.key.toLowerCase() === 'z') {
        e.preventDefault()
        if (e.shiftKey) $('pxRedo')?.click()
        else $('pxUndo')?.click()
        return
      }
      if (!inTextField && e.ctrlKey && e.key.toLowerCase() === 'y') {
        e.preventDefault()
        $('pxRedo')?.click()
        return
      }
      return
    }
    if (e.ctrlKey && e.key.toLowerCase() === 's') {
      e.preventDefault()
      $('save').click()
      return
    }
    // Keep text input native undo/redo separate from canvas undo/redo
    if (!inTextField && e.ctrlKey && e.key.toLowerCase() === 'z') {
      e.preventDefault()
      if (e.shiftKey) $('redo').click()
      else $('undo').click()
      return
    }
    if (!inTextField && e.ctrlKey && e.key.toLowerCase() === 'y') {
      e.preventDefault()
      $('redo').click()
      return
    }
    if (!inTextField && activeTag !== 'SELECT' && isV2() && e.code === 'Space' && !document.querySelector('dialog[open]')) {
      e.preventDefault()
      if (!v2SpaceDown) {
        v2SpaceDown = true
        map.classList.add('is-pan-ready')
      }
    }
    return
  }

  const doc = currentDoc()
  const delta = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -W, ArrowDown: W }[e.key]
  const near = i => Math.abs((i % W) - (player % W)) + Math.abs(Math.floor(i / W) - Math.floor(player / W)) === 1
  if (e.key === ' ') {
    e.preventDefault()
    hint(near(doc.npc) ? doc.actor + ' · ' + doc.line : '请走到角色旁边')
    return
  }
  if (delta) {
    e.preventDefault()
    const i = player + delta
    if (near(i) && walk(doc, i) && i !== doc.npc) {
      player = i
      draw()
      hint('方向键移动 · 空格互动')
    }
  }
}

function append(tiles) {
  if (!isV1()) throw Error('当前 v2 工程暂不支持直接写入旧自定义图块数组')
  const doc = currentDoc()
  if (tiles.length + doc.tiles.length > 256) throw Error('本版每个工程最多 256 个自定义图块')
  const before = structuredClone(doc)
  const n = 8 + doc.tiles.length
  doc.tiles.push(...tiles)
  record(before)
  palette()
  choose({ kind: 'tile', tile: n })
}

function canvas(w = 32, h = 32) {
  const c = document.createElement('canvas')
  c.width = w
  c.height = h
  return c
}

async function importAssetFile(f) {
  if (player !== null || switching) return
  if (!isV1()) {
    hint('当前为 v2 工程，请使用左侧「PNG 素材库」导入原件')
    return
  }
  const job = session.beginJob('asset-import')
  try {
    let source = f
    if (!/\.png$/i.test(f.name)) {
      const { decodeStardewXnb, rgbaToPngBlob } = await import('./decoder.js')
      if (!session.canApplyJob(job.token)) return
      const out = decodeStardewXnb(await f.arrayBuffer(), f.name)
      if (!session.canApplyJob(job.token)) return
      if (out.kind === 'unsupported') throw Error(out.reason)
      if (out.kind === 'map') {
        download(new Blob([JSON.stringify(out.map)]), 'map.decoded.json')
        hint('已导出地图解析 JSON，未合并到当前场景')
        return
      }
      source = await rgbaToPngBlob(out.width, out.height, out.rgba)
      if (!session.canApplyJob(job.token)) return
      download(source, 'texture.png')
    } else {
      const rawBytes = new Uint8Array(await f.arrayBuffer())
      if (!session.canApplyJob(job.token)) return
      const checkedPng = inspectPngBytes(rawBytes)
      if (!checkedPng.ok) throw Error(checkedPng.reason)
      source = new Blob([rawBytes], { type: 'image/png' })
    }

    const n = Number($('size').value)
    const img = await createImageBitmap(source)
    try {
      // Gate 1: check token right after async decode/preview ready
      if (!session.canApplyJob(job.token)) return
      const doc = currentDoc()
      if (img.width % n || img.height % n) throw Error('图像尺寸须为所选格宽的整数倍')
      if ((img.width * img.height) / n / n + doc.tiles.length > 256) throw Error('超出 256 格容量，请分割图集')
      const tiles = []
      for (let y = 0; y < img.height; y += n) {
        for (let x = 0; x < img.width; x += n) {
          // Preserve original slice dimensions n×n without forced 32×32 rescaling
          const c = canvas(n, n)
          const g = c.getContext('2d')
          g.imageSmoothingEnabled = false
          g.drawImage(img, x, y, n, n, 0, 0, n, n)
          tiles.push(c.toDataURL('image/png'))
        }
      }
      // Gate 2: check token again immediately before mutating current project state
      if (!session.canApplyJob(job.token)) return
      append(tiles)
    } finally {
      img.close()
    }
  } catch (err) {
    if (session.canApplyJob(job.token)) say(formatApiError(err))
  } finally {
    session.endJob(job.token)
  }
}

async function importLibraryPngFiles(fileList) {
  if (player !== null || switching || !session.state.projectId) return
  const files = Array.from(fileList || [])
  if (!files.length) return

  const job = session.beginJob('asset-library-import')
  try {
    const baseDoc = currentDoc()
    const existingHashes = baseDoc?.format === 2 && Array.isArray(baseDoc.assets)
      ? baseDoc.assets.flatMap(a => [a.sourceHash, a.currentHash]).filter(Boolean)
      : []
    const importKind = $('libImportKind')?.value || 'tile'
    const prepared = await preparePngAssetImport(files, {
      kind: importKind,
      existingHashes
    })
    if (!session.canApplyJob(job.token)) return

    const failLines = prepared.failed.map(f => `${f.name}：${f.reason}`)
    const summaryText = `导入结果：成功 ${prepared.succeeded.length} 件，失败 ${prepared.failed.length} 件`
      + (failLines.length ? `\n${failLines.join('\n')}` : '')

    if (prepared.succeeded.length === 0) {
      setLibReport(summaryText, true)
      say(`PNG 导入失败（0 成功，${prepared.failed.length} 失败）`)
      return
    }

    const uploadMap = new Map(prepared.objects)
    let targetDoc = baseDoc
    if (baseDoc.format === 1) {
      const migrated = migrateV1(baseDoc)
      if (!migrated.ok) {
        throw Error('当前 v1 工程迁移至 v2 失败，无法写入 PNG 素材库')
      }
      for (const [sha, bytes] of migrated.objects.entries()) {
        if (!uploadMap.has(sha)) uploadMap.set(sha, bytes)
      }
      targetDoc = migrated.document
    }

    await uploadProjectObjects(session.state.projectId, uploadMap, { signal: job.signal })
    if (!session.canApplyJob(job.token)) return

    const before = structuredClone(currentDoc())
    const nextDoc = appendAssetsToDoc(targetDoc, prepared.assets)
    selectedAssetId = prepared.assets[0].id
    record(before, nextDoc)
    render()
    setLibReport(summaryText, prepared.failed.length > 0)
    const reusedSuffix = prepared.reusedHashes.length ? `（复用已有原件 ${prepared.reusedHashes.length} 项）` : ''
    hint(`PNG 素材库导入完成：成功 ${prepared.succeeded.length} 件，失败 ${prepared.failed.length} 件${reusedSuffix}`)
  } catch (err) {
    if (session.canApplyJob(job.token)) {
      const msg = formatApiError(err)
      setLibReport(`PNG 导入异常：${msg}`, true)
      say('PNG 导入失败：' + msg)
    }
  } finally {
    session.endJob(job.token)
  }
}

if ($('libImportBtn') && $('libFiles')) {
  $('libImportBtn').onclick = () => {
    if (player === null && !switching && session.state.projectId) $('libFiles').click()
  }
  $('libFiles').onchange = e => {
    const files = Array.from(e.target.files || [])
    e.target.value = ''
    if (files.length) importLibraryPngFiles(files)
  }
}

if ($('libSearch')) {
  $('libSearch').oninput = () => renderAssetLibrary()
}
if ($('libFilterKind')) {
  $('libFilterKind').onchange = () => renderAssetLibrary()
}

function applySelectedAssetMetadata() {
  if (player !== null || switching || !selectedAssetId || !isV2()) return
  const before = structuredClone(currentDoc())
  const updated = updateAssetMetadata(before, selectedAssetId, {
    name: $('assetNameInput')?.value ?? '',
    kind: $('assetKindInput')?.value ?? 'tile',
    tags: $('assetTagsInput')?.value ?? ''
  })
  if (!updated.ok) {
    say(updated.reason)
    return
  }
  record(before, updated.doc)
  render()
  hint(`已更新素材「${updated.asset.name}」属性（分类：${getCategoryLabel(updated.asset.kind)}）`)
}

if ($('assetSaveMetaBtn')) {
  $('assetSaveMetaBtn').onclick = applySelectedAssetMetadata
}
for (const inputId of ['assetNameInput', 'assetTagsInput']) {
  if ($(inputId)) {
    $(inputId).onkeydown = e => {
      if (e.key === 'Enter') {
        e.preventDefault()
        applySelectedAssetMetadata()
      }
    }
  }
}

if ($('assetDownloadBtn')) {
  $('assetDownloadBtn').onclick = async () => {
    if (player !== null || switching || !selectedAssetId || !isV2() || !session.state.projectId) return
    const asset = (currentDoc().assets || []).find(a => a.id === selectedAssetId)
    if (!asset) return
    const job = session.beginJob('asset-download')
    try {
      const bytes = await fetchProjectAssetBytes(session.state.projectId, asset.sourceHash, { signal: job.signal })
      if (!session.canApplyJob(job.token)) return
      const filename = /\.png$/i.test(asset.name) ? asset.name : `${asset.name}.png`
      download(new Blob([bytes], { type: 'image/png' }), filename)
      hint(`已导出原件 PNG：${filename}（${bytes.byteLength} B）`)
    } catch (err) {
      if (session.canApplyJob(job.token)) say(formatApiError(err))
    } finally {
      session.endJob(job.token)
    }
  }
}

if ($('assetRemoveBtn')) {
  $('assetRemoveBtn').onclick = () => {
    if (player !== null || switching || !selectedAssetId || !isV2()) return
    const before = structuredClone(currentDoc())
    const moved = moveAssetToTrash(before, selectedAssetId)
    if (!moved.ok) {
      say(moved.reason)
      setLibReport(moved.reason, true)
      return
    }
    selectedAssetId = null
    setLibReport('')
    record(before, moved.doc)
    render()
    hint(`已移入可还原回收站「${moved.trashed.name}」（原件字节保持不变，可从回收站或历史版本恢复）`)
  }
}

// Non-destructive Atlas Slicer (P02)
let sliceState = {
  assetId: null,
  bitmap: null,
  rgba: null,
  width: 0,
  height: 0,
  scale: 1,
  plan: null,
  page: 1,
  selection: [],
  dragStart: null,
  dragCurrent: null,
  jobToken: null
}

function closeSliceDialog() {
  if (sliceState.bitmap) {
    try { sliceState.bitmap.close() } catch { /* ignore */ }
  }
  if (sliceState.jobToken) {
    session.endJob(sliceState.jobToken)
  }
  sliceState = {
    assetId: null,
    bitmap: null,
    rgba: null,
    width: 0,
    height: 0,
    scale: 1,
    plan: null,
    page: 1,
    selection: [],
    dragStart: null,
    dragCurrent: null,
    jobToken: null
  }
  if ($('sliceRemainderDialog')?.open) $('sliceRemainderDialog').close()
  if ($('sliceDialog')?.open) $('sliceDialog').close()
}

function readSliceInputs() {
  return {
    cellW: $('sliceCellW')?.value,
    cellH: $('sliceCellH')?.value,
    marginLeft: $('sliceMarginL')?.value,
    marginRight: $('sliceMarginR')?.value,
    marginTop: $('sliceMarginT')?.value,
    marginBottom: $('sliceMarginB')?.value,
    spacingX: $('sliceSpacingX')?.value,
    spacingY: $('sliceSpacingY')?.value
  }
}

function drawSlicePreviewCanvas() {
  const c = $('sliceCanvas')
  if (!c || !sliceState.bitmap) return
  const { bitmap, width, height, plan, selection, dragStart, dragCurrent } = sliceState
  const scale = Math.max(1, Math.min(10, Math.floor(Math.min(460 / Math.max(1, width), 300 / Math.max(1, height)))))
  sliceState.scale = scale
  c.width = width * scale
  c.height = height * scale
  const g = c.getContext('2d')
  g.imageSmoothingEnabled = false

  // Checkerboard background
  const sq = Math.max(4, Math.min(12, scale * 2))
  for (let y = 0; y < c.height; y += sq) {
    for (let x = 0; x < c.width; x += sq) {
      g.fillStyle = ((Math.floor(x / sq) + Math.floor(y / sq)) % 2 === 0) ? '#1c2833' : '#263645'
      g.fillRect(x, y, sq, sq)
    }
  }
  g.drawImage(bitmap, 0, 0, width, height, 0, 0, c.width, c.height)

  if (!plan || !plan.ok) return

  // Shade outer margins outside effectiveRect
  const er = plan.effectiveRect
  g.fillStyle = 'rgba(8, 12, 18, 0.55)'
  if (er.y > 0) g.fillRect(0, 0, c.width, er.y * scale)
  if (er.y + er.h < height) g.fillRect(0, (er.y + er.h) * scale, c.width, (height - (er.y + er.h)) * scale)
  if (er.x > 0) g.fillRect(0, er.y * scale, er.x * scale, er.h * scale)
  if (er.x + er.w < width) g.fillRect((er.x + er.w) * scale, er.y * scale, (width - (er.x + er.w)) * scale, er.h * scale)

  // Highlight remainder strips in amber/red
  for (const rem of plan.remainderRects) {
    g.fillStyle = 'rgba(245, 166, 35, 0.45)'
    g.fillRect(rem.x * scale, rem.y * scale, rem.w * scale, rem.h * scale)
    g.strokeStyle = '#ffbe4d'
    g.lineWidth = 1
    g.strokeRect(rem.x * scale + 0.5, rem.y * scale + 0.5, Math.max(1, rem.w * scale - 1), Math.max(1, rem.h * scale - 1))
  }

  // Draw effective rectangle dashed border
  g.save()
  g.setLineDash([4, 3])
  g.strokeStyle = '#53d2ff'
  g.lineWidth = 1
  g.strokeRect(er.x * scale + 0.5, er.y * scale + 0.5, Math.max(1, er.w * scale - 1), Math.max(1, er.h * scale - 1))
  g.restore()

  // Draw individual frame cells (cap overlay text for very dense atlases to stay responsive)
  const selectedSet = new Set(selection.map(s => s.index))
  const showLabels = plan.totalFrames <= 256 && plan.params.cellW * scale >= 22 && plan.params.cellH * scale >= 18
  for (const fr of plan.frames) {
    const sx = fr.x * scale
    const sy = fr.y * scale
    const sw = fr.w * scale
    const sh = fr.h * scale
    const isSel = selectedSet.has(fr.index)

    if (fr.transparent) {
      g.fillStyle = isSel ? 'rgba(133, 224, 190, 0.25)' : 'rgba(140, 155, 175, 0.18)'
      g.fillRect(sx, sy, sw, sh)
    } else if (isSel) {
      g.fillStyle = 'rgba(133, 224, 190, 0.32)'
      g.fillRect(sx, sy, sw, sh)
    }

    g.strokeStyle = isSel ? '#85e0be' : (fr.transparent ? '#93a3b8' : 'rgba(133, 224, 190, 0.72)')
    g.lineWidth = isSel ? 2 : 1
    g.strokeRect(sx + 0.5, sy + 0.5, Math.max(1, sw - 1), Math.max(1, sh - 1))

    if (showLabels) {
      g.fillStyle = 'rgba(10, 18, 26, 0.72)'
      g.fillRect(sx + 1, sy + 1, Math.min(sw - 2, fr.transparent ? 36 : 22), 13)
      g.fillStyle = fr.transparent ? '#cfd9e6' : '#85e0be'
      g.font = '10px monospace'
      g.fillText(fr.transparent ? `#${fr.index}空` : `#${fr.index}`, sx + 3, sy + 11)
    }
  }

  // Draw active rubber-band drag box
  if (dragStart && dragCurrent) {
    const x0 = Math.min(dragStart.px, dragCurrent.px) * scale
    const y0 = Math.min(dragStart.py, dragCurrent.py) * scale
    const x1 = (Math.max(dragStart.px, dragCurrent.px) + 1) * scale
    const y1 = (Math.max(dragStart.py, dragCurrent.py) + 1) * scale
    g.save()
    g.setLineDash([3, 3])
    g.strokeStyle = '#ffffff'
    g.lineWidth = 1.5
    g.strokeRect(x0 + 0.5, y0 + 0.5, Math.max(1, x1 - x0 - 1), Math.max(1, y1 - y0 - 1))
    g.restore()
  }
}

function renderSliceSelectionOutput() {
  const summaryEl = $('sliceSelectionSummary')
  const outEl = $('sliceSelectionOutput')
  if (!summaryEl || !outEl) return
  const sel = sliceState.selection || []
  outEl.replaceChildren()
  if (!sel.length) {
    summaryEl.textContent = '在图集预览上拖动框选图块以输出引用列表'
    const empty = document.createElement('span')
    empty.className = 'asset-empty'
    empty.textContent = '尚未框选切片'
    outEl.append(empty)
    return
  }
  const indices = sel.map(s => s.index).join(', ')
  summaryEl.textContent = `已框选 ${sel.length} 格（编号：${indices}）`
  for (const ref of sel) {
    const chip = document.createElement('span')
    chip.className = 'slice-ref-item' + (ref.transparent ? ' is-transparent' : '')
    chip.dataset.frameIndex = String(ref.index)
    chip.dataset.frameId = ref.frameId
    chip.dataset.col = String(ref.col)
    chip.dataset.row = String(ref.row)
    chip.dataset.transparent = ref.transparent ? '1' : '0'
    chip.textContent = `#${ref.index} (r${ref.row},c${ref.col})${ref.transparent ? ' 透明' : ''} · ${ref.frameId}`
    outEl.append(chip)
  }
}

function renderSliceFrameList() {
  const listEl = $('sliceFrameList')
  const pageInfoEl = $('slicePageInfo')
  const prevBtn = $('slicePagePrev')
  const nextBtn = $('slicePageNext')
  if (!listEl) return
  listEl.replaceChildren()

  const plan = sliceState.plan
  if (!plan || !plan.ok) {
    if (pageInfoEl) pageInfoEl.textContent = '第 0 / 0 页（0 格）'
    if (prevBtn) prevBtn.disabled = true
    if (nextBtn) nextBtn.disabled = true
    return
  }

  const paged = paginateFrames(plan.frames, sliceState.page, DEFAULT_SLICE_PAGE_SIZE)
  sliceState.page = paged.page
  if (pageInfoEl) {
    pageInfoEl.textContent = `第 ${paged.page} / ${paged.totalPages} 页（显示 ${paged.startIndex + 1}–${paged.endIndex} / 共 ${paged.totalItems} 格）`
  }
  if (prevBtn) prevBtn.disabled = paged.page <= 1
  if (nextBtn) nextBtn.disabled = paged.page >= paged.totalPages

  const selectedSet = new Set(sliceState.selection.map(s => s.index))
  for (const fr of paged.items) {
    const card = document.createElement('div')
    card.className = 'slice-frame-card'
      + (fr.transparent ? ' is-transparent' : '')
      + (selectedSet.has(fr.index) ? ' is-selected' : '')
    card.dataset.frameIndex = String(fr.index)
    card.dataset.col = String(fr.col)
    card.dataset.row = String(fr.row)
    card.dataset.transparent = fr.transparent ? '1' : '0'

    // Exact non-interpolated crop thumbnail for this single cell
    const thumb = document.createElement('canvas')
    thumb.className = 'slice-frame-thumb'
    thumb.width = fr.w
    thumb.height = fr.h
    const tg = thumb.getContext('2d')
    tg.imageSmoothingEnabled = false
    if (sliceState.bitmap) {
      tg.drawImage(sliceState.bitmap, fr.x, fr.y, fr.w, fr.h, 0, 0, fr.w, fr.h)
    }

    const label = document.createElement('div')
    label.className = 'slice-frame-label'
    label.textContent = `#${fr.index} (r${fr.row},c${fr.col})`

    const sub = document.createElement('div')
    sub.className = 'slice-frame-sub'
    sub.textContent = fr.transparent
      ? `透明占号 · (${fr.x},${fr.y})`
      : `${fr.x},${fr.y} ${fr.w}×${fr.h}`

    card.append(thumb, label, sub)
    listEl.append(card)
  }
}

function recomputeSlicePreview(resetPage = true) {
  const statusEl = $('sliceStatus')
  const mapEl = $('sliceMappingInfo')
  const applyBtn = $('sliceApplyBtn')
  if (!sliceState.assetId || !sliceState.bitmap) return

  const rawPlan = computeSlicePlan(sliceState.width, sliceState.height, readSliceInputs())
  if (!rawPlan.ok) {
    sliceState.plan = rawPlan
    sliceState.selection = []
    if (statusEl) {
      statusEl.textContent = `无法切片：${rawPlan.reason}`
      statusEl.className = 'slice-status is-error'
    }
    if (mapEl) mapEl.hidden = true
    if (applyBtn) applyBtn.disabled = true
    drawSlicePreviewCanvas()
    renderSliceSelectionOutput()
    renderSliceFrameList()
    return
  }

  const analyzed = sliceState.rgba
    ? analyzeTransparentFrames(rawPlan, sliceState.rgba, sliceState.width, sliceState.height)
    : rawPlan
  const asset = (currentDoc()?.assets || []).find(a => a.id === sliceState.assetId)
  const mapping = computeResliceMapping(asset?.frames, analyzed)
  analyzed.frames = mapping.resolvedFrames

  sliceState.plan = analyzed
  if (resetPage) sliceState.page = 1
  sliceState.selection = []

  const first = analyzed.frames[0]
  const last = analyzed.frames[analyzed.frames.length - 1]
  const transText = analyzed.transparentCount > 0
    ? `透明占号 ${analyzed.transparentCount} 格（#${analyzed.transparentIndices.slice(0, 8).join(', #')}${analyzed.transparentIndices.length > 8 ? '…' : ''}）`
    : '透明格 0 格'
  const remText = analyzed.hasRemainder
    ? ` · 检测到余边（右余 ${analyzed.remainderX} px，下余 ${analyzed.remainderY} px）`
    : ' · 无余边'

  if (statusEl) {
    statusEl.textContent =
      `有效区 ${analyzed.effectiveWidth}×${analyzed.effectiveHeight} · ${analyzed.cols} 列 × ${analyzed.rows} 行 = 共 ${analyzed.totalFrames} 格 · ${transText}`
      + ` · 首格 (${first.x},${first.y})–(${first.endXInclusive},${first.endYInclusive})，末格 (${last.x},${last.y})–(${last.endXInclusive},${last.endYInclusive})`
      + remText
    statusEl.className = 'slice-status' + (analyzed.hasRemainder ? ' is-warn' : '')
  }

  if (mapEl) {
    if (Array.isArray(asset?.frames) && asset.frames.length > 0) {
      mapEl.hidden = false
      mapEl.textContent = `重切映射预检：保留已有帧 ID ${mapping.preservedCount} 个，将移除旧帧 ${mapping.removedIds.length} 个（原件像素保持不变）`
    } else {
      mapEl.hidden = true
    }
  }

  if (applyBtn) applyBtn.disabled = false
  drawSlicePreviewCanvas()
  renderSliceSelectionOutput()
  renderSliceFrameList()
}

function askSliceRemainderConfirm(remainderX, remainderY) {
  return new Promise(resolve => {
    const dlg = $('sliceRemainderDialog')
    $('sliceRemainderMsg').textContent =
      `当前切片参数存在余边（右侧余 ${remainderX} px，底部余 ${remainderY} px）。是否保留原件并忽略余边继续应用切片？`
    let settled = false
    const finish = ok => {
      if (settled) return
      settled = true
      $('sliceRemainderConfirm').onclick = null
      $('sliceRemainderCancel').onclick = null
      dlg.oncancel = null
      if (dlg.open) dlg.close()
      resolve(ok)
    }
    $('sliceRemainderConfirm').onclick = () => finish(true)
    $('sliceRemainderCancel').onclick = () => finish(false)
    dlg.oncancel = e => { e.preventDefault(); finish(false) }
    dlg.showModal()
  })
}

async function openSliceDialogForSelected() {
  if (player !== null || switching || !selectedAssetId || !isV2() || !session.state.projectId) return
  const asset = (currentDoc().assets || []).find(a => a.id === selectedAssetId)
  if (!asset) return

  closeSliceDialog()
  const job = session.beginJob('atlas-slice')
  try {
    const bytes = await fetchProjectAssetBytes(session.state.projectId, asset.sourceHash, { signal: job.signal })
    if (!session.canApplyJob(job.token)) { session.endJob(job.token); return }
    const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/png' }))
    if (!session.canApplyJob(job.token)) {
      bmp.close()
      session.endJob(job.token)
      return
    }
    const off = canvas(bmp.width, bmp.height)
    const og = off.getContext('2d', { willReadFrequently: true })
    og.imageSmoothingEnabled = false
    og.drawImage(bmp, 0, 0)
    const rgba = og.getImageData(0, 0, bmp.width, bmp.height).data

    sliceState = {
      assetId: asset.id,
      bitmap: bmp,
      rgba,
      width: bmp.width,
      height: bmp.height,
      scale: 1,
      plan: null,
      page: 1,
      selection: [],
      dragStart: null,
      dragCurrent: null,
      jobToken: job.token
    }

    const cfg = asset.sliceConfig || {}
    $('sliceAssetInfo').textContent = `素材：${asset.name} · 原图 ${bmp.width} × ${bmp.height} px · 原件摘要 #${asset.sourceHash.slice(0, 12)}`
    $('sliceCellW').value = String(cfg.cellW ?? Math.min(16, bmp.width))
    $('sliceCellH').value = String(cfg.cellH ?? Math.min(16, bmp.height))
    $('sliceMarginL').value = String(cfg.marginLeft ?? 0)
    $('sliceMarginR').value = String(cfg.marginRight ?? 0)
    $('sliceMarginT').value = String(cfg.marginTop ?? 0)
    $('sliceMarginB').value = String(cfg.marginBottom ?? 0)
    $('sliceSpacingX').value = String(cfg.spacingX ?? 0)
    $('sliceSpacingY').value = String(cfg.spacingY ?? 0)

    $('sliceDialog').showModal()
    recomputeSlicePreview(true)
  } catch (err) {
    session.endJob(job.token)
    if (session.canApplyJob(job.token)) say('打开切片器失败：' + formatApiError(err))
  }
}

if ($('assetSliceBtn')) {
  $('assetSliceBtn').onclick = openSliceDialogForSelected
}

for (const inputId of [
  'sliceCellW', 'sliceCellH',
  'sliceMarginL', 'sliceMarginR', 'sliceMarginT', 'sliceMarginB',
  'sliceSpacingX', 'sliceSpacingY'
]) {
  if ($(inputId)) {
    $(inputId).oninput = () => recomputeSlicePreview(true)
  }
}

if ($('slicePagePrev')) {
  $('slicePagePrev').onclick = () => {
    if (sliceState.page > 1) {
      sliceState.page -= 1
      renderSliceFrameList()
    }
  }
}
if ($('slicePageNext')) {
  $('slicePageNext').onclick = () => {
    const paged = paginateFrames(sliceState.plan?.frames, sliceState.page, DEFAULT_SLICE_PAGE_SIZE)
    if (sliceState.page < paged.totalPages) {
      sliceState.page += 1
      renderSliceFrameList()
    }
  }
}

if ($('sliceClearSelBtn')) {
  $('sliceClearSelBtn').onclick = () => {
    sliceState.selection = []
    sliceState.dragStart = null
    sliceState.dragCurrent = null
    drawSlicePreviewCanvas()
    renderSliceSelectionOutput()
    renderSliceFrameList()
  }
}

if ($('sliceCanvas')) {
  const sc = $('sliceCanvas')
  const toAtlasPixel = e => {
    const r = sc.getBoundingClientRect()
    const px = Math.floor(((e.clientX - r.left) * sliceState.width) / Math.max(1, r.width))
    const py = Math.floor(((e.clientY - r.top) * sliceState.height) / Math.max(1, r.height))
    return {
      px: Math.max(0, Math.min(sliceState.width - 1, px)),
      py: Math.max(0, Math.min(sliceState.height - 1, py))
    }
  }
  const updateDragSelection = pt => {
    sliceState.dragCurrent = pt
    if (sliceState.plan?.ok && sliceState.dragStart) {
      sliceState.selection = selectCellsByPixelRect(
        sliceState.plan,
        sliceState.dragStart.px,
        sliceState.dragStart.py,
        pt.px,
        pt.py,
        sliceState.assetId
      )
    }
    drawSlicePreviewCanvas()
    renderSliceSelectionOutput()
    renderSliceFrameList()
  }
  sc.onpointerdown = e => {
    if (e.button !== 0 || !sliceState.plan?.ok) return
    sc.setPointerCapture(e.pointerId)
    const pt = toAtlasPixel(e)
    sliceState.dragStart = pt
    updateDragSelection(pt)
  }
  sc.onpointermove = e => {
    if (!sliceState.dragStart || !sc.hasPointerCapture(e.pointerId)) return
    updateDragSelection(toAtlasPixel(e))
  }
  const endSliceDrag = () => {
    if (!sliceState.dragStart) return
    sliceState.dragStart = null
    sliceState.dragCurrent = null
    drawSlicePreviewCanvas()
  }
  sc.onpointerup = endSliceDrag
  sc.onlostpointercapture = endSliceDrag
}

if ($('sliceCloseBtn')) {
  $('sliceCloseBtn').onclick = closeSliceDialog
}
if ($('sliceDialog')) {
  $('sliceDialog').oncancel = e => {
    e.preventDefault()
    closeSliceDialog()
  }
}

if ($('sliceApplyBtn')) {
  $('sliceApplyBtn').onclick = async () => {
    if (!sliceState.plan?.ok || !sliceState.assetId) return
    if (sliceState.jobToken && !session.canApplyJob(sliceState.jobToken)) {
      closeSliceDialog()
      return
    }
    let allowRemainder = false
    if (sliceState.plan.hasRemainder) {
      allowRemainder = await askSliceRemainderConfirm(sliceState.plan.remainderX, sliceState.plan.remainderY)
      if (!allowRemainder) return
    }
    if (sliceState.jobToken && !session.canApplyJob(sliceState.jobToken)) {
      closeSliceDialog()
      return
    }
    const before = structuredClone(currentDoc())
    const applied = applySlicePlanToDoc(before, sliceState.assetId, sliceState.plan, { allowRemainder })
    if (!applied.ok) {
      if ($('sliceStatus')) {
        $('sliceStatus').textContent = applied.reason
        $('sliceStatus').className = 'slice-status is-error'
      }
      return
    }
    record(before, applied.doc)
    closeSliceDialog()
    render()
    hint(`已非破坏应用图集切片：共 ${applied.asset.frames.length} 格（透明占号 ${applied.asset.sliceConfig.transparentCount} 格，原件字节未改动）`)
  }
}

$('pick').onclick = () => { if (player === null && !switching && isV1()) $('asset').click() }
$('asset').onchange = e => {
  const f = e.target.files[0]
  e.target.value = ''
  if (f) importAssetFile(f)
}

const pad = $('pad')
let pixelEditor = {
  mode: null, // 'v1' | 'v2'
  assetId: null,
  assetName: '',
  sourceHash: null,
  doc: null,
  ctrl: null,
  jobToken: null,
  activePointerId: null,
  selectionRect: null,
  selectAnchor: null,
  clipboard: null,
  pastePreview: null,
  pasteDrag: null,
  remixPanel: null, // null | 'bg' | 'palette'
  bgMaskPreview: null,
  recolorRules: new Map(), // fromKey -> { fromRgba, toHex, toAlpha }
  recolorPreview: null
}

function formatOverflowSidesText(sides) {
  const parts = []
  if (sides.left > 0) parts.push(`左 ${sides.left}px`)
  if (sides.right > 0) parts.push(`右 ${sides.right}px`)
  if (sides.top > 0) parts.push(`上 ${sides.top}px`)
  if (sides.bottom > 0) parts.push(`下 ${sides.bottom}px`)
  return parts.join('、')
}

function buildActiveRecolorMappings() {
  const list = []
  const preserveAlpha = $('pxRecolorPreserveAlpha') ? $('pxRecolorPreserveAlpha').checked : true
  for (const rule of pixelEditor.recolorRules.values()) {
    const rgb = parseHexColor(rule.toHex, rule.toAlpha)
    const changedRgb = rgb[0] !== rule.fromRgba[0] || rgb[1] !== rule.fromRgba[1] || rgb[2] !== rule.fromRgba[2]
    const changedAlpha = !preserveAlpha && rgb[3] !== rule.fromRgba[3]
    if (changedRgb || changedAlpha) {
      list.push({
        fromRgba: rule.fromRgba,
        toRgba: rgb,
        preserveAlpha
      })
    }
  }
  return list
}

function refreshBgRemovalPreview() {
  const { doc } = pixelEditor
  if (!doc || pixelEditor.remixPanel !== 'bg') {
    pixelEditor.bgMaskPreview = null
    return
  }
  const sampleColor = parseHexColor($('pxBgColor')?.value || '#ffffff', 255)
  const tolerance = Number($('pxBgTol')?.value ?? 0)
  const mode = $('pxBgMode')?.value === 'global' ? 'global' : 'boundary'
  const showMask = $('pxBgPreviewToggle') ? $('pxBgPreviewToggle').checked : true
  const plan = computeBackgroundRemovalMask(doc, {
    sampleColor,
    tolerance,
    mode,
    selectionRect: pixelEditor.selectionRect
  })
  pixelEditor.bgMaskPreview = (plan.ok && showMask) ? plan : null
  if ($('pxBgInfo')) {
    const modeLabel = mode === 'boundary' ? '仅边界连通' : '全图模式'
    $('pxBgInfo').textContent = plan.ok
      ? `${showMask ? '预览蒙版' : '蒙版已隐藏'}：将清除 ${plan.matchCount} 像素（${modeLabel} · 容差 ${plan.tolerance}，确认前不改像素）`
      : plan.reason
  }
}

function refreshRecolorPreviewOnly() {
  const { doc } = pixelEditor
  if (!doc || pixelEditor.remixPanel !== 'palette') {
    pixelEditor.recolorPreview = null
    return
  }
  const mappings = buildActiveRecolorMappings()
  const preserveAlpha = $('pxRecolorPreserveAlpha') ? $('pxRecolorPreserveAlpha').checked : true
  const showPreview = $('pxRecolorPreviewToggle') ? $('pxRecolorPreviewToggle').checked : true
  const preview = computeBatchRecolorPreview(doc, mappings, {
    preserveAlpha,
    selectionRect: pixelEditor.selectionRect
  })
  pixelEditor.recolorPreview = (preview.ok && showPreview && mappings.length > 0) ? preview : null
  const pal = extractPaletteByRgba(doc, { selectionRect: pixelEditor.selectionRect })
  if ($('pxPaletteSummary')) {
    $('pxPaletteSummary').textContent =
      `已提取 ${pal.uniqueColors} 种 RGBA 色（透明 ${pal.transparentCount} px）· 待替换规则 ${mappings.length} 条 · 影响 ${preview.ok ? preview.changedCount : 0} 像素（同时映射，${preserveAlpha ? '保留原 Alpha' : '使用目标 Alpha'}）`
  }
}

function renderPaletteRows() {
  const listEl = $('pxPaletteList')
  const { doc } = pixelEditor
  if (!listEl || !doc) return
  listEl.replaceChildren()
  const pal = extractPaletteByRgba(doc, { selectionRect: pixelEditor.selectionRect })
  const preserveAlpha = $('pxRecolorPreserveAlpha') ? $('pxRecolorPreserveAlpha').checked : true
  if (pal.entries.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'asset-empty'
    empty.textContent = '当前区域无非透明像素'
    listEl.append(empty)
    refreshRecolorPreviewOnly()
    return
  }
  for (const entry of pal.entries) {
    const existing = pixelEditor.recolorRules.get(entry.key)
    const toHex = existing ? existing.toHex : entry.hex
    const toAlpha = existing ? existing.toAlpha : entry.alpha
    const isMapped = toHex.toLowerCase() !== entry.hex.toLowerCase() || (!preserveAlpha && toAlpha !== entry.alpha)

    const row = document.createElement('div')
    row.className = 'px-palette-row' + (isMapped ? ' is-mapped' : '')
    row.dataset.rgbaKey = entry.key

    const sw = document.createElement('span')
    sw.className = 'px-swatch'
    const fill = document.createElement('span')
    fill.className = 'px-swatch-fill'
    fill.style.backgroundColor = `rgba(${entry.rgba[0]}, ${entry.rgba[1]}, ${entry.rgba[2]}, ${(entry.rgba[3] / 255).toFixed(4)})`
    sw.append(fill)

    const label = document.createElement('span')
    label.className = 'px-palette-label'
    label.textContent = `${entry.hex}  A=${entry.alpha}`

    const count = document.createElement('span')
    count.className = 'px-palette-count'
    count.textContent = `${entry.count} px`

    const arrow = document.createElement('span')
    arrow.textContent = '→'

    const toColorInput = document.createElement('input')
    toColorInput.type = 'color'
    toColorInput.className = 'px-recolor-to'
    toColorInput.dataset.rgbaKey = entry.key
    toColorInput.value = toHex
    toColorInput.setAttribute('aria-label', `将 ${entry.hex} (A=${entry.alpha}) 替换为目标颜色`)

    const toAlphaInput = document.createElement('input')
    toAlphaInput.type = 'number'
    toAlphaInput.className = 'px-recolor-alpha'
    toAlphaInput.dataset.rgbaKey = entry.key
    toAlphaInput.min = '0'
    toAlphaInput.max = '255'
    toAlphaInput.step = '1'
    toAlphaInput.value = String(toAlpha)
    toAlphaInput.disabled = preserveAlpha
    toAlphaInput.setAttribute('aria-label', `目标透明度 ${entry.hex}`)

    const updateRule = () => {
      const nextHex = toColorInput.value
      const nextAlpha = Math.max(0, Math.min(255, Math.round(Number(toAlphaInput.value) || 0)))
      const mappedNow = nextHex.toLowerCase() !== entry.hex.toLowerCase() || (!($('pxRecolorPreserveAlpha')?.checked ?? true) && nextAlpha !== entry.alpha)
      if (mappedNow) {
        pixelEditor.recolorRules.set(entry.key, {
          fromRgba: [...entry.rgba],
          toHex: nextHex,
          toAlpha: nextAlpha
        })
      } else {
        pixelEditor.recolorRules.delete(entry.key)
      }
      row.classList.toggle('is-mapped', mappedNow)
      refreshRecolorPreviewOnly()
      syncPixelEditorUi()
    }
    toColorInput.oninput = updateRule
    toAlphaInput.oninput = updateRule

    const useBrushBtn = document.createElement('button')
    useBrushBtn.type = 'button'
    useBrushBtn.textContent = '设为画笔'
    useBrushBtn.onclick = () => {
      if (!pixelEditor.ctrl) return
      pixelEditor.ctrl.setColor([...entry.rgba])
      syncPixelEditorUi()
      updatePixelCursorInfo(`已从色板取色：${entry.hex} RGBA(${entry.rgba.join(', ')})`)
    }

    row.append(sw, label, count, arrow, toColorInput, toAlphaInput, useBrushBtn)
    listEl.append(row)
  }
  refreshRecolorPreviewOnly()
}

function renderPresetSwatches() {
  const container = $('pxPresetSwatches')
  const select = $('pxPresetSelect')
  if (!container || !select) return
  container.replaceChildren()
  const presetId = select.value
  if (!presetId) return
  const preset = OPTIONAL_PRESET_PALETTES.find(p => p.id === presetId)
  if (!preset) return
  for (const col of preset.colors) {
    const chip = document.createElement('button')
    chip.type = 'button'
    chip.className = 'px-preset-chip'
    chip.title = `${col.name} ${col.hex}（点击设为画笔色，不会自动替换原图）`
    chip.style.backgroundColor = col.hex
    chip.dataset.presetHex = col.hex
    chip.onclick = () => {
      if (!pixelEditor.ctrl) return
      pixelEditor.ctrl.setColor([...col.rgba])
      syncPixelEditorUi()
      updatePixelCursorInfo(`已选用可选预设色「${col.name}」${col.hex}（仅设为当前画笔色，未改动图像）`)
    }
    container.append(chip)
  }
}

function closeRemixPanels() {
  pixelEditor.remixPanel = null
  pixelEditor.bgMaskPreview = null
  pixelEditor.recolorRules = new Map()
  pixelEditor.recolorPreview = null
  if ($('pxBgPanel')) $('pxBgPanel').hidden = true
  if ($('pxPalettePanel')) $('pxPalettePanel').hidden = true
}

function syncPixelEditorUi() {
  const { doc, ctrl, selectionRect, clipboard, pastePreview, remixPanel, bgMaskPreview, recolorPreview } = pixelEditor
  if (!doc || !ctrl) return

  if ($('pixelTitle')) {
    $('pixelTitle').textContent = pixelEditor.mode === 'v2'
      ? `像素精修 · ${pixelEditor.assetName} (${doc.width} × ${doc.height})`
      : `像素精修 · ${doc.width} × ${doc.height}`
  }

  renderPixelDocumentToCanvas(pad, doc, {
    zoom: ctrl.state.zoom,
    showGrid: ctrl.state.showGrid,
    selectionRect: pastePreview ? null : selectionRect,
    pastePreview,
    bgMaskPreview: remixPanel === 'bg' ? bgMaskPreview : null,
    recolorPreviewPixels: remixPanel === 'palette' && recolorPreview ? recolorPreview.pixels : null
  })

  const toolName = ctrl.state.tool
  $('pxToolBrush')?.classList.toggle('active', toolName === 'brush')
  $('pxToolEraser')?.classList.toggle('active', toolName === 'eraser')
  $('pxToolPick')?.classList.toggle('active', toolName === 'eyedropper')
  $('pxToolFill')?.classList.toggle('active', toolName === 'fill')
  $('pxToolSelect')?.classList.toggle('active', toolName === 'select')
  $('pxRemixBgBtn')?.classList.toggle('active', remixPanel === 'bg')
  $('pxRemixPaletteBtn')?.classList.toggle('active', remixPanel === 'palette')
  if ($('pxBgPanel')) $('pxBgPanel').hidden = remixPanel !== 'bg'
  if ($('pxPalettePanel')) $('pxPalettePanel').hidden = remixPanel !== 'palette'
  if ($('erase')) $('erase').checked = toolName === 'eraser'
  if ($('color')) $('color').value = rgbaToHex(ctrl.state.color)
  if ($('pxAlpha')) $('pxAlpha').value = String(ctrl.state.color[3])
  if ($('pxUndo')) $('pxUndo').disabled = !doc.canUndo()
  if ($('pxRedo')) $('pxRedo').disabled = !doc.canRedo()
  if ($('pxHistoryInfo')) {
    $('pxHistoryInfo').textContent = `撤销 ${doc.undoCount} · 重做 ${doc.redoCount}`
  }

  const hasSel = Boolean(selectionRect) && !pastePreview
  if ($('pxCopyBtn')) $('pxCopyBtn').disabled = !hasSel
  if ($('pxCutBtn')) $('pxCutBtn').disabled = !hasSel
  if ($('pxClearSelBtn')) $('pxClearSelBtn').disabled = !hasSel
  if ($('pxPasteBtn')) $('pxPasteBtn').disabled = !clipboard
  for (const btnId of ['pxFlipHBtn', 'pxFlipVBtn', 'pxRotCwBtn', 'pxRotCcwBtn']) {
    if ($(btnId)) $(btnId).disabled = Boolean(pastePreview)
  }

  const pasteBar = $('pxPasteBar')
  if (pasteBar) {
    pasteBar.hidden = !pastePreview
    if (pastePreview) {
      if ($('pxPasteX') && document.activeElement !== $('pxPasteX')) $('pxPasteX').value = String(pastePreview.x)
      if ($('pxPasteY') && document.activeElement !== $('pxPasteY')) $('pxPasteY').value = String(pastePreview.y)
      const bounds = inspectPasteBounds(doc.width, doc.height, pastePreview.x, pastePreview.y, pastePreview.width, pastePreview.height)
      const infoEl = $('pxPasteInfo')
      if (infoEl) {
        if (bounds.hasOverflow) {
          infoEl.className = 'px-paste-info is-overflow'
          infoEl.textContent = `目标 (${pastePreview.x},${pastePreview.y}) ${pastePreview.width}×${pastePreview.height} · 超出画布 ${bounds.overflowPixels} 像素（${formatOverflowSidesText(bounds.overflowSides)}；扩画布需 ${bounds.expandedWidth}×${bounds.expandedHeight}）`
        } else {
          infoEl.className = 'px-paste-info'
          infoEl.textContent = `目标 (${pastePreview.x},${pastePreview.y}) ${pastePreview.width}×${pastePreview.height} · 位于画布 ${doc.width}×${doc.height} 内（尚未写入像素）`
        }
      }
    }
  }
}

function updatePixelCursorInfo(text) {
  if ($('pxCursorInfo')) $('pxCursorInfo').textContent = text
}

function cancelPendingPixelStroke(reasonText = '') {
  if (!pixelEditor.ctrl || !pixelEditor.doc) return false
  let canceled = false
  if (pixelEditor.doc.hasActiveStroke()) {
    const res = pixelEditor.ctrl.cancelActiveStroke()
    canceled = res.canceled
  }
  if (pixelEditor.selectAnchor) {
    pixelEditor.selectAnchor = null
  }
  if (pixelEditor.pasteDrag) {
    pixelEditor.pasteDrag = null
  }
  if (pixelEditor.activePointerId !== null) {
    try {
      if (pad.hasPointerCapture(pixelEditor.activePointerId)) {
        pad.releasePointerCapture(pixelEditor.activePointerId)
      }
    } catch { /* ignore */ }
    pixelEditor.activePointerId = null
  }
  syncPixelEditorUi()
  if (reasonText && canceled) updatePixelCursorInfo(reasonText)
  return canceled
}

function closePixelEditor() {
  cancelPendingPixelStroke()
  if (pixelEditor.jobToken) {
    session.endJob(pixelEditor.jobToken)
  }
  pixelEditor = {
    mode: null,
    assetId: null,
    assetName: '',
    sourceHash: null,
    doc: null,
    ctrl: null,
    jobToken: null,
    activePointerId: null,
    selectionRect: null,
    selectAnchor: null,
    clipboard: null,
    pastePreview: null,
    pasteDrag: null,
    remixPanel: null,
    bgMaskPreview: null,
    recolorRules: new Map(),
    recolorPreview: null
  }
  if ($('pxBgPanel')) $('pxBgPanel').hidden = true
  if ($('pxPalettePanel')) $('pxPalettePanel').hidden = true
  if ($('pxOverflowDialog')?.open) $('pxOverflowDialog').close()
  if ($('pxReplaceConfirmDialog')?.open) $('pxReplaceConfirmDialog').close()
  if ($('pixel')?.open) $('pixel').close()
}

function askPixelReplaceConfirm(assetName, sourceHash) {
  return new Promise(resolve => {
    const dlg = $('pxReplaceConfirmDialog')
    $('pxReplaceConfirmMsg').textContent =
      `确认用当前编辑结果替换素材「${assetName}」的当前显示图吗？原始文件（#${(sourceHash || '').slice(0, 12)}）将保持只读不变，仅更新当前引用。`
    let settled = false
    const finish = ok => {
      if (settled) return
      settled = true
      $('pxReplaceConfirmOk').onclick = null
      $('pxReplaceConfirmCancel').onclick = null
      dlg.oncancel = null
      if (dlg.open) dlg.close()
      resolve(ok)
    }
    $('pxReplaceConfirmOk').onclick = () => finish(true)
    $('pxReplaceConfirmCancel').onclick = () => finish(false)
    dlg.oncancel = e => { e.preventDefault(); finish(false) }
    dlg.showModal()
  })
}

function askPixelOverflowChoice(actionLabel, bounds) {
  return new Promise(resolve => {
    const dlg = $('pxOverflowDialog')
    const sides = formatOverflowSidesText(bounds.overflowSides)
    $('pxOverflowMsg').textContent =
      `${actionLabel}目标区域（${bounds.targetRect.x},${bounds.targetRect.y}，${bounds.targetRect.w}×${bounds.targetRect.h}）超出当前画布 ${bounds.overflowPixels} 像素（${sides}）。`
      + `请选择「扩画布并完整应用」（画布扩展至 ${bounds.expandedWidth}×${bounds.expandedHeight}）或「裁剪超出部分」（仅保留画布内 ${bounds.inBoundsPixels} 像素）。`
    let settled = false
    const finish = choice => {
      if (settled) return
      settled = true
      $('pxOverflowExpandBtn').onclick = null
      $('pxOverflowClipBtn').onclick = null
      $('pxOverflowCancelBtn').onclick = null
      dlg.oncancel = null
      if (dlg.open) dlg.close()
      resolve(choice)
    }
    $('pxOverflowExpandBtn').onclick = () => finish('expand')
    $('pxOverflowClipBtn').onclick = () => finish('clip')
    $('pxOverflowCancelBtn').onclick = () => finish('cancel')
    dlg.oncancel = e => { e.preventDefault(); finish('cancel') }
    dlg.showModal()
  })
}

function initPixelEditorSession({ mode, assetId = null, assetName = '', sourceHash = null, doc, defaultZoom = 8, jobToken }) {
  const ctrl = createPixelToolController(doc, {
    tool: $('erase')?.checked ? 'eraser' : 'brush',
    hex: $('color')?.value || '#ffac58',
    alpha: Number($('pxAlpha')?.value ?? 255),
    zoom: defaultZoom,
    showGrid: $('pxGrid') ? $('pxGrid').checked : true
  })
  pixelEditor = {
    mode,
    assetId,
    assetName,
    sourceHash,
    doc,
    ctrl,
    jobToken,
    activePointerId: null,
    selectionRect: null,
    selectAnchor: null,
    clipboard: null,
    pastePreview: null,
    pasteDrag: null,
    remixPanel: null,
    bgMaskPreview: null,
    recolorRules: new Map(),
    recolorPreview: null
  }
  if ($('pxPresetSelect')) $('pxPresetSelect').value = ''
  renderPresetSwatches()
  if ($('pxZoom')) {
    const zoomStr = String(defaultZoom)
    if (!Array.from($('pxZoom').options).some(o => o.value === zoomStr)) {
      $('pxZoom').append(new Option(`${zoomStr}×`, zoomStr))
    }
    $('pxZoom').value = zoomStr
  }
  if ($('pixelSourceInfo')) {
    $('pixelSourceInfo').textContent = mode === 'v2'
      ? `非预乘 RGBA8 唯一数据源 · 原件只读 #${(sourceHash || '').slice(0, 12)}（支持四连通填充、选区复制/剪切/粘贴预览与翻转旋转）`
      : '非预乘 RGBA8 唯一数据源 · 左键画笔、右键吸色、四连通填充、选区与变换'
  }
  if ($('apply')) $('apply').hidden = mode !== 'v1'
  if ($('pxDeriveBtn')) $('pxDeriveBtn').hidden = mode !== 'v2'
  if ($('pxReplaceBtn')) $('pxReplaceBtn').hidden = mode !== 'v2'
  syncPixelEditorUi()
  updatePixelCursorInfo(`尺寸 ${doc.width}×${doc.height} · 左键绘制，右键吸色，橡皮清零透明通道`)
  $('pixel').showModal()
}

$('edit').onclick = () => {
  if (!isV1() || player !== null || switching) return
  closePixelEditor()
  const off = canvas(32, 32)
  const og = off.getContext('2d', { willReadFrequently: true })
  og.clearRect(0, 0, 32, 32)
  if (tool.kind === 'tile' && isValidTile(tool.tile, currentDoc().tiles.length)) tile(og, tool.tile)
  const rgba = new Uint8Array(og.getImageData(0, 0, 32, 32).data)
  const doc = createPixelDocument(32, 32, rgba)
  const token = session.beginJob('pixel-edit').token
  initPixelEditorSession({ mode: 'v1', doc, defaultZoom: 10, jobToken: token })
}

async function openPixelEditorForSelectedAsset() {
  if (player !== null || switching || !selectedAssetId || !isV2() || !session.state.projectId) return
  const asset = (currentDoc().assets || []).find(a => a.id === selectedAssetId)
  if (!asset) return
  closePixelEditor()
  const job = session.beginJob('pixel-edit-v2')
  try {
    const hashToLoad = asset.currentHash || asset.sourceHash
    const bytes = await fetchProjectAssetBytes(session.state.projectId, hashToLoad, { signal: job.signal })
    if (!session.canApplyJob(job.token)) { session.endJob(job.token); return }
    const doc = await createPixelDocumentFromPng(bytes, {
      sourceAssetId: asset.id,
      sourceHash: asset.sourceHash
    })
    if (!session.canApplyJob(job.token)) { session.endJob(job.token); return }
    const maxDim = Math.max(doc.width, doc.height)
    const defaultZoom = maxDim <= 16 ? 16 : (maxDim <= 48 ? 8 : (maxDim <= 128 ? 4 : (maxDim <= 256 ? 2 : 1)))
    initPixelEditorSession({
      mode: 'v2',
      assetId: asset.id,
      assetName: asset.name,
      sourceHash: asset.sourceHash,
      doc,
      defaultZoom,
      jobToken: job.token
    })
  } catch (err) {
    session.endJob(job.token)
    if (session.canApplyJob(job.token)) say('打开像素编辑器失败：' + formatApiError(err))
  }
}

if ($('assetPixelEditBtn')) {
  $('assetPixelEditBtn').onclick = openPixelEditorForSelectedAsset
}

pad.oncontextmenu = e => {
  e.preventDefault()
}

function clientPointClampedToPixel(clientX, clientY, rect, width, height) {
  if (!rect || rect.width <= 0 || rect.height <= 0 || width < 1 || height < 1) {
    return { x: 0, y: 0 }
  }
  const relX = clientX - rect.left
  const relY = clientY - rect.top
  return {
    x: Math.min(width - 1, Math.max(0, Math.floor((relX * width) / rect.width))),
    y: Math.min(height - 1, Math.max(0, Math.floor((relY * height) / rect.height)))
  }
}

pad.onpointerdown = e => {
  if (!pixelEditor.doc || !pixelEditor.ctrl) return
  const rect = pad.getBoundingClientRect()
  const pt = clientPointToPixel(e.clientX, e.clientY, rect, pixelEditor.doc.width, pixelEditor.doc.height)

  // Drag floating paste preview without mutating document pixels
  if (pixelEditor.pastePreview && e.button === 0) {
    pixelEditor.pasteDrag = {
      startClientX: e.clientX,
      startClientY: e.clientY,
      originX: pixelEditor.pastePreview.x,
      originY: pixelEditor.pastePreview.y
    }
    pixelEditor.activePointerId = e.pointerId
    try { pad.setPointerCapture(e.pointerId) } catch { /* ignore */ }
    return
  }

  if (!pt.inside) return
  if (e.button === 2) {
    e.preventDefault()
    const picked = pixelEditor.ctrl.pointerDown(pt, { button: 2 })
    if (picked.ok && pixelEditor.remixPanel === 'bg' && $('pxBgColor')) {
      $('pxBgColor').value = picked.hex
      refreshBgRemovalPreview()
    }
    syncPixelEditorUi()
    if (picked.ok) {
      updatePixelCursorInfo(`已吸取 (${picked.x},${picked.y}) · RGBA(${picked.rgba.join(', ')}) · ${picked.hex}`)
    }
    return
  }
  if (e.button !== 0) return

  const activeTool = pixelEditor.ctrl.state.tool
  if (activeTool === 'fill') {
    const res = floodFill4Connected(pixelEditor.doc, pt.x, pt.y, pixelEditor.ctrl.state.color, pixelEditor.selectionRect)
    syncPixelEditorUi()
    if (!res.ok) {
      updatePixelCursorInfo(`四连通填充未执行：${res.reason}`)
    } else if (res.committed) {
      updatePixelCursorInfo(`四连通填充完成：填充 ${res.filledCount} 像素（严格 4 邻域，可一次撤销）`)
    } else {
      updatePixelCursorInfo('目标颜色与起点像素一致，未修改像素')
    }
    return
  }

  if (activeTool === 'select') {
    pixelEditor.selectAnchor = { x: pt.x, y: pt.y }
    pixelEditor.selectionRect = normalizeSelectionRect(pt.x, pt.y, pt.x, pt.y, pixelEditor.doc.width, pixelEditor.doc.height)
    pixelEditor.activePointerId = e.pointerId
    try { pad.setPointerCapture(e.pointerId) } catch { /* ignore */ }
    syncPixelEditorUi()
    const s = pixelEditor.selectionRect
    updatePixelCursorInfo(`框选中：(${s.x},${s.y}) ${s.w}×${s.h}`)
    return
  }

  const res = pixelEditor.ctrl.pointerDown(pt, { button: 0 })
  if (res.action === 'eyedropper') {
    syncPixelEditorUi()
    if (res.ok) updatePixelCursorInfo(`已吸取 (${res.x},${res.y}) · RGBA(${res.rgba.join(', ')}) · ${res.hex}`)
    return
  }
  if (res.action === 'paint') {
    pixelEditor.activePointerId = e.pointerId
    try { pad.setPointerCapture(e.pointerId) } catch { /* ignore */ }
    syncPixelEditorUi()
    updatePixelCursorInfo(`绘制中 (${pt.x},${pt.y}) · RGBA(${res.rgba.join(', ')})`)
  }
}

pad.onpointermove = e => {
  if (!pixelEditor.doc || !pixelEditor.ctrl) return
  const rect = pad.getBoundingClientRect()

  if (pixelEditor.pasteDrag && pixelEditor.pastePreview) {
    const scaleX = rect.width / Math.max(1, pixelEditor.doc.width)
    const scaleY = rect.height / Math.max(1, pixelEditor.doc.height)
    const dx = Math.round((e.clientX - pixelEditor.pasteDrag.startClientX) / Math.max(1, scaleX))
    const dy = Math.round((e.clientY - pixelEditor.pasteDrag.startClientY) / Math.max(1, scaleY))
    pixelEditor.pastePreview.x = pixelEditor.pasteDrag.originX + dx
    pixelEditor.pastePreview.y = pixelEditor.pasteDrag.originY + dy
    if ($('pxPasteX')) $('pxPasteX').value = String(pixelEditor.pastePreview.x)
    if ($('pxPasteY')) $('pxPasteY').value = String(pixelEditor.pastePreview.y)
    syncPixelEditorUi()
    updatePixelCursorInfo(`拖动粘贴预览至 (${pixelEditor.pastePreview.x},${pixelEditor.pastePreview.y})（尚未写入像素）`)
    return
  }

  if (pixelEditor.selectAnchor) {
    const cpt = clientPointClampedToPixel(e.clientX, e.clientY, rect, pixelEditor.doc.width, pixelEditor.doc.height)
    pixelEditor.selectionRect = normalizeSelectionRect(
      pixelEditor.selectAnchor.x,
      pixelEditor.selectAnchor.y,
      cpt.x,
      cpt.y,
      pixelEditor.doc.width,
      pixelEditor.doc.height
    )
    syncPixelEditorUi()
    const s = pixelEditor.selectionRect
    updatePixelCursorInfo(`已框选区域 (${s.x},${s.y}) ${s.w}×${s.h}`)
    return
  }

  const pt = clientPointToPixel(e.clientX, e.clientY, rect, pixelEditor.doc.width, pixelEditor.doc.height)
  if (pixelEditor.doc.hasActiveStroke()) {
    if (!pt.inside) {
      updatePixelCursorInfo('指针移出画布边界（松开结束，移出窗口将取消本笔）')
      return
    }
    const res = pixelEditor.ctrl.pointerMove(pt)
    if (res.action === 'paint') {
      syncPixelEditorUi()
      updatePixelCursorInfo(`绘制中 (${pt.x},${pt.y}) · 本段插值 ${res.points.length} 像素`)
    }
    return
  }
  if (pt.inside) {
    const px = pixelEditor.doc.getPixel(pt.x, pt.y)
    if (px) updatePixelCursorInfo(`坐标 (${pt.x},${pt.y}) · RGBA(${px.join(', ')})`)
  }
}

pad.onpointerup = e => {
  if (!pixelEditor.doc || !pixelEditor.ctrl) return
  if (pixelEditor.activePointerId === e.pointerId) {
    try {
      if (pad.hasPointerCapture(e.pointerId)) pad.releasePointerCapture(e.pointerId)
    } catch { /* ignore */ }
    pixelEditor.activePointerId = null
  }
  if (pixelEditor.pasteDrag) {
    pixelEditor.pasteDrag = null
    syncPixelEditorUi()
    return
  }
  if (pixelEditor.selectAnchor) {
    pixelEditor.selectAnchor = null
    syncPixelEditorUi()
    if (pixelEditor.selectionRect) {
      const s = pixelEditor.selectionRect
      updatePixelCursorInfo(`选区已确认：(${s.x},${s.y}) ${s.w}×${s.h} · 可复制、剪切、填充或变换`)
    }
    return
  }
  if (!pixelEditor.doc.hasActiveStroke()) return
  const res = pixelEditor.ctrl.pointerUp()
  syncPixelEditorUi()
  if (res.committed) {
    updatePixelCursorInfo(`已完成 1 笔（改动 ${res.changedCount} 像素 · 可一次撤销/重做）`)
  }
}

pad.onpointercancel = () => {
  cancelPendingPixelStroke('指针取消，已回滚未完成笔画')
}

window.addEventListener('blur', () => {
  cancelPendingPixelStroke('窗口失焦，已回滚未完成笔画')
})

document.addEventListener('pointerleave', () => {
  cancelPendingPixelStroke('指针移出窗口，已回滚未完成笔画')
})

if ($('pxToolBrush')) {
  $('pxToolBrush').onclick = () => {
    if (!pixelEditor.ctrl) return
    pixelEditor.ctrl.setTool('brush')
    syncPixelEditorUi()
  }
}
if ($('pxToolEraser')) {
  $('pxToolEraser').onclick = () => {
    if (!pixelEditor.ctrl) return
    pixelEditor.ctrl.setTool('eraser')
    syncPixelEditorUi()
  }
}
if ($('pxToolPick')) {
  $('pxToolPick').onclick = () => {
    if (!pixelEditor.ctrl) return
    pixelEditor.ctrl.setTool('eyedropper')
    syncPixelEditorUi()
  }
}
if ($('pxToolFill')) {
  $('pxToolFill').onclick = () => {
    if (!pixelEditor.ctrl) return
    pixelEditor.ctrl.setTool('fill')
    syncPixelEditorUi()
    updatePixelCursorInfo('四连通填充：点击像素即可仅向上下左右四邻域填充同色区域')
  }
}
if ($('pxToolSelect')) {
  $('pxToolSelect').onclick = () => {
    if (!pixelEditor.ctrl) return
    pixelEditor.ctrl.setTool('select')
    syncPixelEditorUi()
    updatePixelCursorInfo('框选工具：拖动选取矩形区域进行复制、剪切、粘贴预览或选区变换')
  }
}
if ($('pxCopyBtn')) {
  $('pxCopyBtn').onclick = () => {
    if (!pixelEditor.doc || pixelEditor.pastePreview) return
    const res = copySelectionFromDoc(pixelEditor.doc, pixelEditor.selectionRect)
    if (!res.ok) {
      updatePixelCursorInfo(res.reason)
      return
    }
    pixelEditor.clipboard = res.clipboard
    syncPixelEditorUi()
    updatePixelCursorInfo(`已复制选区 ${res.clipboard.width}×${res.clipboard.height} 到剪贴板（原像素未改动）`)
  }
}
if ($('pxCutBtn')) {
  $('pxCutBtn').onclick = () => {
    if (!pixelEditor.doc || pixelEditor.pastePreview) return
    const res = cutSelectionFromDoc(pixelEditor.doc, pixelEditor.selectionRect)
    if (!res.ok) {
      updatePixelCursorInfo(res.reason)
      return
    }
    pixelEditor.clipboard = res.clipboard
    syncPixelEditorUi()
    updatePixelCursorInfo(`已剪切选区 ${res.clipboard.width}×${res.clipboard.height}（单步原子事务，可一次撤销恢复）`)
  }
}
if ($('pxClearSelBtn')) {
  $('pxClearSelBtn').onclick = () => {
    pixelEditor.selectionRect = null
    pixelEditor.selectAnchor = null
    syncPixelEditorUi()
    updatePixelCursorInfo('已清除当前选区')
  }
}
if ($('pxPasteBtn')) {
  $('pxPasteBtn').onclick = () => {
    if (!pixelEditor.doc || !pixelEditor.clipboard) return
    const startX = pixelEditor.selectionRect ? pixelEditor.selectionRect.x : 0
    const startY = pixelEditor.selectionRect ? pixelEditor.selectionRect.y : 0
    pixelEditor.pastePreview = {
      x: startX,
      y: startY,
      width: pixelEditor.clipboard.width,
      height: pixelEditor.clipboard.height,
      pixels: new Uint8Array(pixelEditor.clipboard.pixels)
    }
    if ($('pxPasteX')) $('pxPasteX').value = String(startX)
    if ($('pxPasteY')) $('pxPasteY').value = String(startY)
    syncPixelEditorUi()
    updatePixelCursorInfo('已进入粘贴预览：可拖动或输入坐标定位，确认前不会修改画布像素')
  }
}
if ($('pxPasteX')) {
  $('pxPasteX').oninput = () => {
    if (!pixelEditor.pastePreview) return
    const v = Number($('pxPasteX').value)
    if (Number.isFinite(v)) {
      pixelEditor.pastePreview.x = Math.trunc(v)
      syncPixelEditorUi()
    }
  }
}
if ($('pxPasteY')) {
  $('pxPasteY').oninput = () => {
    if (!pixelEditor.pastePreview) return
    const v = Number($('pxPasteY').value)
    if (Number.isFinite(v)) {
      pixelEditor.pastePreview.y = Math.trunc(v)
      syncPixelEditorUi()
    }
  }
}
if ($('pxPasteCancelBtn')) {
  $('pxPasteCancelBtn').onclick = () => {
    if (!pixelEditor.pastePreview) return
    pixelEditor.pastePreview = null
    pixelEditor.pasteDrag = null
    syncPixelEditorUi()
    updatePixelCursorInfo('已取消粘贴预览（画布像素与撤销栈均未改动）')
  }
}
if ($('pxPasteConfirmBtn')) {
  $('pxPasteConfirmBtn').onclick = async () => {
    if (!pixelEditor.doc || !pixelEditor.pastePreview) return
    const pv = pixelEditor.pastePreview
    const bounds = inspectPasteBounds(pixelEditor.doc.width, pixelEditor.doc.height, pv.x, pv.y, pv.width, pv.height)
    let overflowMode = null
    if (bounds.hasOverflow) {
      const choice = await askPixelOverflowChoice('粘贴', bounds)
      if (choice === 'cancel' || !pixelEditor.doc || !pixelEditor.pastePreview) return
      overflowMode = choice
    }
    const res = commitPasteToDoc(pixelEditor.doc, pv, pv.x, pv.y, { overflowMode })
    if (!res.ok) {
      updatePixelCursorInfo(`粘贴失败：${res.reason}`)
      return
    }
    pixelEditor.pastePreview = null
    pixelEditor.pasteDrag = null
    pixelEditor.selectionRect = res.selectionRect
    syncPixelEditorUi()
    const modeLabel = res.mode === 'expand'
      ? `已扩画布至 ${pixelEditor.doc.width}×${pixelEditor.doc.height} 并完整粘贴`
      : (res.mode === 'clip' ? '已按用户选择裁剪超出部分并粘贴' : '已完成粘贴')
    updatePixelCursorInfo(`${modeLabel}（单步事务，可一次撤销）`)
  }
}

async function runPixelTransform(kind) {
  if (!pixelEditor.doc || pixelEditor.pastePreview) return
  let res = transformPixelDoc(pixelEditor.doc, kind, pixelEditor.selectionRect)
  if (!res.ok && res.code === 'TRANSFORM_OVERFLOW_CONFIRMATION_REQUIRED') {
    const choice = await askPixelOverflowChoice('选区变换', res.bounds)
    if (choice === 'cancel' || !pixelEditor.doc) return
    res = transformPixelDoc(pixelEditor.doc, kind, pixelEditor.selectionRect, { overflowMode: choice })
  }
  if (!res.ok) {
    updatePixelCursorInfo(`变换失败：${res.reason}`)
    return
  }
  pixelEditor.selectionRect = res.selectionRect
  syncPixelEditorUi()
  const names = {
    flipH: '水平翻转',
    flipV: '垂直翻转',
    rotateCw90: '顺时针 90° 旋转',
    rotateCcw90: '逆时针 90° 旋转'
  }
  const scopeText = res.scope === 'selection' ? '选区' : '整图'
  updatePixelCursorInfo(`已完成${scopeText}${names[kind]}（当前尺寸 ${pixelEditor.doc.width}×${pixelEditor.doc.height}，可一次撤销）`)
}

if ($('pxFlipHBtn')) $('pxFlipHBtn').onclick = () => runPixelTransform('flipH')
if ($('pxFlipVBtn')) $('pxFlipVBtn').onclick = () => runPixelTransform('flipV')
if ($('pxRotCwBtn')) $('pxRotCwBtn').onclick = () => runPixelTransform('rotateCw90')
if ($('pxRotCcwBtn')) $('pxRotCcwBtn').onclick = () => runPixelTransform('rotateCcw90')

// P05: Background Removal & Palette Batch Recolor panels
if ($('pxRemixBgBtn')) {
  $('pxRemixBgBtn').onclick = () => {
    if (!pixelEditor.doc) return
    if (pixelEditor.remixPanel === 'bg') {
      closeRemixPanels()
      syncPixelEditorUi()
      return
    }
    pixelEditor.pastePreview = null
    pixelEditor.pasteDrag = null
    pixelEditor.remixPanel = 'bg'
    pixelEditor.recolorPreview = null
    // Default sample color from corner (0,0) if non-transparent, otherwise current brush color
    const corner = pixelEditor.doc.getPixel(0, 0)
    if ($('pxBgColor')) {
      $('pxBgColor').value = (corner && corner[3] > 0) ? rgbaToHex(corner) : rgbaToHex(pixelEditor.ctrl.state.color)
    }
    refreshBgRemovalPreview()
    syncPixelEditorUi()
    updatePixelCursorInfo('去底预览已开启：右键画布或调整取样色/容差/模式，确认应用前不改动像素')
  }
}
if ($('pxBgSampleBtn')) {
  $('pxBgSampleBtn').onclick = () => {
    if (!pixelEditor.ctrl || !$('pxBgColor')) return
    $('pxBgColor').value = rgbaToHex(pixelEditor.ctrl.state.color)
    refreshBgRemovalPreview()
    syncPixelEditorUi()
  }
}
for (const bgInputId of ['pxBgColor', 'pxBgTol', 'pxBgMode', 'pxBgPreviewToggle']) {
  if ($(bgInputId)) {
    const handler = () => {
      refreshBgRemovalPreview()
      syncPixelEditorUi()
    }
    $(bgInputId).oninput = handler
    $(bgInputId).onchange = handler
  }
}
if ($('pxBgCancelBtn')) {
  $('pxBgCancelBtn').onclick = () => {
    closeRemixPanels()
    syncPixelEditorUi()
    updatePixelCursorInfo('已取消去底预览（画布像素与撤销栈均未改动）')
  }
}
if ($('pxBgApplyBtn')) {
  $('pxBgApplyBtn').onclick = () => {
    if (!pixelEditor.doc) return
    const sampleColor = parseHexColor($('pxBgColor')?.value || '#ffffff', 255)
    const tolerance = Number($('pxBgTol')?.value ?? 0)
    const mode = $('pxBgMode')?.value === 'global' ? 'global' : 'boundary'
    const res = applyBackgroundRemoval(pixelEditor.doc, {
      sampleColor,
      tolerance,
      mode,
      selectionRect: pixelEditor.selectionRect
    })
    closeRemixPanels()
    syncPixelEditorUi()
    if (!res.ok) {
      updatePixelCursorInfo(`去底失败：${res.reason}`)
    } else if (res.committed) {
      const modeLabel = mode === 'boundary' ? '仅边界连通' : '全图模式'
      updatePixelCursorInfo(`去底完成（${modeLabel}）：清除 ${res.removedCount} 像素（单步事务，可一次撤销）`)
    } else {
      updatePixelCursorInfo('没有匹配到可清除的背景像素')
    }
  }
}

if ($('pxRemixPaletteBtn')) {
  $('pxRemixPaletteBtn').onclick = () => {
    if (!pixelEditor.doc) return
    if (pixelEditor.remixPanel === 'palette') {
      closeRemixPanels()
      syncPixelEditorUi()
      return
    }
    pixelEditor.pastePreview = null
    pixelEditor.pasteDrag = null
    pixelEditor.remixPanel = 'palette'
    pixelEditor.bgMaskPreview = null
    pixelEditor.recolorRules = new Map()
    renderPaletteRows()
    syncPixelEditorUi()
    updatePixelCursorInfo('色板与批量换色已开启：所有映射基于原像素同时执行，默认保留原 Alpha，应用前不改动像素')
  }
}
if ($('pxRecolorPreserveAlpha')) {
  $('pxRecolorPreserveAlpha').onchange = () => {
    renderPaletteRows()
    syncPixelEditorUi()
  }
}
if ($('pxRecolorPreviewToggle')) {
  $('pxRecolorPreviewToggle').onchange = () => {
    refreshRecolorPreviewOnly()
    syncPixelEditorUi()
  }
}
if ($('pxRecolorResetBtn')) {
  $('pxRecolorResetBtn').onclick = () => {
    pixelEditor.recolorRules = new Map()
    renderPaletteRows()
    syncPixelEditorUi()
    updatePixelCursorInfo('已重置全部换色映射')
  }
}
if ($('pxRecolorCancelBtn')) {
  $('pxRecolorCancelBtn').onclick = () => {
    closeRemixPanels()
    syncPixelEditorUi()
    updatePixelCursorInfo('已取消批量换色预览（画布像素与撤销栈均未改动）')
  }
}
if ($('pxRecolorApplyBtn')) {
  $('pxRecolorApplyBtn').onclick = () => {
    if (!pixelEditor.doc) return
    const mappings = buildActiveRecolorMappings()
    const preserveAlpha = $('pxRecolorPreserveAlpha') ? $('pxRecolorPreserveAlpha').checked : true
    const res = applyBatchRecolor(pixelEditor.doc, mappings, {
      preserveAlpha,
      selectionRect: pixelEditor.selectionRect
    })
    closeRemixPanels()
    syncPixelEditorUi()
    if (!res.ok) {
      updatePixelCursorInfo(`批量换色失败：${res.reason}`)
    } else if (res.committed) {
      updatePixelCursorInfo(`批量换色完成：同时映射改动 ${res.changedCount} 像素（单步事务，可一次撤销）`)
    } else {
      updatePixelCursorInfo('未配置有效换色映射或目标色与原色一致，未修改像素')
    }
  }
}
if ($('pxPresetSelect')) {
  $('pxPresetSelect').onchange = () => {
    renderPresetSwatches()
  }
}

if ($('erase')) {
  $('erase').onchange = () => {
    if (!pixelEditor.ctrl) return
    pixelEditor.ctrl.setTool($('erase').checked ? 'eraser' : 'brush')
    syncPixelEditorUi()
  }
}
if ($('color')) {
  $('color').oninput = () => {
    if (!pixelEditor.ctrl) return
    pixelEditor.ctrl.setHexColor($('color').value)
    if (pixelEditor.ctrl.state.tool === 'eraser') pixelEditor.ctrl.setTool('brush')
    syncPixelEditorUi()
  }
}
if ($('pxAlpha')) {
  $('pxAlpha').oninput = () => {
    if (!pixelEditor.ctrl) return
    pixelEditor.ctrl.setAlpha(Number($('pxAlpha').value))
    syncPixelEditorUi()
  }
}
if ($('pxZoom')) {
  $('pxZoom').onchange = () => {
    if (!pixelEditor.ctrl) return
    pixelEditor.ctrl.setZoom(Number($('pxZoom').value))
    syncPixelEditorUi()
  }
}
if ($('pxGrid')) {
  $('pxGrid').onchange = () => {
    if (!pixelEditor.ctrl) return
    pixelEditor.ctrl.setShowGrid($('pxGrid').checked)
    syncPixelEditorUi()
  }
}
if ($('pxUndo')) {
  $('pxUndo').onclick = () => {
    if (!pixelEditor.doc) return
    if (pixelEditor.pastePreview) {
      pixelEditor.pastePreview = null
      pixelEditor.pasteDrag = null
    }
    const res = pixelEditor.doc.undo()
    if (pixelEditor.selectionRect) {
      pixelEditor.selectionRect = clampSelectionToDoc(pixelEditor.selectionRect, pixelEditor.doc.width, pixelEditor.doc.height)
    }
    if (pixelEditor.remixPanel === 'bg') refreshBgRemovalPreview()
    else if (pixelEditor.remixPanel === 'palette') { pixelEditor.recolorRules = new Map(); renderPaletteRows() }
    syncPixelEditorUi()
    if (res.ok) {
      const detail = res.entry.type === 'snapshot'
        ? `恢复尺寸 ${pixelEditor.doc.width}×${pixelEditor.doc.height}`
        : `恢复 ${res.entry.changes.length} 像素`
      updatePixelCursorInfo(`已撤销 1 步（${detail}）`)
    }
  }
}
if ($('pxRedo')) {
  $('pxRedo').onclick = () => {
    if (!pixelEditor.doc) return
    if (pixelEditor.pastePreview) {
      pixelEditor.pastePreview = null
      pixelEditor.pasteDrag = null
    }
    const res = pixelEditor.doc.redo()
    if (pixelEditor.selectionRect) {
      pixelEditor.selectionRect = clampSelectionToDoc(pixelEditor.selectionRect, pixelEditor.doc.width, pixelEditor.doc.height)
    }
    if (pixelEditor.remixPanel === 'bg') refreshBgRemovalPreview()
    else if (pixelEditor.remixPanel === 'palette') { pixelEditor.recolorRules = new Map(); renderPaletteRows() }
    syncPixelEditorUi()
    if (res.ok) {
      const detail = res.entry.type === 'snapshot'
        ? `恢复尺寸 ${pixelEditor.doc.width}×${pixelEditor.doc.height}`
        : `应用 ${res.entry.changes.length} 像素`
      updatePixelCursorInfo(`已重做 1 步（${detail}）`)
    }
  }
}

$('pixel').oncancel = e => {
  e.preventDefault()
  closePixelEditor()
}
$('dismiss').onclick = closePixelEditor

$('png').onclick = () => {
  if (!pixelEditor.doc) return
  cancelPendingPixelStroke()
  const pngBytes = pixelEditor.doc.toPngBytes()
  const baseName = pixelEditor.assetName ? pixelEditor.assetName.replace(/\.png$/i, '') : 'tile'
  download(new Blob([pngBytes], { type: 'image/png' }), `${baseName}.png`)
}

$('apply').onclick = () => {
  if (!pixelEditor.doc || pixelEditor.mode !== 'v1') return
  cancelPendingPixelStroke()
  const token = pixelEditor.jobToken
  const canApply = !token || session.canApplyJob(token)
  const dataUrl = pixelEditor.doc.toDataUrl()
  closePixelEditor()
  if (!canApply) return
  try { append([dataUrl]) } catch (e) { say(e.message) }
}

if ($('pxDeriveBtn')) {
  $('pxDeriveBtn').onclick = async () => {
    if (!pixelEditor.doc || pixelEditor.mode !== 'v2' || !session.state.projectId) return
    cancelPendingPixelStroke()
    const token = pixelEditor.jobToken
    if (token && !session.canApplyJob(token)) { closePixelEditor(); return }
    const pngBytes = pixelEditor.doc.toPngBytes()
    const before = structuredClone(currentDoc())
    const derived = deriveAssetCopyInDoc(before, pixelEditor.assetId, pngBytes)
    if (!derived.ok) { say(derived.reason); return }
    try {
      await uploadProjectObjects(session.state.projectId, new Map([[derived.objectHash, derived.pngBytes]]))
      if (token && !session.canApplyJob(token)) { closePixelEditor(); return }
      selectedAssetId = derived.asset.id
      record(before, derived.doc)
      closePixelEditor()
      render()
      hint(`已派生像素副本「${derived.asset.name}」（原件保持只读不变）`)
    } catch (err) {
      if (!token || session.canApplyJob(token)) say('派生副本上传失败：' + formatApiError(err))
    }
  }
}

if ($('pxReplaceBtn')) {
  $('pxReplaceBtn').onclick = async () => {
    if (!pixelEditor.doc || pixelEditor.mode !== 'v2' || !session.state.projectId) return
    cancelPendingPixelStroke()
    const token = pixelEditor.jobToken
    if (token && !session.canApplyJob(token)) { closePixelEditor(); return }
    const ok = await askPixelReplaceConfirm(pixelEditor.assetName, pixelEditor.sourceHash)
    if (!ok) return
    if (token && !session.canApplyJob(token)) { closePixelEditor(); return }
    const pngBytes = pixelEditor.doc.toPngBytes()
    const before = structuredClone(currentDoc())
    const replaced = replaceAssetCurrentInDoc(before, pixelEditor.assetId, pngBytes, { confirmed: true })
    if (!replaced.ok) { say(replaced.reason); return }
    try {
      await uploadProjectObjects(session.state.projectId, new Map([[replaced.objectHash, replaced.pngBytes]]))
      if (token && !session.canApplyJob(token)) { closePixelEditor(); return }
      record(before, replaced.doc)
      closePixelEditor()
      render()
      hint(`已替换「${replaced.asset.name}」的当前显示图（只读原件 #${replaced.sourceHash.slice(0, 8)} 保持不变）`)
    } catch (err) {
      if (!token || session.canApplyJob(token)) say('替换保存失败：' + formatApiError(err))
    }
  }
}

$('bundle').onclick = async () => {
  if (!isV1() || player !== null || switching) return
  const job = session.beginJob('bundle')
  try {
    const doc = structuredClone(currentDoc())
    if (!valid(doc)) throw Error('请检查世界名、角色、台词和落点')
    await Promise.all(doc.tiles.map(src => images.get(src).decode()))
    if (!session.canApplyJob(job.token)) return
    const zip = new JSZip()
    const count = 8 + doc.tiles.length
    const atlas = canvas(256, 32 * Math.ceil(count / 8))
    const g = atlas.getContext('2d')
    for (let i = 0; i < count; i++) {
      g.save()
      g.translate((i % 8) * 32, Math.floor(i / 8) * 32)
      tile(g, i)
      g.restore()
    }
    zip.file('atlas.png', atlas.toDataURL().split(',')[1], { base64: true })
    const put = (name, data) => zip.file(name, JSON.stringify(data, null, 2))
    put('manifest.json', {
      format: 'packforge-resource/1',
      name: doc.name,
      atlas: 'atlas.png',
      tileSize: 32,
      columns: 8,
      count,
      map: 'map.json',
      characters: 'characters.json'
    })
    put('map.json', {
      width: W,
      height: H,
      tiles: doc.cells,
      collision: doc.cells.map((_, i) => (walk(doc, i) ? 0 : 1)),
      spawn: doc.start,
      playerSprite: 6
    })
    put('characters.json', [{ id: 'npc_1', name: doc.actor, cell: doc.npc, sprite: 7, dialogue: doc.line }])
    const blob = await zip.generateAsync({ type: 'blob' })
    if (!session.canApplyJob(job.token)) return
    download(blob, 'packforge.zip')
    hint('已生成图集、地图与角色资源包')
  } catch (err) {
    if (session.canApplyJob(job.token)) say(formatApiError(err))
  } finally {
    session.endJob(job.token)
  }
}

// ─── P06: Multi-Frame Walk-Cycle Sprite & Animation Preview Workbench ───

let walkState = {
  assetId: null,
  assetName: '',
  rgba: null,
  width: 0,
  height: 0,
  frames: [],
  selectedFrameId: null,
  loop: true,
  onionSkin: false,
  onionOpacity: 0.35,
  showAnchor: true,
  filterDir: 'all',
  playDir: 'down',
  playing: false,
  playStartTs: 0,
  playManualIdx: 0,
  playRafId: 0,
  draggedFrameId: null,
  jobToken: null
}

function stopWalkPlayback() {
  walkState.playing = false
  if (walkState.playRafId) {
    cancelAnimationFrame(walkState.playRafId)
    walkState.playRafId = 0
  }
  if ($('walkPlayBtn')) $('walkPlayBtn').textContent = '▶ 播放'
}

function closeWalkAnimDialog() {
  stopWalkPlayback()
  if (walkState.jobToken) {
    session.endJob(walkState.jobToken)
  }
  walkState = {
    assetId: null,
    assetName: '',
    rgba: null,
    width: 0,
    height: 0,
    frames: [],
    selectedFrameId: null,
    loop: true,
    onionSkin: false,
    onionOpacity: 0.35,
    showAnchor: true,
    filterDir: 'all',
    playDir: 'down',
    playing: false,
    playStartTs: 0,
    playManualIdx: 0,
    playRafId: 0,
    draggedFrameId: null,
    jobToken: null
  }
  if ($('walkAnimDialog')?.open) $('walkAnimDialog').close()
}

function getWalkPlaySequence() {
  if (walkState.playDir === 'all') return walkState.frames
  return walkState.frames.filter(f => f.direction === walkState.playDir)
}

function getWalkFilteredFrames() {
  const dir = walkState.filterDir
  if (dir === 'all') return walkState.frames
  if (dir === 'unassigned') return walkState.frames.filter(f => !f.direction)
  return walkState.frames.filter(f => f.direction === dir)
}

function renderWalkMissingBanner(errorMsg = '') {
  const box = $('walkMissingReport')
  if (!box) return
  if (errorMsg) {
    box.textContent = errorMsg
    box.className = 'walk-missing-report is-error'
    return
  }
  const analysis = analyzeWalkDirections(walkState.frames)
  if (walkState.frames.length === 0) {
    box.textContent = '尚未创建行走帧：可设置格宽高与行方向后点击「由切片创建帧」（缺方向仅报告，不会生成虚假帧）。'
    box.className = 'walk-missing-report is-warn'
    return
  }
  const dirCounts = WALK_DIRECTIONS.map(d => `${d}:${analysis.byDirection[d].length}`).join(' / ')
  const transText = analysis.transparentFrameIds.length > 0
    ? ` · 透明帧：${analysis.transparentFrameIds.join(', ')}`
    : ''
  if (analysis.missingDirections.length > 0) {
    box.textContent = `缺少方向：${analysis.missingDirections.join('、')}（仅报告，不生成虚假帧） · 统计 ${dirCounts}${transText}`
    box.className = 'walk-missing-report is-warn'
  } else {
    box.textContent = `四方向完整（${dirCounts}） · 共 ${walkState.frames.length} 帧${transText}`
    box.className = 'walk-missing-report'
  }
}

function renderWalkFrameStage() {
  const c = $('walkFrameCanvas')
  const statusEl = $('walkOnionStatus')
  if (!c) return
  const fr = walkState.frames.find(f => f.id === walkState.selectedFrameId) || null
  if (!fr || !walkState.rgba) {
    c.width = 96
    c.height = 96
    c.style.width = '96px'
    c.style.height = '96px'
    const g = c.getContext('2d')
    if (g) g.clearRect(0, 0, c.width, c.height)
    if (statusEl) statusEl.textContent = '未选中帧'
    return
  }

  const cleanPixels = extractCleanFramePixels(walkState.rgba, walkState.width, walkState.height, fr)
  const tempDoc = createPixelDocument(fr.w, fr.h, cleanPixels)
  const zoom = Math.max(2, Math.min(8, Math.floor(Math.min(180 / Math.max(1, fr.w), 180 / Math.max(1, fr.h)))))

  let onionSkinPixels = null
  let onionSkinWidth = 0
  let onionSkinHeight = 0
  let prevFrame = null
  if (walkState.onionSkin) {
    prevFrame = getPreviousOnionSkinFrame(walkState.frames, fr.id, { sameDirectionOnly: true })
    if (prevFrame) {
      onionSkinPixels = extractCleanFramePixels(walkState.rgba, walkState.width, walkState.height, prevFrame)
      onionSkinWidth = prevFrame.w
      onionSkinHeight = prevFrame.h
    }
  }

  renderPixelDocumentToCanvas(c, tempDoc, {
    zoom,
    showGrid: zoom >= 4,
    onionSkinPixels,
    onionSkinWidth,
    onionSkinHeight,
    onionSkinOpacity: walkState.onionOpacity,
    anchorMarker: walkState.showAnchor ? { x: fr.anchorX, y: fr.anchorY } : null
  })

  if (statusEl) {
    if (walkState.onionSkin) {
      statusEl.textContent = prevFrame
        ? `已开启上一帧半透明参考：${prevFrame.id}（不透明度 ${Math.round(walkState.onionOpacity * 100)}%，仅预览显示，绝不烘入导出图）`
        : '已开启上一帧半透明参考：当前帧为该方向首帧，无上一帧可叠影（导出图永不烘入叠影）'
    } else {
      statusEl.textContent = `当前帧 ${fr.id} · ${fr.w}×${fr.h} · ${fr.transparent ? '透明帧' : '不透明/含像素'} · 锚点 (${fr.anchorX}, ${fr.anchorY})`
    }
  }
}

function renderWalkAnimPreviewFrame(frameObj, seqIndex, seqLen, extraNote = '') {
  const c = $('walkAnimPreviewCanvas')
  const statusEl = $('walkPlayStatus')
  if (!c) return
  if (!frameObj || !walkState.rgba) {
    c.width = 96
    c.height = 96
    c.style.width = '96px'
    c.style.height = '96px'
    const g = c.getContext('2d')
    if (g) {
      g.fillStyle = '#141e27'
      g.fillRect(0, 0, c.width, c.height)
    }
    if (statusEl) {
      const dirLabel = walkState.playDir === 'all' ? '全部' : walkState.playDir
      statusEl.textContent = `方向「${dirLabel}」暂无帧（不生成虚假帧）`
    }
    return
  }
  const cleanPixels = extractCleanFramePixels(walkState.rgba, walkState.width, walkState.height, frameObj)
  const tempDoc = createPixelDocument(frameObj.w, frameObj.h, cleanPixels)
  const zoom = Math.max(2, Math.min(6, Math.floor(Math.min(140 / Math.max(1, frameObj.w), 140 / Math.max(1, frameObj.h)))))
  renderPixelDocumentToCanvas(c, tempDoc, {
    zoom,
    showGrid: false,
    anchorMarker: walkState.showAnchor ? { x: frameObj.anchorX, y: frameObj.anchorY } : null
  })
  if (statusEl) {
    const transMark = frameObj.transparent ? ' · 透明帧' : ''
    const loopMark = walkState.loop ? '循环' : '单次'
    const noteText = extraNote ? ` · ${extraNote}` : ''
    statusEl.textContent = `方向 ${frameObj.direction || '未分配'} · 第 ${seqIndex + 1}/${seqLen} 帧 · ${frameObj.id} · ${frameObj.durationMs} ms${transMark} · ${loopMark}${noteText}`
  }
}

function renderWalkAnimPreviewStatic() {
  const seq = getWalkPlaySequence()
  if (seq.length === 0) {
    renderWalkAnimPreviewFrame(null, -1, 0)
    return
  }
  const safeIdx = ((walkState.playManualIdx % seq.length) + seq.length) % seq.length
  walkState.playManualIdx = safeIdx
  renderWalkAnimPreviewFrame(seq[safeIdx], safeIdx, seq.length)
}

function tickWalkPlayback(nowTs) {
  if (!walkState.playing) return
  const seq = getWalkPlaySequence()
  if (seq.length === 0) {
    stopWalkPlayback()
    renderWalkAnimPreviewStatic()
    return
  }
  const elapsed = Math.max(0, nowTs - walkState.playStartTs)
  const resolved = resolvePlaybackFrameAtTime(seq, elapsed, { loop: walkState.loop })
  walkState.playManualIdx = Math.max(0, resolved.index)
  renderWalkAnimPreviewFrame(
    resolved.frame,
    resolved.index,
    seq.length,
    resolved.finished ? '已播完' : '播放中'
  )
  if (resolved.finished && !walkState.loop) {
    stopWalkPlayback()
    return
  }
  walkState.playRafId = requestAnimationFrame(tickWalkPlayback)
}

function renderWalkInspector() {
  const fr = walkState.frames.find(f => f.id === walkState.selectedFrameId) || null
  const hasFrame = Boolean(fr)
  if ($('walkFrameIdVal')) $('walkFrameIdVal').textContent = fr ? fr.id : '—'
  if ($('walkFrameRectVal')) {
    $('walkFrameRectVal').textContent = fr
      ? `(${fr.x}, ${fr.y}) ${fr.w}×${fr.h}${fr.transparent ? ' · 透明帧' : ''}`
      : '请先选择或创建帧'
  }
  for (const id of ['walkFrameDir', 'walkFrameDuration', 'walkFrameAnchorX', 'walkFrameAnchorY', 'walkDupFrameBtn', 'walkDelFrameBtn', 'walkMoveUpBtn', 'walkMoveDownBtn']) {
    if ($(id)) $(id).disabled = !hasFrame
  }
  if (fr) {
    if ($('walkFrameDir')) $('walkFrameDir').value = fr.direction || ''
    if ($('walkFrameDuration')) $('walkFrameDuration').value = String(fr.durationMs ?? 0)
    if ($('walkFrameAnchorX')) $('walkFrameAnchorX').value = String(fr.anchorX ?? 0)
    if ($('walkFrameAnchorY')) $('walkFrameAnchorY').value = String(fr.anchorY ?? 0)
  }
  const hasAny = walkState.frames.length > 0
  if ($('walkExportSingleBtn')) $('walkExportSingleBtn').disabled = !hasFrame
  if ($('walkExportSheetBtn')) $('walkExportSheetBtn').disabled = !hasAny
  if ($('walkExportIndexBtn')) $('walkExportIndexBtn').disabled = !hasAny
  if ($('walkExportBundleBtn')) $('walkExportBundleBtn').disabled = !hasAny
}

function renderWalkFrameList() {
  const listEl = $('walkFrameList')
  if (!listEl) return
  listEl.replaceChildren()
  const visible = getWalkFilteredFrames()
  if (visible.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'asset-empty'
    empty.textContent = walkState.frames.length === 0
      ? '暂无帧，点击上方「由切片创建帧」生成。'
      : '当前方向筛选下暂无帧（不会自动生成虚假帧）。'
    listEl.append(empty)
    return
  }

  for (let i = 0; i < visible.length; i++) {
    const fr = visible[i]
    const card = document.createElement('div')
    card.className = 'walk-frame-card'
      + (fr.id === walkState.selectedFrameId ? ' active' : '')
      + (fr.transparent ? ' is-transparent' : '')
    card.draggable = true
    card.dataset.frameId = fr.id
    card.dataset.direction = fr.direction || ''
    card.dataset.durationMs = String(fr.durationMs ?? 0)
    card.dataset.transparent = fr.transparent ? '1' : '0'
    card.dataset.order = String(i)

    const thumb = document.createElement('canvas')
    thumb.className = 'walk-frame-thumb'
    thumb.width = fr.w
    thumb.height = fr.h
    if (walkState.rgba) {
      const fpx = extractCleanFramePixels(walkState.rgba, walkState.width, walkState.height, fr)
      const tg = thumb.getContext('2d')
      if (tg) tg.putImageData(new ImageData(new Uint8ClampedArray(fpx), fr.w, fr.h), 0, 0)
    }

    const meta = document.createElement('div')
    meta.className = 'walk-frame-meta'

    const title = document.createElement('div')
    title.className = 'walk-frame-title'
    title.textContent = `#${i} ${fr.id}`

    const sub = document.createElement('div')
    sub.className = 'walk-frame-sub'

    const dirBadge = document.createElement('span')
    dirBadge.className = 'walk-badge'
    dirBadge.textContent = fr.direction || '未分配'

    const durBadge = document.createElement('span')
    durBadge.className = 'walk-badge'
    durBadge.textContent = `${fr.durationMs} ms`

    const ancBadge = document.createElement('span')
    ancBadge.className = 'walk-badge'
    ancBadge.textContent = `锚(${fr.anchorX},${fr.anchorY})`

    sub.append(dirBadge, durBadge, ancBadge)
    if (fr.transparent) {
      const trBadge = document.createElement('span')
      trBadge.className = 'walk-badge is-trans'
      trBadge.textContent = '透明帧'
      sub.append(trBadge)
    }

    meta.append(title, sub)
    card.append(thumb, meta)

    card.onclick = () => {
      walkState.selectedFrameId = fr.id
      if (fr.direction && walkState.playDir !== 'all' && walkState.playDir !== fr.direction) {
        walkState.playDir = fr.direction
        if ($('walkPlayDir')) $('walkPlayDir').value = fr.direction
      }
      const seq = getWalkPlaySequence()
      const idxInSeq = seq.findIndex(f => f.id === fr.id)
      if (idxInSeq >= 0) walkState.playManualIdx = idxInSeq
      renderWalkDialogAll()
    }

    card.ondragstart = e => {
      walkState.draggedFrameId = fr.id
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'move'
        e.dataTransfer.setData('text/plain', fr.id)
      }
    }
    card.ondragover = e => {
      e.preventDefault()
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
      card.classList.add('is-drag-over')
    }
    card.ondragleave = () => {
      card.classList.remove('is-drag-over')
    }
    card.ondrop = e => {
      e.preventDefault()
      card.classList.remove('is-drag-over')
      const srcId = walkState.draggedFrameId || e.dataTransfer?.getData('text/plain')
      walkState.draggedFrameId = null
      if (!srcId || srcId === fr.id) return
      const srcIdx = walkState.frames.findIndex(f => f.id === srcId)
      const dstIdx = walkState.frames.findIndex(f => f.id === fr.id)
      if (srcIdx < 0 || dstIdx < 0) return
      const pos = srcIdx < dstIdx ? 'after' : 'before'
      const res = reorderFrameById(walkState.frames, srcId, fr.id, pos)
      if (res.ok) {
        walkState.frames = res.frames
        walkState.selectedFrameId = srcId
        renderWalkDialogAll()
      }
    }
    card.ondragend = () => {
      walkState.draggedFrameId = null
      for (const el of listEl.querySelectorAll('.is-drag-over')) {
        el.classList.remove('is-drag-over')
      }
    }

    listEl.append(card)
  }
}

function renderWalkDialogAll(errorMsg = '') {
  if (walkState.selectedFrameId && !walkState.frames.some(f => f.id === walkState.selectedFrameId)) {
    walkState.selectedFrameId = walkState.frames[0]?.id || null
  }
  if (!walkState.selectedFrameId && walkState.frames.length > 0) {
    walkState.selectedFrameId = walkState.frames[0].id
  }
  renderWalkMissingBanner(errorMsg)
  renderWalkInspector()
  renderWalkFrameStage()
  renderWalkFrameList()
  if (!walkState.playing) renderWalkAnimPreviewStatic()
}

async function openWalkAnimDialogForSelected() {
  if (player !== null || switching || !selectedAssetId || !isV2() || !session.state.projectId) return
  const asset = (currentDoc().assets || []).find(a => a.id === selectedAssetId)
  if (!asset) return

  closeWalkAnimDialog()
  const job = session.beginJob('walk-anim-open')
  try {
    const bytes = await fetchProjectAssetBytes(session.state.projectId, asset.currentHash, { signal: job.signal })
    if (!session.canApplyJob(job.token)) { session.endJob(job.token); return }
    const decoded = await decodePngToRgba(bytes)
    if (!session.canApplyJob(job.token)) { session.endJob(job.token); return }

    const restored = readWalkAnimationFromAsset(asset)
    walkState = {
      assetId: asset.id,
      assetName: asset.name,
      rgba: decoded.pixels,
      width: decoded.width,
      height: decoded.height,
      frames: restored.frames,
      selectedFrameId: restored.frames[0]?.id || null,
      loop: restored.loop,
      onionSkin: false,
      onionOpacity: 0.35,
      showAnchor: true,
      filterDir: 'all',
      playDir: restored.presentDirections[0] || 'down',
      playing: false,
      playStartTs: 0,
      playManualIdx: 0,
      playRafId: 0,
      draggedFrameId: null,
      jobToken: job.token
    }

    const defaultW = asset.sliceConfig?.cellW ?? restored.frames[0]?.w ?? Math.min(16, decoded.width)
    const defaultH = asset.sliceConfig?.cellH ?? restored.frames[0]?.h ?? Math.min(24, decoded.height)
    if ($('walkDialogTitle')) $('walkDialogTitle').textContent = `多帧行走图与动画预览 · ${asset.name}`
    if ($('walkAssetInfo')) {
      $('walkAssetInfo').textContent = `素材：${asset.name} · ${decoded.width} × ${decoded.height} px · 原件摘要 #${asset.sourceHash.slice(0, 12)}`
    }
    if ($('walkSliceW')) $('walkSliceW').value = String(defaultW)
    if ($('walkSliceH')) $('walkSliceH').value = String(defaultH)
    if ($('walkRowDirs')) $('walkRowDirs').value = 'down,left,right,up'
    if ($('walkColDurs')) $('walkColDurs').value = '80,120,200'
    if ($('walkLoopToggle')) $('walkLoopToggle').checked = walkState.loop
    if ($('walkOnionToggle')) $('walkOnionToggle').checked = false
    if ($('walkOnionOpacity')) $('walkOnionOpacity').value = '0.35'
    if ($('walkShowAnchorToggle')) $('walkShowAnchorToggle').checked = true
    if ($('walkFilterDir')) $('walkFilterDir').value = 'all'
    if ($('walkPlayDir')) $('walkPlayDir').value = walkState.playDir

    $('walkAnimDialog').showModal()
    renderWalkDialogAll()
  } catch (err) {
    session.endJob(job.token)
    if (session.canApplyJob(job.token)) say('打开行走图工作台失败：' + formatApiError(err))
  }
}

if ($('assetWalkAnimBtn')) {
  $('assetWalkAnimBtn').onclick = openWalkAnimDialogForSelected
}

if ($('walkInitSliceBtn')) {
  $('walkInitSliceBtn').onclick = () => {
    if (!walkState.rgba) return
    stopWalkPlayback()
    const cellW = Number($('walkSliceW')?.value)
    const cellH = Number($('walkSliceH')?.value)
    const rowDirs = String($('walkRowDirs')?.value || '')
      .split(/[,，\s]+/)
      .map(s => s.trim().toLowerCase())
      .filter(Boolean)
    const colDurs = String($('walkColDurs')?.value || '')
      .split(/[,，\s]+/)
      .map(s => Number(s.trim()))
      .filter(n => Number.isInteger(n) && n >= 0)

    const asset = (currentDoc().assets || []).find(a => a.id === walkState.assetId)
    const reuseExisting = Array.isArray(asset?.frames) &&
      asset.frames.length > 0 &&
      asset.frames.every(f => f.w === cellW && f.h === cellH)

    const created = createWalkFramesFromSlices(
      reuseExisting
        ? { frames: asset.frames, width: walkState.width, height: walkState.height }
        : { width: walkState.width, height: walkState.height },
      {
        cellW,
        cellH,
        rgba: walkState.rgba,
        rowDirections: rowDirs.length > 0 ? rowDirs : WALK_DIRECTIONS,
        colDurationsMs: colDurs.length > 0 ? colDurs : [80, 120, 200],
        loop: Boolean($('walkLoopToggle')?.checked),
        overwriteDirection: true,
        overwriteDuration: true,
        renameByDirection: !reuseExisting
      }
    )
    if (!created.ok) {
      renderWalkDialogAll(created.reason)
      return
    }
    walkState.frames = created.frames
    walkState.selectedFrameId = created.frames[0]?.id || null
    walkState.playDir = created.analysis.presentDirections[0] || 'all'
    walkState.playManualIdx = 0
    if ($('walkPlayDir')) $('walkPlayDir').value = walkState.playDir
    renderWalkDialogAll()
  }
}

if ($('walkLoopToggle')) {
  $('walkLoopToggle').onchange = () => {
    walkState.loop = Boolean($('walkLoopToggle').checked)
    if (!walkState.playing) renderWalkAnimPreviewStatic()
  }
}

if ($('walkOnionToggle')) {
  $('walkOnionToggle').onchange = () => {
    walkState.onionSkin = Boolean($('walkOnionToggle').checked)
    renderWalkFrameStage()
  }
}

if ($('walkOnionOpacity')) {
  $('walkOnionOpacity').oninput = () => {
    const v = Number($('walkOnionOpacity').value)
    if (Number.isFinite(v)) walkState.onionOpacity = Math.max(0.1, Math.min(0.8, v))
    renderWalkFrameStage()
  }
}

if ($('walkShowAnchorToggle')) {
  $('walkShowAnchorToggle').onchange = () => {
    walkState.showAnchor = Boolean($('walkShowAnchorToggle').checked)
    renderWalkFrameStage()
    if (!walkState.playing) renderWalkAnimPreviewStatic()
  }
}

if ($('walkFilterDir')) {
  $('walkFilterDir').onchange = () => {
    walkState.filterDir = $('walkFilterDir').value || 'all'
    renderWalkFrameList()
  }
}

if ($('walkPlayDir')) {
  $('walkPlayDir').onchange = () => {
    walkState.playDir = $('walkPlayDir').value || 'down'
    walkState.playManualIdx = 0
    walkState.playStartTs = performance.now()
    if (!walkState.playing) renderWalkAnimPreviewStatic()
  }
}

if ($('walkPlayBtn')) {
  $('walkPlayBtn').onclick = () => {
    if (walkState.playing) {
      stopWalkPlayback()
      renderWalkAnimPreviewStatic()
      return
    }
    const seq = getWalkPlaySequence()
    if (seq.length === 0) {
      renderWalkAnimPreviewStatic()
      return
    }
    walkState.playing = true
    walkState.playStartTs = performance.now()
    $('walkPlayBtn').textContent = '⏸ 暂停'
    walkState.playRafId = requestAnimationFrame(tickWalkPlayback)
  }
}

if ($('walkPrevFrameBtn')) {
  $('walkPrevFrameBtn').onclick = () => {
    stopWalkPlayback()
    const seq = getWalkPlaySequence()
    if (seq.length === 0) return
    walkState.playManualIdx = (walkState.playManualIdx - 1 + seq.length) % seq.length
    walkState.selectedFrameId = seq[walkState.playManualIdx].id
    renderWalkDialogAll()
  }
}

if ($('walkNextFrameBtn')) {
  $('walkNextFrameBtn').onclick = () => {
    stopWalkPlayback()
    const seq = getWalkPlaySequence()
    if (seq.length === 0) return
    walkState.playManualIdx = (walkState.playManualIdx + 1) % seq.length
    walkState.selectedFrameId = seq[walkState.playManualIdx].id
    renderWalkDialogAll()
  }
}

function applySelectedWalkFrameMetaPatch(patch) {
  if (!walkState.selectedFrameId) return
  const res = updateFrameMeta(walkState.frames, walkState.selectedFrameId, patch)
  if (!res.ok) {
    renderWalkMissingBanner(res.reason)
    return
  }
  walkState.frames = res.frames
  renderWalkDialogAll()
}

if ($('walkFrameDir')) {
  $('walkFrameDir').onchange = () => {
    applySelectedWalkFrameMetaPatch({ direction: $('walkFrameDir').value || null })
  }
}
if ($('walkFrameDuration')) {
  $('walkFrameDuration').onchange = () => {
    applySelectedWalkFrameMetaPatch({ durationMs: $('walkFrameDuration').value })
  }
}
if ($('walkFrameAnchorX')) {
  $('walkFrameAnchorX').onchange = () => {
    applySelectedWalkFrameMetaPatch({ anchorX: $('walkFrameAnchorX').value })
  }
}
if ($('walkFrameAnchorY')) {
  $('walkFrameAnchorY').onchange = () => {
    applySelectedWalkFrameMetaPatch({ anchorY: $('walkFrameAnchorY').value })
  }
}

if ($('walkDupFrameBtn')) {
  $('walkDupFrameBtn').onclick = () => {
    if (!walkState.selectedFrameId) return
    const res = duplicateFrameById(walkState.frames, walkState.selectedFrameId)
    if (!res.ok) {
      renderWalkMissingBanner(res.reason)
      return
    }
    walkState.frames = res.frames
    walkState.selectedFrameId = res.duplicatedFrame.id
    renderWalkDialogAll()
  }
}

if ($('walkDelFrameBtn')) {
  $('walkDelFrameBtn').onclick = () => {
    if (!walkState.selectedFrameId) return
    const res = deleteFrameById(walkState.frames, walkState.selectedFrameId)
    if (!res.ok) {
      renderWalkMissingBanner(res.reason)
      return
    }
    walkState.frames = res.frames
    walkState.selectedFrameId = res.frames[0]?.id || null
    renderWalkDialogAll()
  }
}

if ($('walkMoveUpBtn')) {
  $('walkMoveUpBtn').onclick = () => {
    if (!walkState.selectedFrameId) return
    const res = moveFrameRelative(walkState.frames, walkState.selectedFrameId, -1, walkState.filterDir)
    if (res.ok && res.moved) {
      walkState.frames = res.frames
      renderWalkDialogAll()
    }
  }
}

if ($('walkMoveDownBtn')) {
  $('walkMoveDownBtn').onclick = () => {
    if (!walkState.selectedFrameId) return
    const res = moveFrameRelative(walkState.frames, walkState.selectedFrameId, 1, walkState.filterDir)
    if (res.ok && res.moved) {
      walkState.frames = res.frames
      renderWalkDialogAll()
    }
  }
}

if ($('walkExportSingleBtn')) {
  $('walkExportSingleBtn').onclick = async () => {
    const fr = walkState.frames.find(f => f.id === walkState.selectedFrameId)
    if (!fr || !walkState.rgba) return
    const exported = await exportSingleFramePng(walkState.rgba, walkState.width, walkState.height, fr)
    const safeName = `${fr.id}.png`.replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]/g, '_')
    download(new Blob([exported.pngBytes], { type: 'image/png' }), safeName)
    hint(`已导出单帧 ${fr.id}（${exported.width}×${exported.height}，无参考叠影）`)
  }
}

if ($('walkExportSheetBtn')) {
  $('walkExportSheetBtn').onclick = async () => {
    if (!walkState.rgba || walkState.frames.length === 0) return
    const exported = await exportPackedSpriteSheet(
      walkState.rgba,
      walkState.width,
      walkState.height,
      walkState.frames,
      {
        assetId: walkState.assetId,
        assetName: walkState.assetName,
        loop: walkState.loop
      }
    )
    if (!exported.ok) {
      renderWalkMissingBanner(exported.reason)
      return
    }
    const baseName = (walkState.assetName || 'walk_sheet').replace(/\.png$/i, '')
    download(new Blob([exported.pngBytes], { type: 'image/png' }), `${baseName}.sheet.png`)
    hint(`已导出拼表 PNG（${exported.width}×${exported.height}，共 ${exported.index.frames.length} 帧，无参考叠影）`)
  }
}

if ($('walkExportIndexBtn')) {
  $('walkExportIndexBtn').onclick = async () => {
    if (!walkState.rgba || walkState.frames.length === 0) return
    const exported = await exportPackedSpriteSheet(
      walkState.rgba,
      walkState.width,
      walkState.height,
      walkState.frames,
      {
        assetId: walkState.assetId,
        assetName: walkState.assetName,
        loop: walkState.loop
      }
    )
    if (!exported.ok) {
      renderWalkMissingBanner(exported.reason)
      return
    }
    const baseName = (walkState.assetName || 'walk_sheet').replace(/\.png$/i, '')
    download(new Blob([exported.indexJson], { type: 'application/json;charset=utf-8' }), `${baseName}.frames.json`)
    hint(`已导出帧索引 JSON（共 ${exported.index.frames.length} 帧）`)
  }
}

if ($('walkExportBundleBtn')) {
  $('walkExportBundleBtn').onclick = async () => {
    if (!walkState.rgba || walkState.frames.length === 0) return
    const exported = await exportPackedSpriteSheet(
      walkState.rgba,
      walkState.width,
      walkState.height,
      walkState.frames,
      {
        assetId: walkState.assetId,
        assetName: walkState.assetName,
        loop: walkState.loop,
        sheetFile: 'sheet.png'
      }
    )
    if (!exported.ok) {
      renderWalkMissingBanner(exported.reason)
      return
    }
    const zip = new JSZip()
    zip.file('sheet.png', exported.pngBytes)
    zip.file('frames.json', exported.indexJson)
    const blob = await zip.generateAsync({ type: 'blob' })
    const baseName = (walkState.assetName || 'walk_sheet').replace(/\.png$/i, '')
    download(blob, `${baseName}.walk-pack.zip`)
    hint(`已导出拼表包 ZIP（sheet.png + frames.json，共 ${exported.index.frames.length} 帧）`)
  }
}

if ($('walkApplyBtn')) {
  $('walkApplyBtn').onclick = () => {
    if (!walkState.assetId) return
    if (walkState.jobToken && !session.canApplyJob(walkState.jobToken)) {
      closeWalkAnimDialog()
      return
    }
    const before = structuredClone(currentDoc())
    const applied = applyWalkFramesToDoc(
      before,
      walkState.assetId,
      walkState.frames,
      { loop: walkState.loop }
    )
    if (!applied.ok) {
      renderWalkMissingBanner(applied.reason)
      return
    }
    record(before, applied.doc)
    const missMsg = applied.analysis.missingDirections.length > 0
      ? `（缺少方向：${applied.analysis.missingDirections.join('、')}，未生成虚假帧）`
      : '（四方向完整）'
    closeWalkAnimDialog()
    render()
    hint(`已保存行走帧配置：共 ${applied.asset.frames.length} 帧${missMsg}，原件字节不变`)
  }
}

if ($('walkCancelBtn')) {
  $('walkCancelBtn').onclick = closeWalkAnimDialog
}
if ($('walkAnimDialog')) {
  $('walkAnimDialog').oncancel = e => {
    e.preventDefault()
    closeWalkAnimDialog()
  }
}

// =========================================================================
// Asset Reference Query, Replacement Preview/Rebind & Recoverable Trash / GC (P07)
// =========================================================================

let refDialogState = {
  assetId: null,
  lastPreview: null
}

let gcState = {
  lastReport: null,
  busy: false
}

function closeAssetRefDialog() {
  refDialogState = { assetId: null, lastPreview: null }
  if ($('assetRefDialog')?.open) $('assetRefDialog').close()
}

function closeAssetTrashDialog() {
  gcState = { lastReport: null, busy: false }
  if ($('assetTrashDialog')?.open) $('assetTrashDialog').close()
}

function renderReplacePreviewPanel() {
  const previewEl = $('refReplacePreview')
  const applyBtn = $('refReplaceApplyBtn')
  const targetSel = $('refReplaceTarget')
  const includeBaselines = Boolean($('refReplaceIncludeBaselines')?.checked)
  if (!previewEl || !applyBtn || !targetSel) return

  const doc = currentDoc()
  const sourceId = refDialogState.assetId
  const targetId = targetSel.value
  previewEl.classList.remove('is-ok', 'is-warn', 'is-error')

  if (!doc || !sourceId || !targetId) {
    refDialogState.lastPreview = null
    applyBtn.disabled = true
    previewEl.textContent = '请选择另一个目标素材以比较尺寸、切片布局与帧数并预览重绑结果。'
    return
  }

  const preview = previewAssetReplacement(doc, sourceId, targetId, { includeBaselines })
  refDialogState.lastPreview = preview
  if (!preview.ok) {
    applyBtn.disabled = true
    previewEl.classList.add('is-error')
    previewEl.textContent = preview.reason || '无法生成替换预览'
    return
  }

  const srcL = preview.sourceAsset.layout
  const tgtL = preview.targetAsset.layout
  const rebindMap = preview.affectedReferences.filter(r => r.category === 'map').length
  const rebindChar = preview.affectedReferences.filter(r => r.category === 'character').length
  const rebindBase = preview.affectedReferences.filter(r => r.category === 'baseline').length
  const lines = [
    `尺寸比较：${srcL.width}×${srcL.height} → ${tgtL.width}×${tgtL.height}（${preview.dimensionsMatch ? '一致' : '不同'}）`,
    `切片布局：${srcL.cols && srcL.rows ? `${srcL.cols}×${srcL.rows}（${srcL.cellW}×${srcL.cellH}）` : '无切片'} → ${tgtL.cols && tgtL.rows ? `${tgtL.cols}×${tgtL.rows}（${tgtL.cellW}×${tgtL.cellH}）` : '无切片'}（${preview.sliceLayoutMatch ? '一致' : '不同'}）`,
    `帧数比较：${srcL.frameCount} 帧 → ${tgtL.frameCount} 帧（${preview.frameCountMatch ? '一致' : '不同'}）`,
    `预计重绑：共 ${preview.totalAffectedRefs} 处（地图 ${rebindMap} / 角色 ${rebindChar} / 基准 ${rebindBase}）`
  ]

  if (preview.frameMapping.length > 0) {
    const mapText = preview.frameMapping.slice(0, 6).map(m =>
      !m.ok
        ? `${m.sourceFrameId} → 无法映射`
        : `${m.sourceFrameId} → ${m.targetFrameId ?? '整图'} (${m.strategy})`
    ).join('，')
    lines.push(`帧映射预览：${mapText}${preview.frameMapping.length > 6 ? ' …' : ''}`)
  }

  if (preview.warnings.length > 0) {
    lines.push(`提示：${preview.warnings.join('；')}`)
  }

  if (!preview.canApply) {
    applyBtn.disabled = true
    previewEl.classList.add('is-error')
    lines.push(`阻断：存在 ${preview.unmappedFrameIds.length} 个未映射帧（${preview.unmappedFrameIds.join('、')}），已阻止直接替换以防引用断裂。`)
  } else {
    applyBtn.disabled = false
    previewEl.classList.add(preview.warnings.length > 0 ? 'is-warn' : 'is-ok')
  }

  previewEl.textContent = lines.join('\n')
}

function renderAssetRefDialog(statusOverride = null) {
  const doc = currentDoc()
  const assetId = refDialogState.assetId
  if (!doc || doc.format !== 2 || !assetId) {
    closeAssetRefDialog()
    return
  }
  const asset = (doc.assets || []).find(a => a.id === assetId)
  if (!asset) {
    closeAssetRefDialog()
    return
  }

  $('refAssetInfo').textContent = `${asset.name}（ID: ${asset.id} · ${asset.width}×${asset.height} · 帧数 ${Array.isArray(asset.frames) ? asset.frames.length : 0} · #${asset.sourceHash.slice(0, 10)}）`

  const report = collectAssetReferences(doc, assetId)
  const summaryEl = $('refSummary')
  summaryEl.classList.remove('is-warn', 'is-error')
  if (statusOverride) {
    summaryEl.textContent = statusOverride.text
    if (statusOverride.tone) summaryEl.classList.add(statusOverride.tone)
  } else if (report.totalCount === 0) {
    summaryEl.textContent = '当前素材在地图、角色与基准中均无活动引用，可安全移入可还原回收站。'
  } else {
    summaryEl.classList.add('is-warn')
    summaryEl.textContent = `共发现 ${report.totalCount} 处活动引用（地图 ${report.byCategory.map} / 角色 ${report.byCategory.character} / 基准 ${report.byCategory.baseline}）。存在引用时不可直接移入回收站。`
  }

  const listEl = $('refList')
  listEl.replaceChildren()
  if (report.references.length === 0 && report.derivedRefs.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'asset-empty'
    empty.textContent = '暂无引用记录。'
    listEl.append(empty)
  } else {
    for (const ref of report.references) {
      const row = document.createElement('div')
      row.className = 'ref-item'
      row.dataset.refKind = ref.kind
      row.dataset.refCategory = ref.category
      row.dataset.refPath = ref.path

      const main = document.createElement('div')
      main.className = 'ref-item-main'
      const title = document.createElement('div')
      title.className = 'ref-item-title'
      const detail = ref.kind === 'map_layer' || ref.kind === 'baseline_map_layer'
        ? `${ref.mapName} / ${ref.layerName}（${ref.count} 格${ref.frameIds?.length ? ` · 帧 ${ref.frameIds.slice(0, 4).join(',')}` : ''}）`
        : ref.kind === 'map_object' || ref.kind === 'baseline_map_object'
          ? `${ref.mapName} / 对象 ${ref.objectId} (${ref.x},${ref.y})`
          : ref.kind === 'character_portrait' || ref.kind === 'character_sprite' || ref.kind === 'baseline_character'
            ? `角色 ${ref.characterName}${ref.field ? ` (${ref.field})` : ''}`
            : `基准 ${ref.baselineName}`
      title.textContent = `${REFERENCE_KIND_LABELS[ref.kind] || ref.kind} · ${detail}`

      const pathEl = document.createElement('div')
      pathEl.className = 'ref-item-path'
      pathEl.textContent = ref.path

      const badge = document.createElement('span')
      badge.className = 'ref-badge' + (ref.category === 'baseline' ? ' is-baseline' : '')
      badge.textContent = ref.category === 'map' ? '地图' : ref.category === 'character' ? '角色' : '基准'

      main.append(title, pathEl)
      row.append(main, badge)
      listEl.append(row)
    }
    for (const d of report.derivedRefs) {
      const row = document.createElement('div')
      row.className = 'ref-item'
      row.dataset.refKind = d.kind
      const main = document.createElement('div')
      main.className = 'ref-item-main'
      const title = document.createElement('div')
      title.className = 'ref-item-title'
      title.textContent = `派生记录 · 副本「${d.assetName}」记录了 derivedFrom`
      const pathEl = document.createElement('div')
      pathEl.className = 'ref-item-path'
      pathEl.textContent = d.path
      const badge = document.createElement('span')
      badge.className = 'ref-badge'
      badge.textContent = '仅提示'
      main.append(title, pathEl)
      row.append(main, badge)
      listEl.append(row)
    }
  }

  const targetSel = $('refReplaceTarget')
  const prevVal = targetSel.value
  const candidates = (doc.assets || []).filter(a => a.id !== assetId)
  targetSel.replaceChildren()
  if (candidates.length === 0) {
    targetSel.append(new Option('（无其他可替换目标素材）', ''))
  } else {
    targetSel.append(new Option('— 请选择目标素材 —', ''))
    for (const cand of candidates) {
      const framesLen = Array.isArray(cand.frames) ? cand.frames.length : 0
      targetSel.append(new Option(`${cand.name} (${cand.width}×${cand.height} · ${framesLen}帧)`, cand.id))
    }
    if (candidates.some(c => c.id === prevVal)) {
      targetSel.value = prevVal
    }
  }

  renderReplacePreviewPanel()
}

function openAssetRefDialog(assetId) {
  if (player !== null || switching || !isV2() || !assetId) return
  refDialogState = { assetId, lastPreview: null }
  if ($('refReplaceIncludeBaselines')) $('refReplaceIncludeBaselines').checked = false
  if ($('refReplaceTarget')) $('refReplaceTarget').value = ''
  renderAssetRefDialog()
  const dlg = $('assetRefDialog')
  if (dlg && !dlg.open) dlg.showModal()
}

if ($('assetRefsBtn')) {
  $('assetRefsBtn').onclick = () => {
    if (selectedAssetId) openAssetRefDialog(selectedAssetId)
  }
}

if ($('refReplaceTarget')) {
  $('refReplaceTarget').onchange = renderReplacePreviewPanel
}
if ($('refReplaceIncludeBaselines')) {
  $('refReplaceIncludeBaselines').onchange = renderReplacePreviewPanel
}

if ($('refReplaceApplyBtn')) {
  $('refReplaceApplyBtn').onclick = () => {
    const sourceId = refDialogState.assetId
    const targetId = $('refReplaceTarget')?.value
    const includeBaselines = Boolean($('refReplaceIncludeBaselines')?.checked)
    if (!sourceId || !targetId) return
    const before = structuredClone(currentDoc())
    const applied = applyAssetReplacement(before, sourceId, targetId, { includeBaselines })
    if (!applied.ok) {
      renderAssetRefDialog({ text: applied.reason || '替换失败', tone: 'is-error' })
      return
    }
    const mapChanged = applied.replacedCells + applied.replacedObjects
    record(before, applied.doc)
    render()
    renderAssetRefDialog({
      text: `已完成替换重绑：地图 ${mapChanged} / 角色 ${applied.replacedCharacters} / 基准 ${applied.replacedBaselines}。`,
      tone: ''
    })
    hint(`已将引用重绑至目标素材（地图 ${mapChanged} / 角色 ${applied.replacedCharacters} / 基准 ${applied.replacedBaselines}）`)
  }
}

if ($('refMoveTrashBtn')) {
  $('refMoveTrashBtn').onclick = () => {
    const assetId = refDialogState.assetId
    if (!assetId) return
    const before = structuredClone(currentDoc())
    const moved = moveAssetToTrash(before, assetId)
    if (!moved.ok) {
      renderAssetRefDialog({ text: moved.reason, tone: 'is-error' })
      return
    }
    if (selectedAssetId === assetId) selectedAssetId = null
    record(before, moved.doc)
    closeAssetRefDialog()
    render()
    hint(`已将未引用素材「${moved.trashed.name}」移入可还原回收站`)
  }
}

if ($('refCloseBtn')) {
  $('refCloseBtn').onclick = closeAssetRefDialog
}
if ($('assetRefDialog')) {
  $('assetRefDialog').oncancel = e => {
    e.preventDefault()
    closeAssetRefDialog()
  }
}

function renderTrashListPanel() {
  const listEl = $('trashList')
  if (!listEl) return
  const doc = currentDoc()
  const items = doc?.format === 2 ? listTrashedAssets(doc) : []
  const projectId = session.state.projectId
  listEl.replaceChildren()
  if (items.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'asset-empty'
    empty.textContent = '回收站为空。移除未引用素材时会先移入此处，可随时一键还原。'
    listEl.append(empty)
    return
  }

  for (const item of items) {
    const row = document.createElement('div')
    row.className = 'trash-item'
    row.dataset.trashAssetId = item.id

    const thumb = document.createElement('img')
    thumb.className = 'asset-thumb'
    thumb.alt = item.name || item.id
    if (projectId && item.currentHash) {
      thumb.src = `/projects/${encodeURIComponent(projectId)}/objects/${item.currentHash}`
    }

    const main = document.createElement('div')
    main.className = 'trash-item-main'
    const nameEl = document.createElement('div')
    nameEl.className = 'trash-item-name'
    nameEl.textContent = item.name || item.id
    const subEl = document.createElement('div')
    subEl.className = 'trash-item-sub'
    subEl.textContent = `${getCategoryLabel(item.kind)} · ${item.width}×${item.height} · #${String(item.sourceHash || '').slice(0, 10)}`
    main.append(nameEl, subEl)

    const restoreBtn = document.createElement('button')
    restoreBtn.type = 'button'
    restoreBtn.className = 'primary trash-restore-btn'
    restoreBtn.textContent = '还原到素材库'
    restoreBtn.onclick = () => {
      const before = structuredClone(currentDoc())
      const restored = restoreAssetFromTrash(before, item.id)
      if (!restored.ok) {
        say(restored.reason)
        return
      }
      selectedAssetId = restored.restored.id
      record(before, restored.doc)
      render()
      renderTrashListPanel()
      hint(`已从回收站还原素材「${restored.restored.name}」`)
    }

    row.append(thumb, main, restoreBtn)
    listEl.append(row)
  }
}

function renderGcReportPanel(report, overrideError = null) {
  const reportEl = $('gcScanReport')
  const listEl = $('gcUnusedList')
  const purgeBtn = $('gcPurgeBtn')
  if (!reportEl || !listEl || !purgeBtn) return

  reportEl.classList.remove('is-warn', 'is-error')
  listEl.replaceChildren()

  if (overrideError) {
    reportEl.classList.add('is-error')
    reportEl.textContent = overrideError
    purgeBtn.disabled = true
    return
  }

  if (!report) {
    reportEl.textContent = '尚未扫描，点击「扫描未引用对象」检查历史版本、基准、回收站、当前草稿与导出任务占用。'
    purgeBtn.disabled = true
    return
  }

  const lines = [
    `磁盘对象总数：${report.diskHashes.length} · 仍被持有：${report.heldHashes.length} · 未被任何范围引用：${report.unusedHashes.length}`,
    `已扫描历史版本：${report.validVersions.length}/${report.versions.length}${report.damagedVersions.length ? `（损坏版本：${report.damagedVersions.map(v => 'v' + v).join('、')}）` : ''}`,
    report.permanentCleanupReason
  ]
  if (!report.permanentCleanupEnabled) {
    reportEl.classList.add('is-error')
  } else if (report.unusedHashes.length > 0) {
    reportEl.classList.add('is-warn')
  }
  reportEl.textContent = lines.join('\n')

  if (report.unusedHashes.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'asset-empty'
    empty.textContent = '没有可清理的未引用磁盘对象（历史版本、基准、回收站、当前草稿与导出任务持有的对象已全部保留）。'
    listEl.append(empty)
  } else {
    for (const h of report.unusedHashes) {
      const row = document.createElement('label')
      row.className = 'gc-hash-row'
      const cb = document.createElement('input')
      cb.type = 'checkbox'
      cb.value = h
      cb.checked = Boolean(report.permanentCleanupEnabled)
      cb.disabled = !report.permanentCleanupEnabled
      const code = document.createElement('span')
      code.className = 'ref-item-path'
      code.textContent = h
      row.append(cb, code)
      listEl.append(row)
    }
  }

  // Strictly disable permanent cleanup whenever scan scope is incomplete OR no unused hashes exist
  purgeBtn.disabled = !report.permanentCleanupEnabled || report.unusedHashes.length === 0 || gcState.busy
}

async function runGcScan() {
  const projectId = session.state.projectId
  if (!projectId || gcState.busy) return
  gcState.busy = true
  renderGcReportPanel(gcState.lastReport)
  try {
    const res = await fetch(`/projects/${encodeURIComponent(projectId)}/gc/scan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        draftDoc: currentDoc(),
        draftChecked: true,
        activeExportHashes: getActiveExportHashes(),
        scopeComplete: true
      })
    })
    const data = await res.json()
    if (!res.ok) throw Error(data?.message || '扫描失败')
    gcState.lastReport = data
    gcState.busy = false
    renderGcReportPanel(data)
  } catch (err) {
    gcState.busy = false
    gcState.lastReport = null
    renderGcReportPanel(null, `对象保留扫描失败：${formatApiError(err)}（永久清理已关闭）`)
  }
}

async function runGcPurge() {
  const projectId = session.state.projectId
  const report = gcState.lastReport
  if (!projectId || !report || !report.permanentCleanupEnabled || gcState.busy) return
  const hashes = Array.from(document.querySelectorAll('#gcUnusedList input[type="checkbox"]:checked')).map(el => el.value)
  if (!hashes.length) return
  gcState.busy = true
  renderGcReportPanel(report)
  try {
    const res = await fetch(`/projects/${encodeURIComponent(projectId)}/gc/purge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        hashes,
        scanToken: report.scanToken,
        draftDoc: currentDoc(),
        draftChecked: true,
        activeExportHashes: getActiveExportHashes(),
        scopeComplete: true
      })
    })
    const data = await res.json()
    if (!res.ok) {
      gcState.busy = false
      gcState.lastReport = null
      renderGcReportPanel(null, `清理中止（重查保护生效）：${data?.message || '重查失败'}`)
      return
    }
    gcState.busy = false
    hint(`已清理 ${data.deletedHashes.length} 份未引用磁盘对象（剩余 ${data.remainingDiskCount} 份）`)
    await runGcScan()
  } catch (err) {
    gcState.busy = false
    gcState.lastReport = null
    renderGcReportPanel(null, `清理失败：${formatApiError(err)}`)
  }
}

function openAssetTrashDialog() {
  if (player !== null || switching || !isV2()) return
  gcState = { lastReport: null, busy: false }
  renderTrashListPanel()
  renderGcReportPanel(null)
  const dlg = $('assetTrashDialog')
  if (dlg && !dlg.open) dlg.showModal()
}

if ($('libTrashBtn')) {
  $('libTrashBtn').onclick = openAssetTrashDialog
}
if ($('gcScanBtn')) {
  $('gcScanBtn').onclick = runGcScan
}
if ($('gcPurgeBtn')) {
  $('gcPurgeBtn').onclick = runGcPurge
}
if ($('trashCloseBtn')) {
  $('trashCloseBtn').onclick = closeAssetTrashDialog
}
if ($('assetTrashDialog')) {
  $('assetTrashDialog').oncancel = e => {
    e.preventDefault()
    closeAssetTrashDialog()
  }
}

// ─── P08: Asset Release Pack Exporter (`packforge-resource/2`) ───

let packDialogState = {
  selectedIds: new Set(),
  busy: false
}

function closeAssetPackDialog() {
  const dlg = $('assetPackDialog')
  if (dlg?.open) dlg.close()
  packDialogState.busy = false
}

function updatePackPreviewSummary(errorText = '') {
  const summaryEl = $('packPreviewSummary')
  const countEl = $('packSelectCount')
  const exportBtn = $('packExportBtn')
  if (!summaryEl || !exportBtn) return

  const items = describeExportableAssets(currentDoc())
  const selected = items.filter(it => packDialogState.selectedIds.has(it.id))
  const includeAtlas = Boolean($('packIncludeAtlas')?.checked)
  const includeFrames = Boolean($('packIncludeFrames')?.checked)
  const includeAnims = Boolean($('packIncludeAnims')?.checked)
  const packName = ($('packNameInput')?.value || '').trim()

  if (countEl) {
    countEl.textContent = `已选 ${selected.length} / ${items.length} 项素材`
  }

  summaryEl.className = 'ref-summary'
  if (errorText) {
    summaryEl.classList.add('is-error')
    summaryEl.textContent = errorText
    exportBtn.disabled = packDialogState.busy || selected.length === 0 || !packName || (!includeAtlas && !includeFrames && !includeAnims)
    return
  }

  if (items.length === 0) {
    summaryEl.classList.add('is-warn')
    summaryEl.textContent = '当前 v2 工程暂无可导出的 PNG 素材，请先在左侧素材库导入原件。'
    exportBtn.disabled = true
    return
  }
  if (selected.length === 0) {
    summaryEl.classList.add('is-warn')
    summaryEl.textContent = '请至少勾选 1 项素材后再导出素材包。'
    exportBtn.disabled = true
    return
  }
  if (!includeAtlas && !includeFrames && !includeAnims) {
    summaryEl.classList.add('is-warn')
    summaryEl.textContent = '请至少勾选图集、独立单帧或行走动画中的一项导出内容。'
    exportBtn.disabled = true
    return
  }
  if (!packName) {
    summaryEl.classList.add('is-warn')
    summaryEl.textContent = '请输入发行包名称。'
    exportBtn.disabled = true
    return
  }

  const totalFrames = selected.reduce((sum, it) => sum + (it.frameCount > 0 ? it.frameCount : 1), 0)
  const totalTrans = selected.reduce((sum, it) => sum + it.transparentFrameCount, 0)
  const animCount = selected.filter(it => it.hasAnimation).length
  const estFiles = 1 + selected.length + (includeFrames ? totalFrames : 0) // assets/index.json + sheet PNGs + optional frame PNGs
  summaryEl.textContent =
    `格式：packforge-resource/2 · 已选 ${selected.length} 项素材 · ${totalFrames} 帧（全透明 ${totalTrans} 帧） · 含动画 ${animCount} 项\n` +
    `预计写入 manifest.json + ${estFiles} 个声明文件（按不可变 ID 命名，同名 PNG 自动独立保留，零私有字段泄露）`
  exportBtn.disabled = packDialogState.busy
}

function renderAssetPackDialog() {
  const listEl = $('packAssetList')
  if (!listEl) return
  listEl.replaceChildren()

  const items = describeExportableAssets(currentDoc())
  const projectId = session.state.projectId

  if (items.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'asset-empty'
    empty.textContent = '当前工程暂无素材'
    listEl.append(empty)
    updatePackPreviewSummary()
    return
  }

  for (const item of items) {
    const row = document.createElement('label')
    row.className = 'pack-asset-row'
    row.dataset.assetId = item.id

    const cb = document.createElement('input')
    cb.type = 'checkbox'
    cb.checked = packDialogState.selectedIds.has(item.id)
    cb.onchange = () => {
      if (cb.checked) packDialogState.selectedIds.add(item.id)
      else packDialogState.selectedIds.delete(item.id)
      updatePackPreviewSummary()
    }

    const thumb = document.createElement('img')
    thumb.className = 'asset-thumb'
    thumb.alt = item.name
    if (projectId && item.currentHash) {
      thumb.src = `/projects/${encodeURIComponent(projectId)}/objects/${encodeURIComponent(item.currentHash)}`
    }

    const main = document.createElement('div')
    main.className = 'pack-asset-main'
    const title = document.createElement('div')
    title.className = 'pack-asset-name'
    title.textContent = `${item.name} (${item.id})`
    const sub = document.createElement('div')
    sub.className = 'pack-asset-sub'
    const parts = [
      getCategoryLabel(item.kind),
      `${item.width}×${item.height}`,
      item.frameCount > 0 ? `${item.frameCount} 帧` : '整图 1 帧'
    ]
    if (item.transparentFrameCount > 0) parts.push(`透明帧 ${item.transparentFrameCount}`)
    if (item.hasAnimation) {
      parts.push(`动画方向：${item.directions.length ? item.directions.join('/') : '已配置'}${item.loop ? '（循环）' : ''}`)
    }
    parts.push(`#${String(item.currentHash || '').slice(0, 8)}`)
    sub.textContent = parts.join(' · ')
    main.append(title, sub)

    row.append(cb, thumb, main)
    listEl.append(row)
  }

  updatePackPreviewSummary()
}

function openAssetPackDialog() {
  if (player !== null || switching || !isV2()) return
  const doc = currentDoc()
  const items = describeExportableAssets(doc)
  packDialogState = {
    selectedIds: new Set(items.map(it => it.id)),
    busy: false
  }
  if ($('packNameInput')) $('packNameInput').value = doc.name || '未命名素材包'
  if ($('packIncludeAtlas')) $('packIncludeAtlas').checked = true
  if ($('packIncludeFrames')) $('packIncludeFrames').checked = true
  if ($('packIncludeAnims')) $('packIncludeAnims').checked = true
  renderAssetPackDialog()
  const dlg = $('assetPackDialog')
  if (dlg && !dlg.open) dlg.showModal()
}

async function runAssetPackExport() {
  if (packDialogState.busy || player !== null || switching || !isV2() || !session.state.projectId) return
  const doc = structuredClone(currentDoc())
  const selectedIds = Array.from(packDialogState.selectedIds)
  const packName = ($('packNameInput')?.value || '').trim()
  const includeAtlas = Boolean($('packIncludeAtlas')?.checked)
  const includeSingleFrames = Boolean($('packIncludeFrames')?.checked)
  const includeAnimations = Boolean($('packIncludeAnims')?.checked)

  if (!selectedIds.length) {
    updatePackPreviewSummary('请至少勾选 1 项素材后再导出')
    return
  }

  const job = session.beginJob('asset-pack-export')
  const heldSet = new Set(collectDocumentHeldHashes(doc, 'export_task').map(e => e.sha256))
  activeExportJobs.set(job.token, heldSet)
  packDialogState.busy = true
  updatePackPreviewSummary()

  try {
    const projectId = session.state.projectId
    const selectedAssets = (doc.assets || []).filter(a => selectedIds.includes(a.id))
    const bytesById = new Map()
    for (const asset of selectedAssets) {
      const bytes = await fetchProjectAssetBytes(projectId, asset.currentHash, { signal: job.signal })
      if (!session.canApplyJob(job.token)) return
      bytesById.set(asset.id, bytes)
    }

    const plan = await buildAssetReleasePackPlan(doc, bytesById, {
      packName,
      selectedAssetIds: selectedIds,
      includeAtlas,
      includeSingleFrames,
      includeAnimations
    })
    if (!session.canApplyJob(job.token)) return
    if (!plan.ok) {
      packDialogState.busy = false
      updatePackPreviewSummary(`导出失败：${plan.reason}`)
      return
    }

    const built = await createAssetReleaseZip(plan, JSZip)
    if (!session.canApplyJob(job.token)) return
    if (!built.ok) {
      packDialogState.busy = false
      updatePackPreviewSummary(`ZIP 打包失败：${built.reason}`)
      return
    }

    download(new Blob([built.zipBytes], { type: 'application/zip' }), built.filename)
    packDialogState.busy = false
    closeAssetPackDialog()
    hint(
      `已导出 packforge-resource/2 素材发行包「${built.summary.name}」：` +
      `${built.summary.assetCount} 项素材、${built.summary.fileCount} 个声明文件` +
      `${built.summary.exportedFrameFileCount > 0 ? `（含 ${built.summary.exportedFrameFileCount} 张独立单帧 PNG）` : ''}，${built.size} B`
    )
  } catch (err) {
    packDialogState.busy = false
    if (session.canApplyJob(job.token)) {
      updatePackPreviewSummary(`导出失败：${formatApiError(err)}`)
    }
  } finally {
    activeExportJobs.delete(job.token)
    session.endJob(job.token)
  }
}

if ($('libExportPackBtn')) $('libExportPackBtn').onclick = openAssetPackDialog
if ($('packNameInput')) $('packNameInput').oninput = () => updatePackPreviewSummary()
if ($('packIncludeAtlas')) $('packIncludeAtlas').onchange = () => updatePackPreviewSummary()
if ($('packIncludeFrames')) $('packIncludeFrames').onchange = () => updatePackPreviewSummary()
if ($('packIncludeAnims')) $('packIncludeAnims').onchange = () => updatePackPreviewSummary()
if ($('packSelectAllBtn')) {
  $('packSelectAllBtn').onclick = () => {
    packDialogState.selectedIds = new Set(describeExportableAssets(currentDoc()).map(it => it.id))
    renderAssetPackDialog()
  }
}
if ($('packSelectNoneBtn')) {
  $('packSelectNoneBtn').onclick = () => {
    packDialogState.selectedIds.clear()
    renderAssetPackDialog()
  }
}
if ($('packExportBtn')) $('packExportBtn').onclick = runAssetPackExport
if ($('packCloseBtn')) $('packCloseBtn').onclick = closeAssetPackDialog
if ($('assetPackDialog')) {
  $('assetPackDialog').oncancel = e => {
    e.preventDefault()
    closeAssetPackDialog()
  }
}

async function exportCurrentMap(tiledFormat) {
  const map = getActiveV2Map(currentDoc())
  if (!map || switching || player !== null || !session.state.projectId) return
  const doc = structuredClone(currentDoc())
  const job = session.beginJob('map-export')
  const active = () => session.canApplyJob(job.token, { requireSameEditSeq: true, requireSameRev: true }) &&
    getActiveV2Map(currentDoc())?.id === map.id
  const buttons = [$('tiledExport'), $('mapPackExport')]
  for (const button of buttons) button.disabled = true
  try {
    const { maps, assetIds } = mapDependencies(doc, [map.id])
    const selected = doc.assets.filter(a => assetIds.has(a.id))
    activeExportJobs.set(job.token, new Set(selected.map(a => a.currentHash)))
    const bytes = new Map()
    for (const asset of selected) {
      const png = await fetchProjectAssetBytes(job.token.projectId, asset.currentHash, { signal: job.signal })
      if (!active()) return
      bytes.set(asset.id, png)
    }
    let zip, filename
    if (tiledFormat) {
      const plan = buildTiledPlan(doc, map.id, bytes)
      zip = await createTiledZip(plan, JSZip)
      filename = 'packforge-tiled.zip'
    } else {
      const plan = await buildAssetReleasePackPlan(doc, bytes, {
        selectedMapIds: [map.id], packName: map.name, includeSingleFrames: false
      })
      if (!plan.ok) throw new Error(plan.reason)
      const built = await createAssetReleaseZip(plan, JSZip)
      if (!built.ok) throw new Error(built.reason)
      zip = built.zipBytes
      filename = built.filename
    }
    if (!active()) return
    download(new Blob([zip], { type: 'application/zip' }), filename)
    hint('已导出 ' + maps.length + ' 张地图、' + selected.length + ' 项素材')
  } catch (error) {
    if (active()) say('地图导出失败 · ' + formatApiError(error))
  } finally {
    activeExportJobs.delete(job.token)
    session.endJob(job.token)
    for (const button of buttons) button.disabled = false
  }
}
$('tiledExport').onclick = () => exportCurrentMap(true)
$('mapPackExport').onclick = () => exportCurrentMap(false)

// ─── M01: Multi-Map, Dimension Resize & Layer Workbench ───

let renameLayerTargetId = null
let resizeDialogState = {
  mapId: null,
  lastPreview: null,
  objectCoords: new Map(),      // objId -> { xStr, yStr }
  incomingDoorCoords: new Map() // `${sourceMapId}:${doorId}` -> { xStr, yStr }
}

function closeAllMapDialogs() {
  for (const id of ['v2MapCreateDialog', 'v2MapRenameDialog', 'v2LayerRenameDialog', 'v2MapResizeDialog']) {
    const dlg = $(id)
    if (dlg?.open) dlg.close()
  }
  renameLayerTargetId = null
  resizeDialogState = {
    mapId: null,
    lastPreview: null,
    objectCoords: new Map(),
    incomingDoorCoords: new Map()
  }
}

function renderMapEventsSidebar(doc, activeMap) {
  const listEl = $('mapEventsList')
  const countEl = $('mapEventsCount')
  if (!listEl) return
  listEl.replaceChildren()
  if (!activeMap || !doc || doc.format !== 2) {
    if (countEl) countEl.textContent = '0'
    return
  }
  const items = getMapEvents(doc, activeMap.id)
  if (countEl) countEl.textContent = String(items.length)
  if (!items.length) {
    const empty = document.createElement('p')
    empty.className = 't01-muted'
    empty.textContent = '当前地图暂无关联年表事件'
    listEl.append(empty)
    return
  }
  for (const item of items) {
    const evt = item.event
    const card = document.createElement('div')
    card.className = 't02-map-event-card'
    card.dataset.eventId = evt.id

    const titleBtn = document.createElement('button')
    titleBtn.type = 'button'
    titleBtn.className = 't02-link-chip t02-link-event'
    titleBtn.dataset.jumpEventId = evt.id
    titleBtn.textContent = evt.title
    titleBtn.onclick = () => timelinePanel.open({ eventId: evt.id, resetFilters: true })
    card.append(titleBtn)

    const meta = document.createElement('div')
    meta.className = 't01-meta'
    meta.textContent = `${item.displayText} · 原文：${item.raw}`
    card.append(meta)

    const bar = document.createElement('div')
    bar.className = 't02-links-bar'
    for (const pid of evt.participants ?? []) {
      const ch = doc.characters.find(c => c.id === pid)
      const chBtn = document.createElement('button')
      chBtn.type = 'button'
      chBtn.className = 't02-link-chip t02-link-char'
      chBtn.dataset.jumpCharacterId = pid
      chBtn.textContent = `人物：${ch?.name ?? pid}`
      chBtn.onclick = () => cardPanel.open(pid)
      bar.append(chBtn)
    }
    for (let i = 0; i < (evt.evidence?.length ?? 0); i++) {
      const ref = evt.evidence[i]
      const srcBtn = document.createElement('button')
      srcBtn.type = 'button'
      srcBtn.className = 't02-link-chip t02-link-source'
      srcBtn.dataset.evidenceIndex = String(i)
      srcBtn.textContent = `回原文 [${ref.start}, ${ref.end})`
      srcBtn.onclick = () => mapEvidenceReader.open(ref)
      bar.append(srcBtn)
    }
    if (bar.childElementCount > 0) card.append(bar)
    listEl.append(card)
  }
}

function renderMapWorkbench() {
  mapTools.cancel()
  const section = $('mapWorkbenchSection')
  if (!section) return
  if (!isV2()) {
    mapTools.refresh()
    section.hidden = true
    return
  }
  section.hidden = false

  const doc = currentDoc()
  const maps = Array.isArray(doc.maps) ? doc.maps : []
  if ($('v2MapCount')) $('v2MapCount').textContent = String(maps.length)

  // Keep selectedMapId valid without pushing undo history
  if (!maps.some(m => m && m.id === selectedMapId)) {
    selectedMapId = maps.length > 0 ? maps[0].id : null
  }

  const sel = $('v2MapSelect')
  if (sel) {
    sel.replaceChildren()
    if (maps.length === 0) {
      sel.append(new Option('（暂无地图）', ''))
    } else {
      for (const m of maps) {
        sel.append(new Option(`${m.name} (${m.width}×${m.height})`, m.id))
      }
      if (selectedMapId) sel.value = selectedMapId
    }
  }

  const activeMap = getActiveV2Map(doc)
  const layerList = $('v2LayerList')
  if (!layerList) return
  layerList.replaceChildren()

  mapTools.refresh()
  scene.refresh()
  baselines.refresh()
  renderMapEventsSidebar(doc, activeMap)
  if (!activeMap) {
    selectedLayerId = null
    if ($('v2LayerCount')) $('v2LayerCount').textContent = '0'
    const empty = document.createElement('div')
    empty.className = 'asset-empty'
    empty.textContent = '点击「＋ 新建地图」开始创建多地图与图层'
    layerList.append(empty)
    return
  }

  const layers = Array.isArray(activeMap.layers) ? activeMap.layers : []
  if ($('v2LayerCount')) $('v2LayerCount').textContent = String(layers.length)
  if (!layers.some(l => l && l.id === selectedLayerId)) {
    selectedLayerId = layers.length > 0 ? layers[layers.length - 1].id : null
  }

  // Display top-to-bottom (higher index = rendered on top), matching visual layer stacks
  for (let i = layers.length - 1; i >= 0; i--) {
    const layer = layers[i]
    const row = document.createElement('div')
    row.className = 'layer-row' +
      (layer.id === selectedLayerId ? ' active' : '') +
      (!layer.visible ? ' is-hidden' : '')
    row.dataset.layerId = layer.id
    row.dataset.layerIndex = String(i)

    const top = document.createElement('div')
    top.className = 'layer-row-top'
    top.onclick = () => {
      selectedLayerId = layer.id
      renderMapWorkbench()
      draw()
    }

    const nameEl = document.createElement('span')
    nameEl.className = 'layer-name'
    nameEl.textContent = layer.name

    const nonEmptyCount = Array.isArray(layer.cells) ? layer.cells.filter(c => c !== null && c !== undefined).length : 0
    const metaEl = document.createElement('span')
    metaEl.className = 'layer-meta'
    metaEl.textContent = `#${i} · ${nonEmptyCount} 块`

    top.append(nameEl, metaEl)

    const btns = document.createElement('div')
    btns.className = 'layer-row-btns'

    const visBtn = document.createElement('button')
    visBtn.type = 'button'
    visBtn.dataset.action = 'toggle-visible'
    visBtn.setAttribute('aria-pressed', String(Boolean(layer.visible)))
    visBtn.className = layer.visible ? 'is-on' : ''
    visBtn.textContent = layer.visible ? '可见' : '隐藏'
    visBtn.onclick = () => {
      if (player !== null || switching) return
      const before = structuredClone(currentDoc())
      const res = setLayerVisibility(before, activeMap.id, layer.id, !layer.visible)
      if (!res.ok) { say(res.reason); return }
      record(before, res.doc)
      render()
      hint(`图层「${layer.name}」已设为${res.layer.visible ? '可见' : '隐藏'}（图块数据已保留）`)
    }

    const lockBtn = document.createElement('button')
    lockBtn.type = 'button'
    lockBtn.dataset.action = 'toggle-lock'
    lockBtn.setAttribute('aria-pressed', String(Boolean(layer.locked)))
    lockBtn.className = layer.locked ? 'is-on' : ''
    lockBtn.textContent = layer.locked ? '已锁' : '未锁'
    lockBtn.onclick = () => {
      if (player !== null || switching) return
      const before = structuredClone(currentDoc())
      const res = setLayerLocked(before, activeMap.id, layer.id, !layer.locked)
      if (!res.ok) { say(res.reason); return }
      record(before, res.doc)
      render()
      hint(`图层「${layer.name}」已${res.layer.locked ? '锁定' : '解锁'}`)
    }

    const occlusion = document.createElement('button')
    occlusion.type = 'button'
    occlusion.dataset.action = 'toggle-occlusion'
    occlusion.textContent = layer.occludes ? '遮挡层' : '普通层'
    occlusion.setAttribute('aria-pressed', String(Boolean(layer.occludes)))
    occlusion.disabled = layer.locked
    occlusion.onclick = () => {
      if (switching || player !== null) return
      const next = structuredClone(currentDoc())
      const target = next.maps.find(m => m.id === activeMap.id).layers.find(l => l.id === layer.id)
      target.occludes = !target.occludes
      record(currentDoc(), next)
      render()
    }
    btns.append(occlusion)

    const upBtn = document.createElement('button')
    upBtn.type = 'button'
    upBtn.dataset.action = 'move-up'
    upBtn.textContent = '上移'
    upBtn.disabled = i >= layers.length - 1
    upBtn.onclick = () => {
      if (player !== null || switching) return
      const before = structuredClone(currentDoc())
      const res = moveLayerRelative(before, activeMap.id, layer.id, +1)
      if (!res.ok || !res.moved) return
      record(before, res.doc)
      render()
      hint(`图层「${layer.name}」已上移一层`)
    }

    const downBtn = document.createElement('button')
    downBtn.type = 'button'
    downBtn.dataset.action = 'move-down'
    downBtn.textContent = '下移'
    downBtn.disabled = i <= 0
    downBtn.onclick = () => {
      if (player !== null || switching) return
      const before = structuredClone(currentDoc())
      const res = moveLayerRelative(before, activeMap.id, layer.id, -1)
      if (!res.ok || !res.moved) return
      record(before, res.doc)
      render()
      hint(`图层「${layer.name}」已下移一层`)
    }

    const renBtn = document.createElement('button')
    renBtn.type = 'button'
    renBtn.dataset.action = 'rename'
    renBtn.textContent = '改名'
    renBtn.onclick = () => openLayerRenameDialog(layer)

    const delBtn = document.createElement('button')
    delBtn.type = 'button'
    delBtn.dataset.action = 'delete'
    delBtn.textContent = '删'
    delBtn.disabled = layers.length <= 1
    delBtn.onclick = () => {
      if (player !== null || switching) return
      const before = structuredClone(currentDoc())
      const res = deleteLayerFromMap(before, activeMap.id, layer.id)
      if (!res.ok) { say(res.reason); return }
      record(before, res.doc)
      render()
      hint(`已删除图层「${layer.name}」`)
    }

    btns.append(visBtn, lockBtn, upBtn, downBtn, renBtn, delBtn)
    row.append(top, btns)
    layerList.append(row)
  }
}

function openMapCreateDialog() {
  if (player !== null || switching || !isV2()) return
  const count = (currentDoc()?.maps || []).length
  if ($('v2MapCreateName')) $('v2MapCreateName').value = `地图 ${count + 1}`
  if ($('v2MapCreateLayerName')) $('v2MapCreateLayerName').value = '地面'
  if ($('v2MapCreateW')) $('v2MapCreateW').value = '20'
  if ($('v2MapCreateH')) $('v2MapCreateH').value = '14'
  if ($('v2MapCreateTileW')) $('v2MapCreateTileW').value = '16'
  if ($('v2MapCreateTileH')) $('v2MapCreateTileH').value = '16'
  if ($('v2MapCreateError')) { $('v2MapCreateError').hidden = true; $('v2MapCreateError').textContent = '' }
  const dlg = $('v2MapCreateDialog')
  if (dlg && !dlg.open) dlg.showModal()
}

function openMapRenameDialog() {
  if (player !== null || switching || !isV2()) return
  const activeMap = getActiveV2Map(currentDoc())
  if (!activeMap) return
  if ($('v2MapRenameInput')) $('v2MapRenameInput').value = activeMap.name
  if ($('v2MapRenameError')) { $('v2MapRenameError').hidden = true; $('v2MapRenameError').textContent = '' }
  const dlg = $('v2MapRenameDialog')
  if (dlg && !dlg.open) dlg.showModal()
}

function openLayerRenameDialog(layer) {
  if (player !== null || switching || !isV2() || !layer) return
  renameLayerTargetId = layer.id
  if ($('v2LayerRenameInput')) $('v2LayerRenameInput').value = layer.name
  if ($('v2LayerRenameError')) { $('v2LayerRenameError').hidden = true; $('v2LayerRenameError').textContent = '' }
  const dlg = $('v2LayerRenameDialog')
  if (dlg && !dlg.open) dlg.showModal()
}

function parseIntField(str) {
  const s = String(str ?? '').trim()
  if (!/^-?\d+$/.test(s)) return null
  const n = Number(s)
  return Number.isSafeInteger(n) ? n : null
}

function updateResizeApplyButtonState() {
  const applyBtn = $('mapResizeApplyBtn')
  if (!applyBtn) return
  const preview = resizeDialogState.lastPreview
  if (!preview || !preview.ok) {
    applyBtn.disabled = true
    return
  }
  if (!preview.requiresObjectRelocation) {
    applyBtn.disabled = false
    return
  }
  // Every cropped object and affected incoming door MUST have valid in-bounds integer coordinates
  for (const co of preview.croppedObjects) {
    const entry = resizeDialogState.objectCoords.get(co.id)
    const x = parseIntField(entry?.xStr)
    const y = parseIntField(entry?.yStr)
    if (x === null || y === null || x < 0 || x >= preview.newWidth || y < 0 || y >= preview.newHeight) {
      applyBtn.disabled = true
      return
    }
  }
  for (const cd of preview.affectedIncomingDoors) {
    const key = `${cd.sourceMapId}:${cd.doorId}`
    const entry = resizeDialogState.incomingDoorCoords.get(key)
    const x = parseIntField(entry?.xStr)
    const y = parseIntField(entry?.yStr)
    if (x === null || y === null || x < 0 || x >= preview.newWidth || y < 0 || y >= preview.newHeight) {
      applyBtn.disabled = true
      return
    }
  }
  applyBtn.disabled = false
}

function refreshResizeDialogPreview(resetRelocations = true) {
  const previewEl = $('mapResizePreview')
  const relocBox = $('mapResizeRelocateBox')
  const relocList = $('mapResizeRelocateList')
  if (!previewEl || !relocBox || !relocList) return

  const doc = currentDoc()
  const mapId = resizeDialogState.mapId
  const w = parseIntField($('mapResizeW')?.value)
  const h = parseIntField($('mapResizeH')?.value)
  const anchor = $('mapResizeAnchor')?.value || 'top-left'

  const preview = previewMapResize(doc, mapId, { width: w, height: h, anchor })
  resizeDialogState.lastPreview = preview
  previewEl.className = 'ref-summary'

  if (!preview.ok) {
    previewEl.classList.add('is-error')
    previewEl.textContent = `无法调整尺寸：${preview.reason}`
    relocBox.hidden = true
    relocList.replaceChildren()
    updateResizeApplyButtonState()
    return
  }

  const lines = [
    `尺寸变化：${preview.oldWidth} × ${preview.oldHeight} → ${preview.newWidth} × ${preview.newHeight}（偏移 dx=${preview.dx}, dy=${preview.dy}）`
  ]
  if (preview.unchanged) {
    lines.push('尺寸未发生变化，不会裁剪任何内容。')
  } else if (!preview.hasCropImpact) {
    lines.push('无裁剪影响：所有瓦片、碰撞与对象将按指定锚点逐行搬运保留。')
  } else {
    const layerSummary = preview.croppedByLayer
      .filter(l => l.croppedTileCount > 0)
      .map(l => `${l.layerName} -${l.croppedTileCount} 块`)
      .join('，')
    lines.push(
      `裁剪影响：瓦片 ${preview.croppedTileCount} 块${layerSummary ? `（${layerSummary}）` : ''}，碰撞 ${preview.croppedCollisionCount} 格，` +
      `越界对象 ${preview.croppedObjects.length} 个，越界入站门 ${preview.affectedIncomingDoors.length} 扇。`
    )
    if (preview.requiresObjectRelocation) {
      previewEl.classList.add('is-warn')
      lines.push('注意：存在将被裁掉的对象或入站门，请先填写合法重定位坐标（或点击「全部吸附到边界内」），否则仅可取消。')
    } else {
      previewEl.classList.add('is-warn')
    }
  }
  previewEl.textContent = lines.join('\n')

  if (resetRelocations) {
    resizeDialogState.objectCoords.clear()
    resizeDialogState.incomingDoorCoords.clear()
  }

  relocList.replaceChildren()
  if (!preview.requiresObjectRelocation) {
    relocBox.hidden = true
    updateResizeApplyButtonState()
    return
  }

  relocBox.hidden = false

  for (const co of preview.croppedObjects) {
    if (!resizeDialogState.objectCoords.has(co.id)) {
      resizeDialogState.objectCoords.set(co.id, { xStr: '', yStr: '' })
    }
    const cur = resizeDialogState.objectCoords.get(co.id)
    const row = document.createElement('div')
    row.className = 'resize-relocate-row'
    row.dataset.relocateKind = 'object'
    row.dataset.objectId = co.id

    const lbl = document.createElement('span')
    lbl.className = 'resize-relocate-label'
    lbl.textContent = `对象 ${co.id} (${co.kind})：原 (${co.oldX},${co.oldY}) → 越界 (${co.shiftedX},${co.shiftedY})，建议 (${co.suggestedX},${co.suggestedY})`

    const xLabel = document.createElement('label')
    xLabel.className = 'px-inline'
    xLabel.textContent = '新 X '
    const xInput = document.createElement('input')
    xInput.type = 'number'
    xInput.min = '0'
    xInput.max = String(preview.newWidth - 1)
    xInput.step = '1'
    xInput.placeholder = String(co.suggestedX)
    xInput.value = cur.xStr
    xInput.dataset.coord = 'x'
    xInput.oninput = () => {
      cur.xStr = xInput.value
      updateResizeApplyButtonState()
    }
    xLabel.append(xInput)

    const yLabel = document.createElement('label')
    yLabel.className = 'px-inline'
    yLabel.textContent = '新 Y '
    const yInput = document.createElement('input')
    yInput.type = 'number'
    yInput.min = '0'
    yInput.max = String(preview.newHeight - 1)
    yInput.step = '1'
    yInput.placeholder = String(co.suggestedY)
    yInput.value = cur.yStr
    yInput.dataset.coord = 'y'
    yInput.oninput = () => {
      cur.yStr = yInput.value
      updateResizeApplyButtonState()
    }
    yLabel.append(yInput)

    row.append(lbl, xLabel, yLabel)
    relocList.append(row)
  }

  for (const cd of preview.affectedIncomingDoors) {
    const key = `${cd.sourceMapId}:${cd.doorId}`
    if (!resizeDialogState.incomingDoorCoords.has(key)) {
      resizeDialogState.incomingDoorCoords.set(key, { xStr: '', yStr: '' })
    }
    const cur = resizeDialogState.incomingDoorCoords.get(key)
    const row = document.createElement('div')
    row.className = 'resize-relocate-row'
    row.dataset.relocateKind = 'door'
    row.dataset.doorKey = key

    const lbl = document.createElement('span')
    lbl.className = 'resize-relocate-label'
    lbl.textContent = `入站门 ${cd.doorId}（来自「${cd.sourceMapName}」）：原落点 (${cd.oldTargetX},${cd.oldTargetY}) → 越界，建议 (${cd.suggestedTargetX},${cd.suggestedTargetY})`

    const xLabel = document.createElement('label')
    xLabel.className = 'px-inline'
    xLabel.textContent = '落点 X '
    const xInput = document.createElement('input')
    xInput.type = 'number'
    xInput.min = '0'
    xInput.max = String(preview.newWidth - 1)
    xInput.step = '1'
    xInput.placeholder = String(cd.suggestedTargetX)
    xInput.value = cur.xStr
    xInput.dataset.coord = 'x'
    xInput.oninput = () => {
      cur.xStr = xInput.value
      updateResizeApplyButtonState()
    }
    xLabel.append(xInput)

    const yLabel = document.createElement('label')
    yLabel.className = 'px-inline'
    yLabel.textContent = '落点 Y '
    const yInput = document.createElement('input')
    yInput.type = 'number'
    yInput.min = '0'
    yInput.max = String(preview.newHeight - 1)
    yInput.step = '1'
    yInput.placeholder = String(cd.suggestedTargetY)
    yInput.value = cur.yStr
    yInput.dataset.coord = 'y'
    yInput.oninput = () => {
      cur.yStr = yInput.value
      updateResizeApplyButtonState()
    }
    yLabel.append(yInput)

    row.append(lbl, xLabel, yLabel)
    relocList.append(row)
  }

  updateResizeApplyButtonState()
}

function openMapResizeDialog() {
  if (player !== null || switching || !isV2()) return
  const activeMap = getActiveV2Map(currentDoc())
  if (!activeMap) return
  resizeDialogState = {
    mapId: activeMap.id,
    lastPreview: null,
    objectCoords: new Map(),
    incomingDoorCoords: new Map()
  }
  if ($('mapResizeInfo')) {
    $('mapResizeInfo').textContent = `当前地图：「${activeMap.name}」(${activeMap.id}) · 当前尺寸 ${activeMap.width} × ${activeMap.height}`
  }
  if ($('mapResizeW')) $('mapResizeW').value = String(activeMap.width)
  if ($('mapResizeH')) $('mapResizeH').value = String(activeMap.height)
  if ($('mapResizeAnchor')) $('mapResizeAnchor').value = 'top-left'
  refreshResizeDialogPreview(true)
  const dlg = $('v2MapResizeDialog')
  if (dlg && !dlg.open) dlg.showModal()
}

if ($('v2MapSelect')) {
  $('v2MapSelect').onchange = () => {
    if (player !== null || switching || !isV2()) return
    scene.stop()
    selectedMapId = $('v2MapSelect').value || null
    selectedLayerId = null
    renderMapWorkbench()
    draw()
    const m = getActiveV2Map(currentDoc())
    if (m) hint(`已切换至地图「${m.name}」（${m.width} × ${m.height}）`)
  }
}
if ($('v2MapNewBtn')) $('v2MapNewBtn').onclick = openMapCreateDialog
if ($('v2MapDupBtn')) {
  $('v2MapDupBtn').onclick = () => {
    if (player !== null || switching || !isV2()) return
    const activeMap = getActiveV2Map(currentDoc())
    if (!activeMap) return
    const before = structuredClone(currentDoc())
    const res = duplicateMapInDoc(before, activeMap.id)
    if (!res.ok) { say(res.reason); return }
    selectedMapId = res.map.id
    selectedLayerId = res.map.layers[res.map.layers.length - 1]?.id ?? null
    record(before, res.doc)
    render()
    hint(`已复制地图为「${res.map.name}」（新 ID：${res.map.id}，与原图独立）`)
  }
}
if ($('v2MapRenameBtn')) $('v2MapRenameBtn').onclick = openMapRenameDialog
if ($('v2MapResizeBtn')) $('v2MapResizeBtn').onclick = openMapResizeDialog
if ($('v2MapDeleteBtn')) {
  $('v2MapDeleteBtn').onclick = () => {
    if (player !== null || switching || !isV2()) return
    const activeMap = getActiveV2Map(currentDoc())
    if (!activeMap) return
    const before = structuredClone(currentDoc())
    const res = deleteMapInDoc(before, activeMap.id)
    if (!res.ok) { say(res.reason); return }
    selectedMapId = res.doc.maps[0]?.id ?? null
    selectedLayerId = null
    record(before, res.doc)
    render()
    hint(`已删除地图「${activeMap.name}」`)
  }
}
if ($('v2LayerAddBtn')) {
  $('v2LayerAddBtn').onclick = () => {
    if (player !== null || switching || !isV2()) return
    const activeMap = getActiveV2Map(currentDoc())
    if (!activeMap) return
    const before = structuredClone(currentDoc())
    const res = addLayerToMap(before, activeMap.id)
    if (!res.ok) { say(res.reason); return }
    selectedLayerId = res.layer.id
    record(before, res.doc)
    render()
    hint(`已新增图层「${res.layer.name}」`)
  }
}

if ($('v2MapCreateOkBtn')) {
  $('v2MapCreateOkBtn').onclick = () => {
    if (player !== null || switching || !isV2()) return
    const before = structuredClone(currentDoc())
    const res = createMapInDoc(before, {
      name: $('v2MapCreateName')?.value,
      layerName: $('v2MapCreateLayerName')?.value,
      width: parseIntField($('v2MapCreateW')?.value),
      height: parseIntField($('v2MapCreateH')?.value),
      tileWidth: parseIntField($('v2MapCreateTileW')?.value),
      tileHeight: parseIntField($('v2MapCreateTileH')?.value)
    })
    if (!res.ok) {
      if ($('v2MapCreateError')) {
        $('v2MapCreateError').hidden = false
        $('v2MapCreateError').textContent = res.reason
      }
      return
    }
    selectedMapId = res.map.id
    selectedLayerId = res.map.layers[0]?.id ?? null
    record(before, res.doc)
    closeAllMapDialogs()
    render()
    hint(`已新建地图「${res.map.name}」（${res.map.width} × ${res.map.height}）`)
  }
}
if ($('v2MapCreateCancelBtn')) $('v2MapCreateCancelBtn').onclick = closeAllMapDialogs

if ($('v2MapRenameOkBtn')) {
  $('v2MapRenameOkBtn').onclick = () => {
    if (player !== null || switching || !isV2()) return
    const activeMap = getActiveV2Map(currentDoc())
    if (!activeMap) return
    const before = structuredClone(currentDoc())
    const res = renameMapInDoc(before, activeMap.id, $('v2MapRenameInput')?.value)
    if (!res.ok) {
      if ($('v2MapRenameError')) {
        $('v2MapRenameError').hidden = false
        $('v2MapRenameError').textContent = res.reason
      }
      return
    }
    record(before, res.doc)
    closeAllMapDialogs()
    render()
    hint(`已将地图重命名为「${res.map.name}」（ID ${res.map.id} 保持不变）`)
  }
}
if ($('v2MapRenameCancelBtn')) $('v2MapRenameCancelBtn').onclick = closeAllMapDialogs

if ($('v2LayerRenameOkBtn')) {
  $('v2LayerRenameOkBtn').onclick = () => {
    if (player !== null || switching || !isV2() || !renameLayerTargetId) return
    const activeMap = getActiveV2Map(currentDoc())
    if (!activeMap) return
    const before = structuredClone(currentDoc())
    const res = renameLayerInMap(before, activeMap.id, renameLayerTargetId, $('v2LayerRenameInput')?.value)
    if (!res.ok) {
      if ($('v2LayerRenameError')) {
        $('v2LayerRenameError').hidden = false
        $('v2LayerRenameError').textContent = res.reason
      }
      return
    }
    record(before, res.doc)
    closeAllMapDialogs()
    render()
    hint(`已将图层重命名为「${res.layer.name}」`)
  }
}
if ($('v2LayerRenameCancelBtn')) $('v2LayerRenameCancelBtn').onclick = closeAllMapDialogs

if ($('mapResizeW')) $('mapResizeW').oninput = () => refreshResizeDialogPreview(true)
if ($('mapResizeH')) $('mapResizeH').oninput = () => refreshResizeDialogPreview(true)
if ($('mapResizeAnchor')) $('mapResizeAnchor').onchange = () => refreshResizeDialogPreview(true)
if ($('mapResizeAutoClampBtn')) {
  $('mapResizeAutoClampBtn').onclick = () => {
    const preview = resizeDialogState.lastPreview
    if (!preview || !preview.ok) return
    for (const co of preview.croppedObjects) {
      resizeDialogState.objectCoords.set(co.id, {
        xStr: String(co.suggestedX),
        yStr: String(co.suggestedY)
      })
    }
    for (const cd of preview.affectedIncomingDoors) {
      resizeDialogState.incomingDoorCoords.set(`${cd.sourceMapId}:${cd.doorId}`, {
        xStr: String(cd.suggestedTargetX),
        yStr: String(cd.suggestedTargetY)
      })
    }
    refreshResizeDialogPreview(false)
  }
}
if ($('mapResizeApplyBtn')) {
  $('mapResizeApplyBtn').onclick = () => {
    if (player !== null || switching || !isV2()) return
    const preview = resizeDialogState.lastPreview
    if (!preview || !preview.ok) return

    const objectRelocations = {}
    for (const co of preview.croppedObjects) {
      const entry = resizeDialogState.objectCoords.get(co.id)
      const x = parseIntField(entry?.xStr)
      const y = parseIntField(entry?.yStr)
      if (x !== null && y !== null) objectRelocations[co.id] = { x, y }
    }
    const incomingDoorRelocations = {}
    for (const cd of preview.affectedIncomingDoors) {
      const key = `${cd.sourceMapId}:${cd.doorId}`
      const entry = resizeDialogState.incomingDoorCoords.get(key)
      const x = parseIntField(entry?.xStr)
      const y = parseIntField(entry?.yStr)
      if (x !== null && y !== null) incomingDoorRelocations[key] = { x, y }
    }

    const before = structuredClone(currentDoc())
    const res = applyMapResize(before, resizeDialogState.mapId, {
      width: preview.newWidth,
      height: preview.newHeight,
      anchor: preview.anchor,
      objectRelocations,
      incomingDoorRelocations
    })
    if (!res.ok) {
      if ($('mapResizePreview')) {
        $('mapResizePreview').className = 'ref-summary is-error'
        $('mapResizePreview').textContent = res.reason
      }
      return
    }
    record(before, res.doc)
    closeAllMapDialogs()
    render()
    hint(
      `已将地图「${res.map.name}」尺寸调整为 ${res.map.width} × ${res.map.height}` +
      (res.relocatedObjectCount > 0 ? `（重定位 ${res.relocatedObjectCount} 个对象）` : '')
    )
  }
}
if ($('mapResizeCancelBtn')) $('mapResizeCancelBtn').onclick = closeAllMapDialogs
for (const id of ['v2MapCreateDialog', 'v2MapRenameDialog', 'v2LayerRenameDialog', 'v2MapResizeDialog']) {
  if ($(id)) {
    $(id).oncancel = e => {
      e.preventDefault()
      closeAllMapDialogs()
    }
  }
}

if ($('vpZoomIn')) {
  $('vpZoomIn').onclick = () => {
    if (!isV2() || player !== null || switching) return
    const { cssWidth, cssHeight } = getV2CanvasCssSize()
    v2Viewport = zoomViewportAt(v2Viewport, stepZoom(v2Viewport.zoom, +1), cssWidth / 2, cssHeight / 2)
    draw()
  }
}
if ($('vpZoomOut')) {
  $('vpZoomOut').onclick = () => {
    if (!isV2() || player !== null || switching) return
    const { cssWidth, cssHeight } = getV2CanvasCssSize()
    v2Viewport = zoomViewportAt(v2Viewport, stepZoom(v2Viewport.zoom, -1), cssWidth / 2, cssHeight / 2)
    draw()
  }
}
if ($('vpZoomSelect')) {
  $('vpZoomSelect').onchange = () => {
    if (!isV2() || player !== null || switching) return
    const nextZoom = Number($('vpZoomSelect').value)
    if (!Number.isFinite(nextZoom) || nextZoom <= 0) return
    const { cssWidth, cssHeight } = getV2CanvasCssSize()
    v2Viewport = zoomViewportAt(v2Viewport, nextZoom, cssWidth / 2, cssHeight / 2)
    draw()
  }
}
if ($('vpFit')) {
  $('vpFit').onclick = () => {
    if (!isV2() || player !== null || switching) return
    const activeMap = getActiveV2Map(currentDoc())
    if (!activeMap) return
    const { cssWidth, cssHeight } = getV2CanvasCssSize()
    v2Viewport = fitViewportToMap(activeMap, cssWidth, cssHeight, { showGrid: $('grid').checked })
    draw()
  }
}
window.addEventListener('keyup', e => {
  if (e.code === 'Space') {
    v2SpaceDown = false
    map.classList.remove('is-pan-ready')
  }
})
window.addEventListener('blur', () => {
  v2SpaceDown = false
  endV2PanDrag()
  map.classList.remove('is-pan-ready')
})
window.addEventListener('resize', () => {
  if (isV2()) draw()
})

render()
runProjectTransition('初始化工程', async () => {
  const list = await api()
  if (list.length) {
    const firstValid = list.find(p => !p.damaged) || list[0]
    if (firstValid.damaged && firstValid.latestValidRev) {
      return api({ id: firstValid.id, read: firstValid.latestValidRev })
    }
    return api({ id: firstValid.id, read: true })
  }
  return api({ rev: 0, data: currentDoc() })
})
