import { fetchProjectAssetBytes } from '../assets/library.js'
import { sourceRevisions } from '../core/schema.js'
import { decodeSource } from '../text/source.js'
import { evidenceRange, evidenceSource } from './card.js'

export function createEvidenceReader(session, active) {
  const dialog = document.getElementById('evidenceDialog')
  const select = document.getElementById('evidenceSource')
  const preview = document.getElementById('evidenceText')
  const status = document.getElementById('evidenceStatus')
  const attach = document.getElementById('evidenceAttach')
  let request, source, body, evidence, apply, versions

  function close() {
    if (request) session.cancelJob(request.token)
    request = source = body = evidence = apply = null
    preview.replaceChildren()
    dialog.close()
  }

  async function load() {
    if (request) session.cancelJob(request.token)
    const task = request = session.beginJob('card-evidence')
    source = versions[Number(select.value)]
    body = null
    preview.replaceChildren()
    attach.disabled = true
    status.textContent = '正在读取原文…'
    try {
      const bytes = await fetchProjectAssetBytes(task.token.projectId, source.hash, { signal: task.signal })
      if (!active() || task !== request) return
      body = decodeSource(bytes, source.encoding)
      status.textContent = '选择原文片段后添加证据'
      if (evidence) {
        const { start, end } = evidenceRange(body, evidence.start, evidence.end)
        const mark = document.createElement('mark')
        mark.textContent = body.slice(start, end)
        preview.append(body.slice(0, start), mark, body.slice(end))
        mark.scrollIntoView({ block: 'center' })
        status.textContent = '[' + start + ', ' + end + ')'
      } else {
        preview.textContent = body
        attach.disabled = false
      }
    } catch (error) {
      if (task === request) status.textContent = error.message
    }
  }

  function bindHandlers() {
    select.onchange = load
    attach.onmousedown = event => event.preventDefault()
    attach.onclick = () => {
      if (!active() || !body || !apply) return
      try {
        const selection = document.getSelection()
        if (!selection.rangeCount) throw new Error('请选择原文片段')
        const range = selection.getRangeAt(0)
        if (!preview.contains(range.commonAncestorContainer)) throw new Error('请选择原文片段')
        const prefix = document.createRange()
        prefix.selectNodeContents(preview)
        prefix.setEnd(range.startContainer, range.startOffset)
        const start = prefix.toString().length
        const end = start + range.toString().length
        apply({ sourceId: source.id, revision: source.revision, ...evidenceRange(body, start, end) })
        close()
      } catch (error) {
        status.textContent = error.message
      }
    }
    dialog.oncancel = document.getElementById('evidenceClose').onclick = close
  }

  function open(ref, onAttach) {
    close()
    if (!active()) return
    bindHandlers()
    evidence = ref
    apply = onAttach
    versions = sourceRevisions(session.state.doc.sources).filter(s => s.segments?.length)
    select.replaceChildren()
    versions.forEach((item, index) => select.add(new Option(item.title + ' · 修订 ' + item.revision, index)))
    select.disabled = Boolean(ref)
    attach.hidden = Boolean(ref)
    dialog.showModal()
    try {
      if (ref) select.value = String(versions.indexOf(evidenceSource(session.state.doc, ref)))
      if (!versions.length) throw new Error('没有可用的原文')
      load()
    } catch (error) {
      status.textContent = error.message
    }
  }

  return { open, close }
}