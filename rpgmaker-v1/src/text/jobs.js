import { sha256Hex } from '../core/hash.js'
import { validateDocument } from '../core/schema.js'
import { extractCandidates, mergeCandidates } from './offline.js'
import { saveSource } from './source.js'

export const MAX_EXTRACT_SLICE_CHARS = 8000
export const DEFAULT_MAX_RETRIES = 3
export const DEFAULT_BUDGET_CALLS = 20

const RETRYABLE_CODES = new Set(['TIMEOUT', 'RATE_LIMIT_429', 'INVALID_JSON', 'UPSTREAM_NETWORK_ERROR'])
const VALID_ORIGINS = new Set(['explicit', 'inferred', 'manual'])
const VALID_STATUSES = new Set(['pending', 'accepted', 'rejected', 'conflict'])

function isSurrogateSplit(text, index) {
  if (typeof text !== 'string' || index <= 0 || index >= text.length) return false
  return /[\uD800-\uDBFF]/.test(text[index - 1]) && /[\uDC00-\uDFFF]/.test(text[index])
}

/**
 * Validates a single UTF-16 evidence citation against source metadata, full text bounds,
 * surrogate-pair boundaries, and (when provided) the segment's allowed range.
 */
export function validateEvidenceRange(ev, { sourceId, revision, text, textLength, segment = null }) {
  const maxLen = typeof text === 'string' ? text.length : textLength
  if (!ev || typeof ev !== 'object') {
    return { ok: false, code: 'OUT_OF_RANGE_EVIDENCE', reason: '证据项必须是对象' }
  }
  if (ev.sourceId !== sourceId || ev.revision !== revision) {
    return { ok: false, code: 'EVIDENCE_SOURCE_MISMATCH', reason: '证据来源或修订号不匹配' }
  }
  if (!Number.isInteger(ev.start) || !Number.isInteger(ev.end)) {
    return { ok: false, code: 'OUT_OF_RANGE_EVIDENCE', reason: '证据起止偏移必须为整数' }
  }
  if (ev.start < 0 || ev.end <= ev.start || ev.end > maxLen) {
    return {
      ok: false,
      code: 'OUT_OF_RANGE_EVIDENCE',
      reason: `证据范围 [${ev.start}, ${ev.end}) 超出原文长度 ${maxLen}`
    }
  }
  if (typeof text === 'string' && (isSurrogateSplit(text, ev.start) || isSurrogateSplit(text, ev.end))) {
    return {
      ok: false,
      code: 'SURROGATE_BOUNDARY_SPLIT',
      reason: `证据范围 [${ev.start}, ${ev.end}) 切在 UTF-16 代理对中间`
    }
  }
  if (segment) {
    const minStart = Number.isInteger(segment.contextStart) ? segment.contextStart : segment.start
    if (ev.start < minStart || ev.end > segment.end) {
      return {
        ok: false,
        code: 'OUT_OF_RANGE_EVIDENCE',
        reason: `证据范围 [${ev.start}, ${ev.end}) 超出当前分段范围 [${minStart}, ${segment.end})`
      }
    }
  }
  return { ok: true }
}

function makeAbortError() {
  const err = new Error('任务已取消')
  err.code = 'CANCELLED'
  err.retryable = false
  return err
}

function sleepAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(makeAbortError())
      return
    }
    const timer = setTimeout(() => {
      cleanup()
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      cleanup()
      reject(makeAbortError())
    }
    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort)
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
  })
}

function buildLocalStage1(source, slices) {
  const registry = []
  const seen = new Set()
  for (const slice of slices) {
    const { candidates } = extractCandidates({ id: source.id, revision: source.revision }, slice.text)
    for (const nameCand of candidates.filter(c => c.kind === 'character' && c.field === 'name')) {
      const group = candidates.filter(c => c.entityId === nameCand.entityId)
      const aliases = group
        .filter(c => c.field === 'aliases')
        .flatMap(c => (Array.isArray(c.value) ? c.value : [c.value]))
      const roles = group.filter(c => c.field === 'role').map(c => c.value)
      const ev = nameCand.evidence[0]
      const absStart = slice.start + ev.start
      const absEnd = slice.start + ev.end
      const key = `${nameCand.value}::${roles[0] || ''}::${absStart}`
      if (!seen.has(key)) {
        seen.add(key)
        registry.push({
          tempEntityId: nameCand.entityId,
          name: nameCand.value,
          aliases: [...new Set(aliases)],
          roles: [...new Set(roles)],
          segmentIndex: slice.index,
          evidence: [{ sourceId: source.id, revision: source.revision, start: absStart, end: absEnd }]
        })
      }
    }
  }
  return { registry, exceptions: [] }
}

