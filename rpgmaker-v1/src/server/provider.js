import { extractCandidates } from '../text/offline.js'

export const MAX_EXTRACT_SLICE_CHARS = 8000
const DEFAULT_FETCH_TIMEOUT_MS = 15000

const BLOCKED_HOSTS = new Set([
  'localhost',
  'localhost.localdomain',
  '0.0.0.0',
  '::',
  '::1',
  '[::1]',
  'metadata.google.internal',
  'metadata'
])

function isPrivateOrLoopbackIp(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (!host) return true
  if (BLOCKED_HOSTS.has(host)) return true
  if (host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.localhost')) return true
  // IPv4 literal check
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (ipv4) {
    const octets = ipv4.slice(1).map(Number)
    if (octets.some(n => n < 0 || n > 255)) return true
    const [a, b] = octets
    if (a === 0 || a === 10 || a === 127) return true
    if (a === 169 && b === 254) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 100 && b >= 64 && b <= 127) return true
    return false
  }
  // IPv6 private / link-local / loopback check
  if (host.includes(':')) {
    if (host === '::1' || host === '::') return true
    if (/^(fc|fd|fe8|fe9|fea|feb)/i.test(host)) return true
    if (/^::ffff:(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.)/i.test(host)) return true
  }
  return false
}

export function parseAllowHosts(raw) {
  return String(raw || '')
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean)
}

export function validateExternalEndpointUrl(rawUrl, allowHosts = []) {
  const input = String(rawUrl || '').trim()
  if (!input) {
    return { ok: false, code: 'MISSING_ENDPOINT', reason: '请先明确指定外部模型接口地址（HTTPS）' }
  }
  let parsed
  try {
    parsed = new URL(input)
  } catch {
    return { ok: false, code: 'INVALID_ENDPOINT', reason: '模型接口地址格式无效' }
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, code: 'INSECURE_ENDPOINT', reason: '外部模型接口仅允许使用 HTTPS 协议' }
  }
  if (parsed.username || parsed.password) {
    return { ok: false, code: 'CREDENTIALS_IN_URL', reason: '接口地址不得包含账号或密钥信息' }
  }
  const hostname = parsed.hostname.toLowerCase()
  if (isPrivateOrLoopbackIp(hostname)) {
    return { ok: false, code: 'BLOCKED_ENDPOINT_HOST', reason: '禁止访问本机回环、内网或元数据地址' }
  }
  const allowed = Array.isArray(allowHosts) ? allowHosts.map(h => h.toLowerCase()) : []
  if (!allowed.length || !allowed.includes(hostname)) {
    return {
      ok: false,
      code: 'ENDPOINT_NOT_ALLOWLISTED',
      reason: '该主机不在服务端允许列表（PACKFORGE_MODEL_ALLOW_HOSTS）中'
    }
  }
  return { ok: true, url: parsed.toString(), hostname }
}

/**
 * Deterministic Stage 1 (entity registry) over selected segment slices.
 * Never fabricates aliases or merges homonyms without evidence.
 */
export function buildDeterministicStage1(source, slices) {
  const entries = []
  const byKey = new Map()
  for (const slice of slices) {
    const baseOffset = slice.start
    const { candidates } = extractCandidates(
      { id: source.id, revision: source.revision },
      slice.text
    )
    const names = candidates.filter(c => c.kind === 'character' && c.field === 'name')
    for (const nameCand of names) {
      const group = candidates.filter(c => c.entityId === nameCand.entityId)
      const aliases = group
        .filter(c => c.field === 'aliases')
        .flatMap(c => (Array.isArray(c.value) ? c.value : [c.value]))
      const roles = group.filter(c => c.field === 'role').map(c => c.value)
      const ev = nameCand.evidence[0]
      const absStart = baseOffset + ev.start
      const absEnd = baseOffset + ev.end
      const entryKey = `${nameCand.value}::${roles[0] || ''}::${absStart}`
      if (!byKey.has(entryKey)) {
        const entry = {
          tempEntityId: nameCand.entityId,
          name: nameCand.value,
          aliases: [...new Set(aliases)],
          roles: [...new Set(roles)],
          segmentIndex: slice.index,
          evidence: [{
            sourceId: source.id,
            revision: source.revision,
            start: absStart,
            end: absEnd
          }]
        }
        byKey.set(entryKey, entry)
        entries.push(entry)
      }
    }
  }
  return { registry: entries, exceptions: [] }
}

