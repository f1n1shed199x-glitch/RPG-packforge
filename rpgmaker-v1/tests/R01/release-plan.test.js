import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import JSZip from 'jszip'

import { createEmptyDocumentV2 } from '../../src/core/schema.js'
import { sha256Hex } from '../../src/core/hash.js'
import { encodeRgbaToPng } from '../../src/pixel/document.js'
import { createProjectRepository } from '../../src/storage/repository.js'
import { inspectBackupZip } from '../../src/storage/backup.js'
import { upsertTimelineEvent } from '../../src/timeline/events.js'
import { prepareSource, saveSource } from '../../src/text/source.js'
import {
  computeReleasePlan,
  isReleasePlanFresh,
  buildReleasePackFromPlan,
  createPlannedReleaseZip
} from '../../src/export/plan.js'
import { readAndVerifyPack } from '../../tools/read-pack.js'
import { withBrowserSession } from '../helpers/browser.js'

async function makeSolidPng(width, height, r, g, b, a = 255) {
  const rgba = new Uint8Array(width * height * 4)
  for (let i = 0; i < width * height; i++) {
    rgba[i * 4] = r
    rgba[i * 4 + 1] = g
    rgba[i * 4 + 2] = b
    rgba[i * 4 + 3] = a
  }
  const pngBytes = await encodeRgbaToPng(width, height, rgba)
  return { pngBytes, sha256: sha256Hex(pngBytes) }
}

