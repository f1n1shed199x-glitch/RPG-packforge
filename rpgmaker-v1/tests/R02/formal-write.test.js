import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import JSZip from 'jszip'

import { createEmptyDocumentV2 } from '../../src/core/schema.js'
import { sha256Hex } from '../../src/core/hash.js'
import { encodeRgbaToPng } from '../../src/pixel/document.js'
import { createProjectRepository } from '../../src/storage/repository.js'
import { upsertTimelineEvent } from '../../src/timeline/events.js'
import { prepareSource, saveSource } from '../../src/text/source.js'
import { sample } from '../map-sample.js'
import { computeReleasePlan, buildReleasePackFromPlan } from '../../src/export/plan.js'
import {
  PACK_FORMAT,
  FIXED_ENTRY_ORDER,
  selfCheckFormalPack,
  verifyWrittenZip,
  writeFormalReleasePack,
  compareUnpackedPacks
} from '../../src/export/write.js'
import { readAndVerifyPack } from '../../tools/read-pack.js'
import { withBrowserSession } from '../helpers/browser.js'

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder('utf-8')

async function makeSolidPng(width, height, r, g, b, a = 255) {
  const rgba = new Uint8Array(width * height * 4)
  for (let i = 0; i < width * height; i++) {
    rgba[i * 4] = r
    rgba[i * 4 + 1] = g
    rgba[i * 4 + 2] = b
    rgba[i * 4 + 3] = a
  }
  const pngBytes = await encodeRgbaToPng(width, height, rgba)
  return { pngBytes, sha256: sha256Hex(pngBytes) }
}

