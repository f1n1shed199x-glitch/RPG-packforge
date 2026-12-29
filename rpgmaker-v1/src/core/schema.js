// Engineering document v2 schema & pure validator (Node + Browser ESM)

export const DOCUMENT_FORMAT_V2 = 2
export const MAX_MAP_DIM = 4096
export const MAX_MAP_CELLS = 1_000_000
export const MAX_ASSET_DIM = 16384
export const MAX_NAME_LEN = 200
export const SHA256_RE = /^[a-f0-9]{64}$/

const isPlainObject = v => v !== null && typeof v === 'object' && !Array.isArray(v)
const isNonEmptyString = (v, max = MAX_NAME_LEN) => typeof v === 'string' && v.trim().length > 0 && v.length <= max
const isPosInt = (v, max = Number.MAX_SAFE_INTEGER) => Number.isInteger(v) && v >= 1 && v <= max
const isNonNegInt = (v, max = Number.MAX_SAFE_INTEGER) => Number.isInteger(v) && v >= 0 && v <= max

export function createEmptyDocumentV2(name = '未命名工程') {
  return {
    format: DOCUMENT_FORMAT_V2,
    name,
    assets: [],
    maps: [],
    characters: [],
    events: [],
    sources: [],
    activities: [],
    extensions: {}
  }
}

