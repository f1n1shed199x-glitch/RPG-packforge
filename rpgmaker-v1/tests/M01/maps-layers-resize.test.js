import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DOCUMENT_FORMAT_V2,
  MAX_MAP_DIM,
  MAX_MAP_CELLS,
  validateDocument
} from '../../src/core/schema.js'
import { createProjectRepository } from '../../src/storage/repository.js'
import {
  cellIndex,
  indexToCoord,
  validateMapDimensions,
  createMapInDoc,
  duplicateMapInDoc,
  renameMapInDoc,
  deleteMapInDoc,
  addLayerToMap,
  renameLayerInMap,
  setLayerVisibility,
  setLayerLocked,
  moveLayerRelative,
  deleteLayerFromMap,
  previewMapResize,
  applyMapResize
} from '../../src/map/document.js'
import { withBrowserSession } from '../helpers/browser.js'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const f1Dir = path.join(projectRoot, 'tests', 'fixtures', 'F1_assets')
const f2Dir = path.join(projectRoot, 'tests', 'fixtures', 'F2_atlas')
const f4Dir = path.join(projectRoot, 'tests', 'fixtures', 'F4_maps')

function sha256Of(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

function loadF4Fixtures() {
  const mapsFixture = JSON.parse(fs.readFileSync(path.join(f4Dir, 'maps_fixture.json'), 'utf8'))
  const expected = JSON.parse(fs.readFileSync(path.join(f4Dir, 'expected.json'), 'utf8'))
  const f2Expected = JSON.parse(fs.readFileSync(path.join(f2Dir, 'expected.json'), 'utf8'))

  const redBytes = fs.readFileSync(path.join(f1Dir, 'dir_a', '草地.png'))
  const stoneBytes = fs.readFileSync(path.join(f1Dir, 'dir_a', '石头.png'))
  const atlasBytes = fs.readFileSync(path.join(f2Dir, 'atlas_37x23.png'))

  const redHash = sha256Of(redBytes)
  const stoneHash = sha256Of(stoneBytes)
  const atlasHash = sha256Of(atlasBytes)

  const objects = new Map([
    [redHash, redBytes],
    [stoneHash, stoneBytes],
    [atlasHash, atlasBytes]
  ])

  const assets = [
    {
      id: 'asset_f1_red',
      name: '红草地',
      kind: 'tile',
      sourceHash: redHash,
      currentHash: redHash,
      width: 16,
      height: 16,
      tags: ['ground'],
      frames: [{ id: 'frame_0', x: 0, y: 0, w: 16, h: 16, anchorX: 0, anchorY: 0, durationMs: 0 }]
    },
    {
      id: 'asset_f1_stone',
      name: '石板',
      kind: 'tile',
      sourceHash: stoneHash,
      currentHash: stoneHash,
      width: 16,
      height: 16,
      tags: ['indoor'],
      frames: [{ id: 'frame_0', x: 0, y: 0, w: 16, h: 16, anchorX: 0, anchorY: 0, durationMs: 0 }]
    },
    {
      id: 'asset_f2',
      name: '图集37x23',
      kind: 'tileset',
      sourceHash: atlasHash,
      currentHash: atlasHash,
      width: f2Expected.atlas37x23.width,
      height: f2Expected.atlas37x23.height,
      tags: ['atlas'],
      frames: f2Expected.atlas37x23.frames.map(f => ({
        id: `frame_${f.index}`,
        x: f.x,
        y: f.y,
        w: f.w,
        h: f.h,
        anchorX: 0,
        anchorY: 0,
        durationMs: 0
      }))
    }
  ]

  const doc = {
    format: DOCUMENT_FORMAT_V2,
    name: 'M01 多地图验收工程',
    assets,
    maps: [
      structuredClone(mapsFixture.narrow5x6),
      structuredClone(mapsFixture.wide129x6),
      structuredClone(mapsFixture.linkedMaps[0]),
      structuredClone(mapsFixture.linkedMaps[1])
    ],
    characters: [],
    events: [],
    sources: [],
    activities: [],
    extensions: {}
  }

  return { doc, objects, mapsFixture, expected }
}

async function postJson(url, body) {
  const res = await fetch(url + '/projects', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  })
  return { status: res.status, body: await res.json() }
}

