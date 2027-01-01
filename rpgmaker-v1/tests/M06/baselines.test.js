import test from 'node:test'
import assert from 'node:assert/strict'
import { withBrowserSession } from '../helpers/browser.js'
import { sample, openMap } from '../map-sample.js'
import { createBaseline, mapBaselines, previewBaseline } from '../../src/map/baselines.js'
import { addLayerToMap, createMapInDoc, applyMapResize } from '../../src/map/document.js'
import { tile } from '../../src/map/commands.js'
import { applyAssetReplacement, collectDocumentHeldHashes, moveAssetToTrash } from '../../src/core/references.js'

function snapshot(doc) {
  return createBaseline(doc, 'first', { name: '同名基准', projectId: 'proj', version: 2, editSeq: 4 })
}

function seeded() {
  const data = sample()
  data.doc = addLayerToMap(data.doc, 'first').doc
  const map = data.doc.maps[0], asset = data.doc.assets[0]
  map.layers[1].cells[0] = tile(asset, asset.frames[0])
  map.objects.push({ id: 'anchor', kind: 'anchor', label: '渡口', x: 1, y: 2 })
  return data
}

test('M06-1 同名地图与基准按 ID 隔离，局部恢复不写其他图层、对象或碰撞', () => {
  const { doc } = seeded()
  const next = createMapInDoc(doc, { name: '渡口', id: 'second', width: 9, height: 6 }).doc
  const first = snapshot(next)
  const base = mapBaselines(first, 'first')[0]
  first.maps[0].layers[1].cells[0] = null
  first.maps[0].layers[0].cells[1] = tile(doc.assets[0], doc.assets[0].frames[3])
  first.maps[0].collision[1] = 1
  first.maps[0].objects = []
  const second = snapshot(first)
  assert.equal(mapBaselines(second, 'first').length, 2)
  assert.equal(mapBaselines(second, 'second').length, 0)
  assert.throws(() => previewBaseline(second, 'second', base.id), /地图 ID/)
  const layer = previewBaseline(second, 'first', base.id, base.map.layers[1].id)
  assert.equal(layer.changedCells, 1)
  assert.equal(layer.collision, 0)
  assert.equal(layer.objectChanges.length, 0)
  assert.deepEqual(layer.result.maps[0].layers[0], first.maps[0].layers[0])
  assert.equal(layer.result.maps[0].layers[1].cells[0].frameId, 'frame_0')
  const full = previewBaseline(second, 'first', base.id)
  assert.equal(full.changedCells, 2)
  assert.equal(full.collision, 1)
  assert.deepEqual(full.objectChanges, [{ id: 'anchor', action: '新增' }])
  assert.deepEqual(full.result.maps[0], doc.maps[0])
  assert.equal(previewBaseline(full.result, 'first', base.id).changed, false)
  assert.equal(second.maps[0].layers[1].cells[0], null)
})

test('M06-2 基准独占图集保护、同名替换、版本分离', () => {
  const { doc, hash } = seeded()
  const saved = snapshot(doc)
  const base = saved.extensions.baselines[0]
  const imported = { ...structuredClone(saved.assets[0]), id: 'another' }
  saved.assets = [...saved.assets, imported]
  const replacement = applyAssetReplacement(saved, 'atlas', 'another', { includeBaselines: true })
  assert.equal(replacement.ok, true)
  assert.deepEqual(replacement.doc.extensions.baselines[0], base)
  assert.equal(moveAssetToTrash(replacement.doc, 'atlas').ok, false)
  const only = structuredClone(saved)
  only.assets = []
  only.maps[0].layers[1].cells[0] = null
  assert.deepEqual(collectDocumentHeldHashes(only).map(entry => entry.sha256), [hash])
  const restored = previewBaseline(only, 'first', base.id)
  assert.deepEqual(restored.result.assets, doc.assets)
  assert.deepEqual(restored.added, ['atlas'])
  const changed = structuredClone(saved)
  changed.assets[0].frames[0].solid = true
  const copy = previewBaseline(changed, 'first', base.id).result
  assert.equal(copy.assets[0].frames[0].solid, true)
  assert.notEqual(copy.maps[0].layers[1].cells[0].assetId, 'atlas')
  assert.equal(previewBaseline(copy, 'first', base.id).changed, false)
})

