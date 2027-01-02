import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import JSZip from 'jszip'
import { createEmptyDocumentV2, validateDocument } from '../../src/core/schema.js'
import { encodeRgbaPngStored, sha256Hex } from '../../src/core/hash.js'
import { prepareSource, saveSource } from '../../src/text/source.js'
import {
  applyExtractionJobResult,
  canApplyExtractionJob,
  createExtractionJob,
  createOfflineMockAdapter,
  reverifyExtractionJob,
  runTwoStageExtraction,
  summarizeExtractionDiff
} from '../../src/text/jobs.js'
import { registerPerson } from '../../src/text/registry.js'
import { updateCard } from '../../src/characters/card.js'
import {
  buildCharacterReleasePackPlan,
  buildCharactersOnlyJson,
  createCharacterReleaseZip,
  publicCharacterRecord,
  summarizeCharacterWorkflow
} from '../../src/export/characters.js'
import { RELEASE_PACK_FORMAT } from '../../src/export/assets.js'
import { inspectBackupZip } from '../../src/storage/backup.js'
import { readAndVerifyPack } from '../../tools/read-pack.js'
import { withBrowserSession } from '../helpers/browser.js'
import { openMap, sample } from '../map-sample.js'

const testDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(testDir, '../..')
const readerScript = path.join(repoRoot, 'tools/read-pack.js')
const f7Bytes = fs.readFileSync(new URL('../fixtures/F7_narrative/story_crlf.txt', import.meta.url))
const f7Text = f7Bytes.toString('utf8')

function makeSolidPng(width, height, rgba) {
  const buf = new Uint8Array(width * height * 4)
  for (let i = 0; i < width * height; i++) {
    buf[i * 4] = rgba[0]
    buf[i * 4 + 1] = rgba[1]
    buf[i * 4 + 2] = rgba[2]
    buf[i * 4 + 3] = rgba[3]
  }
  return encodeRgbaPngStored(width, height, buf)
}

function runReaderCli(zipPath, outDir, extraArgs = [], cwd = os.tmpdir()) {
  const res = spawnSync(
    process.execPath,
    [readerScript, zipPath, '--out', outDir, ...extraArgs],
    { cwd, encoding: 'utf8', timeout: 30_000 }
  )
  let parsed = null
  if (extraArgs.includes('--json')) {
    const combined = (res.stdout || '').trim() || (res.stderr || '').trim()
    try {
      parsed = JSON.parse(combined)
    } catch {
      parsed = null
    }
  }
  return {
    status: res.status,
    stdout: res.stdout,
    stderr: res.stderr,
    parsed
  }
}

