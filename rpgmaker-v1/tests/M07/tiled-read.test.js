import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join, dirname } from 'node:path'
import { withBrowserSession, makeSyntheticPngBuffer } from '../helpers/browser.js'
import { openMap, sample } from '../map-sample.js'
import { readTiledMap, appendTiledMap, resolveTiledPath, indexTiledFiles } from '../../src/io/tiled-read.js'

const root = new URL('../fixtures/', import.meta.url)
const path = 'F5_tiled/ortho_two_tilesets.tmj'
const expected = JSON.parse(fs.readFileSync(new URL('F5_tiled/expected.json', root)))
const files = new Map([
  path, 'F5_tiled/tileset_a.tsj', 'F5_tiled/tileset_b.tsj',
  'F1_assets/dir_a/草地.png', 'F1_assets/dir_b/草地.png',
  ...expected.faults.map(name => 'F5_tiled/' + name)
].map(name => [name, fs.readFileSync(new URL(name, root))]))

function variant(edit) {
  const data = JSON.parse(files.get(path))
  edit(data)
  return new Map(files).set(path, Buffer.from(JSON.stringify(data)))
}

test('M07-1 F5 原始数组、多图集、全部标志和对象坐标', async () => {
  const plan = await readTiledMap(files, path)
  const { map, assets, objects } = plan
  assert.equal(assets.length, 2)
  assert.notEqual(assets[0].sourceHash, assets[1].sourceHash)
  assert.deepEqual(map.extensions.tiled.tilesets.map(s => s.firstgid), [1, 101])
  for (const asset of assets) assert.deepEqual(objects.get(asset.sourceHash), files.get(asset.source))
  for (const entry of expected.cells) {
    const cell = map.layers[0].cells[entry.index]
    if (entry.empty) {
      assert.equal(cell, null)
      continue
    }
    assert.equal(cell.assetId, assets.find(a => a.name === entry.tileset).id)
    assert.equal(cell.frameId, 'frame_' + entry.localId)
    assert.deepEqual([cell.h, cell.v, cell.d], [entry.h, entry.v, entry.d])
  }
  assert.deepEqual(map.objects.map(o => [o.kind, o.x, o.y]), [['spawn', 2, 1]])
  const { doc } = sample()
  const original = structuredClone(doc)
  const next = appendTiledMap(doc, plan)
  assert.deepEqual(doc, original)
  assert.equal(next.maps.length, 2)
  assert.deepEqual(next.maps[1], map)
})

test('M07-2 失败路径、相对路径限制、未知标记和超界 GID', async () => {
  for (const fault of expected.faults) await assert.rejects(readTiledMap(files, 'F5_tiled/' + fault))
  const faults = [
    [m => { m.infinite = true; m.layers[0].chunks = [] }, /无限/],
    [m => { m.layers[0].compression = 'unknown' }, /压缩/],
    [m => { m.layers[0].encoding = 'base64' }, /压缩/],
    [m => { m.layers[0].data[3] = 5 }, /GID/],
    [m => { m.layers[0].data[3] = -1 }, /整数/],
    [m => { m.layers[0].data[3] = 4294967296 }, /整数/],
    [m => { m.layers[0].data[3] = 0x80000000 }, /GID/],
    [m => { m.layers[1].objects = [{}] }, /空对象/],
    [m => { m.layers[1].objects[0].x = 64 }, /超出地图/],
    [m => { m.tilesets[1].firstgid = 2 }, /重叠/],
    [m => { m.tilesets[1].source = '../../missing.tsj' }, /超出所选目录/],
    [m => { m.tilesets[1].source = 'https://example.org/a.tsj' }, /相对路径/],
    [m => { m.orientation = 'isometric' }, /正交/]
  ]
  for (const [edit, regex] of faults) await assert.rejects(readTiledMap(variant(edit), path), regex)
  assert.throws(() => indexTiledFiles([{ name: 'same.png' }, { name: 'same.png' }]), /路径重复/)
  assert.equal(resolveTiledPath(path, '..\\F1_assets\\dir_a\\草地.png'), 'F1_assets/dir_a/草地.png')
  const plan = await readTiledMap(variant(m => { m.layers[0].data[3] = 0x10000001 }), path)
  assert.equal(plan.map.layers[0].cells[3].frameId, 'frame_0')
  assert.ok(plan.warnings.some(w => w.includes('29')))
})