function buildLocalStage2(source, slice, registry = []) {
  const { candidates: localCandidates } = extractCandidates(
    { id: source.id, revision: source.revision },
    slice.text
  )
  const candidates = localCandidates.map(c => ({
    ...c,
    evidence: c.evidence.map(ev => ({
      sourceId: source.id,
      revision: source.revision,
      start: slice.start + ev.start,
      end: slice.start + ev.end
    }))
  }))

  const events = []
  const relTimeRe = /^(三月初|次日|数年后|翌日|当夜|数日后|次年)[，,]?/
  for (const match of slice.text.matchAll(/[^。！？\r\n]+[。！？]?/gu)) {
    const sentence = match[0].trim()
    if (!sentence) continue
    const localStart = match.index + match[0].indexOf(sentence)
    const localEnd = localStart + sentence.length
    const absStart = slice.start + localStart
    const absEnd = slice.start + localEnd
    const timeMatch = sentence.match(relTimeRe)
    const hasEventVerb = /(遇见|分别|返回|启程|抵达|约定|重逢|失踪|出发)/.test(sentence)
    if (!timeMatch && !hasEventVerb) continue

    const participants = []
    for (const reg of registry) {
      const tokens = [reg.name, ...(reg.aliases || []), ...(reg.roles || [])].filter(Boolean)
      if (tokens.some(t => sentence.includes(t))) {
        participants.push(reg.tempEntityId || reg.name)
      }
    }
    const eventItem = {
      title: sentence.replace(/[。！？]+$/, '').slice(0, 60),
      kind: 'history',
      time: timeMatch ? { raw: timeMatch[1], kind: 'relative' } : { raw: '', kind: 'unknown' },
      participants: [...new Set(participants)],
      evidence: [{ sourceId: source.id, revision: source.revision, start: absStart, end: absEnd }]
    }
    events.push(eventItem)
    candidates.push({
      kind: 'event',
      field: 'event',
      value: eventItem.title,
      origin: 'inferred',
      status: 'pending',
      evidence: eventItem.evidence
    })
  }
  return { candidates, events, exceptions: [] }
}

/**
 * Pure offline mock adapter (zero API keys, deterministic two-stage extraction).
 * Supports programmable fault injection for timeout, 429, bad JSON, out-of-range evidence, and delay.
 */
export function createOfflineMockAdapter(options = {}) {
  const {
    stage1Faults = [],
    segmentFaults = {}, // { [segmentIndex]: ['timeout' | '429' | 'bad_json' | 'out_of_range', ...] }
    delayMs = 0,
    onCall = null
  } = options

  const callLog = []
  let stage1Attempt = 0
  const segmentAttempts = new Map()

  function triggerFault(kind) {
    if (kind === 'timeout') {
      const e = new Error('模拟请求超时')
      e.code = 'TIMEOUT'
      e.retryable = true
      throw e
    }
    if (kind === '429') {
      const e = new Error('模拟限流 429')
      e.code = 'RATE_LIMIT_429'
      e.retryable = true
      throw e
    }
    if (kind === 'bad_json') {
      const e = new Error('模拟损坏 JSON 响应')
      e.code = 'INVALID_JSON'
      e.retryable = true
      throw e
    }
  }

  async function invoke(req, { signal } = {}) {
    if (signal?.aborted) throw makeAbortError()
    const record = {
      stage: req.stage,
      segmentIndex: req.stage === 'stage2' ? req.slice.index : null,
      model: req.model
    }
    callLog.push(record)
    if (onCall) await onCall(record, req)

    if (delayMs > 0) {
      await sleepAbortable(delayMs, signal)
    }
    if (signal?.aborted) throw makeAbortError()

    if (req.stage === 'stage1') {
      const fault = stage1Faults[stage1Attempt]
      stage1Attempt += 1
      if (fault && fault !== 'out_of_range') triggerFault(fault)
      const res = buildLocalStage1(req.source, req.slices)
      if (fault === 'out_of_range') {
        res.registry.push({
          tempEntityId: 'bad_reg',
          name: '越界角色',
          aliases: [],
          roles: [],
          segmentIndex: req.slices[0].index,
          evidence: [{ sourceId: req.source.id, revision: req.source.revision, start: 999999, end: 1000010 }]
        })
      }
      return res
    }

    const idx = req.slice.index
    const attempt = segmentAttempts.get(idx) ?? 0
    segmentAttempts.set(idx, attempt + 1)
    const faultsForSeg = segmentFaults[idx] || []
    const fault = faultsForSeg[attempt]
    if (fault && fault !== 'out_of_range') triggerFault(fault)

    const res = buildLocalStage2(req.source, req.slice, req.registry)
    if (fault === 'out_of_range') {
      res.candidates.push({
        kind: 'character',
        field: 'role',
        value: '越界异常职业',
        origin: 'inferred',
        status: 'pending',
        evidence: [{
          sourceId: req.source.id,
          revision: req.source.revision,
          start: req.slice.end + 100,
          end: req.slice.end + 120
        }]
      })
    }
    return res
  }

  return {
    id: 'offline-mock',
    callLog,
    invoke
  }
}

