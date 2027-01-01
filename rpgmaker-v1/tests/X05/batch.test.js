import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { withBrowserSession } from '../helpers/browser.js'
import { openMap, sample } from '../map-sample.js'
import { sha256Hex } from '../../src/core/hash.js'
import { readAndVerifyPack } from '../../tools/read-pack.js'
import { decodePngToRgba } from '../../src/pixel/document.js'

const read = name => fs.readFileSync(new URL('../fixtures/F6_convert/' + name, import.meta.url))
const texture = read('texture_corners_5x5.xnb')
const map = read('sample_map_wrapped.xnb')
const name = 'spring_outdoorsTileSheet.xnb'
const atlas = Buffer.alloc(85 + 64 * 64 * 4)
texture.copy(atlas, 0, 0, 85)
atlas.writeUInt32LE(atlas.length, 6)
atlas.writeUInt32LE(64, 69)
atlas.writeUInt32LE(64, 73)
atlas.writeUInt32LE(64 * 64 * 4, 81)
atlas.fill(Buffer.of(20, 30, 40, 255), 85)
const input = (name, buffer) => ({ name, buffer, mimeType: 'application/octet-stream' })

async function plan(page, files) {
  await page.click('#scanOpen')
  await page.locator('#scanFiles').setInputFiles(files)
  await page.waitForFunction(count => document.querySelectorAll('.scan-row[data-status=ready],.scan-row[data-status=failed]').length === count, files.length)
  await page.click('#scanBatch')
  await page.waitForSelector('#batchReport strong')
  return page.locator('#batchReport')
}

async function readDoc(page, url) {
  const id = await page.inputValue('#projects')
  const res = await fetch(url + '/projects', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id, read: true }) })
  return res.json()
}

test('X05-1 整批转换、精修、落笔、保存重开及独立包读回', async () => {
  await withBrowserSession(async ({ page, url, root }) => {
    const ui = await openMap(page, url, sample())
    const files = [input('map.xnb', map), input(name, atlas), input('bad.xnb', Buffer.of(0))]
    const report = await plan(page, files)
    assert.match(await report.innerText(), /新建 · 2.*跳过 · 1/s)
    await page.click('#batchCommit')
    await page.waitForSelector('#scanDialog', { state: 'hidden' })
    assert.equal(await ui.count(), 1)
    await page.click('#scanOpen')
    await page.click('#savedDrafts summary')
    await page.getByRole('button', { name: '精修素材' }).click()
    await page.waitForSelector('#pixel[open]')
    const box = await page.locator('#pad').boundingBox()
    await page.fill('#color', '#ff0000')
    await page.mouse.click(box.x + box.width / 128, box.y + box.height / 128)
    await page.click('#pxReplaceBtn')
    await page.click('#pxReplaceConfirmOk')
    await page.waitForSelector('#pixel', { state: 'hidden' })
    await page.click('#scanOpen')
    await page.click('#savedDrafts summary')
    await page.getByRole('button', { name: '定位地图' }).click()
    const option = page.locator('#v2BrushAssetSelect option').filter({ hasText: 'spring_outdoorsTileSheet' })
    await page.locator('#v2BrushAssetSelect').selectOption(await option.getAttribute('value'))
    await page.click('#v2BrushFrameList button[data-frame=frame_0]')
    await ui.click(2, 0)
    await ui.read()
    const before = await readDoc(page, url)
    const asset = before.data.assets.at(-1)
    const imported = before.data.maps.at(-1)
    assert.equal(asset.frames.length, 16)
    assert.equal(asset.extensions.conversion.inputHash, sha256Hex(atlas))
    assert.deepEqual(Buffer.from(asset.extensions.conversion.originalBase64, 'base64'), atlas)
    assert.equal(imported.extensions.tbin.source.sha256, sha256Hex(map))
    assert.deepEqual(Buffer.from(imported.extensions.tbin.source.base64, 'base64'), map)
    assert.notEqual(asset.currentHash, asset.sourceHash)
    assert.deepEqual(imported.layers[0].cells.slice(0, 3).map(c => c.frameId), ['frame_0', 'frame_1', 'frame_0'])
    await page.reload()
    await page.waitForSelector('#v2BrushFrameList button')
    assert.deepEqual(await readDoc(page, url), before)
    await page.click('#scanOpen')
    await page.click('#savedDrafts summary')
    await page.getByRole('button', { name: '定位地图' }).click()
    await page.click('#mapExportMenu summary')
    const pending = page.waitForEvent('download')
    await page.click('#mapPackExport')
    const file = await pending
    const outDir = path.join(root, 'release')
    const verified = await readAndVerifyPack(fs.readFileSync(await file.path()), { outDir })
    assert.equal(verified.assets[0].sha256, asset.currentHash)
    assert.deepEqual(verified.assets[0].topLeftRgba, [255, 0, 0, 255])
    const exported = JSON.parse(fs.readFileSync(path.join(outDir, verified.maps[0].file)))
    assert.deepEqual(exported.layers[0].cells, imported.layers[0].cells)
    const original = await fetch(url + '/projects/' + await page.inputValue('#projects') + '/objects/' + asset.sourceHash)
    const png = await decodePngToRgba(new Uint8Array(await original.arrayBuffer()))
    assert.deepEqual(Array.from(png.pixels.slice(0, 4)), [20, 30, 40, 255])
    const repeat = await plan(page, files)
    assert.match(await repeat.innerText(), /复用 · 1.*跳过 · 2/s)
    assert.ok(await page.locator('#batchCommit').isDisabled())
    await page.check('#replaceMaps')
    await page.waitForFunction(() => document.querySelector('#batchReport').textContent.includes('替换 · 1'))
    await page.click('#scanCancel')
    assert.deepEqual(await readDoc(page, url), before)
    await plan(page, files)
    await page.check('#replaceMaps')
    await page.waitForFunction(() => document.querySelector('#batchReport').textContent.includes('替换 · 1'))
    await page.click('#batchCommit')
    await page.waitForSelector('#scanDialog', { state: 'hidden' })
    await page.click('#undo')
    await page.click('#save')
    await page.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v4'))
    assert.deepEqual((await readDoc(page, url)).data, before.data)
  })
})

