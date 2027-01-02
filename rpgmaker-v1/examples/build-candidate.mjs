#!/usr/bin/env node
/**
 * Reproducible local release candidate builder for PackForge Studio (R04).
 *
 * Generates ONLY local synthetic candidate artifacts under the target directory
 * (defaults to `examples/release-candidate/`). Never publishes, pushes, or
 * modifies any user project directory (`projects/`).
 *
 * Usage:
 *   node examples/build-candidate.mjs [--out <dir>]
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import JSZip from 'jszip'

import { createEmptyDocumentV2 } from '../src/core/schema.js'
import { sha256Hex } from '../src/core/hash.js'
import { encodeRgbaToPng } from '../src/pixel/document.js'
import { prepareSource, saveSource } from '../src/text/source.js'
import { createProjectRepository } from '../src/storage/repository.js'
import { exportProjectBackup, restoreBackupZip } from '../src/storage/backup.js'
import { computeReleasePlan } from '../src/export/plan.js'
import { writeFormalReleasePack } from '../src/export/write.js'

const require = createRequire(import.meta.url)
const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const projectRoot = path.resolve(scriptDir, '..')
const defaultOutDir = path.join(scriptDir, 'release-candidate')

const DIR_COLORS = {
  tl: [220, 30, 30, 255],
  tr: [30, 200, 50, 255],
  bl: [40, 80, 230, 255],
  br: [240, 210, 30, 255]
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
  const pngBytes = Buffer.from(await encodeRgbaToPng(width, height, rgba))
  return { pngBytes, sha256: sha256Hex(pngBytes) }
}

/**
 * Builds the compact synthetic demo project combining F4 two-layer linked maps,
 * directional/alpha pixel assets, F7 characters/events/CRLF source, and F8 leak
 * canaries in excluded fields (sources, hiddenSecret, characterNotes) so release
 * whitelist filtering can be verified on real candidate artifacts.
 */
