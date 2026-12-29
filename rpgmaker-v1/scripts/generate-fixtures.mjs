/**
 * Standalone deterministic fixture generator for B03 (F0-F8).
 * Intentionally imports ONLY Node built-ins (no app/model/server/decoder/exporter code)
 * so expected values are computed independently of the code under test.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const fixturesDir = path.join(root, 'tests', 'fixtures')

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true })
}

function writeFile(relPath, content) {
  const full = path.join(fixturesDir, relPath)
  ensureDir(path.dirname(full))
  fs.writeFileSync(full, content)
  return full
}

function writeJson(relPath, obj) {
  const text = JSON.stringify(obj, null, 2) + '\n'
  writeFile(relPath, Buffer.from(text, 'utf8'))
  return Buffer.from(text, 'utf8')
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

// Pure-Node RGBA8 PNG encoder (filter=None, bitDepth=8, colorType=6)
const crcTable = new Uint32Array(256)
for (let n = 0; n < 256; n++) {
  let c = n
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
  crcTable[n] = c >>> 0
}
function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const tag = Buffer.from(type, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0)
  return Buffer.concat([len, tag, data, crc])
}
function encodeRgbaPng(width, height, rgba) {
  if (rgba.length !== width * height * 4) throw new Error('RGBA length mismatch')
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  const raw = Buffer.alloc(height * (1 + width * 4))
  for (let y = 0; y < height; y++) {
    const row = y * (1 + width * 4)
    raw[row] = 0
    Buffer.from(rgba.buffer, rgba.byteOffset + y * width * 4, width * 4).copy(raw, row + 1)
  }
  const idat = zlib.deflateSync(raw, { level: 9 })
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))])
}

function makeSolidRgba(w, h, color, overrides = []) {
  const buf = new Uint8Array(w * h * 4)
  for (let i = 0; i < w * h; i++) {
    buf[i * 4] = color[0]
    buf[i * 4 + 1] = color[1]
    buf[i * 4 + 2] = color[2]
    buf[i * 4 + 3] = color[3]
  }
  for (const [x, y, c] of overrides) {
    const o = (y * w + x) * 4
    buf[o] = c[0]; buf[o + 1] = c[1]; buf[o + 2] = c[2]; buf[o + 3] = c[3]
  }
  return buf
}

// ---------- F0: Prototype & Fault Samples ----------
function buildF0() {
  const W = 20, H = 14
  const treeSet = new Set([49, 50, 57, 69, 97, 116, 161, 181, 190, 197, 218, 248, 249, 256])
  const cells = Array.from({ length: W * H }, (_, i) => {
    const x = i % W, y = Math.floor(i / W)
    const river = 4 + Math.round(Math.sin(y * 0.5))
    if (Math.abs(x - river) <= 1) return y === 7 ? 4 : 2
    if (y === 7 || (x === 12 && y > 3)) return 1
    if (!x || !y || x === 19 || y === 13 || treeSet.has(i)) return 3
    return (i * 17 % 23 < 3) ? 5 : 0
  })

  const v1Demo = {
    format: 1,
    tiles: [],
    name: '苇岸渡口',
    cells,
    start: 148,
    npc: 152,
    actor: '岚',
    line: '过了木桥，沿河往北走。萤火虫亮起的地方就是渡口。'
  }
  const tinyPngDataUrl = 'data:image/png;base64,' + encodeRgbaPng(1, 1, new Uint8Array([255, 172, 88, 255])).toString('base64')
  const v1WithCustom8 = {
    ...v1Demo,
    tiles: [tinyPngDataUrl],
    cells: [8, ...cells.slice(1)]
  }
  const faultShortCells = {
    ...v1Demo,
    cells: cells.slice(0, 279)
  }

  writeJson('F0_prototype/v1-demo-ferry.json', v1Demo)
  writeJson('F0_prototype/v1-with-custom8.json', v1WithCustom8)
  writeJson('F0_prototype/fault-short-cells.json', faultShortCells)
  writeFile('F0_prototype/fault-corrupt-v2.json', Buffer.from('{"format":1,"name":"损坏版本","cells":[3,3', 'utf8'))
  writeJson('F0_prototype/expected.json', {
    width: 20,
    height: 14,
    cellCount: 280,
    demoCell0: 3,
    demoHasTile0: cells.includes(0),
    demoHasTile5: cells.includes(5),
    custom8Cell0: 8,
    start: 148,
    npc: 152,
    conflictStatus: 409,
    shortCellsLength: 279
  })
}

// ---------- F1: Assets (Same-name, Same-content, Sanitization collision, Faults) ----------
function buildF1() {
  const redGrass = encodeRgbaPng(16, 16, makeSolidRgba(16, 16, [80, 160, 70, 255], [[0, 0, [255, 0, 0, 255]]]))
  const blueGrass = encodeRgbaPng(16, 16, makeSolidRgba(16, 16, [80, 160, 70, 255], [[0, 0, [0, 0, 255, 255]]]))
  const stone = encodeRgbaPng(16, 16, makeSolidRgba(16, 16, [128, 128, 128, 255], [[0, 0, [96, 96, 96, 255]]]))
  const yellowGrassPunct = encodeRgbaPng(16, 16, makeSolidRgba(16, 16, [80, 160, 70, 255], [[0, 0, [255, 255, 0, 255]]]))
  const truncatedPng = redGrass.subarray(0, 20)
  const fakePng = Buffer.from('THIS_IS_TEXT_NOT_PNG', 'utf8')

  writeFile('F1_assets/dir_a/草地.png', redGrass)
  writeFile('F1_assets/dir_b/草地.png', blueGrass)
  writeFile('F1_assets/dir_a/石头.png', stone)
  writeFile('F1_assets/dir_b/石头副本.png', stone)
  writeFile('F1_assets/dir_a/草地!.png', yellowGrassPunct)
  writeFile('F1_assets/fault_truncated.png', truncatedPng)
  writeFile('F1_assets/fault_fake.png', fakePng)

  writeJson('F1_assets/expected.json', {
    validFiles: [
      { path: 'dir_a/草地.png', width: 16, height: 16, topLeftRgba: [255, 0, 0, 255], sha256: sha256(redGrass), size: redGrass.length },
      { path: 'dir_b/草地.png', width: 16, height: 16, topLeftRgba: [0, 0, 255, 255], sha256: sha256(blueGrass), size: blueGrass.length },
      { path: 'dir_a/石头.png', width: 16, height: 16, topLeftRgba: [96, 96, 96, 255], sha256: sha256(stone), size: stone.length },
      { path: 'dir_b/石头副本.png', width: 16, height: 16, topLeftRgba: [96, 96, 96, 255], sha256: sha256(stone), size: stone.length },
      { path: 'dir_a/草地!.png', width: 16, height: 16, topLeftRgba: [255, 255, 0, 255], sha256: sha256(yellowGrassPunct), size: yellowGrassPunct.length }
    ],
    faultFiles: [
      { path: 'fault_truncated.png', reason: 'truncated_png', size: truncatedPng.length },
      { path: 'fault_fake.png', reason: 'invalid_png_signature', size: fakePng.length }
    ],
    sameNameDifferentPixels: ['dir_a/草地.png', 'dir_b/草地.png'],
    sameContentDifferentName: ['dir_a/石头.png', 'dir_b/石头副本.png']
  })
}

// ---------- F2: Atlas Slicing (37x23 & 38x23, cell 10x9, margins L2 R1 T1 B2, spacing 2x2) ----------
function buildF2() {
  const borderColor = [255, 0, 255, 255]
  const cellColors = [
    [220, 40, 40, 255],   // 0
    [0, 0, 0, 0],         // 1 (full transparent!)
    [40, 80, 220, 255],   // 2
    [230, 210, 40, 255],  // 3
    [40, 200, 210, 255],  // 4
    [50, 190, 90, 255]    // 5
  ]
  const xStarts = [2, 14, 26]
  const yStarts = [1, 12]
  const cellW = 10, cellH = 9

  function buildAtlas(width, height) {
    const rgba = makeSolidRgba(width, height, borderColor)
    let idx = 0
    for (const sy of yStarts) {
      for (const sx of xStarts) {
        const c = cellColors[idx++]
        for (let dy = 0; dy < cellH; dy++) {
          for (let dx = 0; dx < cellW; dx++) {
            const o = ((sy + dy) * width + (sx + dx)) * 4
            rgba[o] = c[0]; rgba[o + 1] = c[1]; rgba[o + 2] = c[2]; rgba[o + 3] = c[3]
          }
        }
      }
    }
    return encodeRgbaPng(width, height, rgba)
  }

  const atlas37 = buildAtlas(37, 23)
  const atlas38 = buildAtlas(38, 23)
  writeFile('F2_atlas/atlas_37x23.png', atlas37)
  writeFile('F2_atlas/atlas_38x23_remainder.png', atlas38)

  const frames = []
  for (let row = 0; row < 2; row++) {
    for (let col = 0; col < 3; col++) {
      const index = row * 3 + col
      frames.push({
        index,
        col,
        row,
        x: xStarts[col],
        y: yStarts[row],
        w: cellW,
        h: cellH,
        endXInclusive: xStarts[col] + cellW - 1,
        endYInclusive: yStarts[row] + cellH - 1,
        transparent: index === 1,
        rgba: cellColors[index]
      })
    }
  }

  writeJson('F2_atlas/expected.json', {
    atlas37x23: {
      width: 37,
      height: 23,
      sha256: sha256(atlas37),
      margins: { left: 2, right: 1, top: 1, bottom: 2 },
      spacing: { x: 2, y: 2 },
      cell: { w: 10, h: 9 },
      effectiveWidth: 34,
      effectiveHeight: 20,
      cols: 3,
      rows: 2,
      xStarts,
      yStarts,
      lastCellBoundsInclusive: { x0: 26, x1: 35, y0: 12, y1: 20 },
      transparentIndices: [1],
      thirdCellIndex: 2,
      lastTwoColsSelection: [1, 2, 4, 5],
      forbiddenBleedRgba: borderColor,
      frames
    },
    atlas38x23: {
      width: 38,
      height: 23,
      sha256: sha256(atlas38),
      remainderX: 1,
      remainderY: 0
    }
  })
}

// ---------- F3: Pixel Transform, Boundary BG Removal, Multi-frame Walk Sheet ----------
function buildF3() {
  const A = [255, 0, 0, 255]
  const B = [0, 255, 0, 255]
  const C = [0, 0, 255, 255]
  const D = [255, 255, 0, 255]
  const E = [160, 60, 200, 128]
  const F = [0, 0, 0, 0]
  const asymRgba = new Uint8Array([...A, ...B, ...C, ...D, ...E, ...F])
  const asymPng = encodeRgbaPng(3, 2, asymRgba)
  writeFile('F3_pixel/asym_3x2.png', asymPng)

  // 7x7 white background, closed 3x3 black box around white center (3,3)
  const white = [255, 255, 255, 255]
  const black = [0, 0, 0, 255]
  const boxOverrides = []
  for (let y = 2; y <= 4; y++) {
    for (let x = 2; x <= 4; x++) {
      if (x === 3 && y === 3) continue
      boxOverrides.push([x, y, black])
    }
  }
  const bg7x7Png = encodeRgbaPng(7, 7, makeSolidRgba(7, 7, white, boxOverrides))
  writeFile('F3_pixel/bg_remove_7x7.png', bg7x7Png)

  // 4 rows x 3 cols, each frame 16x24 => 48x96; row 0 col 1 fully transparent
  const sheetW = 48, sheetH = 96
  const sheetRgba = new Uint8Array(sheetW * sheetH * 4)
  const dirs = ['down', 'left', 'right', 'up']
  const durationsMs = [80, 120, 200]
  const walkFrames = []
  for (let row = 0; row < 4; row++) {
    for (let col = 0; col < 3; col++) {
      const transparent = row === 0 && col === 1
      const c = transparent ? [0, 0, 0, 0] : [50 + row * 50, 70 + col * 60, 180 - row * 30, 255]
      for (let dy = 0; dy < 24; dy++) {
        for (let dx = 0; dx < 16; dx++) {
          const o = ((row * 24 + dy) * sheetW + (col * 16 + dx)) * 4
          sheetRgba[o] = c[0]; sheetRgba[o + 1] = c[1]; sheetRgba[o + 2] = c[2]; sheetRgba[o + 3] = c[3]
        }
      }
      walkFrames.push({
        id: `walk_${dirs[row]}_${col}`,
        direction: dirs[row],
        col,
        row,
        x: col * 16,
        y: row * 24,
        w: 16,
        h: 24,
        durationMs: durationsMs[col],
        transparent
      })
    }
  }
  const walkPng = encodeRgbaPng(sheetW, sheetH, sheetRgba)
  writeFile('F3_pixel/walk_sheet_48x96.png', walkPng)

  writeJson('F3_pixel/expected.json', {
    asym3x2: {
      width: 3,
      height: 2,
      sha256: sha256(asymPng),
      originalRows: [[A, B, C], [D, E, F]],
      rotatedCw90: { width: 2, height: 3, rows: [[D, A], [E, B], [F, C]] }
    },
    bgRemove7x7: {
      width: 7,
      height: 7,
      sha256: sha256(bg7x7Png),
      afterBoundaryFloodFill: {
        corner00Rgba: [0, 0, 0, 0],
        border22Rgba: black,
        center33Rgba: white
      }
    },
    walkSheet: {
      width: sheetW,
      height: sheetH,
      sha256: sha256(walkPng),
      rows: 4,
      cols: 3,
      frameWidth: 16,
      frameHeight: 24,
      directions: dirs,
      durationsMs,
      transparentFrameId: 'walk_down_1',
      frames: walkFrames
    }
  })
}

// ---------- F4: Multi-map, Width 5 & 129, Two-layer Ferry & Indoor + Doors ----------
function buildF4() {
  function makeRowMarkedMap(id, name, width, height) {
    const cells = Array(width * height).fill(null)
    for (let y = 0; y < height; y++) {
      const rowStart = y * width
      cells[rowStart] = { assetId: 'asset_f2', frameId: y === 0 ? 'frame_0' : `frame_${y % 6}`, h: false, v: false, d: false }
      cells[rowStart + width - 1] = { assetId: 'asset_f2', frameId: `frame_${(y + 2) % 6}`, h: false, v: false, d: false }
    }
    return {
      id,
      name,
      width,
      height,
      tileWidth: 16,
      tileHeight: 16,
      layers: [
        { id: `${id}_ground`, name: '地面', visible: true, locked: false, cells }
      ],
      collision: Array(width * height).fill(null),
      objects: []
    }
  }

  const narrow5x6 = makeRowMarkedMap('map_narrow_5x6', '窄图测试', 5, 6)
  const wide129x6 = makeRowMarkedMap('map_wide_129x6', '宽图129测试', 129, 6)

  const ferryGround = Array(6 * 5).fill({ assetId: 'asset_f1_red', frameId: 'frame_0', h: false, v: false, d: false })
  const ferryDecor = Array(6 * 5).fill(null)
  ferryDecor[2 * 6 + 3] = { assetId: 'asset_f2', frameId: 'frame_2', h: false, v: false, d: false }
  const ferryCollision = Array(6 * 5).fill(0)
  ferryCollision[0] = 1 // blocked cell at (0,0)

  const indoorGround = Array(4 * 4).fill({ assetId: 'asset_f1_stone', frameId: 'frame_0', h: false, v: false, d: false })
  const indoorDecor = Array(4 * 4).fill(null)
  indoorDecor[1 * 4 + 2] = { assetId: 'asset_f2', frameId: 'frame_3', h: false, v: false, d: false }
  const indoorCollision = Array(4 * 4).fill(0)
  indoorCollision[0] = 1 // blocked cell at (0,0)

  const mapFerry = {
    id: 'map_ferry',
    name: '渡口',
    width: 6,
    height: 5,
    tileWidth: 16,
    tileHeight: 16,
    layers: [
      { id: 'ferry_ground', name: '地面', visible: true, locked: false, cells: ferryGround },
      { id: 'ferry_decor', name: '装饰', visible: true, locked: false, cells: ferryDecor }
    ],
    collision: ferryCollision,
    objects: [
      { id: 'spawn_ferry', kind: 'spawn', x: 2, y: 2 },
      { id: 'door_to_indoor', kind: 'door', x: 3, y: 2, targetMapId: 'map_indoor', targetX: 1, targetY: 1, facing: 'up' }
    ]
  }
  const mapIndoor = {
    id: 'map_indoor',
    name: '渡口室内',
    width: 4,
    height: 4,
    tileWidth: 16,
    tileHeight: 16,
    layers: [
      { id: 'indoor_ground', name: '地面', visible: true, locked: false, cells: indoorGround },
      { id: 'indoor_decor', name: '装饰', visible: true, locked: false, cells: indoorDecor }
    ],
    collision: indoorCollision,
    objects: [
      { id: 'door_to_ferry', kind: 'door', x: 1, y: 1, targetMapId: 'map_ferry', targetX: 2, targetY: 2, facing: 'down' }
    ]
  }

  const faultDoors = [
    { id: 'fault_door_blocked', kind: 'door', x: 1, y: 2, targetMapId: 'map_indoor', targetX: 0, targetY: 0, expectedIssue: 'target_blocked' },
    { id: 'fault_door_oob', kind: 'door', x: 1, y: 3, targetMapId: 'map_indoor', targetX: 9, targetY: 9, expectedIssue: 'target_out_of_bounds' },
    { id: 'fault_door_missing_map', kind: 'door', x: 1, y: 4, targetMapId: 'map_nonexistent', targetX: 1, targetY: 1, expectedIssue: 'target_map_missing' }
  ]

  writeJson('F4_maps/maps_fixture.json', {
    narrow5x6,
    wide129x6,
    linkedMaps: [mapFerry, mapIndoor],
    faultDoors
  })

  writeJson('F4_maps/expected.json', {
    narrow5x6: { width: 5, height: 6, cellCount: 30, row1FirstIndex: 5, middleCellSampleIndex: 2, hasFrame0At0: true },
    wide129x6: { width: 129, height: 6, cellCount: 774, row1FirstIndex: 129, middleCellSampleIndex: 64, hasFrame0At0: true },
    linkedMapsCount: 2,
    layersPerLinkedMap: 2,
    roundTrip: {
      ferryDoorAt: { x: 3, y: 2 },
      arrivesIndoorAt: { mapId: 'map_indoor', x: 1, y: 1 },
      returnArrivesFerryAt: { mapId: 'map_ferry', x: 2, y: 2 }
    },
    faultDoorCount: 3
  })
}

// ---------- F5: Tiled Orthogonal Multi-tileset + Unsigned 32-bit Flips + Faults ----------
function buildF5() {
  const H_FLAG = 0x80000000
  const V_FLAG = 0x40000000
  const D_FLAG = 0x20000000
  // 8 combinations of (h, v, d) applied to gid=1
  const flipCombos = [
    { h: false, v: false, d: false },
    { h: true,  v: false, d: false }, // 2147483649
    { h: false, v: true,  d: false },
    { h: false, v: false, d: true  },
    { h: true,  v: true,  d: false },
    { h: true,  v: false, d: true  },
    { h: false, v: true,  d: true  },
    { h: true,  v: true,  d: true  }
  ].map(c => ({
    ...c,
    rawGid: ((1) | (c.h ? H_FLAG : 0) | (c.v ? V_FLAG : 0) | (c.d ? D_FLAG : 0)) >>> 0,
    gid: 1,
    tileset: 'tileset_a',
    localId: 0
  }))

  // 4x3 = 12 cells: [0, 1, 101, 102, ...all 8 flip combos of gid 1]
  const layerData = [0, 1, 101, 102, ...flipCombos.map(c => c.rawGid)]

  const tmj = {
    compressionlevel: -1,
    height: 3,
    infinite: false,
    layers: [
      {
        id: 1,
        name: 'Ground',
        type: 'tilelayer',
        visible: true,
        opacity: 1,
        x: 0,
        y: 0,
        width: 4,
        height: 3,
        data: layerData
      },
      {
        id: 2,
        name: 'Objects',
        type: 'objectgroup',
        visible: true,
        opacity: 1,
        x: 0,
        y: 0,
        objects: [
          { id: 10, name: 'spawn_point', type: 'spawn', x: 32, y: 16, width: 16, height: 16 }
        ]
      }
    ],
    orientation: 'orthogonal',
    renderorder: 'right-down',
    tileheight: 16,
    tilewidth: 16,
    tilesets: [
      { firstgid: 1, source: 'tileset_a.tsj' },
      { firstgid: 101, source: 'tileset_b.tsj' }
    ],
    type: 'map',
    version: '1.10',
    width: 4
  }

  writeJson('F5_tiled/ortho_two_tilesets.tmj', tmj)
  writeJson('F5_tiled/tileset_a.tsj', {
    columns: 2,
    image: '../F1_assets/dir_a/草地.png',
    imageheight: 16,
    imagewidth: 16,
    margin: 0,
    name: 'tileset_a',
    spacing: 0,
    tilecount: 4,
    tileheight: 8,
    tilewidth: 8,
    type: 'tileset'
  })
  writeJson('F5_tiled/tileset_b.tsj', {
    columns: 2,
    image: '../F1_assets/dir_b/草地.png',
    imageheight: 16,
    imagewidth: 16,
    margin: 0,
    name: 'tileset_b',
    spacing: 0,
    tilecount: 4,
    tileheight: 8,
    tilewidth: 8,
    type: 'tileset'
  })

  writeJson('F5_tiled/fault_empty.tmj', {})
  writeJson('F5_tiled/fault_short_data.tmj', { ...tmj, layers: [{ ...tmj.layers[0], data: layerData.slice(0, 11) }] })
  writeJson('F5_tiled/fault_missing_tsj.tmj', { ...tmj, tilesets: [{ firstgid: 1, source: 'does_not_exist.tsj' }] })
  writeJson('F5_tiled/fault_unknown_encoding.tmj', {
    ...tmj,
    layers: [{ ...tmj.layers[0], encoding: 'base64', compression: 'zstd', data: 'KLUv/QBYAAA=' }]
  })

  writeJson('F5_tiled/expected.json', {
    width: 4,
    height: 3,
    tilesetFirstGids: [1, 101],
    horizontalFlipRawGid: 2147483649,
    cells: [
      { index: 0, rawGid: 0, empty: true },
      { index: 1, rawGid: 1, tileset: 'tileset_a', localId: 0, h: false, v: false, d: false },
      { index: 2, rawGid: 101, tileset: 'tileset_b', localId: 0, h: false, v: false, d: false },
      { index: 3, rawGid: 102, tileset: 'tileset_b', localId: 1, h: false, v: false, d: false },
      ...flipCombos.map((c, idx) => ({ index: idx + 4, ...c }))
    ],
    faults: [
      'fault_empty.tmj',
      'fault_short_data.tmj',
      'fault_missing_tsj.tmj',
      'fault_unknown_encoding.tmj'
    ]
  })
}

// ---------- F6: XNB Texture2D, Raw tBIN10, XNB-wrapped tBIN, Faults, Season Conflict ----------
function encodeTbinString(str) {
  const bytes = Buffer.from(str, 'utf8')
  const len = Buffer.alloc(4)
  len.writeInt32LE(bytes.length, 0)
  return Buffer.concat([len, bytes])
}
function encodeI32(n) {
  const b = Buffer.alloc(4)
  b.writeInt32LE(n, 0)
  return b
}
function encode7BitInt(n) {
  const out = []
  let v = n >>> 0
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80)
    v >>>= 7
  }
  out.push(v)
  return Buffer.from(out)
}

function buildMinimalTbin10() {
  // Hand-encoded tBIN10 map: 3x3, 1 tilesheet 'spring_outdoorsTileSheet', 1 layer 'Back'
  // Tile (0,0) = static sheet 0 index 0; Tile (1,0) = static sheet 0 index 1; rest empty
  const parts = []
  parts.push(Buffer.from('tBIN10', 'ascii'))
  parts.push(encodeTbinString('SampleFerryMap')) // map id
  parts.push(encodeTbinString('B03 hand-crafted tBIN10 sample')) // description
  parts.push(encodeI32(0)) // map properties count = 0

  // TileSheets count = 1
  parts.push(encodeI32(1))
  parts.push(encodeTbinString('outdoors')) // sheet id
  parts.push(encodeTbinString('Spring outdoors')) // description
  parts.push(encodeTbinString('spring_outdoorsTileSheet')) // imageSource
  parts.push(encodeI32(4), encodeI32(4)) // sheet size (tiles)
  parts.push(encodeI32(16), encodeI32(16)) // tile size (px)
  parts.push(encodeI32(0), encodeI32(0)) // margin
  parts.push(encodeI32(0), encodeI32(0)) // spacing
  parts.push(encodeI32(0)) // sheet properties count = 0

  // Layers count = 1
  parts.push(encodeI32(1))
  parts.push(encodeTbinString('Back')) // layer id
  parts.push(Buffer.from([1])) // visible = true
  parts.push(encodeTbinString('Ground layer')) // description
  parts.push(encodeI32(3), encodeI32(3)) // width=3, height=3
  parts.push(encodeI32(16), encodeI32(16)) // tileWidth=16, tileHeight=16
  parts.push(encodeI32(0)) // layer properties count = 0

  // Row 0: S(tile 0, blendMode 0), S(tile 1, blendMode 0), N(1)
  parts.push(Buffer.from('T', 'ascii'), encodeTbinString('outdoors')) // select active tilesheet
  parts.push(Buffer.from('S', 'ascii'), encodeI32(0), Buffer.from([0]), encodeI32(0)) // static tileIndex=0, blendMode=0, props=0
  parts.push(Buffer.from('S', 'ascii'), encodeI32(1), Buffer.from([0]), encodeI32(0)) // static tileIndex=1, blendMode=0, props=0
  parts.push(Buffer.from('N', 'ascii'), encodeI32(1)) // 1 null tile
  // Row 1: N(3)
  parts.push(Buffer.from('N', 'ascii'), encodeI32(3))
  // Row 2: N(3)
  parts.push(Buffer.from('N', 'ascii'), encodeI32(3))

  return Buffer.concat(parts)
}

function wrapUncompressedXnb(readerName, payloadBuffer) {
  const readerBuf = Buffer.from(readerName, 'utf8')
  const headerAndContent = Buffer.concat([
    Buffer.from('XNBw', 'ascii'),
    Buffer.from([5, 0]), // format v5, flags=0 (uncompressed)
    Buffer.alloc(4), // total size placeholder at offset 6
    encode7BitInt(1), // 1 type reader
    encode7BitInt(readerBuf.length),
    readerBuf,
    encodeI32(0), // reader version 0
    encode7BitInt(0), // shared resources 0
    encode7BitInt(1), // primary asset uses reader #1
    payloadBuffer
  ])
  headerAndContent.writeUInt32LE(headerAndContent.length, 6)
  return headerAndContent
}

function buildF6() {
  // 5x5 Texture2D XNB with distinct corners + valid XNA premultiplied semi-transparent center
  // Straight center [180, 90, 240, 170] -> premultiplied (170/255 = 2/3 exact) => [120, 60, 160, 170]
  const w = 5, h = 5
  const rgba = makeSolidRgba(w, h, [20, 30, 40, 255], [
    [0, 0, [255, 0, 0, 255]],     // top-left red
    [4, 0, [0, 255, 0, 255]],     // top-right green
    [0, 4, [0, 0, 255, 255]],     // bottom-left blue
    [4, 4, [0, 0, 0, 0]],         // bottom-right transparent
    [2, 2, [120, 60, 160, 170]]   // center premultiplied RGBA
  ])
  const texPayload = Buffer.concat([
    Buffer.from(new Uint32Array([0, w, h, 1, rgba.length]).buffer),
    Buffer.from(rgba)
  ])
  const texXnb = wrapUncompressedXnb('Microsoft.Xna.Framework.Content.Texture2DReader', texPayload)
  writeFile('F6_convert/texture_corners_5x5.xnb', texXnb)

  const rawTbin = buildMinimalTbin10()
  writeFile('F6_convert/sample_map.tbin', rawTbin)

  const tbinPayload = Buffer.concat([encodeI32(rawTbin.length), rawTbin])
  const wrappedTbinXnb = wrapUncompressedXnb('xTile.Pipeline.TideReader', tbinPayload)
  writeFile('F6_convert/sample_map_wrapped.xnb', wrappedTbinXnb)

  const truncatedXnb = texXnb.subarray(0, 18)
  writeFile('F6_convert/fault_truncated.xnb', truncatedXnb)

  const unknownReaderXnb = wrapUncompressedXnb('Example.UnknownCustomReader', Buffer.from([1, 2, 3, 4]))
  writeFile('F6_convert/fault_unknown_reader.xnb', unknownReaderXnb)

  const springPng = encodeRgbaPng(16, 16, makeSolidRgba(16, 16, [110, 200, 90, 255]))
  const summerPng = encodeRgbaPng(16, 16, makeSolidRgba(16, 16, [220, 180, 60, 255]))
  writeFile('F6_convert/season_conflict/spring/outdoors.png', springPng)
  writeFile('F6_convert/season_conflict/summer/outdoors.png', summerPng)

  writeJson('F6_convert/expected.json', {
    texture5x5: {
      width: 5,
      height: 5,
      compression: 'uncompressed',
      surfaceFormat: 'Color(PremultipliedRGBA8)',
      sha256: sha256(texXnb),
      rawPremultipliedCenter: [120, 60, 160, 170],
      pixels: {
        topLeft: [255, 0, 0, 255],
        topRight: [0, 255, 0, 255],
        bottomLeft: [0, 0, 255, 255],
        bottomRight: [0, 0, 0, 0],
        center: [180, 90, 240, 170]
      }
    },
    tbinMap: {
      id: 'SampleFerryMap',
      width: 3,
      height: 3,
      tileWidth: 16,
      tileHeight: 16,
      tileSheetImageSource: 'spring_outdoorsTileSheet',
      layerId: 'Back',
      staticTiles: [
        { x: 0, y: 0, tileIndex: 0 },
        { x: 1, y: 0, tileIndex: 1 }
      ],
      rawTbinSha256: sha256(rawTbin),
      wrappedXnbSha256: sha256(wrappedTbinXnb)
    },
    seasonConflict: {
      springSha256: sha256(springPng),
      summerSha256: sha256(summerPng)
    },
    faults: [
      { path: 'fault_truncated.xnb', reason: 'truncated_xnb' },
      { path: 'fault_unknown_reader.xnb', reason: 'unsupported_reader' }
    ],
    unverifiedRealCompressionSamples: ['LZX', 'LZ4', 'DXT1', 'DXT3', 'DXT5']
  })
}

// ---------- F7: Narrative Text (CRLF, Emoji, Two 林舟, Conflict, 3 Events, Exact UTF-16 Markers) ----------
function buildF7() {
  const intro = [
    '# 第一章 渡口旧闻 ⛴️',
    '渡口的林舟，乳名阿舟，是摆渡人。北镇另有一位同名的林舟，是药师。🌿',
    '',
    '# 第二章 相遇与别离',
    '三月初，阿舟在渡口遇见药师。次日，两人分别。数年后，药师独自返回。',
    '',
    '# 附录 异闻录',
    '另有残卷记载：北镇林舟实为铁匠，并非药师。',
    ''
  ].join('\r\n')

  function padToUtf16(current, targetOffset) {
    const unit = '江面雾气渐散，木桨轻点河水。\r\n'
    let s = current
    while (s.length + unit.length <= targetOffset) s += unit
    const rem = targetOffset - s.length
    if (rem > 0) s += '水'.repeat(rem)
    return s
  }

  let text = intro
  text = padToUtf16(text, 12000)
  const m12000 = '[[MARK_12000]]'
  const m12000Start = text.length
  text += m12000 + '\r\n'

  text = padToUtf16(text, 14000)
  const m14000 = '[[MARK_14000]]'
  const m14000Start = text.length
  text += m14000 + '\r\n'

  text = padToUtf16(text, 24000)
  const m24000 = '[[MARK_24000]]'
  const m24000Start = text.length
  text += m24000 + '\r\n\r\n'

  const mEnd = '[[MARK_END]]'
  const mEndPrefix = '尾声：渡口灯火未熄，'
  text += mEndPrefix
  const mEndStart = text.length
  text += mEnd + '。\r\n'

  const textBuf = Buffer.from(text, 'utf8')
  writeFile('F7_narrative/story_crlf.txt', textBuf)

  function spanOf(substr) {
    const start = text.indexOf(substr)
    if (start < 0) throw new Error('Missing span: ' + substr)
    return { start, end: start + substr.length, text: substr }
  }

  writeJson('F7_narrative/expected.json', {
    encoding: 'utf-8',
    lineEnding: 'CRLF',
    utf16Length: text.length,
    byteLength: textBuf.length,
    sha256: sha256(textBuf),
    containsEmoji: ['⛴️', '🌿'],
    markers: {
      mark12000: { start: m12000Start, end: m12000Start + m12000.length, text: m12000 },
      mark14000: { start: m14000Start, end: m14000Start + m14000.length, text: m14000 },
      mark24000: { start: m24000Start, end: m24000Start + m24000.length, text: m24000 },
      markEnd: { start: mEndStart, end: mEndStart + mEnd.length, text: mEnd }
    },
    characters: [
      {
        id: 'char_linzhou_ferryman',
        name: '林舟',
        aliases: ['阿舟'],
        role: '摆渡人',
        evidence: [spanOf('渡口的林舟，乳名阿舟，是摆渡人。')]
      },
      {
        id: 'char_linzhou_apothecary',
        name: '林舟',
        aliases: [],
        role: '药师',
        pendingConflict: {
          field: 'role',
          values: ['药师', '铁匠'],
          evidence: [
            spanOf('北镇另有一位同名的林舟，是药师。'),
            spanOf('北镇林舟实为铁匠，并非药师。')
          ]
        }
      }
    ],
    events: [
      {
        id: 'evt_first_meeting',
        title: '渡口初遇',
        kind: 'history',
        time: { type: 'exact', raw: '三月初', year: null },
        participants: ['char_linzhou_ferryman', 'char_linzhou_apothecary'],
        evidence: [spanOf('三月初，阿舟在渡口遇见药师。')]
      },
      {
        id: 'evt_parting',
        title: '次日分别',
        kind: 'history',
        time: { type: 'relative', raw: '次日', anchorId: 'evt_first_meeting', offsetDays: 1 },
        participants: ['char_linzhou_ferryman', 'char_linzhou_apothecary'],
        evidence: [spanOf('次日，两人分别。')]
      },
      {
        id: 'evt_return',
        title: '药师独自返回',
        kind: 'history',
        time: { type: 'relative', raw: '数年后', anchorId: 'evt_parting', offsetDays: null, unquantified: true },
        participants: ['char_linzhou_apothecary'],
        evidence: [spanOf('数年后，药师独自返回。')]
      }
    ]
  })
}

// ---------- F8: Hand-crafted Minimal packforge-resource/2 Pack + 8 Fault Cases ----------
function buildF8() {
  const pngA = encodeRgbaPng(16, 16, makeSolidRgba(16, 16, [80, 160, 70, 255], [[0, 0, [255, 0, 0, 255]]]))
  const pngB = encodeRgbaPng(16, 16, makeSolidRgba(16, 16, [128, 128, 128, 255], [[0, 0, [0, 0, 255, 255]]]))

  const assetsIndex = [
    {
      id: 'asset_a1',
      name: '草地',
      kind: 'tileset',
      file: 'assets/asset_a1.png',
      width: 16,
      height: 16,
      frames: [{ id: 'frame_a1_0', x: 0, y: 0, w: 16, h: 16, anchorX: 0, anchorY: 0, durationMs: 0, direction: null }]
    },
    {
      id: 'asset_a2',
      name: '石板',
      kind: 'tileset',
      file: 'assets/asset_a2.png',
      width: 16,
      height: 16,
      frames: [{ id: 'frame_a2_0', x: 0, y: 0, w: 16, h: 16, anchorX: 0, anchorY: 0, durationMs: 0, direction: null }]
    }
  ]

  const mapFerry = {
    id: 'map_ferry',
    name: '渡口',
    width: 4,
    height: 4,
    tileWidth: 16,
    tileHeight: 16,
    layers: [
      {
        id: 'layer_ground',
        name: '地面',
        visible: true,
        locked: false,
        cells: Array(16).fill({ assetId: 'asset_a1', frameId: 'frame_a1_0', h: false, v: false, d: false })
      }
    ],
    collision: Array(16).fill(0),
    objects: [
      { id: 'door_1', kind: 'door', x: 3, y: 2, targetMapId: 'map_indoor', targetX: 1, targetY: 1 }
    ]
  }
  const mapIndoor = {
    id: 'map_indoor',
    name: '室内',
    width: 3,
    height: 3,
    tileWidth: 16,
    tileHeight: 16,
    layers: [
      {
        id: 'layer_floor',
        name: '地板',
        visible: true,
        locked: false,
        cells: Array(9).fill({ assetId: 'asset_a2', frameId: 'frame_a2_0', h: false, v: false, d: false })
      }
    ],
    collision: Array(9).fill(0),
    objects: [
      { id: 'door_2', kind: 'door', x: 1, y: 1, targetMapId: 'map_ferry', targetX: 2, targetY: 2 }
    ]
  }

  const mapsIndex = [
    { id: 'map_ferry', name: '渡口', file: 'maps/map_ferry.json' },
    { id: 'map_indoor', name: '室内', file: 'maps/map_indoor.json' }
  ]
  const charactersIndex = [
    { id: 'char_linzhou_ferryman', name: '林舟', aliases: ['阿舟'], bio: '渡口摆渡人' },
    { id: 'char_linzhou_apothecary', name: '林舟', aliases: [], bio: '北镇药师' }
  ]
  const eventsIndex = [
    {
      id: 'evt_first_meeting',
      title: '渡口初遇',
      kind: 'history',
      time: { type: 'exact', raw: '三月初' },
      participants: ['char_linzhou_ferryman', 'char_linzhou_apothecary'],
      mapId: 'map_ferry',
      causes: [],
      effects: []
    }
  ]

  const packFiles = new Map([
    ['assets/asset_a1.png', pngA],
    ['assets/asset_a2.png', pngB],
    ['assets/index.json', Buffer.from(JSON.stringify(assetsIndex, null, 2) + '\n', 'utf8')],
    ['characters/index.json', Buffer.from(JSON.stringify(charactersIndex, null, 2) + '\n', 'utf8')],
    ['events/index.json', Buffer.from(JSON.stringify(eventsIndex, null, 2) + '\n', 'utf8')],
    ['maps/index.json', Buffer.from(JSON.stringify(mapsIndex, null, 2) + '\n', 'utf8')],
    ['maps/map_ferry.json', Buffer.from(JSON.stringify(mapFerry, null, 2) + '\n', 'utf8')],
    ['maps/map_indoor.json', Buffer.from(JSON.stringify(mapIndoor, null, 2) + '\n', 'utf8')]
  ])

  const sortedPaths = [...packFiles.keys()].sort()
  const manifestFiles = []
  for (const rel of sortedPaths) {
    const buf = packFiles.get(rel)
    writeFile(`F8_pack/minimal_valid_pack/${rel}`, buf)
    manifestFiles.push({ path: rel, size: buf.length, sha256: sha256(buf) })
  }

  const manifest = {
    format: 'packforge-resource/2',
    name: '渡口最小发行样本',
    entries: {
      assets: 'assets/index.json',
      maps: 'maps/index.json',
      characters: 'characters/index.json',
      events: 'events/index.json'
    },
    files: manifestFiles
  }
  writeJson('F8_pack/minimal_valid_pack/manifest.json', manifest)

  const faultCases = [
    { id: 'F8_fault_1_missing_png', kind: 'missing_file', target: 'assets/asset_a1.png', description: 'manifest 与 assets/index.json 声明文件缺失' },
    { id: 'F8_fault_2_index_oob', kind: 'out_of_bounds_reference', target: 'maps/map_ferry.json#objects[0].targetX=99', description: '门目标坐标超出目标地图范围' },
    { id: 'F8_fault_3_duplicate_path', kind: 'duplicate_zip_entry', target: 'assets/asset_a1.png', description: 'ZIP 中出现重复相对路径条目' },
    { id: 'F8_fault_4_case_collision', kind: 'case_collision_path', target: ['assets/asset_a1.png', 'assets/Asset_A1.png'], description: '仅大小写不同的冲突路径' },
    { id: 'F8_fault_5_hash_mismatch', kind: 'sha256_mismatch', target: 'assets/asset_a1.png', description: '文件内容篡改 1 字节导致摘要不符' },
    { id: 'F8_fault_6_unknown_major', kind: 'unsupported_format_version', target: 'packforge-resource/99', description: '未知主版本号清单' },
    { id: 'F8_fault_7_path_traversal', kind: 'unsafe_relative_path', target: '../escape.png', description: '包含 .. 或绝对路径的越界路径' },
    { id: 'F8_fault_8_missing_character', kind: 'dangling_entity_ref', target: 'events/index.json#participants->char_missing', description: '事件引用不存在的人物 ID' }
  ]

  writeJson('F8_pack/fault_cases.json', {
    leakCanaries: {
      syntheticSourceText: 'SYNTHETIC_SOURCE_TEXT_DO_NOT_EXPORT',
      privateEditorNote: 'PRIVATE_EDITOR_NOTE_DO_NOT_EXPORT',
      virtualSecret: 'VIRTUAL_SECRET_TOKEN_0000'
    },
    faultCases
  })

  writeJson('F8_pack/expected.json', {
    format: 'packforge-resource/2',
    manifestFileCount: manifestFiles.length,
    counts: { assets: 2, maps: 2, characters: 2, events: 1 },
    mutualDoorLoopMaps: ['map_ferry', 'map_indoor'],
    faultCaseCount: faultCases.length,
    forbiddenLeaks: [
      'SYNTHETIC_SOURCE_TEXT_DO_NOT_EXPORT',
      'PRIVATE_EDITOR_NOTE_DO_NOT_EXPORT',
      'VIRTUAL_SECRET_TOKEN_0000'
    ]
  })
}

buildF0()
buildF1()
buildF2()
buildF3()
buildF4()
buildF5()
buildF6()
buildF7()
buildF8()

console.log('Generated deterministic B03 fixtures (F0-F8) in tests/fixtures/')
