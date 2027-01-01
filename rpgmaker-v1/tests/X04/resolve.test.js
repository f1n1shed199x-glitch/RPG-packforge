import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { withBrowserSession } from '../helpers/browser.js'
import { sample, openMap } from '../map-sample.js'
import { sha256Hex } from '../../src/core/hash.js'
import { validateDocument } from '../../src/core/schema.js'
import { collectAssetReferences, moveAssetToTrash, applyAssetReplacement } from '../../src/core/references.js'
import { mapDependencies } from '../../src/export/maps.js'
import { resolveSheets, saveBindings } from '../../src/io/xnb/resolve.js'

const read = name => fs.readFileSync(new URL('../fixtures/F6_convert/' + name, import.meta.url))
const expected = JSON.parse(read('expected.json')).seasonConflict
const spring = read('season_conflict/spring/outdoors.png')
const summer = read('season_conflict/summer/outdoors.png')

function fixture() {
  const data = sample()
  data.objects = new Map([[data.hash, data.bytes]])
  for (const [id, bytes] of [['spring', spring], ['summer', summer]]) {
    const hash = sha256Hex(bytes)
    assert.equal(hash, expected[id + 'Sha256'])
    data.objects.set(hash, bytes)
    data.doc.assets.push({ id, name: 'outdoors', source: id + '/outdoors.png', tags: [],
      kind: 'tileset', sourceHash: hash, currentHash: hash, width: 16, height: 16 })
  }
  return data
}

function draft() {
  const map = sample().doc.maps[0]
  map.extensions = { tbin: { tileSheets: [{ id: 'a', imageSource: 'outdoors' }, { id: 'b', imageSource: 'Maps/Stone' }] } }
  map.layers[0].extensions = { tbin: { tiles: [{ x: 8, y: 1, kind: 'animated',
    frames: [{ sheetId: 'a', tileIndex: 0 }, { sheetId: 'b', tileIndex: 1 }] }] } }
  return { map }
}

test('X04-1 手选优先，路径精确匹配，季节冲突及动画缺图定位', () => {
  const { doc } = fixture()
  const { map } = draft()
  const rows = resolveSheets(map, doc.assets)
  assert.equal(rows[0].status, 'choose')
  assert.equal(resolveSheets(map, doc.assets.filter(a => a.id !== 'summer'))[0].status, 'choose')
  assert.deepEqual(rows[0].candidates.map(a => a.id), ['spring', 'summer'])
  assert.equal(rows[1].status, 'missing')
  assert.deepEqual(rows[1].locations, [{ layer: '地面', x: 8, y: 1, tileIndex: 1 }])
  assert.throws(() => mapDependencies(saveBindings(doc, { map, source: { path: 'wide.tbin' } }, rows), ['first']), /Maps\/Stone/)
  map.extensions.tbin.tileSheets[0].imageSource = 'spring/outdoors'
  assert.equal(resolveSheets(map, doc.assets)[0].asset.id, 'spring')
  const bound = [{ sheetId: 'a', assetId: 'summer', mode: 'manual' }]
  const again = resolveSheets(map, [...doc.assets, { id: 'stone', source: 'Maps/STONE.png' }], bound)
  assert.equal(again[0].asset.id, 'summer')
  assert.equal(again[1].asset.id, 'stone')
  assert.equal(again[1].mode, 'normalized')
  assert.equal(resolveSheets(map, doc.assets.filter(a => a.id !== 'summer'), bound)[0].status, 'missing')
})

function withSheets() {
  const bytes = read('sample_map.tbin')
  const image = Buffer.from('spring_outdoorsTileSheet')
  const pos = bytes.indexOf(image)
  const source = Buffer.from('outdoors')
  const length = Buffer.alloc(4)
  length.writeInt32LE(source.length)
  const second = Buffer.from(bytes.subarray(66, 161))
  second.write('missing!', 4)
  const updated = Buffer.concat([bytes.subarray(0, pos - 4), length, source,
    bytes.subarray(pos + image.length, 161), second, bytes.subarray(161, 233), Buffer.of(84), length, Buffer.from('missing!'), bytes.subarray(233)])
  updated.writeInt32LE(2, 62)
  return updated
}