async function buildR01Fixture() {
  const pBoat = await makeSolidPng(16, 16, 40, 120, 220)
  const pHeal = await makeSolidPng(16, 16, 60, 200, 120)
  const tFerry = await makeSolidPng(32, 16, 190, 140, 80)
  const tTown = await makeSolidPng(32, 16, 120, 120, 160)
  const aUnused = await makeSolidPng(16, 16, 250, 50, 50)

  const doc = createEmptyDocumentV2('渡口北镇发行工程')
  doc.assets = [
    {
      id: 'asset_portrait_boatman',
      name: '阿舟立绘.png',
      kind: 'portrait',
      sourceHash: pBoat.sha256,
      currentHash: pBoat.sha256,
      width: 16,
      height: 16,
      tags: ['portrait']
    },
    {
      id: 'asset_portrait_healer',
      name: '药师立绘.png',
      kind: 'portrait',
      sourceHash: pHeal.sha256,
      currentHash: pHeal.sha256,
      width: 16,
      height: 16,
      tags: ['portrait']
    },
    {
      id: 'asset_tileset_ferry',
      name: '渡口图集.png',
      kind: 'tileset',
      sourceHash: tFerry.sha256,
      currentHash: tFerry.sha256,
      width: 32,
      height: 16,
      tags: ['tileset'],
      frames: [
        { id: 'f_ferry_0', x: 0, y: 0, w: 16, h: 16, anchorX: 0, anchorY: 0, durationMs: 0, direction: null },
        { id: 'f_ferry_1', x: 16, y: 0, w: 16, h: 16, anchorX: 0, anchorY: 0, durationMs: 0, direction: null }
      ]
    },
    {
      id: 'asset_tileset_town',
      name: '北镇图集.png',
      kind: 'tileset',
      sourceHash: tTown.sha256,
      currentHash: tTown.sha256,
      width: 32,
      height: 16,
      tags: ['tileset'],
      frames: [
        { id: 'f_town_0', x: 0, y: 0, w: 16, h: 16, anchorX: 0, anchorY: 0, durationMs: 0, direction: null },
        { id: 'f_town_1', x: 16, y: 0, w: 16, h: 16, anchorX: 0, anchorY: 0, durationMs: 0, direction: null }
      ]
    },
    {
      id: 'asset_unused',
      name: '无关素材.png',
      kind: 'other',
      sourceHash: aUnused.sha256,
      currentHash: aUnused.sha256,
      width: 16,
      height: 16,
      tags: []
    }
  ]

  // Map A (map_ferry) <-> Map B (map_town) via bidirectional doors
  const ferryCells = new Array(16).fill(null)
  ferryCells[0] = { assetId: 'asset_tileset_ferry', frameId: 'f_ferry_0', h: false, v: false, d: false }
  ferryCells[1] = { assetId: 'asset_tileset_ferry', frameId: 'f_ferry_1', h: false, v: false, d: false }

  const townCells = new Array(16).fill(null)
  townCells[0] = { assetId: 'asset_tileset_town', frameId: 'f_town_0', h: false, v: false, d: false }

  const unusedCells = new Array(16).fill(null)
  unusedCells[0] = { assetId: 'asset_unused', frameId: 'asset_unused_0', h: false, v: false, d: false }

  doc.maps = [
    {
      id: 'map_ferry',
      name: '苇岸渡口',
      width: 4,
      height: 4,
      tileWidth: 16,
      tileHeight: 16,
      layers: [{ id: 'layer_ground', name: '地面', visible: true, locked: false, cells: ferryCells }],
      collision: new Array(16).fill(0),
      objects: [
        { id: 'anc_pier', kind: 'anchor', x: 1, y: 1, label: '码头' },
        { id: 'door_ferry_to_town', kind: 'door', x: 3, y: 1, targetMapId: 'map_town', targetX: 0, targetY: 1 }
      ]
    },
    {
      id: 'map_town',
      name: '北镇街口',
      width: 4,
      height: 4,
      tileWidth: 16,
      tileHeight: 16,
      layers: [{ id: 'layer_town_ground', name: '石板路', visible: true, locked: false, cells: townCells }],
      collision: new Array(16).fill(0),
      objects: [
        { id: 'door_town_to_ferry', kind: 'door', x: 0, y: 1, targetMapId: 'map_ferry', targetX: 2, targetY: 1 }
      ]
    },
    {
      id: 'map_unused',
      name: '无关荒野',
      width: 4,
      height: 4,
      tileWidth: 16,
      tileHeight: 16,
      layers: [{ id: 'layer_unused', name: '荒地', visible: true, locked: false, cells: unusedCells }],
      collision: new Array(16).fill(0),
      objects: []
    }
  ]

  doc.characters = [
    {
      id: 'char_boatman',
      name: '阿舟',
      role: '摆渡人',
      bio: '守在渡口十年的摆渡人。',
      hiddenSecret: '绝密：其实是旧朝暗卫',
      portraitId: 'asset_portrait_boatman',
      lockedFields: ['bio'],
      relationships: [{ targetId: 'char_healer', label: '旧识' }]
    },
    {
      id: 'char_healer',
      name: '林药师',
      role: '北镇药师',
      bio: '常在雨夜来渡口采药。',
      hiddenSecret: '绝密：藏着北镇密信',
      portraitId: 'asset_portrait_healer',
      relationships: [{ targetId: 'char_boatman', label: '旧识' }]
    },
    {
      id: 'char_unused',
      name: '路人甲',
      role: '无关人物'
    }
  ]

  // Sensitive/private editor-only fields that MUST ALWAYS be excluded from release packs
  const secretManuscriptText = '机密原稿正文：三月初一，阿舟在苇岸渡口遇见林药师，绝不能泄露到发行包。\n'
  const secretManuscriptBytes = new TextEncoder().encode(secretManuscriptText)
  const preparedSrc = prepareSource(secretManuscriptBytes, 'secret_manuscript.txt', 'utf-8')
  const docWithSrc = saveSource(doc, preparedSrc.source, 'proj_r01')

  docWithSrc.extensions = {
    characterNotes: {
      char_boatman: '编辑者私有备注：切勿外泄',
      char_healer: '编辑者私有备注：内部设定'
    },
    baselines: [
      { id: 'base_old', name: '历史基准快照', assetIds: ['asset_unused'] }
    ],
    trash: [
      {
        id: 'asset_trashed_old',
        name: '回收站旧图.png',
        kind: 'other',
        sourceHash: aUnused.sha256,
        currentHash: aUnused.sha256,
        width: 16,
        height: 16,
        tags: [],
        trashedAt: '2026-01-01T00:00:00.000Z'
      }
    ]
  }

  let withEvents = upsertTimelineEvent(docWithSrc, {
    id: 'evt_ferry_meet',
    title: '渡口初遇',
    kind: 'history',
    time: { type: 'exact', raw: '三月初一', precision: 'day', date: { year: 2026, month: 3, day: 1 } },
    participants: ['char_boatman', 'char_healer'],
    mapId: 'map_ferry',
    summary: '阿舟在苇岸渡口遇见来采药的林药师。',
    evidence: [{ sourceId: preparedSrc.source.id, revision: preparedSrc.source.revision, start: 0, end: 12 }]
  }, 'proj_r01').doc

  const assetBytesById = new Map([
    ['asset_portrait_boatman', pBoat.pngBytes],
    ['asset_portrait_healer', pHeal.pngBytes],
    ['asset_tileset_ferry', tFerry.pngBytes],
    ['asset_tileset_town', tTown.pngBytes],
    ['asset_unused', aUnused.pngBytes]
  ])

  const assetObjects = [
    { sha256: pBoat.sha256, bytes: pBoat.pngBytes, contentType: 'image/png' },
    { sha256: pHeal.sha256, bytes: pHeal.pngBytes, contentType: 'image/png' },
    { sha256: tFerry.sha256, bytes: tFerry.pngBytes, contentType: 'image/png' },
    { sha256: tTown.sha256, bytes: tTown.pngBytes, contentType: 'image/png' },
    { sha256: aUnused.sha256, bytes: aUnused.pngBytes, contentType: 'image/png' },
    { sha256: preparedSrc.source.hash, bytes: secretManuscriptBytes, contentType: 'text/plain; charset=utf-8' }
  ]

  return {
    doc: withEvents,
    sourceId: preparedSrc.source.id,
    assetBytesById,
    assetObjects,
    hashes: {
      pBoat: pBoat.sha256,
      pHeal: pHeal.sha256,
      tFerry: tFerry.sha256,
      tTown: tTown.sha256,
      aUnused: aUnused.sha256
    }
  }
}

