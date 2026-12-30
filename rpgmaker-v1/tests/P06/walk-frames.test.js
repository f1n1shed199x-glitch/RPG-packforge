import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import JSZip from 'jszip'
import {
  decodePngToRgba,
  encodeRgbaToPng
} from '../../src/pixel/document.js'
import {
  WALK_DIRECTIONS,
  createWalkFramesFromSlices,
  analyzeWalkDirections,
  updateFrameMeta,
  reorderFrameById,
  duplicateFrameById,
  deleteFrameById,
  getPreviousOnionSkinFrame,
  resolvePlaybackFrameAtTime,
  extractCleanFramePixels,
  exportSingleFramePng,
  exportPackedSpriteSheet,
  applyWalkFramesToDoc,
  readWalkAnimationFromAsset
} from '../../src/pixel/frames.js'
import { createEmptyDocumentV2 } from '../../src/core/schema.js'
import { withBrowserSession } from '../helpers/browser.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const projectRoot = path.resolve(__dirname, '../..')
const f3Dir = path.join(projectRoot, 'tests', 'fixtures', 'F3_pixel')
const f3Expected = JSON.parse(fs.readFileSync(path.join(f3Dir, 'expected.json'), 'utf8'))

const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex')

function makeSolidFrameSheet(cols, rows, fw, fh, colorFn) {
  const w = cols * fw
  const h = rows * fh
  const pixels = new Uint8Array(w * h * 4)
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const [cr, cg, cb, ca] = colorFn(c, r)
      for (let dy = 0; dy < fh; dy++) {
        for (let dx = 0; dx < fw; dx++) {
          const o = ((r * fh + dy) * w + (c * fw + dx)) * 4
          pixels[o] = cr
          pixels[o + 1] = cg
          pixels[o + 2] = cb
          pixels[o + 3] = ca
        }
      }
    }
  }
  return { width: w, height: h, pixels, pngBytes: encodeRgbaToPng(w, h, pixels) }
}

async function createV2AndImportWalkPng(page, projectName, filename, pngBytes) {
  await page.click('#add')
  await page.fill('#title', projectName)
  await page.check('#newV2')
  await page.click('#form button.primary')
  await page.waitForFunction(
    expected => document.querySelector('#name')?.value === expected,
    projectName
  )

  await page.selectOption('#libImportKind', 'sprite')
  await page.setInputFiles('#libFiles', {
    name: filename,
    mimeType: 'image/png',
    buffer: Buffer.from(pngBytes)
  })
  await page.waitForFunction(
    () => document.querySelectorAll('#assetList .asset-item').length >= 1
  )
  await page.click('#assetList .asset-item:first-child')
  await page.waitForSelector('#assetInspector:not([hidden])')
}

async function downloadByClick(page, selector) {
  const [dl] = await Promise.all([
    page.waitForEvent('download'),
    page.click(selector)
  ])
  const p = await dl.path()
  return {
    filename: dl.suggestedFilename(),
    bytes: new Uint8Array(fs.readFileSync(p))
  }
}

