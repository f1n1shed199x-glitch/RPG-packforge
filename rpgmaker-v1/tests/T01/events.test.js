import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createEmptyDocumentV2, validateDocument } from '../../src/core/schema.js'
import { prepareSource, saveSource } from '../../src/text/source.js'
import {
  createTimelineEvent,
  listEventCandidatesFromDoc,
  parseRawTimeHint,
  removeTimelineEvent,
  resolveTimeline,
  upsertTimelineEvent
} from '../../src/timeline/events.js'
import { exportProjectBackup, restoreBackupZip } from '../../src/storage/backup.js'
import { createProjectRepository } from '../../src/storage/repository.js'
import { withBrowserSession } from '../helpers/browser.js'
import { openMap, sample } from '../map-sample.js'

const f7Bytes = fs.readFileSync(new URL('../fixtures/F7_narrative/story_crlf.txt', import.meta.url))
const f7Text = f7Bytes.toString('utf8')

test('T01-1 模块级：绝对/区间/相对/未知事件、部分推算不补年份、解析序不代时间序、缺锚转待解与完整循环链提示', () => {
  const { source } = prepareSource(f7Bytes, 'story_crlf.txt', 'utf-8')
  let doc = saveSource(createEmptyDocumentV2('年表测试'), source, 'proj_t01')
  doc.characters.push(
    { id: 'char_boatman', name: '林舟', role: '摆渡人' },
    { id: 'char_healer', name: '林舟', role: '药师' }
  )
  doc.maps.push({
    id: 'map_ferry',
    name: '青溪渡口',
    width: 4,
    height: 4,
    tileWidth: 16,
    tileHeight: 16,
    layers: [{ id: 'layer_1', name: '地面', visible: true, locked: false, cells: Array(16).fill(null) }],
    collision: Array(16).fill(null),
    objects: []
  })

  // 1) 原文时间识别提示：绝不补年份，绝不把「数年后」改写成 3 年
  const hintMonth = parseRawTimeHint('三月初')
  assert.equal(hintMonth.type, 'exact')
  assert.equal(hintMonth.raw, '三月初')
  assert.equal(hintMonth.date.month, 3)
  assert.equal(hintMonth.date.year, undefined)

  const hintNextDay = parseRawTimeHint('次日')
  assert.equal(hintNextDay.type, 'relative')
  assert.equal(hintNextDay.raw, '次日')
  assert.deepEqual(hintNextDay.offset, { amount: 1, unit: 'day', vague: false })

  const hintYearsLater = parseRawTimeHint('数年后')
  assert.equal(hintYearsLater.type, 'relative')
  assert.equal(hintYearsLater.raw, '数年后')
  assert.equal(hintYearsLater.offset.amount, null)
  assert.equal(hintYearsLater.offset.unit, 'year')
  assert.equal(hintYearsLater.offset.vague, true)

  const hintUnknown = parseRawTimeHint('不详')
  assert.equal(hintUnknown.type, 'unknown')
  assert.equal(hintUnknown.raw, '不详')

  const hintRange = parseRawTimeHint('2026-02-10 ~ 2026-02-15')
  assert.equal(hintRange.type, 'range')
  assert.deepEqual(hintRange.start, { year: 2026, month: 2, day: 10 })
  assert.deepEqual(hintRange.end, { year: 2026, month: 2, day: 15 })

  const meetStart = f7Text.indexOf('三月初，阿舟在渡口遇见药师。')
  const meetEnd = meetStart + '三月初，阿舟在渡口遇见药师。'.length
  assert.ok(meetStart > 0)

  // 2) 故意按乱序（非时间序）写入：不详 -> 数年后 -> 次日 -> 2026-03-01 -> 2026-02-10~15 -> 无年份「三月初」及其「次日」
  const eUnknown = createTimelineEvent({
    id: 'evt_unknown',
    title: '古碑旧闻',
    kind: 'history',
    time: { type: 'unknown', raw: '不详', precision: 'unknown' },
    participants: ['char_boatman'],
    locationText: '荒碑坡'
  })
  const eYearsLater = createTimelineEvent({
    id: 'evt_years',
    title: '药师独自返回',
    kind: 'history',
    time: {
      type: 'relative',
      raw: '数年后',
      precision: 'vague',
      anchorId: 'evt_next_day',
      relation: 'after',
      offset: { amount: null, unit: 'year', vague: true }
    },
    participants: ['char_healer'],
    causes: ['evt_next_day']
  })
  const eNextDay = createTimelineEvent({
    id: 'evt_next_day',
    title: '渡口分别',
    kind: 'history',
    time: {
      type: 'relative',
      raw: '次日',
      precision: 'day',
      anchorId: 'evt_dated',
      relation: 'after',
      offset: { amount: 1, unit: 'day', vague: false }
    },
    participants: ['char_boatman', 'char_healer'],
    causes: ['evt_dated'],
    effects: ['evt_years']
  })
  const eDated = createTimelineEvent({
    id: 'evt_dated',
    title: '青溪初遇',
    kind: 'history',
    time: {
      type: 'exact',
      raw: '2026年3月1日',
      precision: 'day',
      date: { year: 2026, month: 3, day: 1 }
    },
    participants: ['char_boatman', 'char_healer'],
    mapId: 'map_ferry',
    locationText: '青溪渡口',
    effects: ['evt_next_day'],
    evidence: [{ sourceId: source.id, revision: source.revision, start: meetStart, end: meetEnd }]
  })
  const eRange = createTimelineEvent({
    id: 'evt_range',
    title: '春汛修船',
    kind: 'history',
    time: {
      type: 'range',
      raw: '2026-02-10 ~ 2026-02-15',
      precision: 'day',
      start: { year: 2026, month: 2, day: 10 },
      end: { year: 2026, month: 2, day: 15 }
    },
    participants: ['char_boatman']
  })
  const ePartialMonth = createTimelineEvent({
    id: 'evt_partial_month',
    title: '三月初残卷记事',
    kind: 'history',
    time: { type: 'exact', raw: '三月初', precision: 'month', date: { month: 3 } },
    participants: ['char_boatman']
  })
  const ePartialNextDay = createTimelineEvent({
    id: 'evt_partial_next',
    title: '残卷次日',
    kind: 'history',
    time: {
      type: 'relative',
      raw: '次日',
      precision: 'day',
      anchorId: 'evt_partial_month',
      relation: 'after',
      offset: { amount: 1, unit: 'day', vague: false }
    },
    participants: ['char_boatman']
  })

  for (const evt of [eUnknown, eYearsLater, eNextDay, eDated, eRange, ePartialMonth, ePartialNextDay]) {
    assert.equal('triggerDay' in evt, false, '史实事件绝不沿用旧 triggerDay')
    doc = upsertTimelineEvent(doc, evt, 'proj_t01').doc
  }
  assert.equal(validateDocument(doc).ok, true)

  const resolved = resolveTimeline(doc.events)

  // 解析/写入顺序绝不替代时间顺序：ordered 必须严格按 2026-02-10~15 -> 2026-03-01 -> 2026-03-02 排序
  assert.deepEqual(
    resolved.ordered.map(r => r.eventId),
    ['evt_range', 'evt_dated', 'evt_next_day']
  )
  assert.deepEqual(resolved.byId.get('evt_next_day').resolvedDate, { year: 2026, month: 3, day: 2 })
  assert.equal(resolved.byId.get('evt_next_day').raw, '次日')

  // 「数年后」只保留可确定下界（晚于 2026-03-02），绝不编造具体年份
  const yearsRes = resolved.byId.get('evt_years')
  assert.equal(yearsRes.status, 'partial')
  assert.equal(yearsRes.group, 'relativeOnly')
  assert.equal(yearsRes.resolvedDate, null)
  assert.equal(yearsRes.earliestAfter, '2026-03-02')
  assert.doesNotMatch(yearsRes.displayText, /2029|三年/)

  // 「三月初」及锚定于它的「次日」均不补年份
  assert.equal(resolved.byId.get('evt_partial_month').status, 'partial')
  assert.equal(resolved.byId.get('evt_partial_month').resolvedDate.year, undefined)
  assert.equal(resolved.byId.get('evt_partial_next').status, 'relative_only')
  assert.equal(resolved.byId.get('evt_partial_next').resolvedDate, null)

  // 「不详」独立归入 unknown 分组
  assert.deepEqual(resolved.unknown.map(r => r.eventId), ['evt_unknown'])

  // 3) 缺锚转待解：包括显式未选锚点、引用被删锚点、以及锚点本身时间不详
  const eNoAnchor = createTimelineEvent({
    id: 'evt_no_anchor',
    title: '无锚相对事件',
    time: { type: 'relative', raw: '三日后', precision: 'day', anchorId: null, relation: 'after', offset: { amount: 3, unit: 'day', vague: false } }
  })
  const eAnchorUnknown = createTimelineEvent({
    id: 'evt_anchor_unknown',
    title: '古碑次日',
    time: { type: 'relative', raw: '次日', precision: 'day', anchorId: 'evt_unknown', relation: 'after', offset: { amount: 1, unit: 'day', vague: false } }
  })
  let docPending = upsertTimelineEvent(doc, eNoAnchor, 'proj_t01').doc
  docPending = upsertTimelineEvent(docPending, eAnchorUnknown, 'proj_t01').doc
  // 删除 evt_dated 后，依赖它的 evt_next_day 与 evt_years 自动转待解
  docPending = removeTimelineEvent(docPending, 'evt_dated', 'proj_t01')
  assert.equal(validateDocument(docPending).ok, true)

  const pendingRes = resolveTimeline(docPending.events)
  assert.equal(pendingRes.byId.get('evt_no_anchor').status, 'unresolved_missing_anchor')
  assert.equal(pendingRes.byId.get('evt_next_day').status, 'unresolved_missing_anchor')
  assert.equal(pendingRes.byId.get('evt_next_day').missingAnchorId, 'evt_dated')
  assert.equal(pendingRes.byId.get('evt_years').status, 'unresolved_missing_anchor')
  assert.equal(pendingRes.byId.get('evt_anchor_unknown').status, 'unresolved_anchor_unknown')

  // 4) 循环引用提示完整链：3 节点时间锚点环 + 自环 + 前因后果环
  const cycA = createTimelineEvent({
    id: 'evt_cyc_a',
    title: '事件甲',
    time: { type: 'relative', raw: '次日', precision: 'day', anchorId: 'evt_cyc_c', relation: 'after', offset: { amount: 1, unit: 'day', vague: false } },
    causes: ['evt_cyc_c']
  })
  const cycB = createTimelineEvent({
    id: 'evt_cyc_b',
    title: '事件乙',
    time: { type: 'relative', raw: '次日', precision: 'day', anchorId: 'evt_cyc_a', relation: 'after', offset: { amount: 1, unit: 'day', vague: false } },
    causes: ['evt_cyc_a']
  })
  const cycC = createTimelineEvent({
    id: 'evt_cyc_c',
    title: '事件丙',
    time: { type: 'relative', raw: '次日', precision: 'day', anchorId: 'evt_cyc_b', relation: 'after', offset: { amount: 1, unit: 'day', vague: false } },
    causes: ['evt_cyc_b']
  })
  const cycSelf = createTimelineEvent({
    id: 'evt_cyc_self',
    title: '自指事件',
    time: { type: 'relative', raw: '同日', precision: 'day', anchorId: 'evt_cyc_self', relation: 'same', offset: { amount: 0, unit: 'day', vague: false } }
  })

  const cycResolved = resolveTimeline([cycA, cycB, cycC, cycSelf])
  assert.equal(cycResolved.anchorCycles.length, 2)
  const threeCycle = cycResolved.anchorCycles.find(c => c.chain.length === 4)
  assert.ok(threeCycle, '应检出完整的 3 节点闭合循环链（含收尾节点共 4 项）')
  assert.equal(threeCycle.chain[0], threeCycle.chain.at(-1))
  assert.ok(threeCycle.labels.includes('事件甲') && threeCycle.labels.includes('事件乙') && threeCycle.labels.includes('事件丙'))
  assert.equal(cycResolved.byId.get('evt_cyc_a').status, 'unresolved_cycle')
  assert.equal(cycResolved.byId.get('evt_cyc_b').status, 'unresolved_cycle')
  assert.equal(cycResolved.byId.get('evt_cyc_c').status, 'unresolved_cycle')
  assert.equal(cycResolved.byId.get('evt_cyc_self').status, 'unresolved_cycle')
  assert.deepEqual(cycResolved.byId.get('evt_cyc_self').cycleChain, ['evt_cyc_self', 'evt_cyc_self'])
  assert.equal(cycResolved.causalCycles.length, 1)
  assert.equal(cycResolved.causalCycles[0].chain.length, 4)

  // 5) 负例：非法时间区间（结束早于开始）与非法时间类型应被拒绝
  assert.throws(
    () => upsertTimelineEvent(doc, {
      title: '倒置区间',
      time: {
        type: 'range',
        raw: '2026-03-10 ~ 2026-03-01',
        start: { year: 2026, month: 3, day: 10 },
        end: { year: 2026, month: 3, day: 1 }
      }
    }, 'proj_t01'),
    /range_end_before_start/
  )
  const badDoc = structuredClone(doc)
  badDoc.events[0].time.type = 'trigger_day'
  assert.equal(validateDocument(badDoc).ok, false)
})

