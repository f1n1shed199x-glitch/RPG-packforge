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
  floodFill4Connected,
  copySelectionFromDoc,
  cutSelectionFromDoc,
  inspectPasteBounds,
  commitPasteToDoc,
  transformPixelDoc
} from '../../src/pixel/selection.js'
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

async function downloadPixelEditorPng(page) {
  const [dl] = await Promise.all([
    page.waitForEvent('download'),
    page.click('#png')
  ])
  const p = await dl.path()
  return new Uint8Array(fs.readFileSync(p))
}

async function clickPixelCell(page, docW, docH, px, py) {
  const box = await page.locator('#pad').boundingBox()
  assert.ok(box && box.width > 0 && box.height > 0, '#pad 画布必须可见')
  const cx = box.x + ((px + 0.5) * box.width) / docW
  const cy = box.y + ((py + 0.5) * box.height) / docH
  await page.mouse.click(cx, cy)
}

async function dragPixelCells(page, docW, docH, x0, y0, x1, y1) {
  const box = await page.locator('#pad').boundingBox()
  assert.ok(box && box.width > 0 && box.height > 0, '#pad 画布必须可见')
  const sx = box.x + ((x0 + 0.5) * box.width) / docW
  const sy = box.y + ((y0 + 0.5) * box.height) / docH
  const ex = box.x + ((x1 + 0.5) * box.width) / docW
  const ey = box.y + ((y1 + 0.5) * box.height) / docH
  await page.mouse.move(sx, sy)
  await page.mouse.down()
  await page.mouse.move(ex, ey, { steps: 6 })
  await page.mouse.up()
}