/**
 * Deterministic Stage 2 (segment-level character + event extraction).
 * Extracts explicit character fields and narrative event sentences with exact UTF-16 offsets,
 * preserving relative/vague time words verbatim without fabricating years or numbers.
 */
export function buildDeterministicStage2(source, slice, registry = []) {
  const baseOffset = slice.start
  const rawText = slice.text
  const { candidates: localCandidates } = extractCandidates(
    { id: source.id, revision: source.revision },
    rawText
  )

  const candidates = localCandidates.map(c => ({
    ...c,
    evidence: c.evidence.map(ev => ({
      sourceId: source.id,
      revision: source.revision,
      start: baseOffset + ev.start,
      end: baseOffset + ev.end
    }))
  }))

  const events = []
  const timePatterns = [
    { re: /^(三月初|次日|数年后|翌日|当夜|数日后|次年)[，,]?/, kind: 'relative' }
  ]

  for (const match of rawText.matchAll(/[^。！？\r\n]+[。！？]?/gu)) {
    const sentence = match[0].trim()
    if (!sentence) continue
    const localStart = match.index + match[0].indexOf(sentence)
    const localEnd = localStart + sentence.length
    const absStart = baseOffset + localStart
    const absEnd = baseOffset + localEnd

    const matchedTime = timePatterns.find(p => p.re.test(sentence))
    const hasEventVerb = /(遇见|分别|返回|启程|抵达|约定|重逢|失踪|出发)/.test(sentence)
    if (!matchedTime && !hasEventVerb) continue

    const rawTime = matchedTime ? sentence.match(matchedTime.re)[1] : ''
    const participants = []
    for (const reg of registry) {
      const tokens = [reg.name, ...(reg.aliases || []), ...(reg.roles || [])].filter(Boolean)
      if (tokens.some(tok => sentence.includes(tok))) {
        participants.push(reg.tempEntityId || reg.name)
      }
    }

    const evRecord = {
      title: sentence.replace(/[。！？]+$/, '').slice(0, 60),
      kind: 'history',
      time: rawTime ? { raw: rawTime, kind: 'relative' } : { raw: '', kind: 'unknown' },
      participants: [...new Set(participants)],
      evidence: [{
        sourceId: source.id,
        revision: source.revision,
        start: absStart,
        end: absEnd
      }]
    }
    events.push(evRecord)

    // Also expose event as a reviewable candidate (compatible with schema.js validCandidates)
    candidates.push({
      kind: 'event',
      field: 'event',
      value: evRecord.title,
      origin: 'inferred',
      status: 'pending',
      evidence: evRecord.evidence
    })
  }

  return { candidates, events, exceptions: [] }
}

function makeProviderError(status, code, message, retryable = false) {
  const err = new Error(message)
  err.status = status
  err.code = code
  err.retryable = retryable
  return err
}

function sleepAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(makeProviderError(499, 'CANCELLED', '请求已取消', false))
      return
    }
    const timer = setTimeout(() => {
      cleanup()
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      cleanup()
      reject(makeProviderError(499, 'CANCELLED', '请求已取消', false))
    }
    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort)
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
  })
}

