import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { withBrowserSession, withTempServer } from '../helpers/browser.js'
import { openMap, sample } from '../map-sample.js'
import { createEmptyDocumentV2, validateDocument } from '../../src/core/schema.js'
import { prepareSource, saveSource } from '../../src/text/source.js'
import {
  createExtractionJob,
  createOfflineMockAdapter,
  createServerHttpAdapter,
  runTwoStageExtraction,
  canApplyExtractionJob,
  applyExtractionJobResult,
  validateEvidenceRange
} from '../../src/text/jobs.js'
import { extractCandidates } from '../../src/text/offline.js'
import { registerPerson } from '../../src/text/registry.js'
import { validateExternalEndpointUrl } from '../../src/server/provider.js'
import { exportProjectBackup, restoreBackupZip } from '../../src/storage/backup.js'
import { createProjectRepository } from '../../src/storage/repository.js'

const f7Bytes = fs.readFileSync(new URL('../fixtures/F7_narrative/story_crlf.txt', import.meta.url))
const f7Text = f7Bytes.toString('utf8')

test('N06-1 两阶段提取、故障重试、预算、越界拦截、取消续跑不重复与过期结果防写入', async () => {
  const { source, text } = prepareSource(f7Bytes, 'story_crlf.txt', 'utf-8')
  assert.equal(text, f7Text)

  // 找到包含第一章正文(林舟/阿舟/药师)和第二章正文(三月初/次日/数年后)的分段索引
  const ch1BodyIdx = source.segments.findIndex(seg => text.slice(seg.start, seg.end).includes('渡口的林舟'))
  const ch2BodyIdx = source.segments.findIndex(seg => text.slice(seg.start, seg.end).includes('三月初，阿舟'))
  assert.ok(ch1BodyIdx >= 0 && ch2BodyIdx > ch1BodyIdx)

  const doc = saveSource(createEmptyDocumentV2('测试工程'), source, 'p1')
  const token = { projectId: 'p1', baseRev: 1, editSeq: 1, jobId: 'job_n06_1' }

  // 必须明确选模型与发送分段，绝不默认整本上传
  assert.throws(
    () => createExtractionJob({ token, source, text, segmentIndices: [ch1BodyIdx], model: '' }),
    /模型名称/
  )
  assert.throws(
    () => createExtractionJob({ token, source, text, segmentIndices: [], model: 'offline-mock-v1' }),
    /不会默认整本上传/
  )

  // 代理对边界保护（🌿 U+1F33F 为 UTF-16 代理对）
  const leafPos = text.indexOf('🌿')
  assert.ok(leafPos > 0)
  const splitCheck = validateEvidenceRange(
    { sourceId: source.id, revision: source.revision, start: leafPos + 1, end: leafPos + 2 },
    { sourceId: source.id, revision: source.revision, text }
  )
  assert.equal(splitCheck.ok, false)
  assert.equal(splitCheck.code, 'SURROGATE_BOUNDARY_SPLIT')

  // 1) 故障注入：第二段连续触发 超时 -> 429 -> 损坏 JSON -> 第4次成功
  const retryJob = createExtractionJob({
    token,
    source,
    text,
    segmentIndices: [ch1BodyIdx, ch2BodyIdx],
    provider: 'offline-mock',
    model: 'offline-mock-v1',
    maxCalls: 10,
    maxRetriesPerSegment: 3
  })
  const retryAdapter = createOfflineMockAdapter({
    segmentFaults: {
      [ch2BodyIdx]: ['timeout', '429', 'bad_json']
    }
  })

  await runTwoStageExtraction(retryJob, { adapter: retryAdapter, source, text })
  assert.equal(retryJob.stage, 'completed')
  assert.equal(retryJob.model, 'offline-mock-v1')
  assert.equal(retryJob.inputVersion.sourceRevision, 1)
  assert.equal(retryJob.retries.total, 3)
  assert.equal(retryJob.retries.bySegment[ch2BodyIdx], 3)
  // Stage1(1) + ch1Body(1) + ch2Body(1+3) = 6 calls
  assert.equal(retryJob.budget.usedCalls, 6)
  assert.equal(retryJob.budget.remainingCalls, 4)
  assert.deepEqual(
    retryJob.exceptions.map(e => e.code),
    ['TIMEOUT', 'RATE_LIMIT_429', 'INVALID_JSON']
  )

  // Stage 1 注册表正确区分两位同名「林舟」
  const linEntries = retryJob.registry.filter(r => r.name === '林舟')
  assert.equal(linEntries.length, 2)
  assert.notEqual(linEntries[0].tempEntityId, linEntries[1].tempEntityId)

  // Stage 2 提取出第二章 3 条事件，且保留模糊时间词原文、不编造具体年份
  assert.equal(retryJob.events.length, 3)
  assert.deepEqual(
    retryJob.events.map(e => e.time.raw),
    ['三月初', '次日', '数年后']
  )
  assert.ok(retryJob.events.every(e => e.time.kind === 'relative' && !/\d{4}/.test(e.title)))
  for (const cand of retryJob.candidates) {
    for (const ev of cand.evidence) {
      assert.ok(validateEvidenceRange(ev, { sourceId: source.id, revision: source.revision, text }).ok)
    }
  }

  // 2) 越界引用拦截：绝不写入候选，且记录到 exceptions
  const oorJob = createExtractionJob({
    token,
    source,
    text,
    segmentIndices: [ch1BodyIdx],
    provider: 'offline-mock',
    model: 'offline-mock-v1',
    maxCalls: 6,
    maxRetriesPerSegment: 1
  })
  const oorAdapter = createOfflineMockAdapter({
    stage1Faults: ['out_of_range'],
    segmentFaults: { [ch1BodyIdx]: ['out_of_range'] }
  })
  await runTwoStageExtraction(oorJob, { adapter: oorAdapter, source, text })
  assert.equal(oorJob.stage, 'completed')
  assert.ok(oorJob.exceptions.filter(e => e.code === 'OUT_OF_RANGE_EVIDENCE').length >= 2)
  assert.ok(!oorJob.registry.some(r => r.name === '越界角色'))
  assert.ok(!oorJob.candidates.some(c => c.value === '越界异常职业'))
  const applied = applyExtractionJobResult(doc, oorJob, { projectId: 'p1', token })
  assert.equal(validateDocument(applied.doc).ok, true)
  assert.equal(applied.doc.extensions.extractionJobs.length, 1)
  assert.equal(applied.doc.extensions.extractionJobs[0].model, 'offline-mock-v1')

  // 3) 取消与续跑：已成功的 Stage 1 和 ch1BodyIdx 绝不重复调用
  const resumeJob = createExtractionJob({
    token,
    source,
    text,
    segmentIndices: [ch1BodyIdx, ch2BodyIdx],
    provider: 'offline-mock',
    model: 'offline-mock-v1',
    maxCalls: 10,
    maxRetriesPerSegment: 2
  })
  const ac = new AbortController()
  const resumeAdapter = createOfflineMockAdapter({
    onCall(rec) {
      // 当即将进入第二个分段时取消
      if (rec.stage === 'stage2' && rec.segmentIndex === ch2BodyIdx && !ac.signal.aborted) {
        ac.abort('user_cancelled')
      }
    }
  })
  await runTwoStageExtraction(resumeJob, { adapter: resumeAdapter, source, text, signal: ac.signal })
  assert.equal(resumeJob.stage, 'cancelled')
  assert.equal(resumeJob.stage1Done, true)
  assert.equal(resumeJob.segmentStates[ch1BodyIdx].status, 'done')
  assert.equal(resumeJob.segmentStates[ch2BodyIdx].status, 'pending')

  const callsBeforeResume = resumeAdapter.callLog.length
  // 续跑：只应调用 ch2BodyIdx 一次，Stage 1 与 ch1BodyIdx 零重复
  await runTwoStageExtraction(resumeJob, { adapter: resumeAdapter, source, text })
  assert.equal(resumeJob.stage, 'completed')
  const stage1Calls = resumeAdapter.callLog.filter(c => c.stage === 'stage1')
  const ch1Calls = resumeAdapter.callLog.filter(c => c.stage === 'stage2' && c.segmentIndex === ch1BodyIdx)
  const ch2Calls = resumeAdapter.callLog.filter(c => c.stage === 'stage2' && c.segmentIndex === ch2BodyIdx)
  assert.equal(stage1Calls.length, 1, '第一阶段成功后续跑不得重复调用')
  assert.equal(ch1Calls.length, 1, '已成功分段续跑不得重复调用')
  assert.equal(resumeAdapter.callLog.length - callsBeforeResume, 1)
  assert.equal(ch2Calls.length, 2) // 1 次被取消 + 1 次续跑成功

  // 4) 过期结果防写入（切工程 / 改版本号 / 改编辑序号 / 原文修订变化均拒绝写入）
  assert.equal(canApplyExtractionJob(resumeJob, { token, doc }).ok, true)
  assert.equal(canApplyExtractionJob(resumeJob, { token: { ...token, projectId: 'other' }, doc }).ok, false)
  assert.equal(canApplyExtractionJob(resumeJob, { token: { ...token, editSeq: 2 }, doc }).ok, false)
  const changedSourceDoc = saveSource(doc, { ...source, revision: 2 }, 'p1')
  assert.equal(canApplyExtractionJob(resumeJob, { token, doc: changedSourceDoc }).ok, false)
  assert.throws(
    () => applyExtractionJobResult(changedSourceDoc, resumeJob, { projectId: 'p1', token }),
    /过期|已变化/
  )
})

