// Character Pack Export & Workflow Summary Panel (N07)
// Pure safe DOM APIs (zero innerHTML).

import { fetchProjectAssetBytes } from '../assets/library.js'
import {
  buildCharactersOnlyJson,
  buildCharacterReleasePackPlan,
  createCharacterReleaseZip,
  summarizeCharacterWorkflow
} from '../export/characters.js'

function el(tag, text = '', className = '') {
  const node = document.createElement(tag)
  if (text) node.textContent = text
  if (className) node.className = className
  return node
}

export function createCharacterPackPanel({
  session,
  activeExportJobs,
  download,
  onStatus,
  onHint,
  openCardDialog,
  getJSZip
}) {
  const $ = id => document.getElementById(id)
  const dialog = $('charPackDialog')
  const nameInput = $('charPackName')
  const modeSelect = $('charPackMode')
  const secretToggle = $('charPackIncludeHiddenSecret')
  const singleFramesToggle = $('charPackIncludeSingleFrames')
  const animsToggle = $('charPackIncludeAnims')
  const assetOptionsRow = $('charPackAssetOptions')
  const listEl = $('charPackList')
  const summaryEl = $('charPackSummary')
  const depListEl = $('charPackDepList')
  const statusEl = $('charPackStatus')
  const exportBtn = $('charPackExportBtn')
  const editCardBtn = $('charPackEditCardBtn')
  const closeBtn = $('charPackCloseBtn')
  const selectAllBtn = $('charPackSelectAll')
  const selectNoneBtn = $('charPackSelectNone')

  const baselineByProject = new Map()
  let selectedIds = new Set()
  let exporting = false

  function captureBaselineIfNeeded(projectId, doc) {
    if (!projectId || !doc || doc.format !== 2) return
    if (!baselineByProject.has(projectId)) {
      baselineByProject.set(projectId, structuredClone(doc))
    }
  }

  function resetBaseline(projectId, doc) {
    if (projectId && doc && doc.format === 2) {
      baselineByProject.set(projectId, structuredClone(doc))
    }
  }

  function includeAssetsMode() {
    return modeSelect.value === 'pack-with-assets'
  }

  function render() {
    const doc = session.state.doc
    if (!doc || doc.format !== 2) return
    const chars = Array.isArray(doc.characters) ? doc.characters : []
    const validIds = new Set(chars.map(c => c.id))
    selectedIds = new Set([...selectedIds].filter(id => validIds.has(id)))

    const includeAssets = includeAssetsMode()
    assetOptionsRow.hidden = !includeAssets

    // Character list
    listEl.replaceChildren()
    if (!chars.length) {
      listEl.append(el('p', '当前工程尚无已登记人物，请先从原文库登记或创建人物。', 'n07-empty'))
    } else {
      for (const ch of chars) {
        const row = el('label', '', 'n07-char-row')
        const cb = document.createElement('input')
        cb.type = 'checkbox'
        cb.value = ch.id
        cb.dataset.characterId = ch.id
        cb.checked = selectedIds.has(ch.id)
        cb.onchange = () => {
          if (cb.checked) selectedIds.add(ch.id)
          else selectedIds.delete(ch.id)
          renderSummary()
        }
        const rolePart = ch.role ? ` · ${ch.role}` : ''
        const mediaTags = [
          ch.portraitId ? '有头像' : '无头像',
          ch.spriteId ? '有行走图' : '无行走图',
          ch.hiddenSecret ? '含隐秘' : null
        ].filter(Boolean).join(' / ')
        const info = el('span', `${ch.name}${rolePart} · ${ch.id.slice(-8)}（${mediaTags}）`)
        row.append(cb, info)
        listEl.append(row)
      }
    }

    renderSummary()
  }

  function renderSummary() {
    const doc = session.state.doc
    const includeAssets = includeAssetsMode()
    const includeHiddenSecret = Boolean(secretToggle.checked)
    const baselineDoc = baselineByProject.get(session.state.projectId) ?? null
    const workflow = summarizeCharacterWorkflow(doc, {
      baselineDoc,
      selectedCharacterIds: [...selectedIds],
      includeAssets,
      includeHiddenSecret
    })

    summaryEl.dataset.selectedCount = String(workflow.selectedCount)
    summaryEl.dataset.addedCount = String(workflow.counts.added)
    summaryEl.dataset.modifiedCount = String(workflow.counts.modified)
    summaryEl.dataset.pendingCount = String(workflow.counts.pending)
    summaryEl.dataset.rejectedCount = String(workflow.counts.rejected)
    summaryEl.dataset.requiredAssets = String(workflow.counts.requiredAssets)
    summaryEl.dataset.blockingCount = String(workflow.counts.blockingIssues)
    summaryEl.dataset.warningCount = String(workflow.counts.warnings)
    summaryEl.dataset.depReady = String(workflow.dependencies.ready)

    const modeDesc = modeSelect.value === 'pack-with-assets'
      ? `带头像/行走图发行包（将打包 ${workflow.counts.requiredAssets} 项素材）`
      : modeSelect.value === 'pack-json-only'
        ? '纯人物发行包 ZIP（仅 characters/index.json，不打包图片，不伪造地图）'
        : '仅人物 JSON 文件（.characters.json）'

    summaryEl.textContent =
      `已选 ${workflow.selectedCount}/${workflow.totalCharacters} 位人物 · ` +
      `新增 ${workflow.counts.added} · 改动 ${workflow.counts.modified} · ` +
      `未处理候选 ${workflow.counts.pending} · 已拒绝候选 ${workflow.counts.rejected} · ` +
      `依赖状态：${workflow.dependencies.ready ? '就绪' : '存在阻塞项'}（阻塞 ${workflow.counts.blockingIssues} / 提醒 ${workflow.counts.warnings}） · ` +
      `模式：${modeDesc}`

    depListEl.replaceChildren()
    if (workflow.modifiedCharacters.length) {
      const modText = workflow.modifiedCharacters
        .map(m => `${m.name}（改动字段：${m.fields.join('、')}）`)
        .join('；')
      depListEl.append(el('div', '改动明细：' + modText, 'n07-dep-item'))
    }
    for (const dep of workflow.dependencies.characters) {
      const pLabel = dep.portrait.status === 'included'
        ? `头像就绪（${dep.portrait.name} ${dep.portrait.width}×${dep.portrait.height}）`
        : dep.portrait.status === 'omitted_json_only'
          ? `纯 JSON 模式忽略头像（${dep.portrait.name}）`
          : dep.portrait.status === 'missing'
            ? `头像缺失（${dep.portrait.assetId}）`
            : '无头像'
      const sLabel = dep.sprite.status === 'included'
        ? `行走图就绪（${dep.sprite.name} · ${dep.sprite.frameCount}帧 · 方向:${dep.sprite.directions.join('/') || '未标'}）`
        : dep.sprite.status === 'omitted_json_only'
          ? `纯 JSON 模式忽略行走图（${dep.sprite.name}）`
          : dep.sprite.status === 'direction_missing'
            ? `行走图方向帧缺失（${dep.sprite.name}）`
            : dep.sprite.status === 'missing'
              ? `行走图缺失（${dep.sprite.assetId}）`
              : '无行走图'
      const secLabel = dep.hasHiddenSecret
        ? (dep.hiddenSecretIncluded ? '隐秘：已显式选入' : '隐秘：默认排除')
        : ''
      depListEl.append(el('div', `${dep.name}（${dep.characterId}）：${pLabel} · ${sLabel}${secLabel ? ' · ' + secLabel : ''}`, 'n07-dep-item'))
    }
    for (const issue of workflow.dependencies.blockingIssues) {
      depListEl.append(el('div', `[阻塞] ${issue.message}`, 'n07-dep-error'))
    }
    for (const warn of workflow.dependencies.warnings) {
      depListEl.append(el('div', `[提醒] ${warn.message}`, 'n07-dep-warn'))
    }

    exportBtn.disabled = exporting || !workflow.dependencies.ready
    editCardBtn.disabled = !doc.characters.length
  }

  function open() {
    const doc = session.state.doc
    if (!doc || doc.format !== 2) return
    captureBaselineIfNeeded(session.state.projectId, doc)
    nameInput.value = doc.name || '人物包'
    selectedIds = new Set((doc.characters ?? []).map(c => c.id))
    secretToggle.checked = false
    statusEl.textContent = ''
    render()
    dialog.showModal()
  }

  function close() {
    if (dialog.open) dialog.close()
  }

  async function runExport() {
    if (exporting) return
    const doc = structuredClone(session.state.doc)
    if (!doc || doc.format !== 2 || !session.state.projectId) return
    const job = session.beginJob('character-pack-export')
    const active = () => session.canApplyJob(job.token, { requireSameRev: true, requireSameEditSeq: true })
    exporting = true
    exportBtn.disabled = true
    statusEl.textContent = '正在核对依赖并生成人物导出产物…'

    try {
      const mode = modeSelect.value
      const packName = nameInput.value.trim() || doc.name || '人物包'
      const chosenIds = [...selectedIds]
      const includeHiddenSecret = Boolean(secretToggle.checked)

      if (mode === 'raw-json') {
        const res = buildCharactersOnlyJson(doc, {
          packName,
          selectedCharacterIds: chosenIds,
          includeHiddenSecret
        })
        if (!res.ok) throw new Error(res.reason)
        if (!active()) return
        download(new Blob([res.jsonBytes], { type: 'application/json;charset=utf-8' }), res.filename)
        statusEl.textContent = `已导出纯人物 JSON（${res.characters.length} 位人物 · ${res.filename}）`
        if (onHint) onHint(`已导出 ${res.characters.length} 位人物 JSON`)
        return
      }

      const includeAssets = mode === 'pack-with-assets'
      const workflow = summarizeCharacterWorkflow(doc, {
        selectedCharacterIds: chosenIds,
        includeAssets,
        includeHiddenSecret
      })
      if (!workflow.dependencies.ready) {
        throw new Error(workflow.dependencies.blockingIssues[0]?.message || '存在未解决依赖或未选择人物')
      }

      const bytes = new Map()
      if (includeAssets && workflow.dependencies.requiredAssetIds.length) {
        const requiredAssets = doc.assets.filter(a => workflow.dependencies.requiredAssetIds.includes(a.id))
        activeExportJobs.set(job.token, new Set(requiredAssets.map(a => a.currentHash)))
        for (const asset of requiredAssets) {
          const png = await fetchProjectAssetBytes(job.token.projectId, asset.currentHash, { signal: job.signal })
          if (!active()) return
          bytes.set(asset.id, png)
        }
      }

      const plan = await buildCharacterReleasePackPlan(doc, bytes, {
        packName,
        selectedCharacterIds: chosenIds,
        includeAssets,
        includeHiddenSecret,
        includeSingleFrames: Boolean(singleFramesToggle.checked),
        includeAnimations: Boolean(animsToggle.checked),
        baselineDoc: baselineByProject.get(session.state.projectId) ?? null
      })
      if (!plan.ok) throw new Error(plan.reason)
      const built = await createCharacterReleaseZip(plan, getJSZip ? getJSZip() : globalThis.JSZip)
      if (!built.ok) throw new Error(built.reason)
      if (!active()) return

      download(new Blob([built.zipBytes], { type: 'application/zip' }), built.filename)
      statusEl.textContent =
        `已导出人物发行包（${built.summary.characterCount} 位人物 · ${built.summary.assetCount} 项素材 · ${built.filename}）`
      if (onHint) onHint(`已导出 ${built.summary.characterCount} 位人物、${built.summary.assetCount} 项素材`)
    } catch (err) {
      if (active()) {
        statusEl.textContent = '导出失败 · ' + (err?.message || String(err))
        if (onStatus) onStatus('人物包导出失败 · ' + (err?.message || String(err)))
      }
    } finally {
      activeExportJobs.delete(job.token)
      session.endJob(job.token)
      exporting = false
      renderSummary()
    }
  }

  modeSelect.onchange = render
  secretToggle.onchange = renderSummary
  singleFramesToggle.onchange = renderSummary
  animsToggle.onchange = renderSummary
  selectAllBtn.onclick = () => {
    selectedIds = new Set((session.state.doc?.characters ?? []).map(c => c.id))
    render()
  }
  selectNoneBtn.onclick = () => {
    selectedIds = new Set()
    render()
  }
  exportBtn.onclick = runExport
  editCardBtn.onclick = () => {
    close()
    if (openCardDialog) openCardDialog()
  }
  closeBtn.onclick = close
  dialog.oncancel = e => {
    e.preventDefault()
    close()
  }

  return { open, close, captureBaselineIfNeeded, resetBaseline }
}
