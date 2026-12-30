import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import {
  decodePngToRgba,
  encodeRgbaToPng,
  createPixelDocument,
  createPixelDocumentFromPng
} from '../../src/pixel/document.js'
import {
  OPTIONAL_PRESET_PALETTES,
  computeBackgroundRemovalMask,
  applyBackgroundRemoval,
  extractPaletteByRgba,
  computeBatchRecolorPreview,
  applyBatchRecolor
} from '../../src/pixel/remix.js'
import { withBrowserSession } from '../helpers/browser.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const projectRoot = path.resolve(__dirname, '../..')
const f3Dir = path.join(projectRoot, 'tests', 'fixtures', 'F3_pixel')
const f3Expected = JSON.parse(fs.readFileSync(path.join(f3Dir, 'expected.json'), 'utf8'))

const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex')

function makeRgbaGrid(w, h, fn) {
  const buf = new Uint8Array(w * h * 4)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [r, g, b, a] = fn(x, y)
      const o = (y * w + x) * 4
      buf[o] = r
      buf[o + 1] = g
      buf[o + 2] = b
      buf[o + 3] = a
    }
  }
  return buf
}

function pxAt(decoded, x, y) {
  const o = (y * decoded.width + x) * 4
  return [decoded.pixels[o], decoded.pixels[o + 1], decoded.pixels[o + 2], decoded.pixels[o + 3]]
}

async function downloadPixelEditorPng(page) {
  const [dl] = await Promise.all([
    page.waitForEvent('download'),
    page.click('#png')
  ])
  const p = await dl.path()
  return new Uint8Array(fs.readFileSync(p))
}

