// Timeline Release Pack & Legacy Compatibility Diff Report Panel (T03)
// Pure safe DOM APIs (zero innerHTML).

import { fetchProjectAssetBytes } from '../assets/library.js'
import { sanitizePackSegment } from '../export/assets.js'
import {
  buildTimelineReleasePackPlan,
  createTimelineReleaseZip,
  inspectTimelineRelease
} from '../export/timeline.js'

function el(tag, text = '', className = '') {
  const node = document.createElement(tag)
  if (text) node.textContent = text
  if (className) node.className = className
  return node
}

export function createTimelineReleasePanel({
  session,
  activeExportJobs,
  download,
  onStatus,
  onHint,
  getJSZip
}) {
  const $ = id => document.getElementById(id)
  const dialog = $('timelineReleaseDialog')
  const nameInput = $('tlRelPackName')
  const includeMapsToggle = $('tlRelIncludeMaps')
  const includeAssetsToggle = $('tlRelIncludeAssets')
  const selectAllBtn = $('tlRelSelectAll')
  const selectReadyBtn = $('tlRelSelectReady')
  const selectNoneBtn = $('tlRelSelectNone')
  const eventListEl = $('tlRelEventList')
  const summaryEl = $('tlRelSummary')
  const issuesEl = $('tlRelIssues')
  const legacyDiffEl = $('tlRelLegacyDiff')
  const statusEl = $('tlRelStatus')
  const exportZipBtn = $('tlRelExportZipBtn')
  const exportDiffBtn = $('tlRelExportDiffBtn')
  const closeBtn = $('tlRelCloseBtn')

  let selectedIds = new Set()
  let exporting = false

  function render() {
    const doc = session.state.doc
    if (!doc || doc.format !== 2) return
    const events = Array.isArray(doc.events) ? doc.events : []
    const validIds = new Set(events.map(e => e.id))
    selectedIds = new Set([...selectedIds].filter(id => validIds.has(id)))

    // Full evaluation of all events for checkbox badges
    const fullInspect = inspectTimelineRelease(doc, {
      selectedEventIds: events.map(e => e.id),
      includeMaps: Boolean(includeMapsToggle.checked),
      includeAssets: Boolean(includeAssetsToggle.checked)
    })

    eventListEl.replaceChildren()
    if (!events.length) {
      eventListEl.append(el('p', '当前工程尚无年表事件，请先在年表面板创建史实或剧情事件。', 't01-muted'))
    } else {
      for (const evt of events) {
        const evState = fullInspect.evaluation.byEventId.get(evt.id)
        const row = el('label', '', `t03-rel-row t03-state-${evState?.status ?? 'ready'}`)
        row.dataset.eventId = evt.id
        row.dataset.kind = evt.kind
        row.dataset.status = evState?.status ?? 'ready'

        const cb = document.createElement('input')
        cb.type = 'checkbox'
        cb.value = evt.id
        cb.dataset.eventId = evt.id
        cb.checked = selectedIds.has(evt.id)
        cb.onchange = () => {
          if (cb.checked) selectedIds.add(evt.id)
          else selectedIds.delete(evt.id)
          renderInspection()
        }

        const kindText = evt.kind === 'history' ? '史实（无触发器）' : '剧情计划'
        const statusText = evState?.status === 'blocked'
          ? `阻塞发布 (${evState.blockingIssues.length})`
          : evState?.status === 'pending'
            ? `待补前提 (${evState.pendingPrerequisites.length})`
            : '可发布'
        const firstReason = evState?.blockingIssues?.[0]?.reason || evState?.pendingPrerequisites?.[0]?.reason || ''
        const text = `[${kindText}] ${evt.title} · ${statusText}${firstReason ? ' — ' + firstReason : ''}`
        row.append(cb, el('span', text))
        eventListEl.append(row)
      }
    }

    renderInspection()
  }

  function renderInspection() {
    const doc = session.state.doc
    if (!doc || doc.format !== 2) return
    const chosen = [...selectedIds]
    const inspection = inspectTimelineRelease(doc, {
      selectedEventIds: chosen,
      includeMaps: Boolean(includeMapsToggle.checked),
      includeAssets: Boolean(includeAssetsToggle.checked)
    })

    summaryEl.dataset.ready = String(inspection.ready)
    summaryEl.dataset.selectedCount = String(chosen.length)
    summaryEl.dataset.historyCount = String(inspection.evaluation.counts.history)
    summaryEl.dataset.plannedCount = String(inspection.evaluation.counts.planned)
    summaryEl.dataset.blockingCount = String(inspection.blockingIssues.length)
    summaryEl.dataset.pendingCount = String(inspection.pendingPrerequisites.length)
    summaryEl.dataset.fabricatedCount = String(inspection.legacyDiffReport.fabricatedFieldsCount)

    summaryEl.textContent =
      `已选 ${chosen.length} 条事件（史实 ${inspection.evaluation.counts.history} / 剧情 ${inspection.evaluation.counts.planned}） · ` +
      `依赖人物 ${inspection.requiredCharacterIds.length} / 地图 ${inspection.requiredMapIds.length} / 素材 ${inspection.requiredAssetIds.length} · ` +
      `状态：${inspection.ready ? '可发行' : '已阻止发布'}（阻塞 ${inspection.blockingIssues.length} / 待补 ${inspection.pendingPrerequisites.length}）`

    issuesEl.replaceChildren()
    if (!chosen.length) {
      issuesEl.append(el('div', '请至少勾选 1 条事件。', 't01-muted'))
    } else if (inspection.ready) {
      issuesEl.append(el('div', '所选事件均通过规则校验：史实无触发器、无周期 0、无无效锚点、无悬空角色、无可执行脚本。', 't03-ok-note'))
    } else {
      for (const issue of inspection.blockingIssues) {
        const div = el('div', `[阻塞·${issue.code}] (${issue.eventId} · ${issue.field}) ${issue.reason}`, 't03-issue-block')
        div.dataset.issueCode = issue.code
        div.dataset.eventId = issue.eventId
        issuesEl.append(div)
      }
      for (const pend of inspection.pendingPrerequisites) {
        const div = el('div', `[待补·${pend.code}] (${pend.eventId} · ${pend.field}) ${pend.reason}`, 't03-issue-pending')
        div.dataset.issueCode = pend.code
        div.dataset.eventId = pend.eventId
        issuesEl.append(div)
      }
    }

    // Legacy compatibility diff report (NEVER fabricates missing legacy required fields)
    legacyDiffEl.replaceChildren()
    const diff = inspection.legacyDiffReport
    legacyDiffEl.append(
      el(
        'div',
        `旧格式兼容差异报告（目标：${diff.targetFormat} · 虚构补足字段数：${diff.fabricatedFieldsCount} · 涉及差异事件 ${diff.summary.diffEventCount}/${diff.summary.totalEvents}，共 ${diff.summary.totalDiffs} 项差异）`,
        't03-diff-head'
      )
    )
    if (!diff.items.length) {
      legacyDiffEl.append(el('div', '未勾选事件。', 't01-muted'))
    } else {
      for (const item of diff.items) {
        const box = el('div', '', 't03-diff-item')
        box.dataset.eventId = item.eventId
        const mappedDay = item.legacyMapped?.triggerDay !== undefined
          ? `可无损映射 triggerDay=${item.legacyMapped.triggerDay}`
          : '不虚构 triggerDay'
        box.append(el('strong', `${item.title} (${item.eventId} · ${item.kind === 'history' ? '史实' : '剧情'}) — ${mappedDay}`))
        if (!item.diffs.length) {
          box.append(el('div', '无字段差异，可完整映射到旧格式。', 't03-ok-note'))
        } else {
          for (const d of item.diffs) {
            box.append(el('div', `• [${d.field}] ${d.reason}（可选处理：${d.options.join(' / ')}）`, 't03-diff-line'))
          }
        }
        legacyDiffEl.append(box)
      }
    }

    exportZipBtn.disabled = exporting || !inspection.ready
    exportDiffBtn.disabled = exporting || chosen.length === 0
  }

  function open() {
    const doc = session.state.doc
    if (!doc || doc.format !== 2) return
    nameInput.value = doc.name || '年表发行包'
    selectedIds = new Set((doc.events ?? []).map(e => e.id))
    statusEl.textContent = ''
    render()
    dialog.showModal()
  }

  function close() {
    if (dialog?.open) dialog.close()
  }

  async function runExportZip() {
    if (exporting) return
    const doc = structuredClone(session.state.doc)
    if (!doc || doc.format !== 2 || !session.state.projectId) return
    const job = session.beginJob('timeline-pack-export')
    const active = () => session.canApplyJob(job.token, { requireSameRev: true, requireSameEditSeq: true })
    exporting = true
    exportZipBtn.disabled = true
    statusEl.textContent = '正在校验剧情规则与依赖并生成年表发行包…'

    try {
      const packName = nameInput.value.trim() || doc.name || '年表发行包'
      const chosen = [...selectedIds]
      const includeMaps = Boolean(includeMapsToggle.checked)
      const includeAssets = Boolean(includeAssetsToggle.checked)

      const inspection = inspectTimelineRelease(doc, {
        selectedEventIds: chosen,
        includeMaps,
        includeAssets
      })
      if (!inspection.ready) {
        const first = inspection.blockingIssues[0] || inspection.pendingPrerequisites[0]
        throw new Error(first?.reason || '存在未解决阻塞项或待补前提')
      }

      const bytes = new Map()
      if (includeAssets && inspection.requiredAssetIds.length) {
        const requiredAssets = doc.assets.filter(a => inspection.requiredAssetIds.includes(a.id))
        activeExportJobs.set(job.token, new Set(requiredAssets.map(a => a.currentHash)))
        for (const asset of requiredAssets) {
          const png = await fetchProjectAssetBytes(job.token.projectId, asset.currentHash, { signal: job.signal })
          if (!active()) return
          bytes.set(asset.id, png)
        }
      }

      const plan = await buildTimelineReleasePackPlan(doc, bytes, {
        packName,
        selectedEventIds: chosen,
        includeMaps,
        includeAssets
      })
      if (!plan.ok) throw new Error(plan.reason)

      const built = await createTimelineReleaseZip(plan, getJSZip ? getJSZip() : globalThis.JSZip)
      if (!built.ok) throw new Error(built.reason)
      if (!active()) return

      download(new Blob([built.zipBytes], { type: 'application/zip' }), built.filename)
      const msg = `已发行年表包（史实 ${built.summary.historyCount} / 剧情 ${built.summary.plannedCount} / 人物 ${built.summary.characterCount} / 地图 ${built.summary.mapCount} · ${built.filename}）`
      statusEl.textContent = msg
      if (onHint) onHint(msg)
    } catch (err) {
      if (active()) {
        statusEl.textContent = '发行阻止 · ' + (err?.message || String(err))
        if (onStatus) onStatus('年表发行失败 · ' + (err?.message || String(err)))
      }
    } finally {
      activeExportJobs.delete(job.token)
      session.endJob(job.token)
      exporting = false
      renderInspection()
    }
  }

  function runExportDiff() {
    const doc = session.state.doc
    if (!doc || doc.format !== 2) return
    const chosen = [...selectedIds]
    const inspection = inspectTimelineRelease(doc, {
      selectedEventIds: chosen,
      includeMaps: Boolean(includeMapsToggle.checked),
      includeAssets: Boolean(includeAssetsToggle.checked)
    })
    const safeBase = sanitizePackSegment(nameInput.value.trim() || doc.name, 'timeline')
    const filename = `${safeBase}.legacy-diff.json`
    const jsonText = JSON.stringify(inspection.legacyDiffReport, null, 2) + '\n'
    download(new Blob([jsonText], { type: 'application/json;charset=utf-8' }), filename)
    statusEl.textContent = `已导出旧格式差异报告（${filename}，虚构补足字段数：0）`
    if (onHint) onHint(`已导出旧格式差异报告 ${filename}`)
  }

  includeMapsToggle.onchange = render
  includeAssetsToggle.onchange = render
  selectAllBtn.onclick = () => {
    selectedIds = new Set((session.state.doc?.events ?? []).map(e => e.id))
    render()
  }
  selectReadyBtn.onclick = () => {
    const doc = session.state.doc
    if (!doc) return
    const full = inspectTimelineRelease(doc, {
      selectedEventIds: (doc.events ?? []).map(e => e.id),
      includeMaps: Boolean(includeMapsToggle.checked),
      includeAssets: Boolean(includeAssetsToggle.checked)
    })
    selectedIds = new Set(full.evaluation.publishableIds)
    render()
  }
  selectNoneBtn.onclick = () => {
    selectedIds = new Set()
    render()
  }
  exportZipBtn.onclick = runExportZip
  exportDiffBtn.onclick = runExportDiff
  closeBtn.onclick = close
  dialog.oncancel = e => {
    e.preventDefault()
    close()
  }

  return { open, close }
}
