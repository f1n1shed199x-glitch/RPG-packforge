import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { withBrowserSession } from '../helpers/browser.js'
import { sample, openMap } from '../map-sample.js'
import { prepareSource } from '../../src/text/source.js'
import { extractCandidates } from '../../src/text/offline.js'
import { registerPerson } from '../../src/text/registry.js'
import { evidenceRange, updateCard } from '../../src/characters/card.js'
import { validateDocument } from '../../src/core/schema.js'

const raw = fs.readFileSync(new URL('../fixtures/F7_narrative/story_crlf.txt', import.meta.url))
function fixture() {
  const data = sample()
  const { source, text } = prepareSource(raw, 'story.txt', 'utf-8')
  source.candidates = extractCandidates(source, text).candidates
  const name = source.candidates.find(c => c.field === 'name')
  data.doc.sources.push(source)
  data.doc = registerPerson(data.doc, source.id, 1, name.entityId, { action: 'create' })
  data.doc.characters.push({ id: 'other', name: '药师' })
  data.objects = new Map([[data.hash, data.bytes], [source.hash, raw]])
  return data
}

test('N04-1 心理轴、好感、关系目标、锁定及 UTF-16 边界', () => {
  const { doc } = fixture()
  const person = doc.characters[0]
  for (const initial of [-1, 101]) {
    assert.throws(() => updateCard(doc, { ...person, psychAxes: [{ name: '信任', initial }] }, '', 'p'), /psychAxes\[0\].initial/)
  }
  assert.throws(() => updateCard(doc, { ...person, initialAffinity: 101 }, '', 'p'), /initialAffinity/)
  assert.throws(() => updateCard(doc, { ...person, relationships: [{ targetId: 'absent' }] }, '', 'p'), /relationships\[0\].targetId/)
  const next = updateCard(doc, { ...person, lockedFields: ['name'] }, '备注', 'p')
  assert.throws(() => updateCard(next, { ...person, name: '别名' }, '', 'p'), /锁定/)
  assert.throws(() => evidenceRange('🌿', 1, 2), /边界/)
  assert.throws(() => evidenceRange('a\r\nb', 0, 2), /边界/)
  assert.equal(validateDocument(next).ok, true)
})

test('N04-2 Chrome 多证据高亮、手填、删除证据保留值及保存重开', async () => {
  await withBrowserSession(async ({ page, url }) => {
    const data = fixture()
    const original = data.doc.sources[0]
    const revised = Buffer.from('新修订')
    data.doc.sources[0] = prepareSource(revised, 'story.txt', 'utf-8', original).source
    data.objects.set(data.doc.sources[0].hash, revised)
    const ui = await openMap(page, url, data)
    const id = await page.inputValue('#projects')
    const get = async () => (await (await fetch(url + '/projects', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, read: true })
    })).json()).data
    const field = key => page.locator('#cardFields section[data-field=' + key + ']')
    await page.click('#cardOpen')
    await field('name').getByRole('button', { name: /证据 1/ }).click()
    assert.equal(await page.locator('#evidenceText mark').textContent(), '渡口的林舟，乳名阿舟，是摆渡人。')
    await page.click('#evidenceClose')
    await page.getByText('经历与口吻', { exact: true }).click()
    await field('bio').locator('textarea').fill('渡口见闻')
    await field('bio').locator('select').selectOption('inferred')
    for (const phrase of ['三月初', '数年后']) {
      await field('bio').getByText('选择来源').click()
      await page.selectOption('#evidenceSource', '1')
      await page.waitForSelector('#evidenceAttach:enabled')
      await page.locator('#evidenceText').evaluate((element, phrase) => {
        const range = document.createRange()
        const index = element.textContent.indexOf(phrase)
        range.setStart(element.firstChild, index)
        range.setEnd(element.firstChild, index + phrase.length)
        const selection = document.getSelection()
        selection.removeAllRanges()
        selection.addRange(range)
      }, phrase)
      await page.click('#evidenceAttach')
      assert.equal(await page.locator('#evidenceDialog').evaluate(d => d.open), false, await page.innerText('#evidenceStatus'))
    }
    await field('bio').getByRole('button', { name: /证据 2/ }).click()
    assert.equal(await page.locator('#evidenceText mark').textContent(), '数年后')
    await page.click('#evidenceClose')
    await page.locator('#cardNote').fill('仅编辑者可见')
    await page.click('#cardSave')
    await ui.read()
    const doc = await get()
    const card = doc.characters[0]
    assert.equal(card.bio, '渡口见闻')
    assert.equal(card.fieldLabels.bio, 'inferred')
    assert.equal(card.fieldEvidence.bio.length, 2)
    assert.ok(card.fieldEvidence.bio.every(e => e.revision === 1))
    assert.equal(card.portraitId, undefined)
    assert.equal(doc.extensions.characterNotes[card.id], '仅编辑者可见')
    await page.reload()
    await page.waitForSelector('#v2BrushFrameList button')
    await page.click('#cardOpen')
    await page.getByText('经历与口吻', { exact: true }).click()
    await field('bio').getByText('移除证据').first().click()
    await page.click('#cardSave')
    await page.click('#save')
    await page.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v4'))
    const next = (await get()).characters[0]
    assert.equal(next.bio, card.bio)
    assert.deepEqual(next.fieldEvidence.bio, card.fieldEvidence.bio.slice(1))
  })
})

