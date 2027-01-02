import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import JSZip from 'jszip'
import { readTiledMap, appendTiledMap } from '../../src/io/tiled-read.js'
import { buildTiledPlan, createTiledZip } from '../../src/io/tiled-write.js'
import { buildAssetReleasePackPlan, createAssetReleaseZip } from '../../src/export/assets.js'
import { migrateV1 } from '../../src/core/migrate.js'
import { createEmptyDocumentV2 } from '../../src/core/schema.js'
import { sha256Hex } from '../../src/core/hash.js'
import { decodePngToRgba } from '../../src/pixel/document.js'
import { readAndVerifyPack } from '../../tools/read-pack.js'
import { openMap, sample } from '../map-sample.js'
import { withBrowserSession, makeSyntheticPngBuffer } from '../helpers/browser.js'

const root = new URL('../fixtures/', import.meta.url)
const source = 'F5_tiled/ortho_two_tilesets.tmj'
const corners = [[255, 0, 0, 255], [0, 255, 0, 255], [0, 0, 255, 255], [255, 255, 0, 255]]

async function fixture() {
  const files = new Map([source, 'F5_tiled/tileset_a.tsj', 'F5_tiled/tileset_b.tsj',
    'F1_assets/dir_a/草地.png', 'F1_assets/dir_b/草地.png'].map(name => [name, fs.readFileSync(new URL(name, root))]))
  const pixels = new Uint8Array(16 * 16 * 4)
  for (let y = 0; y < 16; y++) {
    for (let x = 0; x < 16; x++) {
      const color = corners[(y % 8 >= 4 ? 2 : 0) + (x % 8 >= 4 ? 1 : 0)]
      pixels.set(color, (y * 16 + x) * 4)
    }
  }
  files.set('F1_assets/dir_a/草地.png', makeSyntheticPngBuffer(16, 16, pixels))
  const input = JSON.parse(files.get(source))
  input.properties = [{ name: 'weather', type: 'string', value: 'rain' }]
  input.layers[0].properties = [{ name: 'custom', type: 'int', value: 17 }]
  input.layers[1].objects[0].properties = [{ name: 'note', type: 'string', value: '入口' }]
  files.set(source, Buffer.from(JSON.stringify(input)))
  const imported = await readTiledMap(files, source)
  const doc = appendTiledMap(createEmptyDocumentV2('地图测试'), imported)
  const map = doc.maps[0]
  map.id = 'map1'
  map.collision[0] = 1
  doc.assets[0].frames[0].solid = true
  map.collision[1] = 0
  const bytes = new Map(doc.assets.map(a => [a.id, imported.objects.get(a.currentHash)]))
  return { doc, map, bytes, objects: imported.objects, input }
}

function temporary(t) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-m08-'))
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }))
  return folder
}

test('M08-1 TMJ 与关联 TSJ/PNG 读回、稳定 GID、对象及属性', async () => {
  const { doc, map, bytes, input } = await fixture()
  const plan = buildTiledPlan(doc, map.id, bytes)
  assert.deepEqual(plan.filesMap, buildTiledPlan(doc, map.id, bytes).filesMap)
  const archive = await JSZip.loadAsync(await createTiledZip(plan, JSZip))
  const files = new Map()
  for (const [name, entry] of Object.entries(archive.files)) {
    if (!entry.dir) files.set(name, await entry.async('uint8array'))
  }
  const tmj = [...files.keys()].find(name => name.endsWith('.tmj'))
  const output = JSON.parse(Buffer.from(files.get(tmj)))
  assert.deepEqual(output.layers[0].data, input.layers[0].data)
  assert.deepEqual(output.tilesets.map(s => s.firstgid), [1, 101])
  assert.equal(output.properties.find(p => p.name === 'weather').value, 'rain')
  assert.equal(output.layers[0].properties.find(p => p.name === 'custom').value, 17)
  assert.equal(output.layers[1].objects[0].properties.find(p => p.name === 'note').value, '入口')
  for (const ref of output.tilesets) {
    const set = JSON.parse(Buffer.from(files.get(ref.source)))
    assert.ok(files.has('tilesets/' + set.image))
    assert.deepEqual([set.columns, set.tilewidth, set.tileheight], [2, 8, 8])
  }
  const reloaded = await readTiledMap(files, tmj)
  assert.deepEqual(reloaded.map.collision, [1, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1])
  assert.deepEqual(reloaded.map.objects.map(o => [o.x, o.y]), [[2, 1]])
  const rects = a => a.frames.map(f => [f.x, f.y, f.w, f.h])
  assert.deepEqual(reloaded.assets.map(rects), doc.assets.map(rects))
  assert.deepEqual(reloaded.assets.map(a => a.currentHash), doc.assets.map(a => a.currentHash))
  assert.throws(() => buildTiledPlan(doc, map.id, new Map()), /缺少图集/)
})

