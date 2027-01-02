import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import JSZip from 'jszip'

import { createEmptyDocumentV2 } from '../../src/core/schema.js'
import { sha256Hex } from '../../src/core/hash.js'
import { decodePngToRgba, encodeRgbaToPng } from '../../src/pixel/document.js'
import { prepareSource, saveSource } from '../../src/text/source.js'
import { computeReleasePlan } from '../../src/export/plan.js'
import { writeFormalReleasePack } from '../../src/export/write.js'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const readPackSourcePath = path.join(projectRoot, 'tools', 'read-pack.js')
const jszipPackageDir = path.join(projectRoot, 'node_modules', 'jszip')
const f4Fixture = JSON.parse(fs.readFileSync(path.join(projectRoot, 'tests', 'fixtures', 'F4_maps', 'maps_fixture.json'), 'utf8'))
const f7Expected = JSON.parse(fs.readFileSync(path.join(projectRoot, 'tests', 'fixtures', 'F7_narrative', 'expected.json'), 'utf8'))
const f8Faults = JSON.parse(fs.readFileSync(path.join(projectRoot, 'tests', 'fixtures', 'F8_pack', 'fault_cases.json'), 'utf8'))

const textEncoder = new TextEncoder()

/**
 * Copies ONLY `tools/read-pack.js` into a brand-new isolated temp directory with ZERO editor files
 * (`src/`, `app.js`, `server.js`, `model.js`, `projects/` do NOT exist in this tree) and links ONLY `jszip`.
 */
function createEditorFreeConsumerDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-r03-no-editor-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module' }) + '\n')
  fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true })
  fs.symlinkSync(jszipPackageDir, path.join(dir, 'node_modules', 'jszip'), process.platform === 'win32' ? 'junction' : 'dir')
  const standaloneScript = path.join(dir, 'read-pack.js')
  fs.copyFileSync(readPackSourcePath, standaloneScript)
  assert.equal(fs.existsSync(path.join(dir, 'src')), false)
  assert.equal(fs.existsSync(path.join(dir, 'app.js')), false)
  assert.equal(fs.existsSync(path.join(dir, 'server.js')), false)
  return { dir, script: standaloneScript }
}

function runStandaloneConsumer(consumer, args) {
  return spawnSync(process.execPath, [consumer.script, ...args], {
    cwd: consumer.dir,
    encoding: 'utf8',
    env: { ...process.env }
  })
}

async function makePng(width, height, pixelFn) {
  const rgba = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = pixelFn(x, y)
      const o = (y * width + x) * 4
      rgba[o] = r
      rgba[o + 1] = g
      rgba[o + 2] = b
      rgba[o + 3] = a
    }
  }
  const pngBytes = await encodeRgbaToPng(width, height, rgba)
  return { pngBytes, sha256: sha256Hex(pngBytes) }
}

// 4-color directional marker tile (TL=red, TR=green, BL=blue, BR=yellow)
const DIR_COLORS = {
  tl: [220, 30, 30, 255],
  tr: [30, 200, 50, 255],
  bl: [40, 80, 230, 255],
  br: [240, 210, 30, 255]
}

