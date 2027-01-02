import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import JSZip from 'jszip'

import { sha256Hex } from '../../src/core/hash.js'
import { createProjectRepository } from '../../src/storage/repository.js'
import { inspectBackupZip, restoreBackupZip } from '../../src/storage/backup.js'
import { compareUnpackedPacks } from '../../src/export/write.js'
import { buildReleaseCandidate } from '../../examples/build-candidate.mjs'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const candidateDir = path.join(projectRoot, 'examples', 'release-candidate')
const jszipPackageDir = path.join(projectRoot, 'node_modules', 'jszip')
const f8Faults = JSON.parse(fs.readFileSync(path.join(projectRoot, 'tests', 'fixtures', 'F8_pack', 'fault_cases.json'), 'utf8'))

function createEditorFreeScriptDir(t, sourceScriptPath, destFilename) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-r04-no-editor-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module' }) + '\n')
  fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true })
  fs.symlinkSync(jszipPackageDir, path.join(dir, 'node_modules', 'jszip'), process.platform === 'win32' ? 'junction' : 'dir')
  const scriptPath = path.join(dir, destFilename)
  fs.copyFileSync(sourceScriptPath, scriptPath)
  assert.equal(fs.existsSync(path.join(dir, 'src')), false)
  assert.equal(fs.existsSync(path.join(dir, 'app.js')), false)
  assert.equal(fs.existsSync(path.join(dir, 'server.js')), false)
  return { dir, scriptPath }
}

test('R04-1: handover docs, candidate inventory, version manifest, zero absolute path and zero canary leaks', async () => {
  const readmePath = path.join(projectRoot, 'README.md')
  const formatPath = path.join(projectRoot, 'docs', 'format.md')
  const compatPath = path.join(projectRoot, 'docs', 'compatibility.md')
  const readExamplePath = path.join(projectRoot, 'examples', 'read-example.mjs')
  const buildScriptPath = path.join(projectRoot, 'examples', 'build-candidate.mjs')

  for (const p of [readmePath, formatPath, compatPath, readExamplePath, buildScriptPath]) {
    assert.equal(fs.existsSync(p), true, `missing handover file: ${path.relative(projectRoot, p)}`)
  }

  const readme = fs.readFileSync(readmePath, 'utf8')
  // Required sections & constraints from R04 ticket
  assert.match(readme, /安装与启动|安装依赖/)
  assert.match(readme, /从素材到发行包的端到端演练/)
  assert.match(readme, /格式定义/)
  assert.match(readme, /读取示例/)
  assert.match(readme, /恢复、迁移/)
  assert.match(readme, /已知限制与逐项未验证清单/)
  assert.match(readme, /本地发布候选/)
  assert.match(readme, /不假定与 AIRP/)
  assert.match(readme, /真实.*XNB|压缩纹理/)
  assert.match(readme, /M09/)
  assert.match(readme, /Windows/)

  // Standalone example reader MUST have zero editor imports
  const readExampleSrc = fs.readFileSync(readExamplePath, 'utf8')
  assert.equal(readExampleSrc.includes('../src/'), false, 'examples/read-example.mjs must not import editor modules')
  assert.equal(readExampleSrc.includes('app.js'), false)
  assert.equal(readExampleSrc.includes('server.js'), false)

  // Verify versions.json matches every delivered candidate artifact's exact size & SHA-256
  const versionsPath = path.join(candidateDir, 'versions.json')
  assert.equal(fs.existsSync(versionsPath), true)
  const versionsText = fs.readFileSync(versionsPath, 'utf8')
  const versions = JSON.parse(versionsText)
  assert.equal(versions.releaseCandidate, 'R04-local-synthetic-candidate')
  assert.equal(versions.scope, 'local_only_no_external_receiver_claimed')
  assert.equal(versions.formats.backup, 'packforge-backup/1')
  assert.equal(versions.formats.releasePack, 'packforge-resource/2')
  assert.ok(versions.environment?.node?.startsWith('v'))
  assert.ok(versions.environment?.dependencies?.jszip)
  assert.ok(versions.environment?.dependencies?.xnb)

  const expectedFiles = [
    'ferry-demo-backup.zip',
    'ferry-demo-pack.zip',
    'readback-report.json',
    'rendered/0.png',
    'rendered/1.png',
    'rendered/characters/char_linzhou_ferryman.png',
    'rendered/characters/char_linzhou_apothecary.png'
  ]
  for (const rel of expectedFiles) {
    const full = path.join(candidateDir, rel)
    assert.equal(fs.existsSync(full), true, `missing candidate artifact: ${rel}`)
    const bytes = fs.readFileSync(full)
    const entry = versions.artifacts[rel]
    assert.ok(entry, `versions.json missing artifact record: ${rel}`)
    assert.equal(entry.size, bytes.length, `size mismatch for ${rel}`)
    assert.equal(entry.sha256, sha256Hex(bytes), `sha256 mismatch for ${rel}`)
  }

  // Handover JSON artifacts & release ZIP must NOT leak local absolute paths or F8 leak canaries
  const absPathRe = /\/app\/|\/home\/|\/Users\/|\/tmp\/pf-|[A-Za-z]:\\/
  const readbackText = fs.readFileSync(path.join(candidateDir, 'readback-report.json'), 'utf8')
  assert.equal(absPathRe.test(readbackText), false, 'readback-report.json must not contain local absolute paths')
  assert.equal(absPathRe.test(versionsText), false, 'versions.json must not contain local absolute paths')

  const canaries = Object.values(f8Faults.leakCanaries)
  for (const canary of canaries) {
    assert.equal(readbackText.includes(canary), false, `canary leaked in readback-report.json: ${canary}`)
    assert.equal(versionsText.includes(canary), false, `canary leaked in versions.json: ${canary}`)
  }

  const packZip = await JSZip.loadAsync(fs.readFileSync(path.join(candidateDir, 'ferry-demo-pack.zip')))
  for (const [name, file] of Object.entries(packZip.files)) {
    if (file.dir || !name.endsWith('.json')) continue
    const text = await file.async('string')
    assert.equal(absPathRe.test(text), false, `absolute path leaked in ${name}`)
    for (const canary of canaries) {
      assert.equal(text.includes(canary), false, `canary ${canary} leaked in release pack ${name}`)
    }
  }
})