test('N04-3 Chrome 无效关系与心理轴定位，取消不提交', async () => {
  await withBrowserSession(async ({ page, url }) => {
    const ui = await openMap(page, url, fixture())
    await page.click('#cardOpen')
    const group = text => page.locator('#cardFields summary').filter({ hasText: text })
    await group('关系').click()
    await page.locator('[data-field=relationships]').getByText('添加').click()
    await page.click('#cardSave')
    assert.match(await page.innerText('#cardStatus'), /关系目标不存在/)
    await page.getByLabel('关系目标').selectOption('other')
    await group('心理轴').click()
    await page.locator('[data-field=psychAxes]').getByText('添加').click()
    await page.getByLabel('轴名').fill('信任')
    await page.getByLabel('初值').fill('101')
    await page.click('#cardSave')
    assert.match(await page.innerText('#cardStatus'), /心理轴初值/)
    await page.click('#cardClose')
    assert.equal(await ui.count(), 0)
    await page.click('#cardOpen')
    const name = page.locator('[data-field=name]')
    await name.getByText('锁定', { exact: true }).click()
    await page.click('#cardSave')
    await page.click('#cardOpen')
    assert.ok(await name.locator('input').isDisabled())
    await name.getByText('解锁', { exact: true }).click()
    await page.click('#cardSave')
    await page.click('#cardOpen')
    assert.ok(await name.locator('input').isEnabled())
    await group('关系').click()
    await page.locator('[data-field=relationships]').getByText('添加').click()
    await page.getByLabel('关系目标').selectOption('other')
    await page.getByLabel('关系说明').fill('朋友')
    await group('心理轴').click()
    await page.locator('[data-field=psychAxes]').getByText('添加').click()
    await page.getByLabel('轴名').fill('信任')
    await page.getByLabel('初值').fill('0')
    await group('好感与礼物').click()
    await page.getByLabel('初始好感', { exact: true }).fill('-100')
    await page.getByLabel('最爱').fill('茶')
    await group('隐秘与问候').click()
    await page.getByLabel('问候', { exact: true }).fill('早上好')
    await page.getByLabel('隐秘', { exact: true }).fill('旧事')
    await group('个人世界书').click()
    await page.getByLabel('条目', { exact: true }).fill('河岸\n渡口')
    await page.click('#cardSave')
    await ui.read()
    const id = await page.inputValue('#projects')
    const response = await fetch(url + '/projects', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, read: true }) })
    const person = (await response.json()).data.characters[0]
    assert.equal(person.psychAxes[0].initial, 0)
    assert.equal(person.initialAffinity, -100)
    assert.deepEqual(person.relationships, [{ targetId: 'other', label: '朋友' }])
    assert.deepEqual(person.giftPreferences.loved, ['茶'])
    assert.deepEqual(person.greetings, ['早上好'])
    assert.equal(person.hiddenSecret, '旧事')
    assert.deepEqual(person.personalWorldBook, ['河岸', '渡口'])
  })
})