test('R01-1 模块级：选 1 事件带出两人+头像+双向门地图（仅遍历一次）+图集；删图集显示事件到缺件路径并阻断；默认排除敏感数据与修订锁定失效', async () => {
  const { doc, sourceId, assetBytesById } = await buildR01Fixture()

  // 1) Select ONLY evt_ferry_meet -> pulls 2 characters, 2 portraits, 2 bidirectional-door maps, 2 tilesets
  const plan = computeReleasePlan(doc, {
    selection: { eventIds: ['evt_ferry_meet'] },
    options: { packName: '渡口事件发行包' },
    revisionLock: { projectId: 'proj-r01', rev: 2, editSeq: 7, dirty: false },
    assetBytesById
  })

  assert.equal(plan.ok, true)
  assert.equal(plan.canBuild, true)
  assert.deepEqual(plan.resolvedIds.eventIds, ['evt_ferry_meet'])
  assert.deepEqual([...plan.resolvedIds.characterIds].sort(), ['char_boatman', 'char_healer'])
  assert.deepEqual([...plan.resolvedIds.mapIds].sort(), ['map_ferry', 'map_town'])
  assert.deepEqual(
    [...plan.resolvedIds.assetIds].sort(),
    ['asset_portrait_boatman', 'asset_portrait_healer', 'asset_tileset_ferry', 'asset_tileset_town']
  )
  // Unselected unrelated entities MUST NOT be pulled in
  assert.equal(plan.resolvedIds.characterIds.includes('char_unused'), false)
  assert.equal(plan.resolvedIds.mapIds.includes('map_unused'), false)
  assert.equal(plan.resolvedIds.assetIds.includes('asset_unused'), false)

  // 2) Bidirectional door (map_ferry <-> map_town) MUST be visited ONCE per map
  assert.equal(plan.traversal.visitCounts['map:map_ferry'], 1)
  assert.equal(plan.traversal.visitCounts['map:map_town'], 1)
  assert.ok(
    plan.traversal.cycleEdges.some(e => e.from === 'map:map_town' && e.to === 'map:map_ferry' && e.relation === 'map_door'),
    '应记录双向门返程环边且不重复展开'
  )

  // 3) Selected vs autoIncluded separation + root-to-item paths + volume + excluded defaults
  assert.equal(plan.selected.length, 1)
  assert.equal(plan.selected[0].id, 'evt_ferry_meet')
  assert.equal(plan.autoIncluded.length, 8)
  const autoFerryTileset = plan.autoIncluded.find(i => i.id === 'asset_tileset_ferry')
  assert.ok(autoFerryTileset)
  assert.ok(autoFerryTileset.pathText.includes('evt_ferry_meet'))
  assert.ok(autoFerryTileset.pathText.includes('map_ferry'))
  assert.ok(autoFerryTileset.pathText.includes('asset_tileset_ferry'))
  assert.ok(plan.volume.totalBytes > 0)
  assert.ok(plan.volume.byCategory.assets > 0)
  assert.ok(plan.volume.byCategory.maps > 0)
  assert.ok(plan.volume.byCategory.characters > 0)
  assert.ok(plan.volume.byCategory.events > 0)
  const excludedIds = plan.excludedDefaults.map(e => e.id)
  assert.deepEqual(excludedIds, ['sources', 'secrets', 'history', 'private_notes'])

  // 4) Build pack from fresh locked plan & verify via standalone read-pack.js + zero sensitive leakage
  const built = await buildReleasePackFromPlan(plan, doc, assetBytesById, {
    projectId: 'proj-r01',
    rev: 2,
    editSeq: 7,
    doc
  })
  assert.equal(built.ok, true)
  const zipped = await createPlannedReleaseZip(built, JSZip)
  assert.equal(zipped.ok, true)

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r01-pack-'))
  try {
    const zipPath = path.join(tmpDir, zipped.filename)
    const outDir = path.join(tmpDir, 'out')
    fs.writeFileSync(zipPath, zipped.zipBytes)
    const verified = await readAndVerifyPack(zipPath, { outDir })
    assert.equal(verified.ok, true)
    assert.equal(verified.counts.events, 1)
    assert.equal(verified.counts.characters, 2)
    assert.equal(verified.counts.maps, 2)
    assert.equal(verified.counts.assets, 4)

    // Verify ZERO leakage of sources, evidence, private notes, hiddenSecret, baselines, or trash
    const allJsonText = [
      fs.readFileSync(path.join(outDir, 'manifest.json'), 'utf8'),
      fs.readFileSync(path.join(outDir, 'events/index.json'), 'utf8'),
      fs.readFileSync(path.join(outDir, 'characters/index.json'), 'utf8'),
      fs.readFileSync(path.join(outDir, 'maps/index.json'), 'utf8'),
      fs.readFileSync(path.join(outDir, 'assets/index.json'), 'utf8')
    ].join('\n')
    for (const forbidden of ['机密原稿', sourceId, '编辑者私有备注', '绝密：', 'lockedFields', 'baselines', 'asset_trashed_old', 'evidence']) {
      assert.equal(allJsonText.includes(forbidden), false, `发行包不得泄露 ${forbidden}`)
    }
    // B07 backup inspector must reject release pack
    await assert.rejects(() => inspectBackupZip(zipped.zipBytes), /备份|backup|project\.json/i)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }

  // 5) Delete tileset from doc.assets -> MUST show event -> map -> missing tileset path & refuse to build!
  const brokenDoc = structuredClone(doc)
  brokenDoc.assets = brokenDoc.assets.filter(a => a.id !== 'asset_tileset_ferry')
  const brokenPlan = computeReleasePlan(brokenDoc, {
    selection: { eventIds: ['evt_ferry_meet'] },
    options: { packName: '缺图集发行包' },
    revisionLock: { projectId: 'proj-r01', rev: 2, editSeq: 8, dirty: true },
    assetBytesById
  })
  assert.equal(brokenPlan.canBuild, false)
  const missTile = brokenPlan.missingDependencies.find(m => m.missingId === 'asset_tileset_ferry')
  assert.ok(missTile, '删图集后必须报告缺失图集')
  assert.equal(missTile.code, 'MISSING_ASSET')
  assert.deepEqual(
    missTile.path.map(s => `${s.kind}:${s.id}`),
    ['event:evt_ferry_meet', 'map:map_ferry', 'asset:asset_tileset_ferry']
  )
  assert.ok(missTile.pathText.includes('evt_ferry_meet') && missTile.pathText.includes('map_ferry') && missTile.pathText.includes('asset_tileset_ferry'))

  const blockedBuild = await buildReleasePackFromPlan(brokenPlan, brokenDoc, assetBytesById, {
    projectId: 'proj-r01',
    rev: 2,
    editSeq: 8,
    doc: brokenDoc
  })
  assert.equal(blockedBuild.ok, false)
  assert.equal(blockedBuild.code, 'MISSING_ASSET')
  assert.ok(blockedBuild.pathText.includes('evt_ferry_meet'))

  // 6) Delete tileset binary bytes -> MUST show event -> map -> tileset -> missing object path & refuse to build!
  const missingBytesMap = new Map(assetBytesById)
  missingBytesMap.delete('asset_tileset_town')
  const missingBytesPlan = computeReleasePlan(doc, {
    selection: { eventIds: ['evt_ferry_meet'] },
    options: { packName: '缺字节发行包' },
    revisionLock: { projectId: 'proj-r01', rev: 2, editSeq: 7, dirty: false },
    assetBytesById: missingBytesMap
  })
  assert.equal(missingBytesPlan.canBuild, false)
  const missBytes = missingBytesPlan.missingDependencies.find(m => m.code === 'MISSING_ASSET_BYTES' && m.missingId === 'asset_tileset_town')
  assert.ok(missBytes, '删除双向门目标地图图集字节后应显示完整事件到缺件路径')
  assert.deepEqual(
    missBytes.path.slice(0, 4).map(s => `${s.kind}:${s.id}`),
    ['event:evt_ferry_meet', 'map:map_ferry', 'map:map_town', 'asset:asset_tileset_town']
  )
  const blockedBytesBuild = await buildReleasePackFromPlan(missingBytesPlan, doc, missingBytesMap, {
    projectId: 'proj-r01',
    rev: 2,
    editSeq: 7,
    doc
  })
  assert.equal(blockedBytesBuild.ok, false)
  assert.equal(blockedBytesBuild.code, 'MISSING_ASSET_BYTES')

  // 7) Revision lock invalidation: any edit invalidates old plan until regenerated!
  const editedDoc = structuredClone(doc)
  editedDoc.name = '渡口北镇发行工程（已改名）'
  const staleCheck = isReleasePlanFresh(plan, {
    projectId: 'proj-r01',
    rev: 2,
    editSeq: 8,
    doc: editedDoc
  })
  assert.equal(staleCheck.fresh, false)
  assert.ok(staleCheck.changedFields.includes('editSeq'))
  assert.ok(staleCheck.changedFields.includes('docHash'))

  const staleBuild = await buildReleasePackFromPlan(plan, editedDoc, assetBytesById, {
    projectId: 'proj-r01',
    rev: 2,
    editSeq: 8,
    doc: editedDoc
  })
  assert.equal(staleBuild.ok, false)
  assert.equal(staleBuild.code, 'STALE_RELEASE_PLAN')
})

