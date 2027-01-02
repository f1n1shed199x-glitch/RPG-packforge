import { fetchProjectAssetBytes, uploadProjectObjects } from '../assets/library.js'
import { decodeSource, prepareSource, saveSource, MAX_SOURCE_BYTES } from './source.js'
import { previewCandidates } from './candidates.js'
import { showRegistry } from './registry-panel.js'
import { openExtractionJobPanel } from './jobs-panel.js'

export function createSourcePanel({ session, apply }) {
  const $ = id => document.getElementById(id)
  const dialog = $('sourceDialog')
  const select = $('sourceSelect')
  const revision = $('sourceRevision')
  const input = $('sourceInput')
  const encoding = $('sourceEncoding')
  const confirm = $('sourceConfirm')
  const status = $('sourceStatus')
  const segment = $('sourceSegment')
  const done = $('sourceDone')
  let job, pending, current, text, jobPanel

  function clearJobPanel() {
    if (jobPanel) {
      jobPanel.dispose()
      jobPanel = null
    }
  }

  function reset() {
    clearJobPanel()
    if (job) session.cancelJob(job.token)
    job = pending = current = text = null
    input.value = ''
    input.disabled = select.disabled = revision.disabled = encoding.disabled = false
    confirm.disabled = true
    encoding.value = 'utf-8'
    $('sourcePreview').textContent = status.textContent = ''
    $('sourceReader').hidden = true
    $('candidatePreview').replaceChildren()
    $('registryOpen').hidden = !session.state.doc.characters?.length
    $('sourceEncodingRow').hidden = true
  }

  function begin() {
    reset()
    job = session.beginJob('source')
    return job
  }

  function active(task) {
    return task === job && session.canApplyJob(task.token, { requireSameRev: true, requireSameEditSeq: true })
  }

  function display() {
    const part = current.segments[Number(segment.value)]
    const preview = $('sourcePreview')
    const context = document.createElement('span')
    context.className = 'source-context'
    context.textContent = text.slice(part.contextStart, part.start)
    preview.replaceChildren(context, text.slice(part.start, part.end))
    preview.scrollTop = 0
    $('sourceRange').textContent = '上下文 ' + part.contextStart + ' · 正文 [' + part.start + ', ' + part.end + ')'
    done.checked = part.done
    done.disabled = current.revision !== selected()?.revision || Boolean(pending)
    $('candidateOpen').hidden = Boolean(pending)
    if ($('aiExtractOpen')) $('aiExtractOpen').hidden = Boolean(pending)
    $('registryOpen').hidden = Boolean(pending) || (!session.state.doc.characters.length &&
      !current.candidates?.some(c => c.kind === 'character'))
    $('sourceProgress').textContent = current.segments.filter(p => p.done).length + ' / ' + current.segments.length
  }

  function show(source, body) {
    current = source
    text = body
    $('sourceReader').hidden = false
    segment.replaceChildren()
    for (const [i, part] of source.segments.entries()) {
      const title = source.chapters[part.chapter].title
      segment.add(new Option((i + 1) + ' · ' + title + ' · ' + part.start, i))
    }
    display()
  }

  function selected() {
    return session.state.doc.sources.find(s => s.id === select.value)
  }

  async function read() {
    const task = begin()
    const source = selected()
    if (!source) return
    const item = [source, ...(source.history ?? [])].find(s => s.revision === Number(revision.value))
    if (!item) return
    try {
      const bytes = await fetchProjectAssetBytes(task.token.projectId, item.hash, { signal: task.signal })
      if (!active(task)) return
      const body = decodeSource(bytes, item.encoding)
      status.textContent = item.title + ' · 修订 ' + item.revision + ' · ' + item.encoding
      if (item.segments?.length && item.segments.at(-1).end !== body.length) {
        throw new Error('分段范围与原文长度不一致')
      }
      if (item.segments?.length) show(item, body)
      else $('sourcePreview').textContent = body
    } catch (error) {
      if (active(task)) status.textContent = error.message
    }
  }

  function choose() {
    const source = selected()
    revision.replaceChildren()
    for (const item of source ? [source, ...(source.history ?? []).slice().reverse()] : []) {
      revision.add(new Option('修订 ' + item.revision, item.revision))
    }
    read()
  }

  function preview() {
    const { bytes, path } = pending
    pending.source = null
    confirm.disabled = true
    $('sourceReader').hidden = true
    $('candidatePreview').replaceChildren()
    try {
      const prepared = prepareSource(bytes, path, encoding.value, selected())
      pending.source = prepared.source
      show(prepared.source, prepared.text)
      status.textContent = path + ' · ' + prepared.source.chapters.length + ' 章 · ' +
        prepared.source.segments.length + ' 段 · ' + (selected() ? '新增修订，保留旧版' : '新建原文')
      confirm.disabled = false
    } catch (error) {
      $('sourcePreview').textContent = new TextDecoder(encoding.value).decode(bytes.subarray(0, 512))
      status.textContent = '预览失败 · ' + error.message + ' · 请检查编码后重新选择'
    }
  }

  input.onchange = async () => {
    const file = input.files[0]
    if (!file) return
    const task = begin()
    if (!file.size || file.size > MAX_SOURCE_BYTES) {
      status.textContent = '原文大小须在 1 字节至 16 MiB 之间'
      return
    }
    try {
      const bytes = new Uint8Array(await file.arrayBuffer())
      if (!active(task)) return
      pending = { bytes, path: file.webkitRelativePath || file.name }
      $('sourceEncodingRow').hidden = false
      preview()
    } catch (error) {
      if (active(task)) status.textContent = error.message
    }
  }
  encoding.onchange = preview
  select.onchange = choose
  revision.onchange = read
  segment.onchange = display
  $('registryOpen').onclick = () => {
    clearJobPanel()
    const task = job
    if (!task || !active(task) || pending) return
    const source = current?.revision === selected()?.revision ? current : null
    const panel = $('candidatePreview')
    showRegistry(panel, session.state.doc, source, text, next => {
      if (!active(task) || (source && source.revision !== selected()?.revision)) {
        throw new Error('工程或来源已变化，请重新比对')
      }
      apply(next)
      if (current) {
        const activeSource = selected()
        current = [activeSource, ...(activeSource.history ?? [])].find(s => s.revision === current.revision)
      }
      session.endJob(task.token)
      job = session.beginJob('source')
      panel.replaceChildren()
      status.textContent = '人物登记已更新，请保存工程'
    })
  }
  $('candidateOpen').onclick = () => {
    clearJobPanel()
    const task = job
    if (!task || !active(task) || pending) return
    const panel = $('candidatePreview')
    previewCandidates(panel, current, text, next => {
      if (!active(task) || next.revision !== selected()?.revision) return
      try {
        apply(saveSource(session.state.doc, next, task.token.projectId))
        current = next
        session.endJob(task.token)
        job = session.beginJob('source')
        panel.replaceChildren()
        $('registryOpen').hidden = !next.candidates.some(c => c.kind === 'character') && !session.state.doc.characters.length
        status.textContent = '已登记 ' + next.candidates.length + ' 项候选，请保存工程'
      } catch (error) {
        status.textContent = error.message
      }
    })
    $('candidateSave').disabled ||= current.revision !== selected()?.revision
  }
  if ($('aiExtractOpen')) {
    $('aiExtractOpen').onclick = () => {
      clearJobPanel()
      const task = job
      if (!task || !active(task) || pending || !current) return
      if (current.revision !== selected()?.revision) {
        status.textContent = '仅支持对最新修订执行两阶段提取'
        return
      }
      const panel = $('candidatePreview')
      jobPanel = openExtractionJobPanel({
        container: panel,
        session,
        source: current,
        text,
        activeSegmentIndex: Number(segment.value) || 0,
        task,
        isTaskActive: t => active(t) && current?.revision === selected()?.revision,
        onApplied: applied => {
          apply(applied.doc)
          const activeSource = selected()
          if (activeSource) current = activeSource
          session.endJob(task.token)
          job = session.beginJob('source')
          clearJobPanel()
          $('registryOpen').hidden = !current.candidates?.some(c => c.kind === 'character') && !session.state.doc.characters.length
        },
        onStatus: msg => {
          status.textContent = msg
        }
      })
    }
  }
  done.onchange = () => {
    if (!job || !active(job) || done.disabled) return
    clearJobPanel()
    $('candidatePreview').replaceChildren()
    const index = Number(segment.value)
    const segments = current.segments.map((part, i) => i === index ? { ...part, done: done.checked } : part)
    current = { ...current, segments }
    apply(saveSource(session.state.doc, current, job.token.projectId))
    session.endJob(job.token)
    job = session.beginJob('source')
    display()
  }
  confirm.onclick = async () => {
    const task = job
    if (!active(task) || !pending?.source || confirm.disabled) return
    const { source, bytes } = pending
    confirm.disabled = input.disabled = select.disabled = revision.disabled = encoding.disabled = true
    try {
      const next = saveSource(session.state.doc, source, task.token.projectId)
      await uploadProjectObjects(task.token.projectId, new Map([[source.hash, bytes]]), { signal: task.signal })
      if (!active(task)) return
      apply(next)
      close()
    } catch (error) {
      if (active(task)) {
        status.textContent = error.message
        confirm.disabled = input.disabled = select.disabled = revision.disabled = encoding.disabled = false
      }
    }
  }
  function close() {
    reset()
    dialog.close()
  }
  $('sourceOpen').onclick = () => {
    select.replaceChildren(new Option('新建原文', ''))
    for (const source of session.state.doc.sources) {
      select.add(new Option(source.path || source.title, source.id))
    }
    choose()
    dialog.showModal()
  }
  $('sourceClose').onclick = dialog.oncancel = close
  return { close }
}