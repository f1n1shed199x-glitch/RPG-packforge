import assert from 'node:assert/strict'
import fs from 'node:fs'
import JSZip from 'jszip'
import { create } from './model.js'
import { withBrowserSession, makeSyntheticTextureXnbBuffer } from './tests/helpers/browser.js'

await withBrowserSession(async ({ page: p, url }) => {
  await p.goto(url)
  await p.waitForSelector('#projects option', { state: 'attached' })
  const click = s => p.click('#' + s)
  await click('edit'); await click('pad'); await click('apply')
  await p.locator('#map').click({ position: { x: 10, y: 10 } })
  await click('undo'); await click('redo'); await click('save')
  await p.waitForFunction(() => document.querySelector('#status').textContent.includes('v2'))
  await p.reload(); await p.waitForSelector('#custom img')

  const post = data => fetch(url + '/projects', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) })
  const [info] = await (await fetch(url + '/projects')).json()
  assert.equal((await post({ id: info.id, rev: 1, data: create('old') })).status, 409)
  console.log('save reload conflict OK')

  const getFile = async id => {
    const wait = p.waitForEvent('download')
    await click(id)
    return fs.readFileSync(await (await wait).path())
  }
  const zip = await JSZip.loadAsync(await getFile('bundle'))
  assert.equal(JSON.parse(await zip.file('map.json').async('string')).tiles[0], 8)
  assert.equal(JSON.parse(await zip.file('manifest.json').async('string')).count, 9)
  assert.equal((await zip.file('atlas.png').async('nodebuffer')).readUInt32BE(16), 256)
  console.log('pixel paint ZIP OK')

  await p.selectOption('#size', '32')
  await p.setInputFiles('#asset', { name: '图.png', mimeType: 'image/png', buffer: await zip.file('atlas.png').async('nodebuffer') })
  await p.waitForFunction(() => document.querySelectorAll('#custom img').length === 17)
  console.log('PNG split OK')

  await p.evaluate(() => import('/decoder.js').then(() => true))
  const bytes = makeSyntheticTextureXnbBuffer(16, 16)
  const pending = p.waitForEvent('download')
  await p.selectOption('#size', '16')
  await p.setInputFiles('#asset', { name: 'sample.xnb', mimeType: 'application/octet-stream', buffer: bytes })
  await p.waitForTimeout(350)
  console.log(await p.textContent('#status'))
  const png = fs.readFileSync(await (await pending).path())
  assert.equal(png.readUInt32BE(16), 16)
  console.log('XNB texture OK')
})
