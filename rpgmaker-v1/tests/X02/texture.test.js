import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { withBrowserSession } from '../helpers/browser.js'
import { openMap, sample } from '../map-sample.js'
import { inspectHeader, unwrapStoredLzx } from '../../src/io/xnb/scan.js'
import { decodePngToRgba } from '../../src/pixel/document.js'
import { texturePng } from '../../src/io/xnb/texture.js'

const fixture = name => fs.readFileSync(new URL('../fixtures/F6_convert/' + name, import.meta.url))
const source = fixture('texture_corners_5x5.xnb')
const expected = JSON.parse(fixture('expected.json')).texture5x5

function expectedPixels() {
  const pixels = Array.from({ length: 25 }, () => [20, 30, 40, 255])
  const { topLeft, topRight, bottomLeft, bottomRight, center } = expected.pixels
  pixels[0] = topLeft
  pixels[4] = topRight
  pixels[12] = center
  pixels[20] = bottomLeft
  pixels[24] = bottomRight
  return pixels.flat()
}

test('X02-1 拒绝非法尺寸、错误字节数、无效纹理数据长度，透明像素归零', async () => {
  const valid = { width: 1, height: 1, rgba: Uint8ClampedArray.of(3, 4, 5, 0) }
  for (const invalid of [{ width: 0 }, { width: 1.5 }, { height: 16385 }, { width: 2001, height: 2000 },
    { rgba: new Uint8Array(3) }, { rgba: new Uint8Array(8) }]) {
    assert.throws(() => texturePng({ ...valid, ...invalid }), /尺寸|字节数/)
  }
  const png = texturePng(valid).png
  assert.deepEqual(Array.from((await decodePngToRgba(png)).pixels), [0, 0, 0, 0])
  const stored = storedLzxTexture()
  assert.deepEqual(Buffer.from(unwrapStoredLzx(stored)), source)
  stored.writeUInt16BE(190, 17)
  assert.throws(() => unwrapStoredLzx(stored), /长度不符/)
  const bad = Buffer.from(source)
  bad.writeUInt32LE(99, 81)
  assert.throws(() => inspectHeader(bad), /字节数/)
  bad.writeUInt32LE(100, 81)
  bad.writeUInt32LE(65541, 69)
  assert.throws(() => inspectHeader(bad), /尺寸/)
})

async function downloadTexture(page, name, buffer) {
  await page.click('#scanOpen')
  await page.locator('#scanFiles').setInputFiles({ name, buffer, mimeType: 'application/octet-stream' })
  const row = page.locator('.scan-row[data-status=ready],.scan-row[data-status=failed]')
  await row.waitFor()
  assert.equal(await row.getAttribute('data-status'), 'ready', await row.innerText())
  await row.locator('button').click()
  const download = page.waitForEvent('download')
  await page.click('#scanDownload')
  const file = await download
  assert.equal(await file.failure(), null)
  assert.equal(file.suggestedFilename(), name.replace(/\.xnb$/i, '.png'))
  const bytes = fs.readFileSync(await file.path())
  await page.click('#scanCancel')
  return decodePngToRgba(bytes)
}

test('X02-2 Chrome 单独下载 F6 原尺寸 PNG，逐像素读回且工程无写入', async () => {
  await withBrowserSession(async ({ page, url }) => {
    const ui = await openMap(page, url, sample())
    const id = await page.inputValue('#projects')
    const read = async () => (await fetch(url + '/projects', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, read: true })
    })).json()
    const before = await read()
    const writes = []
    page.on('request', request => {
      if (request.method() === 'PUT' || request.method() === 'POST') writes.push(request.url())
    })
    assert.deepEqual(Array.from(source.subarray(133, 137)), expected.rawPremultipliedCenter)
    const image = await downloadTexture(page, '角标.XNB', source)
    assert.deepEqual([image.width, image.height], [5, 5])
    assert.deepEqual(Array.from(image.pixels), expectedPixels())
    assert.deepEqual(writes, [])
    assert.equal(await ui.count(), 0)
    assert.equal(await page.locator('#assetList .asset-item').count(), 1)
    assert.deepEqual(await read(), before)
  })
})