export function createServerModelProvider(options = {}) {
  const getEnv = options.getEnv || (() => process.env)
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const customInvoke = options.customInvoke || null
  const attemptCounters = new Map()

  function getServerConfig() {
    const env = getEnv() || {}
    const apiKey = typeof env.PACKFORGE_MODEL_API_KEY === 'string'
      ? env.PACKFORGE_MODEL_API_KEY.trim()
      : ''
    const allowHosts = parseAllowHosts(env.PACKFORGE_MODEL_ALLOW_HOSTS || options.allowHosts || '')
    return { apiKey, allowHosts }
  }

  function getStatus() {
    const { apiKey, allowHosts } = getServerConfig()
    return {
      adapters: [
        { id: 'offline-mock', label: '离线模拟适配器（无需密钥）', requiresKey: false },
        { id: 'custom-http', label: '服务端可选外部接口（需选定接口与服务端密钥）', requiresKey: true }
      ],
      hasServerKey: Boolean(apiKey),
      allowHosts,
      maxSliceChars: MAX_EXTRACT_SLICE_CHARS
    }
  }

  async function invoke(payload, { signal } = {}) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw makeProviderError(400, 'INVALID_PAYLOAD', '请求体必须是 JSON 对象')
    }
    const providerId = String(payload.providerId || '').trim()
    const model = String(payload.model || '').trim()
    const stage = String(payload.stage || '').trim()
    const jobId = String(payload.jobId || 'default').trim()
    const source = payload.source

    if (!providerId || !['offline-mock', 'custom-http'].includes(providerId)) {
      throw makeProviderError(400, 'INVALID_PROVIDER', '未支持的模型适配器类型')
    }
    if (!model || model.length > 120) {
      throw makeProviderError(400, 'MISSING_MODEL', '请明确指定模型名称（不得留空或写死默认模型）')
    }
    if (!['stage1', 'stage2'].includes(stage)) {
      throw makeProviderError(400, 'INVALID_STAGE', '仅支持 stage1 或 stage2 提取阶段')
    }
    if (!source || typeof source.id !== 'string' || !Number.isInteger(source.revision) || source.revision < 1) {
      throw makeProviderError(400, 'INVALID_SOURCE', '缺少有效的原文来源与修订号')
    }
    if ('apiKey' in payload || 'token' in payload || 'secret' in payload) {
      throw makeProviderError(400, 'KEY_FORBIDDEN_IN_CLIENT_BODY', '密钥仅允许配置在服务端环境变量，禁止由前端传输')
    }

    let slices = []
    if (stage === 'stage1') {
      if (!Array.isArray(payload.slices) || !payload.slices.length) {
        throw makeProviderError(400, 'EMPTY_SCOPE', '请明确选择至少一段原文范围后再提取')
      }
      let totalChars = 0
      for (const s of payload.slices) {
        if (!s || typeof s.text !== 'string' || !Number.isInteger(s.index) || !Number.isInteger(s.start)) {
          throw makeProviderError(400, 'INVALID_SLICE', '分段数据格式无效')
        }
        totalChars += s.text.length
        if (s.text.length > MAX_EXTRACT_SLICE_CHARS || totalChars > MAX_EXTRACT_SLICE_CHARS * 4) {
          throw makeProviderError(413, 'SLICE_TOO_LARGE', '单次发送原文范围超过限制，请缩小分段选择')
        }
        slices.push({ index: s.index, start: s.start, end: s.start + s.text.length, text: s.text })
      }
    } else {
      const s = payload.slice
      if (!s || typeof s.text !== 'string' || !Number.isInteger(s.index) || !Number.isInteger(s.start)) {
        throw makeProviderError(400, 'INVALID_SLICE', '缺少有效的单段文本范围')
      }
      if (s.text.length > MAX_EXTRACT_SLICE_CHARS) {
        throw makeProviderError(413, 'SLICE_TOO_LARGE', '单段文本超过发送上限')
      }
      slices = [{ index: s.index, start: s.start, end: s.start + s.text.length, text: s.text }]
    }

    if (customInvoke) {
      return await customInvoke({ ...payload, slices }, { signal })
    }

    if (providerId === 'offline-mock') {
      const scenario = String(payload.mockScenario || 'normal')
      const counterKey = `${jobId}::${stage}::${stage === 'stage1' ? 'all' : slices[0].index}`
      const attempt = (attemptCounters.get(counterKey) ?? 0) + 1
      attemptCounters.set(counterKey, attempt)

      if (scenario === 'slow-delay') {
        const delayMs = Number.isFinite(payload.mockDelayMs) ? Math.min(5000, Math.max(50, payload.mockDelayMs)) : 350
        await sleepAbortable(delayMs, signal)
      }
      if (scenario === 'always-timeout') {
        throw makeProviderError(504, 'TIMEOUT', '模拟模型请求超时', true)
      }
      if (scenario === 'always-429') {
        throw makeProviderError(429, 'RATE_LIMIT_429', '模拟接口限流（429），请稍后重试', true)
      }
      if (scenario === 'always-bad-json') {
        throw makeProviderError(422, 'INVALID_JSON', '模拟模型返回损坏 JSON', true)
      }
      if (scenario === 'retry-recovered' && stage === 'stage2' && slices[0].index === payload.faultSegmentIndex) {
        if (attempt === 1) throw makeProviderError(504, 'TIMEOUT', '模拟第 1 次超时', true)
        if (attempt === 2) throw makeProviderError(429, 'RATE_LIMIT_429', '模拟第 2 次 429 限流', true)
        if (attempt === 3) throw makeProviderError(422, 'INVALID_JSON', '模拟第 3 次返回无效 JSON', true)
      }

      if (stage === 'stage1') {
        return {
          ok: true,
          stage: 'stage1',
          providerId,
          model,
          ...buildDeterministicStage1(source, slices)
        }
      }

      const stage2 = buildDeterministicStage2(source, slices[0], Array.isArray(payload.registry) ? payload.registry : [])
      if (scenario === 'out-of-range') {
        stage2.candidates.push({
          kind: 'character',
          field: 'role',
          value: '伪造越界职业',
          origin: 'inferred',
          status: 'pending',
          evidence: [{
            sourceId: source.id,
            revision: source.revision,
            start: slices[0].end + 50,
            end: slices[0].end + 80
          }]
        })
      }
      return {
        ok: true,
        stage: 'stage2',
        providerId,
        model,
        segmentIndex: slices[0].index,
        ...stage2
      }
    }

    // Optional external HTTP provider (server-side API key only + SSRF validation)
    const { apiKey, allowHosts } = getServerConfig()
    const checkedUrl = validateExternalEndpointUrl(payload.endpointUrl, allowHosts)
    if (!checkedUrl.ok) {
      throw makeProviderError(400, checkedUrl.code, checkedUrl.reason, false)
    }
    if (!apiKey) {
      throw makeProviderError(
        401,
        'MISSING_SERVER_API_KEY',
        '服务端未配置模型密钥（PACKFORGE_MODEL_API_KEY），请改用离线模式或先在服务端配置密钥',
        false
      )
    }

    const controller = new AbortController()
    const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_FETCH_TIMEOUT_MS
    const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs)
    const onOuterAbort = () => controller.abort(new Error('cancelled'))
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer)
        throw makeProviderError(499, 'CANCELLED', '请求已取消', false)
      }
      signal.addEventListener('abort', onOuterAbort, { once: true })
    }

    try {
      const response = await fetchImpl(checkedUrl.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + apiKey
        },
        body: JSON.stringify({
          model,
          stage,
          source: { id: source.id, revision: source.revision },
          slices,
          registry: stage === 'stage2' ? (payload.registry || []) : undefined
        }),
        signal: controller.signal
      })

      if (response.status === 429) {
        throw makeProviderError(429, 'RATE_LIMIT_429', '外部模型服务限流（429）', true)
      }
      if (response.status === 408 || response.status === 504) {
        throw makeProviderError(504, 'TIMEOUT', '外部模型服务超时', true)
      }
      if (!response.ok) {
        throw makeProviderError(502, 'UPSTREAM_ERROR', '外部模型服务返回错误状态 ' + response.status, response.status >= 500)
      }
      const rawBody = await response.text()
      let parsed
      try {
        parsed = JSON.parse(rawBody)
      } catch {
        throw makeProviderError(422, 'INVALID_JSON', '外部模型返回内容不是合法 JSON', true)
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw makeProviderError(422, 'INVALID_JSON', '外部模型返回结果必须是 JSON 对象', true)
      }
      return {
        ok: true,
        stage,
        providerId,
        model,
        segmentIndex: stage === 'stage2' ? slices[0].index : undefined,
        registry: Array.isArray(parsed.registry) ? parsed.registry : [],
        candidates: Array.isArray(parsed.candidates) ? parsed.candidates : [],
        events: Array.isArray(parsed.events) ? parsed.events : [],
        exceptions: Array.isArray(parsed.exceptions) ? parsed.exceptions : []
      }
    } catch (err) {
      if (err?.status && err?.code) throw err
      if (signal?.aborted) {
        throw makeProviderError(499, 'CANCELLED', '请求已取消', false)
      }
      if (err?.name === 'AbortError' || controller.signal.aborted) {
        throw makeProviderError(504, 'TIMEOUT', '外部模型请求超时', true)
      }
      throw makeProviderError(502, 'UPSTREAM_NETWORK_ERROR', '连接外部模型接口失败', true)
    } finally {
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onOuterAbort)
    }
  }

  return { getStatus, invoke }
}