test('P04-1 纯模块验收：F3 90°旋转与4次复原、四连通填充不跨斜角、剪切原子事务与越界粘贴禁止静默裁剪', async () => {
  // 1) F3 asym_3x2.png 顺时针 90° 旋转精确对齐 expected.json，4 次旋转逐字节复原，单步撤销恢复尺寸与像素
  const asymBytes = fs.readFileSync(path.join(f3Dir, 'asym_3x2.png'))
  assert.equal(sha256(asymBytes), f3Expected.asym3x2.sha256)
  const doc = await createPixelDocumentFromPng(asymBytes)
  const origPixels = doc.clonePixels()

  const r1 = transformPixelDoc(doc, 'rotateCw90')
  assert.equal(r1.ok, true)
  assert.equal(doc.width, 2)
  assert.equal(doc.height, 3)
  assert.equal(doc.undoCount, 1)
  for (let y = 0; y < 3; y++) {
    for (let x = 0; x < 2; x++) {
      assert.deepEqual(doc.getPixel(x, y), f3Expected.asym3x2.rotatedCw90.rows[y][x], `旋转后 (${x},${y}) 必须精确匹配 expected.json`)
    }
  }

  // 再旋转 3 次（共 4 次）必须逐字节复原为 3×2
  for (let i = 0; i < 3; i++) {
    const r = transformPixelDoc(doc, 'rotateCw90')
    assert.equal(r.ok, true)
  }
  assert.equal(doc.width, 3)
  assert.equal(doc.height, 2)
  assert.deepEqual(Array.from(doc.pixels), Array.from(origPixels), '4 次顺时针 90° 旋转必须完全复原')

  // 逆时针 90° + 顺时针 90° 互逆，水平/垂直翻转两次复原
  transformPixelDoc(doc, 'rotateCcw90')
  assert.equal(doc.width, 2)
  assert.equal(doc.height, 3)
  transformPixelDoc(doc, 'rotateCw90')
  assert.deepEqual(Array.from(doc.pixels), Array.from(origPixels))

  transformPixelDoc(doc, 'flipH')
  assert.deepEqual(doc.getPixel(0, 0), [0, 0, 255, 255])
  assert.deepEqual(doc.getPixel(2, 0), [255, 0, 0, 255])
  transformPixelDoc(doc, 'flipH')
  assert.deepEqual(Array.from(doc.pixels), Array.from(origPixels))

  transformPixelDoc(doc, 'flipV')
  assert.deepEqual(doc.getPixel(1, 0), [160, 60, 200, 128])
  transformPixelDoc(doc, 'flipV')
  assert.deepEqual(Array.from(doc.pixels), Array.from(origPixels))

  // 单步撤销能够完整恢复旋转前的尺寸与像素
  const docUndo = await createPixelDocumentFromPng(asymBytes)
  transformPixelDoc(docUndo, 'rotateCw90')
  assert.equal(docUndo.width, 2)
  assert.equal(docUndo.height, 3)
  assert.equal(docUndo.undo().ok, true)
  assert.equal(docUndo.width, 3)
  assert.equal(docUndo.height, 2)
  assert.deepEqual(Array.from(docUndo.pixels), Array.from(origPixels))

  // 2) 四连通填充：斜角相邻同色像素绝对不可被填色，单步撤销恢复整片填充
  const white = [255, 255, 255, 255]
  const wall = [30, 30, 30, 255]
  const cyan = [20, 180, 220, 200]
  // 4×4 棋盘隔断：左上 3 格 (0,0),(1,0),(0,1) 为白色，斜角 (1,1) 为墙，(2,1)/(1,2)/(2,2) 为白色
  // 左上白区与右下白区仅在 (1,0)-(2,1) 和 (0,1)-(1,2) 处斜角相触
  const diagPixels = makeRgbaGrid(4, 4, (x, y) => {
    if ((x === 0 && y === 0) || (x === 1 && y === 0) || (x === 0 && y === 1)) return white
    if ((x === 2 && y === 1) || (x === 1 && y === 2) || (x === 2 && y === 2)) return white
    return wall
  })
  const fillDoc = createPixelDocument(4, 4, diagPixels)
  const fillRes = floodFill4Connected(fillDoc, 0, 0, cyan)
  assert.equal(fillRes.ok, true)
  assert.equal(fillRes.committed, true)
  assert.equal(fillRes.filledCount, 3, '四连通填充只应填充左上 3 格，不得跨斜角泄漏')
  assert.deepEqual(fillDoc.getPixel(0, 0), cyan)
  assert.deepEqual(fillDoc.getPixel(1, 0), cyan)
  assert.deepEqual(fillDoc.getPixel(0, 1), cyan)
  assert.deepEqual(fillDoc.getPixel(2, 1), white, '斜角同色像素 (2,1) 不得被四连通填充')
  assert.deepEqual(fillDoc.getPixel(1, 2), white, '斜角同色像素 (1,2) 不得被四连通填充')
  assert.deepEqual(fillDoc.getPixel(2, 2), white, '斜角连通区像素 (2,2) 不得被四连通填充')
  assert.equal(fillDoc.undoCount, 1)
  assert.equal(fillDoc.undo().ok, true)
  assert.deepEqual(Array.from(fillDoc.pixels), Array.from(diagPixels), '单步撤销应恢复整片填充')

  // 3) 框选、复制、剪切原子事务、越界粘贴禁止静默裁剪、显式扩画布/裁剪均可单步撤销
  const base4x4 = makeRgbaGrid(4, 4, (x, y) => [x * 50 + 20, y * 50 + 30, (x + y) * 30, (x === 1 && y === 1) ? 128 : 255])
  const selDoc = createPixelDocument(4, 4, base4x4)
  const sel = { x: 0, y: 0, w: 2, h: 2 }

  const copied = copySelectionFromDoc(selDoc, sel)
  assert.equal(copied.ok, true)
  assert.equal(selDoc.undoCount, 0, '复制不应修改撤销栈')

  const cut = cutSelectionFromDoc(selDoc, sel)
  assert.equal(cut.ok, true)
  assert.equal(cut.committed, true)
  assert.equal(selDoc.undoCount, 1, '剪切应为单步原子事务')
  assert.deepEqual(selDoc.getPixel(0, 0), [0, 0, 0, 0])
  assert.deepEqual(selDoc.getPixel(1, 1), [0, 0, 0, 0])
  assert.deepEqual(selDoc.getPixel(2, 0), [120, 30, 60, 255])
  assert.equal(selDoc.undo().ok, true)
  assert.deepEqual(Array.from(selDoc.pixels), Array.from(base4x4), '一次撤销剪切必须完整恢复所有被剪像素')

  // 越界粘贴：未传 overflowMode 时必须拒绝，严禁静默裁剪
  const overflowBounds = inspectPasteBounds(4, 4, 3, 3, 2, 2)
  assert.equal(overflowBounds.hasOverflow, true)
  assert.equal(overflowBounds.overflowPixels, 3)
  assert.equal(overflowBounds.expandedWidth, 5)
  assert.equal(overflowBounds.expandedHeight, 5)

  const blocked = commitPasteToDoc(selDoc, copied.clipboard, 3, 3)
  assert.equal(blocked.ok, false)
  assert.equal(blocked.code, 'PASTE_OVERFLOW_CONFIRMATION_REQUIRED')
  assert.equal(selDoc.width, 4)
  assert.equal(selDoc.height, 4)
  assert.deepEqual(Array.from(selDoc.pixels), Array.from(base4x4))

  // 显式选择「扩画布」（含负坐标越界偏移验证）
  const expandNeg = commitPasteToDoc(selDoc, copied.clipboard, -1, -1, { overflowMode: 'expand' })
  assert.equal(expandNeg.ok, true)
  assert.equal(expandNeg.mode, 'expand')
  assert.equal(selDoc.width, 5)
  assert.equal(selDoc.height, 5)
  // 原画布 (0,0) 已平移至 (1,1)，而被粘贴块位于 (0,0)..(1,1) 完整保留
  assert.deepEqual(selDoc.getPixel(0, 0), [20, 30, 0, 255])
  assert.deepEqual(selDoc.getPixel(1, 1), [70, 80, 60, 128])
  assert.deepEqual(selDoc.getPixel(4, 4), [170, 180, 180, 255])
  assert.equal(selDoc.undo().ok, true, '一次撤销扩画布粘贴必须恢复原尺寸与原像素')
  assert.equal(selDoc.width, 4)
  assert.equal(selDoc.height, 4)
  assert.deepEqual(Array.from(selDoc.pixels), Array.from(base4x4))

  // 显式选择「裁剪」
  const clipped = commitPasteToDoc(selDoc, copied.clipboard, 3, 3, { overflowMode: 'clip' })
  assert.equal(clipped.ok, true)
  assert.equal(clipped.mode, 'clip')
  assert.equal(selDoc.width, 4)
  assert.equal(selDoc.height, 4)
  assert.deepEqual(selDoc.getPixel(3, 3), [20, 30, 0, 255])
  assert.equal(selDoc.undo().ok, true)
  assert.deepEqual(Array.from(selDoc.pixels), Array.from(base4x4))

  // 选区旋转越界保护：3×1 选区在 (0, 3) 顺时针旋转成 1×3 将向下越界 2 像素
  const rotSel = { x: 0, y: 3, w: 3, h: 1 }
  const rotBlocked = transformPixelDoc(selDoc, 'rotateCw90', rotSel)
  assert.equal(rotBlocked.ok, false)
  assert.equal(rotBlocked.code, 'TRANSFORM_OVERFLOW_CONFIRMATION_REQUIRED')
  assert.equal(rotBlocked.bounds.overflowPixels, 2)
  const rotExpanded = transformPixelDoc(selDoc, 'rotateCw90', rotSel, { overflowMode: 'expand' })
  assert.equal(rotExpanded.ok, true)
  assert.equal(selDoc.width, 4)
  assert.equal(selDoc.height, 6)
  assert.equal(selDoc.undo().ok, true)
  assert.equal(selDoc.width, 4)
  assert.equal(selDoc.height, 4)
  assert.deepEqual(Array.from(selDoc.pixels), Array.from(base4x4))
})