async function resource(data) {
  const plan = await buildAssetReleasePackPlan(data.doc, data.bytes, { selectedMapIds: [data.map.id] })
  assert.equal(plan.ok, true)
  const packed = await createAssetReleaseZip(plan, JSZip)
  assert.equal(packed.ok, true)
  return { plan, zip: packed.zipBytes }
}

test('M08-2 独立 CLI 渲染 F5 四色角标，核对八种变换与碰撞', async t => {
  const data = await fixture()
  const { plan, zip } = await resource(data)
  const folder = temporary(t)
  const input = path.join(folder, 'maps.zip')
  const out = path.join(folder, 'out')
  fs.writeFileSync(input, zip)
  const readPackCli = fileURLToPath(new URL('../../tools/read-pack.js', import.meta.url))
  const result = spawnSync(process.execPath, [readPackCli, input, '--out', out, '--render', '--json'], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  const report = JSON.parse(result.stdout)
  assert.equal(report.counts.maps, 1)
  const map = JSON.parse(fs.readFileSync(path.join(out, report.maps[0].file)))
  assert.deepEqual(map.collision, [1, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1])
  assert.equal(map.objects[0].x, 2)
  assert.equal(map.objects[0].y, 1)
  assert.equal(JSON.stringify(map).includes('extensions'), false)
  assert.equal(plan.manifest.files.some(f => f.path.includes('rendered')), false)
  const image = await decodePngToRgba(fs.readFileSync(path.join(out, report.maps[0].renderedFile)))
  assert.deepEqual([image.width, image.height], [64, 48])
  const pixel = (x, y) => [...image.pixels.slice((y * 64 + x) * 4, (y * 64 + x) * 4 + 4)]
  assert.deepEqual(pixel(0, 0), [0, 0, 0, 0])
  const order = [[0, 1, 2, 3], [1, 0, 3, 2], [2, 3, 0, 1], [0, 2, 1, 3],
    [3, 2, 1, 0], [2, 0, 3, 1], [1, 3, 0, 2], [3, 1, 2, 0]]
  for (const [i, expected] of order.entries()) {
    const x = i % 4 * 16, y = (1 + Math.floor(i / 4)) * 16
    assert.deepEqual([pixel(x, y), pixel(x + 15, y), pixel(x, y + 15), pixel(x + 15, y + 15)],
      expected.map(j => corners[j]))
  }
})

test('M08-3 循环门依赖、空地图、缺帧与非法碰撞拒绝解包', async t => {
  const data = await fixture()
  const second = structuredClone(sample().doc.maps[0])
  data.doc.maps.push(second)
  second.objects.push({ id: 'back', kind: 'door', x: 2, y: 2, targetMapId: data.map.id, targetX: 1, targetY: 0 })
  data.map.objects.push({ id: 'out', kind: 'door', x: 1, y: 0, targetMapId: second.id, targetX: 1, targetY: 0 })
  const { plan, zip } = await resource(data)
  assert.equal((await readAndVerifyPack(zip)).counts.maps, 2)
  assert.equal([...buildTiledPlan(data.doc, data.map.id, data.bytes).filesMap.keys()].filter(s => s.endsWith('.tmj')).length, 2)
  const folder = temporary(t)
  for (const damage of [m => { m.layers[0].cells[1].frameId = 'missing' }, m => { m.collision[0] = null }]) {
    const files = new Map(plan.filesMap)
    const manifest = structuredClone(plan.manifest)
    const entry = manifest.files.find(f => f.path === 'maps/map1.json')
    const map = JSON.parse(Buffer.from(files.get(entry.path)))
    damage(map)
    const body = Buffer.from(JSON.stringify(map))
    entry.size = body.length
    entry.sha256 = sha256Hex(body)
    files.set(entry.path, body)
    files.set('manifest.json', Buffer.from(JSON.stringify(manifest)))
    const corrupted = await createAssetReleaseZip({ ...plan, filesMap: files }, JSZip)
    const outDir = path.join(folder, 'invalid')
    await assert.rejects(readAndVerifyPack(corrupted.zipBytes, { outDir }), /瓦片引用|碰撞/)
    assert.equal(fs.existsSync(outDir), false)
  }
  const empty = sample()
  empty.doc.assets = []
  const blank = await resource({ doc: empty.doc, map: empty.doc.maps[0], bytes: new Map() })
  assert.equal((await readAndVerifyPack(blank.zip)).counts.assets, 0)
})

test('M08-4 Chrome 两个真实下载入口及独立读回', async () => {
  await withBrowserSession(async ({ page, url }) => {
    const data = await fixture()
    const ui = await openMap(page, url, data)
    await page.click('#mapExportMenu summary')
    async function get(button) {
      const [download] = await Promise.all([page.waitForEvent('download'), page.click(button)])
      return fs.readFileSync(await download.path())
    }
    const archive = await JSZip.loadAsync(await get('#tiledExport'))
    const tmj = Object.keys(archive.files).find(name => name.endsWith('.tmj'))
    const map = JSON.parse(await archive.file(tmj).async('string'))
    assert.deepEqual(map.layers[0].data, data.input.layers[0].data)
    const report = await readAndVerifyPack(await get('#mapPackExport'))
    assert.equal(report.counts.maps, 1)
    assert.equal(report.counts.assets, 2)
    assert.equal(await ui.count(), 0)
  })
})

test('M08-5 旧版迁移地图、人物精灵依赖与公开字段限制', async () => {
  const old = JSON.parse(fs.readFileSync(new URL('F0_prototype/v1-demo-ferry.json', root)))
  const migrated = migrateV1(old)
  assert.equal(migrated.ok, true)
  const doc = migrated.document
  const map = doc.maps[0]
  doc.characters[0].hiddenSecret = 'private-canary'
  const bytes = new Map(doc.assets.map(a => [a.id, migrated.objects.get(a.currentHash)]))
  const plan = buildTiledPlan(doc, map.id, bytes)
  const tmj = [...plan.filesMap.keys()].find(k => k.endsWith('.tmj'))
  const output = JSON.parse(Buffer.from(plan.filesMap.get(tmj)))
  assert.equal(output.layers[1].objects.length, 2)
  assert.deepEqual(JSON.parse(output.properties.find(p => p.name === 'packforge.collision').value), map.collision)
  const { plan: released, zip } = await resource({ doc, map, bytes })
  const report = await readAndVerifyPack(zip)
  assert.equal(report.counts.characters, 1)
  assert.equal(report.counts.assets, 2)
  assert.equal(report.maps[0].blockedCount, map.collision.filter(Boolean).length)
  for (const [name, body] of released.filesMap) {
    if (name.endsWith('.json')) assert.equal(Buffer.from(body).toString().includes('private-canary'), false)
  }
  const index = JSON.parse(Buffer.from(released.filesMap.get('characters/index.json')))
  assert.deepEqual(Object.keys(index[0]), ['id', 'name', 'spriteId'])
})