/**
 * Browser/Node HTTP adapter talking exclusively to local server `/text/extract`.
 * Never sends or touches API keys in the browser.
 */
export function createServerHttpAdapter({
  baseUrl = '',
  providerId = 'offline-mock',
  endpointUrl = '',
  mockScenario = 'normal',
  mockDelayMs = 0,
  faultSegmentIndex = 0,
  fetchImpl = globalThis.fetch
} = {}) {
  async function invoke(req, { signal } = {}) {
    let response
    try {
      response = await fetchImpl(baseUrl + '/text/extract', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jobId: req.jobId,
          providerId,
          model: req.model,
          endpointUrl: providerId === 'custom-http' ? endpointUrl : undefined,
          stage: req.stage,
          source: req.source,
          slices: req.stage === 'stage1' ? req.slices : undefined,
          slice: req.stage === 'stage2' ? req.slice : undefined,
          registry: req.stage === 'stage2' ? req.registry : undefined,
          mockScenario: providerId === 'offline-mock' ? mockScenario : undefined,
          mockDelayMs: providerId === 'offline-mock' ? mockDelayMs : undefined,
          faultSegmentIndex: providerId === 'offline-mock' ? faultSegmentIndex : undefined
        }),
        signal
      })
    } catch (err) {
      if (signal?.aborted || err?.name === 'AbortError') throw makeAbortError()
      const e = new Error('无法连接本地模型适配服务')
      e.code = 'UPSTREAM_NETWORK_ERROR'
      e.retryable = true
      throw e
    }

    const rawText = await response.text()
    let parsed
    try {
      parsed = JSON.parse(rawText)
    } catch {
      const e = new Error('服务端返回了损坏的 JSON')
      e.code = 'INVALID_JSON'
      e.retryable = true
      throw e
    }

    if (!response.ok) {
      const e = new Error(parsed?.message || '模型提取调用失败')
      e.code = parsed?.code || (response.status === 429 ? 'RATE_LIMIT_429' : (response.status === 408 || response.status === 504) ? 'TIMEOUT' : 'EXTRACT_ERROR')
      e.status = response.status
      e.retryable = RETRYABLE_CODES.has(e.code)
      throw e
    }
    return parsed
  }

  return { id: providerId, invoke }
}

/**
 * Creates a resumable, auditable two-stage extraction job.
 * Requires explicit model name and explicit segmentIndices (never auto-uploads whole book).
 */
