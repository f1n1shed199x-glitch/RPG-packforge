import { resolveSheets, saveBindings, savedDrafts } from './resolve.js'
import { MAX_PROJECT_JSON_BYTES } from '../../core/schema.js'

export function showBindings(container, doc, projectId, draft, apply) {
  const previous = savedDrafts(doc).find(d => d.map.id === draft.map.id)
  const rows = resolveSheets(draft.map, doc.assets, previous?.bindings)
  const section = document.createElement('section')
  section.className = 'sheet-bindings'
  const notice = document.createElement('p')
  notice.setAttribute('role', 'status')
  function update() {
    const missing = rows.filter(row => !row.asset).length
    notice.textContent = missing ? '待绑定 ' + missing + ' 项，保存草稿后仍可补图。未绑定时阻止地图导出。' :
      '图集已选齐。保存绑定后请保存工程。'
  }
  for (const [index, row] of rows.entries()) {
    const group = document.createElement('fieldset')
    const legend = document.createElement('legend')
    const ref = row.sheet.imageSource || row.sheet.id
    const first = row.locations[0]
    const location = first ? first.layer + ' (' + first.x + ',' + first.y + ') · ' : ''
    legend.textContent = draft.map.name + ' · ' + location + ref
    group.append(legend)
    const status = document.createElement('div')
    status.textContent = row.asset ? '已绑定 · ' + (row.asset.source || row.asset.name) :
      row.status === 'choose' ? '同名或季节冲突，请手选' : '缺少图集'
    group.append(status)
    if (row.locations.length > 1) {
      const details = document.createElement('details')
      const summary = document.createElement('summary')
      summary.textContent = '引用位置 ' + row.locations.length + ' 处'
      details.append(summary)
      details.append(row.locations.map(p => p.layer + ' (' + p.x + ',' + p.y + ') #' + p.tileIndex).join(' · '))
      group.append(details)
    }
    const choices = document.createElement('div')
    choices.className = 'sheet-choices'
    const shown = new Set()
    function add(asset) {
      if (shown.has(asset.id)) return
      shown.add(asset.id)
      const label = document.createElement('label')
      label.className = 'sheet-choice'
      const input = document.createElement('input')
      input.type = 'radio'
      input.name = 'sheet-' + index
      input.value = asset.id
      input.checked = asset.id === row.asset?.id
      const image = document.createElement('img')
      image.alt = ''
      image.loading = 'lazy'
      image.src = '/projects/' + encodeURIComponent(projectId) + '/objects/' + asset.currentHash
      const caption = (asset.source || asset.name) + ' · ' + asset.width + '×' + asset.height
      label.append(input, image, caption)
      input.onchange = () => {
        row.asset = asset
        row.mode = 'manual'
        status.textContent = '手选 · ' + caption
        update()
      }
      choices.append(label)
    }
    if (row.asset) add(row.asset)
    row.candidates.forEach(add)
    group.append(choices)
    if (shown.size < doc.assets.length) {
      const more = document.createElement('button')
      more.type = 'button'
      more.textContent = '从其他素材选择'
      more.onclick = () => {
        doc.assets.forEach(add)
        more.remove()
      }
      group.append(more)
    }
    section.append(group)
  }
  const save = document.createElement('button')
  save.id = 'saveBindings'
  save.type = 'button'
  save.textContent = '保存草稿与图集绑定'
  save.onclick = () => {
    const next = saveBindings(doc, draft, rows)
    const payload = { id: projectId, rev: Number.MAX_SAFE_INTEGER, data: next }
    if (new TextEncoder().encode(JSON.stringify(payload)).length > MAX_PROJECT_JSON_BYTES) {
      notice.textContent = '工程加上草稿后超过保存容量，请先下载地图草稿 JSON'
      return
    }
    apply(next)
  }
  update()
  section.append(notice, save)
  if (previous) {
    const remove = document.createElement('button')
    remove.type = 'button'
    remove.textContent = '移除草稿（可撤销）'
    remove.onclick = () => {
      const xnbDrafts = savedDrafts(doc).filter(d => d.map.id !== previous.map.id)
      apply({ ...doc, extensions: { ...doc.extensions, xnbDrafts } })
    }
    section.append(remove)
  }
  container.append(section)
}