async function buildR02Fixture() {
  const pBoat = await makeSolidPng(16, 16, 40, 120, 220)
  const pHeal = await makeSolidPng(16, 16, 60, 200, 120)
  const tFerry = await makeSolidPng(32, 16, 190, 140, 80)
  const tTown = await makeSolidPng(32, 16, 120, 120, 160)

  const doc = createEmptyDocumentV2('渡口正式发行工程')
  doc.assets = [
    {
      id: 'asset_portrait_boatman',
      name: '阿舟立绘.png',
      kind: 'portrait',
      sourceHash: pBoat.sha256,
      currentHash: pBoat.sha256,
      width: 16,
      height: 16,
      tags: ['portrait']
    },
    {
      id: 'asset_portrait_healer',
      name: '林药师立绘.png',
      kind: 'portrait',
      sourceHash: pHeal.sha256,
      currentHash: pHeal.sha256,
      width: 16,
      height: 16,
      tags: ['portrait']
    },
    {
      id: 'asset_tileset_ferry',
      name: '渡口图集.png',
      kind: 'tileset',
      sourceHash: tFerry.sha256,
      currentHash: tFerry.sha256,
      width: 32,
      height: 16,
      tags: ['tileset'],
      frames: [
        { id: 'f_ferry_0', x: 0, y: 0, w: 16, h: 16, anchorX: 0, anchorY: 0, durationMs: 0, direction: null },
        { id: 'f_ferry_1', x: 16, y: 0, w: 16, h: 16, anchorX: 0, anchorY: 0, durationMs: 0, direction: null }
      ]
    },
    {
      id: 'asset_tileset_town',
      name: '北镇图集.png',
      kind: 'tileset',
      sourceHash: tTown.sha256,
      currentHash: tTown.sha256,
      width: 32,
      height: 16,
      tags: ['tileset'],
      frames: [
        { id: 'f_town_0', x: 0, y: 0, w: 16, h: 16, anchorX: 0, anchorY: 0, durationMs: 0, direction: null },
        { id: 'f_town_1', x: 16, y: 0, w: 16, h: 16, anchorX: 0, anchorY: 0, durationMs: 0, direction: null }
      ]
    }
  ]

  const ferryCells = new Array(16).fill(null)
  ferryCells[0] = { assetId: 'asset_tileset_ferry', frameId: 'f_ferry_0', h: false, v: false, d: false }
  ferryCells[1] = { assetId: 'asset_tileset_ferry', frameId: 'f_ferry_1', h: false, v: false, d: false }

  const townCells = new Array(16).fill(null)
  townCells[0] = { assetId: 'asset_tileset_town', frameId: 'f_town_0', h: false, v: false, d: false }

  doc.maps = [
    {
      id: 'map_ferry',
      name: '苇岸渡口',
      width: 4,
      height: 4,
      tileWidth: 16,
      tileHeight: 16,
      layers: [{ id: 'layer_ground', name: '地面', visible: true, locked: false, cells: ferryCells }],
      collision: new Array(16).fill(0),
      objects: [
        { id: 'anc_pier', kind: 'anchor', x: 1, y: 1, label: '渡口码头' },
        { id: 'door_ferry_to_town', kind: 'door', x: 3, y: 1, targetMapId: 'map_town', targetX: 0, targetY: 1 }
      ]
    },
    {
      id: 'map_town',
      name: '北镇街口',
      width: 4,
      height: 4,
      tileWidth: 16,
      tileHeight: 16,
      layers: [{ id: 'layer_town_ground', name: '石板路', visible: true, locked: false, cells: townCells }],
      collision: new Array(16).fill(0),
      objects: [
        { id: 'door_town_to_ferry', kind: 'door', x: 0, y: 1, targetMapId: 'map_ferry', targetX: 2, targetY: 1 }
      ]
    }
  ]

  doc.characters = [
    {
      id: 'char_boatman',
      name: '阿舟',
      role: '摆渡人',
      bio: '守在渡口十年的摆渡人。',
      hiddenSecret: '绝密：其实是旧朝暗卫',
      portraitId: 'asset_portrait_boatman',
      lockedFields: ['bio'],
      relationships: [{ targetId: 'char_healer', label: '旧识' }]
    },
    {
      id: 'char_healer',
      name: '林药师',
      role: '北镇药师',
      bio: '常在雨夜来渡口采药。',
      hiddenSecret: '绝密：藏着北镇密信',
      portraitId: 'asset_portrait_healer',
      relationships: [{ targetId: 'char_boatman', label: '旧识' }]
    }
  ]

  const secretManuscript = '源文稿机密：三月初一，阿舟在苇岸渡口遇见林药师，绝对禁止出现在正式发行包。\n'
  const secretBytes = textEncoder.encode(secretManuscript)
  const preparedSrc = prepareSource(secretBytes, 'secret_manuscript.txt', 'utf-8')
  const docWithSrc = saveSource(doc, preparedSrc.source, 'proj_r02')

  docWithSrc.extensions = {
    characterNotes: {
      char_boatman: '本机绝对路径草稿 /home/author/notes.md 不得泄露'
    },
    baselines: [{ id: 'base_1', name: '旧基准' }]
  }

  const withEvents = upsertTimelineEvent(docWithSrc, {
    id: 'evt_ferry_meet',
    title: '渡口初遇',
    kind: 'history',
    time: { type: 'exact', raw: '三月初一', precision: 'day', date: { year: 2026, month: 3, day: 1 } },
    participants: ['char_boatman', 'char_healer'],
    mapId: 'map_ferry',
    summary: '阿舟在苇岸渡口遇见来采药的林药师。',
    evidence: [{ sourceId: preparedSrc.source.id, revision: preparedSrc.source.revision, start: 0, end: 12 }]
  }, 'proj_r02').doc

  const assetBytesById = new Map([
    ['asset_portrait_boatman', pBoat.pngBytes],
    ['asset_portrait_healer', pHeal.pngBytes],
    ['asset_tileset_ferry', tFerry.pngBytes],
    ['asset_tileset_town', tTown.pngBytes]
  ])

  const assetObjects = [
    { sha256: pBoat.sha256, bytes: pBoat.pngBytes, contentType: 'image/png' },
    { sha256: pHeal.sha256, bytes: pHeal.pngBytes, contentType: 'image/png' },
    { sha256: tFerry.sha256, bytes: tFerry.pngBytes, contentType: 'image/png' },
    { sha256: tTown.sha256, bytes: tTown.pngBytes, contentType: 'image/png' },
    { sha256: preparedSrc.source.hash, bytes: secretBytes, contentType: 'text/plain; charset=utf-8' }
  ]

  return {
    doc: withEvents,
    sourceId: preparedSrc.source.id,
    assetBytesById,
    assetObjects,
    hashes: {
      pBoat: pBoat.sha256,
      pHeal: pHeal.sha256,
      tFerry: tFerry.sha256,
      tTown: tTown.sha256
    }
  }
}

