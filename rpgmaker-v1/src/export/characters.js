// Character Release Pack Exporter & Review Summary (`packforge-resource/2` + Pure JSON)
// Pure ESM compatible with both Node.js and native browser ES modules.
//
// Design guarantees (01_共享约定.md Sections D & E, N07):
// 1. Strict whitelist-only public character serialization: NEVER leaks editor-private fields
//    (`lockedFields`, `fieldEvidence`, `fieldLabels`, `characterNotes`, `sources`, `candidates`,
//    `extensions`, `extractionJobs`, trash, or secrets).
// 2. `hiddenSecret` is OFF by default and ONLY exported when explicitly opted in (`includeHiddenSecret: true`).
// 3. Supports BOTH:
//    - JSON-only mode (`includeAssets: false`): pure `characters.json` or `packforge-resource/2` ZIP with
//      ONLY `manifest.json` + `characters/index.json` (no fake maps, no dangling portraitId/spriteId).
//    - Full character pack (`includeAssets: true`): `packforge-resource/2` ZIP bundling `characters/index.json`
//      + `assets/index.json` + referenced portrait & walk sprite PNGs (with animations/durations/frames).
// 4. Summarizes added, modified, pending, rejected, and dependency status before commit/export.

import { DOCUMENT_FORMAT_V2, validateDocument } from '../core/schema.js'
import { sha256Hex } from '../core/hash.js'
import { readWalkAnimationFromAsset } from '../pixel/frames.js'
import {
  RELEASE_PACK_FORMAT,
  buildAssetReleasePackPlan,
  createAssetReleaseZip,
  sanitizePackSegment
} from './assets.js'

const textEncoder = new TextEncoder()

function asciiCompare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

const PUBLIC_SCALAR_FIELDS = ['title', 'role', 'age', 'stance', 'bio', 'speechStyle']
const TRACKED_DIFF_FIELDS = [
  'name', 'title', 'role', 'aliases', 'age', 'stance', 'bio', 'speechStyle',
  'hiddenSecret', 'greetings', 'relationships', 'initialAffinity',
  'giftPreferences', 'psychAxes', 'personalWorldBook',
  'portraitId', 'spriteId', 'spriteDirection', 'schedule'
]

/**
 * Projects a single character through a strict public whitelist.
 * Never copies unknown or editor-private fields (`lockedFields`, `fieldEvidence`, `fieldLabels`, etc.).
 */
