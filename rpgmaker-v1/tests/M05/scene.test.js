import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { withBrowserSession } from '../helpers/browser.js'
import { openMap, sample } from '../map-sample.js'
import { createEmptyDocumentV2, validateDocument } from '../../src/core/schema.js'
import { addLayerToMap, deleteMapInDoc, previewMapResize } from '../../src/map/document.js'
import { collisionResolver } from '../../src/map/collision.js'
import { sceneIssues, step, saveObject } from '../../src/map/entities.js'
import { tile } from '../../src/map/commands.js'

const fixtures = new URL('../fixtures/', import.meta.url)
const f4 = JSON.parse(fs.readFileSync(new URL('F4_maps/maps_fixture.json', fixtures)))

function linked() {
  const doc = createEmptyDocumentV2('F4 场景验收')
  doc.maps = structuredClone(f4.linkedMaps)
  const atlas = sample()
  doc.assets.push({ ...atlas.doc.assets[0], id: 'asset_f2' })
  const objects = new Map([[atlas.hash, atlas.bytes]])
  for (const [id, name] of [['asset_f1_red', '草地'], ['asset_f1_stone', '石头']]) {
    const bytes = fs.readFileSync(new URL('F1_assets/dir_a/' + name + '.png', fixtures))
    const hash = createHash('sha256').update(bytes).digest('hex')
    objects.set(hash, bytes)
    doc.assets.push({
      id, name, kind: 'tile', tags: [], width: 16, height: 16, sourceHash: hash, currentHash: hash,
      frames: [{ id: 'frame_0', x: 0, y: 0, w: 16, h: 16, anchorX: 0, anchorY: 0, durationMs: 0 }]
    })
  }
  assert.equal(validateDocument(doc).ok, true)
  return { doc, objects }
}

test('M05-1 F4 两次往返、单向门、故障定位、反向引用', () => {
  const { doc } = linked()
  assert.deepEqual(sceneIssues(doc), [])
  let pos = { mapId: 'map_ferry', x: 2, y: 2 }
  for (let i = 0; i < 2; i++) {
    pos = step(doc, pos, 'right')
    assert.deepEqual(pos, { mapId: 'map_indoor', x: 1, y: 1, facing: 'up' })
    pos = step(doc, pos, 'right')
    pos = step(doc, pos, 'left')
    assert.deepEqual(pos, { mapId: 'map_ferry', x: 2, y: 2, facing: 'down' })
  }
  assert.match(deleteMapInDoc(doc, 'map_indoor').reason, /door_to_indoor/)
  doc.maps[1].objects = []
  assert.deepEqual(sceneIssues(doc), [])
  doc.maps[0].objects.push(...f4.faultDoors)
  assert.deepEqual(sceneIssues(doc).map(i => [i.objectId, i.code, i.level]),
    f4.faultDoors.map(o => [o.id, o.expectedIssue, 'error']))
  doc.maps[0].objects = doc.maps[0].objects.slice(0, 2)
  // Isolate the door at (3,2) without blocking either endpoint.
  doc.maps[0].objects[0].x = 1
  for (const index of [9, 14, 16, 21]) doc.maps[0].collision[index] = 1
  assert.deepEqual(sceneIssues(doc).map(i => [i.code, i.level]), [['unreachable', 'warning']])
})