test('P06-1 纯模块验收：F3 四方向三帧含透明帧、按 ID 拖动重排、80/120/200 ms 时序、复制删帧、无叠影导出与缺方向不造假帧', async () => {
  const walkBytes = fs.readFileSync(path.join(f3Dir, 'walk_sheet_48x96.png'))
  assert.equal(sha256(walkBytes), f3Expected.walkSheet.sha256)
  const decoded = await decodePngToRgba(walkBytes)
  assert.equal(decoded.width, 48)
  assert.equal(decoded.height, 96)

  // 1) 由 16×24 切片创建四方向各三帧（与 F3 expected.json 对齐）
  const created = createWalkFramesFromSlices(
    { width: decoded.width, height: decoded.height },
    {
      cellW: 16,
      cellH: 24,
      rgba: decoded.pixels,
      rowDirections: ['down', 'left', 'right', 'up'],
      colDurationsMs: [80, 120, 200],
      renameByDirection: true,
      loop: true
    }
  )
  assert.equal(created.ok, true)
  assert.equal(created.frames.length, 12)
  assert.deepEqual(created.analysis.missingDirections, [])
  assert.deepEqual(created.analysis.presentDirections, WALK_DIRECTIONS)
  assert.deepEqual(created.analysis.transparentFrameIds, [f3Expected.walkSheet.transparentFrameId])

  for (let i = 0; i < f3Expected.walkSheet.frames.length; i++) {
    const exp = f3Expected.walkSheet.frames[i]
    const got = created.frames[i]
    assert.equal(got.id, exp.id)
    assert.equal(got.direction, exp.direction)
    assert.equal(got.x, exp.x)
    assert.equal(got.y, exp.y)
    assert.equal(got.w, exp.w)
    assert.equal(got.h, exp.h)
    assert.equal(got.durationMs, exp.durationMs)
    assert.equal(got.transparent, exp.transparent)
  }

  // 2) 80 / 120 / 200 ms 播放时序与循环开关
  const downSeq = created.analysis.byDirection.down
  assert.equal(resolvePlaybackFrameAtTime(downSeq, 0, { loop: true }).frame.id, 'walk_down_0')
  assert.equal(resolvePlaybackFrameAtTime(downSeq, 79, { loop: true }).frame.id, 'walk_down_0')
  assert.equal(resolvePlaybackFrameAtTime(downSeq, 80, { loop: true }).frame.id, 'walk_down_1')
  assert.equal(resolvePlaybackFrameAtTime(downSeq, 199, { loop: true }).frame.id, 'walk_down_1')
  assert.equal(resolvePlaybackFrameAtTime(downSeq, 200, { loop: true }).frame.id, 'walk_down_2')
  assert.equal(resolvePlaybackFrameAtTime(downSeq, 399, { loop: true }).frame.id, 'walk_down_2')
  assert.equal(resolvePlaybackFrameAtTime(downSeq, 400, { loop: true }).frame.id, 'walk_down_0')
  const nonLoopEnd = resolvePlaybackFrameAtTime(downSeq, 450, { loop: false })
  assert.equal(nonLoopEnd.frame.id, 'walk_down_2')
  assert.equal(nonLoopEnd.finished, true)

  // 3) 拖动重排后严格按 ID 关联，所有坐标/时长/透明标志随原 ID 移动
  const reordered = reorderFrameById(created.frames, 'walk_down_2', 'walk_down_0', 'before')
  assert.equal(reordered.ok, true)
  const reorderedDown = analyzeWalkDirections(reordered.frames).byDirection.down
  assert.deepEqual(reorderedDown.map(f => f.id), ['walk_down_2', 'walk_down_0', 'walk_down_1'])
  assert.deepEqual(reorderedDown.map(f => f.durationMs), [200, 80, 120])
  assert.deepEqual(reorderedDown.map(f => f.x), [32, 0, 16])
  assert.deepEqual(reorderedDown.map(f => f.transparent), [false, false, true])

  // 4) 更新锚点与反例校验（非法方向、负数时长必须被拒绝）
  assert.equal(updateFrameMeta(reordered.frames, 'walk_down_0', { direction: 'diagonal' }).ok, false)
  assert.equal(updateFrameMeta(reordered.frames, 'walk_down_0', { durationMs: -10 }).ok, false)
  const updatedAnchor = updateFrameMeta(reordered.frames, 'walk_down_0', { anchorX: 7, anchorY: 22 })
  assert.equal(updatedAnchor.ok, true)
  assert.equal(updatedAnchor.frame.anchorX, 7)
  assert.equal(updatedAnchor.frame.anchorY, 22)

  // 5) 复制帧获得唯一新 ID 且不改原帧；删除复制帧不影响其余 ID
  const duped = duplicateFrameById(updatedAnchor.frames, 'walk_down_0')
  assert.equal(duped.ok, true)
  assert.equal(duped.frames.length, 13)
  assert.equal(duped.duplicatedFrame.id, 'walk_down_0_copy_1')
  assert.equal(duped.duplicatedFrame.durationMs, 80)
  const deleted = deleteFrameById(duped.frames, 'walk_down_0_copy_1')
  assert.equal(deleted.ok, true)
  assert.equal(deleted.frames.length, 12)

  // 6) 上一帧半透明参考仅用于预览，绝不烘入单帧或拼表导出图
  const onionPrev = getPreviousOnionSkinFrame(deleted.frames, 'walk_down_1', { sameDirectionOnly: true })
  assert.equal(onionPrev.id, 'walk_down_0')
  const transFrameObj = deleted.frames.find(f => f.id === 'walk_down_1')
  const singleExp = await exportSingleFramePng(decoded.pixels, decoded.width, decoded.height, transFrameObj)
  const singleDec = await decodePngToRgba(singleExp.pngBytes)
  assert.equal(singleDec.width, 16)
  assert.equal(singleDec.height, 24)
  assert.equal(singleExp.onionSkinBaked, false)
  for (let i = 3; i < singleDec.pixels.length; i += 4) {
    assert.equal(singleDec.pixels[i], 0, '透明帧导出必须 100% 透明，严禁烘入上一帧参考叠影')
  }

  // 7) 导出拼表 + 帧索引并重新读回核对像素与 ID 映射
  const packed = await exportPackedSpriteSheet(decoded.pixels, decoded.width, decoded.height, deleted.frames, {
    assetId: 'asset_walk',
    assetName: 'walk_sheet_48x96.png',
    loop: true
  })
  assert.equal(packed.ok, true)
  assert.equal(packed.width, 48)
  assert.equal(packed.height, 96)
  assert.equal(packed.index.onionSkinBaked, false)
  assert.deepEqual(packed.index.directions.down, ['walk_down_2', 'walk_down_0', 'walk_down_1'])
  assert.deepEqual(packed.index.missingDirections, [])
  const packedDec = await decodePngToRgba(packed.pngBytes)
  assert.equal(sha256(packed.pngBytes), packed.index.sheetSha256)
  // 核对重排后第 0 格 (0,0) 为 walk_down_2 像素 [50,190,180,255]，第 2 格 (32,0) 为透明帧 walk_down_1
  const f0Meta = packed.index.frames.find(f => f.id === 'walk_down_2')
  const f1Meta = packed.index.frames.find(f => f.id === 'walk_down_1')
  assert.equal(f0Meta.x, 0)
  assert.equal(f0Meta.y, 0)
  assert.equal(f1Meta.x, 32)
  assert.equal(f1Meta.y, 0)
  assert.deepEqual(Array.from(extractCleanFramePixels(packedDec.pixels, packedDec.width, packedDec.height, f0Meta).slice(0, 4)), [50, 190, 180, 255])
  assert.deepEqual(Array.from(extractCleanFramePixels(packedDec.pixels, packedDec.width, packedDec.height, f1Meta).slice(0, 4)), [0, 0, 0, 0])

  // 8) 写入 v2 文档并读回完全一致，且不改动 sourceHash
  const doc = createEmptyDocumentV2('行走图测试')
  doc.assets.push({
    id: 'asset_walk',
    name: 'walk_sheet_48x96.png',
    kind: 'sprite',
    sourceHash: f3Expected.walkSheet.sha256,
    currentHash: f3Expected.walkSheet.sha256,
    width: 48,
    height: 96,
    tags: []
  })
  const appliedDoc = applyWalkFramesToDoc(doc, 'asset_walk', deleted.frames, { loop: false })
  assert.equal(appliedDoc.ok, true)
  assert.equal(appliedDoc.asset.sourceHash, f3Expected.walkSheet.sha256)
  const readBack = readWalkAnimationFromAsset(appliedDoc.asset)
  assert.equal(readBack.loop, false)
  assert.deepEqual(readBack.directions.down, ['walk_down_2', 'walk_down_0', 'walk_down_1'])
  assert.equal(readBack.frames.find(f => f.id === 'walk_down_0').anchorX, 7)

  // 9) 缺方向反例：仅 2 行（down 与 left），必须只报告缺失 right/up，绝不生成虚假帧
  const twoDirSheet = makeSolidFrameSheet(2, 2, 16, 24, (c, r) => [r === 0 ? 40 : 200, 80 + c * 60, 120, 255])
  const partial = createWalkFramesFromSlices(
    { width: twoDirSheet.width, height: twoDirSheet.height },
    {
      cellW: 16,
      cellH: 24,
      rgba: twoDirSheet.pixels,
      rowDirections: ['down', 'left', 'right', 'up'],
      colDurationsMs: [80, 120],
      renameByDirection: true
    }
  )
  assert.equal(partial.ok, true)
  assert.equal(partial.frames.length, 4)
  assert.deepEqual(partial.analysis.presentDirections, ['down', 'left'])
  assert.deepEqual(partial.analysis.missingDirections, ['right', 'up'])
  const partialPacked = await exportPackedSpriteSheet(twoDirSheet.pixels, twoDirSheet.width, twoDirSheet.height, partial.frames)
  assert.equal(partialPacked.ok, true)
  assert.equal(partialPacked.width, 32)
  assert.equal(partialPacked.height, 48, '缺失方向不得产生占位空行或虚假帧')
  assert.equal(partialPacked.index.frames.length, 4)
  assert.deepEqual(partialPacked.index.missingDirections, ['right', 'up'])
  assert.equal(partialPacked.index.frames.some(f => f.direction === 'right' || f.direction === 'up'), false)
})

