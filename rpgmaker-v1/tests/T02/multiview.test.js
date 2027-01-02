import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createEmptyDocumentV2, validateDocument } from '../../src/core/schema.js'
import { prepareSource, saveSource } from '../../src/text/source.js'
import { extractCandidates, mergeCandidates } from '../../src/text/offline.js'
import { createTimelineEvent, upsertTimelineEvent } from '../../src/timeline/events.js'
import {
  analyzeCharacterDeletionImpact,
  analyzeParticipantRemovalImpact,
  buildTimelineIndex,
  deleteCharacterWithCleanup,
  filterTimelineEvents,
  getCharacterEvents,
  getMapEvents,
  importEventCandidates,
  reorderUndeterminedEvent
} from '../../src/timeline/index.js'
import { sha256Hex } from '../../src/core/hash.js'
import { exportProjectBackup, restoreBackupZip } from '../../src/storage/backup.js'
import { createProjectRepository } from '../../src/storage/repository.js'
import { withBrowserSession } from '../helpers/browser.js'

const f7Bytes = fs.readFileSync(new URL('../fixtures/F7_narrative/story_crlf.txt', import.meta.url))
const f7Text = f7Bytes.toString('utf8')

function buildF7BaseDoc() {
  const { source } = prepareSource(f7Bytes, 'story_crlf.txt', 'utf-8')
  const extracted = extractCandidates(source, f7Text)
  const f7Sentences = [
    '三月初，阿舟在渡口遇见药师。',
    '次日，两人分别。',
    '数年后，药师独自返回。'
  ]
  const eventCands = f7Sentences.map(sentence => {
    const start = f7Text.indexOf(sentence)
    assert.ok(start >= 0, `F7 应包含「${sentence}」`)
    const end = start + sentence.length
    return {
      id: sha256Hex(JSON.stringify([source.id, source.revision, start, end, 'event', 'event'])),
      kind: 'event',
      field: 'event',
      value: sentence,
      origin: 'explicit',
      evidence: [{ sourceId: source.id, revision: source.revision, start, end }],
      status: 'pending'
    }
  })
  source.candidates = mergeCandidates(source, [...extracted.candidates, ...eventCands])

  let doc = saveSource(createEmptyDocumentV2('多视图年表工程'), source, 'proj_t02')
  doc.characters.push(
    {
      id: 'char_boatman',
      name: '林舟',
      aliases: ['阿舟'],
      role: '摆渡人',
      relationships: [{ targetId: 'char_healer', label: '同镇故人' }]
    },
    {
      id: 'char_healer',
      name: '林舟',
      aliases: ['北镇药师'],
      role: '药师',
      relationships: [{ targetId: 'char_boatman', label: '渡口旧识' }]
    }
  )
  doc.maps.push(
    {
      id: 'map_ferry',
      name: '渡口',
      width: 4,
      height: 4,
      tileWidth: 16,
      tileHeight: 16,
      layers: [{ id: 'layer_1', name: '地面', visible: true, locked: false, cells: Array(16).fill(null) }],
      collision: Array(16).fill(null),
      objects: [{ id: 'obj_npc_healer', kind: 'npc', x: 1, y: 1, characterId: 'char_healer' }]
    },
    {
      id: 'map_north',
      name: '北镇',
      width: 4,
      height: 4,
      tileWidth: 16,
      tileHeight: 16,
      layers: [{ id: 'layer_2', name: '地面', visible: true, locked: false, cells: Array(16).fill(null) }],
      collision: Array(16).fill(null),
      objects: []
    }
  )
  return { doc, source }
}