export function createExtractionJob({
  token,
  source,
  text,
  segmentIndices,
  provider = 'offline-mock',
  model,
  endpointUrl = '',
  maxCalls = DEFAULT_BUDGET_CALLS,
  maxRetriesPerSegment = DEFAULT_MAX_RETRIES
}) {
  if (!source || !Array.isArray(source.segments) || !source.segments.length) {
    throw new Error('原文缺少有效分段，无法创建提取任务')
  }
  if (typeof text !== 'string' || source.segments.at(-1).end !== text.length) {
    throw new Error('原文长度与分段范围不一致')
  }
  const cleanModel = String(model || '').trim()
  if (!cleanModel) {
    throw new Error('请明确选择或填写模型名称')
  }
  if (!Array.isArray(segmentIndices) || !segmentIndices.length) {
    throw new Error('请明确选择需要发送的分段范围（不会默认整本上传）')
  }

  const uniqueIndices = [...new Set(segmentIndices)].filter(
    i => Number.isInteger(i) && i >= 0 && i < source.segments.length
  ).sort((a, b) => a - b)
  if (!uniqueIndices.length) {
    throw new Error('选中的分段索引超出范围')
  }

  const totalChars = uniqueIndices.reduce((sum, idx) => {
    const seg = source.segments[idx]
    return sum + (seg.end - seg.start)
  }, 0)

  const parsedBudget = Number.isInteger(maxCalls) && maxCalls >= 1 ? maxCalls : DEFAULT_BUDGET_CALLS
  const parsedRetries = Number.isInteger(maxRetriesPerSegment) && maxRetriesPerSegment >= 0
    ? maxRetriesPerSegment
    : DEFAULT_MAX_RETRIES

  const segmentStates = {}
  for (const idx of uniqueIndices) {
    segmentStates[idx] = { status: 'pending', attempts: 0, lastError: null }
  }

  return {
    jobId: token?.jobId || 'ext_' + crypto.randomUUID(),
    provider,
    model: cleanModel,
    endpointUrl: provider === 'custom-http' ? String(endpointUrl || '').trim() : '',
    inputVersion: {
      projectId: token?.projectId ?? null,
      baseRev: token?.baseRev ?? null,
      editSeq: token?.editSeq ?? null,
      jobId: token?.jobId ?? null,
      sourceId: source.id,
      sourceRevision: source.revision,
      sourceHash: source.hash
    },
    scope: {
      segmentIndices: uniqueIndices,
      totalChars
    },
    stage: 'idle',
    stage1Done: false,
    retries: {
      total: 0,
      stage1: 0,
      bySegment: {}
    },
    budget: {
      maxCalls: parsedBudget,
      usedCalls: 0,
      remainingCalls: parsedBudget,
      maxRetriesPerSegment: parsedRetries
    },
    segmentStates,
    registry: [],
    candidates: [],
    events: [],
    exceptions: []
  }
}

function normalizeCandidate(raw, source, segment, text) {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, code: 'SCHEMA_ERROR', reason: '候选结构必须是对象' }
  }
  const kind = typeof raw.kind === 'string' && raw.kind.trim() ? raw.kind.trim() : null
  const field = typeof raw.field === 'string' && raw.field.trim() ? raw.field.trim() : null
  if (!kind || !field) {
    return { ok: false, code: 'SCHEMA_ERROR', reason: '候选缺少有效的 kind 或 field' }
  }
  const origin = VALID_ORIGINS.has(raw.origin) ? raw.origin : 'inferred'
  const status = VALID_STATUSES.has(raw.status) ? raw.status : 'pending'
  const rawEvidence = Array.isArray(raw.evidence) ? raw.evidence : []
  if (!rawEvidence.length) {
    return { ok: false, code: 'OUT_OF_RANGE_EVIDENCE', reason: '候选缺少原文证据范围' }
  }
  const checkedEvidence = []
  for (const ev of rawEvidence) {
    const check = validateEvidenceRange(ev, {
      sourceId: source.id,
      revision: source.revision,
      text,
      segment
    })
    if (!check.ok) return check
    checkedEvidence.push({
      sourceId: source.id,
      revision: source.revision,
      start: ev.start,
      end: ev.end
    })
  }
  const first = checkedEvidence[0]
  const id = typeof raw.id === 'string' && raw.id.trim() && raw.id.length <= 128
    ? raw.id
    : sha256Hex(JSON.stringify([source.id, source.revision, first.start, first.end, kind, field, raw.value]))

  const candidate = {
    id,
    kind,
    field,
    value: raw.value,
    origin,
    evidence: checkedEvidence,
    status
  }
  if (typeof raw.entityId === 'string' && raw.entityId.trim()) {
    candidate.entityId = raw.entityId.trim()
  }
  return { ok: true, candidate }
}

/**
 * Executes or resumes a two-stage extraction job.
 * - Never repeats Stage 1 if already completed.
 * - Never repeats any segment already marked `done`.
 * - Retries retryable failures (timeout, 429, invalid JSON) within retry limit and call budget.
 * - Rejects out-of-range evidence into `job.exceptions` without writing invalid candidates.
 * - Stops immediately on AbortSignal or stale check (`canContinue() === false`).
 */
