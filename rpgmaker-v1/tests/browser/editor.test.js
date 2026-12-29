import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import JSZip from 'jszip'
import { create } from '../../model.js'
import {
  withBrowserSession,
  makeSyntheticPngBuffer,
  makeSyntheticTextureXnbBuffer,
  readPngHeader
} from '../helpers/browser.js'

test('浏览器独立用例 1：自定义图块落笔、保存冲突与 ZIP 资源包读回', async () => {
  await withBrowserSession(async ({ page: p, url }) => {
    await p.goto(url)
    await p.waitForSelector('#projects option', { state: 'attached' })
    const click = s => p.click('#' + s)

    await click('edit'); await click('pad'); await click('apply')
    await p.locator('#map').click({ position: { x: 10, y: 10 } })
    await click('undo'); await click('redo'); await click('save')
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('v2'))
    await p.reload(); await p.waitForSelector('#custom img')

    const [info] = await (await fetch(url + '/projects')).json()
    const conflictRes = await fetch(url + '/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: info.id, rev: 1, data: create('old') })
    })
    assert.equal(conflictRes.status, 409)

    const waitZip = p.waitForEvent('download')
    await click('bundle')
    const zipBuf = fs.readFileSync(await (await waitZip).path())
    const zip = await JSZip.loadAsync(zipBuf)
    assert.equal(JSON.parse(await zip.file('map.json').async('string')).tiles[0], 8)
    assert.equal(JSON.parse(await zip.file('manifest.json').async('string')).count, 9)
    assert.equal((await zip.file('atlas.png').async('nodebuffer')).readUInt32BE(16), 256)
  })
})

test('浏览器独立用例 2：PNG 图集导入与切片（独立于 ZIP 断言）', async () => {
  // 自包含 64x64 RGBA PNG，按 32px 切片应产生 4 个自定义图块
  const rgba = new Uint8Array(64 * 64 * 4)
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = 120; rgba[i + 1] = 200; rgba[i + 2] = 90; rgba[i + 3] = 255
  }
  const pngBuf = makeSyntheticPngBuffer(64, 64, rgba)

  await withBrowserSession(async ({ page: p, url }) => {
    await p.goto(url)
    await p.waitForSelector('#projects option', { state: 'attached' })
    await p.selectOption('#size', '32')
    await p.setInputFiles('#asset', { name: '图集.png', mimeType: 'image/png', buffer: pngBuf })
    await p.waitForFunction(() => document.querySelectorAll('#custom img').length === 4)
    assert.equal(await p.locator('#custom img').count(), 4)
  })
})

test('浏览器独立用例 3：XNB 纹理导入、PNG 下载读回与切片（独立于 ZIP 断言）', async () => {
  const bytes = makeSyntheticTextureXnbBuffer(16, 16)

  await withBrowserSession(async ({ page: p, url }) => {
    await p.goto(url)
    await p.waitForSelector('#projects option', { state: 'attached' })
    await p.selectOption('#size', '16')
    const pending = p.waitForEvent('download')
    await p.setInputFiles('#asset', { name: 'sample.xnb', mimeType: 'application/octet-stream', buffer: bytes })
    const pngBuf = fs.readFileSync(await (await pending).path())
    const header = readPngHeader(pngBuf)
    assert.equal(header.width, 16)
    assert.equal(header.height, 16)
    await p.waitForFunction(() => document.querySelectorAll('#custom img').length === 1)
  })
})
