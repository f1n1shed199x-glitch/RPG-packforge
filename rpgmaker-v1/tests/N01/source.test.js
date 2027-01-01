import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import JSZip from 'jszip'
import { withBrowserSession } from '../helpers/browser.js'
import { openMap, sample } from '../map-sample.js'
import { prepareSource } from '../../src/text/source.js'
import { segmentText } from '../../src/text/segments.js'
import { collectDocumentHeldHashes } from '../../src/core/references.js'
import { validateDocument } from '../../src/core/schema.js'

const read = name => fs.readFileSync(new URL('../fixtures/F7_narrative/' + name, import.meta.url))
const raw = read('story_crlf.txt')
const expected = JSON.parse(read('expected.json'))

function verify(text, segments) {
  let cursor = 0
  let restored = ''
  for (const part of segments) {
    assert.equal(part.start, cursor)
    assert.ok(part.end > part.start && part.end - part.start <= 1200)
    assert.ok(part.contextStart <= part.start)
    for (const pos of [part.start, part.end, part.contextStart]) {
      assert.doesNotMatch(text.slice(pos, pos + 1), /[\uDC00-\uDFFF]/)
      assert.notEqual(text.slice(pos - 1, pos + 1), '\r\n')
    }
    const withContext = text.slice(part.contextStart, part.end)
    restored += withContext.slice(part.start - part.contextStart)
    cursor = part.end
  }
  assert.equal(restored, text)
}

test('N01-1 F7 章节、UTF-16 标记、去重叠还原 CRLF 原文', () => {
  const { source, text } = prepareSource(raw, '故事/原文.txt', 'utf-8')
  assert.equal(source.hash, expected.sha256)
  assert.equal(text.length, expected.utf16Length)
  assert.equal(source.chapters.length, 3)
  assert.ok(source.segments.some(s => s.contextStart < s.start))
  verify(text, source.segments)
  for (const marker of Object.values(expected.markers)) {
    assert.equal(text.slice(marker.start, marker.end), marker.text)
    assert.ok(source.segments.some(s => s.start <= marker.start && s.end >= marker.end))
  }
})

test('N01-2 空章、跨行、句界、代理对、错误编码和路径', () => {
  const text = '# 空章\r\n# 正文\r\n跨行\r\n词句。\r\n\r\n' + '甲'.repeat(1199) + '🌿' + '乙'.repeat(1250)
  const result = segmentText(text)
  assert.equal(result.chapters.length, 2)
  assert.equal(result.chapters[0].end, text.indexOf('# 正文'))
  verify(text, result.segments)
  assert.equal(segmentText('甲'.repeat(900) + '。' + '乙'.repeat(800)).segments[0].end, 901)
  assert.throws(() => prepareSource(Buffer.of(255), 'bad.txt', 'utf-8'))
  assert.throws(() => prepareSource(raw, '../story.txt', 'utf-8'))
})

test('N01-3 Chrome 预览、处理进度、替换、旧修订读回及无历史备份', async () => {
  await withBrowserSession(async ({ page, url }) => {
    const ui = await openMap(page, url, sample())
    const id = await page.inputValue('#projects')
    const open = () => page.click('#sourceOpen')
    const load = (name, buffer) => page.locator('#sourceInput').setInputFiles({ name, buffer, mimeType: 'text/plain' })
    const readDoc = async () => (await (await fetch(url + '/projects', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, read: true })
    })).json()).data
    await open()
    await load('原文.txt', raw)
    await page.waitForSelector('#sourceConfirm:enabled')
    assert.equal(await ui.count(), 0)
    await page.click('#sourceConfirm')
    await page.waitForSelector('#sourceDialog', { state: 'hidden' })
    await open()
    await page.selectOption('#sourceSelect', { label: '原文.txt' })
    await page.waitForSelector('#sourceReader:not([hidden])')
    await page.check('#sourceDone')
    await page.click('#sourceClose')
    await ui.read()
    const first = (await readDoc()).sources[0]
    assert.equal(first.segments[0].done, true)
    await open()
    await page.selectOption('#sourceSelect', first.id)
    await load('新稿.md', Buffer.from('# 更新\r\n正文🌿', 'utf16le'))
    await page.waitForSelector('#sourceEncodingRow:not([hidden])')
    assert.ok(await page.locator('#sourceConfirm').isDisabled())
    assert.match(await page.innerText('#sourceStatus'), /编码/)
    await page.selectOption('#sourceEncoding', 'utf-16le')
    await page.click('#sourceConfirm')
    await page.waitForSelector('#sourceDialog', { state: 'hidden' })
    await page.click('#save')
    await page.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v4'))
    await page.reload()
    await page.waitForSelector('#v2BrushFrameList button')
    const doc = await readDoc()
    const source = doc.sources[0]
    assert.equal(source.id, first.id)
    assert.equal(source.revision, 2)
    assert.deepEqual(source.history, [first])
    const broken = structuredClone(doc)
    broken.sources[0].history[0].segments[1].start++
    assert.equal(validateDocument(broken).ok, false)
    assert.equal(source.segments[0].done, false)
    assert.equal(collectDocumentHeldHashes(doc).filter(x => x.kind === 'source').length, 2)
    await open()
    await page.selectOption('#sourceSelect', source.id)
    await page.selectOption('#sourceRevision', '1')
    await page.waitForFunction(() => document.querySelector('#sourcePreview').textContent.includes('渡口旧闻'))
    assert.ok(await page.locator('#sourceDone').isDisabled())
    assert.ok(await page.locator('#sourceDone').isChecked())
    const backup = await fetch(url + '/projects/' + id + '/backup?history=0')
    assert.equal(backup.status, 200)
    const zip = await JSZip.loadAsync(await backup.arrayBuffer())
    assert.deepEqual(await zip.file('objects/' + first.hash).async('nodebuffer'), raw)
    assert.deepEqual(await zip.file('objects/' + source.hash).async('nodebuffer'), Buffer.from('# 更新\r\n正文🌿', 'utf16le'))
  })
})

test('N01-4 取消延迟上传及错误编码预览均不改动工程', async () => {
  await withBrowserSession(async ({ page, url }) => {
    const ui = await openMap(page, url, sample())
    await page.click('#sourceOpen')
    const input = page.locator('#sourceInput')
    await input.setInputFiles({ name: 'bad.txt', buffer: Buffer.of(255), mimeType: 'text/plain' })
    await page.waitForSelector('#sourceEncodingRow:not([hidden])')
    assert.ok(await page.locator('#sourceConfirm').isDisabled())
    await input.setInputFiles({ name: 'story.txt', buffer: raw, mimeType: 'text/plain' })
    await page.waitForSelector('#sourceConfirm:enabled')
    let release
    const delayed = new Promise(resolve => { release = resolve })
    await page.route('**/projects/*/objects/*', async route => {
      if (route.request().method() === 'PUT') await delayed
      await route.continue()
    })
    const request = page.waitForRequest(req => req.method() === 'PUT')
    await page.click('#sourceConfirm')
    await request
    await page.click('#sourceClose')
    release()
    await page.waitForLoadState('networkidle')
    assert.equal(await ui.count(), 0)
    await page.click('#sourceOpen')
    assert.equal(await page.locator('#sourceSelect option').count(), 1)
  })
})