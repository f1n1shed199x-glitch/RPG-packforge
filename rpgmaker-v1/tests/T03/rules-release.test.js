import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import JSZip from 'jszip'
import { createEmptyDocumentV2, validateDocument } from '../../src/core/schema.js'
import { sha256Hex } from '../../src/core/hash.js'
import { upsertTimelineEvent, removeTimelineEvent } from '../../src/timeline/events.js'
import {
  buildLegacyTimelineDiffReport,
  createPlannedDraftFromHistory,
  evaluateEventRules,
  evaluateTimelineRules
} from '../../src/timeline/rules.js'
import {
  buildTimelineReleasePackPlan,
  createTimelineReleaseZip,
  inspectTimelineRelease,
  publicEventRecord
} from '../../src/export/timeline.js'
import { inspectBackupZip } from '../../src/storage/backup.js'
import { createProjectRepository } from '../../src/storage/repository.js'
import { readAndVerifyPack } from '../../tools/read-pack.js'
import { withBrowserSession } from '../helpers/browser.js'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const readPackCli = path.join(repoRoot, 'tools', 'read-pack.js')

function buildBaseDoc() {
  const doc = createEmptyDocumentV2('渡口剧情年表工程')
  doc.characters.push(
    {
      id: 'char_boatman',
      name: '林舟',
      aliases: ['阿舟'],
      role: '摆渡人',
      hiddenSecret: '绝密：夜渡旧账（不应出现在发行包）',
      relationships: [{ targetId: 'char_healer', label: '渡口初识' }]
    },
    {
      id: 'char_healer',
      name: '林药师',
      aliases: ['北镇药师'],
      role: '药师',
      relationships: [{ targetId: 'char_boatman', label: '同路人' }]
    }
  )
  doc.maps.push({
    id: 'map_ferry',
    name: '青溪渡口',
    width: 6,
    height: 5,
    tileWidth: 16,
    tileHeight: 16,
    layers: [{ id: 'layer_ground', name: '地面', visible: true, locked: false, cells: Array(30).fill(null) }],
    collision: Array(30).fill(null),
    objects: [
      { id: 'anc_pier', kind: 'anchor', x: 2, y: 2, label: '渡口栈桥' },
      { id: 'obj_spawn', kind: 'spawn', x: 1, y: 1 }
    ]
  })
  doc.activities.push({ id: 'act_ferry_watch', name: '守渡' })
  doc.extensions.characterNotes = { char_boatman: '私有编辑者备注-不应泄露' }

  // Seed one historical event (strictly NO trigger, NO triggerDay)
  const histRes = upsertTimelineEvent(doc, {
    id: 'evt_hist_meet',
    title: '三月初渡口初遇',
    kind: 'history',
    time: { type: 'exact', raw: '三月初', precision: 'month', date: { month: 3 } },
    participants: ['char_boatman', 'char_healer'],
    mapId: 'map_ferry',
    locationText: '青溪渡口',
    causes: [],
    effects: []
  }, 'proj_t03')

  return histRes.doc
}

function buildValidPlannedEvent(historyId = 'evt_hist_meet') {
  return {
    id: 'evt_plan_lantern',
    title: '渡口灯会重逢',
    kind: 'planned',
    sourceHistoryId: historyId,
    time: {
      type: 'relative',
      raw: '承接「三月初渡口初遇」',
      precision: 'vague',
      anchorId: historyId,
      relation: 'after',
      offset: { amount: null, unit: 'vague', vague: true }
    },
    participants: ['char_boatman', 'char_healer'],
    mapId: 'map_ferry',
    locationText: '青溪渡口栈桥',
    causes: [historyId],
    effects: [],
    trigger: {
      mode: 'fixed_day',
      day: 15,
      logic: 'all',
      conditions: [
        { id: 'cond_flag', kind: 'flag', key: 'ferry_first_talk', operator: 'eq', value: true },
        { id: 'cond_aff', kind: 'affinity', targetId: 'char_healer', operator: 'gte', value: 20 }
      ]
    },
    foreshadow: {
      enabled: true,
      leadDays: 2,
      speakerId: 'char_boatman',
      mapId: 'map_ferry',
      text: '码头水手提起北镇药师将于十五夜归渡。'
    },
    announcement: {
      enabled: true,
      channel: 'town',
      leadDays: 1,
      title: '青溪渡口灯会告示',
      text: '十五日晚间青溪渡口点亮河灯。'
    },
    overrides: [
      {
        id: 'ovr_boatman_pier',
        characterId: 'char_boatman',
        mapId: 'map_ferry',
        anchorId: 'anc_pier',
        activityId: 'act_ferry_watch',
        day: 5,
        startMinute: 1080,
        endMinute: 1320,
        condition: 'lantern_night',
        priority: 50
      }
    ],
    aftermath: {
      summary: '两人正式结盟并开放北镇支线',
      setFlags: [{ key: 'ferry_alliance', value: true }],
      affinityChanges: [{ characterId: 'char_healer', delta: 15 }],
      relationshipChanges: [{ fromId: 'char_boatman', targetId: 'char_healer', label: '生死同盟' }]
    }
  }
}