test('X05-2 第二件上传失败，版本和编辑记录不变，重试只提交一次', async () => {
  await withBrowserSession(async ({ page, url }) => {
    const ui = await openMap(page, url, sample())
    const before = await readDoc(page, url)
    const files = [input('map.xnb', map), input(name, atlas), input('other.xnb', texture)]
    await plan(page, files)
    let attempts = 0
    await page.route('**/projects/*/objects/*', async route => {
      if (route.request().method() === 'PUT' && ++attempts === 2) return route.fulfill({ status: 500 })
      await route.continue()
    })
    await page.click('#batchCommit')
    await page.waitForFunction(() => document.querySelector('#scanSummary').textContent.includes('整批导入失败'))
    assert.equal(attempts, 2)
    assert.equal(await ui.count(), 0)
    assert.deepEqual(await readDoc(page, url), before)
    await page.click('#batchCommit')
    await page.waitForSelector('#scanDialog', { state: 'hidden' })
    assert.equal(await ui.count(), 1)
    await ui.read()
    const after = await readDoc(page, url)
    assert.equal(after.rev, before.rev + 1)
    assert.equal(after.data.assets.length, before.data.assets.length + 2)
    assert.equal(after.data.maps.length, before.data.maps.length + 1)
    assert.equal(after.data.extensions.xnbReports.length, 1)
  })
})

test('X05-3 缺图与尺寸错误阻止整批提交', async () => {
  await withBrowserSession(async ({ page, url }) => {
    const ui = await openMap(page, url, sample())
    const missing = await plan(page, [input('map.xnb', map)])
    assert.match(await missing.innerText(), /Back.*0,0.*图集未绑定/)
    assert.ok(await page.locator('#batchCommit').isDisabled())
    await page.click('#scanCancel')
    const wrong = await plan(page, [input('map.xnb', map), input(name, texture)])
    assert.match(await wrong.innerText(), /图集尺寸不匹配/)
    assert.ok(await page.locator('#batchCommit').isDisabled())
    assert.equal(await ui.count(), 0)
    await page.click('#scanCancel')
    const duplicate = await plan(page, [input('map.xnb', map), input('copy.xnb', map), input(name, atlas)])
    assert.match(await duplicate.innerText(), /重复地图/)
    assert.ok(await page.locator('#batchCommit').isDisabled())
  })
})

test('X05-4 上传取消后迟到对象不可提交，已存绑定可直接转换', async () => {
  await withBrowserSession(async ({ page, url }) => {
    const ui = await openMap(page, url, sample())
    const before = await readDoc(page, url)
    const files = [input('map.xnb', map), input(name, atlas)]
    await plan(page, files)
    let release
    const paused = new Promise(resolve => { release = resolve })
    await page.route('**/projects/*/objects/*', async route => {
      if (route.request().method() === 'PUT') await paused
      await route.continue()
    })
    const request = page.waitForRequest(r => r.method() === 'PUT')
    await page.click('#batchCommit')
    await request
    assert.ok(await page.locator('#scanFiles').isDisabled())
    await page.click('#scanCancel')
    release()
    await page.waitForLoadState('networkidle')
    assert.equal(await ui.count(), 0)
    assert.deepEqual(await readDoc(page, url), before)
    await page.click('#scanOpen')
    await page.locator('#scanFiles').setInputFiles(input('manual.xnb', atlas))
    await page.locator('.scan-row[data-status=ready] button').click()
    await page.click('#scanApply')
    await page.waitForSelector('#scanDialog', { state: 'hidden' })
    await page.click('#scanOpen')
    await page.locator('#scanFiles').setInputFiles(input('map.xnb', map))
    await page.locator('.scan-row[data-status=ready] button').click()
    await page.getByRole('button', { name: '从其他素材选择' }).click()
    await page.locator('.sheet-choice').filter({ hasText: 'manual.xnb' }).locator('input').check()
    await page.click('#saveBindings')
    await page.click('#scanOpen')
    await page.click('#savedDrafts button')
    await page.getByRole('button', { name: '预检已存地图' }).click()
    await page.click('#batchCommit')
    await page.waitForSelector('#scanDialog', { state: 'hidden' })
    await ui.read()
    const { data } = await readDoc(page, url)
    assert.equal(data.extensions.xnbDrafts.length, 0)
    assert.equal(data.maps.at(-1).layers[0].cells[0].assetId, data.assets.at(-1).id)
    assert.equal(data.maps.at(-1).extensions.tbin.bindings[0].mode, 'manual')
  })
})