test('P04-2 浏览器验收：F3 asym_3x2 旋转 90°/4次复原/翻转与四连通填充不跨斜角', async () => {
  const asymPath = path.join(f3Dir, 'asym_3x2.png')
  const asymOrigBytes = fs.readFileSync(asymPath)
  const asymOrigSha = sha256(asymOrigBytes)

  // 构造 4×4 斜角相邻同色 PNG
  const white = [255, 255, 255, 255]
  const wall = [25, 35, 45, 255]
  const diagRgba = makeRgbaGrid(4, 4, (x, y) => {
    if ((x === 0 && y === 0) || (x === 1 && y === 0) || (x === 0 && y === 1)) return white
    if ((x === 2 && y === 1) || (x === 1 && y === 2) || (x === 2 && y === 2)) return white
    return wall
  })
  const diagPng = encodeRgbaToPng(4, 4, diagRgba)

  await withBrowserSession(async ({ page, url, root }) => {
    const diagPath = path.join(root, 'diag_4x4.png')
    fs.writeFileSync(diagPath, diagPng)

    await page.goto(url)
    await page.waitForFunction(() => document.querySelectorAll('#projects option').length > 0)

    // 创建 v2 工程并导入两个测试图
    await page.click('#add')
    await page.fill('#title', 'P04旋转与填充验收')
    await page.check('#newV2')
    await page.click('#form button.primary')
    await page.waitForFunction(() => document.querySelector('#v2Notice')?.hidden === false)

    await page.setInputFiles('#libFiles', [asymPath, diagPath])
    await page.waitForFunction(() => document.querySelectorAll('#assetList .asset-item').length === 2)

    // 1) 打开 asym_3x2.png 进行旋转与翻转验收
    await page.locator('#assetList .asset-item', { hasText: 'asym_3x2' }).click()
    await page.click('#assetPixelEditBtn')
    await page.waitForSelector('#pixel[open]')

    // 顺时针旋转 90° 一次：3×2 -> 2×3，精确匹配 F3 expected.json
    await page.click('#pxRotCwBtn')
    await page.waitForFunction(() => document.querySelector('#pixelTitle')?.textContent.includes('2 × 3'))
    const rot1Png = await downloadPixelEditorPng(page)
    const rot1 = await decodePngToRgba(rot1Png)
    assert.equal(rot1.width, 2)
    assert.equal(rot1.height, 3)
    for (let y = 0; y < 3; y++) {
      for (let x = 0; x < 2; x++) {
        const o = (y * 2 + x) * 4
        assert.deepEqual(
          [rot1.pixels[o], rot1.pixels[o + 1], rot1.pixels[o + 2], rot1.pixels[o + 3]],
          f3Expected.asym3x2.rotatedCw90.rows[y][x]
        )
      }
    }

    // 再顺时针旋转 3 次（共 4 次）必须逐像素复原为 3×2
    await page.click('#pxRotCwBtn')
    await page.click('#pxRotCwBtn')
    await page.click('#pxRotCwBtn')
    await page.waitForFunction(() => document.querySelector('#pixelTitle')?.textContent.includes('3 × 2'))
    const rot4Png = await downloadPixelEditorPng(page)
    const rot4 = await decodePngToRgba(rot4Png)
    assert.equal(rot4.width, 3)
    assert.equal(rot4.height, 2)
    for (let y = 0; y < 2; y++) {
      for (let x = 0; x < 3; x++) {
        const o = (y * 3 + x) * 4
        assert.deepEqual(
          [rot4.pixels[o], rot4.pixels[o + 1], rot4.pixels[o + 2], rot4.pixels[o + 3]],
          f3Expected.asym3x2.originalRows[y][x]
        )
      }
    }

    // 水平翻转两次、垂直翻转两次复原；单步撤销返回 2×3 后派生副本保存
    await page.click('#pxFlipHBtn')
    await page.click('#pxFlipHBtn')
    await page.click('#pxFlipVBtn')
    await page.click('#pxFlipVBtn')
    await page.click('#pxRotCwBtn')
    await page.waitForFunction(() => document.querySelector('#pixelTitle')?.textContent.includes('2 × 3'))
    await page.click('#pxUndo')
    await page.waitForFunction(() => document.querySelector('#pixelTitle')?.textContent.includes('3 × 2'))
    await page.click('#pxRedo')
    await page.waitForFunction(() => document.querySelector('#pixelTitle')?.textContent.includes('2 × 3'))

    // 派生副本保存，原件 PNG 保持只读
    await page.click('#pxDeriveBtn')
    await page.waitForFunction(() => !document.querySelector('#pixel')?.open)
    await page.waitForFunction(() => document.querySelectorAll('#assetList .asset-item').length === 3)
    await page.click('#save')
    await page.waitForFunction(() => document.querySelector('#status')?.textContent.includes('已保存'))

    // 验证原件对象字节未改动
    const projectId = await page.locator('#projects').inputValue()
    const origOnDisk = fs.readFileSync(path.join(root, projectId, 'objects', asymOrigSha))
    assert.equal(sha256(origOnDisk), asymOrigSha, '旋转并派生副本后只读原件字节必须保持不变')

    // 2) 打开 diag_4x4.png 验证四连通填充不跨斜角且一次撤销完整回退
    await page.locator('#assetList .asset-item', { hasText: 'diag_4x4' }).click()
    await page.click('#assetPixelEditBtn')
    await page.waitForSelector('#pixel[open]')

    await page.click('#pxToolFill')
    await page.fill('#color', '#12ab34')
    await page.fill('#pxAlpha', '200')
    await clickPixelCell(page, 4, 4, 0, 0)

    const filledPng = await downloadPixelEditorPng(page)
    const filled = await decodePngToRgba(filledPng)
    const pxAt = (decoded, x, y) => {
      const o = (y * decoded.width + x) * 4
      return [decoded.pixels[o], decoded.pixels[o + 1], decoded.pixels[o + 2], decoded.pixels[o + 3]]
    }
    assert.deepEqual(pxAt(filled, 0, 0), [0x12, 0xab, 0x34, 200])
    assert.deepEqual(pxAt(filled, 1, 0), [0x12, 0xab, 0x34, 200])
    assert.deepEqual(pxAt(filled, 0, 1), [0x12, 0xab, 0x34, 200])
    assert.deepEqual(pxAt(filled, 2, 1), white, '斜角同色像素 (2,1) 不得被填色')
    assert.deepEqual(pxAt(filled, 1, 2), white, '斜角同色像素 (1,2) 不得被填色')
    assert.deepEqual(pxAt(filled, 2, 2), white, '斜角连通区像素 (2,2) 不得被填色')

    // 一次撤销恢复整个填充区域
    await page.click('#pxUndo')
    const undonePng = await downloadPixelEditorPng(page)
    const undone = await decodePngToRgba(undonePng)
    assert.deepEqual(Array.from(undone.pixels), Array.from(diagRgba), '单步撤销必须恢复四连通填充前的全部像素')
    await page.click('#dismiss')
  })
})

