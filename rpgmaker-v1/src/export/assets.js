// Asset Release Pack Exporter (`packforge-resource/2`)
// Pure ESM compatible with both Node.js and native browser ES modules.
//
// Design guarantees (01_共享约定.md Section E & P08):
// 1. Strict whitelist-only public serialization: NEVER dumps raw editor doc, sources,
//    extensions, trash, baselines, tags, or private notes.
// 2. File paths inside the pack are derived from immutable asset/frame IDs (never display names),
//    so identically-named PNGs (e.g., two `grass.png`) always coexist cleanly and can both be retrieved.
// 3. Supports selecting atlases/sheets, extracted clean single-frame PNGs (zero bleed / zero onion skin),
//    and walk/sprite animations (explicit directions, anchors, per-frame durations, loop).
// 4. Every file except `manifest.json` is listed in `manifest.files` in stable sorted path order with
//    exact UTF-8/PNG byte length and lowercase SHA-256 digest.

import { DOCUMENT_FORMAT_V2 } from '../core/schema.js'
import { mapDependencies, publicMap } from './maps.js'
import { sha256Hex, parsePngDimensions } from '../core/hash.js'
import { decodePngToRgba, encodeRgbaToPng } from '../pixel/document.js'
import { extractCleanFramePixels, readWalkAnimationFromAsset } from '../pixel/frames.js'

export const RELEASE_PACK_FORMAT = 'packforge-resource/2'
const textEncoder = new TextEncoder()

function asciiCompare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

export function sanitizePackSegment(raw, fallback = 'item') {
  const cleaned = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
  if (!cleaned || cleaned === '.' || cleaned === '..') return fallback
  return cleaned.slice(0, 64)
}

function allocateUniquePackPath(prefix, rawId, suffix, usedNormalized) {
  const base = sanitizePackSegment(rawId, 'item')
  let candidate = `${prefix}${base}${suffix}`
  let norm = candidate.normalize('NFC').toLowerCase()
  let counter = 2
  while (usedNormalized.has(norm)) {
    candidate = `${prefix}${base}_${counter}${suffix}`
    norm = candidate.normalize('NFC').toLowerCase()
    counter += 1
  }
  usedNormalized.add(norm)
  return candidate
}

function isRectFullyTransparent(rgba, imgW, frame) {
  for (let dy = 0; dy < frame.h; dy++) {
    const rowOff = (frame.y + dy) * imgW
    for (let dx = 0; dx < frame.w; dx++) {
      if (rgba[(rowOff + frame.x + dx) * 4 + 3] !== 0) return false
    }
  }
  return true
}

function hasAnimationData(asset) {
  if (!asset || typeof asset !== 'object') return false
  if (asset.animation && typeof asset.animation === 'object') return true
  if (Array.isArray(asset.frames)) {
    return asset.frames.some(
      f => (typeof f?.direction === 'string' && f.direction.length > 0) || (Number.isFinite(f?.durationMs) && f.durationMs > 0)
    )
  }
  return false
}

function isAtlasAsset(asset) {
  if (!asset || typeof asset !== 'object') return false
  return asset.kind === 'tileset' || Boolean(asset.sliceConfig) || (Array.isArray(asset.frames) && asset.frames.length > 0)
}

/**
 * Classifies v2 assets for the export selection UI (atlas, single-frame capable, animation).
 */
export function describeExportableAssets(doc) {
  if (!doc || doc.format !== DOCUMENT_FORMAT_V2 || !Array.isArray(doc.assets)) return []
  return doc.assets.map(asset => {
    const frames = Array.isArray(asset.frames) ? asset.frames : []
    const walkInfo = readWalkAnimationFromAsset(asset)
    const hasAnim = hasAnimationData(asset)
    const isAtlas = isAtlasAsset(asset)
    return {
      id: asset.id,
      name: asset.name,
      kind: asset.kind,
      width: asset.width,
      height: asset.height,
      currentHash: asset.currentHash,
      frameCount: frames.length,
      transparentFrameCount: frames.filter(f => f?.transparent === true).length,
      isAtlas,
      hasAnimation: hasAnim,
      directions: walkInfo.presentDirections,
      loop: walkInfo.loop
    }
  })
}

