// Read-only format 1 -> v2 migrator (Node + Browser ESM)
// Never mutates input; preserves original v1 JSON; separates envelope metadata from document;
// generates fixed built-in terrain/sprite atlases once; converts 6/7 strictly into objects.

import { W, H } from '../../model.js'
import { sha256Hex, decodeBase64ToBytes, parsePngDimensions, encodeRgbaPngStored } from './hash.js'
import { DOCUMENT_FORMAT_V2, validateDocument } from './schema.js'

export const BUILTIN_TERRAIN_ASSET_ID = 'asset_builtin_v1_terrain'
export const BUILTIN_SPRITE_ASSET_ID = 'asset_builtin_v1_sprites'
const DATA_URL_PNG_RE = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/
const TERRAIN_NAMES = ['草地', '小径', '河水', '松树', '木桥', '野花']
const TERRAIN_COLORS = [
  [122, 184, 105, 255], // 0 草地
  [226, 182, 114, 255], // 1 小径
  [56, 133, 173, 255],  // 2 河水 (阻挡)
  [107, 169, 99, 255],  // 3 松树 (阻挡)
  [172, 103, 62, 255],  // 4 木桥
  [255, 221, 164, 255]  // 5 野花
]
const SPRITE_COLORS = [
  [48, 94, 172, 255],   // 6 出生点/玩家
  [152, 69, 108, 255]   // 7 角色/NPC
]

let cachedBuiltinAtlases = null

function paintBlock(rgba, atlasW, bx, by, w, h, color) {
  for (let dy = 0; dy < h; dy++) {
    for (let dx = 0; dx < w; dx++) {
      const o = ((by + dy) * atlasW + (bx + dx)) * 4
      rgba[o] = color[0]
      rgba[o + 1] = color[1]
      rgba[o + 2] = color[2]
      rgba[o + 3] = color[3]
    }
  }
}

export function getBuiltinV1Atlases() {
  if (cachedBuiltinAtlases) return cachedBuiltinAtlases

  // 1. Fixed 6-tile terrain atlas: 192x32 (6 columns x 32x32)
  const terrainW = 6 * 32, terrainH = 32
  const terrainRgba = new Uint8Array(terrainW * terrainH * 4)
  for (let i = 0; i < 6; i++) {
    paintBlock(terrainRgba, terrainW, i * 32, 0, 32, 32, TERRAIN_COLORS[i])
  }
  const terrainPng = encodeRgbaPngStored(terrainW, terrainH, terrainRgba)
  const terrainHash = sha256Hex(terrainPng)
  const terrainAsset = {
    id: BUILTIN_TERRAIN_ASSET_ID,
    name: 'v1 内置地形图集',
    kind: 'tileset',
    source: 'builtin://v1/terrain.png',
    sourceHash: terrainHash,
    currentHash: terrainHash,
    width: terrainW,
    height: terrainH,
    tags: ['builtin', 'v1-terrain'],
    frames: TERRAIN_NAMES.map((label, i) => ({
      id: `frame_terrain_${i}`,
      name: label,
      x: i * 32,
      y: 0,
      w: 32,
      h: 32,
      anchorX: 0,
      anchorY: 0,
      durationMs: 0,
      direction: null,
      solid: i === 2 || i === 3
    }))
  }

  // 2. Fixed 2-sprite object atlas: 64x32 (player=6, npc=7)
  const spriteW = 2 * 32, spriteH = 32
  const spriteRgba = new Uint8Array(spriteW * spriteH * 4)
  paintBlock(spriteRgba, spriteW, 0, 0, 32, 32, SPRITE_COLORS[0])
  paintBlock(spriteRgba, spriteW, 32, 0, 32, 32, SPRITE_COLORS[1])
  const spritePng = encodeRgbaPngStored(spriteW, spriteH, spriteRgba)
  const spriteHash = sha256Hex(spritePng)
  const spriteAsset = {
    id: BUILTIN_SPRITE_ASSET_ID,
    name: 'v1 内置对象角色图集',
    kind: 'sprite',
    source: 'builtin://v1/sprites.png',
    sourceHash: spriteHash,
    currentHash: spriteHash,
    width: spriteW,
    height: spriteH,
    tags: ['builtin', 'v1-sprites'],
    frames: [
      { id: 'frame_sprite_player', name: '出生点', x: 0, y: 0, w: 32, h: 32, anchorX: 16, anchorY: 32, durationMs: 0, direction: 'down' },
      { id: 'frame_sprite_npc', name: '角色', x: 32, y: 0, w: 32, h: 32, anchorX: 16, anchorY: 32, durationMs: 0, direction: 'down' }
    ]
  }

  cachedBuiltinAtlases = Object.freeze({
    terrainAsset,
    terrainPng,
    terrainHash,
    spriteAsset,
    spritePng,
    spriteHash
  })
  return cachedBuiltinAtlases
}