test('N07-1 模块级：B->A->B 重新核对守卫、差异/依赖汇总、纯 JSON 与含头像/行走图发行包白名单及独立读取器按 ID 校验', async () => {
  const { source, text } = prepareSource(f7Bytes, 'story_crlf.txt', 'utf-8')
  const ch1Idx = source.segments.findIndex(seg => text.slice(seg.start, seg.end).includes('渡口的林舟'))
  const ch2Idx = source.segments.findIndex(seg => text.slice(seg.start, seg.end).includes('三月初，阿舟'))
  assert.ok(ch1Idx >= 0 && ch2Idx > ch1Idx)

  const docA = createEmptyDocumentV2('工程A')
  let docB = saveSource(createEmptyDocumentV2('工程B'), source, 'proj_b')
  const baselineEmptyB = structuredClone(docB)

  // 1) 在工程 B 运行离线模拟提取
  const tokenB1 = { projectId: 'proj_b', baseRev: 1, editSeq: 1, jobId: 'job_b_1' }
  const job = createExtractionJob({
    token: tokenB1,
    source,
    text,
    segmentIndices: [ch1Idx, ch2Idx],
    provider: 'offline-mock',
    model: 'offline-mock-v1',
    maxCalls: 10,
    maxRetriesPerSegment: 1
  })
  await runTwoStageExtraction(job, { adapter: createOfflineMockAdapter(), source, text })
  assert.equal(job.stage, 'completed')
  assert.ok(job.candidates.length >= 6)

  // 2) 切换到工程 A：严格禁止写入，也禁止在 A 中重新核对 B 的结果
  const tokenA = { projectId: 'proj_a', baseRev: 1, editSeq: 1, jobId: 'job_a_1' }
  const guardInA = canApplyExtractionJob(job, { projectId: 'proj_a', doc: docA, token: tokenA })
  assert.equal(guardInA.ok, false)
  assert.equal(guardInA.code, 'PROJECT_MISMATCH')

  const reverifyInA = reverifyExtractionJob(job, { token: tokenA, doc: docA, text })
  assert.equal(reverifyInA.ok, false)
  assert.equal(reverifyInA.code, 'PROJECT_MISMATCH')
  assert.equal(job.inputVersion.projectId, 'proj_b')
  assert.throws(
    () => applyExtractionJobResult(docA, job, { projectId: 'proj_a', token: tokenA }),
    /禁止写入当前工程/
  )

  // 3) 切回工程 B（新会话 jobId 变化）：直接写入被拦截为 NEEDS_REVERIFY；若编辑序号也变化则为 STALE_TOKEN；点击重新核对后即可安全写入
  const tokenBReturn = { projectId: 'proj_b', baseRev: 1, editSeq: 1, jobId: 'job_b_2' }
  const guardBackB = canApplyExtractionJob(job, { projectId: 'proj_b', doc: docB, token: tokenBReturn })
  assert.equal(guardBackB.ok, false)
  assert.equal(guardBackB.code, 'NEEDS_REVERIFY')

  const tokenB2 = { projectId: 'proj_b', baseRev: 1, editSeq: 2, jobId: 'job_b_3' }
  const guardEditedB = canApplyExtractionJob(job, { projectId: 'proj_b', doc: docB, token: tokenB2 })
  assert.equal(guardEditedB.ok, false)
  assert.equal(guardEditedB.code, 'STALE_TOKEN')

  const diffBefore = summarizeExtractionDiff(docB, job)
  assert.equal(diffBefore.added, job.candidates.length)
  assert.equal(diffBefore.modified, 0)

  const reverified = reverifyExtractionJob(job, { token: tokenB2, doc: docB, text })
  assert.equal(reverified.ok, true)
  assert.equal(reverified.diff.added, job.candidates.length)
  assert.equal(job.inputVersion.jobId, 'job_b_3')

  const applied = applyExtractionJobResult(docB, job, {
    projectId: 'proj_b',
    token: tokenB2,
    canApplyToken: () => true
  })
  assert.ok(applied.addedCount >= 6)
  docB = applied.doc

  // 4) 串联候选审阅：登记两位同名「林舟」，接受部分字段、拒绝 1 项、保留未处理项
  const charNameCands = docB.sources[0].candidates.filter(c => c.kind === 'character' && c.field === 'name')
  assert.ok(charNameCands.length >= 2)
  const firstEntityId = charNameCands[0].entityId
  const secondEntityId = charNameCands[1].entityId
  const firstGroup = docB.sources[0].candidates.filter(c => c.entityId === firstEntityId)
  const roleCand = firstGroup.find(c => c.field === 'role')
  const aliasCand = firstGroup.find(c => c.field === 'aliases')
  assert.ok(roleCand)

  const firstDecisions = {}
  firstDecisions[roleCand.id] = { action: 'accept' }
  if (aliasCand) firstDecisions[aliasCand.id] = { action: 'reject' }
  docB = registerPerson(docB, source.id, source.revision, firstEntityId, {
    action: 'create',
    decisions: firstDecisions
  })
  docB = registerPerson(docB, source.id, source.revision, secondEntityId, {
    action: 'create',
    decisions: {}
  })
  assert.equal(docB.characters.length, 2)

  // 添加真实头像 PNG (48x48) 与行走图 PNG (96x32, 3帧 down)
  const portraitBytes = makeSolidPng(48, 48, [220, 60, 40, 255])
  const spriteBytes = makeSolidPng(96, 32, [40, 180, 90, 255])
  const portraitHash = await sha256Hex(portraitBytes)
  const spriteHash = await sha256Hex(spriteBytes)
  const portraitAssetId = 'asset_portrait_lin'
  const spriteAssetId = 'asset_sprite_lin'
  docB.assets.push(
    {
      id: portraitAssetId,
      name: '林舟头像',
      kind: 'portrait',
      width: 48,
      height: 48,
      mime: 'image/png',
      currentHash: portraitHash,
      sourceHash: portraitHash,
      sourcePath: 'portraits/lin_zhou.png',
      tags: ['林舟', '头像'],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    },
    {
      id: spriteAssetId,
      name: '林舟行走图',
      kind: 'sprite',
      width: 96,
      height: 32,
      mime: 'image/png',
      currentHash: spriteHash,
      sourceHash: spriteHash,
      sourcePath: 'sprites/lin_zhou_walk.png',
      tags: ['林舟', '行走图'],
      frames: [
        { id: 'f_d0', name: 'down_0', x: 0, y: 0, w: 32, h: 32, anchorX: 0.5, anchorY: 1, durationMs: 160, direction: 'down', order: 0 },
        { id: 'f_d1', name: 'down_1', x: 32, y: 0, w: 32, h: 32, anchorX: 0.5, anchorY: 1, durationMs: 160, direction: 'down', order: 1 },
        { id: 'f_d2', name: 'down_2', x: 64, y: 0, w: 32, h: 32, anchorX: 0.5, anchorY: 1, durationMs: 160, direction: 'down', order: 2 }
      ],
      animation: { fps: 6, loop: true, directions: { down: ['f_d0', 'f_d1', 'f_d2'] } },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    }
  )
  const assetBytesById = new Map([
    [portraitAssetId, portraitBytes],
    [spriteAssetId, spriteBytes]
  ])

  const baselineWithTwoChars = structuredClone(docB)

  // 5) 编辑人物卡（含公开字段、hiddenSecret、编辑器私有备注 characterNotes、锁定字段、头像与行走图绑定）
  const editedChar = structuredClone(docB.characters[0])
  editedChar.bio = '在青溪渡口撑船十年的老摆渡人。'
  editedChar.hiddenSecret = '绝密：夜半藏有一封未寄出的旧信'
  editedChar.portraitId = portraitAssetId
  editedChar.spriteId = spriteAssetId
  editedChar.spriteDirection = 'down'
  editedChar.lockedFields = ['role']
  editedChar.fieldLabels = { role: 'fact', bio: 'inferred' }
  docB = updateCard(docB, editedChar, '仅编剧内部可见的创作草稿备注_SECRET_NOTE', 'proj_b')
  assert.equal(validateDocument(docB).ok, true)

  // 6) 核对工作流差异与依赖汇总
  const sumFromEmpty = summarizeCharacterWorkflow(docB, {
    baselineDoc: baselineEmptyB,
    includeAssets: true,
    includeHiddenSecret: false
  })
  assert.equal(sumFromEmpty.counts.added, 2)
  assert.equal(sumFromEmpty.counts.modified, 0)
  assert.ok(sumFromEmpty.counts.pending >= 1)
  assert.ok(sumFromEmpty.counts.rejected >= 1)
  assert.equal(sumFromEmpty.counts.requiredAssets, 2)
  assert.equal(sumFromEmpty.counts.blockingIssues, 0)
  assert.equal(sumFromEmpty.dependencies.ready, true)

  const sumFromTwo = summarizeCharacterWorkflow(docB, {
    baselineDoc: baselineWithTwoChars,
    includeAssets: true,
    includeHiddenSecret: false
  })
  assert.equal(sumFromTwo.counts.added, 0)
  assert.equal(sumFromTwo.counts.modified, 1)
  assert.ok(sumFromTwo.modifiedCharacters[0].fields.includes('bio'))

  // 缺失头像素材时应阻塞带素材模式导出
  const brokenDoc = structuredClone(docB)
  brokenDoc.characters[0].portraitId = 'asset_missing_999'
  const brokenSummary = summarizeCharacterWorkflow(brokenDoc, { includeAssets: true })
  assert.equal(brokenSummary.dependencies.ready, false)
  assert.ok(brokenSummary.dependencies.blockingIssues.some(i => i.code === 'MISSING_PORTRAIT_ASSET'))

  // 7) 纯 JSON 导出（不含头像/行走图、不含隐秘、不含任何编辑器私有字段或原文）
  const jsonOnly = await buildCharactersOnlyJson(docB, {
    includeHiddenSecret: false,
    packName: '青溪人物集'
  })
  assert.equal(jsonOnly.ok, true)
  const parsedJson = JSON.parse(jsonOnly.jsonText)
  assert.equal(parsedJson.length, 2)
  const firstPublic = parsedJson.find(c => c.id === editedChar.id)
  assert.equal(firstPublic.bio, '在青溪渡口撑船十年的老摆渡人。')
  assert.equal(firstPublic.portraitId, undefined)
  assert.equal(firstPublic.spriteId, undefined)
  assert.equal(firstPublic.hiddenSecret, undefined)
  assert.equal(firstPublic.lockedFields, undefined)
  assert.equal(firstPublic.fieldEvidence, undefined)
  assert.equal(firstPublic.fieldLabels, undefined)
  assert.doesNotMatch(jsonOnly.jsonText, /SECRET_NOTE|lockedFields|fieldEvidence|hiddenSecret|渡口的林舟/)

  // 8) 仅含人物 JSON 的 packforge-resource/2 发行包（无伪造地图、无素材）
  const jsonZipPlan = await buildCharacterReleasePackPlan(docB, new Map(), {
    includeAssets: false,
    includeHiddenSecret: false,
    packName: '青溪人物纯JSON包'
  })
  assert.equal(jsonZipPlan.manifest.format, RELEASE_PACK_FORMAT)
  assert.deepEqual(Object.keys(jsonZipPlan.manifest.entries), ['characters'])
  assert.equal(jsonZipPlan.summary.assetCount, 0)
  assert.equal(jsonZipPlan.summary.characterCount, 2)
  assert.equal(jsonZipPlan.manifest.entries.maps, undefined)
  const jsonZipBytes = (await createCharacterReleaseZip(jsonZipPlan, JSZip)).zipBytes

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'n07-unit-'))
  try {
    const jsonZipPath = path.join(tmpRoot, 'chars-only.zip')
    const jsonOutDir = path.join(tmpRoot, 'out-json-only')
    fs.writeFileSync(jsonZipPath, jsonZipBytes)
    const cliJsonOnly = runReaderCli(jsonZipPath, jsonOutDir, ['--character', editedChar.id, '--json'])
    assert.equal(cliJsonOnly.status, 0, cliJsonOnly.stderr)
    assert.equal(cliJsonOnly.parsed.ok, true)
    assert.equal(cliJsonOnly.parsed.counts.assets, 0)
    assert.equal(cliJsonOnly.parsed.counts.maps, 0)
    assert.equal(cliJsonOnly.parsed.counts.characters, 2)
    assert.equal(cliJsonOnly.parsed.selectedCharacter.id, editedChar.id)
    assert.equal(cliJsonOnly.parsed.selectedCharacter.portrait, null)
    assert.equal(cliJsonOnly.parsed.selectedCharacter.sprite, null)

    // 9) 含头像与行走图 PNG 的完整人物发行包 -> 独立读取器按 ID 校验（JSON + 文本输出 + 不存在 ID 失败）
    const fullPlan = await buildCharacterReleasePackPlan(docB, assetBytesById, {
      includeAssets: true,
      includeHiddenSecret: false,
      packName: '青溪人物完整包'
    })
    assert.deepEqual(Object.keys(fullPlan.manifest.entries).sort(), ['assets', 'characters'])
    assert.equal(fullPlan.summary.assetCount, 2)
    assert.equal(fullPlan.summary.characterCount, 2)
    assert.equal(fullPlan.manifest.entries.maps, undefined)
    const fullZipBytes = (await createCharacterReleaseZip(fullPlan, JSZip)).zipBytes
    const fullZipPath = path.join(tmpRoot, 'chars-full.zip')
    const fullOutDir = path.join(tmpRoot, 'out-full')
    fs.writeFileSync(fullZipPath, fullZipBytes)

    const cliFull = runReaderCli(fullZipPath, fullOutDir, ['--character', editedChar.id, '--json'])
    assert.equal(cliFull.status, 0, cliFull.stderr)
    assert.equal(cliFull.parsed.ok, true)
    assert.equal(cliFull.parsed.selectedCharacter.id, editedChar.id)
    assert.equal(cliFull.parsed.selectedCharacter.name, editedChar.name)
    assert.equal(cliFull.parsed.selectedCharacter.portrait.id, portraitAssetId)
    assert.equal(cliFull.parsed.selectedCharacter.portrait.width, 48)
    assert.equal(cliFull.parsed.selectedCharacter.portrait.height, 48)
    assert.deepEqual(cliFull.parsed.selectedCharacter.portrait.topLeftRgba, [220, 60, 40, 255])
    assert.equal(cliFull.parsed.selectedCharacter.sprite.id, spriteAssetId)
    assert.equal(cliFull.parsed.selectedCharacter.sprite.width, 96)
    assert.equal(cliFull.parsed.selectedCharacter.sprite.height, 32)
    assert.equal(cliFull.parsed.selectedCharacter.sprite.frameCount, 3)
    assert.deepEqual(cliFull.parsed.selectedCharacter.sprite.directions, ['down'])
    assert.equal(cliFull.parsed.selectedCharacter.sprite.spriteDirection, 'down')

    // 验证独立读取器文本模式按 ID 显示人物与头像路径
    const fullOutTextDir = path.join(tmpRoot, 'out-full-text')
    const cliText = runReaderCli(fullZipPath, fullOutTextDir, ['--character', editedChar.id])
    assert.equal(cliText.status, 0, cliText.stderr)
    assert.match(cliText.stdout, new RegExp(editedChar.id))
    assert.match(cliText.stdout, /林舟头像/)
    assert.match(cliText.stdout, /48x48/)
    assert.match(cliText.stdout, /林舟行走图/)

    // 查不存在的人物 ID 时应明确非零失败
    const badIdOutDir = path.join(tmpRoot, 'out-bad-id')
    const cliBadId = runReaderCli(fullZipPath, badIdOutDir, ['--character', 'char_not_exist', '--json'])
    assert.notEqual(cliBadId.status, 0)
    assert.equal(cliBadId.parsed.code, 'CHARACTER_NOT_FOUND')

    // 验证解包出来的 JSON 绝无私有备注、锁定列表、证据范围、默认关闭的 hiddenSecret 或原文
    const extractedCharsJson = fs.readFileSync(path.join(fullOutDir, 'characters/index.json'), 'utf8')
    assert.doesNotMatch(extractedCharsJson, /SECRET_NOTE|lockedFields|fieldEvidence|fieldLabels|hiddenSecret|绝密|渡口的林舟/)

    // 显式勾选 includeHiddenSecret=true 时才导出 hiddenSecret
    const withSecretRec = publicCharacterRecord(editedChar, { includeAssets: true, includeHiddenSecret: true })
    assert.equal(withSecretRec.hiddenSecret, '绝密：夜半藏有一封未寄出的旧信')
    assert.equal(withSecretRec.lockedFields, undefined)
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
})