export function publicCharacterRecord(character, {
  includeAssets = true,
  includeAnimations = true,
  includeHiddenSecret = false,
  includedCharacterIds = null,
  includedMapIds = null,
  activities = []
} = {}) {
  if (!character || typeof character !== 'object') {
    throw new Error('无效的人物记录')
  }
  const out = {
    id: String(character.id),
    name: String(character.name)
  }

  for (const key of PUBLIC_SCALAR_FIELDS) {
    if (typeof character[key] === 'string' && character[key].trim()) {
      out[key] = character[key]
    }
  }
  if (Array.isArray(character.aliases) && character.aliases.length) {
    out.aliases = character.aliases.filter(v => typeof v === 'string' && v.trim())
  }
  if (includeHiddenSecret && typeof character.hiddenSecret === 'string' && character.hiddenSecret.trim()) {
    out.hiddenSecret = character.hiddenSecret
  }
  if (Array.isArray(character.greetings) && character.greetings.length) {
    out.greetings = character.greetings.filter(v => typeof v === 'string' && v.trim())
  }
  if (Array.isArray(character.relationships) && character.relationships.length) {
    const rels = character.relationships
      .filter(r => r && typeof r.targetId === 'string' && r.targetId.trim())
      .filter(r => !includedCharacterIds || includedCharacterIds.has(r.targetId))
      .map(r => ({
        targetId: String(r.targetId),
        ...(typeof r.label === 'string' && r.label.trim() ? { label: r.label.trim() } : {})
      }))
    if (rels.length) out.relationships = rels
  }
  if (typeof character.initialAffinity === 'number' && Number.isFinite(character.initialAffinity)) {
    out.initialAffinity = character.initialAffinity
  }
  if (character.giftPreferences && typeof character.giftPreferences === 'object') {
    const gp = {}
    for (const bucket of ['loved', 'liked', 'disliked']) {
      if (Array.isArray(character.giftPreferences[bucket]) && character.giftPreferences[bucket].length) {
        gp[bucket] = character.giftPreferences[bucket].filter(v => typeof v === 'string' && v.trim())
      }
    }
    if (Object.keys(gp).length) out.giftPreferences = gp
  }
  if (Array.isArray(character.psychAxes) && character.psychAxes.length) {
    out.psychAxes = character.psychAxes.map(ax => ({
      id: String(ax.id),
      name: String(ax.name ?? ''),
      ...(typeof ax.lowLabel === 'string' ? { lowLabel: ax.lowLabel } : {}),
      ...(typeof ax.highLabel === 'string' ? { highLabel: ax.highLabel } : {}),
      ...(typeof ax.initial === 'number' && Number.isFinite(ax.initial) ? { initial: ax.initial } : {})
    }))
  }
  if (Array.isArray(character.personalWorldBook) && character.personalWorldBook.length) {
    out.personalWorldBook = character.personalWorldBook.filter(v => typeof v === 'string' && v.trim())
  }

  if (includeAssets) {
    if (typeof character.portraitId === 'string' && character.portraitId.trim()) {
      out.portraitId = character.portraitId
    }
    if (typeof character.spriteId === 'string' && character.spriteId.trim()) {
      out.spriteId = character.spriteId
      if (includeAnimations && typeof character.spriteDirection === 'string' && character.spriteDirection.trim()) {
        out.spriteDirection = character.spriteDirection
      }
    }
  }

  if (Array.isArray(character.schedule) && character.schedule.length) {
    out.schedule = character.schedule.map(item => {
      const entry = {
        id: String(item.id),
        day: item.day,
        startMinute: item.startMinute,
        endMinute: item.endMinute
      }
      if (includedMapIds?.has(item.mapId)) {
        entry.mapId = item.mapId
        if (item.anchorId) entry.anchorId = item.anchorId
      }
      const activity = activities.find(a => a?.id && a.id === item.activityId)
      if (activity) {
        entry.activityId = activity.id
        entry.activityName = activity.name || activity.label || activity.id
      }
      if (typeof item.condition === 'string' && item.condition.trim()) entry.condition = item.condition
      if (Number.isInteger(item.priority)) entry.priority = item.priority
      return entry
    })
  }

  return out
}

/**
 * Summarizes added, modified, pending, rejected, and dependency status across candidates and characters.
 */