export async function runTwoStageExtraction(job, {
  adapter,
  source,
  text,
  signal,
  onProgress,
  canContinue
}) {
  if (!adapter || typeof adapter.invoke !== 'function') {
    throw new Error('缺少有效的模型适配器')
  }
  const emit = () => { if (onProgress) onProgress(job) }
  const isStale = () => (typeof canContinue === 'function' ? !canContinue() : false)

  if (job.stage === 'completed') {
    emit()
    return job
  }

  async function callWithRetry(stageLabel, segmentIndex, buildRequest) {
    const maxAttempts = 1 + job.budget.maxRetriesPerSegment
    let localAttempt = 0

    while (localAttempt < maxAttempts) {
      if (signal?.aborted) {
        job.stage = 'cancelled'
        job.exceptions.push({
          stage: stageLabel,
          segmentIndex,
          code: 'CANCELLED',
          message: '任务已被用户取消'
        })
        emit()
        return { ok: false, halted: 'cancelled' }
      }
      if (isStale()) {
        job.stage = 'stale'
        job.exceptions.push({
          stage: stageLabel,
          segmentIndex,
          code: 'STALE_INPUT',
          message: '工程或原文在提取期间已变更，过期结果已丢弃'
        })
        emit()
        return { ok: false, halted: 'stale' }
      }
      if (job.budget.remainingCalls <= 0) {
        job.stage = 'failed'
        job.exceptions.push({
          stage: stageLabel,
          segmentIndex,
          code: 'BUDGET_EXHAUSTED',
          message: '调用预算已耗尽，已保留成功分段结果，可增加预算后继续'
        })
        emit()
        return { ok: false, halted: 'budget' }
      }

      if (localAttempt > 0) {
        job.retries.total += 1
        if (stageLabel === 'stage1') job.retries.stage1 += 1
        else job.retries.bySegment[segmentIndex] = (job.retries.bySegment[segmentIndex] ?? 0) + 1
      }

      localAttempt += 1
      job.budget.usedCalls += 1
      job.budget.remainingCalls -= 1
      if (stageLabel === 'stage2') {
        job.segmentStates[segmentIndex].attempts += 1
      }
      emit()

      try {
        const result = await adapter.invoke(buildRequest(), { signal })
        if (signal?.aborted) {
          job.stage = 'cancelled'
          job.exceptions.push({ stage: stageLabel, segmentIndex, code: 'CANCELLED', message: '任务在返回前已取消' })
          emit()
          return { ok: false, halted: 'cancelled' }
        }
        if (isStale()) {
          job.stage = 'stale'
          job.exceptions.push({ stage: stageLabel, segmentIndex, code: 'STALE_INPUT', message: '结果返回时工程或原文已变化，已丢弃过期结果' })
          emit()
          return { ok: false, halted: 'stale' }
        }
        return { ok: true, result }
      } catch (err) {
        const code = err?.code || 'EXTRACT_ERROR'
        const message = err?.message || '提取调用失败'
        if (signal?.aborted || code === 'CANCELLED') {
          job.stage = 'cancelled'
          job.exceptions.push({ stage: stageLabel, segmentIndex, code: 'CANCELLED', message: '任务已被取消' })
          emit()
          return { ok: false, halted: 'cancelled' }
        }
        job.exceptions.push({
          stage: stageLabel,
          segmentIndex,
          attempt: localAttempt,
          code,
          message
        })
        const retryable = Boolean(err?.retryable) || RETRYABLE_CODES.has(code)
        if (!retryable || localAttempt >= maxAttempts || job.budget.remainingCalls <= 0) {
          if (stageLabel === 'stage2') {
            job.segmentStates[segmentIndex].status = 'failed'
            job.segmentStates[segmentIndex].lastError = `${code}: ${message}`
          }
          if (job.budget.remainingCalls <= 0 && retryable && localAttempt < maxAttempts) {
            job.exceptions.push({
              stage: stageLabel,
              segmentIndex,
              code: 'BUDGET_EXHAUSTED',
              message: '重试期间调用预算耗尽'
            })
          }
          emit()
          return { ok: false, halted: 'failed', code, message }
        }
        emit()
      }
    }
    return { ok: false, halted: 'failed' }
  }

  // Stage 1: Entity Registry Summary across chosen scope (skip on resume if already succeeded)
  if (!job.stage1Done) {
    job.stage = 'stage1'
    emit()
    const slices = job.scope.segmentIndices.map(idx => {
      const seg = source.segments[idx]
      return { index: idx, start: seg.start, end: seg.end, text: text.slice(seg.start, seg.end) }
    })
    const stage1Call = await callWithRetry('stage1', null, () => ({
      jobId: job.jobId,
      stage: 'stage1',
      model: job.model,
      source: { id: source.id, revision: source.revision },
      slices
    }))
    if (!stage1Call.ok) {
      if (stage1Call.halted === 'failed') job.stage = 'failed'
      emit()
      return job
    }
    const rawRegistry = Array.isArray(stage1Call.result?.registry) ? stage1Call.result.registry : []
    const validRegistry = []
    for (const entry of rawRegistry) {
      const evList = Array.isArray(entry?.evidence) ? entry.evidence : []
      let evValid = evList.length > 0
      for (const ev of evList) {
        const checked = validateEvidenceRange(ev, { sourceId: source.id, revision: source.revision, text })
        if (!checked.ok) {
          evValid = false
          job.exceptions.push({
            stage: 'stage1',
            segmentIndex: entry?.segmentIndex ?? null,
            code: checked.code,
            message: checked.reason
          })
          break
        }
      }
      if (evValid && typeof entry?.name === 'string' && entry.name.trim()) {
        validRegistry.push(entry)
      }
    }
    job.registry = validRegistry
    job.stage1Done = true
    emit()
  }

  // Stage 2: Segment-by-segment character & event extraction (skip already `done` segments!)
  job.stage = 'stage2'
  emit()

  const candidateById = new Map(job.candidates.map(c => [c.id, c]))
  let anyFailed = false

  for (const segIdx of job.scope.segmentIndices) {
    if (job.segmentStates[segIdx].status === 'done') {
      continue // 成功段不重复
    }
    const seg = source.segments[segIdx]
    const slice = { index: segIdx, start: seg.start, end: seg.end, text: text.slice(seg.start, seg.end) }
    const step = await callWithRetry('stage2', segIdx, () => ({
      jobId: job.jobId,
      stage: 'stage2',
      model: job.model,
      source: { id: source.id, revision: source.revision },
      slice,
      registry: job.registry
    }))

    if (!step.ok) {
      if (step.halted === 'cancelled' || step.halted === 'stale' || step.halted === 'budget') {
        emit()
        return job
      }
      anyFailed = true
      continue
    }

    const rawCandidates = Array.isArray(step.result?.candidates) ? step.result.candidates : []
    for (const rawCand of rawCandidates) {
      const normalized = normalizeCandidate(rawCand, source, seg, text)
      if (!normalized.ok) {
        job.exceptions.push({
          stage: 'stage2',
          segmentIndex: segIdx,
          code: normalized.code,
          message: normalized.reason
        })
        continue
      }
      if (!candidateById.has(normalized.candidate.id)) {
        candidateById.set(normalized.candidate.id, normalized.candidate)
      }
    }

    const rawEvents = Array.isArray(step.result?.events) ? step.result.events : []
    for (const rawEvt of rawEvents) {
      const evList = Array.isArray(rawEvt?.evidence) ? rawEvt.evidence : []
      let validEv = evList.length > 0
      for (const ev of evList) {
        const checked = validateEvidenceRange(ev, {
          sourceId: source.id,
          revision: source.revision,
          text,
          segment: seg
        })
        if (!checked.ok) {
          validEv = false
          job.exceptions.push({
            stage: 'stage2',
            segmentIndex: segIdx,
            code: checked.code,
            message: checked.reason
          })
          break
        }
      }
      if (validEv && typeof rawEvt?.title === 'string' && rawEvt.title.trim()) {
        const evtKey = `${segIdx}::${rawEvt.evidence[0].start}::${rawEvt.evidence[0].end}::${rawEvt.title}`
        if (!job.events.some(e => e._key === evtKey)) {
          job.events.push({ ...rawEvt, segmentIndex: segIdx, _key: evtKey })
        }
      }
    }

    job.candidates = [...candidateById.values()]
    job.segmentStates[segIdx].status = 'done'
    job.segmentStates[segIdx].lastError = null
    emit()
  }

  const allDone = job.scope.segmentIndices.every(i => job.segmentStates[i].status === 'done')
  job.stage = allDone ? 'completed' : anyFailed ? 'failed' : 'paused'
  emit()
  return job
}