async function seedV2ProjectOnServer(url, doc, objects) {
  const skeleton = {
    format: DOCUMENT_FORMAT_V2,
    name: doc.name,
    assets: [],
    maps: [],
    characters: [],
    events: [],
    sources: [],
    activities: [],
    extensions: {}
  }
  const created = await postJson(url, { rev: 0, data: skeleton })
  assert.equal(created.status, 200)
  const id = created.body.id
  for (const [sha, bytes] of objects.entries()) {
    const put = await fetch(`${url}/projects/${id}/objects/${sha}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: bytes
    })
    assert.equal(put.status, 200)
  }
  const saved = await postJson(url, { id, rev: 1, data: doc })
  assert.equal(saved.status, 200)
  return { id, rev: saved.body.rev }
}

test('M01-1 纯模块与 F4 样本验收：宽 5 与宽 129 逐行扩缩、副本独立、图层显隐保块、裁对象与入站门拦截重定位及上限校验', async () => {
  const { doc, objects, expected } = loadF4Fixtures()
  assert.equal(validateDocument(doc).ok, true, 'F4 组合文档必须通过 schema 校验')

  // 1) F4 样本基础索引核对（行主序 i = y * width + x，绝不假设 20x14）
  const narrow = doc.maps.find(m => m.id === 'map_narrow_5x6')
  const wide = doc.maps.find(m => m.id === 'map_wide_129x6')
  assert.equal(narrow.width, expected.narrow5x6.width)
  assert.equal(narrow.height, expected.narrow5x6.height)
  assert.equal(narrow.layers[0].cells.length, expected.narrow5x6.cellCount)
  assert.equal(cellIndex(narrow.width, 0, 1), expected.narrow5x6.row1FirstIndex)
  assert.deepEqual(indexToCoord(narrow.width, expected.narrow5x6.row1FirstIndex), { x: 0, y: 1 })
  assert.equal(narrow.layers[0].cells[0].frameId, 'frame_0')

  assert.equal(wide.width, expected.wide129x6.width)
  assert.equal(wide.height, expected.wide129x6.height)
  assert.equal(wide.layers[0].cells.length, expected.wide129x6.cellCount)
  assert.equal(cellIndex(wide.width, 0, 1), expected.wide129x6.row1FirstIndex)
  assert.deepEqual(indexToCoord(wide.width, expected.wide129x6.row1FirstIndex), { x: 0, y: 1 })
  assert.equal(wide.layers[0].cells[0].frameId, 'frame_0')

  // 通过仓库落盘与重读验证窄图与宽图无损持久化
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-m01-repo-'))
  try {
    const repo = createProjectRepository(tmpRoot)
    const skel = await repo.saveVersion({
      rev: 0,
      data: { format: 2, name: doc.name, assets: [], maps: [], characters: [], events: [], sources: [], activities: [], extensions: {} }
    })
    assert.ok(skel.id)
    for (const [sha, bytes] of objects.entries()) {
      await repo.putObject(skel.id, sha, bytes)
    }
    const saved = await repo.saveVersion({ id: skel.id, rev: skel.rev, data: doc })
    assert.equal(saved.rev, 2)
    const reloaded = await repo.readVersion(skel.id, saved.rev)
    assert.equal(reloaded.rev, 2)
    assert.deepEqual(reloaded.data.maps[0], narrow)
    assert.deepEqual(reloaded.data.maps[1], wide)
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }

  // 2) F4 关键硬核验收：narrow5x6 (5->6->5) 与 wide129x6 (129->130->129) 向右扩 1 列再缩回
  for (const mapId of ['map_narrow_5x6', 'map_wide_129x6']) {
    const origMap = doc.maps.find(m => m.id === mapId)
    const W = origMap.width
    const H = origMap.height
    const origCells = structuredClone(origMap.layers[0].cells)

    const expRes = applyMapResize(doc, mapId, { width: W + 1, height: H, anchor: 'top-left' })
    assert.equal(expRes.ok, true, `${mapId} 向右扩 1 列必须成功`)
    assert.equal(expRes.preview.hasCropImpact, false)
    assert.equal(expRes.map.width, W + 1)
    assert.equal(expRes.map.layers[0].cells.length, (W + 1) * H)

    // 逐行验证每一行首格 (0,y)、原末格 (W-1,y) 精确对齐，新增最右列 (W,y) 为 null
    for (let y = 0; y < H; y++) {
      assert.deepEqual(
        expRes.map.layers[0].cells[cellIndex(W + 1, 0, y)],
        origCells[cellIndex(W, 0, y)],
        `${mapId} 第 ${y} 行首格不得错行`
      )
      assert.deepEqual(
        expRes.map.layers[0].cells[cellIndex(W + 1, W - 1, y)],
        origCells[cellIndex(W, W - 1, y)],
        `${mapId} 第 ${y} 行原末格不得错行`
      )
      assert.equal(
        expRes.map.layers[0].cells[cellIndex(W + 1, W, y)],
        null,
        `${mapId} 第 ${y} 行新增最右列应为空格`
      )
    }

    // 缩回原宽 W，逐行首尾及整张数组必须与原图 100% 一致
    const shrinkRes = applyMapResize(expRes.doc, mapId, { width: W, height: H, anchor: 'top-left' })
    assert.equal(shrinkRes.ok, true, `${mapId} 缩回原宽必须成功`)
    assert.equal(shrinkRes.map.width, W)
    assert.deepEqual(shrinkRes.map.layers[0].cells, origCells, `${mapId} 扩 1 列再缩回必须与原数据 100% 一致`)
  }

  // 3) 非左上锚点（右下 bottom-right）验证：原 (0,0) 移动到 (dx, dy) 且对象与入站门同步偏移
  const brRes = applyMapResize(doc, 'map_indoor', { width: 6, height: 5, anchor: 'bottom-right' })
  assert.equal(brRes.ok, true)
  assert.equal(brRes.preview.dx, 2)
  assert.equal(brRes.preview.dy, 1)
  // 原 map_indoor collision[0] === 1（坐标 0,0）应搬到 (2,1) -> index 1*6+2 = 8
  assert.equal(brRes.map.collision[cellIndex(6, 0, 0)], null)
  assert.equal(brRes.map.collision[cellIndex(6, 2, 1)], 1)
  // 原 indoor_decor (2,1) (index 6) 应搬到 (4,2) -> index 2*6+4 = 16
  assert.equal(brRes.map.layers[1].cells[cellIndex(6, 4, 2)]?.frameId, 'frame_3')
  // 原对象 door_to_ferry@(1,1) 应偏移到 (3,2)
  assert.equal(brRes.map.objects[0].x, 3)
  assert.equal(brRes.map.objects[0].y, 2)
  // 来自 map_ferry 的入站门 door_to_indoor target (1,1) 应同步偏移到 (3,2)
  const ferryAfterBr = brRes.doc.maps.find(m => m.id === 'map_ferry')
  const incomingDoor = ferryAfterBr.objects.find(o => o.id === 'door_to_indoor')
  assert.equal(incomingDoor.targetX, 3)
  assert.equal(incomingDoor.targetY, 2)

  // 4) 维度上限在分配数组前即校验拒绝
  assert.equal(validateMapDimensions(0, 10).ok, false)
  assert.equal(validateMapDimensions(-3, 10).ok, false)
  assert.equal(validateMapDimensions(MAX_MAP_DIM + 1, 10).ok, false)
  assert.equal(validateMapDimensions(10, MAX_MAP_DIM + 1).ok, false)
  const overCells = validateMapDimensions(2000, 600)
  assert.equal(overCells.ok, false)
  assert.equal(overCells.code, 'MAP_CELL_LIMIT_EXCEEDED')
  assert.equal(2000 * 600 > MAX_MAP_CELLS, true)
  const createTooBig = createMapInDoc(doc, { name: '超限图', width: 2000, height: 600 })
  assert.equal(createTooBig.ok, false)
  assert.equal(createTooBig.code, 'MAP_CELL_LIMIT_EXCEEDED')

  // 5) 复制地图独立性：新不可变 ID，修改副本绝不影响原图
  const origFerrySnapshot = structuredClone(doc.maps.find(m => m.id === 'map_ferry'))
  const dupRes = duplicateMapInDoc(doc, 'map_ferry')
  assert.equal(dupRes.ok, true)
  assert.notEqual(dupRes.map.id, 'map_ferry')
  assert.notEqual(dupRes.map.layers[0].id, origFerrySnapshot.layers[0].id)
  assert.notEqual(dupRes.map.layers[1].id, origFerrySnapshot.layers[1].id)
  assert.notEqual(dupRes.map.objects[0].id, origFerrySnapshot.objects[0].id)

  let mutatedDoc = dupRes.doc
  mutatedDoc = renameMapInDoc(mutatedDoc, dupRes.map.id, '渡口-实验副本').doc
  mutatedDoc = setLayerVisibility(mutatedDoc, dupRes.map.id, dupRes.map.layers[1].id, false).doc
  mutatedDoc = applyMapResize(mutatedDoc, dupRes.map.id, { width: 8, height: 7, anchor: 'top-left' }).doc
  mutatedDoc.maps.find(m => m.id === dupRes.map.id).layers[0].cells[0] = null
  assert.deepEqual(
    mutatedDoc.maps.find(m => m.id === 'map_ferry'),
    origFerrySnapshot,
    '修改复制地图绝不能影响原地图'
  )

  // 6) 图层管理：增、改名、排序、锁定、显隐保块、禁止删除最后一层
  let layerDoc = doc
  const addL = addLayerToMap(layerDoc, 'map_ferry', { name: '屋顶' })
  assert.equal(addL.ok, true)
  layerDoc = addL.doc
  assert.equal(layerDoc.maps.find(m => m.id === 'map_ferry').layers.length, 3)

  const renL = renameLayerInMap(layerDoc, 'map_ferry', addL.layer.id, '高空云层')
  assert.equal(renL.ok, true)
  layerDoc = renL.doc
  assert.equal(layerDoc.maps.find(m => m.id === 'map_ferry').layers[2].name, '高空云层')

  // 排序：将顶层（index 2）下移 1 格到 index 1
  const moveL = moveLayerRelative(layerDoc, 'map_ferry', addL.layer.id, -1)
  assert.equal(moveL.ok, true)
  layerDoc = moveL.doc
  assert.equal(layerDoc.maps.find(m => m.id === 'map_ferry').layers[1].id, addL.layer.id)

  // 锁定与隐藏：隐藏装饰层绝不删块
  const decorBeforeHide = structuredClone(layerDoc.maps.find(m => m.id === 'map_ferry').layers[2].cells)
  assert.notEqual(decorBeforeHide[15], null)
  layerDoc = setLayerLocked(layerDoc, 'map_ferry', 'ferry_decor', true).doc
  layerDoc = setLayerVisibility(layerDoc, 'map_ferry', 'ferry_decor', false).doc
  const decorAfterHide = layerDoc.maps.find(m => m.id === 'map_ferry').layers.find(l => l.id === 'ferry_decor')
  assert.equal(decorAfterHide.locked, true)
  assert.equal(decorAfterHide.visible, false)
  assert.deepEqual(decorAfterHide.cells, decorBeforeHide, '隐藏图层绝不能删掉或改动已有图块')

  // 删除最后一层必须拒绝
  const delLast = deleteLayerFromMap(doc, 'map_narrow_5x6', 'map_narrow_5x6_ground')
  assert.equal(delLast.ok, false)
  assert.equal(delLast.code, 'LAST_LAYER_REQUIRED')

  // 7) 缩图裁对象硬约束：预览精确报告裁切，未重定位必拒绝，显式重定位成功
  const cropPrev = previewMapResize(doc, 'map_ferry', { width: 3, height: 3, anchor: 'top-left' })
  assert.equal(cropPrev.ok, true)
  assert.equal(cropPrev.requiresObjectRelocation, true)
  assert.equal(cropPrev.croppedObjects.length, 1)
  assert.equal(cropPrev.croppedObjects[0].id, 'door_to_indoor')
  assert.equal(cropPrev.survivingObjects.length, 1)
  assert.equal(cropPrev.survivingObjects[0].id, 'spawn_ferry')
  // ferry_ground 6x5 全填 30 格 -> 3x3 留 9 格裁 21 格；ferry_decor (3,2) 被裁 1 格 -> 共裁 22 格
  assert.equal(cropPrev.croppedTileCount, 22)

  // 未重定位调用 applyMapResize 必须拒绝
  const blockedResize = applyMapResize(doc, 'map_ferry', { width: 3, height: 3, anchor: 'top-left' })
  assert.equal(blockedResize.ok, false)
  assert.equal(blockedResize.code, 'OBJECTS_WOULD_BE_CROPPED')

  // 给越界重定位坐标也必须拒绝
  const badReloc = applyMapResize(doc, 'map_ferry', {
    width: 3,
    height: 3,
    anchor: 'top-left',
    objectRelocations: { door_to_indoor: { x: 5, y: 1 } }
  })
  assert.equal(badReloc.ok, false)
  assert.equal(badReloc.code, 'INVALID_OBJECT_RELOCATION')

  // 给合法重定位坐标则成功并通过文档校验
  const okReloc = applyMapResize(doc, 'map_ferry', {
    width: 3,
    height: 3,
    anchor: 'top-left',
    objectRelocations: { door_to_indoor: { x: 2, y: 1 } }
  })
  assert.equal(okReloc.ok, true)
  assert.equal(okReloc.map.width, 3)
  assert.equal(okReloc.map.height, 3)
  const movedDoor = okReloc.map.objects.find(o => o.id === 'door_to_indoor')
  assert.equal(movedDoor.x, 2)
  assert.equal(movedDoor.y, 1)

  // 缩图裁到入站门落点也必须拦截并要求显式重定位
  const indoorPrev = previewMapResize(doc, 'map_indoor', { width: 1, height: 1, anchor: 'top-left' })
  assert.equal(indoorPrev.ok, true)
  assert.equal(indoorPrev.croppedObjects.length, 1)
  assert.equal(indoorPrev.affectedIncomingDoors.length, 1)
  assert.equal(indoorPrev.affectedIncomingDoors[0].doorId, 'door_to_indoor')

  const indoorBlockedDoor = applyMapResize(doc, 'map_indoor', {
    width: 1,
    height: 1,
    anchor: 'top-left',
    objectRelocations: { door_to_ferry: { x: 0, y: 0 } }
  })
  assert.equal(indoorBlockedDoor.ok, false)
  assert.equal(indoorBlockedDoor.code, 'INCOMING_DOORS_WOULD_BE_CROPPED')

  const indoorOk = applyMapResize(doc, 'map_indoor', {
    width: 1,
    height: 1,
    anchor: 'top-left',
    objectRelocations: { door_to_ferry: { x: 0, y: 0 } },
    incomingDoorRelocations: { 'map_ferry:door_to_indoor': { x: 0, y: 0 } }
  })
  assert.equal(indoorOk.ok, true)
  assert.equal(indoorOk.doc.maps.find(m => m.id === 'map_ferry').objects.find(o => o.id === 'door_to_indoor').targetX, 0)

  // 8) 删除被其他地图门引用的地图必须拒绝；未被引用的可删除
  const delRef = deleteMapInDoc(doc, 'map_indoor')
  assert.equal(delRef.ok, false)
  assert.equal(delRef.code, 'MAP_REFERENCED')
  const delFree = deleteMapInDoc(doc, 'map_narrow_5x6')
  assert.equal(delFree.ok, true)
  assert.equal(delFree.doc.maps.length, 3)
})

test('M01-2 真实浏览器：新建 5×6 与 129×6 地图、重命名保 ID、复制独立、图层排序锁定显隐与刷新读回', async () => {
  await withBrowserSession(async ({ page: p, url, root }) => {
    await p.goto(url)
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存'))

    // 1) 新建 v2 工程
    await p.click('#add')
    await p.waitForSelector('#dialog[open]')
    await p.fill('#title', '多地图工坊')
    await p.check('#newV2')
    await p.click('#form button.primary')
    await p.waitForFunction(() => document.querySelector('#name').value === '多地图工坊' && !document.querySelector('#mapWorkbenchSection').hidden)

    const projId = await p.inputValue('#projects')

    // 2) 新建 5×6 窄图
    await p.click('#v2MapNewBtn')
    await p.waitForSelector('#v2MapCreateDialog[open]')
    await p.fill('#v2MapCreateName', '窄图UI')
    await p.fill('#v2MapCreateLayerName', '地面层')
    await p.fill('#v2MapCreateW', '5')
    await p.fill('#v2MapCreateH', '6')
    await p.click('#v2MapCreateOkBtn')
    await p.waitForFunction(() => !document.querySelector('#v2MapCreateDialog').open)
    assert.match(await p.textContent('#mapDim'), /5 × 6/)

    const narrowId = await p.inputValue('#v2MapSelect')
    assert.ok(narrowId)

    // 3) 新建 129×6 宽图
    await p.click('#v2MapNewBtn')
    await p.waitForSelector('#v2MapCreateDialog[open]')
    await p.fill('#v2MapCreateName', '宽图129UI')
    await p.fill('#v2MapCreateW', '129')
    await p.fill('#v2MapCreateH', '6')
    await p.click('#v2MapCreateOkBtn')
    await p.waitForFunction(() => !document.querySelector('#v2MapCreateDialog').open)
    assert.match(await p.textContent('#mapDim'), /129 × 6/)

    // 4) 切回窄图并重命名（保持不可变 ID 不变）
    await p.selectOption('#v2MapSelect', narrowId)
    assert.match(await p.textContent('#mapDim'), /5 × 6/)
    await p.click('#v2MapRenameBtn')
    await p.waitForSelector('#v2MapRenameDialog[open]')
    await p.fill('#v2MapRenameInput', '窄图改名')
    await p.click('#v2MapRenameOkBtn')
    await p.waitForFunction(() => !document.querySelector('#v2MapRenameDialog').open)
    assert.equal(await p.inputValue('#v2MapSelect'), narrowId, '重命名必须保留原地图不可变 ID')

    // 5) 复制地图并独立修改副本（加层、改名、排序、锁定、隐藏、改尺寸）
    await p.click('#v2MapDupBtn')
    const dupId = await p.inputValue('#v2MapSelect')
    assert.notEqual(dupId, narrowId, '复制地图必须拥有新不可变 ID')
    assert.equal(await p.textContent('#v2MapCount'), '3')

    // 给副本新增一个图层，并对其进行重命名、下移、锁定、隐藏
    await p.click('#v2LayerAddBtn')
    assert.equal(await p.textContent('#v2LayerCount'), '2')

    const topLayerRow = p.locator('#v2LayerList .layer-row').first()
    await topLayerRow.locator('button[data-action="rename"]').click()
    await p.waitForSelector('#v2LayerRenameDialog[open]')
    await p.fill('#v2LayerRenameInput', '副本前景')
    await p.click('#v2LayerRenameOkBtn')
    await p.waitForFunction(() => !document.querySelector('#v2LayerRenameDialog').open)

    // 下移“副本前景”到最底层（index 0），然后锁定与隐藏
    await p.locator('#v2LayerList .layer-row').first().locator('button[data-action="move-down"]').click()
    const bottomLayerRow = p.locator('#v2LayerList .layer-row').last()
    assert.match(await bottomLayerRow.locator('.layer-name').textContent(), /副本前景/)
    await bottomLayerRow.locator('button[data-action="toggle-lock"]').click()
    await bottomLayerRow.locator('button[data-action="toggle-visible"]').click()

    // 将副本尺寸改为 7×6，确认不影响原窄图
    await p.click('#v2MapResizeBtn')
    await p.waitForSelector('#v2MapResizeDialog[open]')
    await p.fill('#mapResizeW', '7')
    await p.fill('#mapResizeH', '6')
    await p.click('#mapResizeApplyBtn')
    await p.waitForFunction(() => !document.querySelector('#v2MapResizeDialog').open)
    assert.match(await p.textContent('#mapDim'), /7 × 6/)

    // 6) 保存并核对磁盘 2.json
    await p.click('#save')
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v2'))

    const savedDoc = JSON.parse(fs.readFileSync(path.join(root, projId, '2.json'), 'utf8'))
    assert.equal(savedDoc.maps.length, 3)
    const origSaved = savedDoc.maps.find(m => m.id === narrowId)
    const wideSaved = savedDoc.maps.find(m => m.name === '宽图129UI')
    const dupSaved = savedDoc.maps.find(m => m.id === dupId)

    assert.equal(origSaved.name, '窄图改名')
    assert.equal(origSaved.width, 5)
    assert.equal(origSaved.height, 6)
    assert.equal(origSaved.layers.length, 1)
    assert.equal(origSaved.layers[0].visible, true)
    assert.equal(origSaved.layers[0].locked, false)

    assert.equal(wideSaved.width, 129)
    assert.equal(wideSaved.height, 6)
    assert.equal(wideSaved.layers[0].cells.length, 774)

    assert.equal(dupSaved.width, 7)
    assert.equal(dupSaved.height, 6)
    assert.equal(dupSaved.layers.length, 2)
    assert.equal(dupSaved.layers[0].name, '副本前景')
    assert.equal(dupSaved.layers[0].locked, true)
    assert.equal(dupSaved.layers[0].visible, false)

    // 7) 刷新页面验证全部多地图与图层状态完整读回
    await p.reload()
    await p.waitForFunction(() => document.querySelectorAll('#projects option').length >= 2)
    if ((await p.inputValue('#projects')) !== projId) {
      await p.selectOption('#projects', projId)
    }
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v2'))
    assert.equal(await p.textContent('#v2MapCount'), '3')
    await p.selectOption('#v2MapSelect', dupId)
    assert.match(await p.textContent('#mapDim'), /7 × 6/)
    assert.equal(await p.textContent('#v2LayerCount'), '2')
  })
})

test('M01-3 真实浏览器：F4 5×6 与 129×6 扩 1 列再缩回零错行 + 隐藏层不删块 + 裁对象阻断/取消/重定位/撤销与引用删图保护', async () => {
  const realProjectsDir = path.join(projectRoot, 'projects')
  const existedBefore = fs.existsSync(realProjectsDir)

  await withBrowserSession(async ({ page: p, url, root }) => {
    const { doc, objects, mapsFixture } = loadF4Fixtures()
    const { id } = await seedV2ProjectOnServer(url, doc, objects)

    await p.goto(url)
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v2'))
    assert.equal(await p.textContent('#v2MapCount'), '4')

    // 1) narrow5x6 (5->6->5)
    await p.selectOption('#v2MapSelect', 'map_narrow_5x6')
    assert.match(await p.textContent('#mapDim'), /5 × 6/)
    await p.click('#v2MapResizeBtn')
    await p.waitForSelector('#v2MapResizeDialog[open]')
    await p.fill('#mapResizeW', '6')
    await p.selectOption('#mapResizeAnchor', 'top-left')
    await p.click('#mapResizeApplyBtn')
    await p.waitForFunction(() => !document.querySelector('#v2MapResizeDialog').open)
    assert.match(await p.textContent('#mapDim'), /6 × 6/)

    await p.click('#v2MapResizeBtn')
    await p.waitForSelector('#v2MapResizeDialog[open]')
    await p.fill('#mapResizeW', '5')
    await p.selectOption('#mapResizeAnchor', 'top-left')
    await p.click('#mapResizeApplyBtn')
    await p.waitForFunction(() => !document.querySelector('#v2MapResizeDialog').open)
    assert.match(await p.textContent('#mapDim'), /5 × 6/)

    // 2) wide129x6 (129->130->129)
    await p.selectOption('#v2MapSelect', 'map_wide_129x6')
    assert.match(await p.textContent('#mapDim'), /129 × 6/)
    await p.click('#v2MapResizeBtn')
    await p.waitForSelector('#v2MapResizeDialog[open]')
    await p.fill('#mapResizeW', '130')
    await p.selectOption('#mapResizeAnchor', 'top-left')
    await p.click('#mapResizeApplyBtn')
    await p.waitForFunction(() => !document.querySelector('#v2MapResizeDialog').open)
    assert.match(await p.textContent('#mapDim'), /130 × 6/)

    await p.click('#v2MapResizeBtn')
    await p.waitForSelector('#v2MapResizeDialog[open]')
    await p.fill('#mapResizeW', '129')
    await p.selectOption('#mapResizeAnchor', 'top-left')
    await p.click('#mapResizeApplyBtn')
    await p.waitForFunction(() => !document.querySelector('#v2MapResizeDialog').open)
    assert.match(await p.textContent('#mapDim'), /129 × 6/)

    // 3) map_ferry：隐藏装饰层并保存 v3，验证隐藏绝不删块
    await p.selectOption('#v2MapSelect', 'map_ferry')
    assert.match(await p.textContent('#mapDim'), /6 × 5/)
    // 顶部行对应 ferry_decor（图层按自下而上存储，列表自上而下显示）
    const decorRow = p.locator('#v2LayerList .layer-row').first()
    assert.match(await decorRow.locator('.layer-name').textContent(), /装饰/)
    await decorRow.locator('button[data-action="toggle-visible"]').click()

    await p.click('#save')
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v3'))
    const v3Disk = JSON.parse(fs.readFileSync(path.join(root, id, '3.json'), 'utf8'))
    assert.deepEqual(
      v3Disk.maps.find(m => m.id === 'map_narrow_5x6').layers[0].cells,
      mapsFixture.narrow5x6.layers[0].cells,
      '浏览器执行 5->6->5 后所有行首尾与图块必须 100% 一致'
    )
    assert.deepEqual(
      v3Disk.maps.find(m => m.id === 'map_wide_129x6').layers[0].cells,
      mapsFixture.wide129x6.layers[0].cells,
      '浏览器执行 129->130->129 后所有行首尾与图块必须 100% 一致'
    )
    const savedDecor = v3Disk.maps.find(m => m.id === 'map_ferry').layers.find(l => l.id === 'ferry_decor')
    assert.equal(savedDecor.visible, false)
    assert.deepEqual(
      savedDecor.cells,
      mapsFixture.linkedMaps[0].layers[1].cells,
      '隐藏装饰层绝不能删掉或清空其图块'
    )

    // 4) 缩图裁对象：先预览阻断并取消，再显式重定位应用、落盘与撤销恢复
    await p.click('#v2MapResizeBtn')
    await p.waitForSelector('#v2MapResizeDialog[open]')
    await p.fill('#mapResizeW', '3')
    await p.fill('#mapResizeH', '3')
    await p.selectOption('#mapResizeAnchor', 'top-left')

    // 未重定位前，重定位框可见且应用按钮必须禁用
    assert.equal(await p.locator('#mapResizeRelocateBox').isVisible(), true)
    assert.equal(await p.locator('#mapResizeApplyBtn').isDisabled(), true, '越界对象未重定位时必须禁止直接应用')
    assert.match(await p.textContent('#mapResizePreview'), /越界对象 1 个/)

    // 点取消 -> 保持 6×5 原状
    await p.click('#mapResizeCancelBtn')
    await p.waitForFunction(() => !document.querySelector('#v2MapResizeDialog').open)
    assert.match(await p.textContent('#mapDim'), /6 × 5/)

    // 重新打开并点“全部吸附到边界内”显式重定位 -> 应用按钮解锁并成功应用
    await p.click('#v2MapResizeBtn')
    await p.waitForSelector('#v2MapResizeDialog[open]')
    await p.fill('#mapResizeW', '3')
    await p.fill('#mapResizeH', '3')
    await p.click('#mapResizeAutoClampBtn')
    assert.equal(await p.locator('#mapResizeApplyBtn').isDisabled(), false)
    await p.click('#mapResizeApplyBtn')
    await p.waitForFunction(() => !document.querySelector('#v2MapResizeDialog').open)
    assert.match(await p.textContent('#mapDim'), /3 × 3/)

    await p.click('#save')
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v4'))
    const v4Disk = JSON.parse(fs.readFileSync(path.join(root, id, '4.json'), 'utf8'))
    const resizedFerry = v4Disk.maps.find(m => m.id === 'map_ferry')
    assert.equal(resizedFerry.width, 3)
    assert.equal(resizedFerry.height, 3)
    const relocatedDoor = resizedFerry.objects.find(o => o.id === 'door_to_indoor')
    assert.ok(relocatedDoor, '门对象不得被静默丢弃')
    assert.ok(relocatedDoor.x >= 0 && relocatedDoor.x < 3 && relocatedDoor.y >= 0 && relocatedDoor.y < 3)

    // 撤销缩图 -> 恢复 6×5 与原门坐标 (3,2)
    await p.click('#undo')
    assert.match(await p.textContent('#mapDim'), /6 × 5/)

    // 5) 试图删除被 map_ferry 门引用的 map_indoor -> 必须拒绝并保留 4 张地图
    await p.selectOption('#v2MapSelect', 'map_indoor')
    await p.click('#v2MapDeleteBtn')
    assert.equal(await p.textContent('#v2MapCount'), '4')
    assert.match(await p.textContent('#status'), /引用/)
  })

  assert.equal(fs.existsSync(realProjectsDir), existedBefore, '测试不得污染真实 projects 目录')
})