export function summarizeCharacterWorkflow(doc, {
  baselineDoc = null,
  selectedCharacterIds = null,
  includeAssets = true,
  includeHiddenSecret = false
} = {}) {
  const characters = Array.isArray(doc?.characters) ? doc.characters : []
  const selectedSet = Array.isArray(selectedCharacterIds)
    ? new Set(selectedCharacterIds)
    : new Set(characters.map(c => c.id))
  const selectedCharacters = characters.filter(c => selectedSet.has(c.id))

  // 1) Candidate review counts across active sources
  const pendingCandidates = []
  const rejectedCandidates = []
  const acceptedCandidates = []
  for (const src of doc?.sources ?? []) {
    for (const cand of src.candidates ?? []) {
      const item = {
        id: cand.id,
        sourceId: src.id,
        sourceTitle: src.title,
        kind: cand.kind,
        field: cand.field,
        value: cand.value,
        status: cand.status,
        characterId: cand.characterId ?? null
      }
      if (cand.status === 'accepted') acceptedCandidates.push(item)
      else if (cand.status === 'rejected') rejectedCandidates.push(item)
      else pendingCandidates.push(item) // pending or conflict
    }
  }

  // 2) Added & modified characters compared to optional baselineDoc
  const baseById = new Map((baselineDoc?.characters ?? []).map(c => [c.id, c]))
  const addedCharacters = []
  const modifiedCharacters = []
  for (const ch of characters) {
    const base = baseById.get(ch.id)
    if (!base) {
      addedCharacters.push({ id: ch.id, name: ch.name })
    } else {
      const changedFields = TRACKED_DIFF_FIELDS.filter(
        f => JSON.stringify(base[f]) !== JSON.stringify(ch[f])
      )
      if (changedFields.length) {
        modifiedCharacters.push({ id: ch.id, name: ch.name, fields: changedFields })
      }
    }
  }

  // 3) Dependency inspection for selected characters
  const assetById = new Map((doc?.assets ?? []).map(a => [a.id, a]))
  const mapById = new Map((doc?.maps ?? []).map(m => [m.id, m]))
  const activityById = new Map((doc?.activities ?? []).map(a => [a.id, a]))
  const requiredAssetIds = new Set()
  const blockingIssues = []
  const warnings = []
  const characterDeps = []

  for (const ch of selectedCharacters) {
    const dep = {
      characterId: ch.id,
      name: ch.name,
      portrait: { status: 'none', assetId: null, name: null },
      sprite: { status: 'none', assetId: null, name: null, directions: [], frameCount: 0 },
      externalRelationshipTargets: [],
      scheduleCount: Array.isArray(ch.schedule) ? ch.schedule.length : 0,
      hasHiddenSecret: typeof ch.hiddenSecret === 'string' && ch.hiddenSecret.trim().length > 0,
      hiddenSecretIncluded: Boolean(includeHiddenSecret && typeof ch.hiddenSecret === 'string' && ch.hiddenSecret.trim().length > 0)
    }

    if (ch.portraitId) {
      const portraitAsset = assetById.get(ch.portraitId)
      if (!portraitAsset) {
        dep.portrait = { status: 'missing', assetId: ch.portraitId, name: null }
        if (includeAssets) {
          blockingIssues.push({
            characterId: ch.id,
            code: 'MISSING_PORTRAIT_ASSET',
            message: `人物「${ch.name}」引用的头像素材 ${ch.portraitId} 不存在`
          })
        }
      } else {
        dep.portrait = {
          status: includeAssets ? 'included' : 'omitted_json_only',
          assetId: portraitAsset.id,
          name: portraitAsset.name,
          width: portraitAsset.width,
          height: portraitAsset.height
        }
        if (includeAssets) requiredAssetIds.add(portraitAsset.id)
      }
    }

    if (ch.spriteId) {
      const spriteAsset = assetById.get(ch.spriteId)
      if (!spriteAsset) {
        dep.sprite = { status: 'missing', assetId: ch.spriteId, name: null, directions: [], frameCount: 0 }
        if (includeAssets) {
          blockingIssues.push({
            characterId: ch.id,
            code: 'MISSING_SPRITE_ASSET',
            message: `人物「${ch.name}」引用的行走图素材 ${ch.spriteId} 不存在`
          })
        }
      } else {
        const walkInfo = readWalkAnimationFromAsset(spriteAsset)
        const dirMissing = Boolean(
          ch.spriteDirection && !walkInfo.presentDirections.includes(ch.spriteDirection)
        )
        dep.sprite = {
          status: dirMissing ? 'direction_missing' : includeAssets ? 'included' : 'omitted_json_only',
          assetId: spriteAsset.id,
          name: spriteAsset.name,
          width: spriteAsset.width,
          height: spriteAsset.height,
          directions: walkInfo.presentDirections,
          frameCount: Array.isArray(spriteAsset.frames) ? spriteAsset.frames.length : 0
        }
        if (dirMissing && includeAssets) {
          blockingIssues.push({
            characterId: ch.id,
            code: 'MISSING_SPRITE_DIRECTION',
            message: `人物「${ch.name}」设定的方向 ${ch.spriteDirection} 在行走图「${spriteAsset.name}」中无对应帧`
          })
        }
        if (includeAssets) requiredAssetIds.add(spriteAsset.id)
      }
    }

    for (const rel of ch.relationships ?? []) {
      if (rel?.targetId && !selectedSet.has(rel.targetId)) {
        dep.externalRelationshipTargets.push(rel.targetId)
        warnings.push({
          characterId: ch.id,
          code: 'UNSELECTED_RELATION_TARGET',
          message: `人物「${ch.name}」的关系目标 ${rel.targetId} 未在本次导出列表中，导出时将仅保留包内关系`
        })
      }
    }

    for (const sched of ch.schedule ?? []) {
      if (sched.mapId && !mapById.has(sched.mapId)) {
        warnings.push({
          characterId: ch.id,
          code: 'MISSING_SCHEDULE_MAP',
          message: `人物「${ch.name}」的日程引用了不存在的地图 ${sched.mapId}`
        })
      }
      if (sched.activityId && !activityById.has(sched.activityId)) {
        warnings.push({
          characterId: ch.id,
          code: 'MISSING_SCHEDULE_ACTIVITY',
          message: `人物「${ch.name}」的日程引用了不存在的活动 ${sched.activityId}`
        })
      }
    }

    characterDeps.push(dep)
  }

  return {
    selectedCount: selectedCharacters.length,
    totalCharacters: characters.length,
    counts: {
      added: addedCharacters.length,
      modified: modifiedCharacters.length,
      acceptedCandidates: acceptedCandidates.length,
      pending: pendingCandidates.length,
      rejected: rejectedCandidates.length,
      requiredAssets: requiredAssetIds.size,
      blockingIssues: blockingIssues.length,
      warnings: warnings.length
    },
    addedCharacters,
    modifiedCharacters,
    pendingCandidates,
    rejectedCandidates,
    dependencies: {
      ready: blockingIssues.length === 0 && selectedCharacters.length > 0,
      includeAssets: Boolean(includeAssets),
      includeHiddenSecret: Boolean(includeHiddenSecret),
      requiredAssetIds: [...requiredAssetIds],
      characters: characterDeps,
      blockingIssues,
      warnings
    }
  }
}