/**
 * Checks whether a completed/partial job is still valid to apply to the current session & document.
 * Prevents stale results from overwriting after project switch, edits, or source revision updates.
 */
export function canApplyExtractionJob(job, { token, doc, canApplyToken } = {}) {
  if (!job || !job.inputVersion) {
    return { ok: false, code: 'INVALID_JOB', reason: '提取任务记录无效' }
  }
  if (job.stage === 'stale' || job.stage === 'cancelled') {
    return { ok: false, code: 'STALE_JOB', reason: '任务已过期或已取消，禁止写入结果' }
  }
  if (typeof canApplyToken === 'function' && !canApplyToken(job.inputVersion)) {
    return { ok: false, code: 'STALE_TOKEN', reason: '工程、版本或编辑序号已变化，过期结果不可写入' }
  }
  if (token) {
    if (token.projectId !== job.inputVersion.projectId) {
      return { ok: false, code: 'PROJECT_MISMATCH', reason: '该提取结果属于其他工程，禁止写入当前工程' }
    }
    if (token.baseRev !== job.inputVersion.baseRev || token.editSeq !== job.inputVersion.editSeq) {
      return { ok: false, code: 'STALE_TOKEN', reason: '工程版本或编辑状态已变化，请先重新核对后再应用' }
    }
    if (token.jobId && job.inputVersion.jobId && token.jobId !== job.inputVersion.jobId) {
      return { ok: false, code: 'NEEDS_REVERIFY', reason: '已切出或重开面板，请先重新核对后再应用' }
    }
  }
  const source = doc?.sources?.find(s => s.id === job.inputVersion.sourceId)
  if (!source || source.revision !== job.inputVersion.sourceRevision || source.hash !== job.inputVersion.sourceHash) {
    return { ok: false, code: 'SOURCE_CHANGED', reason: '原文修订或内容已变化，过期提取结果不可写入' }
  }
  return { ok: true, source }
}