test('P05-1 纯模块验收：F3 7×7 仅边界连通去底留中心白眼、容差与全图模式、RGBA 计数色板与 A→B/B→C 同时映射保 Alpha', async () => {
  // 1) F3 bg_remove_7x7.png：外框白底 40 px、黑框 8 px、中心白眼 (3,3) 1 px
  const bgBytes = fs.readFileSync(path.join(f3Dir, 'bg_remove_7x7.png'))
  assert.equal(sha256(bgBytes), f3Expected.bgRemove7x7.sha256)
  const doc = await createPixelDocumentFromPng(bgBytes)
  const origPixels = doc.clonePixels()

  // 预览蒙版不得修改像素或撤销栈
  const maskPlan = computeBackgroundRemovalMask(doc, {
    sampleColor: [255, 255, 255, 255],
    tolerance: 0,
    mode: 'boundary'
  })
  assert.equal(maskPlan.ok, true)
  assert.equal(maskPlan.matchCount, 40, '边界连通模式应仅匹配外围 40 个白色像素')
  assert.equal(maskPlan.mask[0], 1, '(0,0) 位于预览蒙版内')
  assert.equal(maskPlan.mask[2 * 7 + 2], 0, '(2,2) 黑边不在蒙版内')
  assert.equal(maskPlan.mask[3 * 7 + 3], 0, '(3,3) 封闭中心白眼不在蒙版内')
  assert.deepEqual(Array.from(doc.pixels), Array.from(origPixels), '预览蒙版绝不改动像素')
  assert.equal(doc.undoCount, 0)

  // 应用仅边界连通去底 -> 精确对齐 expected.json
  const appliedBoundary = applyBackgroundRemoval(doc, {
    sampleColor: [255, 255, 255, 255],
    tolerance: 0,
    mode: 'boundary'
  })
  assert.equal(appliedBoundary.ok, true)
  assert.equal(appliedBoundary.committed, true)
  assert.equal(appliedBoundary.removedCount, 40)
  assert.deepEqual(doc.getPixel(0, 0), f3Expected.bgRemove7x7.afterBoundaryFloodFill.corner00Rgba)
  assert.deepEqual(doc.getPixel(2, 2), f3Expected.bgRemove7x7.afterBoundaryFloodFill.border22Rgba)
  assert.deepEqual(doc.getPixel(3, 3), f3Expected.bgRemove7x7.afterBoundaryFloodFill.center33Rgba)

  // 单步撤销完整恢复
  assert.equal(doc.undo().ok, true)
  assert.deepEqual(Array.from(doc.pixels), Array.from(origPixels), '一次撤销去底必须恢复全部 40 像素')

  // 全图模式移除全部 41 个白像素（含中心白眼），且可单步撤销
  const appliedGlobal = applyBackgroundRemoval(doc, {
    sampleColor: [255, 255, 255, 255],
    tolerance: 0,
    mode: 'global'
  })
  assert.equal(appliedGlobal.ok, true)
  assert.equal(appliedGlobal.removedCount, 41)
  assert.deepEqual(doc.getPixel(3, 3), [0, 0, 0, 0])
  assert.deepEqual(doc.getPixel(2, 2), [0, 0, 0, 255])
  assert.equal(doc.undo().ok, true)
  assert.deepEqual(Array.from(doc.pixels), Array.from(origPixels))

  // 容差控制：外围含近似白 [248, 250, 252, 255]
  const tolBuf = makeRgbaGrid(5, 5, (x, y) => {
    if (x === 0 || y === 0 || x === 4 || y === 4) {
      return (x + y) % 2 === 0 ? [255, 255, 255, 255] : [248, 250, 252, 255]
    }
    if (x === 2 && y === 2) return [255, 255, 255, 255] // 中心白眼
    return [10, 10, 10, 255] // 黑框
  })
  const tolDoc = createPixelDocument(5, 5, tolBuf)
  const tol0 = computeBackgroundRemovalMask(tolDoc, { sampleColor: [255, 255, 255, 255], tolerance: 0, mode: 'boundary' })
  const tol8 = computeBackgroundRemovalMask(tolDoc, { sampleColor: [255, 255, 255, 255], tolerance: 8, mode: 'boundary' })
  assert.equal(tol0.matchCount, 8, '容差 0 仅匹配纯白边界')
  assert.equal(tol8.matchCount, 16, '容差 8 匹配全部 16 个纯白与近似白边界，不含中心白眼')
  assert.equal(tol8.mask[2 * 5 + 2], 0, '高容差连通模式仍不得穿透黑框消除中心白眼')

  // 2) RGBA 精确计数色板提取（区分同 RGB 不同 Alpha）
  const A = [255, 0, 0, 255]
  const B = [0, 255, 0, 255]
  const C = [0, 0, 255, 255]
  const A_SEMI = [255, 0, 0, 128]
  const TRANS = [0, 0, 0, 0]
  const palBuf = new Uint8Array([
    ...A, ...A, ...B, ...B,
    ...C, ...A_SEMI, ...A_SEMI, ...TRANS
  ])
  const palDoc = createPixelDocument(4, 2, palBuf)
  const palOrig = palDoc.clonePixels()
  const pal = extractPaletteByRgba(palDoc)
  assert.equal(pal.uniqueColors, 4, '应区分同 RGB 不同 Alpha 的 4 种非透明 RGBA 色')
  assert.equal(pal.transparentCount, 1)
  const byKey = new Map(pal.entries.map(e => [e.key, e]))
  assert.equal(byKey.get('255,0,0,255')?.count, 2)
  assert.equal(byKey.get('0,255,0,255')?.count, 2)
  assert.equal(byKey.get('0,0,255,255')?.count, 1)
  assert.equal(byKey.get('255,0,0,128')?.count, 2)

  // 3) 批量替换同时映射：A→B 与 B→C 同时执行，原 A 必须得 B（绝不是 C！），且默认保留原 Alpha
  const rules = [
    { fromRgba: A, toRgba: B },
    { fromRgba: B, toRgba: C },
    { fromRgba: A_SEMI, toRgba: [240, 180, 40, 255] }
  ]
  const preview = computeBatchRecolorPreview(palDoc, rules)
  assert.equal(preview.ok, true)
  assert.equal(preview.changedCount, 6)
  assert.deepEqual(Array.from(palDoc.pixels), Array.from(palOrig), '换色预览不得改动文档像素')
  assert.equal(palDoc.undoCount, 0)

  const appliedRecolor = applyBatchRecolor(palDoc, rules)
  assert.equal(appliedRecolor.ok, true)
  assert.equal(appliedRecolor.committed, true)
  assert.equal(appliedRecolor.changedCount, 6)
  assert.deepEqual(palDoc.getPixel(0, 0), B, 'A→B 和 B→C 同时执行时，原 A 必须得 B 而非 C')
  assert.deepEqual(palDoc.getPixel(1, 0), B)
  assert.deepEqual(palDoc.getPixel(2, 0), C, '原 B 必须得 C')
  assert.deepEqual(palDoc.getPixel(3, 0), C)
  assert.deepEqual(palDoc.getPixel(0, 1), C, '原 C 保持不变')
  assert.deepEqual(palDoc.getPixel(1, 1), [240, 180, 40, 128], '默认保留原像素 Alpha=128')
  assert.deepEqual(palDoc.getPixel(2, 1), [240, 180, 40, 128])
  assert.deepEqual(palDoc.getPixel(3, 1), TRANS, '透明像素不受影响')

  // 单步撤销完整恢复全部换色
  assert.equal(palDoc.undo().ok, true)
  assert.deepEqual(Array.from(palDoc.pixels), Array.from(palOrig), '单步撤销批量换色必须恢复全部原像素')

  // 显式关闭 preserveAlpha 时允许修改 Alpha
  const overrideAlpha = applyBatchRecolor(palDoc, [{ fromRgba: A_SEMI, toRgba: [10, 20, 30, 220] }], { preserveAlpha: false })
  assert.equal(overrideAlpha.ok, true)
  assert.deepEqual(palDoc.getPixel(1, 1), [10, 20, 30, 220])
  assert.equal(palDoc.undo().ok, true)

  // 可选 14 色预设仅作为参考预设存在，不会自动套用
  const legacy14 = OPTIONAL_PRESET_PALETTES.find(p => p.id === 'legacy_14')
  assert.ok(legacy14 && legacy14.colors.length === 14)
})

