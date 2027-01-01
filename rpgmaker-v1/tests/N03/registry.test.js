import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { withBrowserSession } from '../helpers/browser.js'
import { sample, openMap } from '../map-sample.js'
import { prepareSource } from '../../src/text/source.js'
import { extractCandidates } from '../../src/text/offline.js'
import { registerPerson, editCharacter, mergePeople } from '../../src/text/registry.js'
import { applyEditableField, getEditableFieldsFromDoc } from '../../src/ui/session.js'

const bytes = fs.readFileSync(new URL('../fixtures/F7_narrative/story_crlf.txt', import.meta.url))
function fixture() {
  const data = sample()
  const { source, text } = prepareSource(bytes, 'story.txt', 'utf-8')
  source.candidates = extractCandidates(source, text).candidates
  data.doc.sources.push(source)
  data.objects = new Map([[data.hash, data.bytes], [source.hash, bytes]])
  const people = source.candidates.filter(c => c.field === 'name')
  return { data, source, people }
}

test('N03-1 同名登记、锁定、拒绝、暂缓、原文修订和别名', () => {
  const { data, source, people } = fixture()
  const use = (doc, index, options) => registerPerson(doc, source.id, 1, people[index].entityId, options)
  let doc = use(data.doc, 0, { action: 'defer' })
  assert.equal(doc.characters.length, 0)
  doc = use(doc, 0, { action: 'reject' })
  assert.equal(doc.sources[0].candidates.find(c => c.field === 'name').status, 'rejected')
  doc = use(doc, 0, { action: 'create' })
  const id = doc.characters[0].id
  assert.throws(() => use(doc, 0, { action: 'create' }), /重复/)
  assert.throws(() => registerPerson(doc, source.id, 2, people[1].entityId, { action: 'create' }), /修订/)
  doc = editCharacter(doc, id, { field: 'name', locked: true })
  assert.throws(() => editCharacter(doc, id, { name: '新名' }), /锁定/)
  assert.equal(getEditableFieldsFromDoc(doc).actorEditable, false)
  assert.equal(applyEditableField(doc, 'actor', '新名').characters[0].name, '林舟')
  doc = editCharacter(doc, id, { field: 'name', locked: false })
  doc = editCharacter(doc, id, { name: '新名' })
  doc = use(doc, 1, { action: 'alias', targetId: id })
  assert.deepEqual(doc.characters[0].aliases, ['林舟'])
  assert.equal(doc.characters.length, 1)
  assert.equal(doc.characters[0].fieldEvidence.aliases[0].start, 31)
  const claims = source.candidates.filter(c => c.entityId === people[1].entityId && c.field === 'role')
  const decisions = Object.fromEntries(claims.map(c => [c.id, { action: 'accept' }]))
  assert.throws(() => use(doc, 1, { action: 'link', targetId: id, decisions }), /只能接受一项/)
  assert.equal(doc.characters[0].role, undefined)
})

test('N03-2 合并保留目标 ID，更新事件、地图、关系、日程和历史候选，保护锁定字段', () => {
  const { data, source, people } = fixture()
  const doc = data.doc
  doc.characters.push({ id: 'a', name: '甲', role: '木匠', aliases: ['甲一'], schedule: [{ targetId: 'b' }] },
    { id: 'b', name: '乙', role: '信使', relationships: [{ targetId: 'a', label: '朋友' }] },
    { id: 'c', name: '丙', relationships: [{ targetId: 'a' }], schedule: [{ participants: ['a', 'b'], characterId: 'a' }] })
  doc.events.push({ id: 'e', title: '相遇', kind: 'history', participants: ['a', 'b', 'c'] })
  doc.maps[0].objects.push({ id: 'npc', kind: 'npc', x: 0, y: 0, characterId: 'a' })
  source.candidates.find(c => c.entityId === people[0].entityId).characterId = 'a'
  doc.sources[0] = prepareSource(bytes, 'story.txt', 'utf-8', source).source
  doc.maps[0].extensions = { unrelated: { targetId: 'a' } }
  assert.throws(() => mergePeople(doc, 'a', 'b'), /冲突/)
  const locked = editCharacter(doc, 'b', { field: 'role', locked: true })
  assert.throws(() => mergePeople(locked, 'a', 'b', { role: 'from' }), /锁定/)
  const next = mergePeople(doc, 'a', 'b', { role: 'to' })
  assert.equal(next.characters.length, 2)
  assert.equal(next.characters[0].role, '信使')
  assert.deepEqual(next.characters[0].aliases, ['甲', '甲一'])
  assert.deepEqual(next.events[0].participants, ['b', 'c'])
  assert.equal(next.maps[0].objects[0].characterId, 'b')
  assert.equal(next.characters[1].relationships[0].targetId, 'b')
  assert.deepEqual(next.characters[1].schedule[0], { participants: ['b'], characterId: 'b' })
  assert.equal(next.sources[0].history[0].candidates.find(c => c.entityId === people[0].entityId).characterId, 'b')
  assert.equal(next.maps[0].extensions.unrelated.targetId, 'a')
  assert.equal(doc.characters.length, 3)
})