/**
 * Computes a diff summary of a staged extraction job against the current document & source.
 */
export function summarizeExtractionDiff(doc, job) {
  const source = doc?.sources?.find(s => s.id === job?.inputVersion?.sourceId)
  const existingById = new Map((source?.candidates ?? []).map(c => [c.id, c]))
  const charsByName = new Map()
  for (const ch of doc?.characters ?? []) {
    const list = charsByName.get(ch.name) ?? []
    list.push(ch)
    charsByName.set(ch.name, list)
  }

  const incoming = Array.isArray(job?.candidates) ? job.candidates : []
  const entityNameMap = new Map()
  for (const c of incoming) {
    if (c.kind === 'character' && c.field === 'name' && c.entityId) {
      entityNameMap.set(c.entityId, c.value)
    }
  }

  let added = 0
  let unchanged = 0
  let modified = 0
  let pending = 0
  let rejected = 0
  const lockedConflicts = []

  for (const cand of incoming) {
    const prev = existingById.get(cand.id)
    if (!prev) {
      added += 1
      if (cand.status === 'rejected') rejected += 1
      else pending += 1
    } else {
      unchanged += 1
      if (prev.status === 'rejected') rejected += 1
      else if (prev.status === 'pending' || prev.status === 'conflict') pending += 1
    }

    if (cand.kind === 'character' && cand.entityId) {
      const targetName = entityNameMap.get(cand.entityId)
      const matchedChars = targetName ? (charsByName.get(targetName) ?? []) : []
      if (matchedChars.length === 1) {
        const ch = matchedChars[0]
        const curVal = ch[cand.field]
        if (curVal !== undefined && JSON.stringify(curVal) !== JSON.stringify(cand.value)) {
          modified += 1
          if (ch.lockedFields?.includes(cand.field)) {
            lockedConflicts.push({ characterId: ch.id, name: ch.name, field: cand.field })
          }
        }
      }
    }
  }

  return {
    totalIncoming: incoming.length,
    added,
    unchanged,
    modified,
    pending,
    rejected,
    lockedConflicts
  }
}

/**
 * Re-verifies a staged extraction job after returning to its owning project or after edits.
 * Strictly forbids cross-project re-verification (`PROJECT_MISMATCH`) and source mismatch (`SOURCE_CHANGED`).
 */