async function buildSyntheticCandidateProject() {
  const f4Fixture = JSON.parse(
    fs.readFileSync(path.join(projectRoot, 'tests', 'fixtures', 'F4_maps', 'maps_fixture.json'), 'utf8')
  )
  const f7Expected = JSON.parse(
    fs.readFileSync(path.join(projectRoot, 'tests', 'fixtures', 'F7_narrative', 'expected.json'), 'utf8')
  )
  const f8Faults = JSON.parse(
    fs.readFileSync(path.join(projectRoot, 'tests', 'fixtures', 'F8_pack', 'fault_cases.json'), 'utf8')
  )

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

  const spriteFerryman = await makePng(32, 16, (x, y) => {
    const col = Math.floor(x / 16)
    const lx = x % 16
    if (lx === 0 || lx === 15 || y === 0 || y === 15) return [0, 0, 0, 0]
    if (col === 0) return [250, 130, 20, 255]
    if (lx >= 10 && lx <= 13 && y >= 4 && y <= 11) return [255, 255, 255, 128]
    return [210, 40, 190, 255]
  })

  const portraitApoth = await makePng(16, 16, (x, y) => {
    if (x === 0 && y === 0) return [0, 0, 0, 0]
    return [35, 175, 110, 255]
  })

  const doc = createEmptyDocumentV2('渡口合成候选工程')
  doc.assets = [
    {
      id: 'asset_f4_tiles',
      name: '渡口地砖图集.png',
      kind: 'tileset',
      sourceHash: tileset.sha256,
      currentHash: tileset.sha256,
      width: 64,
      height: 16,
      tags: ['tileset', 'demo'],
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
      tags: ['sprite', 'demo'],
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
      tags: ['portrait', 'demo']
    }
  ]

  const f4Ferry = f4Fixture.linkedMaps.find(m => m.id === 'map_ferry')
  const f4Indoor = f4Fixture.linkedMaps.find(m => m.id === 'map_indoor')
  const fw = f4Ferry.width
  const fh = f4Ferry.height

  const ferryGround = new Array(fw * fh).fill(null).map(() => ({
    assetId: 'asset_f4_tiles', frameId: 'f_ground', h: false, v: false, d: false
  }))
  ferryGround[0] = { assetId: 'asset_f4_tiles', frameId: 'f_corner_dir', h: false, v: false, d: false }
  ferryGround[fw - 1] = { assetId: 'asset_f4_tiles', frameId: 'f_corner_dir', h: true, v: false, d: false }
  ferryGround[(fh - 1) * fw] = { assetId: 'asset_f4_tiles', frameId: 'f_corner_dir', h: false, v: true, d: false }
  ferryGround[(fh - 1) * fw + (fw - 1)] = null

  const ferryDecor = new Array(fw * fh).fill(null)
  ferryDecor[1 * fw + 2] = { assetId: 'asset_f4_tiles', frameId: 'f_semi_decor', h: false, v: false, d: false }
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

  doc.activities = [
    { id: 'act_ferry_watch', name: '渡口守船' }
  ]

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
        {
          id: 'sched_dock',
          day: 0,
          startMinute: 360,
          endMinute: 720,
          mapId: 'map_ferry',
          anchorId: 'anc_ferry_dock',
          activityId: 'act_ferry_watch'
        }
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

  const sourceText =
    '第一章 渡口初遇\r\n' +
    '渡口的林舟，乳名阿舟，是摆渡人。北镇另有一位同名的林舟，是药师。\r\n' +
    '第二章 分别与归来\r\n' +
    '三月初，阿舟在渡口遇见药师。次日，两人分别。数年后，药师独自返回。\r\n' +
    `合成原文金丝雀：${f8Faults.leakCanaries.syntheticSourceText}\r\n`
  const sourceBytes = Buffer.from(sourceText, 'utf8')
  const preparedSource = prepareSource(sourceBytes, 'ferry_demo_story.txt', 'utf-8')
  const docWithSource = saveSource(doc, preparedSource.source, 'proj_ferry_demo')

  docWithSource.events = [
    {
      id: 'evt_first_meeting',
      title: '渡口初遇',
      kind: 'history',
      time: { type: 'exact', raw: '三月初', precision: 'month', month: 3 },
      participants: ['char_linzhou_ferryman', 'char_linzhou_apothecary'],
      mapId: 'map_ferry',
      locationText: '渡口',
      causes: [],
      effects: ['evt_parting'],
      summary: '三月初，阿舟在渡口遇见药师。',
      evidence: [{ sourceId: preparedSource.source.id, revision: preparedSource.source.revision, start: 40, end: 56 }]
    },
    {
      id: 'evt_parting',
      title: '次日分别',
      kind: 'history',
      time: { type: 'relative', raw: '次日', anchorId: 'evt_first_meeting', offsetDays: 1 },
      participants: ['char_linzhou_ferryman', 'char_linzhou_apothecary'],
      mapId: 'map_ferry',
      locationText: '渡口',
      causes: ['evt_first_meeting'],
      effects: ['evt_return'],
      summary: '次日，两人分别。',
      evidence: [{ sourceId: preparedSource.source.id, revision: preparedSource.source.revision, start: 56, end: 64 }]
    },
    {
      id: 'evt_return',
      title: '药师独自返回',
      kind: 'history',
      time: { type: 'relative', raw: '数年后', anchorId: 'evt_parting', offsetDays: null },
      participants: ['char_linzhou_apothecary'],
      mapId: 'map_indoor',
      locationText: '渡口室内',
      causes: ['evt_parting'],
      effects: [],
      summary: '数年后，药师独自返回。',
      evidence: [{ sourceId: preparedSource.source.id, revision: preparedSource.source.revision, start: 64, end: 76 }]
    }
  ]

  docWithSource.extensions = {
    ...(docWithSource.extensions || {}),
    characterNotes: {
      char_linzhou_ferryman: f8Faults.leakCanaries.privateEditorNote
    }
  }

  const objectsByHash = new Map([
    [tileset.sha256, tileset.pngBytes],
    [spriteFerryman.sha256, spriteFerryman.pngBytes],
    [portraitApoth.sha256, portraitApoth.pngBytes],
    [preparedSource.source.hash, sourceBytes]
  ])

  const assetBytesById = new Map([
    ['asset_f4_tiles', tileset.pngBytes],
    ['asset_sprite_ferryman', spriteFerryman.pngBytes],
    ['asset_portrait_apoth', portraitApoth.pngBytes]
  ])

  return { docV1: docWithSource, objectsByHash, assetBytesById }
}