function validateV1Input(v1) {
  const issues = []
  const add = (path, reason) => issues.push({ path, reason })
  if (!v1 || typeof v1 !== 'object' || Array.isArray(v1)) {
    add('$', 'input_must_be_object')
    return issues
  }
  if ('worldId' in v1 || 'skinPack' in v1 || ('maps' in v1 && v1.format !== 1)) {
    add('format', 'legacy_worldpack_not_supported_by_migrateV1')
    return issues
  }
  if (v1.format !== 1) {
    add('format', 'expected_format_1')
    return issues
  }
  for (const field of ['name', 'actor', 'line']) {
    if (typeof v1[field] !== 'string' || !v1[field].trim() || v1[field].length > 500) {
      add(field, 'invalid_string')
    }
  }
  if (!Array.isArray(v1.tiles)) {
    add('tiles', 'expected_array')
  } else {
    if (v1.tiles.length > 256) add('tiles', 'too_many_tiles')
    v1.tiles.forEach((t, i) => {
      if (typeof t !== 'string' || !DATA_URL_PNG_RE.test(t)) add(`tiles[${i}]`, 'invalid_png_data_url')
    })
  }
  const tileCount = Array.isArray(v1.tiles) ? v1.tiles.length : 0
  if (!Array.isArray(v1.cells)) {
    add('cells', 'expected_array')
  } else if (v1.cells.length !== W * H) {
    add('cells', 'cells_length_mismatch')
  } else {
    for (let i = 0; i < v1.cells.length; i++) {
      const c = v1.cells[i]
      const ok = Number.isInteger(c) && ((c >= 0 && c < 6) || (c >= 8 && c < 8 + tileCount))
      if (!ok) add(`cells[${i}]`, 'invalid_tile_index')
    }
  }
  const cellWalkable = i => {
    if (!Array.isArray(v1.cells) || !Number.isInteger(i) || i < 0 || i >= v1.cells.length) return false
    const c = v1.cells[i]
    return c >= 8 || c === 0 || c === 1 || c === 4 || c === 5
  }
  if (!Number.isInteger(v1.start) || v1.start < 0 || v1.start >= W * H) add('start', 'index_out_of_bounds')
  else if (Array.isArray(v1.cells) && v1.cells.length === W * H && !cellWalkable(v1.start)) add('start', 'not_walkable')

  if (!Number.isInteger(v1.npc) || v1.npc < 0 || v1.npc >= W * H) add('npc', 'index_out_of_bounds')
  else if (Array.isArray(v1.cells) && v1.cells.length === W * H && !cellWalkable(v1.npc)) add('npc', 'not_walkable')

  if (Number.isInteger(v1.start) && Number.isInteger(v1.npc) && v1.start === v1.npc) {
    add('npc', 'overlaps_start')
  }
  return issues
}