test('M07-3 内嵌图集、非方形格、像素偏移与属性保留', async () => {
  const input = variant(m => {
    m.tilewidth = 20
    m.tileheight = 12
    m.properties = [{ name: 'weather', type: 'string', value: 'fog' }]
    m.layers[0].properties = [{ name: 'occludes', type: 'bool', value: true }]
    m.layers[1].objects[0].x = 27
    m.layers[1].objects[0].y = 15
    m.layers[1].objects[0].properties = [{ name: 'note', type: 'string', value: '门口' }]
    m.tilesets[0] = { ...JSON.parse(files.get('F5_tiled/tileset_a.tsj')), firstgid: 1,
      tiles: [{ id: 0, properties: [{ name: 'solid', type: 'bool', value: true }] }] }
  })
  const { map, assets } = await readTiledMap(input, path)
  assert.equal(assets[0].frames[0].solid, true)
  assert.equal(map.layers[0].occludes, true)
  assert.equal(map.extensions.tiled.metadata.properties[0].value, 'fog')
  const obj = map.objects[0]
  assert.deepEqual([obj.x, obj.y, obj.offsetX, obj.offsetY], [1, 1, 7, 3])
  assert.equal(obj.extensions.tiled.object.properties[0].value, '门口')
})

async function selectFiles(page, input) {
  await page.locator('#tiledFiles').setInputFiles([...input].map(([file, buffer]) => ({
    name: file.split('/').at(-1), mimeType: file.endsWith('.png') ? 'image/png' : 'application/json', buffer
  })))
}

function flat(input = files) {
  const set = new Map()
  for (const name of ['tileset_a.tsj', 'tileset_b.tsj']) {
    const tsj = JSON.parse(input.get('F5_tiled/' + name))
    const png = tsj.image.slice(3)
    tsj.image = name[8] + '.png'
    set.set(name, Buffer.from(JSON.stringify(tsj)))
    set.set(tsj.image, input.get(png))
  }
  set.set('map.tmj', input.get(path))
  return set
}

test('M07-4 Chrome 导入失败及取消零写入，确认后保存重开并核对源字节', async () => {
  await withBrowserSession(async ({ page, url }) => {
    const data = sample()
    const ui = await openMap(page, url, data)
    const id = await page.inputValue('#projects')
    await page.click('#tiledOpen')
    for (const fault of expected.faults) {
      await selectFiles(page, new Map([[fault, files.get('F5_tiled/' + fault)]]))
      await page.waitForFunction(() => document.querySelector('#tiledPreview').textContent.includes('预检失败'))
      assert.equal(await page.isDisabled('#tiledApply'), true)
      assert.equal(await ui.count(), 0)
    }
    await selectFiles(page, flat())
    await page.waitForFunction(() => !document.querySelector('#tiledApply').disabled)
    await page.click('#tiledCancel')
    assert.equal(await ui.count(), 0)
    assert.equal(await page.locator('#v2MapSelect option').count(), 1)
    await page.click('#tiledOpen')
    await selectFiles(page, flat())
    await page.click('#tiledApply')
    await page.waitForSelector('#tiledDialog', { state: 'hidden' })
    assert.equal(await ui.count(), 1)
    assert.equal(await page.locator('#v2MapSelect option').count(), 2)
    await page.click('#undo')
    assert.equal(await page.locator('#v2MapSelect option').count(), 1)
    await page.click('#redo')
    await ui.read()
    await page.reload()
    await page.waitForFunction(() => document.querySelectorAll('#v2MapSelect option').length === 2)
    const res = await fetch(url + '/projects', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, read: true })
    })
    const doc = (await res.json()).data
    const map = doc.maps[1]
    assert.equal(map.layers[0].cells[0], null)
    assert.equal(map.layers[0].cells[5].h, true)
    assert.equal(map.objects[0].x, 2)
    assert.equal(map.objects[0].y, 1)
    for (const asset of doc.assets.slice(1)) {
      const bytes = await fetch(url + '/projects/' + id + '/objects/' + asset.sourceHash)
      assert.deepEqual(Buffer.from(await bytes.arrayBuffer()), flat().get(asset.source))
    }
  })
})

