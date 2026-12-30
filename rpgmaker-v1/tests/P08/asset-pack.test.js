import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import JSZip from 'jszip'
import { createEmptyDocumentV2 } from '../../src/core/schema.js'
import { computeSlicePlan } from '../../src/assets/slice.js'
import { createWalkFramesFromSlices } from '../../src/pixel/frames.js'
import { decodePngToRgba } from '../../src/pixel/document.js'
import {
  RELEASE_PACK_FORMAT,
  describeExportableAssets,
  buildAssetReleasePackPlan,
  createAssetReleaseZip
} from '../../src/export/assets.js'
import { inspectBackupZip } from '../../src/storage/backup.js'
import { withBrowserSession } from '../helpers/browser.js'

const testDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(testDir, '../..')
const fixturesRoot = path.join(repoRoot, 'tests/fixtures')
const readerScript = path.join(repoRoot, 'tools/read-pack.js')

const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex')

function runReaderCli(zipPath, outDir, extraArgs = [], cwd = os.tmpdir()) {
  const res = spawnSync(
    process.execPath,
    [readerScript, zipPath, '--out', outDir, '--json', ...extraArgs],
    {
      cwd,
      encoding: 'utf8',
      timeout: 30_000
    }
  )
  let parsed = null
  const combined = (res.stdout || '').trim() || (res.stderr || '').trim()
  try {
    parsed = JSON.parse(combined)
  } catch {
    parsed = null
  }
  return {
    status: res.status,
    stdout: res.stdout,
    stderr: res.stderr,
    parsed
  }
}

async function createV2ProjectInBrowser(page, name) {
  await page.click('#add')
  await page.waitForSelector('#dialog[open]')
  await page.fill('#title', name)
  if (await page.isChecked('#demo')) await page.uncheck('#demo')
  if (!(await page.isChecked('#newV2'))) await page.check('#newV2')
  await page.click('#form button.primary')
  await page.waitForFunction(
    expected => document.querySelector('#name')?.value === expected && document.querySelector('#status')?.textContent?.includes('已保存'),
    name
  )
}

async function readDownloadBytes(download) {
  const tmpPath = await download.path()
  return fs.readFileSync(tmpPath)
}

async function buildZipFromDir(dirPath) {
  const zip = new JSZip()
  const walk = (abs, relPrefix) => {
    const entries = fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))
    for (const entry of entries) {
      const childAbs = path.join(abs, entry.name)
      const childRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) walk(childAbs, childRel)
      else zip.file(childRel, fs.readFileSync(childAbs))
    }
  }
  walk(dirPath, '')
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
}

