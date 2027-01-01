import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join, dirname } from 'node:path'
import { withBrowserSession } from '../helpers/browser.js'
import { sample, openMap } from '../map-sample.js'
import { inspectHeader, createScanQueue } from '../../src/io/xnb/scan.js'
import { decodePngToRgba } from '../../src/pixel/document.js'

const fixtures = new URL('../fixtures/', import.meta.url)
const read = path => fs.readFileSync(new URL(path, fixtures))
const texture = read('F6_convert/texture_corners_5x5.xnb')
const expected = JSON.parse(read('F6_convert/expected.json'))

test('X01-1 文件头、声明长度、未知 reader、错误扩展与截断', () => {
  assert.equal(inspectHeader(texture).type, 'XNB 纹理')
  assert.equal(inspectHeader(read('F6_convert/sample_map.tbin')).type, 'tBIN 地图')
  assert.equal(inspectHeader(read('F6_convert/sample_map_wrapped.xnb')).type, 'XNB 地图')
  assert.equal(inspectHeader(read('F1_assets/dir_a/草地.png')).type, 'PNG')
  assert.throws(() => inspectHeader(read('F6_convert/fault_truncated.xnb')), /截断/)
  assert.throws(() => inspectHeader(read('F6_convert/fault_unknown_reader.xnb')), /UnknownCustomReader/)
  assert.throws(() => inspectHeader(Buffer.from('XNBw')), /截断/)
  assert.throws(() => inspectHeader(Buffer.from('tBIN10')), /截断/)
  assert.throws(() => inspectHeader(Buffer.alloc(0)), /为空/)
  const damaged = Buffer.from(texture)
  damaged[11] = 255
  assert.throws(() => inspectHeader(damaged), /reader/)
})

test('X01-2 队列限流、取消重试、旧任务迟到与单项失败隔离', async () => {
  const files = ['same.png', 'same.png', 'wrong.png', 'broken.xnb'].map((name, i) =>
    new File([i === 3 ? Buffer.from('wrong') : texture], name))
  const pending = []
  const queue = createScanQueue(files, {
    onChange() {},
    decode: () => new Promise(resolve => pending.push(resolve))
  })
  queue.start()
  assert.deepEqual(queue.items.map(i => i.status), ['running', 'running', 'waiting', 'waiting'])
  await new Promise(resolve => setImmediate(resolve))
  const first = queue.items[0]
  queue.cancel(first)
  assert.equal(first.status, 'cancelled')
  queue.retry(first)
  pending[0]({ type: '迟到' })
  pending[1]({ type: 'XNB 纹理' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(first.status, 'running')
  assert.match(first.warning, /扩展名不符/)
  pending[2]({ type: 'XNB 纹理' })
  pending[3]({ type: 'XNB 纹理' })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(queue.items.map(i => i.status), ['ready', 'ready', 'ready', 'failed'])
  assert.equal(first.type, 'XNB 纹理')
  queue.close()
})

test('X01-3 Chrome 选择目录、混合扫描、预览后导入与保存读回', async () => {
  await withBrowserSession(async ({ page, url, root }) => {
    const ui = await openMap(page, url, sample())
    const id = await page.inputValue('#projects')
    const folder = join(root, 'batch')
    const cases = [
      ['a/草地.png', read('F1_assets/dir_a/草地.png')],
      ['b/草地.png', read('F1_assets/dir_b/草地.png')],
      ['texture.png', texture],
      ['map.tbin', read('F6_convert/sample_map.tbin')],
      ['wrapped.xnb', read('F6_convert/sample_map_wrapped.xnb')],
      ['truncated.xnb', read('F6_convert/fault_truncated.xnb')],
      ['unknown.xnb', read('F6_convert/fault_unknown_reader.xnb')],
      ['invalid.png', read('F1_assets/fault_fake.png')],
      ['broken.png', read('F1_assets/fault_truncated.png')]
    ]
    for (const [name, bytes] of cases) {
      const target = join(folder, name)
      fs.mkdirSync(dirname(target), { recursive: true })
      fs.writeFileSync(target, bytes)
    }
    await page.click('#scanOpen')
    await page.locator('#scanFolder').setInputFiles(folder)
    await page.waitForFunction(() => document.querySelectorAll('.scan-row[data-status=ready],.scan-row[data-status=failed]').length === 9)
    const row = name => page.locator('.scan-row').filter({ hasText: 'batch/' + name })
    assert.equal(await page.locator('.scan-row[data-status=ready]').count(), 5)
    assert.equal(await page.locator('.scan-row[data-status=failed]').count(), 4)
    assert.match(await row('unknown.xnb').innerText(), /UnknownCustomReader/)
    assert.match(await row('truncated.xnb').innerText(), /截断/)
    assert.match(await row('texture.png').innerText(), /XNB 纹理.*\s.*扩展名不符/)
    assert.equal(await page.isDisabled('#scanApply'), true)
    await row('wrapped.xnb').locator('button').click()
    assert.match(await page.innerText('#scanPreview'), /SampleFerryMap.*1 层/)
    assert.equal(await page.isDisabled('#scanApply'), true)
    await row('unknown.xnb').locator('button').click()
    await page.waitForFunction(() => document.querySelectorAll('.scan-row[data-status=failed]').length === 4)
    for (const name of ['a/草地.png', 'b/草地.png', 'texture.png']) {
      await row(name).locator('button').click()
      await page.waitForFunction(() => document.querySelector('#scanPreview img')?.naturalWidth > 0)
    }
    assert.equal(await ui.count(), 0)
    assert.equal(await page.locator('#assetList .asset-item').count(), 1)
    await page.click('#scanApply')
    await page.waitForSelector('#scanDialog', { state: 'hidden' })
    assert.equal(await ui.count(), 1)
    assert.equal(await page.locator('#assetList .asset-item').count(), 4)
    await ui.read()
    const response = await fetch(url + '/projects', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, read: true })
    })
    const assets = (await response.json()).data.assets.slice(1)
    const grasses = assets.filter(a => a.source.endsWith('草地.png'))
    assert.equal(grasses.length, 2)
    assert.notEqual(grasses[0].sourceHash, grasses[1].sourceHash)
    const tex = assets.find(a => a.source.endsWith('texture.png'))
    assert.equal(tex.extensions.conversion.inputHash, expected.texture5x5.sha256)
    const object = await fetch(url + '/projects/' + id + '/objects/' + tex.currentHash)
    const image = await decodePngToRgba(new Uint8Array(await object.arrayBuffer()))
    assert.deepEqual([image.width, image.height], [5, 5])
    assert.deepEqual(Array.from(image.pixels.slice(48, 52)), expected.texture5x5.pixels.center)
  })
})