test('P05-2 浏览器验收：去底预览蒙版/取消零改动、F3 7×7 连通去底留中心白眼、全图模式、容差与单步撤销', async () => {
  const bgPath = path.join(f3Dir, 'bg_remove_7x7.png')
  const bgOrigBytes = fs.readFileSync(bgPath)
  const bgOrigDecoded = await decodePngToRgba(bgOrigBytes)
  const bgOrigSha = sha256(bgOrigBytes)

  // 5×5 含近似白外框 + 黑框 + 中心纯白眼
  const tolRgba = makeRgbaGrid(5, 5, (x, y) => {
    if (x === 0 || y === 0 || x === 4 || y === 4) {
      return (x + y) % 2 === 0 ? [255, 255, 255, 255] : [248, 250, 252, 255]
    }
    if (x === 2 && y === 2) return [255, 255, 255, 255]
    return [12, 12, 12, 255]
  })
  const tolPng = encodeRgbaToPng(5, 5, tolRgba)

  await withBrowserSession(async ({ page, url, root }) => {
    const tolPath = path.join(root, 'tol_bg_5x5.png')
    fs.writeFileSync(tolPath, tolPng)

    await page.goto(url)
    await page.waitForFunction(() => document.querySelectorAll('#projects option').length > 0)

    await page.click('#add')
    await page.fill('#title', 'P05去底验收')
    await page.check('#newV2')
    await page.click('#form button.primary')
    await page.waitForFunction(() => document.querySelector('#v2Notice')?.hidden === false)

    await page.setInputFiles('#libFiles', [bgPath, tolPath])
    await page.waitForFunction(() => document.querySelectorAll('#assetList .asset-item').length === 2)

    // 1) 打开 F3 bg_remove_7x7.png
    await page.locator('#assetList .asset-item', { hasText: 'bg_remove_7x7' }).click()
    await page.click('#assetPixelEditBtn')
    await page.waitForSelector('#pixel[open]')

    // 打开去底面板 -> 默认边界连通、取样 (0,0) #ffffff、预览蒙版显示将清除 40 像素且不修改原图
    await page.click('#pxRemixBgBtn')
    await page.waitForFunction(() => document.querySelector('#pxBgPanel')?.hidden === false)
    assert.match(await page.locator('#pxBgInfo').textContent(), /将清除 40 像素/)
    assert.equal(await page.locator('#pxUndo').isDisabled(), true, '去底预览阶段不得写入历史')

    // 取消去底：零像素变化、零历史
    await page.click('#pxBgCancelBtn')
    await page.waitForFunction(() => document.querySelector('#pxBgPanel')?.hidden === true)
    assert.equal(await page.locator('#pxUndo').isDisabled(), true)
    const afterCancel = await decodePngToRgba(await downloadPixelEditorPng(page))
    assert.deepEqual(Array.from(afterCancel.pixels), Array.from(bgOrigDecoded.pixels), '取消去底不得改动像素')

    // 重新打开并应用「仅边界连通」去底：外框清零透明，黑边与中心白眼保留
    await page.click('#pxRemixBgBtn')
    await page.click('#pxBgApplyBtn')
    await page.waitForFunction(() => document.querySelector('#pxBgPanel')?.hidden === true)
    const afterBoundary = await decodePngToRgba(await downloadPixelEditorPng(page))
    assert.deepEqual(pxAt(afterBoundary, 0, 0), f3Expected.bgRemove7x7.afterBoundaryFloodFill.corner00Rgba)
    assert.deepEqual(pxAt(afterBoundary, 2, 2), f3Expected.bgRemove7x7.afterBoundaryFloodFill.border22Rgba)
    assert.deepEqual(pxAt(afterBoundary, 3, 3), f3Expected.bgRemove7x7.afterBoundaryFloodFill.center33Rgba)

    // 一次撤销恢复原图
    await page.click('#pxUndo')
    const afterUndo = await decodePngToRgba(await downloadPixelEditorPng(page))
    assert.deepEqual(Array.from(afterUndo.pixels), Array.from(bgOrigDecoded.pixels), '单步撤销去底必须恢复原图')

    // 切换至「全图模式」：预览 41 像素，应用后中心白眼也变透明，撤销恢复
    await page.click('#pxRemixBgBtn')
    await page.selectOption('#pxBgMode', 'global')
    assert.match(await page.locator('#pxBgInfo').textContent(), /将清除 41 像素/)
    await page.click('#pxBgApplyBtn')
    const afterGlobal = await decodePngToRgba(await downloadPixelEditorPng(page))
    assert.deepEqual(pxAt(afterGlobal, 3, 3), [0, 0, 0, 0], '全图模式应同时清除内部同色像素')
    assert.deepEqual(pxAt(afterGlobal, 2, 2), [0, 0, 0, 255])

    await page.click('#pxUndo')
    const afterGlobalUndo = await decodePngToRgba(await downloadPixelEditorPng(page))
    assert.deepEqual(pxAt(afterGlobalUndo, 3, 3), [255, 255, 255, 255])

    // 再次用连通模式去底并派生副本，验证只读原件未变
    await page.click('#pxRemixBgBtn')
    await page.selectOption('#pxBgMode', 'boundary')
    await page.click('#pxBgApplyBtn')
    await page.click('#pxDeriveBtn')
    await page.waitForFunction(() => !document.querySelector('#pixel')?.open)
    await page.click('#save')
    await page.waitForFunction(() => document.querySelector('#status')?.textContent.includes('已保存'))
    const projectId = await page.locator('#projects').inputValue()
    assert.equal(sha256(fs.readFileSync(path.join(root, projectId, 'objects', bgOrigSha))), bgOrigSha)

    // 2) 打开 tol_bg_5x5 验证容差 + 连通模式
    await page.locator('#assetList .asset-item', { hasText: 'tol_bg_5x5' }).click()
    await page.click('#assetPixelEditBtn')
    await page.waitForSelector('#pixel[open]')
    await page.click('#pxRemixBgBtn')
    await page.selectOption('#pxBgMode', 'boundary')
    await page.fill('#pxBgTol', '0')
    assert.match(await page.locator('#pxBgInfo').textContent(), /将清除 8 像素/)
    await page.fill('#pxBgTol', '10')
    assert.match(await page.locator('#pxBgInfo').textContent(), /将清除 16 像素/)
    await page.click('#pxBgApplyBtn')
    const tolDone = await decodePngToRgba(await downloadPixelEditorPng(page))
    assert.deepEqual(pxAt(tolDone, 0, 1), [0, 0, 0, 0], '容差 10 应清除近似白边界')
    assert.deepEqual(pxAt(tolDone, 2, 2), [255, 255, 255, 255], '容差 10 边界连通模式仍应保留封闭中心白眼')
    await page.click('#dismiss')
  })
})