/**
 * Builds a pure JSON export payload (no assets, no editor-private fields, no fake maps).
 */
export function buildCharactersOnlyJson(doc, options = {}) {
  if (!doc || doc.format !== DOCUMENT_FORMAT_V2 || !Array.isArray(doc.characters)) {
    return { ok: false, code: 'INVALID_DOCUMENT', reason: '当前工程不是 v2 格式，无法导出人物 JSON' }
  }
  const checked = validateDocument(doc)
  if (!checked.ok) {
    return { ok: false, code: 'INVALID_DOCUMENT', reason: '工程校验失败 · ' + checked.issues[0]?.path }
  }
  const selectedIds = Array.isArray(options.selectedCharacterIds)
    ? options.selectedCharacterIds
    : doc.characters.map(c => c.id)
  const selectedSet = new Set(selectedIds)
  const chosen = doc.characters.filter(c => selectedSet.has(c.id))
  if (!chosen.length) {
    return { ok: false, code: 'NO_CHARACTERS_SELECTED', reason: '请至少选择 1 位人物后再导出' }
  }
  const includeHiddenSecret = Boolean(options.includeHiddenSecret)
  const characters = chosen.map(ch => publicCharacterRecord(ch, {
    includeAssets: false,
    activities: doc.activities,
    includeHiddenSecret,
    includedCharacterIds: selectedSet
  }))
  const jsonText = JSON.stringify(characters, null, 2) + '\n'
  const jsonBytes = textEncoder.encode(jsonText)
  const safeBase = sanitizePackSegment(options.packName ?? doc.name, 'characters')
  return {
    ok: true,
    characters,
    jsonText,
    jsonBytes,
    sha256: sha256Hex(jsonBytes),
    filename: `${safeBase}.characters.json`
  }
}

/**
 * Builds a verified in-memory `packforge-resource/2` character release pack plan.
 * - `includeAssets: false`: pure characters-only pack (`manifest.json` + `characters/index.json`), NO fake maps or assets.
 * - `includeAssets: true`: bundles `characters/index.json` + `assets/index.json` + referenced portrait & walk sprite PNGs.
 */
