import test from 'node:test'
import assert from 'node:assert/strict'
import { withBrowserSession } from '../helpers/browser.js'
import { sample, openMap } from '../map-sample.js'
import { scheduleIssues, splitSlot, effectiveSlot, scheduleReferences } from '../../src/characters/schedule.js'
import { deleteMapInDoc } from '../../src/map/document.js'
import { collectAssetReferences, moveAssetToTrash } from '../../src/core/references.js'
import { findReferencedFrameIds } from '../../src/assets/slice.js'
import { validateDocument } from '../../src/core/schema.js'

function fixture() {
  const data = sample()
  data.doc.maps[0].objects.push({ id: 'dock', kind: 'anchor', label: '渡口', x: 2, y: 1 })
  data.doc.activities.push({ id: 'work', name: '摆渡' }, { id: 'rain', name: '避雨' })
  data.doc.characters.push({ id: 'person', name: '林舟' })
  data.doc.assets[0].frames[0].direction = 'down'
  data.doc.assets[0].frames[1].direction = 'down'
  return data
}

function slot(id, startMinute, endMinute, extra = {}) {
  return { id, day: 0, startMinute, endMinute, mapId: 'first', anchorId: 'dock', activityId: 'work', ...extra }
}

test('N05-1 半开区间、跨午夜、条件覆盖与同优先级冲突', () => {
  const { doc } = fixture()
  const slots = [slot('a', 480, 720), slot('b', 720, 960)]
  assert.deepEqual(scheduleIssues(doc, slots), [])
  assert.equal(effectiveSlot(slots, 0, 720).id, 'b')
  assert.equal(effectiveSlot(slots, 0, 960), null)
  assert.match(scheduleIssues(doc, [...slots, slot('c', 660, 780)])[0].reason, /冲突/)
  const night = slot('night', 1320, 120, { day: 6 })
  assert.deepEqual(splitSlot(night), [{ day: 6, start: 1320, end: 1440 }, { day: 0, start: 0, end: 120 }])
  assert.equal(effectiveSlot([night], 0, 119).id, 'night')
  assert.equal(effectiveSlot([night], 0, 120), null)
  assert.match(scheduleIssues(doc, [night, slot('d', 60, 180)])[0].reason, /冲突/)
  const override = slot('rain', 480, 600, { condition: '雨', priority: 2, activityId: 'rain' })
  const higher = slot('storm', 480, 600, { condition: '风', priority: 3 })
  assert.equal(effectiveSlot([...slots, override, higher], 0, 540, ['雨']).id, 'rain')
  assert.equal(effectiveSlot([...slots, override, higher], 0, 540, ['雨', '风']).id, 'storm')
  const tie = [override, { ...higher, priority: 2 }]
  assert.match(scheduleIssues(doc, tie)[0].reason, /冲突/)
  assert.throws(() => effectiveSlot(tie, 0, 540, ['雨', '风']), /冲突/)
})

test('N05-2 日程、锚点、头像及方向帧引用，纯文字人物允许无日程', () => {
  const { doc } = fixture()
  assert.equal(validateDocument(doc).ok, true)
  const person = doc.characters[0]
  Object.assign(person, { portraitId: 'atlas', spriteId: 'atlas', spriteDirection: 'down', schedule: [slot('a', 480, 720)] })
  assert.equal(validateDocument(doc).ok, true)
  assert.match(deleteMapInDoc(doc, 'first').reason, /林舟/)
  assert.match(scheduleReferences(doc, 'first', 'dock')[0], /林舟/)
  assert.equal(moveAssetToTrash(doc, 'atlas').ok, false)
  const refs = collectAssetReferences(doc, 'atlas')
  assert.equal(refs.byCategory.character, 2)
  assert.deepEqual([...findReferencedFrameIds(doc, 'atlas')], ['frame_0', 'frame_1'])
  assert.deepEqual(refs.references.find(r => r.kind === 'character_sprite').frameIds, ['frame_0', 'frame_1'])
  const invalid = structuredClone(doc)
  invalid.assets[0].frames.forEach(f => { f.direction = 'up' })
  assert.match(validateDocument(invalid).issues[0].path, /spriteDirection/)
  person.schedule[0].anchorId = 'missing'
  assert.match(validateDocument(doc).issues[0].path, /schedule\[0\].anchorId/)
})

test('N05-3 Chrome 人物卡绑定外观、添加活动、预览和保存重开', async () => {
  await withBrowserSession(async ({ page, url }) => {
    const ui = await openMap(page, url, fixture())
    const open = async () => {
      await page.click('#cardOpen')
      await page.getByText('外观与方向动画', { exact: true }).click()
      await page.getByText('日程与条件覆盖', { exact: true }).click()
    }
    await open()
    await page.getByLabel('头像', { exact: true }).selectOption('atlas')
    await page.getByLabel('立绘', { exact: true }).selectOption('atlas')
    await page.getByLabel('方向动画', { exact: true }).selectOption('down')
    await page.waitForSelector('#cardFields canvas')
    await page.getByLabel('新活动').fill('巡河')
    await page.getByText('添加活动', { exact: true }).click()
    async function add(type, start, end, activity) {
      await page.getByText(type, { exact: true }).click()
      const row = page.locator('.schedule-row').last()
      await row.getByLabel('开始').fill(start)
      await row.getByLabel('结束').fill(end)
      await row.getByLabel('地图').selectOption('first')
      await row.getByLabel('锚点').selectOption('dock')
      await row.getByLabel('活动').selectOption(activity)
      return row
    }
    await add('添加日程', '08:00', '12:00', 'work')
    const override = await add('添加覆盖', '08:00', '10:00', 'rain')
    await override.getByLabel('条件').fill('雨')
    await override.getByLabel('优先级').fill('2')
    await page.getByText('预览日程', { exact: true }).click()
    assert.match(await page.innerText('#cardFields'), /普通日程 · 渡口 · 渡口 · 摆渡/)
    await page.getByLabel('生效条件').fill('雨')
    await page.getByText('预览日程', { exact: true }).click()
    assert.match(await page.innerText('#cardFields'), /雨 · 渡口 · 渡口 · 避雨/)
    await page.click('#cardSave')
    await ui.read()
    const id = await page.inputValue('#projects')
    const response = await fetch(url + '/projects', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, read: true }) })
    const doc = (await response.json()).data
    assert.equal(doc.activities.at(-1).name, '巡河')
    assert.equal(doc.characters[0].schedule.length, 2)
    assert.equal(doc.characters[0].spriteDirection, 'down')
    await page.reload()
    await page.waitForSelector('#v2BrushFrameList button')
    await open()
    assert.equal(await page.getByLabel('方向动画', { exact: true }).inputValue(), 'down')
    assert.equal(await page.locator('.schedule-row').count(), 2)
    await page.locator('.schedule-row').last().getByLabel('优先级').fill('2')
    const second = await add('添加覆盖', '09:00', '11:00', 'work')
    await second.getByLabel('条件').fill('风')
    await second.getByLabel('优先级').fill('2')
    await page.click('#cardSave')
    assert.match(await page.innerText('#cardStatus'), /冲突/)
    assert.equal(await ui.count(), 0)
  })
})