test('T01-2 Chrome 实测：F7 候选载入与证据回查、乱序录入 4 类事件（日期/次日/数年后/不详）、时间序推算、保存重开与 B07 备份往返', async () => {
  await withBrowserSession(async ({ page, url, root }) => {
    await openMap(page, url, sample())
    const projectId = await page.inputValue('#projects')

    // 导入 F7 原文并运行两阶段离线模拟提取，获取人物与第 2 章事件候选（三月初 / 次日 / 数年后）
    await page.click('#sourceOpen')
    await page.locator('#sourceInput').setInputFiles({
      name: 'story_crlf.txt',
      buffer: f7Bytes,
      mimeType: 'text/plain'
    })
    await page.click('#sourceConfirm')
    await page.waitForSelector('#sourceDialog', { state: 'hidden' })

    await page.click('#sourceOpen')
    await page.selectOption('#sourceSelect', { label: 'story_crlf.txt' })
    await page.click('#aiExtractOpen')
    await page.waitForSelector('#n06JobPanel')
    await page.click('#n06ScopeClearBtn')
    await page.locator('#n06SegmentList input[data-segment-index="1"]').check()
    await page.locator('#n06SegmentList input[data-segment-index="3"]').check()
    await page.selectOption('#n06MockScenario', 'normal')
    await page.click('#n06StartBtn')
    await page.waitForFunction(() => document.querySelector('#n06Status')?.dataset.jobStage === 'completed')
    await page.click('#n06ApplyBtn')
    await page.waitForSelector('#n06JobPanel', { state: 'detached' })

    // 登记两位人物（摆渡人林舟 & 药师林舟）
    await page.click('#registryOpen')
    await page.waitForSelector('#registryCommit')
    const roleSel1 = page.locator('#registryPanel select[data-field="role"]')
    if (await roleSel1.count()) await roleSel1.first().selectOption('accept')
    await page.click('#registryCommit')

    await page.click('#registryOpen')
    await page.waitForSelector('#registryCandidate')
    const candVals = await page.locator('#registryCandidate option').evaluateAll(opts => opts.map(o => o.value))
    await page.selectOption('#registryCandidate', candVals[1])
    const roleSel2 = page.locator('#registryPanel select[data-field="role"]')
    if (await roleSel2.count()) await roleSel2.first().selectOption('accept')
    await page.click('#registryCommit')

    // 从原文库直接跳转打开年表事件弹窗
    await page.click('#sourceToTimelineBtn')
    await page.waitForSelector('#timelineDialog[open]')

    // 校验 F7 事件候选已列出（三月初 / 次日 / 数年后）
    const candCount = await page.locator('#timelineCandidates .t01-cand-row').count()
    assert.ok(candCount >= 3, '应列出 F7 第 2 章的 3 条事件候选')

    // 点击载入「三月初，阿舟在渡口遇见药师。」：验证自动保留原句、不补年份、自带证据且可回查高亮原文
    const firstCandRow = page.locator('#timelineCandidates .t01-cand-row', { hasText: '三月初' }).first()
    await firstCandRow.locator('button', { hasText: '载入表单' }).click()
    assert.equal(await page.inputValue('#evtTimeRaw'), '三月初')
    assert.equal(await page.inputValue('#evtExactYear'), '')
    assert.equal(await page.inputValue('#evtExactMonth'), '3')
    assert.equal(await page.locator('#evtEvidenceList .t01-evidence-row').count(), 1)

    // 点击证据按钮打开原文高亮弹窗再关闭
    await page.locator('#evtEvidenceList .t01-evidence-row button').first().click()
    await page.waitForSelector('#evidenceDialog[open]')
    await page.waitForFunction(() => document.querySelector('#evidenceText mark')?.textContent?.includes('三月初'))
    await page.click('#evidenceClose')
    await page.waitForSelector('#evidenceDialog', { state: 'hidden' })

    // 现在故意按非时间序（乱序）录入 4 类事件：
    // (1) 不详
    await page.click('#evtNewBtn')
    await page.fill('#evtTitle', '古碑旧闻')
    await page.selectOption('#evtTimeType', 'unknown')
    await page.fill('#evtTimeRaw', '不详')
    await page.fill('#evtLocationText', '荒碑坡')
    await page.click('#evtSaveBtn')
    await page.waitForFunction(() => document.querySelector('#timelineCounts')?.dataset.unknown === '1')

    // (2) 数年后（先暂不选锚点 -> 验证自动转待解，随后补绑锚点）
    await page.click('#evtNewBtn')
    await page.fill('#evtTitle', '药师独自返回')
    await page.selectOption('#evtTimeType', 'relative')
    await page.fill('#evtTimeRaw', '数年后')
    await page.check('#evtOffsetVague')
    await page.selectOption('#evtOffsetUnit', 'year')
    await page.click('#evtSaveBtn')
    await page.waitForFunction(() => document.querySelector('#timelineCounts')?.dataset.pending === '1')

    // (3) 有明确日期（2026-03-01）+ 绑定双人物 + 地图 + 地点 + 原文证据（从候选载入证据后改写为 2026年3月1日）
    await firstCandRow.locator('button', { hasText: '载入表单' }).click()
    await page.fill('#evtTitle', '渡口初遇')
    await page.selectOption('#evtTimeType', 'exact')
    await page.fill('#evtTimeRaw', '2026年3月1日')
    await page.selectOption('#evtPrecision', 'day')
    await page.fill('#evtExactYear', '2026')
    await page.fill('#evtExactMonth', '3')
    await page.fill('#evtExactDay', '1')
    const mapOpts = await page.locator('#evtMapId option').evaluateAll(opts => opts.map(o => o.value).filter(Boolean))
    if (mapOpts.length) await page.selectOption('#evtMapId', mapOpts[0])
    await page.fill('#evtLocationText', '青溪渡口')
    const partChecks = page.locator('#evtParticipants input[type="checkbox"]')
    const partCount = await partChecks.count()
    assert.equal(partCount, 2)
    await partChecks.nth(0).check()
    await partChecks.nth(1).check()
    await page.click('#evtSaveBtn')
    await page.waitForFunction(() => document.querySelector('#timelineCounts')?.dataset.ordered === '1')

    // (4) 次日（锚定「渡口初遇」，+1 天，前因为「渡口初遇」）
    await page.click('#evtNewBtn')
    await page.fill('#evtTitle', '两人分别')
    await page.selectOption('#evtTimeType', 'relative')
    await page.fill('#evtTimeRaw', '次日')
    await page.click('#evtParseHintBtn')
    const anchorMeetVal = await page.locator('#evtAnchorId option', { hasText: '渡口初遇' }).getAttribute('value')
    assert.ok(anchorMeetVal)
    await page.selectOption('#evtAnchorId', anchorMeetVal)
    await page.locator('#evtCauses label', { hasText: '渡口初遇' }).locator('input').check()
    await page.click('#evtSaveBtn')
    await page.waitForFunction(() => document.querySelector('#timelineCounts')?.dataset.ordered === '2')

    // 回头把「药师独自返回」锚定到「两人分别」
    await page.locator('#timelineGroupPending .t01-event-title', { hasText: '药师独自返回' }).click()
    const anchorLeaveVal = await page.locator('#evtAnchorId option', { hasText: '两人分别' }).getAttribute('value')
    assert.ok(anchorLeaveVal)
    await page.selectOption('#evtAnchorId', anchorLeaveVal)
    await page.locator('#evtCauses label', { hasText: '两人分别' }).locator('input').check()
    await page.click('#evtSaveBtn')
    await page.waitForFunction(() => document.querySelector('#timelineCounts')?.dataset.relativeOnly === '1')

    // 核对页面实时分组与推算结果：
    // ordered = [渡口初遇 (2026-03-01), 两人分别 (2026-03-02)]
    const orderedTitles = await page.locator('#timelineGroupOrdered .t01-event-title').allTextContents()
    assert.deepEqual(orderedTitles, ['渡口初遇', '两人分别'])
    assert.match(await page.locator('#timelineGroupOrdered').innerText(), /2026-03-01[\s\S]*2026-03-02/)
    assert.match(await page.locator('#timelineGroupRelative').innerText(), /药师独自返回[\s\S]*数年后/)
    assert.doesNotMatch(await page.locator('#timelineGroupRelative').innerText(), /2029/)
    assert.match(await page.locator('#timelineGroupUnknown').innerText(), /古碑旧闻[\s\S]*不详/)

    // 关闭弹窗、保存工程、刷新重载验证持久化
    await page.click('#timelineClose')
    await page.click('#save')
    await page.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v'))

    const saved = (await (await fetch(url + '/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: projectId, read: true })
    })).json()).data
    assert.equal(validateDocument(saved).ok, true)
    assert.equal(saved.events.length, 4)
    assert.ok(saved.events.every(e => !('triggerDay' in e)))
    assert.ok(listEventCandidatesFromDoc(saved).length >= 3)

    // 刷新页面后重开年表面板，验证全部事件与推算顺序完整保留
    await page.reload()
    await page.waitForSelector('#timelineOpen:not([hidden])')
    await page.click('#timelineOpen')
    await page.waitForSelector('#timelineDialog[open]')
    assert.deepEqual(
      await page.locator('#timelineGroupOrdered .t01-event-title').allTextContents(),
      ['渡口初遇', '两人分别']
    )
    assert.equal(await page.locator('#timelineCounts').getAttribute('data-total'), '4')
    assert.equal(await page.locator('#timelineCounts').getAttribute('data-relative-only'), '1')
    assert.equal(await page.locator('#timelineCounts').getAttribute('data-unknown'), '1')
    await page.click('#timelineClose')

    // B07 备份与跨目录恢复往返：事件与证据无损保留
    const repo = createProjectRepository(root)
    const { zipBuffer } = await exportProjectBackup(repo, projectId)
    const restoreDir = fs.mkdtempSync(path.join(os.tmpdir(), 't01-restore-'))
    try {
      const repo2 = createProjectRepository(restoreDir)
      const restored = await restoreBackupZip(repo2, zipBuffer)
      assert.equal(restored.data.events.length, 4)
      const meetEvt = restored.data.events.find(e => e.title === '渡口初遇')
      assert.equal(meetEvt.evidence.length, 1)
      assert.equal(meetEvt.participants.length, 2)
    } finally {
      fs.rmSync(restoreDir, { recursive: true, force: true })
    }
  })
})