test('M06-3 尺寸不同禁止单层恢复，整图检查入站门越界和阻挡', () => {
  const data = seeded()
  const saved = snapshot(createMapInDoc(data.doc, { name: '室内', id: 'second' }).doc)
  const base = saved.extensions.baselines[0]
  const larger = applyMapResize(saved, 'first', { width: 10, height: 6 }).doc
  const door = { id: 'gate', kind: 'door', x: 0, y: 0, targetMapId: 'first', targetX: 9, targetY: 0 }
  larger.maps[1].objects.push(door)
  assert.throws(() => previewBaseline(larger, 'first', base.id, base.map.layers[0].id), /整图/)
  assert.throws(() => previewBaseline(larger, 'first', base.id), /入站门.*gate/)
  door.targetX = 1
  const blocked = structuredClone(larger)
  blocked.extensions.baselines[0].map.collision[1] = 1
  assert.throws(() => previewBaseline(blocked, 'first', base.id), /入站门.*gate/)
  const preview = previewBaseline(larger, 'first', base.id)
  assert.equal(preview.resized, true)
  assert.equal(preview.incoming.length, 1)
  assert.equal(preview.result.maps[0].width, 9)
  assert.deepEqual(preview.result.maps[1], larger.maps[1])
})

test('M06-4 Chrome 基准预览取消、局部和整图恢复、一次撤销重做、保存重开', async () => {
  await withBrowserSession(async ({ page, url }) => {
    const data = seeded()
    const ui = await openMap(page, url, data)
    await page.click('#baselinePanel summary')
    await page.fill('#baselineName', '渡口初稿')
    await page.click('#baselineSave')
    await page.click('#v2ToolEraser')
    await ui.click(0, 0)
    await page.click('#scenePanel summary')
    await page.click('#objectRemove')
    const before = await ui.count()
    assert.equal(before, 3)
    await page.selectOption('#baselineScope', 'all')
    await page.click('#baselinePreview')
    assert.match(await page.textContent('#baselineSummary'), /瓦片变化 1 格/)
    assert.match(await page.textContent('#baselineSummary'), /对象变化 1 项/)
    await page.click('#baselineCancel')
    assert.equal(await ui.count(), before)
    await page.selectOption('#baselineScope', 'layer:' + data.doc.maps[0].layers[1].id)
    await page.click('#baselinePreview')
    await page.click('#baselineApply')
    assert.equal(await ui.count(), before + 1)
    assert.equal(await page.locator('#objectList option').count(), 0)
    await page.click('#undo')
    await page.selectOption('#baselineScope', 'all')
    await page.click('#baselinePreview')
    await page.click('#baselineApply')
    assert.equal(await ui.count(), before + 1)
    assert.equal(await page.inputValue('#objectList'), 'anchor')
    await page.click('#undo')
    assert.equal(await page.locator('#objectList option').count(), 0)
    await page.click('#redo')
    assert.deepEqual(await ui.read(), data.doc.maps[0])
    await page.reload()
    await page.waitForSelector('#v2BrushFrameList button')
    await page.click('#baselinePanel summary')
    assert.match(await page.textContent('#baselineSelect'), /渡口初稿 · v2/)
    await page.selectOption('#baselineScope', 'all')
    await page.click('#baselinePreview')
    assert.match(await page.textContent('#baselineSummary'), /当前内容与基准一致/)
    assert.equal(await page.isDisabled('#baselineApply'), true)
    await page.click('#baselineCancel')
  })
})

test('M06-5 基准独占图集随无历史备份复制到新工程，补回素材后保存再读', async () => {
  await withBrowserSession(async ({ page, url }) => {
    const data = seeded()
    data.doc = snapshot(data.doc)
    const base = data.doc.extensions.baselines[0]
    data.doc.maps[0].layers[1].cells[0] = null
    data.doc.assets = []
    const ui = await openMap(page, url, data)
    const id = await page.inputValue('#projects')
    const backup = await fetch(url + '/projects/' + id + '/backup?history=0')
    assert.equal(backup.status, 200)
    const zip = await backup.arrayBuffer()
    const copy = await fetch(url + '/projects/backup/restore', {
      method: 'POST', headers: { 'Content-Type': 'application/zip' }, body: zip
    })
    assert.equal(copy.status, 200)
    const result = await copy.json()
    assert.notEqual(result.id, id)
    assert.equal(result.backup.objectCount, 1)
    assert.deepEqual(result.data.extensions.baselines[0], base)
    const bytes = await fetch(url + '/projects/' + result.id + '/objects/' + data.hash)
    assert.deepEqual(Buffer.from(await bytes.arrayBuffer()), data.bytes)
    await page.reload()
    await page.waitForFunction(() => document.querySelectorAll('#projects option').length === 2)
    await page.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存'))
    if (await page.inputValue('#projects') !== result.id) await page.selectOption('#projects', result.id)
    await page.waitForFunction(id => document.querySelector('#map').dataset.cacheKeys?.includes(id), result.id)
    await page.click('#baselinePanel summary')
    await page.selectOption('#baselineScope', 'all')
    await page.click('#baselinePreview')
    assert.match(await page.textContent('#baselineSummary'), /补回素材 图集/)
    await page.click('#baselineApply')
    assert.equal(await ui.count(), 1)
    await page.click('#save')
    await page.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v2'))
    await page.reload()
    await page.waitForFunction(() => document.querySelectorAll('#projects option').length === 2)
    await page.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存'))
    if (await page.inputValue('#projects') !== result.id) await page.selectOption('#projects', result.id)
    await page.waitForSelector('#v2BrushFrameList button')
    await page.waitForFunction(() => document.querySelector('#map').dataset.assetsReady === 'true')
    const read = await fetch(url + '/projects', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: result.id, read: true })
    })
    const restored = (await read.json()).data
    assert.deepEqual(restored.maps[0], base.map)
    assert.deepEqual(restored.assets, base.assets)
  })
})