export async function buildCharacterReleasePackPlan(doc, assetBytesById = new Map(), options = {}) {
  if (!doc || doc.format !== DOCUMENT_FORMAT_V2 || !Array.isArray(doc.characters)) {
    return { ok: false, code: 'INVALID_DOCUMENT', reason: '当前工程不是 v2 格式，无法导出人物发行包' }
  }
  const checked = validateDocument(doc)
  if (!checked.ok) {
    return { ok: false, code: 'INVALID_DOCUMENT', reason: '工程校验失败 · ' + checked.issues[0]?.path }
  }

  const packName = String(options.packName ?? doc.name ?? '未命名人物包').trim()
  if (!packName) {
    return { ok: false, code: 'EMPTY_PACK_NAME', reason: '人物包名称不能为空' }
  }

  const includeAssets = options.includeAssets !== false
  const includeSingleFrames = Boolean(options.includeSingleFrames)
  const includeAnimations = options.includeAnimations !== false
  const includeHiddenSecret = Boolean(options.includeHiddenSecret)

  const selectedIds = Array.isArray(options.selectedCharacterIds)
    ? options.selectedCharacterIds
    : doc.characters.map(c => c.id)
  const selectedSet = new Set(selectedIds)
  const selectedCharacters = doc.characters.filter(c => selectedSet.has(c.id))
  if (!selectedCharacters.length) {
    return { ok: false, code: 'NO_CHARACTERS_SELECTED', reason: '请至少选择 1 位人物后再导出人物包' }
  }

  const workflow = summarizeCharacterWorkflow(doc, {
    baselineDoc: options.baselineDoc ?? null,
    selectedCharacterIds: [...selectedSet],
    includeAssets,
    includeHiddenSecret
  })
  if (workflow.dependencies.blockingIssues.length > 0) {
    const first = workflow.dependencies.blockingIssues[0]
    return {
      ok: false,
      code: first.code,
      reason: first.message,
      entityId: first.characterId,
      workflow
    }
  }

  const publicCharacters = selectedCharacters.map(ch => publicCharacterRecord(ch, {
    includeAssets,
    includeAnimations,
    activities: doc.activities,
    includeHiddenSecret,
    includedCharacterIds: selectedSet
  }))

  const rawFiles = new Map()
  let publicAssets = []
  let entries = {}

  const requiredAssetIds = workflow.dependencies.requiredAssetIds
  if (includeAssets && requiredAssetIds.length > 0) {
    const assetPlan = await buildAssetReleasePackPlan(doc, assetBytesById, {
      packName,
      selectedAssetIds: requiredAssetIds,
      includeAtlas: true,
      includeSingleFrames,
      includeAnimations
    })
    if (!assetPlan.ok) {
      return { ...assetPlan, workflow }
    }
    for (const [filePath, bytes] of assetPlan.filesMap.entries()) {
      if (filePath === 'manifest.json') continue
      rawFiles.set(filePath, bytes)
    }
    publicAssets = assetPlan.assetsIndex
    entries.assets = 'assets/index.json'
  }

  const charIndexText = JSON.stringify(publicCharacters, null, 2) + '\n'
  const charIndexBytes = textEncoder.encode(charIndexText)
  rawFiles.set('characters/index.json', charIndexBytes)
  entries.characters = 'characters/index.json'

  const sortedPaths = Array.from(rawFiles.keys()).sort(asciiCompare)
  const manifestFiles = sortedPaths.map(filePath => {
    const bytes = rawFiles.get(filePath)
    return {
      path: filePath,
      size: bytes.byteLength,
      sha256: sha256Hex(bytes)
    }
  })

  const manifest = {
    format: RELEASE_PACK_FORMAT,
    name: packName,
    entries,
    files: manifestFiles
  }
  const manifestBytes = textEncoder.encode(JSON.stringify(manifest, null, 2) + '\n')

  const filesMap = new Map()
  filesMap.set('manifest.json', manifestBytes)
  for (const p of sortedPaths) {
    filesMap.set(p, rawFiles.get(p))
  }

  return {
    ok: true,
    manifest,
    charactersIndex: publicCharacters,
    assetsIndex: publicAssets,
    filesMap,
    workflow,
    summary: {
      format: RELEASE_PACK_FORMAT,
      name: packName,
      characterCount: publicCharacters.length,
      assetCount: publicAssets.length,
      fileCount: manifestFiles.length,
      includeAssets,
      includeHiddenSecret,
      includeSingleFrames,
      includeAnimations
    }
  }
}

/**
 * Generates a verified ZIP buffer from a character release pack plan.
 */
export async function createCharacterReleaseZip(plan, JSZipCtor) {
  const built = await createAssetReleaseZip(plan, JSZipCtor)
  if (!built.ok) return built
  const safeBase = sanitizePackSegment(plan.manifest.name, 'character-pack')
  const suffix = plan.summary.assetCount > 0 ? '.characters-pack.zip' : '.characters-json-pack.zip'
  return {
    ...built,
    filename: `${safeBase}${suffix}`
  }
}
