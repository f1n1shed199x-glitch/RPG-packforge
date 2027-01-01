import test from 'node:test'
import assert from 'node:assert/strict'
import { withBrowserSession } from '../helpers/browser.js'
import { sample, openMap } from '../map-sample.js'
import { createEditorSession } from '../../src/ui/session.js'
import { createMapPatch, tile } from '../../src/map/commands.js'
import { fill, line } from '../../src/map/brush.js'
import { duplicateMapInDoc } from '../../src/map/document.js'

test('M03-1 差异合并、四连通、无效操作和重做分支', () => {
  const { doc } = sample()
  const map = doc.maps[0], layer = map.layers[0]
  const value = tile(doc.assets[0], doc.assets[0].frames[0])
  layer.cells[1] = layer.cells[9] = value
  const session = createEditorSession(doc)
  session.openProject({ id: 'p', data: doc })
  const patch = createMapPatch('p', map)
  fill(map, layer, { index: 0 }, value, patch)
  assert.equal(patch.command().layers[0].changes.length, 1)
  patch.write(layer, 0, 0, null)
  assert.equal(session.recordMapCommand(patch.command()), false)
  line({ x: 0, y: 0 }, { x: 8, y: 0 }, (x, y) => patch.write(layer, x, y, value))
  assert.equal(patch.command().layers[0].changes.length, 8)
  assert.equal(session.recordMapCommand(patch.command()), true)
  session.undo()
  assert.deepEqual(session.state.doc, doc)
  session.redo()
  session.undo()
  patch.write(layer, 1, 0, null)
  session.recordMapCommand(patch.command())
  assert.equal(session.redo(), false)
  assert.throws(() => session.recordMapCommand({ ...patch.command(), projectId: 'other' }))
})

test('M03-2 浏览器长拖、吸取零号、橡皮、矩形、切图与引用保护', async () => {
  await withBrowserSession(async ({ page, url }) => {
    const data = sample()
    data.doc = duplicateMapInDoc(data.doc, 'first').doc
    const ui = await openMap(page, url, data)
    await page.click('[data-frame="frame_0"]')
    await ui.move(0, 0)
    await page.mouse.down()
    await ui.move(8, 0)
    await ui.move(0, 0)
    await page.mouse.up()
    assert.equal(await ui.count(), 1)
    await page.click('#undo')
    assert.equal(await ui.count(), 0)
    await page.click('#redo')
    await page.click('[data-frame="frame_2"]')
    await ui.click(1, 0, 'right')
    assert.match(await page.textContent('#v2BrushInfo'), /frame_0/)
    await page.click('#v2ToolEraser')
    await ui.click(2, 0)
    await ui.click(2, 0)
    assert.equal(await ui.count(), 2)
    await page.click('#v2ToolRect')
    await ui.move(1, 1)
    await page.mouse.down()
    await ui.move(3, 2)
    await page.mouse.up()
    await ui.move(5, 3)
    await page.mouse.down()
    await page.selectOption('#v2MapSelect', data.doc.maps[1].id)
    await page.mouse.up()
    assert.equal(await ui.count(), 3)
    await page.selectOption('#v2MapSelect', 'first')
    await page.click('#assetList .asset-item')
    await page.click('#assetRemoveBtn')
    assert.match(await page.textContent('#libReport'), /maps\/first\/layers/)
    const saved = await ui.read()
    const cells = saved.layers[0].cells
    assert.equal(cells[2], null)
    assert.equal(cells[8].frameId, 'frame_0')
    assert.equal(cells[21].frameId, 'frame_0')
    assert.equal(cells[32], null)
  })
})

test('M03-3 锁定层拒绝填充和绘制', async () => {
  await withBrowserSession(async ({ page, url }) => {
    const data = sample()
    data.doc.maps[0].layers[0].locked = true
    const ui = await openMap(page, url, data)
    await page.click('[data-frame="frame_0"]')
    await ui.click(0, 0)
    await page.click('#v2ToolFill')
    await ui.click(0, 0)
    assert.equal(await ui.count(), 0)
    assert.match(await page.textContent('#hint'), /已锁定/)
  })
})