test('X02-4 大图走工作线程，PNG 保留原尺寸与末行像素', async () => {
  const width = 1025, height = 1025
  const bytes = Buffer.alloc(85 + width * height * 4)
  source.copy(bytes, 0, 0, 85)
  bytes.writeUInt32LE(bytes.length, 6)
  bytes.writeUInt32LE(width, 69)
  bytes.writeUInt32LE(height, 73)
  bytes.writeUInt32LE(width * height * 4, 81)
  bytes.set([120, 60, 160, 170], bytes.length - 4)
  await withBrowserSession(async ({ page, url }) => {
    await openMap(page, url, sample())
    const workers = []
    page.on('worker', worker => workers.push(worker.url()))
    const image = await downloadTexture(page, 'large.xnb', bytes)
    assert.ok(workers.some(url => url.endsWith('/src/io/xnb/worker.js')))
    assert.deepEqual([image.width, image.height], [width, height])
    assert.deepEqual(Array.from(image.pixels.slice(-4)), expected.pixels.center)
  })
})

// A real LZ4 block with a four-byte back-reference into the reader version.
function lz4Texture() {
  const payload = source.subarray(10)
  const prefix = payload.subarray(0, 50)
  const suffix = payload.subarray(54)
  assert.deepEqual(Array.from(payload.subarray(49, 54)), [0, 0, 0, 0, 0])
  const block = Buffer.concat([Buffer.from([0xf0, prefix.length - 15]), prefix,
    Buffer.from([1, 0, 0xf0, suffix.length - 15]), suffix])
  const header = Buffer.alloc(14)
  source.copy(header, 0, 0, 10)
  header[5] = 0x40
  header.writeUInt32LE(header.length + block.length, 6)
  header.writeUInt32LE(payload.length, 10)
  return Buffer.concat([header, block])
}

function dxtTexture(format) {
  const header = Buffer.from(source.subarray(0, 85))
  const color = Buffer.from([0, 248, 31, 0, 0x44, 0x44, 0x44, 0x44])
  const alpha = format === 5 ? Buffer.alloc(8, 255) : Buffer.from([255, 0, 0, 0, 0, 0, 0, 0])
  const block = format === 4 ? color : Buffer.concat([alpha, color])
  header.writeUInt32LE(85 + block.length, 6)
  header.writeUInt32LE(format, 65)
  header.writeUInt32LE(4, 69)
  header.writeUInt32LE(4, 73)
  header.writeUInt32LE(block.length, 81)
  return Buffer.concat([header, block])
}

// LZX frame with one stored block, including the three initial match offsets.
function storedLzxTexture() {
  const payload = source.subarray(10)
  const header = Buffer.alloc(35)
  source.copy(header, 0, 0, 10)
  header[5] = 0x80
  header.writeUInt32LE(header.length + payload.length, 6)
  header.writeUInt32LE(payload.length, 10)
  header[14] = 0xff
  header.writeUInt16BE(payload.length, 15)
  header.writeUInt16BE(16 + payload.length, 17)
  header.writeUInt16LE(0x3000, 19)
  header.writeUInt16LE(payload.length << 4, 21)
  for (const offset of [23, 27, 31]) header.writeUInt32LE(1, offset)
  return Buffer.concat([header, payload])
}

test('X02-3 合成 LZ4、LZX 存储块与无压缩 DXT1/3/5 色块独立读回', async () => {
  await withBrowserSession(async ({ page, url }) => {
    await openMap(page, url, sample())
    const lz4 = await downloadTexture(page, 'lz4.xnb', lz4Texture())
    assert.deepEqual(Array.from(lz4.pixels), expectedPixels())
    const lzx = await downloadTexture(page, 'stored.xnb', storedLzxTexture())
    assert.deepEqual(Array.from(lzx.pixels), expectedPixels())
    for (const format of [4, 5, 6]) {
      const image = await downloadTexture(page, 'dxt' + format + '.xnb', dxtTexture(format))
      assert.deepEqual([image.width, image.height], [4, 4])
      const pair = [255, 0, 0, 255, 0, 0, 255, 255]
      assert.deepEqual(Array.from(image.pixels), Array.from({ length: 8 }, () => pair).flat())
    }
  })
})