test('T01-3 Chrome 实测：缺锚转待解、删除锚点后下游转待解、3 节点循环引用提示完整链与切工程隔离', async () => {
  await withBrowserSession(async ({ page, url }) => {
    await openMap(page, url, sample())
    const projectA = await page.inputValue('#projects')

    await page.click('#timelineOpen')
    await page.waitForSelector('#timelineDialog[open]')

    // 1) 创建事件甲（先给一个明确日期），事件乙（锚定甲），事件丙（锚定乙）
    await page.fill('#evtTitle', '事件甲')
    await page.selectOption('#evtTimeType', 'exact')
    await page.fill('#evtTimeRaw', '2026-05-01')
    await page.fill('#evtExactYear', '2026')
    await page.fill('#evtExactMonth', '5')
    await page.fill('#evtExactDay', '1')
    await page.click('#evtSaveBtn')
    await page.waitForFunction(() => document.querySelector('#timelineCounts')?.dataset.ordered === '1')

    await page.click('#evtNewBtn')
    await page.fill('#evtTitle', '事件乙')
    await page.selectOption('#evtTimeType', 'relative')
    await page.fill('#evtTimeRaw', '次日')
    await page.click('#evtParseHintBtn')
    const idA = await page.locator('#evtAnchorId option', { hasText: '事件甲' }).getAttribute('value')
    await page.selectOption('#evtAnchorId', idA)
    await page.click('#evtSaveBtn')
    await page.waitForFunction(() => document.querySelector('#timelineCounts')?.dataset.ordered === '2')

    await page.click('#evtNewBtn')
    await page.fill('#evtTitle', '事件丙')
    await page.selectOption('#evtTimeType', 'relative')
    await page.fill('#evtTimeRaw', '次日')
    await page.click('#evtParseHintBtn')
    const idB = await page.locator('#evtAnchorId option', { hasText: '事件乙' }).getAttribute('value')
    await page.selectOption('#evtAnchorId', idB)
    await page.click('#evtSaveBtn')
    await page.waitForFunction(() => document.querySelector('#timelineCounts')?.dataset.ordered === '3')

    // 2) 修改事件甲为相对事件并锚定事件丙 -> 立即形成 3 节点闭合循环链！
    await page.locator('#timelineGroupOrdered .t01-event-title', { hasText: '事件甲' }).click()
    await page.selectOption('#evtTimeType', 'relative')
    await page.fill('#evtTimeRaw', '次日')
    await page.click('#evtParseHintBtn')
    const idC = await page.locator('#evtAnchorId option', { hasText: '事件丙' }).getAttribute('value')
    await page.selectOption('#evtAnchorId', idC)
    await page.click('#evtSaveBtn')

    await page.waitForFunction(() => document.querySelector('#timelineCounts')?.dataset.cycles === '1')
    assert.equal(await page.locator('#timelineCounts').getAttribute('data-pending'), '3')
    const diagText = await page.locator('#timelineDiagnostics').innerText()
    assert.match(diagText, /ANCHOR_CYCLE/)
    // 完整循环链必须包含全部三个节点并闭合首尾（共 3 个箭头）
    assert.match(diagText, /事件[甲乙丙]\s*→\s*事件[甲乙丙]\s*→\s*事件[甲乙丙]\s*→\s*事件[甲乙丙]/)
    assert.equal(await page.locator('#timelineGroupPending .t01-event-card[data-status="unresolved_cycle"]').count(), 3)

    // 3) 删除事件丙 -> 环被打破，事件甲因锚点被删自动转「缺锚待解」，事件乙随之转「待解」
    await page.locator('#timelineGroupPending .t01-event-title', { hasText: '事件丙' }).click()
    await page.click('#evtDeleteBtn')
    await page.waitForFunction(() => document.querySelector('#timelineCounts')?.dataset.total === '2')
    assert.equal(await page.locator('#timelineCounts').getAttribute('data-cycles'), '0')
    assert.equal(await page.locator('#timelineCounts').getAttribute('data-pending'), '2')
    assert.match(await page.locator('#timelineDiagnostics').innerText(), /MISSING_ANCHOR/)

    await page.click('#timelineClose')
    await page.click('#save')
    await page.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v'))

    // 4) 新建工程 B，验证年表与工程 A 完全隔离
    await page.click('#add')
    await page.fill('#title', 'T01工程B')
    await page.check('#newV2')
    await page.click('#form button.primary')
    await page.waitForFunction(prev => document.querySelector('#projects').value !== prev, projectA)
    await page.click('#timelineOpen')
    await page.waitForSelector('#timelineDialog[open]')
    assert.equal(await page.locator('#timelineCounts').getAttribute('data-total'), '0')
    await page.click('#timelineClose')
  })
})