test('N06-2 服务端模型适配安全校验：无密钥报错、拒收前端密钥、主机白名单与内网拦截、外部重试映射', async () => {
  // 静态 URL 安全校验覆盖
  assert.equal(validateExternalEndpointUrl('http://models.example.com/v1', ['models.example.com']).code, 'INSECURE_ENDPOINT')
  assert.equal(validateExternalEndpointUrl('https://user:pass@models.example.com/v1', ['models.example.com']).code, 'CREDENTIALS_IN_URL')
  assert.equal(validateExternalEndpointUrl('https://127.0.0.1/v1', ['127.0.0.1']).code, 'BLOCKED_ENDPOINT_HOST')
  assert.equal(validateExternalEndpointUrl('https://169.254.169.254/latest', ['169.254.169.254']).code, 'BLOCKED_ENDPOINT_HOST')
  assert.equal(validateExternalEndpointUrl('https://10.0.0.5/v1', ['10.0.0.5']).code, 'BLOCKED_ENDPOINT_HOST')
  assert.equal(validateExternalEndpointUrl('https://evil.example.org/v1', ['models.example.com']).code, 'ENDPOINT_NOT_ALLOWLISTED')
  assert.equal(validateExternalEndpointUrl('https://models.example.com/v1/extract', ['models.example.com']).ok, true)

  const post = (url, body) => fetch(url + '/text/extract', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  })
  const baseSlice = { index: 0, start: 0, text: '渡口的林舟，是摆渡人。' }

  // 服务器 1：无任何服务端密钥
  await withTempServer(async ({ url }) => {
    const statusRes = await fetch(url + '/text/providers')
    assert.equal(statusRes.status, 200)
    const statusJson = await statusRes.json()
    assert.equal(statusJson.hasServerKey, false)

    // 前端试图夹带 apiKey 被 400 拒绝
    const rKey = await post(url, {
      providerId: 'offline-mock',
      model: 'offline-mock-v1',
      stage: 'stage1',
      source: { id: 's1', revision: 1 },
      slices: [baseSlice],
      apiKey: 'should-never-be-accepted'
    })
    assert.equal(rKey.status, 400)
    assert.equal((await rKey.json()).code, 'KEY_FORBIDDEN_IN_CLIENT_BODY')

    // 空模型 / 空范围被 400 拒绝
    const rNoModel = await post(url, {
      providerId: 'offline-mock',
      model: '',
      stage: 'stage1',
      source: { id: 's1', revision: 1 },
      slices: [baseSlice]
    })
    assert.equal(rNoModel.status, 400)
    assert.equal((await rNoModel.json()).code, 'MISSING_MODEL')

    const rEmptyScope = await post(url, {
      providerId: 'offline-mock',
      model: 'offline-mock-v1',
      stage: 'stage1',
      source: { id: 's1', revision: 1 },
      slices: []
    })
    assert.equal(rEmptyScope.status, 400)
    assert.equal((await rEmptyScope.json()).code, 'EMPTY_SCOPE')

    // 离线模拟适配器在无密钥下可直接工作
    const rMock = await post(url, {
      providerId: 'offline-mock',
      model: 'offline-mock-v1',
      stage: 'stage1',
      source: { id: 's1', revision: 1 },
      slices: [baseSlice]
    })
    assert.equal(rMock.status, 200)
    const mockJson = await rMock.json()
    assert.equal(mockJson.ok, true)
    assert.equal(mockJson.registry.length, 1)
  }, { modelProviderOptions: { getEnv: () => ({}) } })

  // 外部接口无服务端密钥返回 401（即使 URL 在白名单内）
  await withTempServer(async ({ url }) => {
    const rNoKey = await post(url, {
      providerId: 'custom-http',
      model: 'user-selected-model',
      endpointUrl: 'https://models.example.com/v1/extract',
      stage: 'stage1',
      source: { id: 's1', revision: 1 },
      slices: [baseSlice]
    })
    assert.equal(rNoKey.status, 401)
    assert.equal((await rNoKey.json()).code, 'MISSING_SERVER_API_KEY')
  }, { modelProviderOptions: { getEnv: () => ({ PACKFORGE_MODEL_ALLOW_HOSTS: 'models.example.com' }) } })

  // 服务器 2：配置服务端密钥 + 允许列表 + 模拟外部上游
  const SECRET = 'srv-only-secret-token-999'
  const upstreamHeaders = []
  let upstreamMode = 'ok'
  await withTempServer(async ({ url }) => {
    // /text/providers 只返回布尔值，绝不回显密钥
    const pText = await (await fetch(url + '/text/providers')).text()
    assert.ok(!pText.includes(SECRET))
    assert.equal(JSON.parse(pText).hasServerKey, true)

    // 正常外部调用：服务端附带 Bearer 密钥，响应不泄露密钥
    const rExtOk = await post(url, {
      providerId: 'custom-http',
      model: 'user-chosen-model',
      endpointUrl: 'https://models.example.com/v1/extract',
      stage: 'stage1',
      source: { id: 's1', revision: 1 },
      slices: [baseSlice]
    })
    const extText = await rExtOk.text()
    assert.equal(rExtOk.status, 200)
    assert.ok(!extText.includes(SECRET))
    assert.equal(upstreamHeaders[0].auth, 'Bearer ' + SECRET)
    assert.equal(JSON.parse(extText).registry[0].name, '林舟')

    // 外部 429 / 坏 JSON / 超时映射
    upstreamMode = '429'
    const r429 = await post(url, {
      providerId: 'custom-http',
      model: 'user-chosen-model',
      endpointUrl: 'https://models.example.com/v1/extract',
      stage: 'stage1',
      source: { id: 's1', revision: 1 },
      slices: [baseSlice]
    })
    assert.equal(r429.status, 429)
    assert.equal((await r429.json()).code, 'RATE_LIMIT_429')

    upstreamMode = 'bad_json'
    const rBad = await post(url, {
      providerId: 'custom-http',
      model: 'user-chosen-model',
      endpointUrl: 'https://models.example.com/v1/extract',
      stage: 'stage1',
      source: { id: 's1', revision: 1 },
      slices: [baseSlice]
    })
    assert.equal(rBad.status, 422)
    assert.equal((await rBad.json()).code, 'INVALID_JSON')

    upstreamMode = 'timeout'
    const rTo = await post(url, {
      providerId: 'custom-http',
      model: 'user-chosen-model',
      endpointUrl: 'https://models.example.com/v1/extract',
      stage: 'stage1',
      source: { id: 's1', revision: 1 },
      slices: [baseSlice]
    })
    assert.equal(rTo.status, 504)
    assert.equal((await rTo.json()).code, 'TIMEOUT')
  }, {
    modelProviderOptions: {
      timeoutMs: 80,
      getEnv: () => ({
        PACKFORGE_MODEL_API_KEY: SECRET,
        PACKFORGE_MODEL_ALLOW_HOSTS: 'models.example.com'
      }),
      fetchImpl: async (reqUrl, init) => {
        upstreamHeaders.push({ url: reqUrl, auth: init.headers.Authorization })
        if (upstreamMode === '429') return new Response('rate limit', { status: 429 })
        if (upstreamMode === 'bad_json') return new Response('{broken json', { status: 200 })
        if (upstreamMode === 'timeout') {
          return await new Promise((_, reject) => {
            init.signal.addEventListener('abort', () => {
              const e = new Error('aborted')
              e.name = 'AbortError'
              reject(e)
            })
          })
        }
        return new Response(JSON.stringify({
          registry: [{
            tempEntityId: 'e1',
            name: '林舟',
            aliases: [],
            roles: ['摆渡人'],
            segmentIndex: 0,
            evidence: [{ sourceId: 's1', revision: 1, start: 3, end: 5 }]
          }]
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
    }
  })
})

test('N06-3 Chrome 实测：无密钥界面、默认单段发送、故障自动重试恢复、越界拦截、写入保存重开与备份还原', async () => {
  await withBrowserSession(async ({ page, url, root }) => {
    const ui = await openMap(page, url, sample())
    const id = await page.inputValue('#projects')
    const getProject = async () => (await (await fetch(url + '/projects', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, read: true })
    })).json()).data

    // 导入 F7 原文（无密钥下 N01–N05 正常可用）
    await page.click('#sourceOpen')
    await page.locator('#sourceInput').setInputFiles({
      name: 'story_crlf.txt',
      buffer: f7Bytes,
      mimeType: 'text/plain'
    })
    await page.click('#sourceConfirm')
    await page.waitForSelector('#sourceDialog', { state: 'hidden' })

    // 打开来源并启动可选两阶段提取面板
    await page.click('#sourceOpen')
    await page.selectOption('#sourceSelect', { label: 'story_crlf.txt' })
    await page.click('#aiExtractOpen')
    await page.waitForSelector('#n06JobPanel')

    // 浏览器中绝对没有密码/密钥输入框，且状态提示无密钥可用离线模拟
    assert.equal(await page.locator('#n06JobPanel input[type="password"]').count(), 0)
    await page.waitForFunction(() => document.querySelector('#n06ServerKeyStatus')?.dataset.hasServerKey === 'false')

    // 默认只勾选 1 段（绝不整本上传）
    const checkedCount = await page.locator('#n06SegmentList input[type="checkbox"]:checked').count()
    const totalCount = await page.locator('#n06SegmentList input[type="checkbox"]').count()
    assert.equal(checkedCount, 1)
    assert.ok(totalCount > 5, 'F7 原文应拆分为多段，默认仅选 1 段')

    // 找到第一章正文段和第二章正文段并显式勾选
    await page.click('#n06ScopeClearBtn')
    const seg1 = page.locator('#n06SegmentList input[data-segment-index="1"]')
    const seg3 = page.locator('#n06SegmentList input[data-segment-index="3"]')
    await seg1.check()
    await seg3.check()
    assert.equal(await page.locator('#n06ScopeSummary').getAttribute('data-selected-count'), '2')

    // 选择「模拟超时 + 429 + 坏 JSON 自动重试恢复」并开始执行
    await page.selectOption('#n06MockScenario', 'retry-recovered')
    await page.click('#n06StartBtn')
    await page.waitForFunction(() => document.querySelector('#n06Status')?.dataset.jobStage === 'completed')

    const statusEl = page.locator('#n06Status')
    assert.equal(await statusEl.getAttribute('data-retries-total'), '3')
    assert.equal(await statusEl.getAttribute('data-used-calls'), '6')
    assert.equal(await statusEl.getAttribute('data-remaining-calls'), '14')
    assert.equal(await statusEl.getAttribute('data-done-segments'), '2')
    assert.match(await page.locator('#n06RegistryList').innerText(), /林舟/)
    assert.match(await page.locator('#n06ResultList').innerText(), /三月初，阿舟在渡口遇见药师/)
    assert.match(await page.locator('#n06ExceptionList').innerText(), /TIMEOUT[\s\S]*RATE_LIMIT_429[\s\S]*INVALID_JSON/)

    // 写入候选到原文、保存工程、刷新重载验证持久化
    await page.click('#n06ApplyBtn')
    await page.click('#sourceClose')
    await page.click('#save')
    await page.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v'))

    const saved = await getProject()
    assert.equal(validateDocument(saved).ok, true)
    assert.ok(saved.sources[0].candidates.some(c => c.kind === 'event' && String(c.value).includes('三月初')))
    assert.equal(saved.extensions.extractionJobs.length, 1)
    assert.equal(saved.extensions.extractionJobs[0].model, 'offline-mock-v1')
    assert.equal(saved.extensions.extractionJobs[0].retriesTotal, 3)

    // 刷新页面后重开，验证越界引用拦截绝不写入无效候选
    await page.reload()
    await page.waitForSelector('#v2BrushFrameList button')
    await page.click('#sourceOpen')
    await page.selectOption('#sourceSelect', { label: 'story_crlf.txt' })
    await page.click('#aiExtractOpen')
    await page.waitForSelector('#n06JobPanel')
    await page.click('#n06ScopeClearBtn')
    await page.locator('#n06SegmentList input[data-segment-index="1"]').check()
    await page.selectOption('#n06MockScenario', 'out-of-range')
    await page.click('#n06StartBtn')
    await page.waitForFunction(() => document.querySelector('#n06Status')?.dataset.jobStage === 'completed')
    assert.match(await page.locator('#n06ExceptionList').innerText(), /OUT_OF_RANGE_EVIDENCE/)
    assert.doesNotMatch(await page.locator('#n06ResultList').innerText(), /伪造越界职业/)
    await page.click('#n06CloseBtn')
    await page.click('#sourceClose')
    await ui.read()

    // B07 备份与还原往返：保留 N06 写入的候选与任务摘要
    const repo = createProjectRepository(root)
    const { zipBuffer } = await exportProjectBackup(repo, id)
    const restoredDir = fs.mkdtempSync(path.join(os.tmpdir(), 'n06-restore-'))
    try {
      const repo2 = createProjectRepository(restoredDir)
      const restored = await restoreBackupZip(repo2, zipBuffer)
      assert.equal(restored.data.extensions.extractionJobs.length, 1)
      assert.equal(restored.data.extensions.extractionJobs[0].model, 'offline-mock-v1')
      assert.equal(restored.data.sources[0].candidates.length, saved.sources[0].candidates.length)
    } finally {
      fs.rmSync(restoredDir, { recursive: true, force: true })
    }
  })
})

