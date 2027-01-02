import {
  DEFAULT_BUDGET_CALLS,
  DEFAULT_MAX_RETRIES,
  applyExtractionJobResult,
  canApplyExtractionJob,
  createExtractionJob,
  createServerHttpAdapter,
  reverifyExtractionJob,
  runTwoStageExtraction,
  summarizeExtractionDiff
} from './jobs.js'

// Per-project staged (unapplied) extraction results, strictly isolated by projectId.
// Switching B -> A never exposes B's results in A; returning to B requires explicit re-verification before apply.
const stagedJobsByProject = new Map()

function saveStagedJob(projectId, sourceId, job) {
  if (!projectId || !sourceId || !job) return
  let bySource = stagedJobsByProject.get(projectId)
  if (!bySource) {
    bySource = new Map()
    stagedJobsByProject.set(projectId, bySource)
  }
  bySource.set(sourceId, job)
}

function getStagedJob(projectId, sourceId) {
  return stagedJobsByProject.get(projectId)?.get(sourceId) ?? null
}

function clearStagedJob(projectId, sourceId) {
  stagedJobsByProject.get(projectId)?.delete(sourceId)
}

const STAGE_LABELS = {
  idle: '未开始',
  stage1: '第一阶段：汇总实体注册表',
  stage2: '第二阶段：按段提取人物与事件',
  completed: '已完成',
  paused: '已暂停',
  failed: '部分或全部失败（可续跑）',
  cancelled: '已取消（可续跑未完成分段）',
  stale: '已过期（工程或原文已变化，禁止写入）'
}

const FIELD_LABELS = {
  name: '姓名',
  aliases: '别名',
  role: '身份',
  relationships: '关系',
  event: '事件',
  title: '标题',
  age: '年龄',
  bio: '经历',
  stance: '立场'
}