test('T02-1 模块级：两人一事单ID、多维筛选、未定手工排序不写日期、非标题去重重复导入与删人影响清单', () => {
  const { doc: baseDoc, source } = buildF7BaseDoc()

  // 1) 从 F7 候选首次导入：两人一事只生成一个事件 ID，并自动挂上两位参与人与渡口地图
  const firstImport = importEventCandidates(baseDoc, null, 'proj_t02')
  assert.ok(firstImport.created.length >= 1, '应成功导入 F7 事件候选')
  let doc = firstImport.doc
  const meetEvt = doc.events.find(e => e.title.includes('阿舟在渡口遇见药师'))
  assert.ok(meetEvt, '应导入「阿舟在渡口遇见药师」事件')
  assert.deepEqual([...meetEvt.participants].sort(), ['char_boatman', 'char_healer'])
  assert.equal(meetEvt.mapId, 'map_ferry')

  // 双向索引核对：两位参与人指向完全同一个事件 ID
  const idx0 = buildTimelineIndex(doc)
  const boatmanEvents = getCharacterEvents(doc, 'char_boatman', idx0)
  const healerEvents = getCharacterEvents(doc, 'char_healer', idx0)
  assert.ok(boatmanEvents.some(item => item.eventId === meetEvt.id))
  assert.ok(healerEvents.some(item => item.eventId === meetEvt.id))
  assert.equal(
    doc.events.filter(e => e.title.includes('阿舟在渡口遇见药师')).length,
    1,
    '两人一事必须只生成一个事件 ID'
  )

  // 2) 重复导入幂等：不新增重复事件（即使先改了标题，凭证据范围仍识别为同一事件！）
  const countBeforeRepeat = doc.events.length
  const repeat1 = importEventCandidates(doc, null, 'proj_t02')
  assert.equal(repeat1.created.length, 0, '重复导入不得新增事件')
  assert.equal(repeat1.doc.events.length, countBeforeRepeat)

  const renamedMeet = { ...meetEvt, title: '渡口初遇（已改标题）' }
  doc = upsertTimelineEvent(doc, renamedMeet, 'proj_t02').doc
  const repeatAfterRename = importEventCandidates(doc, null, 'proj_t02')
  assert.equal(repeatAfterRename.created.length, 0, '改标题后重复导入同来源证据仍不得新增重复事件')
  assert.equal(repeatAfterRename.doc.events.find(e => e.id === meetEvt.id).title, '渡口初遇（已改标题）')

  // 3) 严禁以标题单独去重：两条完全同标题「渡口会面」但时间/地点不同，必须保留两条不同 ID！
  const sameTitleImport = importEventCandidates(doc, [
    {
      title: '渡口会面',
      time: { type: 'exact', raw: '2026-03-01', precision: 'day', date: { year: 2026, month: 3, day: 1 } },
      participants: ['char_boatman'],
      mapId: 'map_ferry'
    },
    {
      title: '渡口会面',
      time: { type: 'exact', raw: '2026-04-05', precision: 'day', date: { year: 2026, month: 4, day: 5 } },
      participants: ['char_healer'],
      mapId: 'map_north'
    }
  ], 'proj_t02')
  assert.equal(sameTitleImport.created.length, 2, '同标题但不同时间/参与者的两件事不得被标题单独去重')
  doc = sameTitleImport.doc
  const sameTitleIds = doc.events.filter(e => e.title === '渡口会面').map(e => e.id)
  assert.equal(new Set(sameTitleIds).size, 2)

  // 再导入两条均无日期、无证据、无参与者、仅同标题「无名旧闻」的事件 -> 不得以标题单独去重！
  const unknownSameTitle = importEventCandidates(doc, [
    { title: '无名旧闻', time: { type: 'unknown', raw: '不详', precision: 'unknown' } },
    { title: '无名旧闻', time: { type: 'unknown', raw: '不详', precision: 'unknown' } }
  ], 'proj_t02')
  assert.equal(unknownSameTitle.created.length, 2, '仅有标题相同且时间不详的条目不得被按标题去重')
  doc = unknownSameTitle.doc

  // 4) 加入第一章证据的未定事件与第二条未定事件，验证按人物/地图/章节/时间筛选 + 未定手工排序
  const ch1Start = f7Text.indexOf('渡口的林舟')
  const ch1End = ch1Start + '渡口的林舟，乳名阿舟，是摆渡人。'.length
  const eU1 = createTimelineEvent({
    id: 'evt_u_alpha',
    title: '石碑传说甲',
    kind: 'history',
    time: { type: 'unknown', raw: '年代不详', precision: 'unknown' },
    participants: ['char_boatman'],
    mapId: 'map_ferry',
    evidence: [{ sourceId: source.id, revision: source.revision, start: ch1Start, end: ch1End }]
  })
  const eU2 = createTimelineEvent({
    id: 'evt_u_beta',
    title: '渡船旧俗乙',
    kind: 'history',
    time: { type: 'unknown', raw: '不详', precision: 'unknown' },
    participants: ['char_healer'],
    mapId: 'map_north'
  })
  doc = upsertTimelineEvent(doc, eU1, 'proj_t02').doc
  doc = upsertTimelineEvent(doc, eU2, 'proj_t02').doc

  // 按人物筛选
  const onlyHealer = filterTimelineEvents(doc, { characterId: 'char_healer' })
  assert.ok(onlyHealer.matchedIds.has(meetEvt.id))
  assert.ok(onlyHealer.matchedIds.has('evt_u_beta'))
  assert.ok(!onlyHealer.matchedIds.has('evt_u_alpha'))

  // 按地图筛选
  const onlyNorth = filterTimelineEvents(doc, { mapId: 'map_north' })
  assert.ok(onlyNorth.matchedIds.has('evt_u_beta'))
  assert.ok(!onlyNorth.matchedIds.has(meetEvt.id))

  // 按章节筛选（第一章 vs 第二章）
  const idx = buildTimelineIndex(doc)
  const ch1 = idx.chapters.find(c => c.title.includes('第一章'))
  const ch2 = idx.chapters.find(c => c.title.includes('第二章'))
  assert.ok(ch1 && ch2, 'F7 应识别第一章与第二章')
  const inCh1 = filterTimelineEvents(doc, { chapterKey: ch1.key }, idx)
  const inCh2 = filterTimelineEvents(doc, { chapterKey: ch2.key }, idx)
  assert.ok(inCh1.matchedIds.has('evt_u_alpha'))
  assert.ok(!inCh1.matchedIds.has(meetEvt.id))
  assert.ok(inCh2.matchedIds.has(meetEvt.id))
  assert.ok(!inCh2.matchedIds.has('evt_u_alpha'))

  // 按时间窗口筛选（2026-03-01 ~ 2026-03-31）：只命中 2026-03-01，绝不为不详事件伪造日期
  const marchWindow = filterTimelineEvents(doc, { dateFrom: '2026-03-01', dateTo: '2026-03-31' }, idx)
  assert.equal(marchWindow.ordered.length, 1)
  assert.equal(marchWindow.ordered[0].raw, '2026-03-01')
  assert.equal(marchWindow.unknown.length, 0)

  // 5) 未定分组拖动排序：仅改 extensions.timelineManualOrder，绝不改动 event.time 或写入日期！
  const eventsSnapshotBeforeDrag = JSON.stringify(doc.events)
  const reordered = reorderUndeterminedEvent(doc, 'evt_u_beta', 'evt_u_alpha', { position: 'before', projectId: 'proj_t02' })
  assert.equal(reordered.changed, true)
  assert.equal(JSON.stringify(reordered.doc.events), eventsSnapshotBeforeDrag, '手工排序不得修改 doc.events 或写入日期')
  const unknownIdsAfter = buildTimelineIndex(reordered.doc).resolved.unknown.map(x => x.eventId)
  assert.ok(unknownIdsAfter.indexOf('evt_u_beta') < unknownIdsAfter.indexOf('evt_u_alpha'))
  assert.equal(reordered.doc.events.find(e => e.id === 'evt_u_beta').time.type, 'unknown')
  assert.equal(reordered.doc.events.find(e => e.id === 'evt_u_beta').time.date, undefined)

  // 拒绝拖动已定日期事件
  const datedEvtId = sameTitleIds[0]
  assert.throws(
    () => reorderUndeterminedEvent(reordered.doc, datedEvtId, 'evt_u_alpha'),
    /仅未定/
  )

  // 6) 删除参与者先出影响清单 & 清理后文档有效
  const partImpact = analyzeParticipantRemovalImpact(reordered.doc, meetEvt.id, ['char_boatman'])
  assert.equal(partImpact.removed.length, 1)
  assert.equal(partImpact.removed[0].characterId, 'char_boatman')
  assert.equal(partImpact.willHaveZeroParticipants, false)

  const charImpact = analyzeCharacterDeletionImpact(reordered.doc, 'char_healer')
  assert.ok(charImpact.events.some(e => e.eventId === meetEvt.id))
  assert.equal(charImpact.relationships.length, 1)
  assert.equal(charImpact.mapObjects.length, 1)

  const deletedRes = deleteCharacterWithCleanup(reordered.doc, 'char_healer', 'proj_t02')
  assert.equal(validateDocument(deletedRes.doc).ok, true)
  assert.ok(!deletedRes.doc.characters.some(c => c.id === 'char_healer'))
  assert.deepEqual(deletedRes.doc.events.find(e => e.id === meetEvt.id).participants, ['char_boatman'])
  assert.equal(getMapEvents(deletedRes.doc, 'map_ferry').some(e => e.eventId === meetEvt.id), true)
})