test('P06-2 真实浏览器端到端：四方向各三帧含透明帧、拖动排序按 ID 关联、80/120/200 ms、保存重开一致', async () => {
  const walkBytes = fs.readFileSync(path.join(f3Dir, 'walk_sheet_48x96.png'))

  await withBrowserSession(async ({ page, url }) => {
    await page.goto(url, { waitUntil: 'networkidle' })
    await createV2AndImportWalkPng(page, 'P06行走图工程', 'walk_sheet_48x96.png', walkBytes)

    // 从真实入口进入多帧行走图与动画预览工作台
    await page.click('#assetWalkAnimBtn')
    await page.waitForSelector('#walkAnimDialog[open]')

    // 由切片创建四方向各三帧（16×24，80/120/200 ms）
    await page.fill('#walkSliceW', '16')
    await page.fill('#walkSliceH', '24')
    await page.fill('#walkRowDirs', 'down,left,right,up')
    await page.fill('#walkColDurs', '80,120,200')
    await page.click('#walkInitSliceBtn')

    const initReport = await page.textContent('#walkMissingReport')
    assert.match(initReport, /四方向完整/)
    assert.match(initReport, /walk_down_1/)
    assert.equal(await page.locator('#walkFrameList .walk-frame-card').count(), 12)

    // 核实初始 down 方向三帧：含 1 个透明帧及 80/120/200 ms
    const getDownCards = () => page.evaluate(() =>
      Array.from(document.querySelectorAll('#walkFrameList .walk-frame-card'))
        .filter(el => el.dataset.direction === 'down')
        .map(el => ({
          id: el.dataset.frameId,
          durationMs: Number(el.dataset.durationMs),
          transparent: el.dataset.transparent === '1'
        }))
    )
    assert.deepEqual(await getDownCards(), [
      { id: 'walk_down_0', durationMs: 80, transparent: false },
      { id: 'walk_down_1', durationMs: 120, transparent: true },
      { id: 'walk_down_2', durationMs: 200, transparent: false }
    ])

    // 修改 walk_down_0 锚点，验证复制帧生成唯一新 ID 且删帧不破坏原 ID
    await page.click('#walkFrameList .walk-frame-card[data-frame-id="walk_down_0"]')
    await page.fill('#walkFrameAnchorX', '6')
    await page.dispatchEvent('#walkFrameAnchorX', 'change')
    await page.fill('#walkFrameAnchorY', '21')
    await page.dispatchEvent('#walkFrameAnchorY', 'change')

    await page.click('#walkDupFrameBtn')
    assert.equal(await page.locator('#walkFrameList .walk-frame-card').count(), 13)
    assert.equal(await page.textContent('#walkFrameIdVal'), 'walk_down_0_copy_1')
    await page.click('#walkDelFrameBtn')
    assert.equal(await page.locator('#walkFrameList .walk-frame-card').count(), 12)

    // 真实拖动排序：将 walk_down_2 拖到 walk_down_0 位置
    await page.locator('#walkFrameList .walk-frame-card[data-frame-id="walk_down_2"]').dragTo(
      page.locator('#walkFrameList .walk-frame-card[data-frame-id="walk_down_0"]')
    )
    assert.deepEqual(await getDownCards(), [
      { id: 'walk_down_2', durationMs: 200, transparent: false },
      { id: 'walk_down_0', durationMs: 80, transparent: false },
      { id: 'walk_down_1', durationMs: 120, transparent: true }
    ])

    // 动画预览播放与单步切换（经过 200ms -> 80ms -> 120ms 透明帧）
    await page.selectOption('#walkPlayDir', 'down')
    await page.click('#walkPlayBtn')
    assert.match(await page.textContent('#walkPlayBtn'), /暂停/)
    await page.waitForTimeout(260)
    await page.click('#walkPlayBtn')
    assert.match(await page.textContent('#walkPlayBtn'), /播放/)

    // 取消反例：先点取消，确认工程未被写入任何帧
    await page.click('#walkCancelBtn')
    await page.waitForFunction(() => !document.getElementById('walkAnimDialog')?.open)
    const metaAfterCancel = await page.textContent('#assetMetaInfo')
    assert.doesNotMatch(metaAfterCancel, /行走动画/)

    // 重新打开、创建、改锚点、拖动排序、关闭循环并正式应用
    await page.click('#assetWalkAnimBtn')
    await page.waitForSelector('#walkAnimDialog[open]')
    await page.click('#walkInitSliceBtn')
    await page.click('#walkFrameList .walk-frame-card[data-frame-id="walk_down_0"]')
    await page.fill('#walkFrameAnchorX', '6')
    await page.dispatchEvent('#walkFrameAnchorX', 'change')
    await page.fill('#walkFrameAnchorY', '21')
    await page.dispatchEvent('#walkFrameAnchorY', 'change')
    await page.locator('#walkFrameList .walk-frame-card[data-frame-id="walk_down_2"]').dragTo(
      page.locator('#walkFrameList .walk-frame-card[data-frame-id="walk_down_0"]')
    )
    await page.uncheck('#walkLoopToggle')
    await page.click('#walkApplyBtn')
    await page.waitForFunction(() => !document.getElementById('walkAnimDialog')?.open)

    // 保存工程版本并刷新整页重开，核实完全一致
    const savedProjectId = await page.inputValue('#projects')
    await page.click('#save')
    await page.waitForFunction(() => (document.querySelector('#status')?.textContent || '').includes('已保存'))

    await page.reload({ waitUntil: 'networkidle' })
    await page.waitForFunction(
      pid => Array.from(document.querySelectorAll('#projects option')).some(o => o.value === pid),
      savedProjectId
    )
    if ((await page.inputValue('#projects')) !== savedProjectId) {
      await page.selectOption('#projects', savedProjectId)
    }
    await page.waitForFunction(() => document.querySelectorAll('#assetList .asset-item').length >= 1)
    await page.click('#assetList .asset-item:first-child')
    await page.waitForSelector('#assetInspector:not([hidden])')
    const metaAfterReload = await page.textContent('#assetMetaInfo')
    assert.match(metaAfterReload, /行走动画/)
    assert.match(metaAfterReload, /down\/left\/right\/up/)
    assert.match(metaAfterReload, /单次/)
    assert.match(metaAfterReload, new RegExp(f3Expected.walkSheet.sha256))

    await page.click('#assetWalkAnimBtn')
    await page.waitForSelector('#walkAnimDialog[open]')
    assert.equal(await page.isChecked('#walkLoopToggle'), false)
    assert.deepEqual(await getDownCards(), [
      { id: 'walk_down_2', durationMs: 200, transparent: false },
      { id: 'walk_down_0', durationMs: 80, transparent: false },
      { id: 'walk_down_1', durationMs: 120, transparent: true }
    ])
    await page.click('#walkFrameList .walk-frame-card[data-frame-id="walk_down_0"]')
    assert.equal(await page.inputValue('#walkFrameAnchorX'), '6')
    assert.equal(await page.inputValue('#walkFrameAnchorY'), '21')
    assert.equal(await page.inputValue('#walkFrameDuration'), '80')
    await page.click('#walkCancelBtn')
  })
})