test('R02-1 模块级：同一工程两次不同 ZIP 时间戳导出解包路径与 SHA-256 完全一致；重命名中文显示名不改 ID 与文件路径；零源文稿与绝对路径泄露', async () => {
  const { doc, sourceId, assetBytesById } = await buildR02Fixture()
  const lock = { projectId: 'proj-r02', rev: 3, editSeq: 10, dirty: false }
  const plan = computeReleasePlan(doc, {
    selection: { eventIds: ['evt_ferry_meet'] },
    options: { packName: '渡口正式发行包' },
    revisionLock: lock,
    assetBytesById
  })
  assert.equal(plan.canBuild, true)

  // 1) Export TWICE with two DIFFERENT ZIP timestamps
  const exportA = await writeFormalReleasePack(plan, doc, assetBytesById, {
    JSZip,
    zipDate: new Date('2026-01-01T00:00:00.000Z'),
    currentState: { ...lock, doc }
  })
  const exportB = await writeFormalReleasePack(plan, doc, assetBytesById, {
    JSZip,
    zipDate: new Date('2027-06-15T12:34:56.000Z'),
    currentState: { ...lock, doc }
  })

  assert.equal(exportA.ok, true)
  assert.equal(exportA.canDownload, true)
  assert.equal(exportB.ok, true)
  assert.equal(exportB.canDownload, true)
  assert.equal(exportA.manifest.format, PACK_FORMAT)
  assert.deepEqual(Object.keys(exportA.manifest.entries), [...FIXED_ENTRY_ORDER])

  // Verify manifest.files strictly sorted by ASCII path & all filenames are ASCII ID-derived
  const pathsA = exportA.manifest.files.map(f => f.path)
  const sortedCopy = [...pathsA].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  assert.deepEqual(pathsA, sortedCopy, 'manifest.files 必须按 ASCII 路径稳定排序')
  for (const fp of pathsA) {
    assert.match(fp, /^[a-z0-9._/-]+$/, `正式包路径必须为 ASCII ID 文件名: ${fp}`)
  }

  // Raw ZIP bytes DIFFER because timestamps differ, yet unpacked paths & SHA-256 MUST BE 100% IDENTICAL!
  const cmp = await compareUnpackedPacks(exportA.zipBytes, exportB.zipBytes, JSZip)
  assert.equal(cmp.ok, true)
  assert.equal(cmp.rawZipBytesEqual, false, '两次导出的 ZIP 原始时间戳字节确实不同')
  assert.equal(cmp.identicalPaths, true, '不应把 ZIP 时间戳差异当成路径差异')
  assert.equal(cmp.identicalDigests, true, '不应把 ZIP 时间戳差异当成内容错误')
  assert.equal(cmp.contentEqual, true)
  assert.deepEqual(cmp.diffs, [])

  // 2) Rename Chinese display names of assets, maps, characters, and events WITHOUT changing IDs
  const renamedDoc = structuredClone(doc)
  renamedDoc.assets.find(a => a.id === 'asset_tileset_ferry').name = '新雨夜渡口图集.png'
  renamedDoc.assets.find(a => a.id === 'asset_portrait_boatman').name = '老舟新头像.png'
  renamedDoc.maps.find(m => m.id === 'map_ferry').name = '雨夜渡口'
  renamedDoc.characters.find(c => c.id === 'char_boatman').name = '老舟'
  renamedDoc.events.find(e => e.id === 'evt_ferry_meet').title = '雨夜重逢'

  const lockRenamed = { projectId: 'proj-r02', rev: 4, editSeq: 11, dirty: false }
  const planRenamed = computeReleasePlan(renamedDoc, {
    selection: { eventIds: ['evt_ferry_meet'] },
    options: { packName: '渡口正式发行包' },
    revisionLock: lockRenamed,
    assetBytesById
  })
  const exportRenamed = await writeFormalReleasePack(planRenamed, renamedDoc, assetBytesById, {
    JSZip,
    zipDate: new Date('2027-06-15T12:34:56.000Z'),
    currentState: { ...lockRenamed, doc: renamedDoc }
  })
  assert.equal(exportRenamed.ok, true)
  assert.equal(exportRenamed.canDownload, true)

  const pathsRenamed = exportRenamed.manifest.files.map(f => f.path)
  assert.deepEqual(pathsRenamed, pathsA, '仅修改中文显示名不得改变任何 ID 文件路径')
  assert.ok(pathsRenamed.includes('assets/asset_tileset_ferry.png'))
  assert.ok(pathsRenamed.includes('maps/map_ferry.json'))

  // Verify Chinese appears ONLY in display name/title fields, AND standalone read-pack.js passes with zero leaks
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r02-verify-'))
  try {
    const zipPath = path.join(tmpDir, exportRenamed.filename)
    const outDir = path.join(tmpDir, 'out')
    fs.writeFileSync(zipPath, exportRenamed.zipBytes)
    const verified = await readAndVerifyPack(zipPath, { outDir })
    assert.equal(verified.ok, true)
    assert.equal(verified.counts.assets, 4)
    assert.equal(verified.counts.maps, 2)
    assert.equal(verified.counts.characters, 2)
    assert.equal(verified.counts.events, 1)

    const mapsIndex = JSON.parse(fs.readFileSync(path.join(outDir, 'maps/index.json'), 'utf8'))
    const ferryMapEntry = mapsIndex.find(m => m.id === 'map_ferry')
    assert.equal(ferryMapEntry.name, '雨夜渡口')
    assert.equal(ferryMapEntry.file, 'maps/map_ferry.json')

    const allJson = exportRenamed.manifest.files
      .filter(f => f.path.endsWith('.json'))
      .map(f => fs.readFileSync(path.join(outDir, f.path), 'utf8'))
      .concat(fs.readFileSync(path.join(outDir, 'manifest.json'), 'utf8'))
      .join('\n')

    for (const forbidden of [
      '源文稿机密',
      sourceId,
      'C:\\\\Users',
      'C:\\Users',
      '/home/author',
      'characterNotes',
      'evidence',
      'lockedFields',
      '绝密：'
    ]) {
      assert.equal(allJson.includes(forbidden), false, `正式包不得包含 ${forbidden}`)
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('R02-2 模块级：缺图块、错尺寸、路径重复/冲突、部分写入与绝对路径/原稿泄露均报结构化错误并阻断下载', async () => {
  const { doc, assetBytesById } = await buildR02Fixture()
  const lock = { projectId: 'proj-r02', rev: 3, editSeq: 10, dirty: false }
  const validPlan = computeReleasePlan(doc, {
    selection: { eventIds: ['evt_ferry_meet'] },
    options: { packName: '错误检测包' },
    revisionLock: lock,
    assetBytesById
  })

  // 1) Missing tile asset (MISSING_TILE_ASSET)
  const docMissingTile = structuredClone(doc)
  docMissingTile.assets = docMissingTile.assets.filter(a => a.id !== 'asset_tileset_ferry')
  const planMissingTile = computeReleasePlan(docMissingTile, {
    selection: { eventIds: ['evt_ferry_meet'] },
    options: { packName: '缺图集包' },
    revisionLock: lock,
    assetBytesById
  })
  const resMissingTile = await writeFormalReleasePack(planMissingTile, docMissingTile, assetBytesById, {
    JSZip,
    currentState: { ...lock, doc: docMissingTile }
  })
  assert.equal(resMissingTile.ok, false)
  assert.equal(resMissingTile.canDownload, false)
  assert.equal(resMissingTile.zipBytes, null)
  assert.ok(resMissingTile.errors.some(e => e.code === 'MISSING_TILE_ASSET'))

  // 2) Missing tile frame (MISSING_TILE_FRAME)
  const docMissingFrame = structuredClone(doc)
  docMissingFrame.maps[0].layers[0].cells[0].frameId = 'f_nonexistent_tile'
  const planMissingFrame = computeReleasePlan(docMissingFrame, {
    selection: { eventIds: ['evt_ferry_meet'] },
    options: { packName: '缺帧包' },
    revisionLock: lock,
    assetBytesById
  })
  const resMissingFrame = await writeFormalReleasePack(planMissingFrame, docMissingFrame, assetBytesById, {
    JSZip,
    currentState: { ...lock, doc: docMissingFrame }
  })
  assert.equal(resMissingFrame.ok, false)
  assert.equal(resMissingFrame.canDownload, false)
  assert.equal(resMissingFrame.zipBytes, null)
  assert.ok(resMissingFrame.errors.some(e => e.code === 'MISSING_TILE_FRAME'))

  // 3) Wrong PNG dimensions (INVALID_PNG_DIMENSIONS)
  const wrongDimPng = await makeSolidPng(8, 8, 255, 0, 0)
  const wrongDimBytes = new Map(assetBytesById)
  wrongDimBytes.set('asset_tileset_ferry', wrongDimPng.pngBytes)
  const resWrongPng = await writeFormalReleasePack(validPlan, doc, wrongDimBytes, {
    JSZip,
    currentState: { ...lock, doc }
  })
  assert.equal(resWrongPng.ok, false)
  assert.equal(resWrongPng.canDownload, false)
  assert.equal(resWrongPng.zipBytes, null)
  assert.ok(resWrongPng.errors.some(e => e.code === 'INVALID_PNG_DIMENSIONS'))

  // 4) Wrong map cell array length (INVALID_CELL_LENGTH)
  const docWrongCells = structuredClone(doc)
  docWrongCells.maps[0].layers[0].cells = docWrongCells.maps[0].layers[0].cells.slice(0, 5)
  const planWrongCells = computeReleasePlan(docWrongCells, {
    selection: { eventIds: ['evt_ferry_meet'] },
    options: { packName: '错尺寸地图包' },
    revisionLock: lock,
    assetBytesById
  })
  const resWrongCells = await writeFormalReleasePack(planWrongCells, docWrongCells, assetBytesById, {
    JSZip,
    currentState: { ...lock, doc: docWrongCells }
  })
  assert.equal(resWrongCells.ok, false)
  assert.equal(resWrongCells.canDownload, false)
  assert.equal(resWrongCells.zipBytes, null)
  assert.ok(resWrongCells.errors.some(e => e.code === 'INVALID_CELL_LENGTH'))

  // 5) Duplicate path & case collision (DUPLICATE_PATH / PATH_CASE_COLLISION)
  const resDupPath = await writeFormalReleasePack(validPlan, doc, assetBytesById, {
    JSZip,
    currentState: { ...lock, doc },
    transformEntries: entries => [...entries, { path: 'maps/map_ferry.json', bytes: entries.find(e => e.path === 'maps/map_ferry.json').bytes }]
  })
  assert.equal(resDupPath.ok, false)
  assert.equal(resDupPath.canDownload, false)
  assert.equal(resDupPath.zipBytes, null)
  assert.ok(resDupPath.errors.some(e => e.code === 'DUPLICATE_PATH'))

  // Colliding entity IDs that sanitize to identical ASCII path
  const docCollidingIds = structuredClone(doc)
  docCollidingIds.maps.push({
    ...structuredClone(doc.maps[0]),
    id: 'MAP_FERRY',
    name: '大写冲突地图'
  })
  const planCollide = computeReleasePlan(docCollidingIds, {
    selection: { mapIds: ['map_ferry', 'MAP_FERRY'] },
    options: { packName: '冲突包' },
    revisionLock: lock,
    assetBytesById
  })
  const resCollide = await writeFormalReleasePack(planCollide, docCollidingIds, assetBytesById, {
    JSZip,
    currentState: { ...lock, doc: docCollidingIds }
  })
  assert.equal(resCollide.ok, false)
  assert.equal(resCollide.canDownload, false)
  assert.ok(resCollide.errors.some(e => e.code === 'DUPLICATE_PATH' || e.code === 'PATH_CASE_COLLISION'))

  // 6) Partial/truncated write: (a) missing manifest-declared file; (b) truncated file bytes; (c) truncated ZIP tail
  const resMissingFile = await writeFormalReleasePack(validPlan, doc, assetBytesById, {
    JSZip,
    currentState: { ...lock, doc },
    transformEntries: entries => entries.filter(e => e.path !== 'maps/map_town.json')
  })
  assert.equal(resMissingFile.ok, false)
  assert.equal(resMissingFile.canDownload, false)
  assert.ok(resMissingFile.errors.some(e => e.code === 'PARTIAL_WRITE'))

  const resTruncatedEntry = await writeFormalReleasePack(validPlan, doc, assetBytesById, {
    JSZip,
    currentState: { ...lock, doc },
    transformEntries: entries => entries.map(e =>
      e.path === 'maps/map_ferry.json' ? { path: e.path, bytes: e.bytes.subarray(0, 12) } : e
    )
  })
  assert.equal(resTruncatedEntry.ok, false)
  assert.equal(resTruncatedEntry.canDownload, false)
  assert.ok(resTruncatedEntry.errors.some(e => e.code === 'PARTIAL_WRITE'))

  const resTruncatedZip = await writeFormalReleasePack(validPlan, doc, assetBytesById, {
    JSZip,
    currentState: { ...lock, doc },
    transformZipBytes: bytes => bytes.subarray(0, Math.floor(bytes.byteLength * 0.6))
  })
  assert.equal(resTruncatedZip.ok, false)
  assert.equal(resTruncatedZip.canDownload, false)
  assert.equal(resTruncatedZip.zipBytes, null)
  assert.ok(resTruncatedZip.errors.some(e => e.code === 'PARTIAL_WRITE'))

  // 7) Absolute host path leak & source manuscript leak blocked by self-check
  const resAbsLeak = await writeFormalReleasePack(validPlan, doc, assetBytesById, {
    JSZip,
    currentState: { ...lock, doc },
    transformEntries: entries => {
      const next = entries.map(e => {
        if (e.path !== 'events/index.json') return e
        const parsed = JSON.parse(textDecoder.decode(e.bytes))
        parsed[0].summary = '位于 C:\\Users\\dev\\secret.txt 的剧情'
        return { path: e.path, bytes: textEncoder.encode(JSON.stringify(parsed, null, 2) + '\n') }
      })
      // Re-sync manifest hashes so leak check itself is exercised cleanly
      const mIdx = next.findIndex(e => e.path === 'manifest.json')
      const m = JSON.parse(textDecoder.decode(next[mIdx].bytes))
      for (const f of m.files) {
        const match = next.find(e => e.path === f.path)
        f.size = match.bytes.byteLength
        f.sha256 = sha256Hex(match.bytes)
      }
      next[mIdx] = { path: 'manifest.json', bytes: textEncoder.encode(JSON.stringify(m, null, 2) + '\n') }
      return next
    }
  })
  assert.equal(resAbsLeak.ok, false)
  assert.equal(resAbsLeak.canDownload, false)
  assert.ok(resAbsLeak.errors.some(e => e.code === 'ABSOLUTE_PATH_LEAK'))

  const resSourceLeak = await writeFormalReleasePack(validPlan, doc, assetBytesById, {
    JSZip,
    currentState: { ...lock, doc },
    transformEntries: entries => {
      const next = entries.map(e => {
        if (e.path !== 'events/index.json') return e
        const parsed = JSON.parse(textDecoder.decode(e.bytes))
        parsed[0].sources = [{ id: 'src_leaked', text: '绝密正文' }]
        return { path: e.path, bytes: textEncoder.encode(JSON.stringify(parsed, null, 2) + '\n') }
      })
      const mIdx = next.findIndex(e => e.path === 'manifest.json')
      const m = JSON.parse(textDecoder.decode(next[mIdx].bytes))
      for (const f of m.files) {
        const match = next.find(e => e.path === f.path)
        f.size = match.bytes.byteLength
        f.sha256 = sha256Hex(match.bytes)
      }
      next[mIdx] = { path: 'manifest.json', bytes: textEncoder.encode(JSON.stringify(m, null, 2) + '\n') }
      return next
    }
  })
  assert.equal(resSourceLeak.ok, false)
  assert.equal(resSourceLeak.canDownload, false)
  assert.ok(resSourceLeak.errors.some(e => e.code === 'SOURCE_MANUSCRIPT_LEAK'))

  // Direct verifyWrittenZip on corrupted/truncated bytes also reports PARTIAL_WRITE
  const badZipCheck = await verifyWrittenZip(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00]), null, JSZip)
  assert.equal(badZipCheck.ok, false)
  assert.equal(badZipCheck.errors[0].code, 'PARTIAL_WRITE')

  // Direct selfCheckFormalPack on non-ASCII filename reports UNSAFE_PACK_PATH
  const nonAsciiCheck = selfCheckFormalPack([{ path: 'maps/苇岸渡口.json', bytes: textEncoder.encode('{}') }])
  assert.equal(nonAsciiCheck.ok, false)
  assert.ok(nonAsciiCheck.errors.some(e => e.code === 'UNSAFE_PACK_PATH'))
})

test('R02-3 真实 Chrome 端到端：导出结果页先自检再下载、两次导出比对一致、重命名地图不改 ID 路径、缺件自检失败阻断下载并导出结构化错误报告', async () => {
  await withBrowserSession(async ({ page, url, root }) => {
    const { doc, sourceId, assetObjects, hashes } = await buildR02Fixture()
    const repo = createProjectRepository(root)
    const init = await repo.saveVersion({ rev: 0, data: createEmptyDocumentV2(doc.name) })
    for (const obj of assetObjects) {
      await repo.putObject(init.id, obj.sha256, obj.bytes, obj.contentType)
    }
    const saved = await repo.saveVersion({ id: init.id, rev: init.rev, data: doc })

    await page.goto(url, { waitUntil: 'networkidle' })
    await page.selectOption('#projects', saved.id)
    await page.waitForFunction(() => !document.getElementById('releaseWizardOpenBtn').hidden)

    // 1) Open Release Wizard, select evt_ferry_meet, click "生成并自检（结果页）"
    await page.click('#releaseWizardOpenBtn')
    await page.waitForSelector('#releaseWizardDialog[open]')
    await page.check('#rwEventsList input[data-entity-id="evt_ferry_meet"]')
    await page.waitForFunction(() => document.getElementById('rwSummary')?.dataset.canBuild === 'true')

    await page.click('#rwBuildCheckBtn')
    await page.waitForFunction(() =>
      document.getElementById('rwResultSection')?.hidden === false &&
      document.getElementById('rwResultSection')?.dataset.ok === 'true' &&
      document.getElementById('rwDownloadVerifiedBtn')?.disabled === false
    )

    const badgeText = await page.textContent('#rwResultBadge')
    assert.ok(badgeText.includes('自检通过'), '结果页必须显示自检通过')
    const metaText = await page.textContent('#rwResultMeta')
    assert.ok(metaText.includes('packforge-resource/2'), '结果页必须展示契约版本')

    const fileRows1 = await page.$$eval('#rwResultFiles .r02-file-row', rows =>
      rows.map(r => ({ path: r.dataset.path, size: Number(r.dataset.size), sha256: r.dataset.sha256 }))
    )
    assert.ok(fileRows1.length >= 9)
    assert.ok(fileRows1.some(r => r.path === 'maps/map_ferry.json'))
    assert.ok(fileRows1.some(r => r.path === 'assets/asset_tileset_ferry.png'))
    for (const r of fileRows1) {
      assert.match(r.path, /^[a-z0-9._/-]+$/, `浏览器结果页路径必须为 ASCII ID: ${r.path}`)
      assert.match(r.sha256, /^[0-9a-f]{64}$/)
      assert.ok(r.size > 0)
    }

    // 2) Download Export #1, wait >1.1s so ZIP DOS timestamp advances, build & download Export #2 -> compareUnpackedPacks MUST match!
    const [dl1] = await Promise.all([
      page.waitForEvent('download'),
      page.click('#rwDownloadVerifiedBtn')
    ])
    const zipBytes1 = fs.readFileSync(await dl1.path())

    await new Promise(r => setTimeout(r, 2100))
    await page.click('#rwBuildCheckBtn')
    await page.waitForFunction(() =>
      document.getElementById('rwResultSection')?.dataset.ok === 'true' &&
      document.getElementById('rwDownloadVerifiedBtn')?.disabled === false
    )
    const [dl2] = await Promise.all([
      page.waitForEvent('download'),
      page.click('#rwDownloadVerifiedBtn')
    ])
    const zipBytes2 = fs.readFileSync(await dl2.path())

    const cmp = await compareUnpackedPacks(zipBytes1, zipBytes2, JSZip)
    assert.equal(cmp.ok, true)
    assert.equal(cmp.contentEqual, true, '浏览器两次导出解包路径与 SHA-256 必须完全一致')
    assert.equal(cmp.identicalPaths, true)
    assert.equal(cmp.identicalDigests, true)

    // Verify exported check report JSON
    const [dlReportOk] = await Promise.all([
      page.waitForEvent('download'),
      page.click('#rwExportReportBtn')
    ])
    const okReport = JSON.parse(fs.readFileSync(await dlReportOk.path(), 'utf8'))
    assert.equal(okReport.ok, true)
    assert.equal(okReport.format, PACK_FORMAT)
    assert.equal(okReport.errors.length, 0)

    // 3) Rename map in real UI ("苇岸渡口" -> "雨夜渡口") -> reopen wizard -> regenerate -> self-check -> ID path stays `maps/map_ferry.json`!
    await page.click('#rwCloseBtn')
    await page.click('#v2MapRenameBtn')
    await page.waitForSelector('#v2MapRenameDialog[open]')
    await page.fill('#v2MapRenameInput', '雨夜渡口')
    await page.click('#v2MapRenameOkBtn')
    await page.waitForFunction(() => !document.getElementById('v2MapRenameDialog').open)

    await page.click('#releaseWizardOpenBtn')
    await page.waitForSelector('#releaseWizardDialog[open]')
    // Stale result must immediately block download until regenerated!
    assert.equal(await page.evaluate(() => document.getElementById('rwDownloadVerifiedBtn').disabled), true)
    await page.click('#rwRegenerateBtn')
    await page.waitForFunction(() =>
      document.getElementById('rwSummary')?.dataset.canBuild === 'true' &&
      document.getElementById('rwStaleBanner')?.hidden === true
    )
    await page.click('#rwBuildCheckBtn')
    await page.waitForFunction(() =>
      document.getElementById('rwResultSection')?.dataset.ok === 'true' &&
      document.getElementById('rwDownloadVerifiedBtn')?.disabled === false
    )

    const fileRowsRenamed = await page.$$eval('#rwResultFiles .r02-file-row', rows => rows.map(r => r.dataset.path))
    assert.deepEqual(fileRowsRenamed, fileRows1.map(r => r.path), 'UI 重命名地图显示名后，包内所有 ID 文件路径保持不变')

    const [dlRenamed] = await Promise.all([
      page.waitForEvent('download'),
      page.click('#rwDownloadVerifiedBtn')
    ])
    const verifyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r02-ui-verify-'))
    try {
      const verified = await readAndVerifyPack(await dlRenamed.path(), { outDir: verifyDir })
      assert.equal(verified.ok, true)
      const mapsIdx = JSON.parse(fs.readFileSync(path.join(verifyDir, 'maps/index.json'), 'utf8'))
      assert.equal(mapsIdx.find(m => m.id === 'map_ferry').name, '雨夜渡口')
      assert.equal(mapsIdx.find(m => m.id === 'map_ferry').file, 'maps/map_ferry.json')
      const eventsText = fs.readFileSync(path.join(verifyDir, 'events/index.json'), 'utf8')
      assert.equal(eventsText.includes(sourceId), false)
    } finally {
      fs.rmSync(verifyDir, { recursive: true, force: true })
    }

    // 4) Delete tileset binary object on disk -> regenerate -> run self-check -> MUST fail, block download, and export JSON error report!
    fs.unlinkSync(path.join(root, saved.id, 'objects', hashes.tFerry))
    await page.click('#rwRegenerateBtn')
    await page.waitForFunction(() => document.getElementById('rwSummary')?.dataset.missingCount === '1')
    await page.click('#rwBuildCheckBtn')
    await page.waitForFunction(() =>
      document.getElementById('rwResultSection')?.hidden === false &&
      document.getElementById('rwResultSection')?.dataset.ok === 'false' &&
      Number(document.getElementById('rwResultSection')?.dataset.errorCount) > 0
    )

    const failBadge = await page.textContent('#rwResultBadge')
    assert.ok(failBadge.includes('自检失败'), '缺件自检必须显示自检失败')
    assert.equal(await page.evaluate(() => document.getElementById('rwDownloadVerifiedBtn').disabled), true, '自检失败必须阻止下载')
    const errText = await page.textContent('#rwResultErrors')
    assert.ok(errText.includes('MISSING_ASSET_BYTES') || errText.includes('asset_tileset_ferry'))

    const [dlReportFail] = await Promise.all([
      page.waitForEvent('download'),
      page.click('#rwExportReportBtn')
    ])
    const failReport = JSON.parse(fs.readFileSync(await dlReportFail.path(), 'utf8'))
    assert.equal(failReport.ok, false)
    assert.ok(failReport.errors.length > 0)
    assert.equal(failReport.errors[0].severity, 'error')
  })
})

test('R02-4 日程地点和方向依实际入包内容投影，读包拒绝悬空引用', async () => {
  const { doc, bytes } = sample()
  doc.assets[0].frames[0].direction = 'down'
  doc.assets[0].frames[0].durationMs = 100
  doc.maps[0].objects.push({ id: 'dock', kind: 'anchor', label: '渡口', x: 0, y: 0 })
  doc.activities.push({ id: 'work', name: '摆渡' })
  doc.characters.push({ id: 'c', name: '林舟', spriteId: 'atlas', spriteDirection: 'down',
    schedule: [{ id: 's', day: 0, startMinute: 480, endMinute: 720, mapId: 'first', anchorId: 'dock', activityId: 'work' }] })
  const assetBytesById = new Map([['atlas', bytes]])
  for (const options of [{}, { includeScheduleMaps: true }, { includeAnimations: false }]) {
    const plan = computeReleasePlan(doc, { selection: { characterIds: ['c'] }, options, assetBytesById })
    const result = await writeFormalReleasePack(plan, doc, assetBytesById, { JSZip })
    assert.equal(result.ok, true)
    const report = await readAndVerifyPack(result.zipBytes)
    const zip = await JSZip.loadAsync(result.zipBytes)
    const file = result.manifest.entries.characters
    const chars = JSON.parse(await zip.file(file).async('string'))
    const [person] = chars
    const [slot] = person.schedule
    assert.equal(slot.activityName, '摆渡')
    assert.equal(slot.mapId, options.includeScheduleMaps ? 'first' : undefined)
    assert.equal(slot.anchorId, options.includeScheduleMaps ? 'dock' : undefined)
    assert.equal(person.spriteDirection, options.includeAnimations === false ? undefined : 'down')
    assert.equal(report.counts.maps, options.includeScheduleMaps ? 1 : 0)
    const other = await buildReleasePackFromPlan(plan, doc, assetBytesById)
    assert.deepEqual(other.charactersIndex, chars)

    // Recompute the manifest to test reference checks independently of integrity checks.
    if (options.includeAnimations === false) person.spriteDirection = 'down'
    else if (options.includeScheduleMaps) slot.anchorId = 'missing'
    else slot.mapId = 'first'
    const content = textEncoder.encode(JSON.stringify(chars) + '\n')
    const manifest = result.manifest
    const entry = manifest.files.find(f => f.path === file)
    entry.sha256 = sha256Hex(content)
    entry.size = content.byteLength
    zip.file(file, content)
    zip.file('manifest.json', JSON.stringify(manifest) + '\n')
    const entries = await Promise.all(['manifest.json', ...manifest.files.map(f => f.path)].map(async path =>
      ({ path, bytes: await zip.file(path).async('uint8array') })))
    assert.ok(selfCheckFormalPack(entries).errors.some(e => e.code === 'DANGLING_REF'))
    const corrupt = await zip.generateAsync({ type: 'uint8array' })
    await assert.rejects(readAndVerifyPack(corrupt), /日程地图|日程锚点|方向帧/)
  }
})
