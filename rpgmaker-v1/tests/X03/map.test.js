import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { withBrowserSession } from '../helpers/browser.js'
import { openMap, sample } from '../map-sample.js'
import { createEmptyDocumentV2, validateDocument } from '../../src/core/schema.js'
import { sha256Hex } from '../../src/core/hash.js'

const read = name => fs.readFileSync(new URL('../fixtures/F6_convert/' + name, import.meta.url))
const f6 = JSON.parse(read('expected.json')).tbinMap
const raw = read('sample_map.tbin')
const wrapped = read('sample_map_wrapped.xnb')

function wideMap() {
  const int = n => { const b = Buffer.alloc(4); b.writeInt32LE(n); return b }
  const str = s => Buffer.concat([int(Buffer.byteLength(s)), Buffer.from(s)])
  const props = (...pairs) => Buffer.concat([int(pairs.length), ...pairs.flatMap(([key, value]) =>
    [str(key), Buffer.of(3), str(value)])])
  const tile = (index, blend, properties) => Buffer.concat([Buffer.of(83), int(index), Buffer.of(blend), properties])
  const empty = count => Buffer.concat([Buffer.of(78), int(count)])
  const layer = (id, width) => Buffer.concat([str(id), Buffer.of(1), str('层说明'), int(width), int(2),
    int(16), int(16), props(['Custom', '独立属性'])])
  return Buffer.concat([Buffer.from('tBIN10'), str('Wide'), str('地图说明'),
    props(['Warp', '128 1 Town 7 5'], ['CustomThing', '保留']), int(1),
    str('Sheet'), str('图集说明'), str('Maps/Spring'), int(4), int(4), int(16), int(16),
    int(0), int(0), int(0), int(0), props(['@TileIndex@1@Water', 'T']), int(2),
    layer('Back', 129), empty(128), tile(1, 1, props(['Extra', 'X'])), empty(128),
    Buffer.of(65), int(32), int(2), tile(2, 0, props(['Frame', 'A'])),
    tile(3, 1, props(['Frame', 'B'])), props(['Loop', 'yes']),
    layer('Buildings', 2), empty(2), empty(1), tile(4, 0, props(['Action', 'Warp 3 4 Shop']))])
}

function wrap(bytes) {
  const header = Buffer.from(wrapped.subarray(0, wrapped.length - raw.length))
  header.writeUInt32LE(header.length + bytes.length, 6)
  header.writeUInt32LE(bytes.length, header.length - 4)
  return Buffer.concat([header, bytes])
}

async function scan(page, name, bytes) {
  await page.click('#scanOpen')
  await page.locator('#scanFiles').setInputFiles({ name, buffer: bytes, mimeType: 'application/octet-stream' })
  const row = page.locator('.scan-row[data-status=ready],.scan-row[data-status=failed]')
  await row.waitFor()
  return row
}

async function readDraft(page, name, bytes) {
  const row = await scan(page, name, bytes)
  assert.equal(await row.getAttribute('data-status'), 'ready', await row.innerText())
  await row.locator('button').click()
  assert.ok(await page.locator('#scanApply').isDisabled())
  const pending = page.waitForEvent('download')
  await page.click('#scanMapDownload')
  const file = await pending
  assert.equal(await file.failure(), null)
  const draft = JSON.parse(fs.readFileSync(await file.path(), 'utf8'))
  await page.click('#scanCancel')
  assert.deepEqual(Buffer.from(draft.source.base64, 'base64'), bytes)
  assert.equal(draft.source.sha256, sha256Hex(bytes))
  assert.equal(draft.source.path, name)
  const doc = createEmptyDocumentV2()
  doc.maps.push(draft.map)
  assert.deepEqual(validateDocument(doc).issues, [])
  return draft
}