test('N07-2 Chrome 实测：B 解析原文 -> 切 A 禁止写入 -> 回 B 重新核对写入 -> 登记并编辑锁定/绑定头像行走图 -> 重载保留', async () => {
  await withBrowserSession(async ({ page, url }) => {
    await openMap(page, url, sample())
    const projectA = await page.inputValue('#projects')

    // 创建工程 B (v2)
    await page.click('#add')
    await page.fill('#title', 'N07工程B')
    await page.check('#newV2')
    await page.click('#form button.primary')
    await page.waitForFunction(idA => document.querySelector('#projects').value !== idA, projectA)
    const projectB = await page.inputValue('#projects')
    assert.notEqual(projectA, projectB)

    // 向工程 B 导入头像 PNG 与行走图 PNG
    const portraitPng = makeSolidPng(48, 48, [180, 90, 210, 255])
    const spritePng = makeSolidPng(64, 32, [30, 140, 220, 255])
    await page.selectOption('#libImportKind', 'portrait')
    await page.locator('#libFiles').setInputFiles({
      name: 'lin_portrait.png',
      buffer: Buffer.from(portraitPng),
      mimeType: 'image/png'
    })
    await page.locator('#assetList .asset-item[data-asset-kind=portrait]').filter({ hasText: 'lin_portrait' }).waitFor()

    await page.selectOption('#libImportKind', 'sprite')
    await page.locator('#libFiles').setInputFiles({
      name: 'lin_walk.png',
      buffer: Buffer.from(spritePng),
      mimeType: 'image/png'
    })
    await page.locator('#assetList .asset-item[data-asset-kind=sprite]').filter({ hasText: 'lin_walk' }).waitFor()

    // 导入 F7 原文并保存工程 B
    await page.click('#sourceOpen')
    await page.locator('#sourceInput').setInputFiles({
      name: 'story_crlf.txt',
      buffer: f7Bytes,
      mimeType: 'text/plain'
    })
    await page.click('#sourceConfirm')
    await page.waitForSelector('#sourceDialog', { state: 'hidden' })
    await page.click('#save')
    await page.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v'))

    // 1) 在工程 B 运行两阶段提取，完成但先不点击写入（形成待提交结果）
    await page.click('#sourceOpen')
    await page.selectOption('#sourceSelect', { label: 'story_crlf.txt' })
    await page.click('#aiExtractOpen')
    await page.waitForSelector('#n06JobPanel')
    await page.click('#n06ScopeClearBtn')
    await page.locator('#n06SegmentList input[data-segment-index="1"]').check()
    await page.selectOption('#n06MockScenario', 'normal')
    await page.click('#n06StartBtn')
    await page.waitForFunction(() => document.querySelector('#n06Status')?.dataset.jobStage === 'completed')
    assert.equal(await page.locator('#n06ApplyBtn').isDisabled(), false)

    // 2) 不写入，关闭来源并切换到工程 A -> 验证工程 A 绝看不到也不受工程 B 暂存结果影响
    await page.click('#sourceClose')
    await page.selectOption('#projects', projectA)
    await page.waitForFunction(idA => document.querySelector('#projects').value === idA, projectA)
    await page.click('#sourceOpen')
    assert.equal(await page.locator('#sourceSelect').inputValue(), '')
    assert.equal(await page.locator('#sourceReader').isVisible(), false)
    await page.click('#sourceClose')

    const projAData = (await (await fetch(url + '/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: projectA, read: true })
    })).json()).data
    assert.equal(projAData.sources.length, 0)
    assert.equal(projAData.characters.length, 0)

    // 3) 切回工程 B -> 重新打开提取面板 -> 必须先「重新核对」后才允许写入
    await page.selectOption('#projects', projectB)
    await page.waitForFunction(idB => document.querySelector('#projects').value === idB, projectB)
    await page.click('#sourceOpen')
    await page.selectOption('#sourceSelect', { label: 'story_crlf.txt' })
    await page.click('#aiExtractOpen')
    await page.waitForSelector('#n06JobPanel')

    assert.equal(await page.locator('#n06Status').getAttribute('data-needs-reverify'), 'true')
    assert.equal(await page.locator('#n06ApplyBtn').isDisabled(), true)
    assert.equal(await page.locator('#n06ReverifyBtn').isDisabled(), false)

    // 点击「重新核对结果」后，写入按钮恢复可用，且差异汇总展示新增数量
    await page.click('#n06ReverifyBtn')
    await page.waitForFunction(() => document.querySelector('#n06ApplyBtn')?.disabled === false)
    assert.equal(await page.locator('#n06Status').getAttribute('data-needs-reverify'), 'false')
    assert.ok(Number(await page.locator('#n06DiffSummary').getAttribute('data-added')) > 0)

    // 点击写入候选
    await page.click('#n06ApplyBtn')
    await page.waitForSelector('#n06JobPanel', { state: 'detached' })

    // 4) 串联到候选审阅与人物登记（接受身份、拒绝别名、保留其他未处理候选）
    await page.click('#registryOpen')
    await page.waitForSelector('#registryCommit')
    const roleSelect = page.locator('#registryPanel select[data-field="role"]')
    if (await roleSelect.count()) await roleSelect.first().selectOption('accept')
    const aliasSelect = page.locator('#registryPanel select[data-field="aliases"]')
    if (await aliasSelect.count()) await aliasSelect.first().selectOption('reject')
    await page.click('#registryCommit')
    await page.waitForFunction(() => document.querySelector('#sourceToCardBtn')?.disabled === false)

    // 5) 直接串联进入人物卡编辑（修改经历、写隐秘、写编剧备注、锁定身份、绑定头像与行走图）
    await page.click('#sourceToCardBtn')
    await page.waitForSelector('#cardDialog[open]')

    const bioField = page.locator('#cardFields section[data-field="bio"]')
    await bioField.locator('xpath=ancestor::details').evaluate(d => { d.open = true })
    await bioField.locator('textarea').fill('手工精修：青溪渡口守船人，雨夜点灯。')
    // 展开隐私与关系分组，填写 hiddenSecret
    const hiddenField = page.locator('#cardFields section[data-field="hiddenSecret"]')
    await hiddenField.locator('xpath=ancestor::details').evaluate(d => { d.open = true })
    await hiddenField.locator('textarea').fill('隐藏秘密：船底暗格藏有旧玉佩')
    await page.fill('#cardNote', '内部草稿备注_NEVER_EXPORT')

    // 锁定身份字段
    await page.locator('#cardFields section[data-field="role"] button', { hasText: '锁定' }).click()

    // 绑定头像与行走图（外观与方向动画分组）
    const appearanceDetails = page.locator('#cardFields details', { hasText: '外观与方向动画' })
    await appearanceDetails.evaluate(d => { d.open = true })
    const portraitSelect = appearanceDetails.locator('select[aria-label="头像"]')
    const spriteSelect = appearanceDetails.locator('select[aria-label="立绘"]')
    const portraitVal = await portraitSelect.locator('option', { hasText: 'lin_portrait' }).getAttribute('value')
    const spriteVal = await spriteSelect.locator('option', { hasText: 'lin_walk' }).getAttribute('value')
    assert.ok(portraitVal && spriteVal)
    await portraitSelect.selectOption(portraitVal)
    await spriteSelect.selectOption(spriteVal)

    await page.click('#cardSave')
    await page.waitForSelector('#cardDialog', { state: 'hidden' })
    await page.click('#save')
    await page.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v'))

    // 6) 刷新重载页面，验证手工编辑、锁定字段、头像与行走图绑定全部保留
    await page.reload()
    await page.waitForFunction(idB => Array.from(document.querySelector('#projects')?.options ?? []).some(o => o.value === idB), projectB)
    await page.selectOption('#projects', projectB)
    await page.waitForFunction(() => document.querySelector('#cardOpen')?.hidden === false)
    await page.click('#cardOpen')
    await page.waitForSelector('#cardDialog[open]')
    const reloadedBio = page.locator('#cardFields section[data-field="bio"]')
    await reloadedBio.locator('xpath=ancestor::details').evaluate(d => { d.open = true })
    assert.equal(
      await reloadedBio.locator('textarea').inputValue(),
      '手工精修：青溪渡口守船人，雨夜点灯。'
    )
    assert.equal(await page.locator('#cardNote').inputValue(), '内部草稿备注_NEVER_EXPORT')
    assert.equal(
      await page.locator('#cardFields section[data-field="role"] input').isDisabled(),
      true
    )
    assert.equal(
      await page.locator('#cardFields section[data-field="role"] > button').textContent(),
      '解锁'
    )
    const reloadedAppearance = page.locator('#cardFields details', { hasText: '外观与方向动画' })
    await reloadedAppearance.evaluate(d => { d.open = true })
    assert.equal(await reloadedAppearance.locator('select[aria-label="头像"]').inputValue(), portraitVal)
    assert.equal(await reloadedAppearance.locator('select[aria-label="立绘"]').inputValue(), spriteVal)
    await page.click('#cardClose')
  })
})

