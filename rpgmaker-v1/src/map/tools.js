import { createMapPatch, tile } from './commands.js'
import { atlasGrid, atlasStamp, mapStamp, pasteStamp, flipStamp, connect } from './stamps.js'
import { bounds, line, rectangle, fill } from './brush.js'

export function createMapTools({ canvas, context, draw, commit, hint, getImage }) {
  const $ = id => document.getElementById(id)
  const bar = $('v2MapToolBar')
  const palette = $('v2TilePaletteSection')
  const select = $('v2BrushAssetSelect')
  const list = $('v2BrushFrameList')
  let tool = 'inspect', brush = null, gesture = null, preview = null
  let assets = [], asset = null

  let stamp = null, pending = null, rules = [], ruleAsset = null
  const panel = $('stampPanel')
  const info = $('stampInfo')
  const dialog = $('ruleDialog')

  function showStamp(next) {
    stamp = next
    choose('stamp')
    info.textContent = stamp.width + ' × ' + stamp.height + ' · ' + stamp.layers.length + ' 层 · 点击地图预览'
  }

  function previewStamp(point) {
    const active = context()
    cancel()
    if (!stamp) return hint('请先框选图集或地图')
    try {
      const { patch, clipped, targets } = pasteStamp(active, stamp, point, $('stampOverwrite').checked)
      preview = patch
      pending = { active, point }
      info.textContent = stamp.width + ' × ' + stamp.height + ' · 裁掉 ' + clipped + ' 格 · ' +
        targets.map(l => l.name + (l.visible ? '' : '（隐藏）')).join('、')
      $('stampApply').disabled = !patch.command().layers.length
      $('stampCancel').disabled = false
    } catch (error) {
      info.textContent = error.message
    }
    draw()
  }

  $('stampApply').onclick = () => {
    if (!pending) return
    const active = context()
    const command = preview.command()
    const valid = active.doc === pending.active.doc && active.projectId === pending.active.projectId &&
      active.map === pending.active.map && active.layer === pending.active.layer
    cancel()
    if (valid) commit(command)
    else {
      hint('目标已变化，请重新预览')
      draw()
    }
  }
  $('stampCancel').onclick = () => {
    cancel()
    draw()
  }
  $('stampOverwrite').onchange = () => {
    if (pending) previewStamp(pending.point)
  }
  for (const axis of ['h', 'v']) {
    $('flip-' + axis).onclick = () => {
      const point = pending?.point
      showStamp(flipStamp(stamp, axis))
      if (point) previewStamp(point)
    }
  }

  function maskName(mask) {
    return ['北', '东', '南', '西'].filter((_, i) => mask & (1 << i)).join('') || '孤立'
  }

  $('rulesBtn').onclick = () => {
    if (!asset) return hint('请先选择图集')
    const rows = $('rulesList')
    rows.replaceChildren()
    $('rulesTitle').textContent = asset.name + ' · 邻接规则'
    for (let mask = 0; mask < 16; mask++) {
      const label = document.createElement('label')
      const input = document.createElement('select')
      input.append(new Option('保留原格', ''))
      for (const frame of asset.frames) {
        if (!frame.transparent) input.append(new Option(frame.id, frame.id))
      }
      if (asset?.id === ruleAsset) input.value = rules[mask]?.frameId ?? ''
      label.append(maskName(mask), input)
      rows.append(label)
    }
    dialog.showModal()
  }
  $('rulesCancel').onclick = () => dialog.close()
  $('rulesApply').onclick = () => {
    ruleAsset = asset.id
    rules = Array.from($('rulesList').querySelectorAll('select'), input => {
      const frame = asset.frames.find(f => f.id === input.value)
      return frame ? tile(asset, frame) : null
    })
    dialog.close()
    choose('smart')
  }

  function drawSelection(start, point) {
    preview.selection = bounds(start, point)
  }

  function updateNetwork(gesture, point) {
    const { map, layer, projectId, last, points } = gesture
    line(last, point, (x, y) => points.add(y * map.width + x))
    preview = createMapPatch(projectId, map)
    const missing = connect(map, layer, points, rules, tool === 'smartErase', preview)
    hint(missing.length ? '缺少规则，保留原格 · ' + missing.map(maskName).join('、') : '已按规则连接')
  }

  function sync() {
    panel.hidden = tool !== 'stamp' && tool !== 'select'
    $('flip-h').disabled = $('flip-v').disabled = !stamp
    $('v2ToolStamp').disabled = !stamp
    $('rulesBtn').disabled = !asset
    $('smartPaint').disabled = $('smartErase').disabled = asset?.id !== ruleAsset || !rules.some(Boolean)
    canvas.dataset.mapTool = tool
    for (const button of bar.querySelectorAll('[data-tool]')) {
      button.setAttribute('aria-pressed', String(button.dataset.tool === tool))
    }
    for (const button of list.children) {
      button.setAttribute('aria-pressed', String(button.dataset.frame === brush?.frameId && asset?.id === brush?.assetId))
    }
    $('v2BrushInfo').textContent = brush ? asset.name + ' · ' + brush.frameId : '请选择瓦片'
  }

  function cancel() {
    gesture = preview = pending = null
    $('stampApply').disabled = $('stampCancel').disabled = true
    info.textContent = stamp ? stamp.width + ' × ' + stamp.height + ' · 点击地图预览' : '拖动框选地图或左侧图集'
  }

  function choose(next) {
    cancel()
    tool = next
    sync()
    draw()
  }

  function showFrames() {
    asset = assets.find(a => a.id === select.value)
    list.replaceChildren()
    if (!asset) {
      sync()
      return
    }
    const grid = atlasGrid(asset)
    list.style.gridTemplateColumns = 'repeat(' + (grid.reduce((max, point) => Math.max(max, point.x), 0) + 1) + ', 46px)'
    const image = getImage(asset)
    for (const [index, frame] of asset.frames.entries()) {
      const button = document.createElement('button')
      button.style.gridColumn = String(grid[index].x + 1)
      button.style.gridRow = String(grid[index].y + 1)
      button.type = 'button'
      button.dataset.frame = frame.id
      button.title = frame.id
      const thumb = document.createElement('canvas')
      thumb.width = thumb.height = 28
      const ctx = thumb.getContext('2d')
      ctx.imageSmoothingEnabled = false
      if (image) ctx.drawImage(image, frame.x, frame.y, frame.w, frame.h, 0, 0, 28, 28)
      button.append(thumb, String(frame.index ?? index))
      button.onclick = event => {
        if (event.detail) return
        brush = tile(asset, frame)
        choose('pencil')
      }
      list.append(button)
    }
    sync()
  }

  let atlasStart = null
  function frameAt(event) {
    if (!asset) return null
    const button = document.elementFromPoint(event.clientX, event.clientY)?.closest('[data-frame]')
    return button && atlasGrid(asset).find(p => p.frame.id === button.dataset.frame)
  }
  list.onpointerdown = e => {
    if (e.button !== 0) return
    atlasStart = frameAt(e)
    if (atlasStart) list.setPointerCapture(e.pointerId)
  }
  list.onpointerup = e => {
    if (!atlasStart) return
    const end = frameAt(e)
    const start = atlasStart
    atlasStart = null
    if (!end) return
    if (end.frame === start.frame) {
      brush = tile(asset, end.frame)
      choose('pencil')
    } else showStamp(atlasStamp(asset, start, end))
  }
  list.onpointercancel = () => { atlasStart = null }

  function refresh() {
    const { doc, map } = context()
    bar.hidden = palette.hidden = !map
    if (!map) {
      panel.hidden = true
      return
    }
    assets = doc.assets.filter(a => a.frames?.length)
    if (stamp && stamp.layers.some(l => l.cells.some(c => c && !assets.some(a =>
      a.id === c.assetId && a.frames.some(f => f.id === c.frameId))))) stamp = null
    if (!assets.some(a => a.id === brush?.assetId && a.frames.some(f => f.id === brush.frameId))) brush = null
    const id = brush?.assetId ?? select.value
    select.replaceChildren(...assets.map(a => new Option(a.name, a.id)))
    if (assets.some(a => a.id === id)) select.value = id
    showFrames()
    if (asset && asset.id === ruleAsset && rules.some(cell => cell && !asset.frames.some(f => f.id === cell.frameId))) {
      ruleAsset = null
      rules = []
    }
    if (asset?.id !== ruleAsset && tool.startsWith('smart')) tool = 'inspect'
    if (!stamp && tool === 'stamp') tool = 'inspect'
    sync()
  }

  select.onchange = () => {
    brush = null
    showFrames()
    choose('inspect')
  }
  for (const button of bar.querySelectorAll('[data-tool]')) button.onclick = () => choose(button.dataset.tool)

  function start(e, point) {
    if (gesture || !point || (e.button !== 0 && e.button !== 2)) return false
    const { doc, map, layer, projectId } = context()
    if (!layer) return false
    if (e.button === 2 || tool === 'eyedropper') {
      const cell = layer.cells[point.index]
      if (!cell) {
        hint('空格 · 未选取瓦片')
        return true
      }
      brush = { ...cell }
      select.value = cell.assetId
      showFrames()
      choose('pencil')
      return true
    }
    if (tool === 'inspect') return false
    if (tool === 'stamp') {
      previewStamp(point)
      return true
    }
    if (tool.startsWith('smart') && (asset?.id !== ruleAsset || !rules.some(Boolean))) {
      hint('请先设置邻接规则')
      return true
    }
    if (layer.locked && tool !== 'select') {
      hint('图层已锁定')
      return true
    }
    if (!brush && ['pencil', 'rect', 'fill'].includes(tool)) {
      hint('请先选择瓦片')
      return true
    }
    gesture = { doc, map, layer, projectId, start: point, last: point, pointer: e.pointerId, points: new Set() }
    preview = createMapPatch(projectId, map)
    if (tool === 'fill') {
      fill(map, layer, point, brush, preview)
      finish(e, point)
    } else {
      canvas.setPointerCapture(e.pointerId)
      move(e, point)
    }
    return true
  }

  function move(e, point) {
    if (!gesture || gesture.pointer !== e.pointerId || !point) return
    const { layer, start, last, projectId, map } = gesture
    const paint = (x, y) => preview.write(layer, x, y, tool === 'eraser' ? null : brush)
    if (tool === 'select') drawSelection(start, point)
    else if (tool.startsWith('smart')) updateNetwork(gesture, point)
    else if (tool === 'rect') {
      preview = createMapPatch(projectId, map)
      rectangle(start, point, paint)
    } else if (tool !== 'fill') {
      line(last, point, paint)
    }
    gesture.last = point
  }

  function finish(e, point) {
    if (!gesture || gesture.pointer !== e.pointerId) return
    const active = context()
    if (active.doc !== gesture.doc || active.map !== gesture.map || active.layer !== gesture.layer ||
        active.projectId !== gesture.projectId) {
      cancel()
      draw()
      return
    }
    move(e, point)
    if (tool === 'select') {
      showStamp(mapStamp(active.map, active.layer, gesture.start, gesture.last, $('stampAll').checked, active.doc.assets))
      return
    }
    const command = preview.command()
    cancel()
    commit(command)
  }

  return {
    start, move, finish, refresh, cancel,
    inspect() { choose('inspect') },
    get brush() { return brush },
    refreshImages() {
      if (asset && !palette.hidden && !atlasStart) showFrames()
    },
    reset() {
      cancel()
      atlasStart = null
      stamp = ruleAsset = null
      rules = []
      dialog.close()
      brush = null
      tool = 'inspect'
    },
    get preview() { return preview }
  }
}