test('M06-6 Chrome 跨尺寸必须明确选择整图，入站门阻止恢复，缺件不可确认', async () => {
  await withBrowserSession(async ({ page, url }) => {
    const data = seeded()
    const saved = snapshot(createMapInDoc(data.doc, { name: '室内', id: 'second' }).doc)
    data.doc = applyMapResize(saved, 'first', { width: 10, height: 6 }).doc
    data.doc.maps[1].objects.push({ id: 'gate', kind: 'door', x: 0, y: 0, targetMapId: 'first', targetX: 9, targetY: 0 })
    const ui = await openMap(page, url, data)
    await page.click('#baselinePanel summary')
    assert.equal(await page.inputValue('#baselineScope'), '')
    assert.equal(await page.locator('#baselineScope option').count(), 2)
    assert.equal(await page.isDisabled('#baselinePreview'), true)
    await page.selectOption('#baselineScope', 'all')
    await page.click('#baselinePreview')
    assert.match(await page.textContent('#baselineSummary'), /入站门.*gate/)
    assert.equal(await page.isDisabled('#baselineApply'), true)
    await page.click('#baselineCancel')
    assert.equal(await ui.count(), 0)
    await page.selectOption('#v2MapSelect', 'second')
    assert.equal(await page.locator('#baselineSelect option').count(), 0)
    await page.click('#scenePanel summary')
    await page.click('#objectRemove')
    await page.selectOption('#v2MapSelect', 'first')
    await page.route('**/objects/' + data.hash, route => route.fulfill({ status: 404 }))
    await page.selectOption('#baselineScope', 'all')
    await page.click('#baselinePreview')
    await page.waitForFunction(() => document.querySelector('#baselineSummary').textContent.includes('404'))
    assert.equal(await page.isDisabled('#baselineApply'), true)
    await page.click('#baselineCancel')
    await page.unroute('**/objects/' + data.hash)
    await page.selectOption('#baselineScope', 'all')
    await page.click('#baselinePreview')
    await page.click('#baselineApply')
    assert.match(await page.textContent('#mapDim'), /9 × 6/)
    await page.click('#undo')
    assert.match(await page.textContent('#mapDim'), /10 × 6/)
  })
})

test('M06-7 迟到的素材校验不能应用到已切换的地图或已取消的预览', async () => {
  await withBrowserSession(async ({ page, url }) => {
    const data = seeded()
    data.doc = snapshot(createMapInDoc(data.doc, { name: '渡口', id: 'second' }).doc)
    data.doc.maps[0].layers[1].cells[0] = null
    const ui = await openMap(page, url, data)
    await page.waitForFunction(() => document.querySelector('#map').dataset.assetsReady === 'true')
    await page.click('#baselinePanel summary')
    let resume
    const delay = new Promise(resolve => { resume = resolve })
    await page.route('**/objects/' + data.hash, async route => {
      await delay
      await route.continue()
    })
    await page.selectOption('#baselineScope', 'all')
    const request = page.waitForRequest('**/objects/' + data.hash)
    await page.click('#baselinePreview')
    await request
    await page.click('#baselineCancel')
    await page.selectOption('#v2MapSelect', 'second')
    resume()
    await page.waitForLoadState('networkidle')
    assert.equal(await page.isDisabled('#baselineApply'), true)
    assert.equal(await page.locator('#baselineSelect option').count(), 0)
    assert.equal(await ui.count(), 0)
  })
})