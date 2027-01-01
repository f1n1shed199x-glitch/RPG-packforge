import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { withBrowserSession } from '../helpers/browser.js'
import { openMap, sample } from '../map-sample.js'
import { extractCandidates, mergeCandidates } from '../../src/text/offline.js'
import { validateDocument } from '../../src/core/schema.js'

const read = name => fs.readFileSync(new URL('../fixtures/F7_narrative/' + name, import.meta.url))
const bytes = read('story_crlf.txt')
const text = bytes.toString('utf8')
const expected = JSON.parse(read('expected.json'))
const source = { id: 'story', revision: 1 }

test('N02-1 F7 同名分离、别名、冲突证据和未整理原文', () => {
  const { candidates, notes } = extractCandidates(source, text)
  const people = candidates.filter(c => c.field === 'name')
  assert.deepEqual(people.map(c => c.value), ['林舟', '林舟'])
  assert.notEqual(people[0].entityId, people[1].entityId)
  const first = candidates.filter(c => c.entityId === people[0].entityId)
  const second = candidates.filter(c => c.entityId === people[1].entityId)
  assert.deepEqual(first.map(c => c.value), ['林舟', ['阿舟'], '摆渡人'])
  assert.deepEqual(second.map(c => c.value), ['林舟', '药师', '铁匠'])
  const roles = second.filter(c => c.field === 'role')
  assert.ok(roles.every(c => c.status === 'conflict'))
  assert.deepEqual(roles.map(c => {
    const { start, end } = c.evidence[0]
    return { start, end, text: text.slice(start, end) }
  }), expected.characters[1].pendingConflict.evidence)
  assert.ok(candidates.every(c => c.origin === 'explicit' && c.evidence[0].sourceId === source.id))
  assert.ok(notes.some(n => text.slice(n.start, n.end).includes('三月初')))
  assert.ok(!candidates.some(c => ['age', 'stance', 'bio'].includes(c.field)))
  assert.ok(notes.some(n => text.slice(n.start, n.end).includes('另有残卷记载：')))
  assert.equal(new Set(candidates.map(c => c.id)).size, candidates.length)
})

test('N02-2 显式字段、原文偏移与去重，保留已有决定', () => {
  const input = '# 人物卡\r\n姓名：沈雨\r\n别名: 小雨、雨儿\r\n身份：信使\r\n关系：周河的同伴\r\n事件：送信🌿\r\n未知：自定义值\r\n姓名：沈雨\r\n职业：木匠'
  const { candidates, notes } = extractCandidates(source, input)
  assert.deepEqual(candidates.map(c => c.field), ['title', 'name', 'aliases', 'role', 'relationships', 'event', 'name', 'role'])
  assert.deepEqual(candidates[2].value, ['小雨', '雨儿'])
  assert.equal(candidates[4].entityId, candidates[1].entityId)
  assert.equal(candidates[5].kind, 'event')
  assert.notEqual(candidates[1].entityId, candidates[6].entityId)
  assert.equal(input.slice(notes[0].start, notes[0].end), '未知：自定义值')
  assert.equal(input.slice(candidates[5].evidence[0].start, candidates[5].evidence[0].end), '事件：送信🌿')
  const saved = { ...source, candidates: candidates.map(c => ({ ...c, status: 'rejected' })) }
  assert.deepEqual(mergeCandidates(saved, extractCandidates(saved, input).candidates), saved.candidates)
  const repeated = extractCandidates(source, '北镇的沈雨，是药师。北镇的沈雨，是药师。北镇沈雨实为木匠，并非药师。')
  assert.equal(repeated.candidates.filter(c => c.field === 'name').length, 2)
  assert.ok(repeated.candidates.every(c => c.status === 'pending'))
  assert.equal(repeated.notes.length, 1)
  const revised = extractCandidates({ ...source, revision: 2 }, input)
  assert.notEqual(revised.candidates[0].id, candidates[0].id)
})

test('N02-3 Chrome 预览取消、保存、重开、重复解析与旧修订证据', async () => {
  await withBrowserSession(async ({ page, url }) => {
    const ui = await openMap(page, url, sample())
    const id = await page.inputValue('#projects')
    const get = async () => (await (await fetch(url + '/projects', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, read: true })
    })).json()).data
    async function importFile(buffer) {
      await page.locator('#sourceInput').setInputFiles({ name: 'story.txt', buffer, mimeType: 'text/plain' })
      await page.click('#sourceConfirm')
      await page.waitForSelector('#sourceDialog', { state: 'hidden' })
    }
    async function open() {
      await page.click('#sourceOpen')
      await page.selectOption('#sourceSelect', { label: 'story.txt' })
      await page.click('#candidateOpen')
    }
    await page.click('#sourceOpen')
    await importFile(bytes)
    await open()
    const preview = page.locator('#candidatePreview')
    assert.match(await preview.innerText(), /2 位人物.*9 项候选/)
    assert.equal(await preview.locator('article').filter({ hasText: '待核实' }).count(), 2)
    await preview.locator('summary').click()
    await preview.locator('details p').first().waitFor()
    assert.match(await preview.innerText(), /三月初/)
    await page.click('#candidateCancel')
    assert.equal(await ui.count(), 1)
    await page.click('#candidateOpen')
    await page.click('#candidateSave')
    await page.click('#sourceClose')
    await ui.read()
    const before = await get()
    assert.equal(before.sources[0].candidates.length, 9)
    const broken = structuredClone(before)
    broken.sources[0].candidates[0].evidence[0].end = text.length + 1
    assert.equal(validateDocument(broken).ok, false)
    assert.deepEqual(before.characters, [])
    assert.deepEqual(before.events, [])
    await page.reload()
    await page.waitForSelector('#v2BrushFrameList button')
    await open()
    assert.match(await preview.innerText(), /新增 0/)
    assert.ok(await page.locator('#candidateSave').isDisabled())
    await importFile(Buffer.from('姓名：小舟\r\n身份：船员'))
    await page.click('#save')
    await page.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v4'))
    const after = await get()
    assert.deepEqual(after.sources[0].history[0].candidates, before.sources[0].candidates)
    await open()
    assert.match(await preview.innerText(), /新修订/)
    await page.selectOption('#sourceRevision', '1')
    await page.waitForFunction(() => document.querySelector('#sourceStatus').textContent.includes('修订 1'))
    await page.click('#candidateOpen')
    assert.match(await preview.innerText(), /北镇林舟实为铁匠/)
    assert.ok(await page.locator('#candidateSave').isDisabled())
  })
})