function getToolVersions() {
  const pkg = require(path.join(projectRoot, 'package.json'))
  const jszipPkg = require(path.join(projectRoot, 'node_modules', 'jszip', 'package.json'))
  const xnbPkg = require(path.join(projectRoot, 'node_modules', 'xnb', 'package.json'))
  let playwrightVersion = null
  try {
    playwrightVersion = require(path.join(projectRoot, 'node_modules', 'playwright-core', 'package.json')).version
  } catch {
    playwrightVersion = null
  }
  return {
    packageName: pkg.name,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    dependencies: {
      jszip: jszipPkg.version,
      xnb: xnbPkg.version
    },
    devDependencies: {
      'playwright-core': playwrightVersion
    }
  }
}

export async function buildReleaseCandidate(outDir = defaultOutDir) {
  const resolvedOut = path.resolve(outDir)
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-r04-build-'))
  try {
    const repoDir = path.join(tempRoot, 'repo')
    const restoreDir = path.join(tempRoot, 'restore-check')
    const consumerDir = path.join(tempRoot, 'consumer-no-editor')
    const consumerOutDir = path.join(tempRoot, 'consumer-out')
    fs.mkdirSync(repoDir, { recursive: true })
    fs.mkdirSync(restoreDir, { recursive: true })

    const { docV1, objectsByHash, assetBytesById } = await buildSyntheticCandidateProject()

    // 1. Persist synthetic project into isolated repository with 2 revisions (v1 -> v2)
    const repo = createProjectRepository(repoDir)
    const objectPayload = [...objectsByHash.entries()].map(([sha256, bytes]) => ({
      sha256,
      bytes,
      contentType: sha256 === docV1.sources[0].hash ? 'text/plain; charset=utf-8' : 'image/png'
    }))
    const created = await repo.saveVersion({ rev: 0, data: docV1, objects: objectPayload })

    const docV2 = structuredClone(docV1)
    docV2.maps[0].name = '渡口（主场景）'
    const saved = await repo.saveVersion({ id: created.id, rev: created.rev, data: docV2 })

    // 2. Export local project backup ZIP (with history v1..v2) and verify round-trip restore
    const backup = await exportProjectBackup(repo, created.id, { includeHistory: true })
    const restoreRepo = createProjectRepository(restoreDir)
    const restored = await restoreBackupZip(restoreRepo, backup.zipBuffer)
    if (restored.id === created.id) {
      throw new Error('备份恢复必须分配新的工程 UUID')
    }
    if (restored.headRev !== 2 || restored.data.maps.length !== 2 || restored.data.characters.length !== 2) {
      throw new Error('备份恢复后的修订历史或实体数量校验失败')
    }

    // 3. Build formal packforge-resource/2 ZIP from restored project state
    const lock = { projectId: restored.id, rev: restored.headRev, editSeq: 1, dirty: false }
    const plan = computeReleasePlan(restored.data, {
      selection: { eventIds: ['evt_first_meeting', 'evt_parting', 'evt_return'] },
      options: {
        packName: '渡口合成发行候选包',
        includeStandaloneFrames: false,
        includeHiddenSecret: false
      },
      revisionLock: lock,
      assetBytesById
    })
    if (!plan.canBuild) {
      throw new Error(`发行依赖计算失败: ${JSON.stringify(plan.blockingIssues)}`)
    }

    const formal = await writeFormalReleasePack(plan, restored.data, assetBytesById, {
      JSZip,
      currentState: { ...lock, doc: restored.data }
    })
    if (!formal.ok || !formal.canDownload) {
      throw new Error(`正式包写入校验失败: ${JSON.stringify(formal.errors || formal)}`)
    }

    // 4. Write candidate ZIPs into outDir
    await fsp.mkdir(resolvedOut, { recursive: true })
    const backupPath = path.join(resolvedOut, 'ferry-demo-backup.zip')
    const packPath = path.join(resolvedOut, 'ferry-demo-pack.zip')
    await fsp.writeFile(backupPath, backup.zipBuffer)
    await fsp.writeFile(packPath, formal.zipBytes)

    // 5. Run standalone zero-editor consumer in isolated directory to generate readback report & rendered PNGs
    fs.mkdirSync(path.join(consumerDir, 'node_modules'), { recursive: true })
    fs.writeFileSync(path.join(consumerDir, 'package.json'), JSON.stringify({ type: 'module' }) + '\n')
    fs.symlinkSync(
      path.join(projectRoot, 'node_modules', 'jszip'),
      path.join(consumerDir, 'node_modules', 'jszip'),
      process.platform === 'win32' ? 'junction' : 'dir'
    )
    const standaloneScript = path.join(consumerDir, 'read-pack.js')
    fs.copyFileSync(path.join(projectRoot, 'tools', 'read-pack.js'), standaloneScript)

    const cli = spawnSync(
      process.execPath,
      [standaloneScript, packPath, '--out', consumerOutDir, '--render', '--event', 'evt_first_meeting', '--json'],
      { cwd: consumerDir, encoding: 'utf8' }
    )
    if (cli.status !== 0) {
      throw new Error(`独立消费器读回失败 (exit ${cli.status}): ${cli.stderr || cli.stdout}`)
    }
    const rawReport = JSON.parse(cli.stdout)

    // Sanitize absolute temp paths to repo-relative paths for clean handover artifacts
    const sanitizedReport = {
      ...rawReport,
      extractedTo: 'examples/release-candidate/unpacked',
      zipPath: 'examples/release-candidate/ferry-demo-pack.zip'
    }

    const renderedOutDir = path.join(resolvedOut, 'rendered')
    await fsp.rm(renderedOutDir, { recursive: true, force: true })
    await fsp.cp(path.join(consumerOutDir, 'rendered'), renderedOutDir, { recursive: true })

    const readbackReportPath = path.join(resolvedOut, 'readback-report.json')
    await fsp.writeFile(readbackReportPath, JSON.stringify(sanitizedReport, null, 2) + '\n', 'utf8')

    // 6. Collect artifact inventory & SHA-256 digests
    const artifactFiles = [
      'ferry-demo-backup.zip',
      'ferry-demo-pack.zip',
      'readback-report.json',
      'rendered/0.png',
      'rendered/1.png',
      'rendered/characters/char_linzhou_ferryman.png',
      'rendered/characters/char_linzhou_apothecary.png'
    ]
    const artifacts = {}
    for (const rel of artifactFiles) {
      const full = path.join(resolvedOut, rel)
      const bytes = await fsp.readFile(full)
      artifacts[rel] = {
        size: bytes.length,
        sha256: sha256Hex(bytes)
      }
    }

    const versionsPayload = {
      releaseCandidate: 'R04-local-synthetic-candidate',
      scope: 'local_only_no_external_receiver_claimed',
      formats: {
        project: 'format: 2',
        backup: 'packforge-backup/1',
        releasePack: 'packforge-resource/2'
      },
      environment: getToolVersions(),
      reproducibleCommands: {
        buildCandidate: 'node examples/build-candidate.mjs',
        standaloneReadPack: 'node tools/read-pack.js examples/release-candidate/ferry-demo-pack.zip --out <空目录> --render --event evt_first_meeting --json',
        minimalReaderExample: 'node examples/read-example.mjs examples/release-candidate/ferry-demo-pack.zip --event evt_first_meeting',
        taskTestR04: 'npm run test:task -- R04',
        fullTestSuite: 'npm test',
        prototypeChecks: 'node checks.js'
      },
      artifacts
    }

    const versionsPath = path.join(resolvedOut, 'versions.json')
    await fsp.writeFile(versionsPath, JSON.stringify(versionsPayload, null, 2) + '\n', 'utf8')

    return {
      outDir: resolvedOut,
      backupRev: saved.rev,
      restoredRev: restored.headRev,
      artifacts,
      versions: versionsPayload,
      report: sanitizedReport
    }
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true })
  }
}

function parseArgs(argv) {
  let outDir = defaultOutDir
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out') {
      outDir = argv[i + 1]
      i++
    }
  }
  return { outDir }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { outDir } = parseArgs(process.argv.slice(2))
  buildReleaseCandidate(outDir)
    .then(res => {
      console.log(JSON.stringify({
        ok: true,
        outDir: path.relative(projectRoot, res.outDir) || res.outDir,
        artifacts: res.artifacts
      }, null, 2))
    })
    .catch(err => {
      console.error(`[build-candidate] ${err.message}`)
      process.exit(1)
    })
}