test('X03-1 F6 两种容器等价，Chrome 草稿读回与原始字节核对', async () => {
  await withBrowserSession(async ({ page, url }) => {
    const ui = await openMap(page, url, sample())
    const a = await readDraft(page, 'sample.tbin', raw)
    const b = await readDraft(page, 'sample.xnb', wrapped)
    assert.equal(a.source.sha256, f6.rawTbinSha256)
    assert.equal(b.source.sha256, f6.wrappedXnbSha256)
    assert.equal(a.source.container, 'tbin')
    assert.equal(b.source.container, 'xnb')
    assert.deepEqual(a.map, b.map)
    const { map } = a
    assert.deepEqual([map.name, map.width, map.height, map.tileWidth, map.tileHeight],
      [f6.id, f6.width, f6.height, f6.tileWidth, f6.tileHeight])
    assert.equal(map.extensions.tbin.tileSheets[0].imageSource, f6.tileSheetImageSource)
    const layer = map.layers[0]
    assert.equal(layer.name, f6.layerId)
    assert.deepEqual(layer.extensions.tbin.tiles.map(t => ({ x: t.x, y: t.y, tileIndex: t.tileIndex })), f6.staticTiles)
    assert.equal(await ui.count(), 0)
  })
})

test('X03-2 宽 129、不同层宽、动画、未知属性和两类传送', async () => {
  await withBrowserSession(async ({ page, url }) => {
    await openMap(page, url, sample())
    const bytes = wideMap()
    const { map } = await readDraft(page, 'wide.tbin', bytes)
    assert.deepEqual((await readDraft(page, 'wide.xnb', wrap(bytes))).map, map)
    assert.deepEqual([map.width, map.height], [129, 2])
    const meta = map.extensions.tbin
    assert.equal(meta.description, '地图说明')
    assert.equal(meta.properties.CustomThing, '保留')
    assert.equal(meta.tileSheets[0].tileIndexProps[1].Water, 'T')
    const [back, buildings] = map.layers
    assert.equal(back.cells.length, 258)
    assert.equal(buildings.cells.length, 258)
    assert.equal(buildings.extensions.tbin.width, 2)
    assert.equal(back.extensions.tbin.properties.Custom, '独立属性')
    const [tile, animation] = back.extensions.tbin.tiles
    assert.deepEqual(tile, { x: 128, y: 0, kind: 'static', sheetId: 'Sheet', tileIndex: 1, blendMode: 1, props: { Extra: 'X' } })
    assert.deepEqual(animation, { x: 128, y: 1, kind: 'animated', frameInterval: 32, props: { Loop: 'yes' },
      frames: [{ sheetId: 'Sheet', tileIndex: 2, blendMode: 0, props: { Frame: 'A' } },
        { sheetId: 'Sheet', tileIndex: 3, blendMode: 1, props: { Frame: 'B' } }] })
    assert.deepEqual(meta.warps.map(w => [w.trigger, w.rawX, w.rawY, w.targetMap, w.targetX, w.targetY]),
      [['step', 128, 1, 'Town', 7, 5], ['door', 1, 1, 'Shop', 3, 4]])
    assert.equal(meta.actionSpots[0].rawAction, 'Warp 3 4 Shop')
    assert.equal(buildings.extensions.tbin.tiles[0].y, 1)
  })
})

test('X03-4 无地图名与未知尾部，跨文件名保留原始容器', async () => {
  const bytes = Buffer.concat([raw.subarray(0, 6), Buffer.alloc(4), raw.subarray(24), Buffer.of(0xff, 42)])
  await withBrowserSession(async ({ page, url }) => {
    await openMap(page, url, sample())
    const { map } = await readDraft(page, 'first.tbin', bytes)
    const other = await readDraft(page, 'second.xnb', wrap(bytes))
    assert.deepEqual(map, other.map)
    assert.equal(map.extensions.tbin.id, '')
    assert.equal(map.extensions.tbin.trailingBytes, 2)
  })
})

test('X03-3 截断定位、空格越界、容器截断与未知标记', async () => {
  await withBrowserSession(async ({ page, url }) => {
    await openMap(page, url, sample())
    const invalid = Buffer.from(raw)
    invalid.writeInt32LE(4, invalid.length - 4)
    const unknown = Buffer.from(raw)
    unknown[unknown.length - 5] = 0x7f
    const cut = raw.subarray(0, raw.length - 2)
    for (const [name, bytes, message] of [['cut.tbin', cut, /偏移.*\d+/], ['cut.xnb', wrap(cut), /偏移.*\d+/],
      ['bad.tbin', invalid, /Back.*越界/], ['unknown.tbin', unknown, /Back.*0,2/],
      ['broken.xnb', wrapped.subarray(0, -1), /截断/]]) {
      const row = await scan(page, name, bytes)
      assert.equal(await row.getAttribute('data-status'), 'failed')
      assert.match(await row.innerText(), message)
      await page.click('#scanCancel')
    }
  })
})