test('X01-4 多选与切工程隔离，延迟上传取消后不写入目标工程', async () => {
  await withBrowserSession(async ({ page, url }) => {
    const data = sample()
    const ui = await openMap(page, url, data)
    const original = await page.inputValue('#projects')
    const response = await fetch(url + '/projects', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rev: 0, data: { ...data.doc, name: '另一个工程', assets: [] } })
    })
    const other = await response.json()
    await page.reload()
    await page.waitForFunction(() => document.querySelectorAll('#projects option').length === 2 &&
      document.querySelector('#status').textContent.includes('已保存'))
    if (await page.inputValue('#projects') !== original) await page.selectOption('#projects', original)
    await page.waitForSelector('#v2BrushFrameList button')
    await page.click('#scanOpen')
    await page.locator('#scanFiles').setInputFiles([
      { name: 'texture.xnb', mimeType: 'application/octet-stream', buffer: texture },
      { name: 'bad.xnb', mimeType: 'application/octet-stream', buffer: Buffer.from('bad') }
    ])
    await page.locator('.scan-row[data-status=ready] button').click()
    let release
    const paused = new Promise(resolve => { release = resolve })
    await page.route('**/projects/*/objects/*', async route => {
      if (route.request().method() === 'PUT') await paused
      await route.continue()
    })
    const request = page.waitForRequest(r => r.method() === 'PUT')
    await page.click('#scanApply')
    await request
    await page.click('#scanCancel')
    await page.selectOption('#projects', other.id)
    release()
    await page.waitForFunction(id => document.querySelector('#map').dataset.cacheKeys?.includes(id), other.id)
    await page.waitForLoadState('networkidle')
    assert.equal(await ui.count(), 0)
    assert.equal(await page.locator('#assetList .asset-item').count(), 0)
    await page.selectOption('#projects', original)
    await page.waitForSelector('#v2BrushFrameList button')
    assert.equal(await page.locator('#assetList .asset-item').count(), 1)
  })
})