export function migrateV1(v1Input) {
  const inputIssues = validateV1Input(v1Input)
  if (inputIssues.length) {
    return { ok: false, document: null, objects: new Map(), meta: null, issues: inputIssues }
  }

  // Snapshot original JSON strictly read-only without mutating v1Input
  const originalJsonText = JSON.stringify(v1Input)
  const originalSnapshot = JSON.parse(originalJsonText)
  const sourceJsonHash = sha256Hex(originalJsonText)

  const builtin = getBuiltinV1Atlases()
  const objects = new Map()
  objects.set(builtin.terrainHash, builtin.terrainPng)
  objects.set(builtin.spriteHash, builtin.spritePng)

  const assets = [
    structuredClone(builtin.terrainAsset),
    structuredClone(builtin.spriteAsset)
  ]

  // Convert custom tiles (8 + i) into independent assets; deduplicate binary object bytes by SHA-256
  const customAssetIds = []
  const tileDecodeIssues = []
  for (let i = 0; i < originalSnapshot.tiles.length; i++) {
    const match = DATA_URL_PNG_RE.exec(originalSnapshot.tiles[i])
    const pngBytes = decodeBase64ToBytes(match[1])
    const dims = parsePngDimensions(pngBytes)
    if (!dims) {
      tileDecodeIssues.push({ path: `tiles[${i}]`, reason: 'invalid_png_header' })
      continue
    }
    const hash = sha256Hex(pngBytes)
    if (!objects.has(hash)) objects.set(hash, pngBytes)
    const assetId = `asset_v1_custom_${i}_${hash.slice(0, 8)}`
    customAssetIds.push(assetId)
    assets.push({
      id: assetId,
      name: `自定义图块 ${i + 8}`,
      kind: 'tile',
      source: `v1-inline://tiles/${i}`,
      sourceHash: hash,
      currentHash: hash,
      width: dims.width,
      height: dims.height,
      tags: ['migrated-v1', 'custom-tile'],
      frames: [
        {
          id: 'frame_0',
          x: 0,
          y: 0,
          w: dims.width,
          h: dims.height,
          anchorX: 0,
          anchorY: 0,
          durationMs: 0,
          direction: null
        }
      ]
    })
  }
  if (tileDecodeIssues.length) {
    return { ok: false, document: null, objects: new Map(), meta: null, issues: tileDecodeIssues }
  }

  const cells = originalSnapshot.cells.map(n => {
    if (n < 6) {
      return {
        assetId: BUILTIN_TERRAIN_ASSET_ID,
        frameId: `frame_terrain_${n}`,
        h: false,
        v: false,
        d: false
      }
    }
    return {
      assetId: customAssetIds[n - 8],
      frameId: 'frame_0',
      h: false,
      v: false,
      d: false
    }
  })

  const collision = originalSnapshot.cells.map(n => (n === 2 || n === 3 ? 1 : 0))

  const characterId = 'char_v1_npc_1'
  const mapId = 'map_v1_main'
  const startX = originalSnapshot.start % W
  const startY = Math.floor(originalSnapshot.start / W)
  const npcX = originalSnapshot.npc % W
  const npcY = Math.floor(originalSnapshot.npc / W)

  const document = {
    format: DOCUMENT_FORMAT_V2,
    name: originalSnapshot.name,
    assets,
    maps: [
      {
        id: mapId,
        name: originalSnapshot.name,
        width: W,
        height: H,
        tileWidth: 32,
        tileHeight: 32,
        layers: [
          {
            id: 'layer_ground',
            name: '地面',
            visible: true,
            locked: false,
            cells
          }
        ],
        collision,
        objects: [
          {
            id: 'obj_spawn',
            kind: 'spawn',
            x: startX,
            y: startY,
            spriteAssetId: BUILTIN_SPRITE_ASSET_ID,
            spriteFrameId: 'frame_sprite_player'
          },
          {
            id: 'obj_npc_1',
            kind: 'npc',
            characterId,
            x: npcX,
            y: npcY,
            spriteAssetId: BUILTIN_SPRITE_ASSET_ID,
            spriteFrameId: 'frame_sprite_npc'
          }
        ]
      }
    ],
    characters: [
      {
        id: characterId,
        name: originalSnapshot.actor,
        greetings: [originalSnapshot.line],
        spriteId: BUILTIN_SPRITE_ASSET_ID,
        extensions: {
          legacyV1Dialogue: originalSnapshot.line
        }
      }
    ],
    events: [],
    sources: [],
    activities: [],
    extensions: {
      legacyV1: {
        sourceFormat: 1,
        sourceJsonHash,
        original: originalSnapshot
      }
    }
  }

  const check = validateDocument(document)
  if (!check.ok) {
    return { ok: false, document: null, objects: new Map(), meta: null, issues: check.issues }
  }

  return {
    ok: true,
    document,
    objects,
    meta: {
      sourceFormat: 1,
      sourceJsonHash,
      envelopeSeparated: true
    },
    issues: []
  }
}