test('R04-2: delivered backup restores cleanly, release pack passes editor-free readback/example and rejects tamper', async t => {
  const backupBytes = fs.readFileSync(path.join(candidateDir, 'ferry-demo-backup.zip'))
  const packBytes = fs.readFileSync(path.join(candidateDir, 'ferry-demo-pack.zip'))

  // 1) Inspect and restore delivered backup ZIP into isolated temp repository
  const inspected = await inspectBackupZip(backupBytes)
  assert.equal(inspected.canRestore, true)
  assert.equal(inspected.summary.format, 'packforge-backup/1')
  assert.equal(inspected.summary.includeHistory, true)
  assert.deepEqual(inspected.summary.historyRevs, [1, 2])
  assert.equal(inspected.summary.objectCount, 4)

  const restoreRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-r04-restore-'))
  t.after(() => fs.rmSync(restoreRoot, { recursive: true, force: true }))
  const repo = createProjectRepository(restoreRoot)
  const restored = await restoreBackupZip(repo, backupBytes)
  assert.notEqual(restored.id, inspected.summary.sourceProjectId, 'restore must allocate a fresh project UUID')
  assert.equal(restored.headRev, 2)
  assert.equal(restored.data.format, 2)
  assert.equal(restored.data.maps.length, 2)
  assert.equal(restored.data.maps[0].id, 'map_ferry')
  assert.equal(restored.data.maps[0].name, '渡口（主场景）')
  assert.equal(restored.data.characters.length, 2)
  assert.equal(restored.data.events.length, 3)
  assert.equal(restored.data.sources.length, 1)

  // Verify revision v1 history preserved original map display name before v2 rename
  const rev1 = await repo.readVersion(restored.id, 1)
  assert.equal(rev1.data.maps[0].name, '渡口')

  // 2) Backup restore MUST reject formal release pack with 422
  await assert.rejects(
    () => restoreBackupZip(repo, packBytes),
    err => err?.status === 422
  )

  // 3) Run tools/read-pack.js in editor-free temp directory on delivered ferry-demo-pack.zip
  const consumer = createEditorFreeScriptDir(t, path.join(projectRoot, 'tools', 'read-pack.js'), 'read-pack.js')
  const unpackDir = path.join(consumer.dir, 'unpacked')
  const cli = spawnSync(
    process.execPath,
    [consumer.scriptPath, path.join(candidateDir, 'ferry-demo-pack.zip'), '--out', unpackDir, '--render', '--event', 'evt_first_meeting', '--json'],
    { cwd: consumer.dir, encoding: 'utf8' }
  )
  assert.equal(cli.status, 0, cli.stderr || cli.stdout)
  const liveReport = JSON.parse(cli.stdout)
  const deliveredReport = JSON.parse(fs.readFileSync(path.join(candidateDir, 'readback-report.json'), 'utf8'))

  assert.equal(liveReport.ok, true)
  assert.deepEqual(liveReport.counts, deliveredReport.counts)
  assert.deepEqual(liveReport.manifestFiles, deliveredReport.manifestFiles)
  assert.deepEqual(liveReport.selectedEvent, deliveredReport.selectedEvent)

  for (const relPng of [
    'rendered/0.png',
    'rendered/1.png',
    'rendered/characters/char_linzhou_ferryman.png',
    'rendered/characters/char_linzhou_apothecary.png'
  ]) {
    const liveBuf = fs.readFileSync(path.join(unpackDir, relPng))
    const deliveredBuf = fs.readFileSync(path.join(candidateDir, relPng))
    assert.equal(sha256Hex(liveBuf), sha256Hex(deliveredBuf), `rendered PNG mismatch: ${relPng}`)
  }

  // 4) Run examples/read-example.mjs in editor-free temp directory on delivered ferry-demo-pack.zip
  const exampleRunner = createEditorFreeScriptDir(t, path.join(projectRoot, 'examples', 'read-example.mjs'), 'read-example.mjs')
  const exCli = spawnSync(
    process.execPath,
    [exampleRunner.scriptPath, path.join(candidateDir, 'ferry-demo-pack.zip'), '--event', 'evt_first_meeting'],
    { cwd: exampleRunner.dir, encoding: 'utf8' }
  )
  assert.equal(exCli.status, 0, exCli.stderr || exCli.stdout)
  const exOutput = JSON.parse(exCli.stdout)
  assert.equal(exOutput.format, 'packforge-resource/2')
  assert.equal(exOutput.counts.assets, 3)
  assert.equal(exOutput.counts.maps, 2)
  assert.equal(exOutput.counts.characters, 2)
  assert.equal(exOutput.counts.events, 3)
  assert.equal(exOutput.selectedEvent.id, 'evt_first_meeting')
  assert.deepEqual(
    exOutput.selectedEvent.participants.map(p => p.id),
    ['char_linzhou_ferryman', 'char_linzhou_apothecary']
  )
  assert.deepEqual(
    exOutput.selectedEvent.locatedMaps.map(m => m.id),
    ['map_ferry', 'map_indoor']
  )

  // 5) Negative check: tampering 1 byte of a PNG inside the candidate ZIP fails non-zero with zero output written
  const tamperedZip = await JSZip.loadAsync(packBytes)
  const pngBuf = Buffer.from(await tamperedZip.file('assets/asset_f4_tiles.png').async('uint8array'))
  pngBuf[pngBuf.length - 1] ^= 0xff
  tamperedZip.file('assets/asset_f4_tiles.png', pngBuf)
  const tamperedBytes = await tamperedZip.generateAsync({ type: 'nodebuffer' })
  const tamperedPath = path.join(consumer.dir, 'tampered.zip')
  fs.writeFileSync(tamperedPath, tamperedBytes)

  const tamperedOutDir = path.join(consumer.dir, 'tampered-out')
  const badReadPack = spawnSync(
    process.execPath,
    [consumer.scriptPath, tamperedPath, '--out', tamperedOutDir, '--json'],
    { cwd: consumer.dir, encoding: 'utf8' }
  )
  assert.notEqual(badReadPack.status, 0, 'tampered candidate pack must fail non-zero in read-pack.js')
  assert.equal(fs.existsSync(tamperedOutDir), false, 'failed unpack must not create partial output directory')

  const badExample = spawnSync(
    process.execPath,
    [exampleRunner.scriptPath, tamperedPath],
    { cwd: exampleRunner.dir, encoding: 'utf8' }
  )
  assert.notEqual(badExample.status, 0, 'tampered candidate pack must fail non-zero in read-example.mjs')
})

