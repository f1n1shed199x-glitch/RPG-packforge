import { createScanQueue } from './scan.js'
import { addReports, previewBatch } from './batch-panel.js'
import { showBindings } from './bindings.js'
import { savedDrafts } from './resolve.js'
import { preparePngAssetImport, uploadProjectObjects, appendAssetsToDoc } from '../../assets/library.js'

function decodeInWorker(bytes, header, path, signal) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' })
    function finish(error, result) {
      worker.terminate()
      signal.removeEventListener('abort', cancel)
      if (error) reject(error)
      else resolve(result)
    }
    function cancel() { finish(new Error('已取消')) }
    signal.addEventListener('abort', cancel, { once: true })
    worker.onerror = e => finish(new Error(e.message || '解码线程启动失败'))
    worker.onmessage = ({ data }) => finish(data.error ? new Error(data.error) : null, data.result)
    worker.postMessage({ bytes, header, path }, [bytes.buffer])
  })
}

const labels = { waiting: '等待', running: '处理中', failed: '失败', ready: '可预览', cancelled: '已取消' }

export function createScanPanel({ session, apply, download, applyBindings, applyBatch, edit, locate }) {
  const $ = id => document.getElementById(id)
  const dialog = $('scanDialog')
  const list = $('scanList')
  const summary = $('scanSummary')
  const preview = $('scanPreview')
  const confirm = $('scanApply')
  const batch = $('scanBatch')
  const inputs = [$('scanFiles'), $('scanFolder')]
  const rows = new Map()
  let queue = null, job = null, url = null, busy = false

  function clearPreview() {
    if (url) URL.revokeObjectURL(url)
    url = null
    preview.replaceChildren()
    $('savedDrafts').inert = list.inert = false
  }

  function reset() {
    queue?.close()
    if (job) session.cancelJob(job.token)
    queue = job = null
    busy = false
    rows.clear()
    list.replaceChildren()
    clearPreview()
    summary.textContent = ''
    confirm.disabled = batch.disabled = true
    for (const input of inputs) {
      input.value = ''
      input.disabled = false
    }
    dialog.close()
  }

  function active(current) {
    return current === job && session.canApplyJob(current.token, { requireSameRev: true, requireSameEditSeq: true })
  }

  function selected() {
    return queue?.items.filter(item => rows.get(item).checked.checked && item.result?.png) ?? []
  }

  function updateSummary() {
    const items = queue?.items ?? []
    const count = status => items.filter(i => i.status === status).length
    const chosen = selected().length
    summary.textContent = '共 ' + items.length + ' 件 · 可预览 ' + count('ready') + ' · 失败 ' +
      count('failed') + ' · 已取消 ' + count('cancelled') + ' · 已选 ' + chosen
    const pending = items.some(i => ['waiting', 'running'].includes(i.status))
    confirm.disabled = busy || chosen === 0 || pending
    batch.disabled = busy || pending || !items.some(i => i.result)
  }

  function openBindings(draft) {
    const current = job
    if (!active(current)) return
    showBindings(preview, session.state.doc, current.token.projectId, draft, next => {
      if (!active(current)) {
        summary.textContent = '工程已变化，请重新打开草稿'
        return
      }
      reset()
      applyBindings(next)
    })
  }

  function showPreview(item) {
    clearPreview()
    const result = item.result
    const title = document.createElement('strong')
    title.textContent = item.path + ' · ' + result.width + ' × ' + result.height
    preview.append(title)
    if (result.png) {
      url = URL.createObjectURL(new Blob([result.png], { type: 'image/png' }))
      const image = document.createElement('img')
      image.alt = item.path
      image.src = url
      preview.append(image)
      if (result.type === 'XNB 纹理') {
        const button = document.createElement('button')
        button.id = 'scanDownload'
        button.type = 'button'
        button.textContent = '下载原尺寸 PNG'
        const current = job
        button.onclick = () => {
          if (!active(current)) {
            summary.textContent = '工程已变化，请重新扫描'
            return
          }
          const name = item.file.name.replace(/\.xnb$/i, '') || 'texture'
          download(new Blob([result.png], { type: 'image/png' }), name + '.png')
        }
        preview.append(button)
      }
      rows.get(item).checked.disabled = false
      rows.get(item).checked.checked = true
      updateSummary()
    } else {
      const description = document.createElement('p')
      description.textContent = result.id + ' · ' + result.layerCount + ' 层 · 图集 ' + result.sheets.join('、') +
        ' · 静态格 ' + result.staticCount + ' · 动画格 ' + result.animatedCount +
        ' · 传送 ' + result.warpCount + ' · 图集与目标待绑定'
      const button = document.createElement('button')
      if (result.trailingBytes) description.textContent += ' · 原件保留未知尾部 ' + result.trailingBytes + ' B'
      button.id = 'scanMapDownload'
      button.type = 'button'
      button.textContent = '下载地图草稿 JSON（含原件）'
      const current = job
      button.onclick = () => {
        if (!active(current)) {
          summary.textContent = '工程已变化，请重新扫描'
          return
        }
        download(new Blob([result.draft], { type: 'application/json' }), item.file.name + '.draft.json')
      }
      preview.append(description, button)
      openBindings(JSON.parse(new TextDecoder().decode(result.draft)))
    }
  }

  function addRow(item) {
    const row = document.createElement('div')
    row.className = 'scan-row'
    row.dataset.index = String(item.index)
    const path = document.createElement('span')
    path.textContent = item.path
    const details = document.createElement('span')
    const status = document.createElement('span')
    const action = document.createElement('button')
    action.type = 'button'
    const checked = document.createElement('input')
    checked.type = 'checkbox'
    checked.disabled = true
    checked.setAttribute('aria-label', '导入 ' + item.path)
    checked.onchange = updateSummary
    action.onclick = () => {
      if (item.status === 'ready') showPreview(item)
      else if (item.status === 'failed' || item.status === 'cancelled') queue.retry(item)
      else queue.cancel(item)
    }
    row.append(checked, path, details, status, action)
    rows.set(item, { row, status, action, details, checked })
    list.append(row)
  }

  function syncRow(item) {
    const { row, status, action, details } = rows.get(item)
    row.dataset.status = item.status
    details.textContent = item.type + ' · ' + item.size + ' B'
    status.textContent = [labels[item.status], item.warning, item.error].filter(Boolean).join(' · ')
    action.textContent = item.status === 'ready' ? '预览' : ['failed', 'cancelled'].includes(item.status) ? '重试' : '取消'
    updateSummary()
  }

  function scan(files) {
    queue?.close()
    if (job) session.cancelJob(job.token)
    queue = null
    rows.clear()
    list.replaceChildren()
    clearPreview()
    confirm.disabled = batch.disabled = true
    job = session.beginJob('scan-folder')
    try {
      const current = job
      queue = createScanQueue(files, {
        decode: decodeInWorker,
        onChange: item => { if (active(current)) syncRow(item) }
      })
      queue.items.forEach(addRow)
      queue.start()
      updateSummary()
    } catch (error) {
      summary.textContent = error.message
    }
  }

  for (const input of inputs) {
    input.onchange = () => {
      scan(input.files)
      input.value = ''
    }
  }
  $('scanOpen').onclick = () => {
    reset()
    const saved = $('savedDrafts')
    saved.replaceChildren()
    for (const draft of savedDrafts(session.state.doc)) {
      const button = document.createElement('button')
      button.type = 'button'
      button.textContent = '已存草稿 · ' + draft.map.name + ' · ' + draft.source.path
      button.onclick = () => {
        if (job) session.cancelJob(job.token)
        queue?.close()
        queue = null
        rows.clear()
        list.replaceChildren()
        clearPreview()
        confirm.disabled = batch.disabled = true
        summary.textContent = button.textContent
        job = session.beginJob('scan-folder')
        openBindings(draft)
        const convert = document.createElement('button')
        convert.type = 'button'
        convert.textContent = '预检已存地图'
        convert.onclick = () => startBatch([{ path: draft.source.path, saved: draft,
          result: { originalHash: draft.source.sha256 } }])
        preview.append(convert)
      }
      saved.append(button)
    }
    addReports(saved, session.state.doc, {
      edit(id) { reset(); edit(id) },
      locate(id) { reset(); locate(id) }
    })
    dialog.showModal()
  }
  $('scanCancel').onclick = reset
  dialog.oncancel = reset
  batch.onclick = () => startBatch(queue.items)

  function startBatch(items) {
    const current = job
    if (!current || !active(current) || busy) return
    clearPreview()
    previewBatch({
      doc: session.state.doc, items, job: current, preview, summary,
      active: () => active(current),
      uploading(value) {
        busy = value
        $('savedDrafts').inert = list.inert = value
        for (const input of inputs) input.disabled = value
        updateSummary()
      },
      finish(plan) {
        reset()
        applyBatch(plan)
      }
    })
  }
  confirm.onclick = async () => {
    if (!job || busy || !selected().length) return
    const current = job
    const chosen = selected()
    if (!active(current)) {
      summary.textContent = '工程已变化，请重新扫描'
      return
    }
    busy = true
    for (const input of inputs) input.disabled = true
    confirm.disabled = batch.disabled = true
    summary.textContent = '正在导入已选素材…'
    try {
      const prepared = await preparePngAssetImport(chosen.map(item => ({
        name: item.file.name, relativePath: item.path, bytes: item.result.png
      })), { kind: 'tile' })
      if (!active(current)) return
      if (prepared.failed.length) throw new Error(prepared.failed[0].reason)
      prepared.assets.forEach((asset, i) => {
        const item = chosen[i]
        asset.source = item.path
        asset.extensions = { conversion: {
          type: item.type, inputHash: item.result.originalHash, inputSize: item.size,
          compression: item.result.compression ?? null, warning: item.warning
        } }
      })
      const next = appendAssetsToDoc(session.state.doc, prepared.assets)
      await uploadProjectObjects(current.token.projectId, prepared.objects, { signal: current.signal })
      if (!active(current)) return
      reset()
      apply(next, prepared.assets)
    } catch (error) {
      if (job === current) summary.textContent = '导入失败 · ' + error.message
    } finally {
      if (job === current) {
        busy = false
        for (const input of inputs) input.disabled = false
        updateSummary()
      }
    }
  }
  return { reset }
}