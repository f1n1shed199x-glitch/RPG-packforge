import { prepareBatch } from './batch.js'
import { uploadProjectObjects } from '../../assets/library.js'

function showReport(container, report, actions) {
  const entries = report.entries
  for (const action of ['新建', '复用', '替换', '未解析', '跳过']) {
    const group = document.createElement('div')
    const rows = entries.filter(entry => entry.action === action)
    const label = document.createElement('strong')
    label.textContent = action + ' · ' + rows.length
    group.append(label)
    for (const entry of rows) {
      const row = document.createElement('p')
      row.textContent = entry.path + (entry.reason ? ' · ' + entry.reason : '')
      if (actions) {
        const open = document.createElement('button')
        open.type = 'button'
        if (entry.assetId && actions.doc.assets.some(a => a.id === entry.assetId)) {
          open.textContent = '精修素材'
          open.onclick = () => actions.edit(entry.assetId)
        } else if (entry.mapId && actions.doc.maps.some(m => m.id === entry.mapId)) {
          open.textContent = '定位地图'
          open.onclick = () => actions.locate(entry.mapId)
        }
        if (open.textContent) row.append(open)
      }
      group.append(row)
    }
    container.append(group)
  }
}

export function addReports(container, doc, actions) {
  const reports = doc.extensions?.xnbReports
  if (!Array.isArray(reports)) return
  for (const report of reports.slice().reverse()) {
    const details = document.createElement('details')
    const title = document.createElement('summary')
    title.textContent = '转换报告 · ' + new Date(report.createdAt).toLocaleString()
    details.append(title)
    details.ontoggle = () => {
      if (details.open && details.childElementCount === 1) showReport(details, report, { doc, ...actions })
    }
    container.append(details)
  }
}

export async function previewBatch({ doc, items, job, active, preview, summary, finish, uploading }) {
  preview.replaceChildren()
  const options = document.createElement('label')
  const replace = document.createElement('input')
  replace.type = 'checkbox'
  replace.id = 'replaceMaps'
  options.append(replace, ' 替换同源地图（覆盖当前地图编辑，可撤销）')
  const report = document.createElement('div')
  report.id = 'batchReport'
  const commit = document.createElement('button')
  commit.id = 'batchCommit'
  commit.type = 'button'
  commit.textContent = '确认整批导入'
  preview.append(options, report, commit)
  let plan
  async function prepare() {
    commit.disabled = replace.disabled = true
    report.replaceChildren()
    summary.textContent = '正在检查整批素材和地图…'
    try {
      plan = await prepareBatch(doc, items, job.token.projectId, { replaceMaps: replace.checked })
      if (!active() || !preview.contains(report)) return
      showReport(report, plan.report)
      summary.textContent = plan.ready ? '核对后确认导入，随后保存工程。' : '请先处理未解析项或检查是否有新增内容。'
      commit.disabled = !plan.ready
    } catch (error) {
      if (active() && preview.contains(report)) summary.textContent = '预检失败 · ' + error.message
    } finally {
      replace.disabled = false
    }
  }
  replace.onchange = prepare
  commit.onclick = async () => {
    if (!active() || !plan?.ready || commit.disabled) return
    replace.disabled = commit.disabled = true
    uploading(true)
    summary.textContent = '正在上传整批素材…'
    try {
      await uploadProjectObjects(job.token.projectId, plan.objects, { signal: job.signal })
      if (active() && preview.contains(report)) finish(plan)
    } catch (error) {
      if (active()) {
        uploading(false)
        summary.textContent = '整批导入失败 · ' + error.message
        replace.disabled = commit.disabled = false
      }
    }
  }
  await prepare()
}