test('P05-3 浏览器验收：RGBA 色板提取、A→B 与 B→C 同时映射保 Alpha、取消/应用/撤销及不擅自套用 14 色预设', async () => {
  const A = [255, 0, 0, 255]
  const B = [0, 255, 0, 255]
  const C = [0, 0, 255, 255]
  const SEMI = [160, 60, 200, 128]
  const TRANS = [0, 0, 0, 0]
  const rgba4x2 = new Uint8Array([
    ...A, ...A, ...B, ...B,
    ...C, ...SEMI, ...SEMI, ...TRANS
  ])
  const png4x2 = encodeRgbaToPng(4, 2, rgba4x2)
  const origSha = sha256(png4x2)

  await withBrowserSession(async ({ page, url, root }) => {
    const p = path.join(root, 'recolor_4x2.png')
    fs.writeFileSync(p, png4x2)

    await page.goto(url)
    await page.waitForFunction(() => document.querySelectorAll('#projects option').length > 0)

    await page.click('#add')
    await page.fill('#title', 'P05色板与换色验收')
    await page.check('#newV2')
    await page.click('#form button.primary')
    await page.waitForFunction(() => document.querySelector('#v2Notice')?.hidden === false)

    await page.setInputFiles('#libFiles', p)
    await page.waitForFunction(() => document.querySelectorAll('#assetList .asset-item').length === 1)
    await page.click('#assetPixelEditBtn')
    await page.waitForSelector('#pixel[open]')

    // 打开色板/换色面板
    await page.click('#pxRemixPaletteBtn')
    await page.waitForFunction(() => document.querySelector('#pxPalettePanel')?.hidden === false)

    // 约束验证：默认不套用固定 14 色板，仅提取真实 RGBA 色板
    assert.equal(await page.locator('#pxPresetSelect').inputValue(), '', '默认不得擅自套用 14 色预设')
    assert.equal(await page.locator('#pxPresetSwatches .px-preset-chip').count(), 0)
    assert.equal(await page.locator('#pxPaletteList .px-palette-row').count(), 4)
    assert.match(await page.locator('#pxPaletteSummary').textContent(), /已提取 4 种 RGBA 色（透明 1 px）/)

    // 配置 A->B、B->C、SEMI->#ffaa00（默认保留原 Alpha）
    await page.locator('.px-recolor-to[data-rgba-key="255,0,0,255"]').fill('#00ff00')
    await page.locator('.px-recolor-to[data-rgba-key="0,255,0,255"]').fill('#0000ff')
    await page.locator('.px-recolor-to[data-rgba-key="160,60,200,128"]').fill('#ffaa00')
    assert.match(await page.locator('#pxPaletteSummary').textContent(), /待替换规则 3 条 · 影响 6 像素/)
    assert.equal(await page.locator('#pxUndo').isDisabled(), true, '换色预览不得写入历史')

    // 取消换色：像素零变化、零历史
    await page.click('#pxRecolorCancelBtn')
    await page.waitForFunction(() => document.querySelector('#pxPalettePanel')?.hidden === true)
    assert.equal(await page.locator('#pxUndo').isDisabled(), true)
    const afterCancel = await decodePngToRgba(await downloadPixelEditorPng(page))
    assert.deepEqual(Array.from(afterCancel.pixels), Array.from(rgba4x2), '取消换色不得改动像素')

    // 重新打开并应用 A->B、B->C、SEMI->#ffaa00
    await page.click('#pxRemixPaletteBtn')
    await page.locator('.px-recolor-to[data-rgba-key="255,0,0,255"]').fill('#00ff00')
    await page.locator('.px-recolor-to[data-rgba-key="0,255,0,255"]').fill('#0000ff')
    await page.locator('.px-recolor-to[data-rgba-key="160,60,200,128"]').fill('#ffaa00')
    await page.click('#pxRecolorApplyBtn')
    await page.waitForFunction(() => document.querySelector('#pxPalettePanel')?.hidden === true)

    const recolored = await decodePngToRgba(await downloadPixelEditorPng(page))
    assert.deepEqual(pxAt(recolored, 0, 0), B, '浏览器端 A→B 和 B→C 同时执行时，原 A 必须得 B')
    assert.deepEqual(pxAt(recolored, 1, 0), B)
    assert.deepEqual(pxAt(recolored, 2, 0), C, '原 B 必须得 C')
    assert.deepEqual(pxAt(recolored, 3, 0), C)
    assert.deepEqual(pxAt(recolored, 0, 1), C, '原 C 不受影响')
    assert.deepEqual(pxAt(recolored, 1, 1), [255, 170, 0, 128], '默认保留半透明像素 Alpha=128')
    assert.deepEqual(pxAt(recolored, 2, 1), [255, 170, 0, 128])
    assert.deepEqual(pxAt(recolored, 3, 1), TRANS, '透明像素保持 [0,0,0,0]')

    // 一次撤销恢复全部换色
    await page.click('#pxUndo')
    const afterUndo = await decodePngToRgba(await downloadPixelEditorPng(page))
    assert.deepEqual(Array.from(afterUndo.pixels), Array.from(rgba4x2), '一次撤销批量换色必须恢复全部像素')

    // 重做并验证可选 14 色参考预设仅可选取画笔色，不会擅自修改图像
    await page.click('#pxRedo')
    await page.click('#pxRemixPaletteBtn')
    await page.selectOption('#pxPresetSelect', 'legacy_14')
    assert.equal(await page.locator('#pxPresetSwatches .px-preset-chip').count(), 14)
    await page.locator('#pxPresetSwatches .px-preset-chip').first().click()
    assert.equal(await page.locator('#color').inputValue(), '#141824')
    const afterPresetClick = await decodePngToRgba(await downloadPixelEditorPng(page))
    assert.deepEqual(Array.from(afterPresetClick.pixels), Array.from(recolored.pixels), '选用可选 14 色预设色块不得擅自改动图像像素')
    await page.click('#pxRecolorCancelBtn')

    // 派生副本保存并核对原件只读不变
    await page.click('#pxDeriveBtn')
    await page.waitForFunction(() => !document.querySelector('#pixel')?.open)
    await page.click('#save')
    await page.waitForFunction(() => document.querySelector('#status')?.textContent.includes('已保存'))
    const projectId = await page.locator('#projects').inputValue()
    assert.equal(sha256(fs.readFileSync(path.join(root, projectId, 'objects', origSha))), origSha)
  })
})