test('T02-2 真实 Chrome：重复导入不增重、多维筛选、未定分组拖动排序、改标题多视图同步与事件/人物/地图/原文双向跳转', async () => {
  await withBrowserSession(async ({ page, url }) => {
    const { doc: initialDoc, source } = buildF7BaseDoc()

    // 创建 v2 工程并上传 F7 原文对象，确保原文证据可完整回查
    const created = await fetch(`${url}/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rev: 0, data: createEmptyDocumentV2('T02 浏览器多视图') })
    }).then(r => r.json())
    assert.ok(created.id)

    const upRes = await fetch(`${url}/projects/${created.id}/objects/${source.hash}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: f7Bytes
    })
    assert.equal(upRes.status, 200)

    const saved = await fetch(`${url}/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: created.id, rev: created.rev, data: { ...initialDoc, name: 'T02 浏览器多视图' } })
    }).then(r => r.json())
    assert.equal(saved.rev, 2)

    await page.goto(url, { waitUntil: 'networkidle' })
    await page.selectOption('#projects', created.id)
    await page.waitForFunction(() => document.querySelector('#timelineOpen')?.hidden === false)

    // 1) 打开年表，一键导入 F7 候选两次 -> 两人一事单 ID + 重复导入不新增重复事件
    await page.click('#timelineOpen')
    await page.waitForSelector('#timelineDialog[open]')
    await page.click('#evtImportAllBtn')
    await page.waitForFunction(() => Number(document.querySelector('#timelineCounts')?.dataset.total || 0) >= 1)
    const countAfterFirst = Number(await page.getAttribute('#timelineCounts', 'data-total'))

    await page.click('#evtImportAllBtn')
    await page.waitForFunction(() => (document.querySelector('#evtStatus')?.textContent || '').includes('未新增重复事件'))
    const countAfterSecond = Number(await page.getAttribute('#timelineCounts', 'data-total'))
    assert.equal(countAfterSecond, countAfterFirst, '重复点击一键导入不得新增重复事件')

    // 定位「阿舟在渡口遇见药师」事件卡片，确认两位参与人共享同一个事件 ID
    const meetCard = page.locator('.t01-event-card', { hasText: '阿舟在渡口遇见药师' })
    assert.equal(await meetCard.count(), 1, '两人一事在列表里只能有一个事件条目/ID')
    const meetEventId = await meetCard.getAttribute('data-event-id')
    assert.ok(meetEventId)

    // 2) 手工新建两条未定/不详事件（古碑甲、古碑乙）+ 一条确切日期事件（2026-03-01）
    await page.click('#evtNewBtn')
    await page.fill('#evtTitle', '古碑旧闻甲')
    await page.selectOption('#evtTimeType', 'unknown')
    await page.fill('#evtTimeRaw', '年代不详')
    await page.check('#evtParticipants input[data-participant-id="char_boatman"]')
    await page.selectOption('#evtMapId', 'map_ferry')
    await page.click('#evtSaveBtn')
    await page.waitForSelector('#timelineGroupUnknown .t01-event-card', { hasText: '古碑旧闻甲' })

    await page.click('#evtNewBtn')
    await page.fill('#evtTitle', '古碑旧闻乙')
    await page.selectOption('#evtTimeType', 'unknown')
    await page.fill('#evtTimeRaw', '不详')
    await page.check('#evtParticipants input[data-participant-id="char_healer"]')
    await page.selectOption('#evtMapId', 'map_north')
    await page.click('#evtSaveBtn')
    await page.waitForFunction(() => document.querySelectorAll('#timelineGroupUnknown .t01-event-card').length === 2)

    await page.click('#evtNewBtn')
    await page.fill('#evtTitle', '春汛启程')
    await page.selectOption('#evtTimeType', 'exact')
    await page.fill('#evtTimeRaw', '2026-03-01')
    await page.fill('#evtExactYear', '2026')
    await page.fill('#evtExactMonth', '3')
    await page.fill('#evtExactDay', '1')
    await page.check('#evtParticipants input[data-participant-id="char_boatman"]')
    await page.selectOption('#evtMapId', 'map_ferry')
    await page.click('#evtSaveBtn')
    await page.waitForSelector('#timelineGroupOrdered .t01-event-card')

    // 3) 测试未定分组拖动排序（只改变手工排序，绝不写入日期）
    const unknownOrderBefore = await page.locator('#timelineGroupUnknown .t01-event-card .t01-event-title').allTextContents()
    assert.equal(unknownOrderBefore.length, 2)
    const firstUnknownId = await page.locator('#timelineGroupUnknown .t01-event-card').nth(0).getAttribute('data-event-id')
    const secondUnknownId = await page.locator('#timelineGroupUnknown .t01-event-card').nth(1).getAttribute('data-event-id')

    // 使用真实 HTML5 拖放：将第 1 张卡拖到第 0 张卡上
    await page.dragAndDrop(
      `#timelineGroupUnknown .t01-event-card[data-event-id="${secondUnknownId}"]`,
      `#timelineGroupUnknown .t01-event-card[data-event-id="${firstUnknownId}"]`
    )
    await page.waitForFunction((expectedFirst) => {
      const first = document.querySelector('#timelineGroupUnknown .t01-event-card')
      return first?.getAttribute('data-event-id') === expectedFirst
    }, secondUnknownId)
    const unknownOrderAfter = await page.locator('#timelineGroupUnknown .t01-event-card').evaluateAll(
      nodes => nodes.map(n => n.getAttribute('data-event-id'))
    )
    assert.deepEqual(unknownOrderAfter, [secondUnknownId, firstUnknownId])

    // 确认已定日期卡片不可拖动
    const orderedDraggable = await page.locator('#timelineGroupOrdered .t01-event-card').first().getAttribute('draggable')
    assert.notEqual(orderedDraggable, 'true')

    // 4) 多维筛选：按人物、地图、章节、时间区间筛选并重置
    await page.selectOption('#tlFilterChar', 'char_healer')
    assert.equal(await page.locator('#timelineGroupOrdered .t01-event-card').count(), 0)
    assert.equal(await page.locator('#timelineGroupUnknown .t01-event-card').count(), 1)
    assert.match(await page.locator('#timelineGroupUnknown').innerText(), /古碑旧闻乙/)

    await page.click('#tlFilterReset')
    await page.selectOption('#tlFilterMap', 'map_north')
    assert.equal(await page.locator('#timelineGroupUnknown .t01-event-card').count(), 1)
    assert.match(await page.locator('#timelineGroupUnknown').innerText(), /古碑旧闻乙/)

    await page.click('#tlFilterReset')
    // 选第二章
    const ch2Val = await page.locator('#tlFilterChapter option', { hasText: '第二章' }).getAttribute('value')
    assert.ok(ch2Val)
    await page.selectOption('#tlFilterChapter', ch2Val)
    assert.equal(await page.locator(`.t01-event-card[data-event-id="${meetEventId}"]`).count(), 1)
    assert.equal(await page.locator('#timelineGroupUnknown .t01-event-card').count(), 0)

    await page.click('#tlFilterReset')
    await page.fill('#tlFilterDateFrom', '2026-03-01')
    await page.fill('#tlFilterDateTo', '2026-03-10')
    assert.equal(await page.locator('#timelineGroupOrdered .t01-event-card').count(), 1)
    assert.equal(await page.locator('#timelineGroupUnknown .t01-event-card').count(), 0)
    await page.click('#tlFilterReset')

    // 5) 改标题 -> 两处（年表 + 两位人物详情 + 地图侧栏）立即同步 + 全链路双向跳转
    await page.click(`.t01-event-card[data-event-id="${meetEventId}"] .t01-event-title`)
    await page.fill('#evtTitle', '三月初渡口重逢（已同步）')
    await page.click('#evtSaveBtn')
    await page.waitForSelector(`.t01-event-card[data-event-id="${meetEventId}"]`, { hasText: '三月初渡口重逢（已同步）' })

    // 事件跳人物（摆渡人）
    await page.click(`.t01-event-card[data-event-id="${meetEventId}"] button[data-jump-character-id="char_boatman"]`)
    await page.waitForSelector('#cardDialog[open]')
    assert.equal(await page.locator('#cardPerson').inputValue(), 'char_boatman')
    const boatmanCardEvt = page.locator(`#cardEventsList .t02-rel-event-row[data-event-id="${meetEventId}"]`)
    assert.equal(await boatmanCardEvt.count(), 1)
    assert.match(await boatmanCardEvt.innerText(), /三月初渡口重逢（已同步）/)

    // 切到另一位参与者（药师），验证同一事件 ID 与同步后的新标题
    await page.selectOption('#cardPerson', 'char_healer')
    const healerCardEvt = page.locator(`#cardEventsList .t02-rel-event-row[data-event-id="${meetEventId}"]`)
    assert.equal(await healerCardEvt.count(), 1)
    assert.match(await healerCardEvt.innerText(), /三月初渡口重逢（已同步）/)

    // 在人物详情里点击「回原文」-> 打开原文高亮
    await page.click(`#cardEventsList .t02-rel-event-row[data-event-id="${meetEventId}"] button.t02-link-source`)
    await page.waitForSelector('#evidenceDialog[open]')
    await page.waitForFunction(() => (document.querySelector('#evidenceText mark')?.textContent || '').includes('三月初'))
    await page.click('#evidenceClose')

    // 人物回事件 -> 自动打开年表面板并载入该事件
    await page.click(`#cardEventsList button[data-jump-event-id="${meetEventId}"]`)
    await page.waitForSelector('#timelineDialog[open]')
    assert.equal(await page.locator('#evtTitle').inputValue(), '三月初渡口重逢（已同步）')

    // 事件跳地图 -> 关闭年表并聚焦渡口地图，地图侧栏同步展示新标题且可回原文
    await page.click(`.t01-event-card[data-event-id="${meetEventId}"] button[data-jump-map-id="map_ferry"]`)
    await page.waitForSelector('#timelineDialog', { state: 'hidden' })
    const mapSidebarEvt = page.locator(`#mapEventsList .t02-map-event-card[data-event-id="${meetEventId}"]`)
    assert.equal(await mapSidebarEvt.count(), 1)
    assert.match(await mapSidebarEvt.innerText(), /三月初渡口重逢（已同步）/)

    // 地图侧栏点击「回原文」-> 高亮原文
    await page.click(`#mapEventsList .t02-map-event-card[data-event-id="${meetEventId}"] button.t02-link-source`)
    await page.waitForSelector('#evidenceDialog[open]')
    await page.waitForFunction(() => (document.querySelector('#evidenceText mark')?.textContent || '').includes('三月初'))
    await page.click('#evidenceClose')

    // 保存工程并刷新重开：验证手工排序持久化且未定事件绝无写入日期
    await page.click('#save')
    await page.waitForFunction(() => (document.querySelector('#status')?.textContent || '').includes('已保存 · v3'))

    const reloaded = await fetch(`${url}/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: created.id, read: true })
    }).then(r => r.json())
    assert.deepEqual(reloaded.data.extensions.timelineManualOrder, [secondUnknownId, firstUnknownId])
    for (const uid of [firstUnknownId, secondUnknownId]) {
      const evt = reloaded.data.events.find(e => e.id === uid)
      assert.equal(evt.time.type, 'unknown')
      assert.equal(evt.time.date, undefined)
      assert.equal('triggerDay' in evt, false)
    }

    await page.reload({ waitUntil: 'networkidle' })
    await page.selectOption('#projects', created.id)
    await page.waitForFunction(() => document.querySelector('#timelineOpen')?.hidden === false)
    await page.click('#timelineOpen')
    await page.waitForSelector('#timelineDialog[open]')
    const persistedOrder = await page.locator('#timelineGroupUnknown .t01-event-card').evaluateAll(
      nodes => nodes.map(n => n.getAttribute('data-event-id'))
    )
    assert.deepEqual(persistedOrder, [secondUnknownId, firstUnknownId])
  })
})

test('T02-3 真实 Chrome：删除参与者与删除人物先出影响清单、取消零改动、确认后撤销完整恢复与备份往返', async () => {
  await withBrowserSession(async ({ page, url, root }) => {
    const { doc: baseDoc, source } = buildF7BaseDoc()
    const seeded = importEventCandidates(baseDoc, null, 'proj_t02_del').doc
    const meetEvt = seeded.events.find(e => e.title.includes('阿舟在渡口遇见药师'))
    assert.ok(meetEvt)

    const created = await fetch(`${url}/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rev: 0, data: createEmptyDocumentV2('T02 删人与撤销恢复') })
    }).then(r => r.json())

    await fetch(`${url}/projects/${created.id}/objects/${source.hash}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: f7Bytes
    })

    await fetch(`${url}/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: created.id, rev: created.rev, data: { ...seeded, name: 'T02 删人与撤销恢复' } })
    })

    await page.goto(url, { waitUntil: 'networkidle' })
    await page.selectOption('#projects', created.id)
    await page.waitForFunction(() => document.querySelector('#timelineOpen')?.hidden === false)

    // 1) 在年表面板取消勾选一名参与者 -> 必须先弹出影响清单！
    await page.click('#timelineOpen')
    await page.waitForSelector('#timelineDialog[open]')
    await page.click(`.t01-event-card[data-event-id="${meetEvt.id}"] .t01-event-title`)
    await page.uncheck('#evtParticipants input[data-participant-id="char_boatman"]')
    await page.click('#evtSaveBtn')
    await page.waitForSelector('#impactConfirmDialog[open]')
    const removeListText = await page.locator('#impactConfirmList').innerText()
    assert.match(removeListText, /林舟/)
    assert.match(removeListText, /阿舟在渡口遇见药师/)

    // 取消 -> 参与者保持不变
    await page.click('#impactConfirmCancel')
    await page.waitForSelector('#impactConfirmDialog', { state: 'hidden' })
    assert.equal(
      await page.locator(`.t01-event-card[data-event-id="${meetEvt.id}"] button[data-jump-character-id="char_boatman"]`).count(),
      1,
      '取消移除参与者后不得改动事件'
    )

    // 再次保存并确认 -> 参与者移除；关闭后按主界面「撤销」-> 完整恢复！
    await page.click('#evtSaveBtn')
    await page.waitForSelector('#impactConfirmDialog[open]')
    await page.click('#impactConfirmOk')
    await page.waitForFunction(eid => {
      return document.querySelectorAll(`.t01-event-card[data-event-id="${eid}"] button[data-jump-character-id="char_boatman"]`).length === 0
    }, meetEvt.id)
    await page.click('#timelineClose')

    await page.click('#undo')
    await page.click('#timelineOpen')
    await page.waitForSelector('#timelineDialog[open]')
    assert.equal(
      await page.locator(`.t01-event-card[data-event-id="${meetEvt.id}"] button[data-jump-character-id="char_boatman"]`).count(),
      1,
      '撤销后被移除的参与者必须完整恢复'
    )

    // 2) 跳转到人物详情并点击「删除人物」-> 必须先弹出完整影响清单（含事件/关系/地图对象）
    await page.click(`.t01-event-card[data-event-id="${meetEvt.id}"] button[data-jump-character-id="char_healer"]`)
    await page.waitForSelector('#cardDialog[open]')
    await page.click('#cardDeleteBtn')
    await page.waitForSelector('#impactConfirmDialog[open]')
    const delCharImpact = await page.locator('#impactConfirmList').innerText()
    assert.match(delCharImpact, /阿舟在渡口遇见药师/)
    assert.match(delCharImpact, /地图「渡口」/)
    assert.match(delCharImpact, /同镇故人/)

    // 取消 -> 人物未删除
    await page.click('#impactConfirmCancel')
    await page.waitForSelector('#impactConfirmDialog', { state: 'hidden' })
    assert.equal(await page.locator('#cardPerson option').count(), 2)

    // 再次删除并确认 -> 人物删除且地图侧栏事件仅余 1 位参与者
    await page.click('#cardDeleteBtn')
    await page.waitForSelector('#impactConfirmDialog[open]')
    await page.click('#impactConfirmOk')
    await page.waitForSelector('#cardDialog', { state: 'hidden' })
    assert.equal(
      await page.locator(`#mapEventsList .t02-map-event-card[data-event-id="${meetEvt.id}"] button[data-jump-character-id="char_healer"]`).count(),
      0
    )

    // 按主界面「撤销」-> 人物与所有双向事件关联完整恢复！
    await page.click('#undo')
    assert.equal(
      await page.locator(`#mapEventsList .t02-map-event-card[data-event-id="${meetEvt.id}"] button[data-jump-character-id="char_healer"]`).count(),
      1,
      '撤销删除人物后，地图侧栏与年表中的人物参与关系必须完整恢复'
    )

    // 3) 保存并做 B07 备份恢复往返验证
    await page.click('#save')
    await page.waitForFunction(() => (document.querySelector('#status')?.textContent || '').includes('已保存'))

    const repo = createProjectRepository(root)
    const exported = await exportProjectBackup(repo, created.id, { includeHistory: true })
    const restoreDir = fs.mkdtempSync(path.join(os.tmpdir(), 't02-restore-'))
    try {
      const restoreRepo = createProjectRepository(restoreDir)
      const restored = await restoreBackupZip(restoreRepo, exported.zipBuffer)
      assert.equal(validateDocument(restored.data).ok, true)
      assert.equal(restored.data.characters.length, 2)
      const restoredMeet = restored.data.events.find(e => e.id === meetEvt.id)
      assert.ok(restoredMeet)
      assert.deepEqual([...restoredMeet.participants].sort(), ['char_boatman', 'char_healer'])
    } finally {
      fs.rmSync(restoreDir, { recursive: true, force: true })
    }
  })
})
