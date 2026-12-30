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
  renderBackupSummary
} from './src/ui/projects.js'

const $ = id => document.getElementById(id)
const map = $('map')
const ctx = map.getContext('2d')

const session = createEditorSession(create('苇岸渡口', true))
let switching = false
let switchSeq = 0
let loadWarning = ''
let inFlightSavePromise = null
let player = null
let tool = { kind: 'tile', tile: 1 }
let stroke = null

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
    if (img?.naturalWidth) c.drawImage(img, 0, 0, 32, 32)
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

function drawV2ReadOnlyPreview(doc) {
  ctx.clearRect(0, 0, map.width, map.height)
  ctx.fillStyle = '#15202b'
  ctx.fillRect(0, 0, map.width, map.height)
  const firstMap = Array.isArray(doc.maps) && doc.maps.length > 0 ? doc.maps[0] : null
  if (!firstMap) {
    if ($('mapDim')) $('mapDim').textContent = 'v2 只读预览'
    ctx.fillStyle = '#94aab8'
    ctx.font = '15px system-ui'
    ctx.fillText('v2 工程（无地图层，所有 v2 字段已只读保留）', 24, 42)
    return
  }
  if ($('mapDim')) $('mapDim').textContent = `${firstMap.width} × ${firstMap.height} (v2 只读)`
  const tilePx = Math.max(4, Math.min(32, Math.floor(Math.min(map.width / firstMap.width, map.height / firstMap.height))))
  const layer = Array.isArray(firstMap.layers) ? firstMap.layers.find(l => l.visible) || firstMap.layers[0] : null
  if (layer && Array.isArray(layer.cells)) {
    for (let i = 0; i < layer.cells.length; i++) {
      const cell = layer.cells[i]
      if (!cell) continue
      const x = (i % firstMap.width) * tilePx
      const y = Math.floor(i / firstMap.width) * tilePx
      ctx.save()
      ctx.translate(x, y)
      ctx.scale(tilePx / 32, tilePx / 32)
      const terrainMatch = /^frame_terrain_([0-5])$/.exec(cell.frameId || '')
      if (terrainMatch) {
        tile(ctx, Number(terrainMatch[1]), i)
      } else {
        ctx.fillStyle = '#4e798c'
        ctx.fillRect(0, 0, 32, 32)
        ctx.strokeStyle = '#85e0be66'
        ctx.strokeRect(1, 1, 30, 30)
      }
      if ($('grid').checked) {
        ctx.strokeStyle = '#122e3733'
        ctx.strokeRect(0.5, 0.5, 32, 32)
      }
      ctx.restore()
    }
  }
  if (Array.isArray(firstMap.objects)) {
    for (const obj of firstMap.objects) {
      if (obj.kind !== 'spawn' && obj.kind !== 'npc') continue
      ctx.save()
      ctx.translate(obj.x * tilePx, obj.y * tilePx)
      ctx.scale(tilePx / 32, tilePx / 32)
      tile(ctx, obj.kind === 'spawn' ? 6 : 7)
      ctx.restore()
    }
  }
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

function render() {
  palette()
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

map.oncontextmenu = e => e.preventDefault()
map.onpointerdown = e => {
  if (player !== null || switching || stroke || !isV1()) return
  if (e.button === 2) { const i = index(e); if (i >= 0) choose(currentDoc().cells[i]); return }
  if (e.button !== 0) return
  map.setPointerCapture(e.pointerId)
  stroke = structuredClone(currentDoc())
  paint(e)
}
map.onpointermove = paint
map.onpointerup = finishStroke
map.onpointercancel = () => {
  if (!stroke) return
  session.state.doc = stroke
  stroke = null
  draw()
}
map.onlostpointercapture = finishStroke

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
  const snap = session.openProject(result)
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
  $('dialog').close()
  runProjectTransition('新建工程', () => api({ rev: 0, data: create(title, demo) }))
}

function download(blob, name) {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 5000)
}

$('exportBtn').onclick = () => download(new Blob([JSON.stringify(currentDoc())]), 'project.json')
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
    hint('当前 v2 工程素材已只读保留，后续工单开放编辑')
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
          const c = canvas()
          const g = c.getContext('2d')
          g.imageSmoothingEnabled = false
          g.drawImage(img, x, y, n, n, 0, 0, 32, 32)
          tiles.push(c.toDataURL())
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

$('pick').onclick = () => { if (player === null && !switching && isV1()) $('asset').click() }
$('asset').onchange = e => {
  const f = e.target.files[0]
  e.target.value = ''
  if (f) importAssetFile(f)
}

const pad = $('pad')
const pen = pad.getContext('2d')
let pixelJobToken = null
$('edit').onclick = () => {
  if (!isV1() || player !== null || switching) return
  pen.clearRect(0, 0, 32, 32)
  if (tool.kind === 'tile' && isValidTile(tool.tile, currentDoc().tiles.length)) tile(pen, tool.tile)
  pixelJobToken = session.beginJob('pixel-edit').token
  $('pixel').showModal()
}
pad.onpointerdown = e => { pad.setPointerCapture(e.pointerId); ink(e) }
pad.onpointermove = e => { if (pad.hasPointerCapture(e.pointerId)) ink(e) }
function ink(e) {
  const r = pad.getBoundingClientRect()
  const x = Math.floor(((e.clientX - r.left) * 32) / r.width)
  const y = Math.floor(((e.clientY - r.top) * 32) / r.height)
  pen.fillStyle = $('color').value
  if ($('erase').checked) pen.clearRect(x, y, 1, 1)
  else pen.fillRect(x, y, 1, 1)
}
$('dismiss').onclick = () => {
  if (pixelJobToken) { session.endJob(pixelJobToken); pixelJobToken = null }
  $('pixel').close()
}
$('png').onclick = () => pad.toBlob(b => download(b, 'tile.png'))
$('apply').onclick = () => {
  $('pixel').close()
  const token = pixelJobToken
  pixelJobToken = null
  if (token && !session.canApplyJob(token)) {
    session.endJob(token)
    return
  }
  if (token) session.endJob(token)
  try { append([pad.toDataURL()]) } catch (e) { say(e.message) }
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
