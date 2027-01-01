import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { createEmptyDocumentV2 } from '../src/core/schema.js'
import { createMapInDoc } from '../src/map/document.js'

export function sample() {
  const folder = new URL('./fixtures/F2_atlas/', import.meta.url)
  const bytes = fs.readFileSync(new URL('atlas_37x23.png', folder))
  const hash = createHash('sha256').update(bytes).digest('hex')
  const { width, height, frames } = JSON.parse(fs.readFileSync(new URL('expected.json', folder))).atlas37x23
  const doc = createMapInDoc(createEmptyDocumentV2('地图测试'), { name: '渡口', width: 9, height: 6, id: 'first' }).doc
  doc.assets.push({
    id: 'atlas', name: '图集', kind: 'tileset', width, height, tags: [],
    sourceHash: hash, currentHash: hash,
    frames: frames.map(f => ({ ...f, id: 'frame_' + f.index, anchorX: 0, anchorY: 0, durationMs: 0 }))
  })
  return { doc, hash, bytes }
}

export async function openMap(page, url, { doc, hash, bytes, objects = new Map([[hash, bytes]]) }) {
  async function save(data) {
    const res = await fetch(url + '/projects', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data)
    })
    assert.equal(res.status, 200)
    return res.json()
  }
  const { id } = await save({ rev: 0, data: createEmptyDocumentV2(doc.name) })
  for (const [digest, content] of objects) {
    const put = await fetch(url + '/projects/' + id + '/objects/' + digest, {
      method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: content
    })
    assert.equal(put.status, 200)
  }
  await save({ id, rev: 1, data: doc })
  await page.goto(url)
  await page.waitForSelector('#v2ViewportBar:not([hidden])')
  if (doc.assets.some(asset => asset.frames?.length)) await page.waitForSelector('#v2BrushFrameList button')
  const canvas = page.locator('#map')
  async function point(x, y) {
    return canvas.evaluate((c, [x, y]) => {
      const r = c.getBoundingClientRect()
      const size = 16 * Number(c.dataset.vpZoom)
      return [r.left + Number(c.dataset.vpPanX) + (x + 0.5) * size,
        r.top + Number(c.dataset.vpPanY) + (y + 0.5) * size]
    }, [x, y])
  }
  return {
    click: async (x, y, button = 'left') => page.mouse.click(...await point(x, y), { button }),
    move: async (x, y) => page.mouse.move(...await point(x, y)),
    count: async () => Number(await canvas.getAttribute('data-undo-count')),
    read: async () => {
      await page.click('#save')
      await page.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v3'))
      return (await save({ id, read: true })).data.maps[0]
    }
  }
}