test('N06-4 Chrome 实测：失败续跑成功段不重复 + B 解析期间切工程 A 过期晚到结果不写入', async () => {
  await withBrowserSession(async ({ page, url }) => {
    await openMap(page, url, sample())
    const projectA = await page.inputValue('#projects')

    // 创建工程 B（v2 模式）并导入 F7 原文
    await page.click('#add')
    await page.fill('#title', '工程B')
    await page.check('#newV2')
    await page.click('#form button.primary')
    await page.waitForFunction(idA => document.querySelector('#projects').value !== idA, projectA)
    const projectB = await page.inputValue('#projects')
    assert.notEqual(projectA, projectB)

    await page.click('#sourceOpen')
    await page.locator('#sourceInput').setInputFiles({
      name: 'story_crlf.txt',
      buffer: f7Bytes,
      mimeType: 'text/plain'
    })
    await page.click('#sourceConfirm')
    await page.waitForSelector('#sourceDialog', { state: 'hidden' })
    await page.click('#save')
    await page.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v2'))

    // 1) 在工程 B 中测试「第一段成功、第二段失败 -> 续跑只跑第二段（成功段不重复）」
    await page.click('#sourceOpen')
    await page.selectOption('#sourceSelect', { label: 'story_crlf.txt' })
    await page.click('#aiExtractOpen')
    await page.waitForSelector('#n06JobPanel')
    await page.click('#n06ScopeClearBtn')
    await page.locator('#n06SegmentList input[data-segment-index="1"]').check()
    await page.locator('#n06SegmentList input[data-segment-index="3"]').check()
    await page.fill('#n06RetryInput', '1')
    await page.selectOption('#n06MockScenario', 'retry-recovered')
    await page.click('#n06StartBtn')
    await page.waitForFunction(() => document.querySelector('#n06Status')?.dataset.jobStage === 'failed')

    // 此时 Stage1(1) + seg1(1) + seg3(1+1重试) = 4 次调用，seg1 已完成
    assert.equal(await page.locator('#n06Status').getAttribute('data-done-segments'), '1')
    assert.equal(await page.locator('#n06Status').getAttribute('data-used-calls'), '4')
    assert.equal(await page.locator('#n06ResumeBtn').isDisabled(), false)

    // 切换正常模式点击续跑：只多消耗 1 次调用（绝不重跑 Stage1 与 seg1）
    await page.selectOption('#n06MockScenario', 'normal')
    await page.click('#n06ResumeBtn')
    await page.waitForFunction(() => document.querySelector('#n06Status')?.dataset.jobStage === 'completed')
    assert.equal(await page.locator('#n06Status').getAttribute('data-done-segments'), '2')
    assert.equal(await page.locator('#n06Status').getAttribute('data-used-calls'), '5')

    // 2) 在工程 B 启动 slow-delay 慢速解析 -> 立即关闭来源并切换到工程 A -> 等待晚到时间后验证 A 未被污染
    await page.selectOption('#n06MockScenario', 'slow-delay')
    await page.click('#n06StartBtn')
    await page.waitForFunction(() => document.querySelector('#n06CancelBtn')?.disabled === false)
    await page.click('#sourceClose')
    await page.selectOption('#projects', projectA)
    await page.waitForFunction(idA => document.querySelector('#projects')?.value === idA, projectA)
    // 等待足够超过 slow-delay (400ms) 的时间，确认 B 晚到响应不会写进 A
    await page.waitForTimeout(700)

    const projAData = (await (await fetch(url + '/projects', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: projectA, read: true })
    })).json()).data
    assert.equal(projAData.sources.length, 0)
    assert.equal(projAData.extensions?.extractionJobs, undefined)
    assert.doesNotMatch(await page.locator('#status').innerText(), /未保存/)
  })
})

