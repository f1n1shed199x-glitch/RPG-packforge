import { createBaseline, dimensionsDiffer, mapBaselines, previewBaseline } from './baselines.js'
import { fetchProjectAssetBytes } from '../assets/library.js'

export function createBaselinePanel({ session, activeMap, update }) {
  const $ = id => document.getElementById(id)
  const panel = $('baselinePanel')
  const select = $('baselineSelect')
  const scope = $('baselineScope')
  const status = $('baselineStatus')
  const dialog = $('baselineDialog')
  const summary = $('baselineSummary')
  const apply = $('baselineApply')
  let pending = null

  function cancel() {
    if (pending) session.endJob(pending.token)
    pending = null
    apply.disabled = true
    dialog.close()
  }

  function selected() {
    return mapBaselines(session.state.doc, activeMap()?.id).find(b => b.id === select.value)
  }

  function refreshScope() {
    const map = activeMap()
    const saved = selected()?.map
    scope.replaceChildren(new Option('请选择范围', ''))
    scope.disabled = !saved
    $('baselinePreview').disabled = true
    if (!saved) return
    scope.append(new Option('整图 · 含图层、碰撞及对象', 'all'))
    const resized = dimensionsDiffer(saved, map)
    status.textContent = resized ? '尺寸不同，仅可选择整图恢复' : ''
    if (resized) return
    for (const layer of map.layers) {
      if (layer.locked || !saved.layers?.some(l => l.id === layer.id)) continue
      scope.append(new Option('单层 · ' + layer.name + ' / ' + layer.id, 'layer:' + layer.id))
    }
  }

  function refresh() {
    cancel()
    const map = activeMap()
    panel.hidden = !map
    if (!map) return
    const entries = mapBaselines(session.state.doc, map.id)
    const id = select.value
    select.replaceChildren(...entries.map(b => new Option(
      b.name + ' · v' + b.version + ' · ' + b.id.slice(0, 8), b.id
    )))
    select.disabled = !entries.length
    if (entries.some(b => b.id === id)) select.value = id
    else select.selectedIndex = entries.length - 1
    refreshScope()
  }

  select.onchange = refreshScope
  scope.onchange = () => { $('baselinePreview').disabled = !scope.value }
  $('baselineSave').onclick = () => {
    const { doc, projectId, rev, editSeq } = session.state
    try {
      const next = createBaseline(doc, activeMap().id, {
        projectId, version: rev, editSeq, name: $('baselineName').value
      })
      update(next)
      select.value = next.extensions.baselines.at(-1).id
      refreshScope()
      $('baselineName').value = ''
      status.textContent = '基准已加入草稿，请保存工程'
    } catch (error) {
      status.textContent = error.message
    }
  }

  function describe(baseline, result, map, layerId) {
    const { changedCells, collision, layerChanges, objectChanges, restored, added, removed, warnings, incoming } = result
    const lines = [
      baseline.name + ' · 基准 v' + baseline.version + ' · 编辑序号 ' + baseline.editSeq,
      '来源工程 ' + baseline.projectId,
      map.name + ' / ' + map.id,
      layerId ? '恢复单层 · ' + layerId : '恢复整图',
      map.width + ' × ' + map.height + ' → ' + baseline.map.width + ' × ' + baseline.map.height,
      '瓦片变化 ' + changedCells + ' 格 · 碰撞变化 ' + collision + ' 格',
      ...layerChanges.map(l => l.action + '图层 ' + l.name + ' / ' + l.id + ' · ' + l.count + ' 格'),
      '对象变化 ' + objectChanges.length + ' 项',
      ...objectChanges.map(o => o.action + ' ' + o.id),
      '新增依赖 ' + (added.join('、') || '无'),
      '移除依赖 ' + (removed.join('、') || '无'),
      '补回素材 ' + (restored.join('、') || '无'),
      '入站门已检查 ' + incoming.length + ' 扇',
      ...warnings.map(w => '警告 · ' + w.objectId + ' ' + w.message)
    ]
    if (!result.changed) lines.push('当前内容与基准一致')
    return lines.join('\n')
  }

  function valid(job) {
    return pending === job && activeMap()?.id === job.mapId &&
      session.canApplyJob(job.token, { requireSameRev: true, requireSameEditSeq: true })
  }

  $('baselinePreview').onclick = async () => {
    const baseline = selected()
    const map = activeMap()
    if (!baseline || !scope.value) return
    const layerId = scope.value === 'all' ? null : scope.value.slice(6)
    const job = { ...session.beginJob('baseline'), mapId: map.id }
    pending = job
    apply.disabled = true
    summary.textContent = '检查基准与地图引用…'
    dialog.showModal()
    try {
      const preview = previewBaseline(session.state.doc, map.id, baseline.id, layerId)
      summary.textContent = describe(baseline, preview, map, layerId)
      if (!preview.changed) return
      summary.textContent += '\n正在校验素材…'
      for (const hash of preview.hashes) {
        if (!valid(job)) return
        await fetchProjectAssetBytes(job.token.projectId, hash, { signal: job.signal })
      }
      if (!valid(job)) return
      summary.textContent = describe(baseline, preview, map, layerId)
      job.result = preview.result
      apply.disabled = false
    } catch (error) {
      if (pending === job) summary.textContent = error.message
    }
  }
  apply.onclick = () => {
    if (!pending?.result) return
    if (!valid(pending)) {
      cancel()
      status.textContent = '工程或地图已变化，请重新预览'
      return
    }
    const next = pending.result
    cancel()
    update(next)
    status.textContent = '已恢复，可一次撤销'
  }
  $('baselineCancel').onclick = cancel
  dialog.oncancel = cancel
  return {
    refresh,
    reset() {
      cancel()
      panel.open = false
      select.replaceChildren()
      $('baselineName').value = ''
      status.textContent = ''
    }
  }
}