test('M07-5 Chrome 选择共同父目录，原始 F5 相对路径、同名 PNG 与八种变换像素', async () => {
  await withBrowserSession(async ({ page, url, root }) => {
    const data = sample()
    await openMap(page, url, data)
    const folder = join(root, 'bundle')
    const corners = [[255, 0, 0, 255], [0, 255, 0, 255], [0, 0, 255, 255], [255, 255, 0, 255]]
    const pixels = new Uint8Array(16 * 16 * 4)
    for (let y = 0; y < 16; y++) {
      for (let x = 0; x < 16; x++) pixels.set(corners[(y % 8 >= 4 ? 2 : 0) + (x % 8 >= 4 ? 1 : 0)], (y * 16 + x) * 4)
    }
    for (const [name, bytes] of files) {
      const target = join(folder, name)
      fs.mkdirSync(dirname(target), { recursive: true })
      fs.writeFileSync(target, name === 'F1_assets/dir_a/草地.png' ? makeSyntheticPngBuffer(16, 16, pixels) : bytes)
    }
    await page.click('#tiledOpen')
    await page.locator('#tiledFolder').setInputFiles(folder)
    await page.selectOption('#tiledMapFile', 'bundle/' + path)
    await page.waitForFunction(() => !document.querySelector('#tiledApply').disabled)
    assert.match(await page.textContent('#tiledPreview'), /dir_a\/草地.png/)
    assert.match(await page.textContent('#tiledPreview'), /dir_b\/草地.png/)
    await page.click('#tiledApply')
    await page.waitForSelector('#tiledDialog', { state: 'hidden' })
    await page.waitForFunction(() => document.querySelector('#map').dataset.assetsReady === 'true')
    await page.uncheck('#grid')
    const result = await page.locator('#map').evaluate(canvas => {
      const { vpPanX, vpPanY, vpZoom, vpDpr } = canvas.dataset
      const ctx = canvas.getContext('2d')
      const pixel = (x, y) => [...ctx.getImageData(
        Math.floor((Number(vpPanX) + x * 16 * Number(vpZoom)) * Number(vpDpr)),
        Math.floor((Number(vpPanY) + y * 16 * Number(vpZoom)) * Number(vpDpr)), 1, 1
      ).data]
      return Array.from({ length: 8 }, (_, i) => {
        const x = i % 4, y = 1 + Math.floor(i / 4)
        return [[0.15, 0.15], [0.85, 0.15], [0.15, 0.85], [0.85, 0.85]].map(([dx, dy]) => pixel(x + dx, y + dy))
      })
    })
    const order = [[0, 1, 2, 3], [1, 0, 3, 2], [2, 3, 0, 1], [0, 2, 1, 3],
      [3, 2, 1, 0], [2, 0, 3, 1], [1, 3, 0, 2], [3, 1, 2, 0]]
    assert.deepEqual(result, order.map(row => row.map(index => corners[index])))
  })
})

test('M07-6 上传失败不写入文档，取消迟到的上传后切工程不串图', async () => {
  await withBrowserSession(async ({ page, url }) => {
    const data = sample()
    const ui = await openMap(page, url, data)
    const originalId = await page.inputValue('#projects')
    const create = await fetch(url + '/projects', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rev: 0, data: { ...data.doc, name: '另一个工程', assets: [] } })
    })
    const other = await create.json()
    await page.reload()
    await page.waitForFunction(() => document.querySelectorAll('#projects option').length === 2)
    await page.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存'))
    if (await page.inputValue('#projects') !== originalId) await page.selectOption('#projects', originalId)
    await page.waitForSelector('#v2BrushFrameList button')
    const routePattern = '**/projects/*/objects/*'
    await page.route(routePattern, route => route.request().method() === 'PUT'
      ? route.fulfill({ status: 500, body: 'failed' }) : route.continue())
    await page.click('#tiledOpen')
    await selectFiles(page, flat())
    await page.click('#tiledApply')
    await page.waitForFunction(() => document.querySelector('#tiledPreview').textContent.includes('导入失败'))
    assert.equal(await ui.count(), 0)
    await page.unroute(routePattern)
    let release
    const paused = new Promise(resolve => { release = resolve })
    await page.route(routePattern, async route => {
      if (route.request().method() === 'PUT') await paused
      await route.continue()
    })
    const upload = page.waitForRequest(req => req.method() === 'PUT')
    await page.click('#tiledApply')
    await upload
    await page.click('#tiledCancel')
    await page.selectOption('#projects', other.id)
    release()
    await page.waitForFunction(id => document.querySelector('#map').dataset.cacheKeys?.includes(id), other.id)
    await page.waitForLoadState('networkidle')
    assert.equal(await ui.count(), 0)
    assert.equal(await page.locator('#v2MapSelect option').count(), 1)
    assert.equal(await page.locator('#assetList .asset-item').count(), 0)
  })
})