test('N06-5 同名人物在不同段的相同局部位置仍有独立身份，重跑与全文解析一致', async () => {
  const { source, text } = prepareSource(Buffer.from('# 一\n姓名：林舟\n职业：摆渡人\n# 二\n姓名：林舟\n职业：药师\n'), 'story.txt', 'utf-8')
  const token = { projectId: 'p', baseRev: 1, editSeq: 0, jobId: 'two-people' }
  const doc = saveSource(createEmptyDocumentV2(), source, token.projectId)
  const expected = extractCandidates(source, text).candidates.filter(c => c.kind === 'character')
  await withTempServer(async ({ url }) => {
    for (const adapter of [createOfflineMockAdapter(), createServerHttpAdapter({ baseUrl: url })]) {
      const job = createExtractionJob({ token, source, text, segmentIndices: [1, 3], model: 'offline-mock-v1' })
      await runTwoStageExtraction(job, { adapter, source, text })
      assert.equal(job.stage, 'completed')
      assert.deepEqual(job.candidates, expected)
      const people = expected.filter(c => c.field === 'name')
      assert.deepEqual(job.registry.map(p => p.tempEntityId), people.map(c => c.entityId))
      let updated = applyExtractionJobResult(doc, job, { token }).doc
      for (const person of people) {
        const role = expected.find(c => c.entityId === person.entityId && c.field === 'role')
        updated = registerPerson(updated, source.id, 1, person.entityId, {
          action: 'create', decisions: { [role.id]: { action: 'accept' } }
        })
      }
      assert.deepEqual(updated.characters.map(c => c.role), ['摆渡人', '药师'])
      assert.equal(applyExtractionJobResult(updated, job, { token }).addedCount, 0)
    }
  })
})