test('P08-1: 独立读取器零编辑器依赖 + 同名 PNG 均可取回 + 透明格/帧时长/防泄露/缺件与改字节必败', async () => {
  // 1. Static check: standalone reader MUST NOT import any editor/app modules
  const readerSource = fs.readFileSync(readerScript, 'utf8')
  const importMatches = [...readerSource.matchAll(/^\s*import\b[^\n]*from\s+['"]([^'"]+)['"]/gm)].map(m => m[1])
  assert.ok(importMatches.length > 0)
  for (const spec of importMatches) {
    assert.ok(
      spec.startsWith('node:') || spec === 'jszip',
      `独立读取器禁止导入编辑器或工程模块，检测到非法依赖：${spec}`
    )
  }
  const dynamicCalls = [...readerSource.matchAll(/(?:\bimport\s*\(|\brequire\s*\()\s*['"]([^'"]+)['"]/g)].map(m => m[1])
  assert.deepEqual(dynamicCalls, [], `独立读取器禁止动态导入任何本地模块：${dynamicCalls.join(', ')}`)

  // 2. Load real fixtures F1 (two identically-named 草地.png), F2 (atlas 37x23), F3 (walk sheet 48x96)
  const grassAPath = path.join(fixturesRoot, 'F1_assets/dir_a/草地.png')
  const grassBPath = path.join(fixturesRoot, 'F1_assets/dir_b/草地.png')
  const atlasPath = path.join(fixturesRoot, 'F2_atlas/atlas_37x23.png')
  const walkPath = path.join(fixturesRoot, 'F3_pixel/walk_sheet_48x96.png')

  const f1Expected = JSON.parse(fs.readFileSync(path.join(fixturesRoot, 'F1_assets/expected.json'), 'utf8'))
  const f2Expected = JSON.parse(fs.readFileSync(path.join(fixturesRoot, 'F2_atlas/expected.json'), 'utf8'))
  const f3Expected = JSON.parse(fs.readFileSync(path.join(fixturesRoot, 'F3_pixel/expected.json'), 'utf8'))

  const grassABytes = fs.readFileSync(grassAPath)
  const grassBBytes = fs.readFileSync(grassBPath)
  const atlasBytes = fs.readFileSync(atlasPath)
  const walkBytes = fs.readFileSync(walkPath)

  assert.equal(sha256(grassABytes), f1Expected.validFiles[0].sha256)
  assert.equal(sha256(grassBBytes), f1Expected.validFiles[1].sha256)
  assert.equal(sha256(atlasBytes), f2Expected.atlas37x23.sha256)
  assert.equal(sha256(walkBytes), f3Expected.walkSheet.sha256)

  // 3. Build a v2 document with ZERO maps and ZERO characters + private leak canaries
  const doc = createEmptyDocumentV2('P08 素材交付工单测试')
  assert.equal(doc.maps.length, 0)
  assert.equal(doc.characters.length, 0)

  const LEAK_CANARIES = [
    'SYNTHETIC_SOURCE_TEXT_DO_NOT_EXPORT',
    'PRIVATE_EDITOR_NOTE_DO_NOT_EXPORT',
    'VIRTUAL_SECRET_TOKEN_0000'
  ]

  // Inject private editor-only data that MUST NOT appear in the release pack
  doc.sources.push({
    id: 'src_private_01',
    name: 'internal_draft.txt',
    text: LEAK_CANARIES[0],
    importedAt: '2026-01-01T00:00:00.000Z'
  })
  doc.extensions = {
    privateEditorNotes: LEAK_CANARIES[1],
    trash: [
      {
        asset: { id: 'asset_trashed_secret', name: LEAK_CANARIES[2], kind: 'other', currentHash: sha256(grassABytes) },
        trashedAt: '2026-01-01T00:00:00.000Z'
      }
    ]
  }

  // Slice F2 atlas
  const f2Slice = computeSlicePlan(37, 23, {
    cellW: 10,
    cellH: 9,
    marginLeft: 2,
    marginRight: 1,
    marginTop: 1,
    marginBottom: 2,
    spacingX: 2,
    spacingY: 2
  })
  assert.equal(f2Slice.ok, true)
  assert.equal(f2Slice.frames.length, 6)

  // Slice F3 walk sheet
  const walkDecoded = await decodePngToRgba(walkBytes)
  const walkSlice = computeSlicePlan(48, 96, { cellW: 16, cellH: 24 })
  assert.equal(walkSlice.ok, true)
  const walkBuilt = createWalkFramesFromSlices(walkSlice, {
    rgba: walkDecoded.pixels,
    rowDirections: ['down', 'left', 'right', 'up'],
    colDurationsMs: [80, 120, 200],
    renameByDirection: true
  })
  assert.equal(walkBuilt.ok, true)
  const f3Frames = walkBuilt.frames
  assert.equal(f3Frames.length, 12)

  doc.assets = [
    {
      id: 'asset_grass_a',
      name: '草地.png',
      kind: 'tile',
      sourceHash: sha256(grassABytes),
      currentHash: sha256(grassABytes),
      width: 16,
      height: 16,
      hasAlpha: true,
      alphaMode: 'rgba',
      byteSize: grassABytes.length,
      tags: ['terrain', LEAK_CANARIES[1]],
      sourcePath: `dir_a/草地.png/${LEAK_CANARIES[2]}`,
      frames: []
    },
    {
      id: 'asset_grass_b',
      name: '草地.png',
      kind: 'tile',
      sourceHash: sha256(grassBBytes),
      currentHash: sha256(grassBBytes),
      width: 16,
      height: 16,
      hasAlpha: true,
      alphaMode: 'rgba',
      byteSize: grassBBytes.length,
      tags: ['terrain-alt'],
      sourcePath: 'dir_b/草地.png',
      frames: []
    },
    {
      id: 'asset_atlas_f2',
      name: 'atlas_37x23.png',
      kind: 'tileset',
      sourceHash: sha256(atlasBytes),
      currentHash: sha256(atlasBytes),
      width: 37,
      height: 23,
      hasAlpha: true,
      alphaMode: 'rgba',
      byteSize: atlasBytes.length,
      tags: ['atlas'],
      sliceConfig: f2Slice.config,
      frames: f2Slice.frames
    },
    {
      id: 'asset_walk_f3',
      name: 'walk_sheet_48x96.png',
      kind: 'sprite',
      sourceHash: sha256(walkBytes),
      currentHash: sha256(walkBytes),
      width: 48,
      height: 96,
      hasAlpha: true,
      alphaMode: 'rgba',
      byteSize: walkBytes.length,
      tags: ['walk'],
      frames: f3Frames,
      animation: { loop: true }
    }
  ]

  const described = describeExportableAssets(doc)
  assert.equal(described.length, 4)
  assert.equal(described.find(a => a.id === 'asset_walk_f3').hasAnimation, true)

  const bytesById = new Map([
    ['asset_grass_a', grassABytes],
    ['asset_grass_b', grassBBytes],
    ['asset_atlas_f2', atlasBytes],
    ['asset_walk_f3', walkBytes]
  ])

  const plan = await buildAssetReleasePackPlan(doc, bytesById, {
    packName: '苇岸素材包 v1',
    includeAtlas: true,
    includeSingleFrames: true,
    includeAnimations: true
  })
  assert.equal(plan.ok, true)
  assert.equal(plan.manifest.format, RELEASE_PACK_FORMAT)
  assert.equal(plan.summary.assetCount, 4)
  // 1 (grass_a) + 1 (grass_b) + 6 (atlas) + 12 (walk) = 20 single-frame PNGs
  assert.equal(plan.summary.exportedFrameFileCount, 20)

  // Check ZERO leak canaries anywhere in text files
  for (const [filePath, bytes] of plan.filesMap.entries()) {
    if (filePath.endsWith('.json')) {
      const text = Buffer.from(bytes).toString('utf8')
      assert.equal(text.startsWith('\uFEFF'), false, `${filePath} must not have UTF-8 BOM`)
      for (const canary of LEAK_CANARIES) {
        assert.equal(text.includes(canary), false, `私密标记泄露至 ${filePath}: ${canary}`)
      }
    }
  }

  // Strict whitelist check on public asset fields
  const allowedAssetKeys = new Set(['id', 'name', 'kind', 'file', 'width', 'height', 'frames', 'animation'])
  for (const a of plan.assetsIndex) {
    for (const k of Object.keys(a)) {
      assert.ok(allowedAssetKeys.has(k), `意外泄露字段 assets[].${k}`)
    }
  }

  const built = await createAssetReleaseZip(plan, JSZip)
  assert.equal(built.ok, true)

  // 4. Execute standalone reader in an isolated temp directory with NO projects/ folder
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'packforge-p08-cli-'))
  try {
    assert.equal(fs.existsSync(path.join(tempRoot, 'projects')), false)
    const zipPath = path.join(tempRoot, 'release.zip')
    const outDir = path.join(tempRoot, 'extracted')
    const reportPath = path.join(tempRoot, 'report.json')
    fs.writeFileSync(zipPath, built.zipBytes)

    const res = runReaderCli(zipPath, outDir, ['--report', reportPath], tempRoot)
    assert.equal(res.status, 0, `独立读取器应返回 0，实际 ${res.status}: ${res.stderr}`)
    assert.ok(res.parsed?.ok)
    assert.equal(res.parsed.format, 'packforge-resource/2')
    assert.equal(res.parsed.assets.length, 4)

    // Verify report file written
    const savedReport = JSON.parse(fs.readFileSync(reportPath, 'utf8'))
    assert.equal(savedReport.ok, true)

    // Verify BOTH identically-named 草地.png were retrieved with exact original SHA-256s and distinct pixels
    const grasses = savedReport.assets.filter(a => a.name === '草地.png')
    assert.equal(grasses.length, 2)
    assert.notEqual(grasses[0].file, grasses[1].file)
    const grassById = new Map(grasses.map(g => [g.id, g]))
    const extA = fs.readFileSync(path.join(outDir, grassById.get('asset_grass_a').file))
    const extB = fs.readFileSync(path.join(outDir, grassById.get('asset_grass_b').file))
    assert.equal(sha256(extA), f1Expected.validFiles[0].sha256)
    assert.equal(sha256(extB), f1Expected.validFiles[1].sha256)
    assert.deepEqual(grassById.get('asset_grass_a').topLeftRgba, [255, 0, 0, 255])
    assert.deepEqual(grassById.get('asset_grass_b').topLeftRgba, [0, 0, 255, 255])

    // Verify F2 atlas transparent cell (index 1) and zero bleed
    const atlasReport = savedReport.assets.find(a => a.id === 'asset_atlas_f2')
    assert.equal(atlasReport.frameCount, 6)
    assert.equal(atlasReport.transparentFrameCount, 1)
    assert.equal(atlasReport.frames[0].transparent, false)
    assert.equal(atlasReport.frames[1].transparent, true)
    assert.equal(atlasReport.frames[1].singleFrameVerified, true)
    assert.deepEqual(atlasReport.frames[0].sampleCorners.topLeft, [220, 40, 40, 255])
    assert.deepEqual(atlasReport.frames[2].sampleCorners.topLeft, [40, 80, 220, 255])

    // Verify F3 walk sheet durations [80, 120, 200] & transparent walk_down_1
    const walkReport = savedReport.assets.find(a => a.id === 'asset_walk_f3')
    assert.equal(walkReport.frameCount, 12)
    assert.equal(walkReport.transparentFrameCount, 1)
    assert.deepEqual(walkReport.animation.directions, ['down', 'left', 'right', 'up'])
    assert.equal(walkReport.animation.loop, true)
    assert.deepEqual(
      walkReport.frames.filter(f => f.direction === 'down').map(f => f.durationMs),
      [80, 120, 200]
    )
    const down1 = walkReport.frames.find(f => f.id === 'walk_down_1')
    assert.equal(down1.transparent, true)
    assert.equal(down1.singleFrameVerified, true)
    assert.equal(fs.existsSync(path.join(outDir, down1.file)), true)

    // 5. Fault case A: non-empty --out directory MUST fail
    const nonEmptyRes = runReaderCli(zipPath, outDir, [], tempRoot)
    assert.notEqual(nonEmptyRes.status, 0)
    assert.equal(nonEmptyRes.parsed?.code, 'OUT_NOT_EMPTY')

    // 6. Fault case B: missing declared PNG file MUST fail with exact path & write nothing
    {
      const badZip = await JSZip.loadAsync(built.zipBytes)
      const missingTarget = grassById.get('asset_grass_b').file
      badZip.remove(missingTarget)
      const badZipPath = path.join(tempRoot, 'fault_missing.zip')
      const badOut = path.join(tempRoot, 'out_missing')
      fs.writeFileSync(badZipPath, await badZip.generateAsync({ type: 'uint8array' }))
      const r = runReaderCli(badZipPath, badOut, [], tempRoot)
      assert.notEqual(r.status, 0)
      assert.equal(r.parsed?.code, 'MISSING_DECLARED_FILE')
      assert.ok(r.parsed?.message.includes(missingTarget), `错误信息应包含缺失路径 ${missingTarget}`)
      assert.equal(fs.existsSync(badOut), false, '失败时不得向输出目录写出文件')
    }

    // 7. Fault case C: 1-byte tampered PNG file MUST fail with SHA-256 mismatch & exact path
    {
      const badZip = await JSZip.loadAsync(built.zipBytes)
      const targetPath = grassById.get('asset_grass_a').file
      const orig = new Uint8Array(await badZip.file(targetPath).async('uint8array'))
      orig[orig.length - 1] ^= 0x01
      badZip.file(targetPath, orig)
      const badZipPath = path.join(tempRoot, 'fault_tamper_png.zip')
      const badOut = path.join(tempRoot, 'out_tamper_png')
      fs.writeFileSync(badZipPath, await badZip.generateAsync({ type: 'uint8array' }))
      const r = runReaderCli(badZipPath, badOut, [], tempRoot)
      assert.notEqual(r.status, 0)
      assert.equal(r.parsed?.code, 'SHA256_MISMATCH')
      assert.ok(r.parsed?.message.includes(targetPath))
      assert.equal(fs.existsSync(badOut), false)
    }

    // 8. Fault case D: 1-byte tampered assets/index.json MUST fail
    {
      const badZip = await JSZip.loadAsync(built.zipBytes)
      const origText = await badZip.file('assets/index.json').async('string')
      badZip.file('assets/index.json', origText.replace('草地.png', '草地Xpng'))
      const badZipPath = path.join(tempRoot, 'fault_tamper_index.zip')
      const badOut = path.join(tempRoot, 'out_tamper_index')
      fs.writeFileSync(badZipPath, await badZip.generateAsync({ type: 'uint8array' }))
      const r = runReaderCli(badZipPath, badOut, [], tempRoot)
      assert.notEqual(r.status, 0)
      assert.equal(r.parsed?.code, 'SHA256_MISMATCH')
      assert.ok(r.parsed?.message.includes('assets/index.json'))
      assert.equal(fs.existsSync(badOut), false)
    }

    // 9. Fault case E: undeclared extra file in ZIP MUST fail
    {
      const badZip = await JSZip.loadAsync(built.zipBytes)
      badZip.file('assets/sneaky.txt', 'hello')
      const badZipPath = path.join(tempRoot, 'fault_extra.zip')
      const badOut = path.join(tempRoot, 'out_extra')
      fs.writeFileSync(badZipPath, await badZip.generateAsync({ type: 'uint8array' }))
      const r = runReaderCli(badZipPath, badOut, [], tempRoot)
      assert.notEqual(r.status, 0)
      assert.equal(r.parsed?.code, 'UNDECLARED_FILE')
      assert.equal(fs.existsSync(badOut), false)
    }

    // 10. Fault case F: path traversal `../escape.png` MUST fail
    {
      const badZip = new JSZip()
      badZip.file('../escape.png', grassABytes)
      badZip.file('manifest.json', JSON.stringify(plan.manifest))
      const badZipPath = path.join(tempRoot, 'fault_traversal.zip')
      const badOut = path.join(tempRoot, 'out_traversal')
      fs.writeFileSync(badZipPath, await badZip.generateAsync({ type: 'uint8array' }))
      const r = runReaderCli(badZipPath, badOut, [], tempRoot)
      assert.notEqual(r.status, 0)
      assert.equal(r.parsed?.code, 'INVALID_PATH')
      assert.equal(fs.existsSync(badOut), false)
    }

    // 11. Fault case G: case-colliding ZIP paths MUST fail
    {
      const badZip = await JSZip.loadAsync(built.zipBytes)
      badZip.file('ASSETS/INDEX.JSON', '{}')
      const badZipPath = path.join(tempRoot, 'fault_case.zip')
      const badOut = path.join(tempRoot, 'out_case')
      fs.writeFileSync(badZipPath, await badZip.generateAsync({ type: 'uint8array' }))
      const r = runReaderCli(badZipPath, badOut, [], tempRoot)
      assert.notEqual(r.status, 0)
      assert.equal(r.parsed?.code, 'ZIP_CASE_COLLISION')
      assert.equal(fs.existsSync(badOut), false)
    }

    // 12. Fault case H: unknown format version MUST fail
    {
      const badZip = await JSZip.loadAsync(built.zipBytes)
      const badManifest = { ...plan.manifest, format: 'packforge-resource/99' }
      badZip.file('manifest.json', JSON.stringify(badManifest, null, 2))
      const badZipPath = path.join(tempRoot, 'fault_format.zip')
      const badOut = path.join(tempRoot, 'out_format')
      fs.writeFileSync(badZipPath, await badZip.generateAsync({ type: 'uint8array' }))
      const r = runReaderCli(badZipPath, badOut, [], tempRoot)
      assert.notEqual(r.status, 0)
      assert.equal(r.parsed?.code, 'UNSUPPORTED_FORMAT')
      assert.equal(fs.existsSync(badOut), false)
    }

    // 13. Verify reader also passes on F8_pack/minimal_valid_pack (mutual door loop + characters + events)
    {
      const f8Dir = path.join(fixturesRoot, 'F8_pack/minimal_valid_pack')
      const f8ZipBytes = await buildZipFromDir(f8Dir)
      const f8ZipPath = path.join(tempRoot, 'f8_minimal.zip')
      const f8Out = path.join(tempRoot, 'f8_out')
      fs.writeFileSync(f8ZipPath, f8ZipBytes)
      const r = runReaderCli(f8ZipPath, f8Out, [], tempRoot)
      assert.equal(r.status, 0, `F8 minimal_valid_pack 应通过独立读取器校验: ${r.stderr}`)
      assert.equal(r.parsed?.ok, true)
      assert.equal(r.parsed?.counts?.maps, 2)
      assert.equal(r.parsed?.counts?.characters, 2)
      assert.equal(r.parsed?.counts?.events, 1)
    }
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('P08-2: 真实浏览器端到端导出素材发行包 -> 临时目录独立读取器完整校验同名 PNG/透明格/行走帧时长', async () => {
  const f1Expected = JSON.parse(fs.readFileSync(path.join(fixturesRoot, 'F1_assets/expected.json'), 'utf8'))
  const grassAPath = path.join(fixturesRoot, 'F1_assets/dir_a/草地.png')
  const grassBPath = path.join(fixturesRoot, 'F1_assets/dir_b/草地.png')
  const atlasPath = path.join(fixturesRoot, 'F2_atlas/atlas_37x23.png')
  const walkPath = path.join(fixturesRoot, 'F3_pixel/walk_sheet_48x96.png')

  await withBrowserSession(async ({ page, url }) => {
    await page.goto(url)
    await page.waitForSelector('#add')
    await createV2ProjectInBrowser(page, 'P08 浏览器导出测试')

    // Import two identically-named 草地.png sequentially
    await page.setInputFiles('#libFiles', [grassAPath])
    await page.waitForFunction(() => document.querySelector('#libCount')?.textContent === '1')
    await page.setInputFiles('#libFiles', [grassBPath])
    await page.waitForFunction(() => document.querySelector('#libCount')?.textContent === '2')

    // Import F2 atlas and F3 walk sheet
    await page.setInputFiles('#libFiles', [atlasPath, walkPath])
    await page.waitForFunction(() => document.querySelector('#libCount')?.textContent === '4')

    // Select atlas_37x23.png and slice it (10x9, margins L2 R1 T1 B2, spacing 2,2)
    await page.locator('#assetList .asset-item', { hasText: 'atlas_37x23.png' }).click()
    await page.click('#assetSliceBtn')
    await page.waitForSelector('#sliceDialog[open]')
    await page.fill('#sliceCellW', '10')
    await page.fill('#sliceCellH', '9')
    await page.fill('#sliceMarginL', '2')
    await page.fill('#sliceMarginR', '1')
    await page.fill('#sliceMarginT', '1')
    await page.fill('#sliceMarginB', '2')
    await page.fill('#sliceSpacingX', '2')
    await page.fill('#sliceSpacingY', '2')
    await page.dispatchEvent('#sliceSpacingY', 'input')
    await page.waitForFunction(() => document.querySelectorAll('#sliceFrameList .slice-frame-card').length === 6)
    await page.click('#sliceApplyBtn')
    await page.waitForFunction(() => !document.querySelector('#sliceDialog')?.open)

    // Select walk_sheet_48x96.png and configure 4x3 walk animation (80,120,200 ms)
    await page.locator('#assetList .asset-item', { hasText: 'walk_sheet_48x96.png' }).click()
    await page.click('#assetWalkAnimBtn')
    await page.waitForSelector('#walkAnimDialog[open]')
    await page.fill('#walkSliceW', '16')
    await page.fill('#walkSliceH', '24')
    await page.fill('#walkRowDirs', 'down,left,right,up')
    await page.fill('#walkColDurs', '80,120,200')
    await page.click('#walkInitSliceBtn')
    await page.waitForFunction(() => document.querySelectorAll('#walkFrameList .walk-frame-card').length === 12)
    await page.click('#walkApplyBtn')
    await page.waitForFunction(() => !document.querySelector('#walkAnimDialog')?.open)

    // Open Asset Release Pack export dialog via #libExportPackBtn
    await page.click('#libExportPackBtn')
    await page.waitForSelector('#assetPackDialog[open]')
    const listedCount = await page.locator('#packAssetList .pack-asset-row').count()
    assert.equal(listedCount, 4)
    assert.equal(await page.isChecked('#packIncludeAtlas'), true)
    assert.equal(await page.isChecked('#packIncludeFrames'), true)
    assert.equal(await page.isChecked('#packIncludeAnims'), true)

    // Export and capture real browser download ZIP
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.click('#packExportBtn')
    ])
    const zipBytes = await readDownloadBytes(download)
    assert.ok(zipBytes.length > 100)
    await page.waitForFunction(() => !document.querySelector('#assetPackDialog')?.open)

    // Verify in a clean temp directory WITHOUT projects/ using standalone tools/read-pack.js
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'packforge-p08-e2e-'))
    try {
      assert.equal(fs.existsSync(path.join(tempRoot, 'projects')), false)
      const zipPath = path.join(tempRoot, 'browser-release.zip')
      const outDir = path.join(tempRoot, 'extracted')
      fs.writeFileSync(zipPath, zipBytes)

      const res = runReaderCli(zipPath, outDir, [], tempRoot)
      assert.equal(res.status, 0, `浏览器导出的素材包未通过独立读取器校验: ${res.stderr}`)
      assert.equal(res.parsed?.ok, true)
      assert.equal(res.parsed.assets.length, 4)

      // Both identically-named 草地 assets retrieved with exact F1 hashes
      const grasses = res.parsed.assets.filter(a => a.name === '草地' || a.name === '草地.png')
      assert.equal(grasses.length, 2)
      assert.equal(grasses[0].name, grasses[1].name)
      assert.notEqual(grasses[0].file, grasses[1].file)
      const retrievedHashes = grasses.map(g => sha256(fs.readFileSync(path.join(outDir, g.file)))).sort()
      const expectedHashes = [f1Expected.validFiles[0].sha256, f1Expected.validFiles[1].sha256].sort()
      assert.deepEqual(retrievedHashes, expectedHashes)

      // F2 transparent cell verified
      const atlas = res.parsed.assets.find(a => a.name.startsWith('atlas_37x23'))
      assert.ok(atlas)
      assert.equal(atlas.frameCount, 6)
      assert.equal(atlas.transparentFrameCount, 1)
      assert.equal(atlas.frames[1].transparent, true)

      // F3 walk animation durations & transparent walk_down_1 verified
      const walk = res.parsed.assets.find(a => a.name.startsWith('walk_sheet_48x96'))
      assert.ok(walk)
      assert.equal(walk.frameCount, 12)
      assert.equal(walk.transparentFrameCount, 1)
      assert.deepEqual(
        walk.frames.filter(f => f.direction === 'down').map(f => f.durationMs),
        [80, 120, 200]
      )
      assert.equal(walk.frames.find(f => f.id === 'walk_down_1').transparent, true)
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true })
    }
  })
})