test('N07-3 Chrome 实测：导出人物包对话框（新增/改动/未处理/拒绝/依赖汇总 + 纯 JSON + 含头像行走图 ZIP + 独立读取器按 ID 校验 + B07 拒绝混用）', async () => {
  await withBrowserSession(async ({ page, url }) => {
    await openMap(page, url, sample())
    const projectId = await page.inputValue('#projects')

    // 导入头像 PNG (32x32) 与行走图 PNG (64x32)
    const portraitPng = makeSolidPng(32, 32, [250, 120, 40, 255])
    const spritePng = makeSolidPng(64, 32, [50, 200, 160, 255])
    await page.selectOption('#libImportKind', 'portrait')
    await page.locator('#libFiles').setInputFiles({
      name: 'hero_face.png',
      buffer: Buffer.from(portraitPng),
      mimeType: 'image/png'
    })
    await page.locator('#assetList .asset-item[data-asset-kind=portrait]').filter({ hasText: 'hero_face' }).waitFor()
    await page.selectOption('#libImportKind', 'sprite')
    await page.locator('#libFiles').setInputFiles({
      name: 'hero_walk.png',
      buffer: Buffer.from(spritePng),
      mimeType: 'image/png'
    })
    await page.locator('#assetList .asset-item[data-asset-kind=sprite]').filter({ hasText: 'hero_walk' }).waitFor()

    // 导入原文、提取、登记 1 个人物并保留未处理与已拒绝候选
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

    await page.click('#registryOpen')
    await page.waitForSelector('#registryCommit')
    const roleSelect = page.locator('#registryPanel select[data-field="role"]')
    if (await roleSelect.count()) await roleSelect.first().selectOption('accept')
    await page.click('#registryCommit')

    // 重新打开登记面板并将第 2 个候选人物标记为拒绝，确保汇总中同时展示 新增 / 未处理 / 拒绝
    await page.click('#registryOpen')
    await page.waitForSelector('#registryCandidate')
    const candOptions = await page.locator('#registryCandidate option').evaluateAll(opts => opts.map(o => o.value))
    assert.ok(candOptions.length >= 2)
    await page.selectOption('#registryCandidate', candOptions[1])
    await page.selectOption('#registryAction', 'reject')
    await page.click('#registryCommit')

    // 跳转到人物卡，编辑经历/隐秘/备注并绑定头像与行走图
    await page.click('#sourceToCardBtn')
    await page.waitForSelector('#cardDialog[open]')
    const charId = await page.inputValue('#cardPerson')
    assert.ok(charId)
    const bioField3 = page.locator('#cardFields section[data-field="bio"]')
    await bioField3.locator('xpath=ancestor::details').evaluate(d => { d.open = true })
    await bioField3.locator('textarea').fill('导出测试人物经历文本')
    const hiddenField = page.locator('#cardFields section[data-field="hiddenSecret"]')
    await hiddenField.locator('xpath=ancestor::details').evaluate(d => { d.open = true })
    await hiddenField.locator('textarea').fill('默认不导出的隐秘内容_HIDDEN')
    await page.fill('#cardNote', '内部草稿备注_PRIVATE')

    const appearanceDetails = page.locator('#cardFields details', { hasText: '外观与方向动画' })
    await appearanceDetails.evaluate(d => { d.open = true })
    const portraitVal = await appearanceDetails.locator('select[aria-label="头像"] option', { hasText: 'hero_face' }).getAttribute('value')
    const spriteVal = await appearanceDetails.locator('select[aria-label="立绘"] option', { hasText: 'hero_walk' }).getAttribute('value')
    await appearanceDetails.locator('select[aria-label="头像"]').selectOption(portraitVal)
    await appearanceDetails.locator('select[aria-label="立绘"]').selectOption(spriteVal)
    await page.click('#cardSave')
    await page.waitForSelector('#cardDialog', { state: 'hidden' })
    await page.click('#save')
    await page.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v'))

    // 打开导出人物包对话框
    await page.click('#charPackOpen')
    await page.waitForSelector('#charPackDialog[open]')

    // 核对汇总：新增 >= 1、未处理 >= 1、拒绝 >= 1、依赖就绪、hiddenSecret 默认未勾选
    const summaryEl = page.locator('#charPackSummary')
    assert.ok(Number(await summaryEl.getAttribute('data-added-count')) >= 1)
    assert.ok(Number(await summaryEl.getAttribute('data-pending-count')) >= 1)
    assert.ok(Number(await summaryEl.getAttribute('data-rejected-count')) >= 1)
    assert.equal(await summaryEl.getAttribute('data-required-assets'), '2')
    assert.equal(await summaryEl.getAttribute('data-dep-ready'), 'true')
    assert.equal(await page.locator('#charPackIncludeHiddenSecret').isChecked(), false)

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'n07-e2e-'))
    try {
      // 1) 导出纯 JSON
      await page.selectOption('#charPackMode', 'raw-json')
      const [jsonDownload] = await Promise.all([
        page.waitForEvent('download'),
        page.click('#charPackExportBtn')
      ])
      const jsonPath = path.join(tmpRoot, jsonDownload.suggestedFilename())
      await jsonDownload.saveAs(jsonPath)
      const jsonRaw = fs.readFileSync(jsonPath, 'utf8')
      const jsonObj = JSON.parse(jsonRaw)
      assert.equal(jsonObj.length, 1)
      assert.equal(jsonObj[0].id, charId)
      assert.equal(jsonObj[0].bio, '导出测试人物经历文本')
      assert.equal(jsonObj[0].portraitId, undefined)
      assert.doesNotMatch(jsonRaw, /PRIVATE|HIDDEN|lockedFields|fieldEvidence/)

      // 2) 导出仅含人物 JSON 的资源包 ZIP
      await page.selectOption('#charPackMode', 'pack-json-only')
      const [jsonZipDownload] = await Promise.all([
        page.waitForEvent('download'),
        page.click('#charPackExportBtn')
      ])
      const jsonZipPath = path.join(tmpRoot, jsonZipDownload.suggestedFilename())
      await jsonZipDownload.saveAs(jsonZipPath)
      const jsonOnlyReport = await readAndVerifyPack(jsonZipPath, {
        outDir: path.join(tmpRoot, 'verify-json-only'),
        characterId: charId
      })
      assert.equal(jsonOnlyReport.ok, true)
      assert.equal(jsonOnlyReport.counts.assets, 0)
      assert.equal(jsonOnlyReport.counts.maps, 0)
      assert.equal(jsonOnlyReport.selectedCharacter.id, charId)
      assert.equal(jsonOnlyReport.selectedCharacter.portrait, null)

      // 3) 导出含头像与行走图的完整人物包 ZIP -> 独立读取器 CLI 按 ID 校验 + B07 拒绝将其当作备份导入
      await page.selectOption('#charPackMode', 'pack-with-assets')
      const [fullZipDownload] = await Promise.all([
        page.waitForEvent('download'),
        page.click('#charPackExportBtn')
      ])
      const fullZipPath = path.join(tmpRoot, fullZipDownload.suggestedFilename())
      await fullZipDownload.saveAs(fullZipPath)

      const fullOutDir = path.join(tmpRoot, 'verify-full')
      const cliRes = runReaderCli(fullZipPath, fullOutDir, ['--character', charId, '--json'])
      assert.equal(cliRes.status, 0, cliRes.stderr)
      assert.equal(cliRes.parsed.ok, true)
      assert.equal(cliRes.parsed.counts.assets, 2)
      assert.equal(cliRes.parsed.counts.characters, 1)
      assert.equal(cliRes.parsed.selectedCharacter.id, charId)
      assert.equal(cliRes.parsed.selectedCharacter.portrait.width, 32)
      assert.equal(cliRes.parsed.selectedCharacter.portrait.height, 32)
      assert.deepEqual(cliRes.parsed.selectedCharacter.portrait.topLeftRgba, [250, 120, 40, 255])
      assert.equal(cliRes.parsed.selectedCharacter.sprite.width, 64)
      assert.equal(cliRes.parsed.selectedCharacter.sprite.height, 32)
      assert.deepEqual(cliRes.parsed.selectedCharacter.sprite.topLeftRgba, [50, 200, 160, 255])

      const extractedChars = fs.readFileSync(path.join(fullOutDir, 'characters/index.json'), 'utf8')
      assert.doesNotMatch(extractedChars, /PRIVATE|HIDDEN|lockedFields|fieldEvidence|渡口的林舟/)

      // B07 边界守卫：人物发行包不能被误当作工程备份恢复
      const fullZipBytes = fs.readFileSync(fullZipPath)
      await assert.rejects(
        () => inspectBackupZip(fullZipBytes),
        err => err?.code === 'RELEASE_PACK_NOT_RESTORABLE'
      )

      assert.ok(projectId)
      await page.click('#charPackCloseBtn')
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })
})
