import { appendTiledMap, indexTiledFiles, readTiledMap } from './tiled-read.js'
import { uploadProjectObjects } from '../assets/library.js'

export function createTiledPanel({ session, apply }) {
  const $ = id => document.getElementById(id)
  const dialog = $('tiledDialog')
  const select = $('tiledMapFile')
  const preview = $('tiledPreview')
  const confirm = $('tiledApply')
  const files = $('tiledFiles')
  const folder = $('tiledFolder')
  let job = null, source = null, plan = null

  function reset() {
    if (job) session.cancelJob(job.token)
    source = plan = job = null
    select.replaceChildren()
    select.disabled = confirm.disabled = true
    files.disabled = folder.disabled = false
    files.value = folder.value = ''
    preview.textContent = ''
    dialog.close()
  }

  function active(current) {
    return job === current && session.canApplyJob(current.token, { requireSameRev: true, requireSameEditSeq: true })
  }

  async function inspect() {
    if (job) session.cancelJob(job.token)
    plan = null
    confirm.disabled = true
    preview.textContent = '正在预检…'
    const current = session.beginJob('tiled-import')
    job = current
    try {
      const parsed = await readTiledMap(source, select.value)
      if (!active(current)) return
      const next = appendTiledMap(session.state.doc, parsed)
      const { map, assets, objects, warnings } = parsed
      const lines = [
        map.name + ' · ' + map.width + ' × ' + map.height + ' 格 · ' + map.tileWidth + ' × ' + map.tileHeight + ' 像素/格',
        map.layers.length + ' 个瓦片层 · ' + map.objects.length + ' 个对象 · ' + assets.length + ' 个图集',
        ...assets.map(a => a.name + ' · ' + a.frames.length + ' 帧 · ' + a.source),
        ...warnings.map(w => '提示 · ' + w)
      ]
      preview.textContent = lines.join('\n')
      plan = { next, objects, mapId: map.id }
      confirm.disabled = false
    } catch (error) {
      if (job === current) preview.textContent = '预检失败 · ' + error.message
    }
  }

  function choose(input) {
    if (job) session.cancelJob(job.token)
    job = plan = source = null
    select.replaceChildren()
    select.disabled = confirm.disabled = true
    try {
      source = indexTiledFiles(input.files)
      const paths = [...source.keys()].filter(path => /\.(tmj|json)$/i.test(path))
      if (!paths.length) throw new Error('所选文件中没有 TMJ 或 JSON 地图')
      select.replaceChildren(...paths.map(path => new Option(path, path)))
      select.disabled = paths.length === 1
      inspect()
    } catch (error) {
      preview.textContent = '预检失败 · ' + error.message
    } finally {
      input.value = ''
    }
  }

  $('tiledOpen').onclick = () => {
    reset()
    dialog.showModal()
  }
  select.onchange = inspect
  files.onchange = () => choose(files)
  folder.onchange = () => choose(folder)
  $('tiledCancel').onclick = reset
  dialog.oncancel = reset
  confirm.onclick = async () => {
    if (!plan || !job) return
    const current = job
    if (!active(current)) {
      preview.textContent = '工程已变化，请重新预检'
      confirm.disabled = true
      return
    }
    const pending = plan
    confirm.disabled = select.disabled = files.disabled = folder.disabled = true
    preview.textContent = '正在写入图集原件…'
    try {
      await uploadProjectObjects(current.token.projectId, pending.objects, { signal: current.signal })
      if (!active(current)) return
      reset()
      apply(pending.next, pending.mapId)
    } catch (error) {
      if (job === current) {
        preview.textContent = '导入失败 · ' + error.message
        confirm.disabled = !active(current)
      }
    } finally {
      if (job === current) {
        files.disabled = folder.disabled = false
        select.disabled = select.options.length < 2
      }
    }
  }
  return { reset }
}