test('N03-3 Chrome 逐字段登记 F7，改名重跑、合并与撤销', async () => {
  await withBrowserSession(async ({ page, url }) => {
    const { data, source, people } = fixture()
    const ui = await openMap(page, url, data)
    async function open() {
      await page.click('#sourceOpen')
      await page.selectOption('#sourceSelect', source.id)
      await page.waitForSelector('#sourceReader:not([hidden])')
      await page.click('#registryOpen')
    }
    await open()
    await page.selectOption('[data-field=aliases]', 'accept')
    await page.selectOption('[data-field=role]', 'accept')
    await page.click('#registryCommit')
    await page.click('#registryOpen')
    await page.selectOption('#registryCandidate', people[1].entityId)
    await page.locator('[data-field=role]').first().selectOption('accept')
    await page.click('#registryCommit')
    await page.click('#sourceClose')
    assert.equal(await ui.count(), 2)
    const id = await page.inputValue('#projects')
    const read = async () => (await (await fetch(url + '/projects', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, read: true })
    })).json()).data
    await ui.read()
    const saved = await read()
    const [a, b] = saved.characters
    assert.deepEqual(a.aliases, ['阿舟'])
    assert.equal(a.role, '摆渡人')
    assert.equal(b.aliases, undefined)
    assert.equal(b.role, '药师')
    const claims = saved.sources[0].candidates.filter(c => c.field === 'role' && c.characterId === b.id)
    assert.deepEqual(claims.map(c => [c.status, c.evidence[0].start]), [['accepted', 31], ['conflict', 120]])
    await open()
    await page.selectOption('#registryPerson', a.id)
    await page.getByLabel('编辑姓名').fill('老渡夫')
    await page.getByRole('button', { name: '保存姓名' }).click()
    await page.click('#candidateOpen')
    assert.ok(await page.locator('#candidateSave').isDisabled())
    await page.click('#registryOpen')
    assert.ok(await page.locator('#registryAction').isDisabled())
    assert.equal(await page.inputValue('#registryTarget'), a.id)
    await page.selectOption('#registryPerson', b.id)
    await page.selectOption('#mergeTarget', a.id)
    await page.getByLabel('role', { exact: true }).selectOption('to')
    await page.click('#mergeConfirm')
    await page.click('#sourceClose')
    assert.equal(await ui.count(), 4)
    await page.click('#undo')
    await page.click('#save')
    await page.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v4'))
    const after = await read()
    assert.equal(after.characters.length, 2)
    assert.equal(after.characters[0].name, '老渡夫')
    assert.deepEqual(after.sources, saved.sources)
    await open()
    await page.selectOption('#registryPerson', a.id)
    await page.getByRole('button', { name: '锁定字段' }).click()
    await page.click('#sourceClose')
    assert.ok(await page.locator('#actor').evaluate(el => el.readOnly))
    await page.click('#undo')
    assert.ok(await page.locator('#actor').evaluate(el => !el.readOnly))
  })
})