test('T03-1 模块级：史实与剧情独立、史实生草稿、规则待补与阻断（周期0/无效锚点/悬空角色/禁脚本）、旧格式差异报告不虚构', async () => {
  let doc = buildBaseDoc()

  // 1) History event NEVER accepts trigger or script
  assert.throws(
    () => upsertTimelineEvent(doc, {
      id: 'evt_bad_hist',
      title: '非法带触发器的史实',
      kind: 'history',
      time: { type: 'unknown', raw: '不详', precision: 'unknown' },
      trigger: { mode: 'fixed_day', day: 3 }
    }, 'proj_t03'),
    /史实事件禁止配置触发器/
  )
  const rawBadHistDoc = structuredClone(doc)
  rawBadHistDoc.events[0].trigger = { mode: 'fixed_day', day: 5 }
  const badHistChecked = validateDocument(rawBadHistDoc)
  assert.equal(badHistChecked.ok, false)
  assert.ok(badHistChecked.issues.some(i => i.reason === 'history_must_not_have_trigger'))

  // 2) Script execution strictly forbidden everywhere
  assert.throws(
    () => upsertTimelineEvent(doc, {
      id: 'evt_script_attack',
      title: '脚本注入测试',
      kind: 'planned',
      time: { type: 'unknown', raw: '不详', precision: 'unknown' },
      trigger: { mode: 'condition', script: 'globalThis.pwned = true' }
    }, 'proj_t03'),
    /不执行用户脚本/
  )
  assert.throws(
    () => upsertTimelineEvent(doc, {
      id: 'evt_script_kind',
      title: '脚本类型条件测试',
      kind: 'planned',
      time: { type: 'unknown', raw: '不详', precision: 'unknown' },
      trigger: { mode: 'condition', conditions: [{ id: 'c1', kind: 'script', operator: 'eq', value: '1+1' }] }
    }, 'proj_t03'),
    /不执行用户脚本/
  )

  // 3) Create independent planned draft from history event (history stays untouched & triggerless!)
  const draft = createPlannedDraftFromHistory(doc, 'evt_hist_meet')
  assert.equal(draft.kind, 'planned')
  assert.notEqual(draft.id, 'evt_hist_meet')
  assert.equal(draft.sourceHistoryId, 'evt_hist_meet')
  assert.deepEqual(draft.causes, ['evt_hist_meet'])
  assert.equal('trigger' in doc.events[0], false, '原史实事件绝无触发器')

  // Unconfigured draft is marked 待补 (pending) and blocks publishing until trigger is configured
  const docWithPendingDraft = upsertTimelineEvent(doc, draft, 'proj_t03').doc
  const pendingEval = evaluateEventRules(docWithPendingDraft, draft)
  assert.equal(pendingEval.status, 'pending')
  assert.equal(pendingEval.canPublish, false)
  assert.ok(pendingEval.pendingPrerequisites.some(p => p.code === 'MISSING_TRIGGER'))
  const pendingPlan = await buildTimelineReleasePackPlan(docWithPendingDraft, new Map(), {
    selectedEventIds: ['evt_hist_meet', draft.id]
  })
  assert.equal(pendingPlan.ok, false)
  assert.equal(pendingPlan.code, 'MISSING_TRIGGER')

  // 4) Add valid planned event (fixed_day + conditions + foreshadow + announcement + overrides + aftermath)
  const validPlanned = buildValidPlannedEvent('evt_hist_meet')
  doc = upsertTimelineEvent(doc, validPlanned, 'proj_t03').doc
  // Link history.effects -> planned so both directions of relation are tested
  doc = upsertTimelineEvent(doc, { ...doc.events[0], effects: [validPlanned.id] }, 'proj_t03').doc

  const validEval = evaluateTimelineRules(doc, ['evt_hist_meet', validPlanned.id])
  assert.equal(validEval.canPublishAllSelected, true)
  assert.equal(validEval.byEventId.get('evt_hist_meet').hasTrigger, false)
  assert.equal(validEval.byEventId.get(validPlanned.id).hasTrigger, true)

  // 5) Blocking case A: Recurring period 0 (`周期 0 阻止相应剧情发布`)
  const periodZeroEvt = {
    id: 'evt_bad_period_zero',
    title: '非法零周期剧情',
    kind: 'planned',
    time: { type: 'unknown', raw: '待定', precision: 'unknown' },
    participants: ['char_boatman'],
    trigger: { mode: 'recurring', intervalDays: 0, startDay: 1 }
  }
  doc = upsertTimelineEvent(doc, periodZeroEvt, 'proj_t03').doc
  const p0Eval = evaluateEventRules(doc, periodZeroEvt)
  assert.equal(p0Eval.status, 'blocked')
  assert.ok(p0Eval.blockingIssues.some(i => i.code === 'INVALID_PERIOD_ZERO'))
  const p0Plan = await buildTimelineReleasePackPlan(doc, new Map(), {
    selectedEventIds: ['evt_hist_meet', periodZeroEvt.id]
  })
  assert.equal(p0Plan.ok, false)
  assert.equal(p0Plan.code, 'INVALID_PERIOD_ZERO')
  assert.equal(p0Plan.eventId, periodZeroEvt.id)

  // 6) Blocking case B: Invalid anchors (trigger anchor event deleted + map anchor invalid)
  const badAnchorEvt = {
    id: 'evt_bad_anchor',
    title: '无效锚点剧情',
    kind: 'planned',
    time: { type: 'unknown', raw: '待定', precision: 'unknown' },
    participants: ['char_boatman'],
    trigger: { mode: 'anchored', anchorEventId: 'evt_ghost_anchor', offsetDays: 3 }
  }
  doc = upsertTimelineEvent(doc, badAnchorEvt, 'proj_t03').doc
  const badAnchorPlan = await buildTimelineReleasePackPlan(doc, new Map(), {
    selectedEventIds: ['evt_hist_meet', badAnchorEvt.id]
  })
  assert.equal(badAnchorPlan.ok, false)
  assert.equal(badAnchorPlan.code, 'INVALID_ANCHOR')
  assert.equal(badAnchorPlan.eventId, badAnchorEvt.id)

  const badMapAnchorEvt = {
    id: 'evt_bad_map_anchor',
    title: '无效地图锚点日程覆盖',
    kind: 'planned',
    time: { type: 'unknown', raw: '待定', precision: 'unknown' },
    participants: ['char_boatman'],
    trigger: { mode: 'fixed_day', day: 8 },
    overrides: [{
      id: 'ovr_bad',
      characterId: 'char_boatman',
      mapId: 'map_ferry',
      anchorId: 'anc_does_not_exist',
      startMinute: 480,
      endMinute: 600,
      priority: 5
    }]
  }
  doc = upsertTimelineEvent(doc, badMapAnchorEvt, 'proj_t03').doc
  const badMapAnchorPlan = await buildTimelineReleasePackPlan(doc, new Map(), {
    selectedEventIds: [badMapAnchorEvt.id]
  })
  assert.equal(badMapAnchorPlan.ok, false)
  assert.equal(badMapAnchorPlan.code, 'INVALID_ANCHOR')

  // 7) Blocking case C: Dangling characters (`悬空角色阻止相应剧情发布`)
  const danglingAftermathEvt = {
    id: 'evt_dangling_char_aftermath',
    title: '悬空角色事后影响',
    kind: 'planned',
    time: { type: 'unknown', raw: '待定', precision: 'unknown' },
    participants: ['char_boatman'],
    trigger: { mode: 'fixed_day', day: 9 },
    aftermath: {
      affinityChanges: [{ characterId: 'char_deleted_ghost', delta: 5 }]
    }
  }
  doc = upsertTimelineEvent(doc, danglingAftermathEvt, 'proj_t03').doc
  const danglingPlan1 = await buildTimelineReleasePackPlan(doc, new Map(), {
    selectedEventIds: [danglingAftermathEvt.id]
  })
  assert.equal(danglingPlan1.ok, false)
  assert.equal(danglingPlan1.code, 'DANGLING_CHARACTER')
  assert.equal(danglingPlan1.eventId, danglingAftermathEvt.id)

  // Also test dangling participant directly on document
  const docWithDanglingParticipant = structuredClone(doc)
  docWithDanglingParticipant.events.push({
    id: 'evt_dangling_part',
    title: '悬空参与人剧情',
    kind: 'planned',
    time: { type: 'unknown', raw: '待定', precision: 'unknown' },
    participants: ['char_missing_participant'],
    causes: [],
    effects: [],
    evidence: [],
    trigger: { mode: 'fixed_day', day: 10 }
  })
  const danglingPlan2 = await buildTimelineReleasePackPlan(docWithDanglingParticipant, new Map(), {
    selectedEventIds: ['evt_dangling_part']
  })
  assert.equal(danglingPlan2.ok, false)
  assert.equal(danglingPlan2.code, 'DANGLING_CHARACTER')

  // 8) Valid recurring planned event still passes and does NOT fabricate legacy triggerDay
  const validRecurring = {
    id: 'evt_valid_recurring',
    title: '七日渡口巡检',
    kind: 'planned',
    time: { type: 'unknown', raw: '每七日一次', precision: 'vague' },
    participants: ['char_boatman'],
    trigger: { mode: 'recurring', intervalDays: 7, startDay: 2 }
  }
  doc = upsertTimelineEvent(doc, validRecurring, 'proj_t03').doc
  assert.equal(evaluateEventRules(doc, validRecurring).canPublish, true)

  // 9) Selecting ONLY valid history + valid planned SUCCEEDS even while invalid drafts exist in doc!
  const goodPlan = await buildTimelineReleasePackPlan(doc, new Map(), {
    packName: '渡口精选发行',
    selectedEventIds: ['evt_hist_meet', validPlanned.id]
  })
  assert.equal(goodPlan.ok, true)
  assert.equal(goodPlan.summary.historyCount, 1)
  assert.equal(goodPlan.summary.plannedCount, 1)

  // 10) Legacy compatibility diff report NEVER fabricates triggerDay
  const diffReport = buildLegacyTimelineDiffReport(doc, ['evt_hist_meet', validPlanned.id, validRecurring.id])
  assert.equal(diffReport.fabricatedFieldsCount, 0)
  const histDiff = diffReport.items.find(i => i.eventId === 'evt_hist_meet')
  assert.equal('triggerDay' in histDiff.legacyMapped, false, '史实绝不虚构 triggerDay')
  assert.ok(histDiff.diffs.some(d => d.field === 'triggerDay' && d.severity === 'missing_required'))

  const fixedDiff = diffReport.items.find(i => i.eventId === validPlanned.id)
  assert.equal(fixedDiff.legacyMapped.triggerDay, 15, '显式固定日可无损映射')
  assert.ok(fixedDiff.diffs.some(d => d.field === 'foreshadow'))
  assert.ok(fixedDiff.diffs.some(d => d.field === 'announcement'))
  assert.ok(fixedDiff.diffs.some(d => d.field === 'overrides'))
  assert.ok(fixedDiff.diffs.some(d => d.field === 'aftermath'))

  const recDiff = diffReport.items.find(i => i.eventId === validRecurring.id)
  assert.equal('triggerDay' in recDiff.legacyMapped, false, '周期剧情绝不虚构 triggerDay')
  assert.ok(recDiff.diffs.some(d => d.field === 'trigger.intervalDays'))
})