test('P04-3 浏览器验收：框选复制/剪切、粘贴预览取消零改动、越界显式选扩画布或裁剪及单步撤销', async () => {
  const base4x4 = makeRgbaGrid(4, 4, (x, y) => [
    30 + x * 55,
    40 + y * 50,
    90 + (x + y) * 20,
    (x === 1 && y === 1) ? 128 : 255
  ])
  const basePng = encodeRgbaToPng(4, 4, base4x4)
  const baseSha = sha256(basePng)

  await withBrowserSession(async ({ page, url, root }) => {
    const imgPath = path.join(root, 'sel_4x4.png')
    fs.writeFileSync(imgPath, basePng)

    await page.goto(url)
    await page.waitForFunction(() => document.querySelectorAll('#projects option').length > 0)

    await page.click('#add')
    await page.fill('#title', 'P04选区与粘贴验收')
    await page.check('#newV2')
    await page.click('#form button.primary')
    await page.waitForFunction(() => document.querySelector('#v2Notice')?.hidden === false)

    await page.setInputFiles('#libFiles', imgPath)
    await page.waitForFunction(() => document.querySelectorAll('#assetList .asset-item').length === 1)
    await page.click('#assetPixelEditBtn')
    await page.waitForSelector('#pixel[open]')

    // 1) 框选 (0,0)-(1,1) -> 复制 -> 粘贴预览 -> 移动目标 -> 取消粘贴：不得改动画布像素，也不得产生撤销记录
    await page.click('#pxToolSelect')
    await dragPixelCells(page, 4, 4, 0, 0, 1, 1)
    await page.waitForFunction(() => !document.querySelector('#pxCopyBtn')?.disabled)
    await page.click('#pxCopyBtn')
    await page.waitForFunction(() => !document.querySelector('#pxPasteBtn')?.disabled)

    await page.click('#pxPasteBtn')
    await page.waitForFunction(() => document.querySelector('#pxPasteBar')?.hidden === false)
    await page.fill('#pxPasteX', '2')
    await page.fill('#pxPasteY', '2')
    await page.click('#pxPasteCancelBtn')
    await page.waitForFunction(() => document.querySelector('#pxPasteBar')?.hidden === true)

    assert.equal(await page.locator('#pxUndo').isDisabled(), true, '取消粘贴预览不得写入任何历史记录')
    const afterCancelPng = await downloadPixelEditorPng(page)
    const afterCancel = await decodePngToRgba(afterCancelPng)
    assert.deepEqual(Array.from(afterCancel.pixels), Array.from(base4x4), '取消粘贴预览不得改动任何像素')

    // 2) 剪切为单步原子事务，可一次撤销恢复
    await page.click('#pxCutBtn')
    await page.waitForFunction(() => document.querySelector('#pxHistoryInfo')?.textContent.includes('撤销 1'))
    const afterCut = await decodePngToRgba(await downloadPixelEditorPng(page))
    const pxAt = (decoded, x, y) => {
      const o = (y * decoded.width + x) * 4
      return [decoded.pixels[o], decoded.pixels[o + 1], decoded.pixels[o + 2], decoded.pixels[o + 3]]
    }
    assert.deepEqual(pxAt(afterCut, 0, 0), [0, 0, 0, 0])
    assert.deepEqual(pxAt(afterCut, 1, 1), [0, 0, 0, 0])
    assert.deepEqual(pxAt(afterCut, 2, 0), [140, 40, 130, 255])

    await page.click('#pxUndo')
    const afterCutUndo = await decodePngToRgba(await downloadPixelEditorPng(page))
    assert.deepEqual(Array.from(afterCutUndo.pixels), Array.from(base4x4), '一次撤销剪切必须完整恢复')

    // 3) 越界粘贴：2×2 块放到 (3,3) 超出 3 像素，预览条清晰标示目标与越界像素
    await page.click('#pxPasteBtn')
    await page.fill('#pxPasteX', '3')
    await page.fill('#pxPasteY', '3')
    const pasteInfo = await page.locator('#pxPasteInfo').textContent()
    assert.match(pasteInfo, /超出画布 3 像素/)
    assert.match(pasteInfo, /5×5/)
    assert.equal(await page.locator('#pxPasteInfo').evaluate(el => el.classList.contains('is-overflow')), true)

    // 确认粘贴必须弹出显式选择对话框，不允许静默裁剪
    await page.click('#pxPasteConfirmBtn')
    await page.waitForSelector('#pxOverflowDialog[open]')

    // 3a) 先点取消：保持粘贴预览，画布未变
    await page.click('#pxOverflowCancelBtn')
    await page.waitForFunction(() => !document.querySelector('#pxOverflowDialog')?.open)
    assert.equal(await page.locator('#pxPasteBar').evaluate(el => el.hidden), false)

    // 3b) 选择「裁剪超出部分」：画布保持 4×4，仅写入画布内 (3,3)，可一次撤销
    await page.click('#pxPasteConfirmBtn')
    await page.waitForSelector('#pxOverflowDialog[open]')
    await page.click('#pxOverflowClipBtn')
    await page.waitForFunction(() => document.querySelector('#pxPasteBar')?.hidden === true)
    const clipped = await decodePngToRgba(await downloadPixelEditorPng(page))
    assert.equal(clipped.width, 4)
    assert.equal(clipped.height, 4)
    assert.deepEqual(pxAt(clipped, 3, 3), [30, 40, 90, 255])

    await page.click('#pxUndo')
    const afterClipUndo = await decodePngToRgba(await downloadPixelEditorPng(page))
    assert.deepEqual(Array.from(afterClipUndo.pixels), Array.from(base4x4), '一次撤销裁剪粘贴必须恢复整块修改')

    // 3c) 选择「扩画布并完整应用」：画布扩至 5×5，所有 4 像素（含半透明 [85,90,130,128]）完整落地
    await page.click('#pxPasteBtn')
    await page.fill('#pxPasteX', '3')
    await page.fill('#pxPasteY', '3')
    await page.click('#pxPasteConfirmBtn')
    await page.waitForSelector('#pxOverflowDialog[open]')
    await page.click('#pxOverflowExpandBtn')
    await page.waitForFunction(() => document.querySelector('#pixelTitle')?.textContent.includes('5 × 5'))

    const expanded = await decodePngToRgba(await downloadPixelEditorPng(page))
    assert.equal(expanded.width, 5)
    assert.equal(expanded.height, 5)
    assert.deepEqual(pxAt(expanded, 3, 3), [30, 40, 90, 255])
    assert.deepEqual(pxAt(expanded, 4, 3), [85, 40, 110, 255])
    assert.deepEqual(pxAt(expanded, 3, 4), [30, 90, 110, 255])
    assert.deepEqual(pxAt(expanded, 4, 4), [85, 90, 130, 128], '扩画布粘贴的半透明像素必须零损保留')
    assert.deepEqual(pxAt(expanded, 0, 0), [30, 40, 90, 255], '原有画布像素必须完整保留')

    // 一次撤销扩画布粘贴 -> 尺寸与像素完整回到 4×4
    await page.click('#pxUndo')
    await page.waitForFunction(() => document.querySelector('#pixelTitle')?.textContent.includes('4 × 4'))
    const afterExpandUndo = await decodePngToRgba(await downloadPixelEditorPng(page))
    assert.equal(afterExpandUndo.width, 4)
    assert.equal(afterExpandUndo.height, 4)
    assert.deepEqual(Array.from(afterExpandUndo.pixels), Array.from(base4x4))

    // 重做扩画布后明确替换当前显示图并保存，验证原件 4×4 仍保持只读不变
    await page.click('#pxRedo')
    await page.waitForFunction(() => document.querySelector('#pixelTitle')?.textContent.includes('5 × 5'))
    await page.click('#pxReplaceBtn')
    await page.waitForSelector('#pxReplaceConfirmDialog[open]')
    await page.click('#pxReplaceConfirmOk')
    await page.waitForFunction(() => !document.querySelector('#pixel')?.open)

    await page.click('#save')
    await page.waitForFunction(() => document.querySelector('#status')?.textContent.includes('已保存'))
    const projectId = await page.locator('#projects').inputValue()
    const origDisk = fs.readFileSync(path.join(root, projectId, 'objects', baseSha))
    assert.equal(sha256(origDisk), baseSha, '扩画布替换当前图后，4×4 只读原件字节必须完全不变')
  })
})