test('R01-2 真实 Chrome 端到端：发行向导选 1 事件带出两人/头像/双向门地图/图集、下载验证、编辑后旧计划失效重生成、删图集阻断并展示完整路径', async () => {
  await withBrowserSession(async ({ page, url, root }) => {
    const { doc, sourceId, assetObjects, hashes } = await buildR01Fixture()
    const repo = createProjectRepository(root)
    // First save empty shell so project exists on disk, upload binary objects, then save full v2 doc
    const init = await repo.saveVersion({ rev: 0, data: createEmptyDocumentV2(doc.name) })
    for (const obj of assetObjects) {
      await repo.putObject(init.id, obj.sha256, obj.bytes, obj.contentType)
    }
    const saved = await repo.saveVersion({ id: init.id, rev: init.rev, data: doc })

    await page.goto(url, { waitUntil: 'networkidle' })
    await page.selectOption('#projects', saved.id)
    await page.waitForFunction(() => !document.getElementById('releaseWizardOpenBtn').hidden)

    // 1) Open Release Wizard from real topbar button & select ONLY evt_ferry_meet
    await page.click('#releaseWizardOpenBtn')
    await page.waitForSelector('#releaseWizardDialog[open]')
    await page.check('#rwEventsList input[data-entity-id="evt_ferry_meet"]')

    await page.waitForFunction(() =>
      document.getElementById('rwSummary')?.dataset.canBuild === 'true' &&
      document.getElementById('rwExportZipBtn')?.disabled === false
    )

    const summaryData = await page.evaluate(() => ({ ...document.getElementById('rwSummary').dataset }))
    assert.equal(summaryData.eventCount, '1')
    assert.equal(summaryData.characterCount, '2')
    assert.equal(summaryData.mapCount, '2')
    assert.equal(summaryData.assetCount, '4')
    assert.ok(Number(summaryData.cycleEdgeCount) >= 1, '双向门去重计数应 >= 1')
    assert.ok(Number(summaryData.totalBytes) > 0, '预计体积应大于 0')

    const autoText = await page.textContent('#rwAutoIncludedList')
    assert.ok(autoText.includes('阿舟') && autoText.includes('林药师'), '应展示自动带入的两人')
    assert.ok(autoText.includes('阿舟立绘.png') && autoText.includes('药师立绘.png'), '应展示两人头像')
    assert.ok(autoText.includes('苇岸渡口') && autoText.includes('北镇街口'), '应展示事件地图与双向门关联地图')
    assert.ok(autoText.includes('渡口图集.png') && autoText.includes('北镇图集.png'), '应展示两张地图图集')

    const excludedText = await page.textContent('#rwExcludedList')
    assert.ok(excludedText.includes('原文') && excludedText.includes('密钥') && excludedText.includes('历史') && excludedText.includes('私有备注'))

    // 2) Download real release pack ZIP from browser & independently verify with tools/read-pack.js
    const [dl] = await Promise.all([
      page.waitForEvent('download'),
      page.click('#rwExportZipBtn')
    ])
    const dlPath = await dl.path()
    const verifyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r01-ui-verify-'))
    try {
      const report = await readAndVerifyPack(dlPath, { outDir: verifyDir })
      assert.equal(report.ok, true)
      assert.equal(report.counts.events, 1)
      assert.equal(report.counts.characters, 2)
      assert.equal(report.counts.maps, 2)
      assert.equal(report.counts.assets, 4)
      const charsJson = fs.readFileSync(path.join(verifyDir, 'characters/index.json'), 'utf8')
      assert.equal(charsJson.includes('绝密'), false, '默认不得导出 hiddenSecret')
      assert.equal(charsJson.includes('编辑者私有备注'), false, '不得导出私有备注')
      const eventsJson = fs.readFileSync(path.join(verifyDir, 'events/index.json'), 'utf8')
      assert.equal(eventsJson.includes(sourceId), false, '不得导出原文引用')
    } finally {
      fs.rmSync(verifyDir, { recursive: true, force: true })
    }

    const oldPlanId = await page.getAttribute('#rwLockBanner', 'data-plan-id')
    const oldEditSeq = await page.getAttribute('#rwLockBanner', 'data-edit-seq')

    // 3) Close wizard, edit world name in real UI -> reopen wizard -> old plan MUST be stale & export disabled!
    await page.click('#rwCloseBtn')
    await page.fill('#name', '渡口北镇发行工程·改版')
    await page.click('#releaseWizardOpenBtn')
    await page.waitForSelector('#releaseWizardDialog[open]')

    assert.equal(await page.evaluate(() => document.getElementById('rwStaleBanner').hidden), false, '编辑变化后必须提示旧计划已失效')
    assert.equal(await page.evaluate(() => document.getElementById('rwExportZipBtn').disabled), true, '旧计划失效时禁止直接导出')

    // Click regenerate -> new locked plan at newer editSeq becomes fresh & buildable again!
    await page.click('#rwRegenerateBtn')
    await page.waitForFunction(prevId => {
      const banner = document.getElementById('rwLockBanner')
      const stale = document.getElementById('rwStaleBanner')
      const btn = document.getElementById('rwExportZipBtn')
      return banner?.dataset.planId !== prevId && stale?.hidden === true && btn?.disabled === false
    }, oldPlanId)
    const newEditSeq = await page.getAttribute('#rwLockBanner', 'data-edit-seq')
    assert.notEqual(newEditSeq, oldEditSeq)

    // 4) Delete tileset binary object on disk & regenerate plan -> MUST display event -> map -> missing tileset path & disable export!
    const ferryTilesetObjPath = path.join(root, saved.id, 'objects', hashes.tFerry)
    fs.unlinkSync(ferryTilesetObjPath)

    await page.click('#rwRegenerateBtn')
    await page.waitForFunction(() =>
      document.getElementById('rwSummary')?.dataset.missingCount === '1' &&
      document.getElementById('rwExportZipBtn')?.disabled === true
    )

    const missingText = await page.textContent('#rwMissingList')
    assert.ok(missingText.includes('MISSING_ASSET_BYTES'), '应提示缺失图集字节')
    assert.ok(missingText.includes('evt_ferry_meet'), '缺件路径应以事件为起点')
    assert.ok(missingText.includes('map_ferry'), '缺件路径应包含中间地图')
    assert.ok(missingText.includes('asset_tileset_ferry'), '缺件路径应指向被删图集')
    assert.equal(await page.evaluate(() => document.getElementById('rwExportZipBtn').disabled), true, '缺图集后绝不能得到成功包')
  })
})