/**
 * Builds a complete, verified in-memory `packforge-resource/2` asset release pack plan.
 *
 * @param {object} doc - v2 project document
 * @param {Map<string, Uint8Array>|Record<string, Uint8Array>} assetBytesById - PNG bytes keyed by asset.id (or asset.currentHash)
 * @param {object} options
 * @param {string} [options.packName] - Public display name for manifest.name
 * @param {string[]} [options.selectedAssetIds] - Explicit asset IDs to include (defaults to all doc.assets)
 * @param {boolean} [options.includeAtlas=true] - Include full sheet/atlas PNGs and slice metadata
 * @param {boolean} [options.includeSingleFrames=false] - Extract clean individual frame PNGs into assets/frames/
 * @param {boolean} [options.includeAnimations=true] - Include animation directions, loop, anchors & frame durations
 * @param {Record<string, string[]>} [options.selectedFrameIdsByAsset] - Optional subset of frame IDs per asset
 */
export async function buildAssetReleasePackPlan(doc, assetBytesById, options = {}) {
  if (!doc || doc.format !== DOCUMENT_FORMAT_V2 || !Array.isArray(doc.assets)) {
    return { ok: false, code: 'INVALID_DOCUMENT', reason: '当前工程不是 v2 格式，无法导出 packforge-resource/2 素材包' }
  }

  const includeAtlas = options.includeAtlas !== false
  const includeSingleFrames = Boolean(options.includeSingleFrames)
  const includeAnimations = options.includeAnimations !== false
  if (!includeAtlas && !includeSingleFrames && !includeAnimations) {
    return { ok: false, code: 'EMPTY_EXPORT_MODES', reason: '请至少勾选图集、单帧或动画中的一项导出内容' }
  }

  const packName = String(options.packName ?? doc.name ?? '未命名素材包').trim()
  if (!packName) {
    return { ok: false, code: 'EMPTY_PACK_NAME', reason: '素材包名称不能为空' }
  }

  const mapSelection = options.selectedMapIds?.length ? mapDependencies(doc, options.selectedMapIds) : null
  const selectedSet = Array.isArray(options.selectedAssetIds)
    ? new Set(options.selectedAssetIds)
    : mapSelection ? new Set() : null
  if (mapSelection) {
    if (!includeAtlas || options.selectedFrameIdsByAsset) {
      return { ok: false, code: 'MAP_REQUIRES_ATLAS', reason: '地图需要完整图集及全部引用帧' }
    }
    for (const id of mapSelection.assetIds) selectedSet.add(id)
  }
  const selectedAssets = doc.assets.filter(a => {
    if (!a || typeof a !== 'object') return false
    if (selectedSet) return selectedSet.has(a.id)
    return true
  })

  if (selectedAssets.length === 0 && !mapSelection) {
    return { ok: false, code: 'NO_ASSETS_SELECTED', reason: '请至少勾选 1 项素材后再导出素材包' }
  }

  const getBytes = asset => {
    if (assetBytesById instanceof Map) {
      return assetBytesById.get(asset.id) ?? assetBytesById.get(asset.currentHash) ?? null
    }
    if (assetBytesById && typeof assetBytesById === 'object') {
      return assetBytesById[asset.id] ?? assetBytesById[asset.currentHash] ?? null
    }
    return null
  }

  const usedNormalizedPaths = new Set(['manifest.json', 'assets/index.json'])
  const rawFiles = new Map() // path -> Uint8Array (excluding manifest.json initially)
  const publicAssets = []
  let exportedFrameFileCount = 0
  let totalTransparentFrames = 0
  let totalAnimationAssets = 0

  for (const asset of selectedAssets) {
    const raw = getBytes(asset)
    if (!raw || raw.byteLength === 0) {
      return {
        ok: false,
        code: 'MISSING_ASSET_BYTES',
        reason: `素材「${asset.name}」(${asset.id}) 缺少 PNG 二进制字节，无法打包`,
        entityId: asset.id
      }
    }
    const pngBytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw)
    if (mapSelection && sha256Hex(pngBytes) !== asset.currentHash) throw new Error('图集 ' + asset.id + ' 摘要不符')
    const dims = parsePngDimensions(pngBytes)
    if (!dims || dims.width !== asset.width || dims.height !== asset.height) {
      return {
        ok: false,
        code: 'INVALID_ASSET_PNG',
        reason: `素材「${asset.name}」(${asset.id}) PNG 头尺寸与元数据不符`,
        entityId: asset.id
      }
    }

    const assetFilePath = allocateUniquePackPath('assets/', asset.id, '.png', usedNormalizedPaths)
    rawFiles.set(assetFilePath, pngBytes)

    // Decode RGBA once to compute exact pixel transparency and extract clean single-frame PNGs when requested
    const decoded = await decodePngToRgba(pngBytes)
    if (decoded.width !== asset.width || decoded.height !== asset.height) {
      return {
        ok: false,
        code: 'DECODE_DIM_MISMATCH',
        reason: `素材「${asset.name}」(${asset.id}) 解码像素尺寸异常`,
        entityId: asset.id
      }
    }

    const sourceFrames = Array.isArray(asset.frames) && asset.frames.length > 0
      ? asset.frames
      : [{
          id: `${sanitizePackSegment(asset.id, 'asset')}_0`,
          x: 0,
          y: 0,
          w: asset.width,
          h: asset.height,
          anchorX: 0,
          anchorY: 0,
          durationMs: 0,
          direction: null
        }]

    const frameFilter = Array.isArray(options.selectedFrameIdsByAsset?.[asset.id])
      ? new Set(options.selectedFrameIdsByAsset[asset.id])
      : null

    const assetDirSeg = sanitizePackSegment(asset.id, 'asset')
    const publicFrames = []

    for (const f of sourceFrames) {
      if (frameFilter && !frameFilter.has(f.id)) continue
      if (
        !Number.isInteger(f.x) || !Number.isInteger(f.y) ||
        !Number.isInteger(f.w) || !Number.isInteger(f.h) ||
        f.x < 0 || f.y < 0 || f.w <= 0 || f.h <= 0 ||
        f.x + f.w > asset.width || f.y + f.h > asset.height
      ) {
        return {
          ok: false,
          code: 'INVALID_FRAME_BOUNDS',
          reason: `素材「${asset.name}」帧 ${f.id} 矩形越界，拒绝导出`,
          entityId: asset.id
        }
      }

      const transparent = isRectFullyTransparent(decoded.pixels, decoded.width, f)
      if (transparent) totalTransparentFrames += 1

      const direction = includeAnimations && typeof f.direction === 'string' && f.direction.trim()
        ? f.direction.trim()
        : null
      const durationMs = includeAnimations && Number.isFinite(f.durationMs) && f.durationMs >= 0
        ? Math.round(f.durationMs)
        : 0
      const anchorX = Number.isFinite(f.anchorX) ? f.anchorX : 0
      const anchorY = Number.isFinite(f.anchorY) ? f.anchorY : 0

      // Whitelisted public frame record
      const frameEntry = {
        id: String(f.id),
        x: f.x,
        y: f.y,
        w: f.w,
        h: f.h,
        anchorX,
        anchorY,
        durationMs,
        direction,
        transparent
      }

      if (includeSingleFrames) {
        const cleanPixels = extractCleanFramePixels(decoded.pixels, decoded.width, decoded.height, f)
        const framePng = encodeRgbaToPng(f.w, f.h, cleanPixels)
        const frameFilePath = allocateUniquePackPath(
          `assets/frames/${assetDirSeg}/`,
          f.id,
          '.png',
          usedNormalizedPaths
        )
        rawFiles.set(frameFilePath, framePng)
        frameEntry.file = frameFilePath
        exportedFrameFileCount += 1
      }

      publicFrames.push(frameEntry)
    }

    // Whitelisted public asset record (strictly NO editor-private metadata!)
    const assetEntry = {
      id: String(asset.id),
      name: String(asset.name),
      kind: String(asset.kind || 'other'),
      file: assetFilePath,
      width: asset.width,
      height: asset.height,
      frames: publicFrames
    }

    if (includeAnimations && hasAnimationData(asset)) {
      const walkInfo = readWalkAnimationFromAsset(asset)
      const presentDirs = walkInfo.presentDirections.filter(dir =>
        publicFrames.some(pf => pf.direction === dir)
      )
      assetEntry.animation = {
        loop: Boolean(walkInfo.loop),
        directions: presentDirs
      }
      totalAnimationAssets += 1
    }

    publicAssets.push(assetEntry)
  }

  const indexText = JSON.stringify(publicAssets, null, 2) + '\n'
  const indexBytes = textEncoder.encode(indexText)
  rawFiles.set('assets/index.json', indexBytes)

  if (mapSelection) {
    const index = []
    const frames = new Map(publicAssets.map(a => [a.id, new Set(a.frames.map(f => f.id))]))
    usedNormalizedPaths.add('maps/index.json')
    for (const map of mapSelection.maps) {
      const output = publicMap(doc, map)
      for (const layer of output.layers) {
        for (const cell of layer.cells) {
          if (cell && !frames.get(cell.assetId)?.has(cell.frameId)) {
            throw new Error('地图 ' + map.id + ' 缺少瓦片帧 ' + cell.frameId)
          }
        }
      }
      for (const obj of output.objects) {
        if (obj.spriteAssetId && (!frames.has(obj.spriteAssetId) ||
            (obj.spriteFrameId && !frames.get(obj.spriteAssetId).has(obj.spriteFrameId)))) {
          throw new Error('对象 ' + obj.id + ' 缺少精灵帧')
        }
      }
      const file = allocateUniquePackPath('maps/', map.id, '.json', usedNormalizedPaths)
      index.push({ id: map.id, name: map.name, file })
      rawFiles.set(file, textEncoder.encode(JSON.stringify(output, null, 2) + '\n'))
    }
    rawFiles.set('maps/index.json', textEncoder.encode(JSON.stringify(index, null, 2) + '\n'))
    if (mapSelection.characters.length) {
      rawFiles.set('characters/index.json', textEncoder.encode(JSON.stringify(mapSelection.characters, null, 2) + '\n'))
    }
  }

  // Stable ASCII-sorted files list (every file EXCEPT manifest.json)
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
    entries: {
      assets: 'assets/index.json',
      ...(mapSelection ? { maps: 'maps/index.json' } : {}),
      ...(mapSelection?.characters.length ? { characters: 'characters/index.json' } : {})
    },
    files: manifestFiles
  }

  const manifestText = JSON.stringify(manifest, null, 2) + '\n'
  const manifestBytes = textEncoder.encode(manifestText)

  const filesMap = new Map()
  filesMap.set('manifest.json', manifestBytes)
  for (const p of sortedPaths) {
    filesMap.set(p, rawFiles.get(p))
  }

  return {
    ok: true,
    manifest,
    assetsIndex: publicAssets,
    filesMap,
    summary: {
      format: RELEASE_PACK_FORMAT,
      name: packName,
      assetCount: publicAssets.length,
      mapCount: mapSelection?.maps.length ?? 0,
      fileCount: manifestFiles.length,
      exportedFrameFileCount,
      totalTransparentFrames,
      totalAnimationAssets,
      includeAtlas,
      includeSingleFrames,
      includeAnimations
    }
  }
}