export function reverifyExtractionJob(job, { token, doc, text } = {}) {
  if (!job || !job.inputVersion) {
    return { ok: false, code: 'INVALID_JOB', reason: '提取任务记录无效' }
  }
  if (!token || !token.projectId) {
    return { ok: false, code: 'INVALID_TOKEN', reason: '缺少当前工程任务令牌' }
  }
  if (token.projectId !== job.inputVersion.projectId) {
    return { ok: false, code: 'PROJECT_MISMATCH', reason: '该提取结果属于其他工程，禁止在当前工程核对或应用' }
  }
  if (job.stage === 'cancelled') {
    return { ok: false, code: 'STALE_JOB', reason: '已取消的任务无法直接应用，请先继续完成未完成分段' }
  }
  const source = doc?.sources?.find(s => s.id === job.inputVersion.sourceId)
  if (!source || source.revision !== job.inputVersion.sourceRevision || source.hash !== job.inputVersion.sourceHash) {
    return { ok: false, code: 'SOURCE_CHANGED', reason: '原文修订或内容已变化，请重新执行提取' }
  }
  const textLen = typeof text === 'string' ? text.length : source.segments?.at(-1)?.end
  for (const cand of job.candidates || []) {
    for (const ev of cand.evidence || []) {
      const check = validateEvidenceRange(ev, {
        sourceId: source.id,
        revision: source.revision,
        text: typeof text === 'string' ? text : undefined,
        textLength: textLen
      })
      if (!check.ok) {
        return { ok: false, code: check.code, reason: '重新核对失败：' + check.reason }
      }
    }
  }

  const diff = summarizeExtractionDiff(doc, job)
  job.inputVersion = {
    ...job.inputVersion,
    baseRev: token.baseRev,
    editSeq: token.editSeq,
    jobId: token.jobId
  }
  if (job.stage === 'stale') {
    const allDone = job.scope.segmentIndices.every(i => job.segmentStates[i]?.status === 'done')
    job.stage = allDone ? 'completed' : 'paused'
  }
  job.lastReverified = {
    baseRev: token.baseRev,
    editSeq: token.editSeq,
    diff
  }
  return { ok: true, source, diff, job }
}

/**
 * Applies validated extraction candidates to `source.candidates` (idempotent merge preserving decisions)
 * and records compact job metadata (model, input version, retries, remaining budget — no raw text, no secrets).
 */
export function applyExtractionJobResult(doc, job, { projectId, token, canApplyToken } = {}) {
  const checked = canApplyExtractionJob(job, { token, doc, canApplyToken })
  if (!checked.ok) {
    const err = new Error(checked.reason)
    err.code = checked.code
    throw err
  }
  const source = checked.source
  const mergedCandidates = mergeCandidates(source, job.candidates || [])
  const nextSource = { ...source, candidates: mergedCandidates }
  let nextDoc = saveSource(doc, nextSource, projectId ?? job.inputVersion.projectId)

  const summary = {
    jobId: job.jobId,
    provider: job.provider,
    model: job.model,
    sourceId: job.inputVersion.sourceId,
    sourceRevision: job.inputVersion.sourceRevision,
    sourceHash: job.inputVersion.sourceHash,
    scopeSegments: [...job.scope.segmentIndices],
    totalChars: job.scope.totalChars,
    stage: job.stage,
    retriesTotal: job.retries.total,
    usedCalls: job.budget.usedCalls,
    remainingCalls: job.budget.remainingCalls,
    registryCount: job.registry.length,
    candidateCount: job.candidates.length,
    eventCount: job.events.length,
    exceptionCount: job.exceptions.length
  }

  const prevJobs = Array.isArray(nextDoc.extensions?.extractionJobs) ? nextDoc.extensions.extractionJobs : []
  const filtered = prevJobs.filter(j => j.jobId !== summary.jobId)
  nextDoc = {
    ...nextDoc,
    extensions: {
      ...nextDoc.extensions,
      extractionJobs: [...filtered.slice(-19), summary]
    }
  }

  const validated = validateDocument(nextDoc)
  if (!validated.ok) {
    throw new Error('提取结果校验失败 · ' + (validated.issues[0]?.path || 'unknown'))
  }
  return {
    doc: nextDoc,
    addedCount: mergedCandidates.length - (source.candidates?.length ?? 0),
    summary
  }
}