export function openExtractionJobPanel({
  container,
  session,
  source,
  text,
  activeSegmentIndex = 0,
  task,
  isTaskActive,
  onApplied,
  onStatus
}) {
  let currentJob = null
  let runController = null
  let disposed = false

  const root = document.createElement('div')
  root.id = 'n06JobPanel'
  root.className = 'n06-panel'

  const header = document.createElement('div')
  header.className = 'n06-header'
  const heading = document.createElement('strong')
  heading.textContent = '可选模型适配 · 两阶段提取（N06）'
  const keyBadge = document.createElement('span')
  keyBadge.id = 'n06ServerKeyStatus'
  keyBadge.className = 'n06-key-status'
  keyBadge.textContent = '正在检查服务端适配状态…'
  header.append(heading, keyBadge)

  const form = document.createElement('div')
  form.className = 'n06-form'

  // Provider select
  const providerLabel = document.createElement('label')
  providerLabel.textContent = '适配器 '
  const providerSelect = document.createElement('select')
  providerSelect.id = 'n06ProviderSelect'
  providerSelect.add(new Option('离线模拟适配器（无需密钥）', 'offline-mock'))
  providerSelect.add(new Option('服务端可选外部接口（密钥仅存服务端）', 'custom-http'))
  providerLabel.append(providerSelect)

  // Model input (never hardcoded to external vendor)
  const modelLabel = document.createElement('label')
  modelLabel.textContent = '模型名称 '
  const modelInput = document.createElement('input')
  modelInput.id = 'n06ModelInput'
  modelInput.type = 'text'
  modelInput.maxLength = 120
  modelInput.value = 'offline-mock-v1'
  modelInput.placeholder = '请填写选定的模型名'
  modelLabel.append(modelInput)

  // External endpoint URL (only shown for custom-http; no API key input in browser!)
  const endpointLabel = document.createElement('label')
  endpointLabel.id = 'n06EndpointRow'
  endpointLabel.hidden = true
  endpointLabel.textContent = '外部接口（HTTPS） '
  const endpointInput = document.createElement('input')
  endpointInput.id = 'n06EndpointInput'
  endpointInput.type = 'url'
  endpointInput.placeholder = 'https://example.com/v1/extract'
  endpointLabel.append(endpointInput)

  // Mock fault simulation selector (for offline-mock verification)
  const scenarioLabel = document.createElement('label')
  scenarioLabel.id = 'n06ScenarioRow'
  scenarioLabel.textContent = '模拟模式 '
  const scenarioSelect = document.createElement('select')
  scenarioSelect.id = 'n06MockScenario'
  scenarioSelect.add(new Option('正常两阶段提取', 'normal'))
  scenarioSelect.add(new Option('模拟超时 + 429 + 坏 JSON 自动重试恢复', 'retry-recovered'))
  scenarioSelect.add(new Option('模拟越界引用拦截', 'out-of-range'))
  scenarioSelect.add(new Option('模拟持续超时（测试失败与续跑）', 'always-timeout'))
  scenarioSelect.add(new Option('模拟慢速响应（测试取消与切工程隔离）', 'slow-delay'))
  scenarioLabel.append(scenarioSelect)

  // Budget & retries
  const budgetLabel = document.createElement('label')
  budgetLabel.textContent = '调用预算 '
  const budgetInput = document.createElement('input')
  budgetInput.id = 'n06BudgetInput'
  budgetInput.type = 'number'
  budgetInput.min = '1'
  budgetInput.max = '200'
  budgetInput.value = String(DEFAULT_BUDGET_CALLS)
  budgetLabel.append(budgetInput)

  const retryLabel = document.createElement('label')
  retryLabel.textContent = '单段重试上限 '
  const retryInput = document.createElement('input')
  retryInput.id = 'n06RetryInput'
  retryInput.type = 'number'
  retryInput.min = '0'
  retryInput.max = '10'
  retryInput.value = String(DEFAULT_MAX_RETRIES)
  retryLabel.append(retryInput)

  form.append(providerLabel, modelLabel, endpointLabel, scenarioLabel, budgetLabel, retryLabel)

  // Explicit sending scope selector — NEVER defaults to uploading the whole book!
  const scopeBox = document.createElement('div')
  scopeBox.className = 'n06-scope-box'
  const scopeHead = document.createElement('div')
  scopeHead.className = 'n06-scope-head'
  const scopeSummary = document.createElement('span')
  scopeSummary.id = 'n06ScopeSummary'
  const scopeCurrentBtn = document.createElement('button')
  scopeCurrentBtn.type = 'button'
  scopeCurrentBtn.id = 'n06ScopeCurrentBtn'
  scopeCurrentBtn.textContent = '仅选当前段'
  const scopeClearBtn = document.createElement('button')
  scopeClearBtn.type = 'button'
  scopeClearBtn.id = 'n06ScopeClearBtn'
  scopeClearBtn.textContent = '清空勾选'
  scopeHead.append(scopeSummary, scopeCurrentBtn, scopeClearBtn)

  const segList = document.createElement('div')
  segList.id = 'n06SegmentList'
  segList.className = 'n06-segment-list'

  const segCheckboxes = []
  const initialIdx = Number.isInteger(activeSegmentIndex) && activeSegmentIndex >= 0 && activeSegmentIndex < source.segments.length
    ? activeSegmentIndex
    : 0

  for (const [idx, seg] of source.segments.entries()) {
    const item = document.createElement('label')
    item.className = 'n06-seg-item'
    const cb = document.createElement('input')
    cb.type = 'checkbox'
    cb.value = String(idx)
    cb.dataset.segmentIndex = String(idx)
    cb.checked = idx === initialIdx // Default: ONLY active segment, NEVER whole book!
    cb.onchange = updateScopeSummary
    const chapTitle = source.chapters[seg.chapter]?.title || '正文'
    const span = document.createElement('span')
    span.textContent = `段 ${idx + 1} · ${chapTitle} [${seg.start}, ${seg.end}) · ${seg.end - seg.start} 字`
    item.append(cb, span)
    segList.append(item)
    segCheckboxes.push(cb)
  }

  function getSelectedSegmentIndices() {
    return segCheckboxes.filter(cb => cb.checked).map(cb => Number(cb.value))
  }

  function updateScopeSummary() {
    const selected = getSelectedSegmentIndices()
    const chars = selected.reduce((sum, idx) => {
      const seg = source.segments[idx]
      return sum + (seg.end - seg.start)
    }, 0)
    scopeSummary.textContent = `发送范围：已选 ${selected.length} / ${source.segments.length} 段（共 ${chars} 字符；默认仅当前段，不整本上传）`
    scopeSummary.dataset.selectedCount = String(selected.length)
    scopeSummary.dataset.selectedChars = String(chars)
  }

  scopeCurrentBtn.onclick = () => {
    for (const cb of segCheckboxes) cb.checked = Number(cb.value) === initialIdx
    updateScopeSummary()
  }
  scopeClearBtn.onclick = () => {
    for (const cb of segCheckboxes) cb.checked = false
    updateScopeSummary()
  }
  updateScopeSummary()
  scopeBox.append(scopeHead, segList)

  // Controls
  const actions = document.createElement('div')
  actions.className = 'n06-actions'
  const startBtn = document.createElement('button')
  startBtn.id = 'n06StartBtn'
  startBtn.type = 'button'
  startBtn.className = 'primary'
  startBtn.textContent = '开始两阶段提取'

  const cancelBtn = document.createElement('button')
  cancelBtn.id = 'n06CancelBtn'
  cancelBtn.type = 'button'
  cancelBtn.disabled = true
  cancelBtn.textContent = '取消任务'

  const resumeBtn = document.createElement('button')
  resumeBtn.id = 'n06ResumeBtn'
  resumeBtn.type = 'button'
  resumeBtn.disabled = true
  resumeBtn.textContent = '继续未完成分段'

  const reverifyBtn = document.createElement('button')
  reverifyBtn.id = 'n06ReverifyBtn'
  reverifyBtn.type = 'button'
  reverifyBtn.disabled = true
  reverifyBtn.textContent = '重新核对结果'

  const applyBtn = document.createElement('button')
  applyBtn.id = 'n06ApplyBtn'
  applyBtn.type = 'button'
  applyBtn.disabled = true
  applyBtn.textContent = '写入候选到原文'

  const closeBtn = document.createElement('button')
  closeBtn.id = 'n06CloseBtn'
  closeBtn.type = 'button'
  closeBtn.textContent = '关闭面板'

  actions.append(startBtn, cancelBtn, resumeBtn, reverifyBtn, applyBtn, closeBtn)

  const statusLine = document.createElement('p')
  statusLine.id = 'n06Status'
  statusLine.className = 'n06-status'
  statusLine.setAttribute('role', 'status')
  statusLine.textContent = '就绪：请选择发送分段与模型后点击「开始两阶段提取」。'

  const diffSummaryLine = document.createElement('p')
  diffSummaryLine.id = 'n06DiffSummary'
  diffSummaryLine.className = 'n06-diff-summary'
  diffSummaryLine.hidden = true

  const outputGrid = document.createElement('div')
  outputGrid.className = 'n06-output'

  const registryBox = document.createElement('div')
  registryBox.id = 'n06RegistryList'
  registryBox.className = 'n06-section'

  const resultBox = document.createElement('div')
  resultBox.id = 'n06ResultList'
  resultBox.className = 'n06-section'

  const exceptionBox = document.createElement('div')
  exceptionBox.id = 'n06ExceptionList'
  exceptionBox.className = 'n06-section'

  outputGrid.append(registryBox, resultBox, exceptionBox)
  root.append(header, form, scopeBox, actions, statusLine, diffSummaryLine, outputGrid)
  container.replaceChildren(root)

  providerSelect.onchange = () => {
    const isExternal = providerSelect.value === 'custom-http'
    endpointLabel.hidden = !isExternal
    scenarioLabel.hidden = isExternal
    if (isExternal && modelInput.value === 'offline-mock-v1') {
      modelInput.value = ''
    } else if (!isExternal && !modelInput.value.trim()) {
      modelInput.value = 'offline-mock-v1'
    }
  }

  // Fetch server-side provider status (boolean hasServerKey only, never secrets)
  fetch('/text/providers')
    .then(r => (r.ok ? r.json() : null))
    .then(info => {
      if (disposed || !info) return
      keyBadge.textContent = info.hasServerKey
        ? `服务端密钥：已配置（允许主机：${info.allowHosts.length ? info.allowHosts.join(', ') : '未设置'}）`
        : '服务端密钥：未配置（可使用离线模拟适配器，N01–N05 无需密钥）'
      keyBadge.dataset.hasServerKey = String(Boolean(info.hasServerKey))
    })
    .catch(() => {
      if (!disposed) keyBadge.textContent = '服务端状态读取失败（可使用离线模式）'
    })

  function renderJobState(job) {
    if (disposed || !job) return
    const doneCount = job.scope.segmentIndices.filter(i => job.segmentStates[i]?.status === 'done').length
    const totalSegs = job.scope.segmentIndices.length
    const running = Boolean(runController)

    statusLine.dataset.jobStage = job.stage
    statusLine.dataset.usedCalls = String(job.budget.usedCalls)
    statusLine.dataset.remainingCalls = String(job.budget.remainingCalls)
    statusLine.dataset.retriesTotal = String(job.retries.total)
    statusLine.dataset.doneSegments = String(doneCount)
    statusLine.dataset.exceptionCount = String(job.exceptions.length)
    statusLine.textContent =
      `状态：${STAGE_LABELS[job.stage] || job.stage} · 模型 ${job.model} · 修订 v${job.inputVersion.sourceRevision} · ` +
      `已完成 ${doneCount}/${totalSegs} 段 · 重试 ${job.retries.total} 次 · 剩余预算 ${job.budget.remainingCalls}/${job.budget.maxCalls} · ` +
      `候选 ${job.candidates.length} 项 · 事件 ${job.events.length} 项 · 异常 ${job.exceptions.length} 项`

    startBtn.disabled = running
    cancelBtn.disabled = !running
    const canResume = !running && job.stage !== 'completed' && job.stage !== 'stale' && doneCount < totalSegs
    resumeBtn.disabled = !canResume

    const freshCheck = canApplyExtractionJob(job, {
      token: task.token,
      doc: session.state.doc,
      canApplyToken: () => isTaskActive(task)
    })
    const needsReverify = !running && !freshCheck.ok &&
      ['NEEDS_REVERIFY', 'STALE_TOKEN'].includes(freshCheck.code) &&
      job.inputVersion.projectId === task.token.projectId &&
      job.stage !== 'cancelled' &&
      (job.candidates.length > 0 || job.stage === 'completed')
    reverifyBtn.disabled = !needsReverify
    statusLine.dataset.needsReverify = String(Boolean(needsReverify))

    const canApplyNow = !running && freshCheck.ok && (job.candidates.length > 0 || job.stage === 'completed')
    applyBtn.disabled = !canApplyNow

    if (job.candidates.length > 0 || needsReverify) {
      const diff = summarizeExtractionDiff(session.state.doc, job)
      diffSummaryLine.hidden = false
      diffSummaryLine.dataset.added = String(diff.added)
      diffSummaryLine.dataset.modified = String(diff.modified)
      diffSummaryLine.dataset.pending = String(diff.pending)
      diffSummaryLine.dataset.rejected = String(diff.rejected)
      const lockNote = diff.lockedConflicts.length
        ? ` · 锁定保护 ${diff.lockedConflicts.length} 项`
        : ''
      const reverifyNote = needsReverify
        ? ' · 检测到切工程或重开后的暂存结果，请先点击「重新核对结果」后再写入'
        : ''
      diffSummaryLine.textContent =
        `差异汇总：新增 ${diff.added} · 改动 ${diff.modified} · 未处理 ${diff.pending} · 拒绝 ${diff.rejected}${lockNote}${reverifyNote}`
    } else {
      diffSummaryLine.hidden = true
    }

    // Stage 1 Registry
    registryBox.replaceChildren()
    const regTitle = document.createElement('strong')
    regTitle.textContent = `第一阶段 · 实体注册表（${job.registry.length} 项）`
    registryBox.append(regTitle)
    for (const entry of job.registry) {
      const p = document.createElement('div')
      p.className = 'n06-item'
      const ev = entry.evidence[0]
      const aliasTxt = entry.aliases?.length ? ` · 别名 ${entry.aliases.join('、')}` : ''
      const roleTxt = entry.roles?.length ? ` · 身份 ${entry.roles.join('/')}` : ''
      p.textContent = `${entry.name}${aliasTxt}${roleTxt} · 证据 [${ev.start}, ${ev.end})`
      registryBox.append(p)
    }

    // Stage 2 Candidates & Events
    resultBox.replaceChildren()
    const resTitle = document.createElement('strong')
    resTitle.textContent = `第二阶段 · 人物候选（${job.candidates.length}）与事件（${job.events.length}）`
    resultBox.append(resTitle)
    for (const cand of job.candidates) {
      const art = document.createElement('article')
      art.className = 'n06-item'
      const ev = cand.evidence[0]
      const val = Array.isArray(cand.value) ? cand.value.join('、') : String(cand.value ?? '')
      const label = FIELD_LABELS[cand.field] || cand.field
      const head = document.createElement('div')
      head.textContent = `[${cand.kind}] ${label}：${val}（${cand.origin} · ${cand.status}） · [${ev.start}, ${ev.end})`
      const quote = document.createElement('div')
      quote.className = 'n06-quote'
      quote.textContent = text.slice(ev.start, ev.end)
      art.append(head, quote)
      resultBox.append(art)
    }

    // Exceptions
    exceptionBox.replaceChildren()
    const exTitle = document.createElement('strong')
    exTitle.textContent = `异常与重试记录（${job.exceptions.length}）`
    exceptionBox.append(exTitle)
    for (const ex of job.exceptions) {
      const p = document.createElement('div')
      p.className = 'n06-exception'
      const segPart = Number.isInteger(ex.segmentIndex) ? `段 ${ex.segmentIndex + 1} · ` : ''
      p.textContent = `[${ex.code}] ${segPart}${ex.message}`
      exceptionBox.append(p)
    }
  }

  async function executeJob(job) {
    if (disposed) return
    if (runController) runController.abort('superseded')
    runController = new AbortController()
    const myController = runController

    // Update budget if user increased it before resuming
    const inputBudget = Number(budgetInput.value)
    if (Number.isInteger(inputBudget) && inputBudget > job.budget.maxCalls) {
      const delta = inputBudget - job.budget.maxCalls
      job.budget.maxCalls = inputBudget
      job.budget.remainingCalls += delta
    }
    const inputRetries = Number(retryInput.value)
    if (Number.isInteger(inputRetries) && inputRetries >= 0) {
      job.budget.maxRetriesPerSegment = inputRetries
    }

    const selectedIndices = job.scope.segmentIndices
    const faultTargetIndex = selectedIndices.length > 1 ? selectedIndices[1] : selectedIndices[0]

    const adapter = createServerHttpAdapter({
      providerId: job.provider,
      endpointUrl: job.endpointUrl,
      mockScenario: scenarioSelect.value,
      mockDelayMs: scenarioSelect.value === 'slow-delay' ? 400 : 0,
      faultSegmentIndex: faultTargetIndex
    })

    renderJobState(job)
    try {
      await runTwoStageExtraction(job, {
        adapter,
        source,
        text,
        signal: myController.signal,
        canContinue: () => !disposed && isTaskActive(task),
        onProgress: j => renderJobState(j)
      })
    } finally {
      if (runController === myController) runController = null
      if (!disposed && isTaskActive(task) && (job.candidates.length > 0 || job.stage === 'completed')) {
        saveStagedJob(task.token.projectId, source.id, job)
      }
      renderJobState(job)
    }
  }

  startBtn.onclick = async () => {
    if (disposed || runController) return
    if (!isTaskActive(task)) {
      statusLine.textContent = '工程或原文已变化，请重新打开来源后再开始提取。'
      return
    }
    try {
      currentJob = createExtractionJob({
        token: task.token,
        source,
        text,
        segmentIndices: getSelectedSegmentIndices(),
        provider: providerSelect.value,
        model: modelInput.value,
        endpointUrl: endpointInput.value,
        maxCalls: Number(budgetInput.value),
        maxRetriesPerSegment: Number(retryInput.value)
      })
      await executeJob(currentJob)
    } catch (err) {
      statusLine.textContent = err.message
    }
  }

  cancelBtn.onclick = () => {
    if (runController) runController.abort('user_cancelled')
  }

  resumeBtn.onclick = async () => {
    if (disposed || runController || !currentJob) return
    if (!isTaskActive(task)) {
      currentJob.stage = 'stale'
      renderJobState(currentJob)
      return
    }
    // Reset failed segment statuses to pending while strictly keeping `done` segments untouched!
    for (const idx of currentJob.scope.segmentIndices) {
      if (currentJob.segmentStates[idx].status === 'failed') {
        currentJob.segmentStates[idx].status = 'pending'
      }
    }
    await executeJob(currentJob)
  }

  reverifyBtn.onclick = () => {
    if (disposed || runController || !currentJob) return
    if (!isTaskActive(task)) {
      statusLine.textContent = '工程或原文状态已变化，请重新打开来源后再核对。'
      return
    }
    const checked = reverifyExtractionJob(currentJob, {
      token: task.token,
      doc: session.state.doc,
      text
    })
    if (!checked.ok) {
      statusLine.textContent = checked.reason
      renderJobState(currentJob)
      return
    }
    renderJobState(currentJob)
    if (onStatus) {
      onStatus(`已完成重新核对：新增 ${checked.diff.added} · 改动 ${checked.diff.modified} · 未处理 ${checked.diff.pending}，现在可写入候选`)
    }
  }

  applyBtn.onclick = () => {
    if (disposed || runController || !currentJob) return
    try {
      const applied = applyExtractionJobResult(session.state.doc, currentJob, {
        projectId: task.token.projectId,
        token: task.token,
        canApplyToken: () => isTaskActive(task)
      })
      clearStagedJob(task.token.projectId, source.id)
      onApplied(applied)
      if (onStatus) {
        onStatus(`已写入 ${applied.addedCount} 项新候选（模型 ${applied.summary.model} · 剩余预算 ${applied.summary.remainingCalls}），请保存工程`)
      }
      container.replaceChildren()
    } catch (err) {
      statusLine.textContent = err.message
      renderJobState(currentJob)
    }
  }

  // Restore any unapplied staged result belonging strictly to THIS projectId + source.id.
  // It will remain non-applicable (`#n06ApplyBtn` disabled) until explicitly re-verified via `#n06ReverifyBtn`.
  const existingStaged = getStagedJob(task.token.projectId, source.id)
  if (existingStaged) {
    currentJob = existingStaged
    renderJobState(currentJob)
  }

  closeBtn.onclick = () => {
    dispose()
    container.replaceChildren()
  }

  function dispose() {
    disposed = true
    if (runController) {
      runController.abort('panel_closed')
      runController = null
    }
  }

  return { dispose }
}