test('R04-3: build-candidate.mjs reproduces identical unpacked release pack and rendered PNGs without touching projects/', async t => {
  const regenDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-r04-regen-'))
  t.after(() => fs.rmSync(regenDir, { recursive: true, force: true }))

  const res = await buildReleaseCandidate(regenDir)
  assert.equal(res.backupRev, 2)
  assert.equal(res.restoredRev, 2)

  // Compare unpacked release pack entries (ignoring ZIP timestamps)
  const deliveredPack = fs.readFileSync(path.join(candidateDir, 'ferry-demo-pack.zip'))
  const regenPack = fs.readFileSync(path.join(regenDir, 'ferry-demo-pack.zip'))
  const diff = await compareUnpackedPacks(deliveredPack, regenPack, JSZip)
  assert.equal(diff.ok, true)
  assert.equal(diff.contentEqual, true, `rebuilt release pack diverged from delivered candidate: ${JSON.stringify(diff)}`)
  assert.equal(diff.identicalPaths, true)
  assert.equal(diff.identicalDigests, true)
  assert.deepEqual(diff.diffs, [])

  // Rendered PNGs and readback JSON must be byte-identical
  for (const rel of [
    'readback-report.json',
    'rendered/0.png',
    'rendered/1.png',
    'rendered/characters/char_linzhou_ferryman.png',
    'rendered/characters/char_linzhou_apothecary.png'
  ]) {
    const a = fs.readFileSync(path.join(candidateDir, rel))
    const b = fs.readFileSync(path.join(regenDir, rel))
    assert.equal(sha256Hex(a), sha256Hex(b), `regenerated artifact diverged: ${rel}`)
  }

  // Rebuilt backup ZIP must also inspect cleanly
  const regenBackup = fs.readFileSync(path.join(regenDir, 'ferry-demo-backup.zip'))
  const inspected = await inspectBackupZip(regenBackup)
  assert.equal(inspected.canRestore, true)
  assert.deepEqual(inspected.summary.historyRevs, [1, 2])

  // Routine projects/ directory must remain untouched (non-existent in clean workspace)
  assert.equal(fs.existsSync(path.join(projectRoot, 'projects')), false, 'R04 candidate generation must never create projects/')
})
