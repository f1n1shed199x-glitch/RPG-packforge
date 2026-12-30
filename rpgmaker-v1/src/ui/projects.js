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

function hasZipLocalHeaderMagic(bytes) {
  return (
    bytes.byteLength >= 22 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    bytes[2] === 0x03 &&
    bytes[3] === 0x04
  )
}

export async function exportProjectBackupZip(projectId, { includeHistory = true, rev = null, signal } = {}) {
  if (!projectId) throw Error('当前没有可备份的工程')
  const params = new URLSearchParams()
  params.set('history', includeHistory ? '1' : '0')
  if (Number.isInteger(rev) && rev >= 1) {
    params.set('rev', String(rev))
  }
  const res = await fetch(`/projects/${encodeURIComponent(projectId)}/backup?${params.toString()}`, { signal })
  if (res.status === 204) {
    throw Error('备份下载返回 HTTP 204（疑似被外部下载工具或扩展拦截），已阻止导出空文件')
  }
  if (res.status !== 200) {
    throw Error(await parseErrorResponse(res, `导出工程备份失败（HTTP ${res.status}）`))
  }

  const arrayBuf = await res.arrayBuffer()
  const bytes = new Uint8Array(arrayBuf)
  if (bytes.byteLength === 0) {
    throw Error('导出的备份文件为空（0 字节），已阻止生成空文件')
  }

  const expectedHeader = res.headers.get('x-backup-bytes') ?? res.headers.get('content-length')
  if (expectedHeader !== null && expectedHeader.trim() !== '') {
    const expectedLen = Number(expectedHeader)
    if (!Number.isInteger(expectedLen) || expectedLen <= 0 || bytes.byteLength !== expectedLen) {
      throw Error(`备份文件长度不符（声明 ${expectedHeader} 字节，实际 ${bytes.byteLength} 字节），已中止导出`)
    }
  }

  if (!hasZipLocalHeaderMagic(bytes)) {
    throw Error('导出的备份内容不是有效的 ZIP 文件头，已中止下载')
  }

  let parsedRev = Number(res.headers.get('x-backup-source-rev') || rev || 1)
  if (typeof globalThis.JSZip?.loadAsync === 'function') {
    let zip
    try {
      zip = await globalThis.JSZip.loadAsync(bytes)
    } catch {
      throw Error('导出的备份内容无法作为 ZIP 解析，已中止下载')
    }
    const backupEntry = zip.file('backup.json')
    const projectEntry = zip.file('project.json')
    if (!backupEntry || !projectEntry) {
      throw Error('导出的备份 ZIP 缺少 backup.json 或 project.json，已中止下载')
    }
    let meta
    try {
      meta = JSON.parse(await backupEntry.async('string'))
    } catch {
      throw Error('导出的备份 ZIP 中 backup.json 无法解析，已中止下载')
    }
    if (!meta || meta.format !== 'packforge-backup/1') {
      throw Error('导出的备份 ZIP 格式标识无效，已中止下载')
    }
    if (Number.isInteger(meta.sourceRev) && meta.sourceRev >= 1) {
      parsedRev = meta.sourceRev
    }
  }

  const blob = new Blob([bytes], { type: 'application/zip' })
  if (blob.size !== bytes.byteLength || blob.size === 0) {
    throw Error('浏览器生成的备份 Blob 异常，已中止下载')
  }
  const safeRev = Number.isInteger(parsedRev) && parsedRev >= 1 ? parsedRev : 1
  const headerName = res.headers.get('x-backup-filename')
  const filename =
    headerName && /^[A-Za-z0-9._-]+$/.test(headerName)
      ? headerName
      : `packforge-backup-v${safeRev}.zip`

  return {
    blob,
    filename,
    sourceRev: safeRev,
    size: blob.size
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

function formatMissingItem(item) {
  const revPrefix = Number.isInteger(item.rev) ? `v${item.rev} ` : ''
  const kindLabel = item.kind === 'source' ? '源文件' : '素材'
  const label = item.entityName || item.sourceTitle || item.assetName || item.entityId || item.sha256
  return `${revPrefix}${kindLabel}「${label}」`
}

export function renderBackupSummary(container, report) {
  container.replaceChildren()
  const s = report.summary
  const externalPart = s.externalSourceCount ? `（含外链引用 ${s.externalSourceCount} 份）` : ''
  const rows = [
    ['工程名称', s.name],
    ['来源版本', `v${s.sourceRev}（格式 v${s.sourceFormat}）`],
    [
      '缺件检查',
      s.missingCount === 0
        ? '完整（缺件 0 份）'
        : `缺少 ${s.missingCount} 处引用对象：${(report.missingObjects || []).map(formatMissingItem).join('、')}`
    ],
    [
      '文件数量',
      `对象 ${s.objectCount} 份 · 历史 ${s.historyCount} 个版本 · 源文件 ${s.sourceCount} 份${externalPart} · 共 ${s.fileCount} 个文件`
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