test('R01-3 组合选择、可选项开关与空选择阻断：纯素材/纯人物/地图组合均准确计算依赖，默认排除隐秘字段，显式勾选才纳入', async () => {
  const { doc, assetBytesById } = await buildR01Fixture()

  // 1) Empty selection cannot build
  const emptyPlan = computeReleasePlan(doc, {
    selection: {},
    options: { packName: '空包' },
    revisionLock: { projectId: 'proj-r01', rev: 1, editSeq: 1 }
  })
  assert.equal(emptyPlan.canBuild, false)
  assert.ok(emptyPlan.blockingIssues.some(i => i.code === 'EMPTY_SELECTION'))

  // 2) Asset-only selection produces ONLY that asset (no fake maps/characters/events)
  const assetOnly = computeReleasePlan(doc, {
    selection: { assetIds: ['asset_unused'] },
    options: { packName: '单素材包' },
    revisionLock: { projectId: 'proj-r01', rev: 1, editSeq: 1 },
    assetBytesById
  })
  assert.equal(assetOnly.canBuild, true)
  assert.deepEqual(assetOnly.resolvedIds.assetIds, ['asset_unused'])
  assert.equal(assetOnly.resolvedIds.mapIds.length, 0)
  assert.equal(assetOnly.resolvedIds.characterIds.length, 0)
  assert.equal(assetOnly.resolvedIds.eventIds.length, 0)

  // 3) Character-only selection pulls portrait when includeCharacterAssets=true, excludes hiddenSecret by default,
  //    and includes hiddenSecret ONLY when explicitly opted in
  const charDefault = computeReleasePlan(doc, {
    selection: { characterIds: ['char_boatman'] },
    options: { packName: '单人物包' },
    revisionLock: { projectId: 'proj-r01', rev: 1, editSeq: 1 },
    assetBytesById
  })
  assert.equal(charDefault.canBuild, true)
  assert.deepEqual(charDefault.resolvedIds.characterIds, ['char_boatman'])
  assert.deepEqual(charDefault.resolvedIds.assetIds, ['asset_portrait_boatman'])
  assert.equal(charDefault.resolvedIds.mapIds.length, 0)

  const builtDefault = await buildReleasePackFromPlan(charDefault, doc, assetBytesById, {
    projectId: 'proj-r01',
    rev: 1,
    editSeq: 1,
    doc
  })
  assert.equal(builtDefault.ok, true)
  assert.equal('hiddenSecret' in builtDefault.charactersIndex[0], false)

  // Opt-in includeRelatedCharacters + includeHiddenSecret
  const charOptIn = computeReleasePlan(doc, {
    selection: { characterIds: ['char_boatman'] },
    options: {
      packName: '关联人物含隐秘包',
      includeRelatedCharacters: true,
      includeHiddenSecret: true
    },
    revisionLock: { projectId: 'proj-r01', rev: 1, editSeq: 1 },
    assetBytesById
  })
  assert.equal(charOptIn.canBuild, true)
  assert.deepEqual([...charOptIn.resolvedIds.characterIds].sort(), ['char_boatman', 'char_healer'])
  assert.deepEqual([...charOptIn.resolvedIds.assetIds].sort(), ['asset_portrait_boatman', 'asset_portrait_healer'])
  const builtOptIn = await buildReleasePackFromPlan(charOptIn, doc, assetBytesById, {
    projectId: 'proj-r01',
    rev: 1,
    editSeq: 1,
    doc
  })
  assert.equal(builtOptIn.ok, true)
  assert.ok(builtOptIn.charactersIndex.find(c => c.id === 'char_boatman').hiddenSecret.includes('暗卫'))
})

