import { applyMapCommand } from '../map/commands.js'
// Pure ESM (runs in both Node and Browser without DOM dependencies)

import { valid as validV1 } from '../../model.js'
import { DOCUMENT_FORMAT_V2, validateDocument } from '../core/schema.js'

export const MAX_HISTORY_STEPS = 80

export function validateAnyProjectDoc(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return { ok: false, format: null, reason: '工程内容必须是对象' }
  }
  if (doc.format === 1) {
    return validV1(doc)
      ? { ok: true, format: 1, reason: null }
      : { ok: false, format: 1, reason: '检查名称、台词与落点，出生点和角色须分开且可通行' }
  }
  if (doc.format === DOCUMENT_FORMAT_V2) {
    const res = validateDocument(doc)
    return res.ok
      ? { ok: true, format: 2, reason: null }
      : { ok: false, format: 2, reason: '工程 v2 结构校验失败', issues: res.issues }
  }
  return { ok: false, format: doc.format ?? null, reason: '工程格式不支持' }
}

export function describeV2ReadOnlySummary(doc) {
  if (!doc || doc.format !== DOCUMENT_FORMAT_V2) return ''
  const parts = []

  if (Array.isArray(doc.characters)) parts.push(`人物(${doc.characters.length})`)
  if (Array.isArray(doc.events)) parts.push(`事件(${doc.events.length})`)
  if (Array.isArray(doc.sources)) parts.push(`原文(${doc.sources.length})`)
  if (Array.isArray(doc.activities)) parts.push(`活动(${doc.activities.length})`)
  const extKeys = doc.extensions && typeof doc.extensions === 'object' ? Object.keys(doc.extensions) : []
  if (extKeys.length) parts.push(`扩展(${extKeys.length})`)
  return `工程 v2 · 只读保留字段：${parts.join('、')} · 素材(${doc.assets.length}) · 地图(${doc.maps.length})`
}

export function getEditableFieldsFromDoc(doc) {
  if (!doc || typeof doc !== 'object') {
    return { name: '', actor: '', line: '', actorEditable: false, lineEditable: false }
  }
  if (doc.format === 1) {
    return {
      name: doc.name ?? '',
      actor: doc.actor ?? '',
      line: doc.line ?? '',
      actorEditable: true,
      lineEditable: true
    }
  }
  if (doc.format === DOCUMENT_FORMAT_V2) {
    const firstChar = Array.isArray(doc.characters) && doc.characters.length > 0 ? doc.characters[0] : null
    const hasGreeting = Boolean(
      firstChar && Array.isArray(firstChar.greetings) && firstChar.greetings.length > 0 && typeof firstChar.greetings[0] === 'string'
    )
    return {
      name: doc.name ?? '',
      actor: firstChar?.name ?? '',
      line: hasGreeting ? firstChar.greetings[0] : '',
      actorEditable: Boolean(firstChar) && !firstChar.lockedFields?.includes('name'),
      lineEditable: hasGreeting && !firstChar.lockedFields?.includes('greetings')
    }
  }
  return { name: '', actor: '', line: '', actorEditable: false, lineEditable: false }
}

// Updates ONLY supported editable fields on a cloned document, preserving all unsupported v2 fields untouched
export function applyEditableField(doc, field, value) {
  const next = structuredClone(doc)
  if (next.format === 1) {
    if (field === 'name' || field === 'actor' || field === 'line') {
      next[field] = value
    }
    return next
  }
  if (next.format === DOCUMENT_FORMAT_V2) {
    if (field === 'name') {
      next.name = value
      return next
    }
    if (field === 'actor' && Array.isArray(next.characters) && next.characters.length > 0 &&
        !next.characters[0].lockedFields?.includes('name')) {
      next.characters[0].name = value
      return next
    }
    if (
      field === 'line' &&
      Array.isArray(next.characters) &&
      next.characters.length > 0 &&
      !next.characters[0].lockedFields?.includes('greetings') &&
      Array.isArray(next.characters[0].greetings) &&
      next.characters[0].greetings.length > 0
    ) {
      next.characters[0].greetings[0] = value
      return next
    }
  }
  return next
}