test('X04-2 Chrome 同名缩略图、保存重开、补图与手动重绑', async () => {
  await withBrowserSession(async ({ page, url }) => {
    const data = fixture()
    const ui = await openMap(page, url, data)
    const id = await page.inputValue('#projects')
    const readDoc = async () => (await (await fetch(url + '/projects', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, read: true })
    })).json()).data
    await page.click('#scanOpen')
    await page.locator('#scanFiles').setInputFiles({ name: 'map.tbin', buffer: withSheets(), mimeType: 'application/octet-stream' })
    const row = page.locator('.scan-row[data-status=ready],.scan-row[data-status=failed]')
    await row.waitFor()
    assert.equal(await row.getAttribute('data-status'), 'ready', await row.innerText())
    await row.locator('button').click()
    assert.match(await page.innerText('#scanPreview'), /SampleFerryMap.*Back.*1,0.*spring_outdoorsTileSheet/s)
    const choices = page.locator('.sheet-choice')
    assert.equal(await choices.count(), 2)
    await page.waitForFunction(() => Array.from(document.querySelectorAll('.sheet-choice img')).every(img => img.naturalWidth))
    assert.equal(await page.locator('.sheet-choice input:checked').count(), 0)
    await page.locator('.sheet-choice input[value=summer]').check()
    await page.click('#saveBindings')
    assert.equal(await ui.count(), 1)
    await ui.read()
    const saved = await readDoc()
    assert.deepEqual(saved.extensions.xnbDrafts[0].bindings, [{ sheetId: 'outdoors', assetId: 'summer', mode: 'manual' }])
    assert.equal(collectAssetReferences(saved, 'summer').blockingCount, 1)
    assert.equal(moveAssetToTrash(saved, 'summer').ok, false)
    assert.equal(applyAssetReplacement(saved, 'summer', 'spring').code, 'DRAFT_BINDING')
    assert.throws(() => mapDependencies(saved, ['first']), /尚未绑定/)
    const downloads = []
    page.on('download', file => downloads.push(file.suggestedFilename()))
    await page.click('#exportBtn')
    assert.match(await page.innerText('#status'), /尚未绑定/)
    assert.deepEqual(downloads, [])
    const invalid = structuredClone(saved)
    invalid.extensions.xnbDrafts[0].bindings[0].assetId = 'missing'
    assert.equal(validateDocument(invalid).ok, false)
    await page.reload()
    await page.waitForSelector('#v2BrushFrameList button')
    await page.click('#scanOpen')
    await page.click('#savedDrafts button')
    assert.ok(await page.locator('.sheet-choice input[value=summer]').isChecked())
    await page.click('#scanCancel')
    await page.click('#scanOpen')
    await page.locator('#scanFiles').setInputFiles({ name: 'spring_outdoorsTileSheet.png', buffer: spring, mimeType: 'image/png' })
    await page.locator('.scan-row[data-status=ready] button').click()
    await page.click('#scanApply')
    await page.waitForSelector('#scanDialog', { state: 'hidden' })
    await page.click('#scanOpen')
    await page.click('#savedDrafts button')
    assert.equal(await page.locator('.sheet-choice input:checked').count(), 2)
    assert.ok(await page.locator('.sheet-choice input[value=summer]').isChecked())
    await page.click('#saveBindings')
    await page.click('#save')
    await page.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v4'))
    const next = await readDoc()
    assert.equal(next.extensions.xnbDrafts[0].bindings[0].assetId, 'summer')
    assert.equal(next.extensions.xnbDrafts[0].bindings[1].assetId, next.assets.at(-1).id)
    assert.doesNotThrow(() => mapDependencies(next, ['first']))
    await page.click('#scanOpen')
    await page.click('#savedDrafts button')
    await page.locator('.sheet-choice input[value=spring]').check()
    await page.click('#saveBindings')
    await page.click('#save')
    await page.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v5'))
    assert.equal((await readDoc()).extensions.xnbDrafts[0].bindings[0].assetId, 'spring')
    await page.click('#scanOpen')
    await page.click('#savedDrafts button')
    await page.getByRole('button', { name: '移除草稿（可撤销）' }).click()
    await page.click('#undo')
    await page.click('#scanOpen')
    assert.equal(await page.locator('#savedDrafts button').count(), 1)
  })
})