test('T03-2 发行一史实一剧情包：独立 CLI read-pack.js 读回关系与后果、拦截违规包、B07 拒绝误恢复', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'packforge-t03-'))
  try {
    let doc = buildBaseDoc()
    const planned = buildValidPlannedEvent('evt_hist_meet')
    doc = upsertTimelineEvent(doc, planned, 'proj_t03').doc
    doc = upsertTimelineEvent(doc, { ...doc.events[0], effects: [planned.id] }, 'proj_t03').doc

    const plan = await buildTimelineReleasePackPlan(doc, new Map(), {
      packName: '渡口史实与灯会包',
      selectedEventIds: ['evt_hist_meet', planned.id]
    })
    assert.equal(plan.ok, true)

    const built = await createTimelineReleaseZip(plan, JSZip)
    assert.equal(built.ok, true)

    const zipPath = path.join(tmpDir, built.filename)
    const outDir = path.join(tmpDir, 'extracted')
    fs.writeFileSync(zipPath, built.zipBytes)

    // 1) Independent CLI verification (`node tools/read-pack.js <zip> --out <emptyDir> --json`)
    const cli = spawnSync(process.execPath, [readPackCli, zipPath, '--out', outDir, '--json'], {
      cwd: tmpDir,
      encoding: 'utf8'
    })
    assert.equal(cli.status, 0, `read-pack.js 应返回 0，实际 stderr: ${cli.stderr}`)
    const report = JSON.parse(cli.stdout)
    assert.equal(report.ok, true)
    assert.equal(report.format, 'packforge-resource/2')
    assert.equal(report.counts.events, 2)
    assert.equal(report.counts.characters, 2)
    assert.equal(report.counts.maps, 1)

    // Read back extracted events/index.json directly from disk
    const extractedEvents = JSON.parse(fs.readFileSync(path.join(outDir, 'events', 'index.json'), 'utf8'))
    assert.equal(extractedEvents.length, 2)

    const hist = extractedEvents.find(e => e.id === 'evt_hist_meet')
    assert.equal(hist.kind, 'history')
    assert.equal('trigger' in hist, false, '发行包史实事件绝无触发器')
    assert.equal('triggerDay' in hist, false)
    assert.equal('evidence' in hist, false, '发行包不泄露原文证据偏移')
    assert.deepEqual(hist.effects, ['evt_plan_lantern'])

    const plot = extractedEvents.find(e => e.id === 'evt_plan_lantern')
    assert.equal(plot.kind, 'planned')
    assert.equal(plot.sourceHistoryId, 'evt_hist_meet')
    assert.deepEqual(plot.causes, ['evt_hist_meet'])
    assert.equal(plot.trigger.mode, 'fixed_day')
    assert.equal(plot.trigger.day, 15)
    assert.equal(plot.trigger.conditions.length, 2)
    assert.equal(plot.foreshadow.leadDays, 2)
    assert.equal(plot.announcement.channel, 'town')
    assert.equal(plot.overrides.length, 1)
    assert.equal(plot.overrides[0].anchorId, 'anc_pier')
    assert.deepEqual(plot.aftermath.setFlags, [{ key: 'ferry_alliance', value: true }])
    assert.deepEqual(plot.aftermath.affinityChanges, [{ characterId: 'char_healer', delta: 15 }])
    assert.deepEqual(plot.aftermath.relationshipChanges, [{ fromId: 'char_boatman', targetId: 'char_healer', label: '生死同盟' }])

    // Verify independent report also exposes relationships & consequences
    const repPlot = report.events.find(e => e.id === 'evt_plan_lantern')
    assert.deepEqual(repPlot.causes, ['evt_hist_meet'])
    assert.equal(repPlot.sourceHistoryId, 'evt_hist_meet')
    assert.equal(repPlot.aftermath.summary, '两人正式结盟并开放北镇支线')
    assert.equal(report.events.find(e => e.id === 'evt_hist_meet').hasTrigger, false)

    // Verify NO private secrets/notes leaked anywhere in extracted pack
    const charJson = fs.readFileSync(path.join(outDir, 'characters', 'index.json'), 'utf8')
    assert.equal(charJson.includes('夜渡旧账'), false, 'hiddenSecret 默认不导出')
    assert.equal(charJson.includes('私有编辑者备注'), false, '编辑者备注绝不泄露')

    // 2) Standalone reader negative tests: tampered history-with-trigger & period-0 & dangling character
    async function buildTamperedZip(mutateEvents) {
      const z = await JSZip.loadAsync(built.zipBytes)
      const evs = JSON.parse(await z.file('events/index.json').async('string'))
      mutateEvents(evs)
      const evBuf = Buffer.from(JSON.stringify(evs, null, 2) + '\n', 'utf8')
      z.file('events/index.json', evBuf)
      const manifest = JSON.parse(await z.file('manifest.json').async('string'))
      const entry = manifest.files.find(f => f.path === 'events/index.json')
      entry.size = evBuf.byteLength
      entry.sha256 = sha256Hex(evBuf)
      z.file('manifest.json', Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8'))
      return z.generateAsync({ type: 'nodebuffer' })
    }

    const badHistZip = await buildTamperedZip(evs => {
      evs.find(e => e.id === 'evt_hist_meet').trigger = { mode: 'fixed_day', day: 1 }
    })
    const badOut1 = path.join(tmpDir, 'out_bad_hist')
    await assert.rejects(
      () => readAndVerifyPack(badHistZip, { outDir: badOut1 }),
      err => err.code === 'HISTORY_HAS_TRIGGER'
    )
    assert.equal(fs.existsSync(badOut1), false, '失败包不得写出半包')

    const badPeriodZip = await buildTamperedZip(evs => {
      evs.find(e => e.id === 'evt_plan_lantern').trigger = { mode: 'recurring', intervalDays: 0 }
    })
    await assert.rejects(
      () => readAndVerifyPack(badPeriodZip),
      err => err.code === 'INVALID_PERIOD_ZERO'
    )

    const badCharZip = await buildTamperedZip(evs => {
      evs.find(e => e.id === 'evt_plan_lantern').aftermath.affinityChanges = [{ characterId: 'char_ghost', delta: 5 }]
    })
    await assert.rejects(
      () => readAndVerifyPack(badCharZip),
      err => err.code === 'DANGLING_REF'
    )

    // 3) B07 backup inspector MUST reject timeline release pack ZIP
    await assert.rejects(
      () => inspectBackupZip(built.zipBytes),
      /备份|backup|project\.json/i
    )
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('T03-3 真实 Chrome 端到端：史实生草稿、配置全量规则、周期0/无效锚点/悬空角色阻止发布、真实下载发行包与差异报告读回', async () => {
  await withBrowserSession(async ({ page, url, root }) => {
    const repo = createProjectRepository(root)
    let seedDoc = buildBaseDoc()
    // Add one extra anchor event that we will later delete to test INVALID_ANCHOR via real UI
    seedDoc = upsertTimelineEvent(seedDoc, {
      id: 'evt_temp_anchor',
      title: '临时前置风声',
      kind: 'history',
      time: { type: 'exact', raw: '2026-03-05', precision: 'day', date: { year: 2026, month: 3, day: 5 } },
      participants: ['char_boatman']
    }, 'proj_t03_ui').doc
    const saved = await repo.saveVersion({ rev: 0, data: seedDoc })

    await page.goto(url, { waitUntil: 'networkidle' })
    await page.selectOption('#projects', saved.id)
    await page.waitForFunction(() => !document.getElementById('timelineOpen').hidden)

    // 1) Open timeline panel & select history event -> verify history has NO planned rules section
    await page.click('#timelineOpen')
    await page.waitForSelector('#timelineDialog[open]')
    await page.click('.t01-event-card[data-event-id="evt_hist_meet"] .t01-event-title')
    assert.equal(await page.evaluate(() => document.getElementById('evtPlannedRulesSection').hidden), true)
    assert.equal(await page.evaluate(() => document.getElementById('evtDraftFromHistoryBtn').disabled), false)

    // 2) Click "从史实生成剧情草稿" -> verify independent planned draft with 待补 (MISSING_TRIGGER)
    await page.click('#evtDraftFromHistoryBtn')
    assert.equal(await page.inputValue('#evtKind'), 'planned')
    assert.equal(await page.inputValue('#evtSourceHistoryId'), 'evt_hist_meet')
    assert.equal(await page.evaluate(() => document.getElementById('evtPlannedRulesSection').hidden), false)
    assert.ok(
      (await page.textContent('#evtRulesDiagnostics')).includes('MISSING_TRIGGER'),
      '未配置触发器的草稿应标待补'
    )
    await page.fill('#evtTitle', '渡口灯会重逢')
    await page.click('#evtSaveBtn')
    await page.waitForFunction(() =>
      document.querySelectorAll('.t01-event-card[data-event-kind="planned"]').length === 1
    )
    const plannedId = await page.getAttribute('.t01-event-card[data-event-kind="planned"]', 'data-event-id')
    assert.ok(plannedId && plannedId !== 'evt_hist_meet')
    assert.equal(
      await page.getAttribute(`.t01-event-card[data-event-id="${plannedId}"]`, 'data-rule-status'),
      'pending'
    )

    // 3) Open release dialog while planned draft is pending -> export ZIP button MUST be disabled
    await page.click('#timelineReleaseOpenBtn')
    await page.waitForSelector('#timelineReleaseDialog[open]')
    assert.equal(await page.evaluate(() => document.getElementById('tlRelExportZipBtn').disabled), true)
    assert.ok((await page.textContent('#tlRelIssues')).includes('MISSING_TRIGGER'))
    await page.click('#tlRelCloseBtn')

    // 4) Configure period 0 (`周期 0`) -> verify BLOCKED in UI & release dialog!
    await page.click('#timelineOpen')
    await page.waitForSelector('#timelineDialog[open]')
    await page.click(`.t01-event-card[data-event-id="${plannedId}"] .t01-event-title`)
    await page.selectOption('#evtTriggerMode', 'recurring')
    await page.fill('#evtTriggerPeriodDays', '0')
    await page.waitForFunction(() =>
      document.getElementById('evtRulesDiagnostics').textContent.includes('INVALID_PERIOD_ZERO')
    )
    await page.click('#evtSaveBtn')
    assert.equal(
      await page.getAttribute(`.t01-event-card[data-event-id="${plannedId}"]`, 'data-rule-status'),
      'blocked'
    )

    await page.click('#timelineReleaseOpenBtn')
    await page.waitForSelector('#timelineReleaseDialog[open]')
    assert.equal(await page.evaluate(() => document.getElementById('tlRelExportZipBtn').disabled), true)
    assert.ok((await page.textContent('#tlRelIssues')).includes('INVALID_PERIOD_ZERO'))
    await page.click('#tlRelCloseBtn')

    // 5) Create a second planned event anchored to `evt_temp_anchor`, then delete `evt_temp_anchor` -> INVALID_ANCHOR!
    await page.click('#timelineOpen')
    await page.waitForSelector('#timelineDialog[open]')
    await page.click('#evtNewBtn')
    await page.fill('#evtTitle', '失锚支线剧情')
    await page.selectOption('#evtKind', 'planned')
    await page.selectOption('#evtTimeType', 'unknown')
    await page.fill('#evtTimeRaw', '待定')
    await page.selectOption('#evtTriggerMode', 'anchored')
    await page.selectOption('#evtTriggerAnchorEvent', 'evt_temp_anchor')
    await page.fill('#evtTriggerAnchorOffset', '2')
    await page.click('#evtSaveBtn')
    await page.waitForFunction(() =>
      document.querySelectorAll('.t01-event-card[data-event-kind="planned"]').length === 2
    )
    const brokenAnchorPlannedId = await page.evaluate(firstId => {
      const cards = Array.from(document.querySelectorAll('.t01-event-card[data-event-kind="planned"]'))
      return cards.map(c => c.dataset.eventId).find(id => id !== firstId)
    }, plannedId)

    // Delete `evt_temp_anchor` so `brokenAnchorPlannedId` now has an INVALID_ANCHOR!
    await page.click('.t01-event-card[data-event-id="evt_temp_anchor"] .t01-event-title')
    await page.click('#evtDeleteBtn')
    await page.waitForFunction(id =>
      document.querySelector(`.t01-event-card[data-event-id="${id}"]`)?.dataset.ruleStatus === 'blocked',
      brokenAnchorPlannedId
    )

    // 6) Fix `plannedId` into a complete, valid planned plot with fixed_day + condition + foreshadow + announcement + override + aftermath
    await page.click(`.t01-event-card[data-event-id="${plannedId}"] .t01-event-title`)
    await page.selectOption('#evtTriggerMode', 'fixed_day')
    await page.fill('#evtTriggerFixedDay', '15')

    // Add condition: flag ferry_first_talk == true
    await page.click('#evtAddConditionBtn')
    await page.selectOption('#evtConditionsList [data-cond-index="0"] [data-field="kind"]', 'flag')
    await page.fill('#evtConditionsList [data-cond-index="0"] [data-field="key"]', 'ferry_first_talk')
    await page.fill('#evtConditionsList [data-cond-index="0"] [data-field="value"]', 'true')

    // Enable foreshadow & announcement
    await page.check('#evtForeshadowEnabled')
    await page.fill('#evtForeshadowLeadDays', '2')
    await page.selectOption('#evtForeshadowSpeaker', 'char_boatman')
    await page.selectOption('#evtForeshadowMap', 'map_ferry')
    await page.fill('#evtForeshadowText', '水手提及十五夜灯会')

    await page.check('#evtAnnouncementEnabled')
    await page.selectOption('#evtAnnouncementChannel', 'town')
    await page.fill('#evtAnnouncementLeadDays', '1')
    await page.fill('#evtAnnouncementTitle', '渡口灯会通告')
    await page.fill('#evtAnnouncementText', '十五晚青溪渡口点河灯')

    // Add schedule override referencing char_boatman + map_ferry + anc_pier
    await page.click('#evtAddOverrideBtn')
    await page.selectOption('#evtOverridesList [data-override-index="0"] [data-field="characterId"]', 'char_boatman')
    await page.selectOption('#evtOverridesList [data-override-index="0"] [data-field="mapId"]', 'map_ferry')
    await page.selectOption('#evtOverridesList [data-override-index="0"] [data-field="anchorId"]', 'anc_pier')

    // Add aftermath (summary + flag + affinity for char_healer + relationship char_boatman -> char_healer)
    await page.fill('#evtAftermathSummary', '两人结盟并开启北镇线')
    await page.click('#evtAddAftermathFlagBtn')
    await page.fill('#evtAftermathFlagsList [data-field="key"]', 'ferry_alliance')
    await page.fill('#evtAftermathFlagsList [data-field="value"]', 'true')

    await page.click('#evtAddAftermathAffinityBtn')
    await page.selectOption('#evtAftermathAffinityList [data-field="characterId"]', 'char_healer')
    await page.fill('#evtAftermathAffinityList [data-field="delta"]', '15')

    await page.click('#evtAddAftermathRelBtn')
    await page.selectOption('#evtAftermathRelList [data-field="fromId"]', 'char_boatman')
    await page.selectOption('#evtAftermathRelList [data-field="targetId"]', 'char_healer')
    await page.fill('#evtAftermathRelList [data-field="label"]', '生死同盟')

    await page.click('#evtSaveBtn')
    await page.waitForFunction(id =>
      document.querySelector(`.t01-event-card[data-event-id="${id}"]`)?.dataset.ruleStatus === 'ready',
      plannedId
    )

    // Link history event's `effects` to `plannedId`
    await page.click('.t01-event-card[data-event-id="evt_hist_meet"] .t01-event-title')
    await page.check(`#evtEffects input[data-effect-id="${plannedId}"]`)
    await page.click('#evtSaveBtn')

    // Save project to disk first
    await page.click('#timelineClose')
    await page.click('#save')
    await page.waitForFunction(() => document.getElementById('status').textContent.includes('已保存 · v2'))

    // 7) Open release dialog: all selected includes brokenAnchorPlannedId -> BLOCKED with INVALID_ANCHOR!
    await page.click('#timelineOpen')
    await page.waitForSelector('#timelineDialog[open]')
    await page.click('#timelineReleaseOpenBtn')
    await page.waitForSelector('#timelineReleaseDialog[open]')
    assert.equal(await page.evaluate(() => document.getElementById('tlRelExportZipBtn').disabled), true)
    assert.ok((await page.textContent('#tlRelIssues')).includes('INVALID_ANCHOR'))

    // Click "仅选可发布事件" -> selects 1 history + 1 valid planned -> export enabled!
    await page.click('#tlRelSelectReady')
    await page.waitForFunction(() => !document.getElementById('tlRelExportZipBtn').disabled)
    assert.equal(await page.getAttribute('#tlRelSummary', 'data-history-count'), '1')
    assert.equal(await page.getAttribute('#tlRelSummary', 'data-planned-count'), '1')
    assert.equal(await page.getAttribute('#tlRelSummary', 'data-fabricated-count'), '0')

    // 8) Trigger real browser download of the Timeline Release Pack ZIP and independently read back!
    const [zipDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.click('#tlRelExportZipBtn')
    ])
    const zipStreamPath = await zipDownload.path()
    assert.ok(zipStreamPath)
    const downloadedZipBuf = fs.readFileSync(zipStreamPath)
    const verified = await readAndVerifyPack(downloadedZipBuf)
    assert.equal(verified.ok, true)
    assert.equal(verified.counts.events, 2)
    const vHist = verified.events.find(e => e.id === 'evt_hist_meet')
    const vPlot = verified.events.find(e => e.id === plannedId)
    assert.equal(vHist.hasTrigger, false, '浏览器导出的史实事件无触发器')
    assert.deepEqual(vHist.effects, [plannedId])
    assert.deepEqual(vPlot.causes, ['evt_hist_meet'])
    assert.equal(vPlot.sourceHistoryId, 'evt_hist_meet')
    assert.equal(vPlot.trigger.mode, 'fixed_day')
    assert.equal(vPlot.trigger.day, 15)
    assert.equal(vPlot.foreshadow.text, '水手提及十五夜灯会')
    assert.equal(vPlot.announcement.title, '渡口灯会通告')
    assert.equal(vPlot.overrides[0].anchorId, 'anc_pier')
    assert.equal(vPlot.aftermath.summary, '两人结盟并开启北镇线')
    assert.deepEqual(vPlot.aftermath.affinityChanges, [{ characterId: 'char_healer', delta: 15 }])
    assert.deepEqual(vPlot.aftermath.relationshipChanges, [{ fromId: 'char_boatman', targetId: 'char_healer', label: '生死同盟' }])

    // 9) Trigger real browser download of the Legacy Compatibility Diff Report JSON
    const [diffDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.click('#tlRelExportDiffBtn')
    ])
    const diffJson = JSON.parse(fs.readFileSync(await diffDownload.path(), 'utf8'))
    assert.equal(diffJson.fabricatedFieldsCount, 0)
    const diffHist = diffJson.items.find(i => i.eventId === 'evt_hist_meet')
    assert.equal('triggerDay' in diffHist.legacyMapped, false)
    assert.ok(diffHist.diffs.some(d => d.field === 'triggerDay'))
    await page.click('#tlRelCloseBtn')

    // 10) Delete `char_healer` via Character Card -> verify planned plot becomes BLOCKED (DANGLING_CHARACTER) and Undo restores!
    await page.click('#cardOpen')
    await page.waitForSelector('#cardDialog[open]')
    await page.selectOption('#cardPerson', 'char_healer')
    await page.click('#cardDeleteBtn')
    await page.waitForSelector('#impactConfirmDialog[open]')
    assert.ok(
      (await page.textContent('#impactConfirmList')).includes('悬空角色'),
      '删人影响清单应明确提示计划剧情将产生悬空角色并阻止发布'
    )
    await page.click('#impactConfirmOk')
    await page.waitForFunction(() => !document.getElementById('impactConfirmDialog').open)
    if (await page.evaluate(() => document.getElementById('cardDialog').open)) {
      await page.click('#cardClose')
    }

    await page.click('#timelineOpen')
    await page.waitForSelector('#timelineDialog[open]')
    await page.click('#timelineReleaseOpenBtn')
    await page.waitForSelector('#timelineReleaseDialog[open]')
    assert.ok(
      (await page.textContent('#tlRelIssues')).includes('DANGLING_CHARACTER'),
      '删除被剧情事后影响引用的角色后，悬空角色应阻止该剧情发布'
    )
    assert.equal(await page.evaluate(() => document.getElementById('tlRelExportZipBtn').disabled), true)
    await page.click('#tlRelCloseBtn')

    // Single-step Undo restores char_healer and unblocks plannedId!
    await page.click('#undo')
    await page.click('#timelineOpen')
    await page.waitForSelector('#timelineDialog[open]')
    assert.equal(
      await page.getAttribute(`.t01-event-card[data-event-id="${plannedId}"]`, 'data-rule-status'),
      'ready'
    )
  })
})