test('P08-3: 浏览器勾选筛选导出（关闭独立单帧 + 仅选部分素材）且 B07 工程备份恢复明确拒绝发行包 ZIP', async () => {
  const grassAPath = path.join(fixturesRoot, 'F1_assets/dir_a/草地.png')
  const grassBPath = path.join(fixturesRoot, 'F1_assets/dir_b/草地.png')

  await withBrowserSession(async ({ page, url }) => {
    await page.goto(url)
    await page.waitForSelector('#add')
    await createV2ProjectInBrowser(page, 'P08 筛选与边界隔离')

    await page.setInputFiles('#libFiles', [grassAPath])
    await page.waitForFunction(() => document.querySelector('#libCount')?.textContent === '1')
    await page.setInputFiles('#libFiles', [grassBPath])
    await page.waitForFunction(() => document.querySelector('#libCount')?.textContent === '2')

    // Open dialog, uncheck single frames and uncheck the second asset
    await page.click('#libExportPackBtn')
    await page.waitForSelector('#assetPackDialog[open]')
    await page.uncheck('#packIncludeFrames')
    await page.locator('#packAssetList .pack-asset-row input[type="checkbox"]').nth(1).uncheck()
    await page.fill('#packNameInput', '精选单图包')

    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.click('#packExportBtn')
    ])
    const zipBytes = await readDownloadBytes(download)

    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'packforge-p08-filter-'))
    try {
      const zipPath = path.join(tempRoot, 'filtered.zip')
      const outDir = path.join(tempRoot, 'out')
      fs.writeFileSync(zipPath, zipBytes)

      const res = runReaderCli(zipPath, outDir, [], tempRoot)
      assert.equal(res.status, 0, res.stderr)
      assert.equal(res.parsed.name, '精选单图包')
      assert.equal(res.parsed.assets.length, 1)
      // Single frames were disabled -> no assets/frames/ files in manifest
      assert.equal(
        res.parsed.manifestFiles.some(f => f.path.startsWith('assets/frames/')),
        false
      )

      // B07 backup inspector MUST reject this packforge-resource/2 release pack
      await assert.rejects(
        () => inspectBackupZip(zipBytes),
        err => err?.code === 'RELEASE_PACK_NOT_BACKUP' || /发行资源包|备份/.test(err?.message || '')
      )

      // Also verify HTTP /projects/backup/inspect rejects the release pack with 422
      const httpRes = await fetch(`${url}/projects/backup/inspect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/zip' },
        body: zipBytes
      })
      assert.equal(httpRes.status, 422)
      const body = await httpRes.json()
      assert.ok(/发行资源包|备份/.test(body.message || '') || body.code === 'RELEASE_PACK_NOT_BACKUP')
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true })
    }
  })
})