export function createEditorSession(initialDoc) {
  let jobCounter = 0
  let sessionEpoch = 0
  const activeJobs = new Map() // jobId -> { token, controller }

  const state = {
    projectId: null,
    rev: 0,
    loadedRev: 0,
    versions: [],
    damagedVersions: [],
    doc: structuredClone(initialDoc),
    editSeq: 0,
    savedEditSeq: -1, // starts dirty until first openProject/commitSave
    past: [],
    future: [],
    saveInFlight: false
  }

  function isDirty() {
    return state.editSeq !== state.savedEditSeq
  }

  function cancelAllJobs(reason = 'project_switched') {
    for (const entry of activeJobs.values()) {
      try {
        entry.controller.abort(reason)
      } catch {
        // ignore abort error
      }
    }
    activeJobs.clear()
  }

  function openProject(result) {
    const checked = validateAnyProjectDoc(result?.data)
    if (!checked.ok) {
      throw new Error(checked.reason || '工程格式不支持')
    }
    cancelAllJobs('project_switched')
    sessionEpoch += 1
    state.projectId = result.id
    state.rev = result.headRev ?? result.rev ?? 0
    state.loadedRev = result.loadedRev ?? state.rev
    state.versions = Array.isArray(result.versions) ? [...result.versions] : []
    state.damagedVersions = Array.isArray(result.damagedVersions) ? [...result.damagedVersions] : []
    state.doc = structuredClone(result.data)
    state.past = []
    state.future = []
    state.editSeq += 1
    state.savedEditSeq = state.editSeq
    state.saveInFlight = false
    return getSnapshot()
  }

  function recordMutation(beforeDoc, afterDoc = null) {
    state.past.push(structuredClone(beforeDoc))
    if (state.past.length > MAX_HISTORY_STEPS) state.past.shift()
    state.future = []
    if (afterDoc !== null) state.doc = afterDoc
    state.editSeq += 1
    return state.editSeq
  }

  function replaceDocWithoutHistoryReset(beforeDoc, nextDoc) {
    return recordMutation(beforeDoc, structuredClone(nextDoc))
  }

  function recordMapCommand(command) {
    if (!command.layers.length) return false
    const doc = applyMapCommand(state.doc, state.projectId, command)
    state.past.push({ historyKind: 'map-patch', command })
    if (state.past.length > MAX_HISTORY_STEPS) state.past.shift()
    state.future = []
    state.doc = doc
    state.editSeq += 1
    return true
  }

  function replay(source, destination, reverse) {
    if (!source.length) return false
    const entry = source.at(-1)
    if (entry.historyKind === 'map-patch' && entry.command) {
      state.doc = applyMapCommand(state.doc, state.projectId, entry.command, reverse)
      destination.push(entry)
    } else {
      destination.push(structuredClone(state.doc))
      state.doc = entry
    }
    source.pop()
    state.editSeq += 1
    return true
  }

  function undo() {
    return replay(state.past, state.future, true)
  }

  function redo() {
    return replay(state.future, state.past, false)
  }

  function beginJob(kind = 'job') {
    jobCounter += 1
    const jobId = `${kind}_${jobCounter}`
    const controller = new AbortController()
    const token = Object.freeze({
      projectId: state.projectId,
      baseRev: state.rev,
      editSeq: state.editSeq,
      jobId,
      sessionEpoch,
      kind
    })
    activeJobs.set(jobId, { token, controller })
    return { token, signal: controller.signal }
  }

  function endJob(token) {
    if (token?.jobId) activeJobs.delete(token.jobId)
  }

  function cancelJob(token) {
    const entry = activeJobs.get(token?.jobId)
    if (entry?.token !== token || !entry) return
    entry.controller.abort()
    endJob(token)
  }

  function canApplyJob(token, options = {}) {
    if (!token) return false
    const entry = activeJobs.get(token.jobId)
    if (!entry) return false
    if (entry.controller.signal.aborted) return false
    if (token.sessionEpoch !== sessionEpoch) return false
    if (token.projectId !== state.projectId) return false
    if (options.requireSameRev && token.baseRev !== state.rev) return false
    if (options.requireSameEditSeq && token.editSeq !== state.editSeq) return false
    return true
  }

  function beginSave() {
    const job = beginJob('save')
    state.saveInFlight = true
    return {
      token: job.token,
      signal: job.signal,
      payload: {
        id: state.projectId ?? undefined,
        rev: state.rev,
        data: structuredClone(state.doc)
      }
    }
  }

  function completeSave(token, result) {
    const matchesProject =
      Boolean(token) &&
      token.sessionEpoch === sessionEpoch &&
      token.projectId === state.projectId
    endJob(token)
    if (!matchesProject) {
      return { applied: false, stale: true, stillDirty: isDirty(), rev: state.rev }
    }
    state.saveInFlight = false
    state.projectId = result.id
    state.rev = result.headRev ?? result.rev
    state.loadedRev = result.loadedRev ?? state.rev
    state.versions = Array.isArray(result.versions) ? [...result.versions] : state.versions
    state.damagedVersions = Array.isArray(result.damagedVersions) ? [...result.damagedVersions] : []
    // Only mark saved up to the editSeq that was actually sent to the server;
    // any edits made while save was in flight remain intact and dirty!
    // Also NEVER clear current project's undo/redo history on save.
    state.savedEditSeq = token.editSeq
    return {
      applied: true,
      stale: false,
      stillDirty: isDirty(),
      rev: state.rev,
      versions: [...state.versions],
      damagedVersions: [...state.damagedVersions]
    }
  }

  function failSave(token) {
    const matchesProject =
      Boolean(token) &&
      token.sessionEpoch === sessionEpoch &&
      token.projectId === state.projectId
    endJob(token)
    if (matchesProject) {
      state.saveInFlight = false
    }
    return { applied: false, stillDirty: isDirty(), rev: state.rev }
  }

  function getSnapshot() {
    return {
      projectId: state.projectId,
      rev: state.rev,
      loadedRev: state.loadedRev,
      versions: [...state.versions],
      damagedVersions: [...state.damagedVersions],
      editSeq: state.editSeq,
      savedEditSeq: state.savedEditSeq,
      dirty: isDirty(),
      saveInFlight: state.saveInFlight,
      canUndo: state.past.length > 0,
      canRedo: state.future.length > 0,
      sessionEpoch,
      format: state.doc?.format ?? null
    }
  }

  return {
    state,
    isDirty,
    openProject,
    recordMutation,
    recordMapCommand,
    replaceDocWithoutHistoryReset,
    undo,
    redo,
    beginJob,
    endJob,
    cancelJob,
    canApplyJob,
    cancelAllJobs,
    beginSave,
    completeSave,
    failSave,
    getSnapshot
  }
}