/**
 * Generates a verified ZIP buffer from a release pack plan.
 */
export async function createAssetReleaseZip(plan, JSZipCtor) {
  if (!plan || !plan.ok || !(plan.filesMap instanceof Map)) {
    return { ok: false, code: 'INVALID_PLAN', reason: '无效的素材包构建计划' }
  }
  const Ctor = JSZipCtor || globalThis.JSZip
  if (typeof Ctor !== 'function') {
    return { ok: false, code: 'MISSING_JSZIP', reason: '缺少 ZIP 打包库' }
  }

  const zip = new Ctor()
  const orderedPaths = Array.from(plan.filesMap.keys()).sort(asciiCompare)
  for (const filePath of orderedPaths) {
    zip.file(filePath, plan.filesMap.get(filePath))
  }

  const zipBytes = await zip.generateAsync({
    type: 'uint8array',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 }
  })
  if (!(zipBytes instanceof Uint8Array) || zipBytes.byteLength < 22 || zipBytes[0] !== 0x50 || zipBytes[1] !== 0x4b) {
    return { ok: false, code: 'EMPTY_OR_INVALID_ZIP', reason: '生成的素材包 ZIP 无效或为空，已阻止导出' }
  }

  const safeFileBase = sanitizePackSegment(plan.manifest.name, 'asset-pack')
  return {
    ok: true,
    zipBytes,
    size: zipBytes.byteLength,
    filename: `${safeFileBase}.${plan.summary.mapCount ? 'maps' : 'assets'}-pack.zip`,
    summary: plan.summary
  }
}