test('M05-2 碰撞继承、覆盖、纯美术地图、双向门与热点边界', () => {
  const { doc } = sample()
  const map = doc.maps[0], asset = doc.assets[0]
  const frame = asset.frames[0]
  frame.solid = true
  map.layers[0].cells[0] = tile(asset, frame)
  const collision = collisionResolver(doc, map)
  assert.equal(collision(0), 1)
  map.collision[0] = 0
  assert.equal(collision(0), 0)
  map.collision[0] = null
  assert.equal(collision(0), 1)
  assert.deepEqual(sceneIssues(doc), [])
  const door = { id: 'a', kind: 'door', x: 2, y: 2, targetMapId: map.id, targetX: 0, targetY: 0, facing: 'up' }
  assert.throws(() => saveObject(doc, map.id, door, 'down'), /阻挡/)
  assert.equal(map.objects.length, 0)
  const paired = saveObject(doc, map.id, { ...door, targetX: 4 }, 'down')
  assert.equal(paired.maps[0].objects.length, 2)
  const hotspot = { id: 'h', kind: 'hotspot', x: 7, y: 3, width: 2, height: 3 }
  const next = saveObject(doc, map.id, hotspot)
  assert.equal(previewMapResize(next, map.id, { width: 8, height: 6 }).croppedObjects[0].id, 'h')
  assert.throws(() => saveObject(doc, map.id, { ...hotspot, x: 8 }), /越界/)
})

test('M05-3 Chrome 从渡口走门往返两次，定位目标与删除拦截', async () => {
  await withBrowserSession(async ({ page, url }) => {
    await openMap(page, url, linked())
    await page.click('#scenePanel summary')
    await page.click('#walkStart')
    for (let i = 0; i < 2; i++) {
      await page.click('[data-step=right]')
      assert.equal(await page.inputValue('#v2MapSelect'), 'map_indoor')
      assert.match(await page.textContent('#walkStatus'), /1,1.*朝上/)
      await page.click('[data-step=right]')
      await page.click('[data-step=left]')
      assert.equal(await page.inputValue('#v2MapSelect'), 'map_ferry')
      assert.match(await page.textContent('#walkStatus'), /2,2.*朝下/)
    }
    await page.click('#walkStop')
    await page.selectOption('#objectList', 'door_to_indoor')
    await page.click('#objectTarget')
    assert.equal(await page.inputValue('#v2MapSelect'), 'map_indoor')
    await page.click('#v2MapDeleteBtn')
    assert.match(await page.textContent('#status'), /door_to_indoor/)
    assert.equal(await page.locator('#v2MapSelect option').count(), 2)
  })
})

test('M05-4 Chrome 设置碰撞、锚点、热点、遮挡层，保存并刷新读回', async () => {
  await withBrowserSession(async ({ page, url }) => {
    const data = sample()
    data.doc = addLayerToMap(data.doc, 'first').doc
    const ui = await openMap(page, url, data)
    await page.click('#scenePanel summary')
    await page.click('[data-frame="frame_0"]')
    await ui.click(1, 1)
    await page.selectOption('#tileCollision', '1')
    assert.match(await page.textContent('#collisionStatus'), /阻挡/)
    await page.selectOption('#cellCollision', '0')
    assert.match(await page.textContent('#collisionStatus'), /可通行/)
    await page.click('#objectAdd')
    await page.selectOption('#objectKind', 'anchor')
    await page.fill('#objectLabel', '码头')
    await page.click('#objectApply')
    await page.click('#objectAdd')
    await page.selectOption('#objectKind', 'hotspot')
    await page.fill('#objectW', '10')
    await page.click('#objectApply')
    assert.match(await page.textContent('#objectWarning'), /越界/)
    await page.fill('#objectW', '2')
    await page.fill('#objectH', '3')
    await page.click('#objectApply')
    await page.click('#v2ToolInspect')
    await ui.click(1, 1)
    await page.click('#objectAdd')
    await page.click('#objectApply')
    await page.click('#walkStart')
    await page.waitForFunction(() => document.querySelector('#map').dataset.assetsReady === 'true')
    const pixel = () => page.locator('#map').evaluate(canvas => {
      const { vpZoom, vpPanX, vpPanY, vpDpr } = canvas.dataset
      const x = Math.floor((Number(vpPanX) + 24 * Number(vpZoom)) * Number(vpDpr))
      const y = Math.floor((Number(vpPanY) + 24 * Number(vpZoom)) * Number(vpDpr))
      return [...canvas.getContext('2d').getImageData(x, y, 1, 1).data]
    })
    const before = await pixel()
    assert.deepEqual(before, [255, 255, 255, 255])
    await page.locator('[data-action=toggle-occlusion]').first().click()
    await page.click('#walkStart')
    assert.deepEqual(await pixel(), [220, 40, 40, 255])
    await page.click('#walkStop')
    const saved = await ui.read()
    assert.equal(saved.collision[10], 0)
    assert.equal(saved.objects[0].label, '码头')
    assert.equal(saved.objects[1].height, 3)
    assert.equal(saved.layers[1].occludes, true)
    await page.reload()
    await page.waitForSelector('#v2BrushFrameList button')
    await page.click('#scenePanel summary')
    await page.click('[data-frame="frame_0"]')
    assert.equal(await page.inputValue('#tileCollision'), '1')
    await page.click('#v2ToolInspect')
    await ui.click(1, 1)
    assert.equal(await page.inputValue('#cellCollision'), '0')
  })
})