async function buildR03PackFixture() {
  // 1) Tileset atlas: 4 frames of 16x16 in a 64x16 row:
  //    f_ground: solid slate ground [60, 80, 100, 255]
  //    f_corner_dir: 4-quadrant color marker (for corner & h-flip orientation checks)
  //    f_semi_decor: semi-transparent cyan [0, 200, 240, 128] (for two-layer alpha blending check)
  //    f_empty_trans: fully transparent [0, 0, 0, 0] (for transparent frame check)
  const tileset = await makePng(64, 16, (x, y) => {
    const col = Math.floor(x / 16)
    const lx = x % 16
    if (col === 0) return [60, 80, 100, 255]
    if (col === 1) {
      if (y < 8 && lx < 8) return DIR_COLORS.tl
      if (y < 8 && lx >= 8) return DIR_COLORS.tr
      if (y >= 8 && lx < 8) return DIR_COLORS.bl
      return DIR_COLORS.br
    }
    if (col === 2) return [0, 200, 240, 128]
    return [0, 0, 0, 0]
  })

  // 2) Walk sprite sheet for ferryman: 2 frames of 16x16 (32x16)
  //    dir_down (0..15): transparent border, opaque orange center [250, 130, 20, 255]
  //    dir_right (16..31): transparent corners, opaque magenta center [210, 40, 190, 255], semi-transparent right visor [255, 255, 255, 128]
  const spriteFerryman = await makePng(32, 16, (x, y) => {
    const col = Math.floor(x / 16)
    const lx = x % 16
    if (lx === 0 || lx === 15 || y === 0 || y === 15) return [0, 0, 0, 0]
    if (col === 0) return [250, 130, 20, 255]
    if (lx >= 10 && lx <= 13 && y >= 4 && y <= 11) return [255, 255, 255, 128]
    return [210, 40, 190, 255]
  })

  // 3) Portrait for apothecary: 16x16 emerald with transparent (0,0) corner
  const portraitApoth = await makePng(16, 16, (x, y) => {
    if (x === 0 && y === 0) return [0, 0, 0, 0]
    return [35, 175, 110, 255]
  })

  const doc = createEmptyDocumentV2('R03独立消费验证工程')
  doc.assets = [
    {
      id: 'asset_f4_tiles',
      name: '渡口地砖图集.png',
      kind: 'tileset',
      sourceHash: tileset.sha256,
      currentHash: tileset.sha256,
      width: 64,
      height: 16,
      tags: ['tileset'],
      frames: [
        { id: 'f_ground', x: 0, y: 0, w: 16, h: 16, anchorX: 0, anchorY: 0, durationMs: 0, direction: null },
        { id: 'f_corner_dir', x: 16, y: 0, w: 16, h: 16, anchorX: 0, anchorY: 0, durationMs: 0, direction: null },
        { id: 'f_semi_decor', x: 32, y: 0, w: 16, h: 16, anchorX: 0, anchorY: 0, durationMs: 0, direction: null },
        { id: 'f_empty_trans', x: 48, y: 0, w: 16, h: 16, anchorX: 0, anchorY: 0, durationMs: 0, direction: null }
      ]
    },
    {
      id: 'asset_sprite_ferryman',
      name: '阿舟行走图.png',
      kind: 'sprite',
      sourceHash: spriteFerryman.sha256,
      currentHash: spriteFerryman.sha256,
      width: 32,
      height: 16,
      tags: ['sprite'],
      animation: { loop: true },
      frames: [
        { id: 'sp_down', x: 0, y: 0, w: 16, h: 16, anchorX: 0, anchorY: 0, durationMs: 120, direction: 'down' },
        { id: 'sp_right', x: 16, y: 0, w: 16, h: 16, anchorX: 0, anchorY: 0, durationMs: 120, direction: 'right' }
      ]
    },
    {
      id: 'asset_portrait_apoth',
      name: '林药师立绘.png',
      kind: 'portrait',
      sourceHash: portraitApoth.sha256,
      currentHash: portraitApoth.sha256,
      width: 16,
      height: 16,
      tags: ['portrait']
    }
  ]

  // Two-layer F4 maps (ferry 6x5 & indoor 4x4) with bidirectional doors from F4_maps/maps_fixture.json
  const f4Ferry = f4Fixture.linkedMaps.find(m => m.id === 'map_ferry')
  const f4Indoor = f4Fixture.linkedMaps.find(m => m.id === 'map_indoor')
  const fw = f4Ferry.width
  const fh = f4Ferry.height

  const ferryGround = new Array(fw * fh).fill(null).map(() => ({
    assetId: 'asset_f4_tiles', frameId: 'f_ground', h: false, v: false, d: false
  }))
  // 4 corners on ferry map:
  // (0,0) = normal directional marker (TL=red)
  // (fw-1,0) = h-flipped directional marker (TR becomes red -> verifies horizontal direction!)
  // (0,fh-1) = v-flipped directional marker (BL becomes red -> verifies vertical direction!)
  // (fw-1,fh-1) = empty transparent tile (verifies alpha=0 corner transparency!)
  ferryGround[0] = { assetId: 'asset_f4_tiles', frameId: 'f_corner_dir', h: false, v: false, d: false }
  ferryGround[fw - 1] = { assetId: 'asset_f4_tiles', frameId: 'f_corner_dir', h: true, v: false, d: false }
  ferryGround[(fh - 1) * fw] = { assetId: 'asset_f4_tiles', frameId: 'f_corner_dir', h: false, v: true, d: false }
  ferryGround[(fh - 1) * fw + (fw - 1)] = null

  const ferryDecor = new Array(fw * fh).fill(null)
  // Place semi-transparent decor over ground at (2, 1) -> blends cyan (a=128) over slate ground!
  ferryDecor[1 * fw + 2] = { assetId: 'asset_f4_tiles', frameId: 'f_semi_decor', h: false, v: false, d: false }
  // Place transparent frame marker at (1, 0)
  ferryDecor[1] = { assetId: 'asset_f4_tiles', frameId: 'f_empty_trans', h: false, v: false, d: false }

  const indoorGround = new Array(16).fill(null).map(() => ({
    assetId: 'asset_f4_tiles', frameId: 'f_ground', h: false, v: false, d: false
  }))
  const indoorDecor = new Array(16).fill(null)
  indoorDecor[1 * 4 + 2] = { assetId: 'asset_f4_tiles', frameId: 'f_semi_decor', h: false, v: false, d: false }

  doc.maps = [
    {
      id: f4Ferry.id,
      name: f4Ferry.name,
      width: f4Ferry.width,
      height: f4Ferry.height,
      tileWidth: f4Ferry.tileWidth,
      tileHeight: f4Ferry.tileHeight,
      layers: [
        { id: 'ferry_ground', name: '地面', visible: true, locked: false, cells: ferryGround },
        { id: 'ferry_decor', name: '装饰', visible: true, locked: false, cells: ferryDecor }
      ],
      collision: f4Ferry.collision.slice(),
      objects: [
        ...f4Ferry.objects.map(o => structuredClone(o)),
        { id: 'anc_ferry_dock', kind: 'anchor', x: 2, y: 3, label: '渡口木栈' },
        { id: 'obj_ferryman', kind: 'npc', x: 1, y: 2, characterId: 'char_linzhou_ferryman', label: '阿舟' }
      ]
    },
    {
      id: f4Indoor.id,
      name: f4Indoor.name,
      width: f4Indoor.width,
      height: f4Indoor.height,
      tileWidth: f4Indoor.tileWidth,
      tileHeight: f4Indoor.tileHeight,
      layers: [
        { id: 'indoor_ground', name: '地面', visible: true, locked: false, cells: indoorGround },
        { id: 'indoor_decor', name: '装饰', visible: true, locked: false, cells: indoorDecor }
      ],
      collision: f4Indoor.collision.slice(),
      objects: [
        ...f4Indoor.objects.map(o => structuredClone(o)),
        { id: 'obj_apoth', kind: 'npc', x: 2, y: 2, characterId: 'char_linzhou_apothecary', label: '林药师' }
      ]
    }
  ]

  // F7 characters (two distinct Lin Zhous, alias '阿舟' ONLY on ferryman!) + F8 leak canaries
  const f7Ferryman = f7Expected.characters[0]
  const f7Apoth = f7Expected.characters[1]
  doc.characters = [
    {
      id: f7Ferryman.id,
      name: f7Ferryman.name,
      aliases: [...f7Ferryman.aliases],
      role: f7Ferryman.role,
      bio: '渡口守船摆渡人。',
      hiddenSecret: f8Faults.leakCanaries.virtualSecret,
      spriteId: 'asset_sprite_ferryman',
      spriteDirection: 'right',
      schedule: [
        { id: 'sched_dock', day: 'any', startMinute: 360, endMinute: 720, mapId: 'map_ferry', anchorId: 'anc_ferry_dock' }
      ]
    },
    {
      id: f7Apoth.id,
      name: f7Apoth.name,
      aliases: [...f7Apoth.aliases],
      role: f7Apoth.role,
      bio: '北镇采药药师。',
      portraitId: 'asset_portrait_apoth',
      relationships: [{ targetId: f7Ferryman.id, label: '渡口旧识' }]
    }
  ]

  // Synthetic source & private editor notes (F8 leak canaries — MUST NEVER appear in exported pack)
  const srcBytes = textEncoder.encode(`${f8Faults.leakCanaries.syntheticSourceText}\n三月初，阿舟在渡口遇见药师。\n`)
  const preparedSrc = prepareSource(srcBytes, 'f7_story.txt', 'utf-8')
  const docWithSrc = saveSource(doc, preparedSrc.source, 'proj_r03')
  docWithSrc.extensions = {
    characterNotes: {
      [f7Ferryman.id]: f8Faults.leakCanaries.privateEditorNote
    }
  }

  // F7 events (3 history events: exact partial month without year, relative 次日, relative 数年后 unquantified)
  docWithSrc.events = [
    {
      id: 'evt_first_meeting',
      title: '渡口初遇',
      kind: 'history',
      time: { type: 'exact', raw: '三月初', precision: 'month', month: 3 },
      participants: [f7Ferryman.id, f7Apoth.id],
      mapId: 'map_ferry',
      summary: '三月初，阿舟在渡口遇见药师。',
      evidence: [{ sourceId: preparedSrc.source.id, revision: preparedSrc.source.revision, start: 0, end: 10 }]
    },
    {
      id: 'evt_parting',
      title: '次日分别',
      kind: 'history',
      time: { type: 'relative', raw: '次日', anchorId: 'evt_first_meeting', offsetDays: 1 },
      participants: [f7Ferryman.id, f7Apoth.id],
      mapId: 'map_ferry',
      causes: ['evt_first_meeting'],
      summary: '次日，两人分别。'
    },
    {
      id: 'evt_return',
      title: '药师独自返回',
      kind: 'history',
      time: { type: 'relative', raw: '数年后', anchorId: 'evt_parting', offsetDays: null },
      participants: [f7Apoth.id],
      mapId: 'map_ferry',
      causes: ['evt_parting'],
      summary: '数年后，药师独自返回。'
    }
  ]

  const assetBytesById = new Map([
    ['asset_f4_tiles', tileset.pngBytes],
    ['asset_sprite_ferryman', spriteFerryman.pngBytes],
    ['asset_portrait_apoth', portraitApoth.pngBytes]
  ])

  const lock = { projectId: 'proj-r03', rev: 1, editSeq: 1, dirty: false }
  const plan = computeReleasePlan(docWithSrc, {
    selection: { eventIds: ['evt_first_meeting', 'evt_parting', 'evt_return'] },
    options: { packName: 'R03独立消费验证包' },
    revisionLock: lock,
    assetBytesById
  })
  assert.equal(plan.canBuild, true, JSON.stringify(plan.blockingIssues))

  const built = await writeFormalReleasePack(plan, docWithSrc, assetBytesById, {
    JSZip,
    currentState: { ...lock, doc: docWithSrc }
  })
  assert.equal(built.ok, true, JSON.stringify(built.errors))
  assert.equal(built.canDownload, true)
  return { zipBytes: built.zipBytes, manifest: built.manifest }
}