export function validateDocument(doc) {
  const issues = []
  const add = (path, reason, entityId) => {
    const issue = { path, reason }
    if (entityId !== undefined) issue.entityId = entityId
    issues.push(issue)
  }

  if (!isPlainObject(doc)) {
    add('$', 'document_must_be_object')
    return { ok: false, format: null, issues }
  }

  if (doc.format !== DOCUMENT_FORMAT_V2) {
    const reason = doc.format === 1
      ? 'legacy_format_v1_requires_migration'
      : 'unsupported_format_version'
    add('format', reason)
    return { ok: false, format: doc.format ?? null, issues }
  }

  if (!isNonEmptyString(doc.name)) add('name', 'invalid_name')

  for (const key of ['assets', 'maps', 'characters', 'events', 'sources', 'activities']) {
    if (!Array.isArray(doc[key])) add(key, 'expected_array')
  }
  if (!isPlainObject(doc.extensions)) add('extensions', 'expected_object')

  if (issues.length && (!Array.isArray(doc.assets) || !Array.isArray(doc.maps) || !Array.isArray(doc.characters) || !Array.isArray(doc.events) || !Array.isArray(doc.sources))) {
    return { ok: false, format: DOCUMENT_FORMAT_V2, issues }
  }

  // 1. Assets
  const assetIds = new Set()
  const assetFrameMap = new Map()
  doc.assets.forEach((asset, idx) => {
    const p = `assets[${idx}]`
    if (!isPlainObject(asset)) { add(p, 'expected_object'); return }
    const aid = isNonEmptyString(asset.id, 128) ? asset.id : undefined
    if (!aid) add(`${p}.id`, 'invalid_id')
    else if (assetIds.has(aid)) add(`${p}.id`, 'duplicate_id', aid)
    else assetIds.add(aid)

    if (!isNonEmptyString(asset.name)) add(`${p}.name`, 'invalid_name', aid)
    if (!isNonEmptyString(asset.kind, 64)) add(`${p}.kind`, 'invalid_kind', aid)
    if (typeof asset.sourceHash !== 'string' || !SHA256_RE.test(asset.sourceHash)) add(`${p}.sourceHash`, 'invalid_sha256', aid)
    if (typeof asset.currentHash !== 'string' || !SHA256_RE.test(asset.currentHash)) add(`${p}.currentHash`, 'invalid_sha256', aid)
    if (!isPosInt(asset.width, MAX_ASSET_DIM)) add(`${p}.width`, 'invalid_dimension', aid)
    if (!isPosInt(asset.height, MAX_ASSET_DIM)) add(`${p}.height`, 'invalid_dimension', aid)
    if (!Array.isArray(asset.tags) || !asset.tags.every(t => typeof t === 'string')) add(`${p}.tags`, 'invalid_tags', aid)

    const frameSet = new Set()
    if (asset.frames !== undefined) {
      if (!Array.isArray(asset.frames)) {
        add(`${p}.frames`, 'expected_array', aid)
      } else {
        asset.frames.forEach((fr, fi) => {
          const fp = `${p}.frames[${fi}]`
          if (!isPlainObject(fr)) { add(fp, 'expected_object', aid); return }
          if (!isNonEmptyString(fr.id, 128)) add(`${fp}.id`, 'invalid_id', aid)
          else if (frameSet.has(fr.id)) add(`${fp}.id`, 'duplicate_frame_id', aid)
          else frameSet.add(fr.id)

          const validRect = isNonNegInt(fr.x) && isNonNegInt(fr.y) && isPosInt(fr.w, MAX_ASSET_DIM) && isPosInt(fr.h, MAX_ASSET_DIM)
          if (!validRect) {
            add(fp, 'invalid_frame_rect', aid)
          } else if (isPosInt(asset.width, MAX_ASSET_DIM) && isPosInt(asset.height, MAX_ASSET_DIM)) {
            if (fr.x + fr.w > asset.width || fr.y + fr.h > asset.height) add(fp, 'frame_out_of_bounds', aid)
          }
          if (typeof fr.anchorX !== 'number' || !Number.isFinite(fr.anchorX)) add(`${fp}.anchorX`, 'invalid_anchor', aid)
          if (typeof fr.anchorY !== 'number' || !Number.isFinite(fr.anchorY)) add(`${fp}.anchorY`, 'invalid_anchor', aid)
          if (!isNonNegInt(fr.durationMs, 600000)) add(`${fp}.durationMs`, 'invalid_duration', aid)
          if (fr.direction !== null && fr.direction !== undefined && typeof fr.direction !== 'string') add(`${fp}.direction`, 'invalid_direction', aid)
        })
      }
    }
    if (aid) assetFrameMap.set(aid, asset.frames !== undefined ? frameSet : null)
  })

  // 2. Characters (collect IDs first for cross-references)
  const characterIds = new Set()
  doc.characters.forEach((ch, idx) => {
    const p = `characters[${idx}]`
    if (!isPlainObject(ch)) { add(p, 'expected_object'); return }
    const cid = isNonEmptyString(ch.id, 128) ? ch.id : undefined
    if (!cid) add(`${p}.id`, 'invalid_id')
    else if (characterIds.has(cid)) add(`${p}.id`, 'duplicate_id', cid)
    else characterIds.add(cid)

    if (!isNonEmptyString(ch.name)) add(`${p}.name`, 'invalid_name', cid)
    if (ch.portraitId !== undefined && ch.portraitId !== null && !assetIds.has(ch.portraitId)) {
      add(`${p}.portraitId`, 'missing_asset_reference', cid)
    }
    if (ch.spriteId !== undefined && ch.spriteId !== null && !assetIds.has(ch.spriteId)) {
      add(`${p}.spriteId`, 'missing_asset_reference', cid)
    }
  })

  // 3. Maps (first pass: collect map IDs & dimensions for door target checks)
  const mapBounds = new Map()
  doc.maps.forEach((m, idx) => {
    const p = `maps[${idx}]`
    if (!isPlainObject(m)) { add(p, 'expected_object'); return }
    const mid = isNonEmptyString(m.id, 128) ? m.id : undefined
    if (!mid) add(`${p}.id`, 'invalid_id')
    else if (mapBounds.has(mid)) add(`${p}.id`, 'duplicate_id', mid)
    else mapBounds.set(mid, { width: m.width, height: m.height })
  })

  // Second pass: full map validation
  doc.maps.forEach((m, idx) => {
    const p = `maps[${idx}]`
    if (!isPlainObject(m)) return
    const mid = isNonEmptyString(m.id, 128) ? m.id : undefined

    if (!isNonEmptyString(m.name)) add(`${p}.name`, 'invalid_name', mid)
    const wOk = isPosInt(m.width, MAX_MAP_DIM)
    const hOk = isPosInt(m.height, MAX_MAP_DIM)
    if (!wOk) add(`${p}.width`, 'invalid_dimension', mid)
    if (!hOk) add(`${p}.height`, 'invalid_dimension', mid)
    if (!isPosInt(m.tileWidth, 1024)) add(`${p}.tileWidth`, 'invalid_tile_size', mid)
    if (!isPosInt(m.tileHeight, 1024)) add(`${p}.tileHeight`, 'invalid_tile_size', mid)

    const expectedCells = wOk && hOk ? m.width * m.height : null
    if (expectedCells !== null && expectedCells > MAX_MAP_CELLS) {
      add(p, 'map_cell_limit_exceeded', mid)
    }

    if (!Array.isArray(m.layers) || m.layers.length === 0) {
      add(`${p}.layers`, 'expected_non_empty_array', mid)
    } else {
      const layerIds = new Set()
      m.layers.forEach((layer, li) => {
        const lp = `${p}.layers[${li}]`
        if (!isPlainObject(layer)) { add(lp, 'expected_object', mid); return }
        if (!isNonEmptyString(layer.id, 128)) add(`${lp}.id`, 'invalid_id', mid)
        else if (layerIds.has(layer.id)) add(`${lp}.id`, 'duplicate_layer_id', mid)
        else layerIds.add(layer.id)

        if (!isNonEmptyString(layer.name)) add(`${lp}.name`, 'invalid_name', mid)
        if (typeof layer.visible !== 'boolean') add(`${lp}.visible`, 'expected_boolean', mid)
        if (typeof layer.locked !== 'boolean') add(`${lp}.locked`, 'expected_boolean', mid)

        if (!Array.isArray(layer.cells)) {
          add(`${lp}.cells`, 'expected_array', mid)
        } else if (expectedCells !== null && layer.cells.length !== expectedCells) {
          add(`${lp}.cells`, 'cells_length_mismatch', mid)
        } else {
          for (let ci = 0; ci < layer.cells.length; ci++) {
            const cell = layer.cells[ci]
            if (cell === null) continue
            const cp = `${lp}.cells[${ci}]`
            if (!isPlainObject(cell)) { add(cp, 'invalid_cell', mid); continue }
            if (!assetIds.has(cell.assetId)) {
              add(`${cp}.assetId`, 'missing_asset_reference', mid)
            } else {
              const frames = assetFrameMap.get(cell.assetId)
              if (frames && !frames.has(cell.frameId)) add(`${cp}.frameId`, 'missing_frame_reference', mid)
            }
            if (typeof cell.h !== 'boolean' || typeof cell.v !== 'boolean' || typeof cell.d !== 'boolean') {
              add(cp, 'invalid_cell_transform', mid)
            }
          }
        }
      })
    }

    if (!Array.isArray(m.collision)) {
      add(`${p}.collision`, 'expected_array', mid)
    } else if (expectedCells !== null && m.collision.length !== expectedCells) {
      add(`${p}.collision`, 'collision_length_mismatch', mid)
    } else {
      for (let ci = 0; ci < m.collision.length; ci++) {
        const v = m.collision[ci]
        if (v !== null && v !== 0 && v !== 1) add(`${p}.collision[${ci}]`, 'invalid_collision_value', mid)
      }
    }

    if (!Array.isArray(m.objects)) {
      add(`${p}.objects`, 'expected_array', mid)
    } else {
      const objIds = new Set()
      m.objects.forEach((obj, oi) => {
        const op = `${p}.objects[${oi}]`
        if (!isPlainObject(obj)) { add(op, 'expected_object', mid); return }
        if (!isNonEmptyString(obj.id, 128)) add(`${op}.id`, 'invalid_id', mid)
        else if (objIds.has(obj.id)) add(`${op}.id`, 'duplicate_object_id', mid)
        else objIds.add(obj.id)

        if (!isNonEmptyString(obj.kind, 64)) add(`${op}.kind`, 'invalid_kind', mid)
        if (!isNonNegInt(obj.x) || (wOk && obj.x >= m.width)) add(`${op}.x`, 'coordinate_out_of_bounds', mid)
        if (!isNonNegInt(obj.y) || (hOk && obj.y >= m.height)) add(`${op}.y`, 'coordinate_out_of_bounds', mid)

        if (obj.spriteAssetId !== undefined && obj.spriteAssetId !== null) {
          if (!assetIds.has(obj.spriteAssetId)) {
            add(`${op}.spriteAssetId`, 'missing_asset_reference', mid)
          } else {
            const frames = assetFrameMap.get(obj.spriteAssetId)
            if (frames && obj.spriteFrameId !== undefined && !frames.has(obj.spriteFrameId)) {
              add(`${op}.spriteFrameId`, 'missing_frame_reference', mid)
            }
          }
        }
        if (obj.characterId !== undefined && obj.characterId !== null && !characterIds.has(obj.characterId)) {
          add(`${op}.characterId`, 'missing_character_reference', mid)
        }
        if (obj.kind === 'door') {
          const target = mapBounds.get(obj.targetMapId)
          if (!target) {
            add(`${op}.targetMapId`, 'missing_map_reference', mid)
          } else {
            if (!isNonNegInt(obj.targetX) || obj.targetX >= target.width) add(`${op}.targetX`, 'target_out_of_bounds', mid)
            if (!isNonNegInt(obj.targetY) || obj.targetY >= target.height) add(`${op}.targetY`, 'target_out_of_bounds', mid)
          }
        }
      })
    }
  })

  // 4. Events
  const eventIds = new Set()
  doc.events.forEach((evt, idx) => {
    const p = `events[${idx}]`
    if (!isPlainObject(evt)) { add(p, 'expected_object'); return }
    const eid = isNonEmptyString(evt.id, 128) ? evt.id : undefined
    if (!eid) add(`${p}.id`, 'invalid_id')
    else if (eventIds.has(eid)) add(`${p}.id`, 'duplicate_id', eid)
    else eventIds.add(eid)

    if (!isNonEmptyString(evt.title)) add(`${p}.title`, 'invalid_title', eid)
    if (evt.kind !== 'history' && evt.kind !== 'planned') add(`${p}.kind`, 'invalid_event_kind', eid)
    if (!Array.isArray(evt.participants)) {
      add(`${p}.participants`, 'expected_array', eid)
    } else {
      evt.participants.forEach((pid, pi) => {
        if (!characterIds.has(pid)) add(`${p}.participants[${pi}]`, 'missing_character_reference', eid)
      })
    }
    if (evt.mapId !== undefined && evt.mapId !== null && !mapBounds.has(evt.mapId)) {
      add(`${p}.mapId`, 'missing_map_reference', eid)
    }
  })

  // 5. Sources
  const sourceIds = new Set()
  doc.sources.forEach((src, idx) => {
    const p = `sources[${idx}]`
    if (!isPlainObject(src)) { add(p, 'expected_object'); return }
    const sid = isNonEmptyString(src.id, 128) ? src.id : undefined
    if (!sid) add(`${p}.id`, 'invalid_id')
    else if (sourceIds.has(sid)) add(`${p}.id`, 'duplicate_id', sid)
    else sourceIds.add(sid)

    if (!isPosInt(src.revision)) add(`${p}.revision`, 'invalid_revision', sid)
    if (typeof src.hash !== 'string' || !SHA256_RE.test(src.hash)) add(`${p}.hash`, 'invalid_sha256', sid)
    if (!isNonEmptyString(src.title)) add(`${p}.title`, 'invalid_title', sid)
    if (!isNonEmptyString(src.encoding, 32)) add(`${p}.encoding`, 'invalid_encoding', sid)
  })

  return { ok: issues.length === 0, format: DOCUMENT_FORMAT_V2, issues }
}
