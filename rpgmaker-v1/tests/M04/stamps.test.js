import test from 'node:test'
import assert from 'node:assert/strict'
import { withBrowserSession } from '../helpers/browser.js'
import { sample, openMap } from '../map-sample.js'
import { createMapPatch, tile } from '../../src/map/commands.js'
import { addLayerToMap } from '../../src/map/document.js'
import { createEditorSession } from '../../src/ui/session.js'
import { atlasStamp, mapStamp, flipStamp, pasteStamp, connect } from '../../src/map/stamps.js'

test('M04-1 透明格、翻转、跨层粘贴与锁定保护', () => {
  const { doc } = sample()
  const asset = doc.assets[0]
  const map = addLayerToMap(doc, 'first').map
  const layer = map.layers[0]
  const stamp = atlasStamp(asset, { x: 0, y: 0 }, { x: 1, y: 1 })
  assert.equal(stamp.layers[0].cells[1], null)
  layer.cells[1] = tile(asset, asset.frames[0])
  const target = { map, layer, projectId: 'p' }
  const skipped = pasteStamp(target, stamp, { x: 0, y: 0 }, false)
  assert.equal(skipped.patch.read(layer, 1).frameId, 'frame_0')
  const overwritten = pasteStamp(target, stamp, { x: 0, y: 0 }, true)
  assert.equal(overwritten.patch.read(layer, 1), null)
  map.layers[1].cells[0] = tile(asset, asset.frames[2])
  const copied = mapStamp(map, layer, { x: 0, y: 0 }, { x: 1, y: 2 }, true, doc.assets)
  const flipped = flipStamp(flipStamp(copied, 'h'), 'v')
  const result = pasteStamp(target, flipped, { x: 2, y: 0 }, false)
  assert.equal(result.patch.read(map.layers[1], 21).h, true)
  assert.equal(result.patch.read(map.layers[1], 21).v, true)
  assert.equal(pasteStamp(target, copied, { x: 8, y: 4 }, true).clipped, 4)
  map.layers[1].locked = true
  assert.throws(() => pasteStamp(target, copied, { x: 0, y: 0 }, true), /锁定/)
})

test('M04-2 十字路擦中心、四邻重算、缺规则保留、一次撤销', () => {
  const { doc } = sample()
  const map = doc.maps[0], layer = map.layers[0]
  const asset = doc.assets[0]
  const rules = Array(16)
  rules[15] = tile(asset, asset.frames[0])
  rules[0] = tile(asset, asset.frames[2])
  for (const index of [10, 18, 19, 20, 28]) layer.cells[index] = rules[15]
  const patch = createMapPatch('p', map)
  assert.deepEqual(connect(map, layer, new Set([19]), rules, true, patch), [])
  assert.equal(patch.command().layers[0].changes.length, 5)
  const session = createEditorSession(doc)
  session.openProject({ id: 'p', data: doc })
  session.recordMapCommand(patch.command())
  assert.equal(session.state.doc.maps[0].layers[0].cells[19], null)
  for (const index of [10, 18, 20, 28]) assert.deepEqual(session.state.doc.maps[0].layers[0].cells[index], rules[0])
  session.undo()
  assert.deepEqual(session.state.doc, doc)
  const incomplete = createMapPatch('p', map)
  rules[0] = null
  assert.deepEqual(connect(map, layer, new Set([19]), rules, true, incomplete), [0])
  assert.equal(incomplete.command().layers[0].changes.length, 1)
})

test('M04-3 浏览器框选图集、预览裁剪、取消、翻转与跨层复制', async () => {
  await withBrowserSession(async ({ page, url }) => {
    const data = sample()
    data.doc = addLayerToMap(data.doc, 'first').doc
    const ui = await openMap(page, url, data)
    await page.locator('[data-frame="frame_0"]').dragTo(page.locator('[data-frame="frame_5"]'))
    await ui.click(7, 5)
    assert.match(await page.textContent('#stampInfo'), /3 × 2 · 裁掉 4 格/)
    await page.click('#stampCancel')
    assert.equal(await ui.count(), 0)
    await ui.click(0, 0)
    await page.click('#flip-h')
    await page.click('#stampApply')
    assert.equal(await ui.count(), 1)
    await page.click('#v2ToolSelect')
    await page.check('#stampAll')
    await ui.move(0, 0)
    await page.mouse.down()
    await ui.move(2, 1)
    await page.mouse.up()
    await ui.click(3, 0)
    await page.click('#stampApply')
    assert.equal(await ui.count(), 2)
    const saved = await ui.read()
    assert.equal(saved.layers[1].cells[0].frameId, 'frame_2')
    assert.equal(saved.layers[1].cells[0].h, true)
    assert.equal(saved.layers[1].cells[1], null)
    assert.deepEqual(saved.layers[1].cells[3], saved.layers[1].cells[0])
    assert.equal(saved.layers[1].cells[52], null)
  })
})

test('M04-4 浏览器规则表、缺规则提示与一次撤销', async () => {
  await withBrowserSession(async ({ page, url }) => {
    const data = sample()
    const cells = data.doc.maps[0].layers[0].cells
    for (const index of [10, 18, 19, 20, 28]) cells[index] = tile(data.doc.assets[0], data.doc.assets[0].frames[0])
    const ui = await openMap(page, url, data)
    await page.click('#rulesBtn')
    const rules = page.locator('#rulesList select')
    await rules.nth(15).selectOption('frame_0')
    await page.click('#rulesApply')
    await page.click('#smartErase')
    await ui.click(1, 2)
    assert.match(await page.textContent('#hint'), /缺少规则/)
    await page.click('#undo')
    await page.click('#rulesBtn')
    await rules.nth(0).selectOption('frame_2')
    await page.click('#rulesApply')
    await page.click('#smartErase')
    await ui.click(1, 2)
    assert.equal(await ui.count(), 1)
    await page.click('#undo')
    await page.click('#redo')
    const saved = await ui.read()
    assert.equal(saved.layers[0].cells[19], null)
    for (const index of [10, 18, 20, 28]) assert.equal(saved.layers[0].cells[index].frameId, 'frame_2')
  })
})