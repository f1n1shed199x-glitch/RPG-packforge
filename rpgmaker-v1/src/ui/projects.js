// Browser-side project backup export & verified copy restore controller (B07)

export function formatByteSize(bytes) {
  const n = Number(bytes) || 0
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB (${n} B)`
  return `${(n / (1024 * 1024)).toFixed(2)} MB (${n} B)`
}

async function parseErrorResponse(res, fallback) {
  try {
    const data = await res.json()
    if (typeof data === 'string') return data
    return data?.message || fallback
  } catch {
    return fallback
  }
}

export async function exportProjectBackupZip(projectId, { includeHistory = true, signal } = {}) {
  if (!projectId) throw Error('当前没有可备份的工程')
  const query = includeHistory ? '?history=1' : '?history=0'
  const res = await fetch(`/projects/${encodeURIComponent(projectId)}/backup${query}`, { signal })
  if (!res.ok) {
    throw Error(await parseErrorResponse(res, '导出工程备份失败'))
  }
  const blob = await res.blob()
  const revHeader = res.headers.get('x-backup-source-rev') || '1'
  return {
    blob,
    filename: `packforge-backup-v${revHeader}.zip`
  }
}

export async function inspectProjectBackupZip(file, signal) {
  const res = await fetch('/projects/backup/inspect', {
    method: 'POST',
    headers: { 'Content-Type': 'application/zip' },
    body: file,
    signal
  })
  if (!res.ok) {
    throw Error(await parseErrorResponse(res, '校验备份包失败'))
  }
  return res.json()
}

export async function restoreProjectBackupZip(file, signal) {
  const res = await fetch('/projects/backup/restore', {
    method: 'POST',
    headers: { 'Content-Type': 'application/zip' },
    body: file,
    signal
  })
  if (!res.ok) {
    throw Error(await parseErrorResponse(res, '恢复备份失败'))
  }
  return res.json()
}

export function renderBackupSummary(container, report) {
  container.replaceChildren()
  const s = report.summary
  const rows = [
    ['工程名称', s.name],
    ['来源版本', `v${s.sourceRev}（格式 v${s.sourceFormat}）`],
    [
      '缺件检查',
      s.missingCount === 0
        ? '完整（缺件 0 份）'
        : `缺少 ${s.missingCount} 份素材：${(report.missingObjects || []).map(m => m.assetName).join('、')}`
    ],
    [
      '文件数量',
      `对象 ${s.objectCount} 份 · 历史 ${s.historyCount} 个版本 · 源文件 ${s.sourceCount} 份 · 共 ${s.fileCount} 个文件`
    ],
    ['压缩 / 解压大小', `${formatByteSize(s.zipBytes)} / ${formatByteSize(s.totalBytes)}`]
  ]

  const dl = document.createElement('dl')
  dl.className = 'backup-meta'
  for (const [label, value] of rows) {
    const dt = document.createElement('dt')
    dt.textContent = label
    const dd = document.createElement('dd')
    dd.textContent = value
    dl.append(dt, dd)
  }

  const note = document.createElement('p')
  note.textContent = report.canRestore
    ? '恢复将分配全新的工程 ID，生成独立副本，不会覆盖现有工程。'
    : '备份包存在缺件，已禁止恢复为不完整工程。'

  container.append(dl, note)
}