/**
 * Helper: repacks an existing valid ZIP after applying a mutation to its entries/manifest.
 */
async function mutatePackZip(zipBytes, mutator) {
  const zip = await JSZip.loadAsync(zipBytes)
  const files = new Map()
  for (const [name, obj] of Object.entries(zip.files)) {
    if (!obj.dir) files.set(name, Buffer.from(await obj.async('uint8array')))
  }
  const manifest = JSON.parse(files.get('manifest.json').toString('utf8'))
  const res = await mutator({ files, manifest })
  if (res?.rawZipBytes) return res.rawZipBytes
  const out = new JSZip()
  if (!res?.skipManifestWrite) {
    files.set('manifest.json', Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8'))
  }
  for (const [k, v] of files.entries()) out.file(k, v)
  return Buffer.from(await out.generateAsync({ type: 'uint8array' }))
}

/**
 * Builds a minimal valid raw ZIP buffer containing two raw Central Directory entries with the EXACT same name
 * (used to verify raw CD duplicate detection before JSZip collapses duplicate keys).
 */
function buildRawDuplicateZip(entryName, bodyA, bodyB) {
  const crcTable = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    crcTable[n] = c >>> 0
  }
  const crc32 = buf => {
    let c = 0xffffffff
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const items = [
    { name: Buffer.from(entryName, 'utf8'), data: Buffer.from(bodyA) },
    { name: Buffer.from(entryName, 'utf8'), data: Buffer.from(bodyB) }
  ]
  const localParts = []
  const cdParts = []
  let offset = 0
  for (const it of items) {
    const crc = crc32(it.data)
    const lfh = Buffer.alloc(30)
    lfh.writeUInt32LE(0x04034b50, 0)
    lfh.writeUInt16LE(20, 4)
    lfh.writeUInt32LE(crc, 14)
    lfh.writeUInt32LE(it.data.length, 18)
    lfh.writeUInt32LE(it.data.length, 22)
    lfh.writeUInt16LE(it.name.length, 26)
    localParts.push(lfh, it.name, it.data)

    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(20, 4)
    cd.writeUInt16LE(20, 6)
    cd.writeUInt32LE(crc, 16)
    cd.writeUInt32LE(it.data.length, 20)
    cd.writeUInt32LE(it.data.length, 24)
    cd.writeUInt16LE(it.name.length, 28)
    cd.writeUInt32LE(offset, 42)
    cdParts.push(cd, it.name)

    offset += lfh.length + it.name.length + it.data.length
  }
  const cdBuf = Buffer.concat(cdParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(items.length, 8)
  eocd.writeUInt16LE(items.length, 10)
  eocd.writeUInt32LE(cdBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...localParts, cdBuf, eocd])
}

test('R03-1 不含编辑器目录独立运行：校验清单/摘要/尺寸/依赖，渲染两层地图与角色，核对 F4 四角与方向、F7 角色/事件、透明度、按事件查人定位地图与零泄露', async t => {
  // 0) Static zero-editor-import guarantee on tools/read-pack.js
  const readerCode = fs.readFileSync(readPackSourcePath, 'utf8')
  for (const forbiddenImport of ['../src/', './src/', 'app.js', 'server.js', 'model.js']) {
    assert.equal(readerCode.includes(`'${forbiddenImport}`) || readerCode.includes(`"${forbiddenImport}`), false, `独立消费器不得导入编辑器模块: ${forbiddenImport}`)
  }

  const { zipBytes } = await buildR03PackFixture()
  const consumer = createEditorFreeConsumerDir(t)
  const zipPath = path.join(consumer.dir, 'r03-pack.zip')
  const outDir = path.join(consumer.dir, 'unpacked')
  fs.writeFileSync(zipPath, zipBytes)

  const res = runStandaloneConsumer(consumer, [zipPath, '--out', outDir, '--render', '--event', 'evt_first_meeting', '--json'])
  assert.equal(res.status, 0, res.stderr)
  const report = JSON.parse(res.stdout)

  assert.equal(report.ok, true)
  assert.equal(report.format, 'packforge-resource/2')
  assert.deepEqual(report.counts, { assets: 3, maps: 2, characters: 2, events: 3 })

  // 1) F4 two-layer maps + four corners + horizontal/vertical flip directions + bidirectional doors
  const ferryReport = report.maps.find(m => m.id === 'map_ferry')
  const indoorReport = report.maps.find(m => m.id === 'map_indoor')
  assert.ok(ferryReport && indoorReport)
  assert.equal(ferryReport.layerCount, 2)
  assert.equal(indoorReport.layerCount, 2)
  assert.equal(ferryReport.doors[0].facing, 'up')
  assert.equal(indoorReport.doors[0].facing, 'down')

  // Decode rendered ferry PNG independently and check all 4 corners + flipped orientation + two-layer alpha + rendered character!
  const ferryPng = await decodePngToRgba(fs.readFileSync(path.join(outDir, ferryReport.renderedFile)))
  assert.deepEqual([ferryPng.width, ferryPng.height], [ferryReport.width * 16, ferryReport.height * 16])
  const pxAt = (img, x, y) => {
    const o = (y * img.width + x) * 4
    return [img.pixels[o], img.pixels[o + 1], img.pixels[o + 2], img.pixels[o + 3]]
  }
  const maxX = ferryPng.width - 1
  const maxY = ferryPng.height - 1
  // Top-left (0,0): unflipped f_corner_dir -> red [220,30,30,255]
  assert.deepEqual(pxAt(ferryPng, 0, 0), DIR_COLORS.tl)
  assert.deepEqual(ferryReport.corners.topLeft, DIR_COLORS.tl)
  // Top-right (maxX,0): h-flipped f_corner_dir -> TL red moves to TR!
  assert.deepEqual(pxAt(ferryPng, maxX, 0), DIR_COLORS.tl)
  assert.deepEqual(ferryReport.corners.topRight, DIR_COLORS.tl)
  // Bottom-left (0,maxY): v-flipped f_corner_dir -> TL red moves to BL!
  assert.deepEqual(pxAt(ferryPng, 0, maxY), DIR_COLORS.tl)
  assert.deepEqual(ferryReport.corners.bottomLeft, DIR_COLORS.tl)
  // Bottom-right (maxX,maxY): empty cell -> full transparency [0,0,0,0]!
  assert.deepEqual(pxAt(ferryPng, maxX, maxY), [0, 0, 0, 0])
  assert.deepEqual(ferryReport.corners.bottomRight, [0, 0, 0, 0])
  assert.ok(ferryReport.alphaSummary.transparentPixels >= 256, '空角格应保留完整 alpha=0 透明像素')

  // Two-layer alpha compositing at cell (2,1): semi-transparent cyan (0,200,240,128) over slate (60,80,100,255)
  const blended = pxAt(ferryPng, 2 * 16 + 4, 1 * 16 + 4)
  assert.equal(blended[3], 255)
  assert.ok(blended[0] < 40 && blended[1] > 125 && blended[2] > 155, `双层半透明叠加颜色异常: ${JSON.stringify(blended)}`)

  // Character rendered ON map_ferry at cell (1,2): ferryman spriteDirection='right' (center magenta + transparent border + semi-transparent visor blended)
  assert.equal(ferryReport.renderedCharacters.length, 1)
  assert.equal(ferryReport.renderedCharacters[0].characterId, 'char_linzhou_ferryman')
  assert.equal(ferryReport.renderedCharacters[0].direction, 'right')
  // Border of cell (1,2) is transparent on sprite -> shows slate ground [60,80,100,255]
  assert.deepEqual(pxAt(ferryPng, 1 * 16, 2 * 16), [60, 80, 100, 255])
  // Center of cell (1,2) shows right-facing magenta body [210,40,190,255]
  assert.deepEqual(pxAt(ferryPng, 1 * 16 + 5, 2 * 16 + 5), [210, 40, 190, 255])

  // 2) Standalone character preview PNGs + transparency (alpha=0 and semi-transparent alpha=128 preserved!)
  const ferrymanRep = report.characters.find(c => c.id === 'char_linzhou_ferryman')
  const apothRep = report.characters.find(c => c.id === 'char_linzhou_apothecary')
  assert.equal(ferrymanRep.name, '林舟')
  assert.deepEqual(ferrymanRep.aliases, ['阿舟'])
  assert.equal(ferrymanRep.role, '摆渡人')
  assert.equal(apothRep.name, '林舟')
  assert.deepEqual(apothRep.aliases, [])
  assert.equal(apothRep.role, '药师')
  assert.ok(ferrymanRep.rendered?.file && apothRep.rendered?.file)
  assert.equal(ferrymanRep.rendered.direction, 'right')
  assert.ok(ferrymanRep.rendered.alphaSummary.transparentPixels > 0, '角色精灵应保留全透明背景像素')
  assert.ok(ferrymanRep.rendered.alphaSummary.semiTransparentPixels > 0, '角色精灵应保留半透明像素')
  const ferrymanPng = await decodePngToRgba(fs.readFileSync(path.join(outDir, ferrymanRep.rendered.file)))
  assert.deepEqual(pxAt(ferrymanPng, 0, 0), [0, 0, 0, 0])
  assert.deepEqual(pxAt(ferrymanPng, 11, 6), [255, 255, 255, 128])
  assert.deepEqual(pxAt(ferrymanPng, 5, 5), [210, 40, 190, 255])

  // 3) F7 events & event -> character -> map resolution (`--event evt_first_meeting`)
  assert.equal(report.events.length, 3)
  const evReturn = report.events.find(e => e.id === 'evt_return')
  assert.equal(evReturn.time.raw, '数年后')
  assert.equal(evReturn.time.offsetDays ?? null, null, '不得把数年后虚构为具体天数')

  const sel = report.selectedEvent
  assert.ok(sel && sel.id === 'evt_first_meeting')
  assert.equal(sel.time.raw, '三月初')
  assert.equal(sel.time.year ?? null, null, '不得伪造年份')
  assert.deepEqual(sel.resolution.participants.map(p => p.id), ['char_linzhou_ferryman', 'char_linzhou_apothecary'])
  assert.equal(sel.resolution.eventMap.id, 'map_ferry')
  assert.equal(sel.resolution.eventMap.renderedFile, ferryReport.renderedFile)
  assert.deepEqual(
    sel.resolution.locatedMaps.map(m => m.mapId).sort(),
    ['map_ferry', 'map_indoor'],
    '按事件查参与人后再定位应同时定位事件地图 map_ferry 与参与人所在地图 map_indoor'
  )

  // 4) Zero leak of F8 canaries in all unpacked JSON files
  const allUnpackedJson = report.manifestFiles
    .filter(f => f.path.endsWith('.json'))
    .map(f => fs.readFileSync(path.join(outDir, f.path), 'utf8'))
    .concat(fs.readFileSync(path.join(outDir, 'manifest.json'), 'utf8'))
    .join('\n')
  for (const canary of Object.values(f8Faults.leakCanaries)) {
    assert.equal(allUnpackedJson.includes(canary), false, `正式包解包结果不得泄露 ${canary}`)
  }
})

test('R03-2 独立消费者故障拦截：篡改 1 个 PNG 字节、缺 1 个文件、未来主版本及 F8 全部负例均非零失败且绝不写出半包', async t => {
  const { zipBytes } = await buildR03PackFixture()
  const consumer = createEditorFreeConsumerDir(t)

  const assertFailsCleanly = (label, badZip, expectedCodeRe) => {
    const zipPath = path.join(consumer.dir, `${label}.zip`)
    const outDir = path.join(consumer.dir, `out_${label}`)
    fs.writeFileSync(zipPath, badZip)
    const r = runStandaloneConsumer(consumer, [zipPath, '--out', outDir, '--render', '--json'])
    assert.notEqual(r.status, 0, `${label} 必须非零退出`)
    const errObj = JSON.parse(r.stderr)
    assert.equal(errObj.ok, false)
    assert.match(errObj.code, expectedCodeRe, `${label} 实际错误码: ${errObj.code} (${errObj.message})`)
    assert.equal(fs.existsSync(outDir), false, `${label} 失败时目标目录绝不能残留半包`)
    return errObj
  }

  // 1) Tamper 1 byte of PNG (SHA256_MISMATCH)
  const tamperedPngZip = await mutatePackZip(zipBytes, ({ files }) => {
    const png = Buffer.from(files.get('assets/asset_f4_tiles.png'))
    png[png.length - 5] ^= 0xff
    files.set('assets/asset_f4_tiles.png', png)
  })
  assertFailsCleanly('tamper_png_1byte', tamperedPngZip, /^SHA256_MISMATCH$/)

  // 1b) Tamper 1 byte of PNG AND update manifest hash -> standalone PNG CRC decoder still rejects (CORRUPTED_PNG)
  const tamperedRehashedPngZip = await mutatePackZip(zipBytes, ({ files, manifest }) => {
    const png = Buffer.from(files.get('assets/asset_f4_tiles.png'))
    png[png.length - 5] ^= 0xff
    files.set('assets/asset_f4_tiles.png', png)
    const entry = manifest.files.find(f => f.path === 'assets/asset_f4_tiles.png')
    entry.sha256 = sha256Hex(png)
    entry.size = png.length
  })
  assertFailsCleanly('tamper_png_rehashed', tamperedRehashedPngZip, /^CORRUPTED_PNG$/)

  // 2) Missing 1 file (F8 fault 1: MISSING_DECLARED_FILE)
  const missingFileZip = await mutatePackZip(zipBytes, ({ files }) => {
    files.delete('assets/asset_portrait_apoth.png')
  })
  assertFailsCleanly('missing_1_file', missingFileZip, /^MISSING_DECLARED_FILE$/)

  // 3) Future major version: packforge-resource/3 and packforge-resource/99 (F8 fault 6)
  for (const futureVer of ['packforge-resource/3', 'packforge-resource/99']) {
    const futureZip = await mutatePackZip(zipBytes, ({ manifest }) => {
      manifest.format = futureVer
    })
    const err = assertFailsCleanly(`future_${futureVer.replace(/\W+/g, '_')}`, futureZip, /^UNSUPPORTED_FORMAT$/)
    assert.ok(err.message.includes('未来主版本'), `未来主版本报错应明确提示: ${err.message}`)
  }

  // 4) F8 fault 2: door target out of bounds
  const oobDoorZip = await mutatePackZip(zipBytes, ({ files, manifest }) => {
    const mapObj = JSON.parse(files.get('maps/map_ferry.json').toString('utf8'))
    mapObj.objects.find(o => o.kind === 'door').targetX = 99
    const body = Buffer.from(JSON.stringify(mapObj, null, 2) + '\n', 'utf8')
    files.set('maps/map_ferry.json', body)
    const entry = manifest.files.find(f => f.path === 'maps/map_ferry.json')
    entry.size = body.length
    entry.sha256 = sha256Hex(body)
  })
  assertFailsCleanly('f8_door_oob', oobDoorZip, /^DOOR_OUT_OF_BOUNDS$/)

  // 5) F8 fault 3: raw duplicate ZIP path (detected before JSZip collapses entries)
  const dupZip = buildRawDuplicateZip('assets/asset_f4_tiles.png', 'aaa', 'bbb')
  assertFailsCleanly('f8_duplicate_path', dupZip, /^ZIP_DUPLICATE_ENTRY$/)

  // 6) F8 fault 4: case-collision path
  const caseZip = await mutatePackZip(zipBytes, ({ files }) => {
    files.set('assets/Asset_F4_Tiles.png', files.get('assets/asset_f4_tiles.png'))
  })
  assertFailsCleanly('f8_case_collision', caseZip, /^ZIP_CASE_COLLISION$/)

  // 7) F8 fault 7: path traversal `../escape.png`
  const traversalZip = await mutatePackZip(zipBytes, ({ files }) => {
    files.set('../escape.png', Buffer.from('bad'))
  })
  assertFailsCleanly('f8_path_traversal', traversalZip, /^INVALID_PATH$/)

  // 8) F8 fault 8: dangling event participant character reference
  const danglingCharZip = await mutatePackZip(zipBytes, ({ files, manifest }) => {
    const evs = JSON.parse(files.get('events/index.json').toString('utf8'))
    evs[0].participants.push('char_missing')
    const body = Buffer.from(JSON.stringify(evs, null, 2) + '\n', 'utf8')
    files.set('events/index.json', body)
    const entry = manifest.files.find(f => f.path === 'events/index.json')
    entry.size = body.length
    entry.sha256 = sha256Hex(body)
  })
  assertFailsCleanly('f8_missing_character', danglingCharZip, /^DANGLING_REF$/)
})

test('R03-3 CLI 人类可读输出与接收程序兼容边界文档：区分本地读回通过与外部待验，明确不假定 AIRP 兼容', async t => {
  const { zipBytes } = await buildR03PackFixture()
  const consumer = createEditorFreeConsumerDir(t)
  const zipPath = path.join(consumer.dir, 'r03-human.zip')
  const outDir = path.join(consumer.dir, 'human_out')
  fs.writeFileSync(zipPath, zipBytes)

  // Human-readable CLI output with --event and --render
  const res = runStandaloneConsumer(consumer, [zipPath, '--out', outDir, '--render', '--event', 'evt_first_meeting'])
  assert.equal(res.status, 0, res.stderr)
  assert.ok(res.stdout.includes('[OK] packforge-resource/2'))
  assert.ok(res.stdout.includes('evt_first_meeting'))
  assert.ok(res.stdout.includes('char_linzhou_ferryman(林舟)'))
  assert.ok(res.stdout.includes('map_ferry(渡口)'))
  assert.ok(res.stdout.includes('rendered/characters/char_linzhou_ferryman.png'))

  // Missing --event ID fails cleanly without writing output
  const missOut = path.join(consumer.dir, 'miss_ev_out')
  const missRes = runStandaloneConsumer(consumer, [zipPath, '--out', missOut, '--event', 'evt_nonexistent', '--json'])
  assert.notEqual(missRes.status, 0)
  assert.equal(JSON.parse(missRes.stderr).code, 'EVENT_NOT_FOUND')
  assert.equal(fs.existsSync(missOut), false)

  // Compatibility doc strictly separates local standalone consumer vs external receiver (外部待验, no AIRP assumption)
  const compatDoc = fs.readFileSync(path.join(projectRoot, 'docs', 'compatibility.md'), 'utf8')
  assert.ok(compatDoc.includes('本地独立消费器（`tools/read-pack.js`）'))
  assert.ok(compatDoc.includes('外部待验'))
  assert.ok(compatDoc.includes('不假定与 AIRP'))
  assert.ok(compatDoc.includes('tools/adapters/'))
})