test('P06-3 真实浏览器端到端：上一帧半透明参考绝不烘入单帧/拼表导出图，且缺方向仅报告不造假帧', async () => {
  const walkBytes = fs.readFileSync(path.join(f3Dir, 'walk_sheet_48x96.png'))
  const twoDirSheet = makeSolidFrameSheet(2, 2, 16, 24, (c, r) => [r === 0 ? 30 : 210, 60 + c * 80, 140, 255])

  await withBrowserSession(async ({ page, url }) => {
    await page.goto(url, { waitUntil: 'networkidle' })
    await createV2AndImportWalkPng(page, 'P06导出与缺方向验证', 'walk_sheet_48x96.png', walkBytes)

    // 1) 在透明帧 walk_down_1 上开启「上一帧半透明参考」，验证画布叠影显示但导出图零烘入
    await page.click('#assetWalkAnimBtn')
    await page.waitForSelector('#walkAnimDialog[open]')
    await page.click('#walkInitSliceBtn')
    await page.click('#walkFrameList .walk-frame-card[data-frame-id="walk_down_1"]')

    // 开启参考前后对比 #walkFrameCanvas 显示像素，确认预览真的画出了上一帧半透明叠影
    const beforeOnionCenter = await page.evaluate(() => {
      const c = document.getElementById('walkFrameCanvas')
      const g = c.getContext('2d')
      return Array.from(g.getImageData(Math.floor(c.width / 2), Math.floor(c.height / 2), 1, 1).data)
    })
    await page.check('#walkOnionToggle')
    const onionText = await page.textContent('#walkOnionStatus')
    assert.match(onionText, /walk_down_0/)
    assert.match(onionText, /绝不烘入导出图/)
    const afterOnionCenter = await page.evaluate(() => {
      const c = document.getElementById('walkFrameCanvas')
      const g = c.getContext('2d')
      return Array.from(g.getImageData(Math.floor(c.width / 2), Math.floor(c.height / 2), 1, 1).data)
    })
    assert.notDeepEqual(afterOnionCenter, beforeOnionCenter, '开启上一帧参考后预览画布应显示半透明叠影')

    // 保持参考叠影开启，直接导出单帧 PNG 与拼表包 ZIP 并逐像素重读
    const singleDl = await downloadByClick(page, '#walkExportSingleBtn')
    const singleDec = await decodePngToRgba(singleDl.bytes)
    assert.equal(singleDec.width, 16)
    assert.equal(singleDec.height, 24)
    for (let i = 3; i < singleDec.pixels.length; i += 4) {
      assert.equal(singleDec.pixels[i], 0, '单帧导出 PNG 严禁烘入上一帧半透明参考')
    }

    const bundleDl = await downloadByClick(page, '#walkExportBundleBtn')
    const zip = await JSZip.loadAsync(bundleDl.bytes)
    assert.ok(zip.file('sheet.png'), '拼表包应包含 sheet.png')
    assert.ok(zip.file('frames.json'), '拼表包应包含 frames.json')
    const sheetPngBytes = new Uint8Array(await zip.file('sheet.png').async('uint8array'))
    const framesJson = JSON.parse(await zip.file('frames.json').async('string'))
    assert.equal(framesJson.onionSkinBaked, false)
    assert.equal(framesJson.sheetSha256, sha256(sheetPngBytes))
    assert.equal(framesJson.frames.length, 12)
    const sheetDec = await decodePngToRgba(sheetPngBytes)
    const transEntry = framesJson.frames.find(f => f.id === 'walk_down_1')
    assert.equal(transEntry.transparent, true)
    const transPixels = extractCleanFramePixels(sheetDec.pixels, sheetDec.width, sheetDec.height, transEntry)
    for (let i = 3; i < transPixels.length; i += 4) {
      assert.equal(transPixels[i], 0, '拼表 PNG 中的透明帧严禁烘入上一帧参考叠影')
    }
    await page.click('#walkCancelBtn')

    // 2) 导入仅有 2 个方向（down/left）的精灵图，验证只报告缺少 right/up，绝不生成虚假帧
    await page.setInputFiles('#libFiles', {
      name: 'two_dirs_32x48.png',
      mimeType: 'image/png',
      buffer: Buffer.from(twoDirSheet.pngBytes)
    })
    await page.waitForFunction(() => document.querySelectorAll('#assetList .asset-item').length >= 2)
    await page.click('#assetList .asset-item:nth-child(2)')
    await page.click('#assetWalkAnimBtn')
    await page.waitForSelector('#walkAnimDialog[open]')
    await page.fill('#walkSliceW', '16')
    await page.fill('#walkSliceH', '24')
    await page.fill('#walkRowDirs', 'down,left,right,up')
    await page.fill('#walkColDurs', '80,120')
    await page.click('#walkInitSliceBtn')

    const missingText = await page.textContent('#walkMissingReport')
    assert.match(missingText, /缺少方向：right、up/)
    assert.match(missingText, /不生成虚假帧/)
    assert.equal(await page.locator('#walkFrameList .walk-frame-card').count(), 4)

    await page.selectOption('#walkPlayDir', 'up')
    const emptyDirStatus = await page.textContent('#walkPlayStatus')
    assert.match(emptyDirStatus, /方向「up」暂无帧（不生成虚假帧）/)

    const partialBundle = await downloadByClick(page, '#walkExportBundleBtn')
    const pZip = await JSZip.loadAsync(partialBundle.bytes)
    const pSheetBytes = new Uint8Array(await pZip.file('sheet.png').async('uint8array'))
    const pIndex = JSON.parse(await pZip.file('frames.json').async('string'))
    assert.equal(pIndex.sheetWidth, 32)
    assert.equal(pIndex.sheetHeight, 48)
    assert.equal(pIndex.frames.length, 4)
    assert.deepEqual(pIndex.missingDirections, ['right', 'up'])
    assert.equal(pIndex.frames.some(f => f.direction === 'right' || f.direction === 'up'), false)
    const pDec = await decodePngToRgba(pSheetBytes)
    assert.equal(pDec.width, 32)
    assert.equal(pDec.height, 48)

    await page.click('#walkApplyBtn')
    await page.waitForFunction(() => !document.getElementById('walkAnimDialog')?.open)
    const partialInspector = await page.textContent('#assetMetaInfo')
    assert.match(partialInspector, /缺 right\/up/)
  })
})
