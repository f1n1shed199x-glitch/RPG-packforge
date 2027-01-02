// Unified Release Dependency Wizard & Formal Export Result Panel (R01 + R02)
// Pure safe DOM APIs (zero innerHTML).
//
// Features:
// - R01: Select any combination of assets, maps, characters, and events; BFS strong-reference
//   closure with cycle dedup; volume estimation; optional toggles; default exclusions;
//   root-to-missing path reporting; live revision lock & edit-triggered staleness invalidation.
// - R02: Formal `packforge-resource/2` writer (`src/export/write.js`) with fixed directory/ASCII
//   order, ID-based filenames (Chinese only in display fields), full pre-download self-check &
//   post-ZIP readback verification, and an inline Export Result Page showing manifest version,
//   entries, file sizes/SHA-256 digests, structured error reports, and gated ZIP download.

import { fetchProjectAssetBytes } from '../assets/library.js'
import {
  DEFAULT_EXCLUDED_CATEGORIES,
  computeReleasePlan,
  formatBytes,
  isReleasePlanFresh
} from './plan.js'
import { writeFormalReleasePack } from './write.js'

function el(tag, text = '', className = '') {
  const node = document.createElement(tag)
  if (text) node.textContent = text
  if (className) node.className = className
  return node
}

export function createReleaseWizardPanel({
  session,
  activeExportJobs,
  download,
  onStatus,
  onHint,
  getJSZip
}) {
  const $ = id => document.getElementById(id)
  const dialog = $('releaseWizardDialog')
  const packNameInput = $('rwPackName')
  const lockBanner = $('rwLockBanner')
  const staleBanner = $('rwStaleBanner')
  const clearAllBtn = $('rwClearAllBtn')
  const selectAllEventsBtn = $('rwSelectAllEventsBtn')
  const selectAllMapsBtn = $('rwSelectAllMapsBtn')
  const selectAllCharsBtn = $('rwSelectAllCharsBtn')
  const selectAllAssetsBtn = $('rwSelectAllAssetsBtn')

  const eventsListEl = $('rwEventsList')
  const charsListEl = $('rwCharsList')
  const mapsListEl = $('rwMapsList')
  const assetsListEl = $('rwAssetsList')

  const optCharAssets = $('rwOptCharAssets')
  const optAnims = $('rwOptAnims')
  const optSingleFrames = $('rwOptSingleFrames')
  const optScheduleMaps = $('rwOptScheduleMaps')
  const optRelatedChars = $('rwOptRelatedChars')
  const optHiddenSecret = $('rwOptHiddenSecret')

  const summaryEl = $('rwSummary')
  const autoListEl = $('rwAutoIncludedList')
  const volumeEl = $('rwVolumeBreakdown')
  const missingListEl = $('rwMissingList')
  const excludedListEl = $('rwExcludedList')
  const statusEl = $('rwStatus')

  // R02 Export Result Page elements
  const resultSection = $('rwResultSection')
  const resultBadge = $('rwResultBadge')
  const resultMeta = $('rwResultMeta')
  const resultFilesEl = $('rwResultFiles')
  const resultErrorsEl = $('rwResultErrors')
  const downloadVerifiedBtn = $('rwDownloadVerifiedBtn')
  const exportReportBtn = $('rwExportReportBtn')

  const regenerateBtn = $('rwRegenerateBtn')
  const buildCheckBtn = $('rwBuildCheckBtn')
  const exportZipBtn = $('rwExportZipBtn')
  const closeBtn = $('rwCloseBtn')

  const selected = {
    eventIds: new Set(),
    characterIds: new Set(),
    mapIds: new Set(),
    assetIds: new Set()
  }

  let lockedPlan = null
  let lockedDoc = null
  let lockedBytes = new Map()
  let lastWriteResult = null
  let lastProjectId = null
  let busy = false
  let planJobToken = null

  function getCurrentRevisionState() {
    const snap = session.getSnapshot()
    return {
      projectId: snap.projectId,
      rev: snap.rev,
      editSeq: snap.editSeq,
      dirty: snap.dirty,
      doc: session.state.doc
    }
  }

  function currentOptions(doc) {
    return {
      packName: packNameInput.value.trim() || doc?.name || '发行包',
      includeCharacterAssets: Boolean(optCharAssets.checked),
      includeAnimations: Boolean(optAnims.checked),
      includeSingleFrames: Boolean(optSingleFrames.checked),
      includeScheduleMaps: Boolean(optScheduleMaps.checked),
      includeRelatedCharacters: Boolean(optRelatedChars.checked),
      includeHiddenSecret: Boolean(optHiddenSecret.checked)
    }
  }

  function currentSelectionSnapshot() {
    return {
      eventIds: [...selected.eventIds],
      characterIds: [...selected.characterIds],
      mapIds: [...selected.mapIds],
      assetIds: [...selected.assetIds]
    }
  }

  function resetForProjectSwitch() {
    if (planJobToken) {
      session.cancelJob(planJobToken)
      planJobToken = null
    }
    selected.eventIds.clear()
    selected.characterIds.clear()
    selected.mapIds.clear()
    selected.assetIds.clear()
    lockedPlan = null
    lockedDoc = null
    lockedBytes = new Map()
    lastWriteResult = null
    lastProjectId = session.state.projectId
    busy = false
    if (resultSection) resultSection.hidden = true
    if (dialog?.open) dialog.close()
  }

  function renderChecklist(container, items, idSet, labelFn, kind) {
    container.replaceChildren()
    if (!items.length) {
      container.append(el('div', '无条目', 't01-muted'))
      return
    }
    for (const item of items) {
      const row = el('label', '', 'r01-pick-row')
      row.dataset.kind = kind
      row.dataset.entityId = item.id
      const cb = document.createElement('input')
      cb.type = 'checkbox'
      cb.value = item.id
      cb.dataset.kind = kind
      cb.dataset.entityId = item.id
      cb.checked = idSet.has(item.id)
      cb.onchange = () => {
        if (cb.checked) idSet.add(item.id)
        else idSet.delete(item.id)
        regeneratePlan()
      }
      row.append(cb, el('span', labelFn(item)))
      container.append(row)
    }
  }

  function renderSelectors() {
    const doc = session.state.doc
    if (!doc || doc.format !== 2) return
    const validEvents = new Set((doc.events ?? []).map(e => e.id))
    const validChars = new Set((doc.characters ?? []).map(c => c.id))
    const validMaps = new Set((doc.maps ?? []).map(m => m.id))
    const validAssets = new Set((doc.assets ?? []).map(a => a.id))

    for (const id of [...selected.eventIds]) if (!validEvents.has(id)) selected.eventIds.delete(id)
    for (const id of [...selected.characterIds]) if (!validChars.has(id)) selected.characterIds.delete(id)
    for (const id of [...selected.mapIds]) if (!validMaps.has(id)) selected.mapIds.delete(id)
    for (const id of [...selected.assetIds]) if (!validAssets.has(id)) selected.assetIds.delete(id)

    renderChecklist(
      eventsListEl,
      doc.events ?? [],
      selected.eventIds,
      e => `[${e.kind === 'planned' ? '剧情' : '史实'}] ${e.title} (${e.id})`,
      'event'
    )
    renderChecklist(
      charsListEl,
      doc.characters ?? [],
      selected.characterIds,
      c => `${c.name} (${c.id})`,
      'character'
    )
    renderChecklist(
      mapsListEl,
      doc.maps ?? [],
      selected.mapIds,
      m => `${m.name} (${m.width}×${m.height})`,
      'map'
    )
    renderChecklist(
      assetsListEl,
      doc.assets ?? [],
      selected.assetIds,
      a => `${a.name} [${a.kind}] (${a.width}×${a.height})`,
      'asset'
    )
  }

  function renderExcludedDefaults() {
    excludedListEl.replaceChildren()
    for (const ex of DEFAULT_EXCLUDED_CATEGORIES) {
      excludedListEl.append(el('li', `${ex.label} — ${ex.reason}`))
    }
  }

  function renderResultPage(isStale) {
    if (!resultSection) return
    if (!lastWriteResult) {
      resultSection.hidden = true
      downloadVerifiedBtn.disabled = true
      exportReportBtn.disabled = true
      return
    }
    resultSection.hidden = false
    const res = lastWriteResult
    const verifiedOk = Boolean(res.ok && res.canDownload && !isStale)

    resultSection.dataset.ok = String(verifiedOk)
    resultSection.dataset.stale = String(Boolean(isStale))
    resultSection.dataset.errorCount = String(res.errors?.length ?? 0)
    resultSection.dataset.fileCount = String(res.manifest?.files?.length ?? 0)

    if (isStale) {
      resultBadge.textContent = '旧自检结果已失效 · 请重新生成计划后再自检'
      resultBadge.className = 'r02-badge is-fail'
    } else if (res.ok && res.canDownload) {
      resultBadge.textContent = '自检通过 · 已允许下载正式包'
      resultBadge.className = 'r02-badge is-pass'
    } else {
      resultBadge.textContent = `自检失败 · 已阻止下载（共 ${res.errors?.length ?? 0} 项错误）`
      resultBadge.className = 'r02-badge is-fail'
    }

    const entriesList = res.manifest?.entries ? Object.entries(res.manifest.entries).map(([k, v]) => `${k}:${v}`).join(' · ') : '无'
    const fileCount = res.manifest?.files?.length ?? 0
    const formatVer = res.manifest?.format ?? res.report?.format ?? 'packforge-resource/2'
    const sizeInfo = res.summary
      ? `解包总计 ${formatBytes(res.summary.unpackedBytes)} · ZIP ${formatBytes(res.summary.zipBytes)}`
      : '未生成 ZIP'
    resultMeta.textContent =
      `契约版本：${formatVer} · 入口：${entriesList} · 清单文件：${fileCount} 个 · ${sizeInfo}`

    resultFilesEl.replaceChildren()
    const mFiles = res.manifest?.files ?? []
    if (!mFiles.length) {
      resultFilesEl.append(el('div', '无清单文件。', 't01-muted'))
    } else {
      for (const f of mFiles) {
        const row = el('div', `${f.path}  |  ${f.size} B  |  ${f.sha256}`, 'r02-file-row')
        row.dataset.path = f.path
        row.dataset.size = String(f.size)
        row.dataset.sha256 = f.sha256
        resultFilesEl.append(row)
      }
    }

    resultErrorsEl.replaceChildren()
    if (!res.errors?.length) {
      resultErrorsEl.append(el('div', '全部自检与 ZIP 读回校验通过：无缺图块、无错尺寸、无路径重复、无部分写入、无原文/绝对路径泄露。', 't03-ok-note'))
    } else {
      for (const err of res.errors) {
        const line = `[${err.code}]${err.entityId ? ` (${err.entityId})` : ''}${err.path ? ` [${err.path}]` : ''} ${err.message}`
        const div = el('div', line, 't03-issue-block r02-error-row')
        div.dataset.code = err.code
        resultErrorsEl.append(div)
      }
    }

    downloadVerifiedBtn.disabled = busy || !verifiedOk || !res.zipBytes
    exportReportBtn.disabled = busy || !res.report
  }

  function renderPlanView() {
    const state = getCurrentRevisionState()
    const freshness = lockedPlan ? isReleasePlanFresh(lockedPlan, state) : { fresh: false, reason: '尚未生成发行计划', changedFields: [] }
    const isStale = Boolean(lockedPlan && !freshness.fresh)

    if (!lockedPlan) {
      lockBanner.textContent = `当前工程修订：v${state.rev} · 编辑序号 #${state.editSeq}（尚未锁定计划）`
      lockBanner.dataset.locked = 'false'
      lockBanner.dataset.stale = 'false'
      staleBanner.hidden = true
      summaryEl.textContent = '请勾选需要发行的事件、人物、地图或素材，点击「重新生成计划」锁定修订并计算依赖。'
      summaryEl.dataset.canBuild = 'false'
      summaryEl.dataset.stale = 'false'
      autoListEl.replaceChildren(el('div', '尚未计算依赖。', 't01-muted'))
      volumeEl.replaceChildren(el('div', '0 B', 't01-muted'))
      missingListEl.replaceChildren(el('div', '无', 't01-muted'))
      buildCheckBtn.disabled = true
      exportZipBtn.disabled = true
      renderResultPage(isStale)
      return
    }

    const lk = lockedPlan.lock
    lockBanner.textContent =
      `已锁定修订：v${lk.rev} · 编辑序号 #${lk.editSeq} · 摘要 ${lk.docHash.slice(0, 8)} · 计划 ${lk.planId}` +
      (lk.dirty ? '（含未保存草稿）' : '（已保存版本）')
    lockBanner.dataset.locked = 'true'
    lockBanner.dataset.stale = String(isStale)
    lockBanner.dataset.planId = lk.planId
    lockBanner.dataset.editSeq = String(lk.editSeq)
    lockBanner.dataset.rev = String(lk.rev)
    lockBanner.dataset.docHash = lk.docHash

    if (isStale) {
      staleBanner.hidden = false
      staleBanner.textContent = `旧计划已失效：${freshness.reason}。请点击「重新生成计划」锁定最新修订后再导出。`
    } else {
      staleBanner.hidden = true
      staleBanner.textContent = ''
    }

    const res = lockedPlan.resolved
    const vol = lockedPlan.volume
    const statusLabel = isStale
      ? '旧计划已失效（需重新生成）'
      : lockedPlan.canBuild
        ? '可自检并发行'
        : '存在缺件或阻塞，禁止发行'

    summaryEl.dataset.canBuild = String(lockedPlan.canBuild && !isStale)
    summaryEl.dataset.stale = String(isStale)
    summaryEl.dataset.selectedCount = String(lockedPlan.selected.length)
    summaryEl.dataset.autoCount = String(lockedPlan.autoIncluded.length)
    summaryEl.dataset.eventCount = String(res.events.length)
    summaryEl.dataset.characterCount = String(res.characters.length)
    summaryEl.dataset.mapCount = String(res.maps.length)
    summaryEl.dataset.assetCount = String(res.assets.length)
    summaryEl.dataset.missingCount = String(lockedPlan.missingDependencies.length)
    summaryEl.dataset.blockingCount = String(lockedPlan.blockingIssues.length)
    summaryEl.dataset.cycleEdgeCount = String(lockedPlan.traversal.cycleEdges.length)
    summaryEl.dataset.totalBytes = String(vol.totalBytes)

    summaryEl.textContent =
      `已选 ${lockedPlan.selected.length} 项 · 自动带入 ${lockedPlan.autoIncluded.length} 项 · ` +
      `总计：事件 ${res.events.length} / 人物 ${res.characters.length} / 地图 ${res.maps.length} / 素材 ${res.assets.length} · ` +
      `预计体积 ${formatBytes(vol.totalBytes)}${vol.hasUnknownSizes ? '（含估算）' : ''} · ` +
      `环/重边去重 ${lockedPlan.traversal.cycleEdges.length} 次 · 状态：${statusLabel}`

    autoListEl.replaceChildren()
    if (!lockedPlan.autoIncluded.length) {
      autoListEl.append(el('div', '无额外自动带入项。', 't01-muted'))
    } else {
      for (const item of lockedPlan.autoIncluded) {
        const div = el('div', '', 'r01-auto-row')
        div.dataset.kind = item.kind
        div.dataset.entityId = item.id
        div.append(
          el('strong', `[${item.kindLabel}] ${item.name} (${item.id})`),
          el('div', `依赖路径：${item.pathText}`, 'r01-path-text')
        )
        autoListEl.append(div)
      }
    }

    volumeEl.replaceChildren()
    const catLine =
      `总计 ${formatBytes(vol.totalBytes)}（文件 ${vol.files.length} 个：` +
      `素材 ${formatBytes(vol.byCategory.assets)} / 地图 ${formatBytes(vol.byCategory.maps)} / ` +
      `人物 ${formatBytes(vol.byCategory.characters)} / 事件 ${formatBytes(vol.byCategory.events)} / ` +
      `清单 ${formatBytes(vol.byCategory.manifest)}）`
    volumeEl.append(el('div', catLine, 'r01-vol-head'))
    for (const f of vol.files) {
      volumeEl.append(
        el('div', `${f.path} — ${formatBytes(f.bytes)}${f.exact ? '' : ' (预估)'}`, 'r01-vol-file')
      )
    }

    missingListEl.replaceChildren()
    if (!lockedPlan.missingDependencies.length && !lockedPlan.blockingIssues.length) {
      missingListEl.append(el('div', '强引用完整，无缺件路径与阻塞项。', 't03-ok-note'))
    } else {
      for (const m of lockedPlan.missingDependencies) {
        const div = el('div', '', 't03-issue-block r01-missing-row')
        div.dataset.code = m.code
        div.dataset.missingId = m.missingId
        div.append(
          el('strong', `[缺件·${m.code}] ${m.reason}`),
          el('div', `路径：${m.pathText}`, 'r01-path-text')
        )
        missingListEl.append(div)
      }
      for (const b of lockedPlan.blockingIssues) {
        const div = el('div', `[阻塞·${b.code}] ${b.reason}`, 't03-issue-block r01-block-row')
        div.dataset.code = b.code
        missingListEl.append(div)
      }
    }
    for (const w of lockedPlan.warnings) {
      missingListEl.append(el('div', `[提示·${w.code}] ${w.reason}`, 't03-issue-pending'))
    }

    buildCheckBtn.disabled = busy || isStale || !lockedPlan
    exportZipBtn.disabled = busy || isStale || !lockedPlan.canBuild
    renderResultPage(isStale)
  }

  async function regeneratePlan() {
    const doc = session.state.doc
    if (!doc || doc.format !== 2) return
    if (planJobToken) {
      session.cancelJob(planJobToken)
      planJobToken = null
    }

    const snap = session.getSnapshot()
    const docClone = structuredClone(doc)
    const selectionSnap = currentSelectionSnapshot()
    const optsSnap = currentOptions(docClone)
    const lockInput = {
      projectId: snap.projectId,
      rev: snap.rev,
      editSeq: snap.editSeq,
      dirty: snap.dirty
    }

    lastWriteResult = null
    const initialPlan = computeReleasePlan(docClone, {
      selection: selectionSnap,
      options: optsSnap,
      revisionLock: lockInput
    })
    lockedPlan = initialPlan
    lockedDoc = docClone
    lockedBytes = new Map()
    renderPlanView()

    const assetIds = initialPlan.resolvedIds.assetIds
    if (!assetIds.length || !snap.projectId) {
      statusEl.textContent = initialPlan.canBuild
        ? `已锁定计划 ${initialPlan.lock.planId}（v${initialPlan.lock.rev} / #${initialPlan.lock.editSeq}），可自检并导出。`
        : '计划已更新：存在缺件或未选择项，暂不可导出。'
      return
    }

    const job = session.beginJob('release-wizard-plan')
    planJobToken = job.token
    const active = () => session.canApplyJob(job.token, { requireSameRev: true, requireSameEditSeq: true })
    busy = true
    exportZipBtn.disabled = true
    buildCheckBtn.disabled = true
    statusEl.textContent = `正在核对 ${assetIds.length} 项依赖素材字节并计算精确体积…`

    const fetchedBytes = new Map()
    const missingByteIds = []
    try {
      const assetsToFetch = docClone.assets.filter(a => assetIds.includes(a.id))
      for (const asset of assetsToFetch) {
        try {
          const bytes = await fetchProjectAssetBytes(snap.projectId, asset.currentHash, { signal: job.signal })
          if (!active()) return
          fetchedBytes.set(asset.id, bytes)
        } catch {
          if (job.signal.aborted || !active()) return
          missingByteIds.push(asset.id)
        }
      }
      if (!active()) return

      const verifiedPlan = computeReleasePlan(docClone, {
        selection: selectionSnap,
        options: optsSnap,
        revisionLock: lockInput,
        assetBytesById: fetchedBytes,
        missingAssetByteIds: missingByteIds
      })
      lockedPlan = verifiedPlan
      lockedDoc = docClone
      lockedBytes = fetchedBytes
      statusEl.textContent = verifiedPlan.canBuild
        ? `已锁定修订 v${verifiedPlan.lock.rev} / #${verifiedPlan.lock.editSeq}（精确核对 ${fetchedBytes.size} 项素材），可自检并导出。`
        : `检测到 ${verifiedPlan.missingDependencies.length} 处缺件与 ${verifiedPlan.blockingIssues.length} 处阻塞，禁止发行。`
    } finally {
      if (planJobToken === job.token) planJobToken = null
      session.endJob(job.token)
      busy = false
      renderPlanView()
    }
  }

  async function runWriteAndSelfCheck({ autoDownload = false } = {}) {
    if (busy || !lockedPlan || !lockedDoc) return
    const state = getCurrentRevisionState()
    const freshness = isReleasePlanFresh(lockedPlan, state)
    if (!freshness.fresh) {
      statusEl.textContent = freshness.reason
      renderPlanView()
      return
    }

    const job = session.beginJob('release-wizard-write')
    const active = () => session.canApplyJob(job.token, { requireSameRev: true, requireSameEditSeq: true })
    busy = true
    exportZipBtn.disabled = true
    buildCheckBtn.disabled = true
    downloadVerifiedBtn.disabled = true
    statusEl.textContent = '正在按契约写入正式包并执行自检与 ZIP 读回校验…'

    try {
      const requiredHashes = new Set(lockedPlan.resolved.assets.map(a => a.currentHash).filter(Boolean))
      if (requiredHashes.size) activeExportJobs.set(job.token, requiredHashes)

      const result = await writeFormalReleasePack(lockedPlan, lockedDoc, lockedBytes, {
        currentState: state,
        JSZip: getJSZip ? getJSZip() : globalThis.JSZip
      })
      if (!active()) return

      lastWriteResult = result
      if (result.plan) lockedPlan = result.plan

      if (!result.ok || !result.canDownload) {
        const firstErr = result.errors?.[0]
        const msg = `自检未通过，已阻止下载 · [${firstErr?.code ?? 'FAILED'}] ${firstErr?.message ?? '请检查错误报告'}`
        statusEl.textContent = msg
        if (onStatus) onStatus(msg)
        return
      }

      const s = result.summary
      const msg =
        `正式包自检通过（${s.format} · ${s.fileCount} 文件 · ${formatBytes(s.zipBytes)} · ${result.filename}）`
      statusEl.textContent = msg
      if (onHint) onHint(msg)

      if (autoDownload) {
        download(new Blob([result.zipBytes], { type: 'application/zip' }), result.filename)
      }
    } catch (err) {
      if (active()) {
        statusEl.textContent = '正式包写入失败 · ' + (err?.message || String(err))
        if (onStatus) onStatus('正式包写入失败 · ' + (err?.message || String(err)))
      }
    } finally {
      activeExportJobs.delete(job.token)
      session.endJob(job.token)
      busy = false
      renderPlanView()
    }
  }

  function downloadLastVerifiedZip() {
    if (busy || !lastWriteResult || !lastWriteResult.ok || !lastWriteResult.canDownload || !lastWriteResult.zipBytes) return
    const freshness = isReleasePlanFresh(lockedPlan, getCurrentRevisionState())
    if (!freshness.fresh) {
      statusEl.textContent = freshness.reason
      renderPlanView()
      return
    }
    download(new Blob([lastWriteResult.zipBytes], { type: 'application/zip' }), lastWriteResult.filename)
    const msg = `已下载自检通过的正式包 ${lastWriteResult.filename}`
    statusEl.textContent = msg
    if (onHint) onHint(msg)
  }

  function downloadErrorOrCheckReport() {
    if (!lastWriteResult?.report) return
    const base = lastWriteResult.filename
      ? lastWriteResult.filename.replace(/\.zip$/i, '')
      : (lockedPlan?.lock?.projectId || 'release')
    const reportName = `${base}.report.json`
    const text = JSON.stringify(lastWriteResult.report, null, 2) + '\n'
    download(new Blob([text], { type: 'application/json;charset=utf-8' }), reportName)
    statusEl.textContent = `已导出校验报告 ${reportName}`
    if (onHint) onHint(`已导出校验报告 ${reportName}`)
  }

  function notifyEditorStateChanged() {
    if (session.state.projectId !== lastProjectId) {
      resetForProjectSwitch()
      return
    }
    if (dialog?.open) {
      renderPlanView()
    }
  }

  function open() {
    const doc = session.state.doc
    if (!doc || doc.format !== 2) return
    if (session.state.projectId !== lastProjectId) {
      resetForProjectSwitch()
      packNameInput.value = doc.name || '发行包'
    } else if (!packNameInput.value.trim()) {
      packNameInput.value = doc.name || '发行包'
    }
    renderExcludedDefaults()
    renderSelectors()

    if (lockedPlan) {
      renderPlanView()
    } else {
      regeneratePlan()
    }
    dialog.showModal()
  }

  function close() {
    if (dialog?.open) dialog.close()
  }

  packNameInput.onchange = () => regeneratePlan()
  for (const toggle of [optCharAssets, optAnims, optSingleFrames, optScheduleMaps, optRelatedChars, optHiddenSecret]) {
    toggle.onchange = () => regeneratePlan()
  }

  clearAllBtn.onclick = () => {
    selected.eventIds.clear()
    selected.characterIds.clear()
    selected.mapIds.clear()
    selected.assetIds.clear()
    renderSelectors()
    regeneratePlan()
  }
  selectAllEventsBtn.onclick = () => {
    for (const e of (session.state.doc?.events ?? [])) selected.eventIds.add(e.id)
    renderSelectors()
    regeneratePlan()
  }
  selectAllMapsBtn.onclick = () => {
    for (const m of (session.state.doc?.maps ?? [])) selected.mapIds.add(m.id)
    renderSelectors()
    regeneratePlan()
  }
  selectAllCharsBtn.onclick = () => {
    for (const c of (session.state.doc?.characters ?? [])) selected.characterIds.add(c.id)
    renderSelectors()
    regeneratePlan()
  }
  selectAllAssetsBtn.onclick = () => {
    for (const a of (session.state.doc?.assets ?? [])) selected.assetIds.add(a.id)
    renderSelectors()
    regeneratePlan()
  }

  regenerateBtn.onclick = () => {
    renderSelectors()
    regeneratePlan()
  }
  buildCheckBtn.onclick = () => runWriteAndSelfCheck({ autoDownload: false })
  exportZipBtn.onclick = () => runWriteAndSelfCheck({ autoDownload: true })
  downloadVerifiedBtn.onclick = () => downloadLastVerifiedZip()
  exportReportBtn.onclick = () => downloadErrorOrCheckReport()
  closeBtn.onclick = close
  dialog.oncancel = e => {
    e.preventDefault()
    close()
  }

  return {
    open,
    close,
    resetForProjectSwitch,
    notifyEditorStateChanged,
    getLockedPlan: () => lockedPlan,
    getLastWriteResult: () => lastWriteResult
  }
}