test('M05-5 Chrome 新建双向门、校验落点、撤销重做与跨图定位', async () => {
  await withBrowserSession(async ({ page, url }) => {
    const data = linked()
    data.doc.maps.forEach(map => { map.objects = [] })
    const ui = await openMap(page, url, data)
    await page.click('#scenePanel summary')
    await page.click('#objectAdd')
    await page.selectOption('#objectKind', 'door')
    await page.selectOption('#doorMap', 'map_indoor')
    await page.fill('#objectX', '3')
    await page.fill('#objectY', '2')
    await page.check('#doorReverse')
    await page.click('#objectApply')
    assert.match(await page.textContent('#objectWarning'), /阻挡/)
    await page.fill('#doorX', '9')
    await page.click('#objectApply')
    assert.match(await page.textContent('#objectWarning'), /越界/)
    await page.fill('#doorX', '1')
    await page.fill('#doorY', '1')
    await page.selectOption('#doorFacing', 'up')
    await page.selectOption('#reverseFacing', 'left')
    await page.click('#objectApply')
    assert.equal(await ui.count(), 1)
    await page.click('#objectTarget')
    assert.equal(await page.inputValue('#v2MapSelect'), 'map_indoor')
    await page.click('#undo')
    assert.equal(await page.locator('#objectList option').count(), 0)
    await page.click('#redo')
    await page.click('#objectEdit')
    assert.equal(await page.inputValue('#doorFacing'), 'left')
    assert.equal(await page.inputValue('#doorMap'), 'map_ferry')
    await page.click('#objectCancel')
    await page.click('#objectTarget')
    assert.equal(await page.inputValue('#v2MapSelect'), 'map_ferry')
    const saved = await ui.read()
    assert.equal(saved.objects[0].facing, 'up')
    assert.equal(saved.objects[0].targetMapId, 'map_indoor')
  })
})

test('M05-6 Chrome 阻挡入站落点后定位源门，恢复覆盖后清除错误', async () => {
  await withBrowserSession(async ({ page, url }) => {
    const ui = await openMap(page, url, linked())
    await page.click('#scenePanel summary')
    await page.selectOption('#v2MapSelect', 'map_indoor')
    await ui.click(1, 1)
    await page.selectOption('#cellCollision', '1')
    const issues = page.locator('#sceneIssues [data-level=error]')
    assert.equal(await issues.count(), 2)
    await issues.filter({ hasText: 'door_to_indoor' }).click()
    assert.equal(await page.inputValue('#v2MapSelect'), 'map_ferry')
    assert.equal(await page.inputValue('#objectList'), 'door_to_indoor')
    assert.match(await page.textContent('#sceneCell'), /3, 2/)
    await page.click('#objectTarget')
    assert.equal(await page.inputValue('#v2MapSelect'), 'map_indoor')
    await page.selectOption('#cellCollision', '0')
    assert.equal(await issues.count(), 0)
    assert.match(await page.textContent('#sceneIssues'), /未发现/)
  })
})