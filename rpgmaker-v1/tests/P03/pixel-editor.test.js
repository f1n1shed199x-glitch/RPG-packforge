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
  createPixelDocumentFromPng,
  deriveAssetCopyInDoc,
  replaceAssetCurrentInDoc
} from '../../src/pixel/document.js'
import {
  bresenhamLine,
  clientPointToPixel,
  createPixelToolController
} from '../../src/pixel/tools.js'
import { preparePngAssetImport, appendAssetsToDoc } from '../../src/assets/library.js'
import { createEmptyDocumentV2, validateDocument } from '../../src/core/schema.js'
import { withBrowserSession } from '../helpers/browser.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const projectRoot = path.resolve(__dirname, '../..')
const f3Dir = path.join(projectRoot, 'tests', 'fixtures', 'F3_pixel')
const f3Expected = JSON.parse(fs.readFileSync(path.join(f3Dir, 'expected.json'), 'utf8'))

const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex')

test('P03-1 纯模块验收：非预乘 PNG 无损编解码、1×/8×/非整数坐标、对角插值、右键吸色、按笔撤销/半笔回滚与派生替换保护原件', async () => {
  // 1) F3 asym_3x2.png 无损非预乘解码与重编码（半透明 [160, 60, 200, 128] 零误差）
  const asymBytes = fs.readFileSync(path.join(f3Dir, 'asym_3x2.png'))
  assert.equal(sha256(asymBytes), f3Expected.asym3x2.sha256)

  const docAsym = await createPixelDocumentFromPng(asymBytes, { sourceAssetId: 'a1' })
  assert.equal(docAsym.width, 3)
  assert.equal(docAsym.height, 2)
  for (let y = 0; y < 2; y++) {
    for (let x = 0; x < 3; x++) {
      assert.deepEqual(docAsym.getPixel(x, y), f3Expected.asym3x2.originalRows[y][x])
    }
  }
  const reEncoded = docAsym.toPngBytes()
  const reDecoded = await decodePngToRgba(reEncoded)
  assert.equal(reDecoded.width, 3)
  assert.equal(reDecoded.height, 2)
  assert.deepEqual(Array.from(reDecoded.pixels), Array.from(docAsym.pixels), '重编码再解码后所有像素（含半透明）必须逐字节一致')

  // 2) 1×、8×、非整数显示尺寸下的四角坐标映射与越界拦截
  const rects = [
    { label: '1x', rect: { left: 10, top: 20, width: 16, height: 16 } },
    { label: '8x', rect: { left: 10, top: 20, width: 128, height: 128 } },
    { label: 'non-int 37.5px', rect: { left: 10.25, top: 20.5, width: 37.5, height: 37.5 } }
  ]
  for (const { label, rect } of rects) {
    const cw = rect.width / 16
    const ch = rect.height / 16
    assert.deepEqual(clientPointToPixel(rect.left + cw * 0.5, rect.top + ch * 0.5, rect, 16, 16), { x: 0, y: 0, inside: true }, `${label} 左上角`)
    assert.deepEqual(clientPointToPixel(rect.left + cw * 15.5, rect.top + ch * 0.5, rect, 16, 16), { x: 15, y: 0, inside: true }, `${label} 右上角`)
    assert.deepEqual(clientPointToPixel(rect.left + cw * 0.5, rect.top + ch * 15.5, rect, 16, 16), { x: 0, y: 15, inside: true }, `${label} 左下角`)
    assert.deepEqual(clientPointToPixel(rect.left + cw * 15.5, rect.top + ch * 15.5, rect, 16, 16), { x: 15, y: 15, inside: true }, `${label} 右下角`)
    assert.equal(clientPointToPixel(rect.left - 1, rect.top + 1, rect, 16, 16).inside, false, `${label} 越界左侧`)
    assert.equal(clientPointToPixel(rect.left + rect.width + 0.1, rect.top + 1, rect, 16, 16).inside, false, `${label} 越界右侧`)
  }

  // 3) Bresenham 快速对角插值无断点
  const diag = bresenhamLine(0, 0, 15, 15)
  assert.equal(diag.length, 16)
  for (let i = 0; i < 16; i++) assert.deepEqual(diag[i], { x: i, y: i })
  const revDiag = bresenhamLine(15, 0, 0, 15)
  assert.equal(revDiag.length, 16)
  for (let i = 0; i < 16; i++) assert.deepEqual(revDiag[i], { x: 15 - i, y: i })

  // 4) 工具控制器：右键吸色、对角一笔画、橡皮清 alpha、按笔撤销/重做、半笔取消回滚
  const doc16 = createPixelDocument(16, 16)
  const ctrl = createPixelToolController(doc16, { tool: 'brush', color: [160, 60, 200, 128] })

  // 单笔快速对角线 (0,0) -> (15,15)
  ctrl.pointerDown({ x: 0, y: 0, inside: true }, { button: 0 })
  ctrl.pointerMove({ x: 15, y: 15, inside: true })
  const committed = ctrl.pointerUp()
  assert.equal(committed.committed, true)
  assert.equal(committed.changedCount, 16)
  assert.equal(doc16.undoCount, 1)
  for (let i = 0; i < 16; i++) {
    assert.deepEqual(doc16.getPixel(i, i), [160, 60, 200, 128])
  }

  // 右键吸色直接读取唯一数据源（不污染历史）
  ctrl.setColor([10, 20, 30, 255])
  const picked = ctrl.pointerDown({ x: 7, y: 7, inside: true }, { button: 2 })
  assert.equal(picked.action, 'eyedropper')
  assert.deepEqual(picked.rgba, [160, 60, 200, 128])
  assert.deepEqual(ctrl.state.color, [160, 60, 200, 128])
  assert.equal(doc16.undoCount, 1)

  // 橡皮清 alpha=0
  ctrl.setTool('eraser')
  ctrl.pointerDown({ x: 7, y: 7, inside: true }, { button: 0 })
  ctrl.pointerUp()
  assert.deepEqual(doc16.getPixel(7, 7), [0, 0, 0, 0])
  assert.equal(doc16.undoCount, 2)

  // 一次撤销恢复被擦像素，再一次撤销清空整条对角线，再重做恢复
  assert.equal(doc16.undo().ok, true)
  assert.deepEqual(doc16.getPixel(7, 7), [160, 60, 200, 128])
  assert.equal(doc16.undo().ok, true)
  assert.deepEqual(doc16.getPixel(0, 0), [0, 0, 0, 0])
  assert.deepEqual(doc16.getPixel(15, 15), [0, 0, 0, 0])
  assert.equal(doc16.redo().ok, true)
  assert.deepEqual(doc16.getPixel(0, 0), [160, 60, 200, 128])
  assert.deepEqual(doc16.getPixel(15, 15), [160, 60, 200, 128])

  // 半笔取消（模拟指针移出窗口/取消/切换素材）：不得遗留半笔，不得入历史
  const undoBeforeCancel = doc16.undoCount
  ctrl.setTool('brush')
  ctrl.setColor([255, 0, 0, 255])
  ctrl.pointerDown({ x: 0, y: 15, inside: true }, { button: 0 })
  ctrl.pointerMove({ x: 5, y: 15, inside: true })
  assert.equal(doc16.hasActiveStroke(), true)
  assert.deepEqual(doc16.getPixel(3, 15), [255, 0, 0, 255])
  const canceled = ctrl.cancelActiveStroke()
  assert.equal(canceled.canceled, true)
  assert.equal(doc16.hasActiveStroke(), false)
  assert.equal(doc16.undoCount, undoBeforeCancel)
  for (let x = 0; x <= 5; x++) {
    assert.deepEqual(doc16.getPixel(x, 15), [0, 0, 0, 0], '取消半笔后所有未提交像素必须彻底回滚')
  }

  // 5) 派生副本与明确替换保护只读原件
  const imported = await preparePngAssetImport(
    [{ name: 'asym_3x2.png', relativePath: 'asym_3x2.png', bytes: asymBytes }],
    { kind: 'tile', decodePng: async (_, info) => ({ ok: true, width: info.width, height: info.height }) }
  )
  const v2Doc = appendAssetsToDoc(createEmptyDocumentV2('原件保护测试'), imported.assets)
  const origAsset = v2Doc.assets[0]
  docAsym.beginStroke('edit')
  docAsym.setStrokePixel(2, 1, [10, 200, 30, 255])
  docAsym.commitStroke()
  const editedPng = docAsym.toPngBytes()

  const derived = deriveAssetCopyInDoc(v2Doc, origAsset.id, editedPng)
  assert.equal(derived.ok, true)
  assert.equal(derived.doc.assets.length, 2)
  assert.equal(derived.doc.assets[0].sourceHash, f3Expected.asym3x2.sha256)
  assert.equal(derived.doc.assets[0].currentHash, f3Expected.asym3x2.sha256)
  assert.notEqual(derived.asset.id, origAsset.id)
  assert.equal(derived.asset.derivedFrom, origAsset.id)
  assert.equal(validateDocument(derived.doc).ok, true)

  const blockedReplace = replaceAssetCurrentInDoc(v2Doc, origAsset.id, editedPng)
  assert.equal(blockedReplace.ok, false)
  assert.equal(blockedReplace.code, 'REPLACE_CONFIRMATION_REQUIRED')

  const replaced = replaceAssetCurrentInDoc(v2Doc, origAsset.id, editedPng, { confirmed: true })
  assert.equal(replaced.ok, true)
  assert.equal(replaced.asset.sourceHash, f3Expected.asym3x2.sha256, '明确替换也绝不得修改只读原件 sourceHash')
  assert.notEqual(replaced.asset.currentHash, replaced.asset.sourceHash)
  assert.equal(validateDocument(replaced.doc).ok, true)
})

test('P03-2 真实浏览器端到端验收：1×/8×/非整数显示点四角、快速对角线无断点、右键吸色、橡皮清 alpha、单笔撤销重做与导出重解码对照', async () => {
  const realProjectsDir = path.join(projectRoot, 'projects')
  const existedBefore = fs.existsSync(realProjectsDir)

  // 构造 16×16 空白图，仅在 (8, 8) 写入半透明种子像素 [160, 60, 200, 128]
  const seedRgba = new Uint8Array(16 * 16 * 4)
  const seedOff = (8 * 16 + 8) * 4
  seedRgba[seedOff] = 160
  seedRgba[seedOff + 1] = 60
  seedRgba[seedOff + 2] = 200
  seedRgba[seedOff + 3] = 128
  const seedPng = encodeRgbaToPng(16, 16, seedRgba)

  await withBrowserSession(async ({ page: p, url }) => {
    await p.goto(url)
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v1'))

    // 创建干净 v2 工程并导入 16×16 种子图
    await p.click('#add')
    await p.fill('#title', 'P03画布验收')
    await p.check('#newV2')
    await p.click('#form button.primary')
    await p.waitForFunction(() =>
      document.querySelector('#name').value === 'P03画布验收' &&
      document.querySelector('#status').textContent.includes('已保存 · v1')
    )

    await p.setInputFiles('#libFiles', [{ name: 'canvas_16x16.png', mimeType: 'image/png', buffer: Buffer.from(seedPng) }])
    await p.waitForFunction(() => document.querySelectorAll('#assetList .asset-item').length === 1)

    // 打开像素精修弹窗
    await p.click('#assetPixelEditBtn')
    await p.waitForSelector('#pixel[open]')

    const clickPixel = async (px, py, button = 'left') => {
      const box = await p.locator('#pad').boundingBox()
      assert.ok(box && box.width > 0 && box.height > 0)
      const cx = box.x + ((px + 0.5) / 16) * box.width
      const cy = box.y + ((py + 0.5) / 16) * box.height
      await p.mouse.click(cx, cy, { button })
    }

    const downloadDecodedPixels = async () => {
      const waitDl = p.waitForEvent('download')
      await p.click('#png')
      const bytes = fs.readFileSync(await (await waitDl).path())
      return decodePngToRgba(bytes)
    }

    const getAt = (decoded, x, y) => {
      const o = (y * decoded.width + x) * 4
      return [decoded.pixels[o], decoded.pixels[o + 1], decoded.pixels[o + 2], decoded.pixels[o + 3]]
    }

    // 1) 1× 缩放点左上角 (0, 0) = 红 #ff0000
    await p.selectOption('#pxZoom', '1')
    await p.fill('#color', '#ff0000')
    await p.fill('#pxAlpha', '255')
    await clickPixel(0, 0)

    // 2) 8× 缩放点右上角 (15, 0) = 绿 #00ff00
    await p.selectOption('#pxZoom', '8')
    await p.fill('#color', '#00ff00')
    await clickPixel(15, 0)

    // 3) 非整数缩放 2.5× (40×40) 点左下角 (0, 15) = 蓝 #0000ff
    await p.selectOption('#pxZoom', '2.5')
    await p.fill('#color', '#0000ff')
    await clickPixel(0, 15)

    // 4) 非整数 CSS 显示尺寸 (53.5px × 53.5px) 点右下角 (15, 15) = 黄 #ffff00
    await p.evaluate(() => {
      const el = document.querySelector('#pad')
      el.style.width = '53.5px'
      el.style.height = '53.5px'
    })
    await p.fill('#color', '#ffff00')
    await clickPixel(15, 15)

    // 5) 切回 8×，右键吸取 (8, 8) 的半透明色 [160, 60, 200, 128]
    await p.selectOption('#pxZoom', '8')
    await clickPixel(8, 8, 'right')
    assert.equal(await p.inputValue('#color'), '#a03cc8')
    assert.equal(await p.inputValue('#pxAlpha'), '128')

    // 6) 快速对角线拖动 (1, 1) -> (14, 14)（仅 2 步移动，靠 Bresenham 插值保证无断点）
    await p.fill('#color', '#ff8800')
    await p.fill('#pxAlpha', '255')
    const box8 = await p.locator('#pad').boundingBox()
    const x1 = box8.x + (1.5 / 16) * box8.width
    const y1 = box8.y + (1.5 / 16) * box8.height
    const x14 = box8.x + (14.5 / 16) * box8.width
    const y14 = box8.y + (14.5 / 16) * box8.height
    await p.mouse.move(x1, y1)
    await p.mouse.down()
    await p.mouse.move(x14, y14, { steps: 2 })
    await p.mouse.up()

    // 验证撤销一次即可整笔清除全部 14 格对角线，重做一次全部恢复
    await p.click('#pxUndo')
    const afterUndo = await downloadDecodedPixels()
    for (let i = 1; i <= 14; i++) {
      if (i === 8) assert.deepEqual(getAt(afterUndo, 8, 8), [160, 60, 200, 128], '撤销对角线后 (8,8) 必须恢复原半透明种子像素')
      else assert.deepEqual(getAt(afterUndo, i, i), [0, 0, 0, 0], `撤销对角线后 (${i},${i}) 必须恢复透明`)
    }

    await p.click('#pxRedo')

    // 7) 橡皮清 alpha：擦除 (8, 8) -> [0, 0, 0, 0]
    await p.click('#pxToolEraser')
    await clickPixel(8, 8)

    // 8) 导出 PNG 并无损重解码核对全部像素
    const finalDec = await downloadDecodedPixels()
    assert.equal(finalDec.width, 16)
    assert.equal(finalDec.height, 16)
    assert.deepEqual(getAt(finalDec, 0, 0), [255, 0, 0, 255], '1× 左上角精确命中')
    assert.deepEqual(getAt(finalDec, 15, 0), [0, 255, 0, 255], '8× 右上角精确命中')
    assert.deepEqual(getAt(finalDec, 0, 15), [0, 0, 255, 255], '2.5× 左下角精确命中')
    assert.deepEqual(getAt(finalDec, 15, 15), [255, 255, 0, 255], '53.5px 非整数显示右下角精确命中')
    for (let i = 1; i <= 14; i++) {
      if (i === 8) {
        assert.deepEqual(getAt(finalDec, 8, 8), [0, 0, 0, 0], '橡皮必须清空 alpha 为 0')
      } else {
        assert.deepEqual(getAt(finalDec, i, i), [255, 136, 0, 255], `快速对角线 (${i},${i}) 不得有断点`)
      }
    }
  })

  assert.equal(fs.existsSync(realProjectsDir), existedBefore, '测试不得污染真实 projects 目录')
})

test('P03-3 真实浏览器半笔取消约束（移出窗口/pointercancel/失焦）与派生副本/明确替换（只读原件逐字节不变）', async () => {
  const asymPath = path.join(f3Dir, 'asym_3x2.png')
  const bgPath = path.join(f3Dir, 'bg_remove_7x7.png')
  const asymBytes = fs.readFileSync(asymPath)
  const bgBytes = fs.readFileSync(bgPath)
  const asymHash = f3Expected.asym3x2.sha256
  const bgHash = f3Expected.bgRemove7x7.sha256

  await withBrowserSession(async ({ page: p, url, root }) => {
    await p.goto(url)
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v1'))

    await p.click('#add')
    await p.fill('#title', '半笔与原件保护验收')
    await p.check('#newV2')
    await p.click('#form button.primary')
    await p.waitForFunction(() => document.querySelector('#name').value === '半笔与原件保护验收')
    const pid = await p.inputValue('#projects')

    await p.setInputFiles('#libFiles', [asymPath, bgPath])
    await p.waitForFunction(() => document.querySelectorAll('#assetList .asset-item').length === 2)

    // 1) 打开 asym_3x2.png，模拟拖动中途 pointercancel / 窗口失焦 / 指针移出窗口 -> 绝不遗留半笔
    await p.click(`#assetList .asset-item[data-source-hash="${asymHash}"]`)
    await p.click('#assetPixelEditBtn')
    await p.waitForSelector('#pixel[open]')

    const box = await p.locator('#pad').boundingBox()
    await p.fill('#color', '#ffffff')
    await p.mouse.move(box.x + (0.5 / 3) * box.width, box.y + (0.5 / 2) * box.height)
    await p.mouse.down()
    await p.mouse.move(box.x + (2.5 / 3) * box.width, box.y + (1.5 / 2) * box.height, { steps: 3 })
    // 触发 pointerleave 模拟指针移出浏览器窗口（不触发 pointerup）
    await p.evaluate(() => document.dispatchEvent(new PointerEvent('pointerleave')))
    await p.mouse.up()

    assert.match(await p.textContent('#pxHistoryInfo'), /撤销 0 · 重做 0/)
    const waitCheckDl = p.waitForEvent('download')
    await p.click('#png')
    const afterLeaveDec = await decodePngToRgba(fs.readFileSync(await (await waitCheckDl).path()))
    assert.deepEqual(
      [afterLeaveDec.pixels[0], afterLeaveDec.pixels[1], afterLeaveDec.pixels[2], afterLeaveDec.pixels[3]],
      [255, 0, 0, 255],
      '指针移出窗口后未完成笔画必须回滚，不能遗留半笔'
    )

    // 再次测试 window.blur 回滚半笔
    await p.mouse.move(box.x + (0.5 / 3) * box.width, box.y + (0.5 / 2) * box.height)
    await p.mouse.down()
    await p.evaluate(() => window.dispatchEvent(new Event('blur')))
    await p.mouse.up()
    assert.match(await p.textContent('#pxHistoryInfo'), /撤销 0 · 重做 0/)

    // 2) 正常修改 (2, 1) 为 #123456 并选择「派生副本（原件不变）」
    await p.fill('#color', '#123456')
    await p.fill('#pxAlpha', '255')
    await p.mouse.click(box.x + (2.5 / 3) * box.width, box.y + (1.5 / 2) * box.height)
    assert.match(await p.textContent('#pxHistoryInfo'), /撤销 1 · 重做 0/)
    await p.click('#pxDeriveBtn')
    await p.waitForFunction(() => !document.querySelector('#pixel').open)
    await p.waitForFunction(() => document.querySelectorAll('#assetList .asset-item').length === 3)

    await p.click('#save')
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v2'))

    const v2Saved = JSON.parse(fs.readFileSync(path.join(root, pid, '2.json'), 'utf8'))
    assert.equal(v2Saved.assets.length, 3)
    const origAsym = v2Saved.assets.find(a => a.sourceHash === asymHash)
    const derivedAsym = v2Saved.assets.find(a => a.derivedFrom === origAsym.id)
    assert.ok(origAsym && derivedAsym)
    assert.equal(origAsym.currentHash, asymHash, '派生副本不得改动原素材 currentHash')
    assert.equal(Buffer.compare(fs.readFileSync(path.join(root, pid, 'objects', asymHash)), asymBytes), 0, '只读原件 asym_3x2.png 逐字节未变')

    const derivedDec = await decodePngToRgba(fs.readFileSync(path.join(root, pid, 'objects', derivedAsym.currentHash)))
    const p21Off = (1 * 3 + 2) * 4
    const p11Off = (1 * 3 + 1) * 4
    assert.deepEqual(Array.from(derivedDec.pixels.subarray(p21Off, p21Off + 4)), [0x12, 0x34, 0x56, 255])
    assert.deepEqual(Array.from(derivedDec.pixels.subarray(p11Off, p11Off + 4)), [160, 60, 200, 128], '半透明像素 [160,60,200,128] 派生保存后零失真')

    // 3) 选中 bg_remove_7x7.png -> 绘制 (0,0) -> 替换当前图：先取消再明确确认 -> 原件 sourceHash 保持只读不变
    await p.click(`#assetList .asset-item[data-source-hash="${bgHash}"]`)
    await p.click('#assetPixelEditBtn')
    await p.waitForSelector('#pixel[open]')

    const boxBg = await p.locator('#pad').boundingBox()
    await p.fill('#color', '#ff0000')
    await p.mouse.click(boxBg.x + (0.5 / 7) * boxBg.width, boxBg.y + (0.5 / 7) * boxBg.height)

    // 先点取消替换 -> 编辑窗口保持打开
    await p.click('#pxReplaceBtn')
    await p.waitForSelector('#pxReplaceConfirmDialog[open]')
    await p.click('#pxReplaceConfirmCancel')
    await p.waitForFunction(() => !document.querySelector('#pxReplaceConfirmDialog').open)
    assert.equal(await p.evaluate(() => document.querySelector('#pixel').open), true)

    // 明确确认替换 -> 保存 v3
    await p.click('#pxReplaceBtn')
    await p.waitForSelector('#pxReplaceConfirmDialog[open]')
    await p.click('#pxReplaceConfirmOk')
    await p.waitForFunction(() => !document.querySelector('#pixel').open)

    await p.click('#save')
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v3'))

    const v3Saved = JSON.parse(fs.readFileSync(path.join(root, pid, '3.json'), 'utf8'))
    const replacedBg = v3Saved.assets.find(a => a.sourceHash === bgHash)
    assert.ok(replacedBg)
    assert.equal(replacedBg.sourceHash, bgHash, '明确替换后只读原件 sourceHash 绝不可变')
    assert.notEqual(replacedBg.currentHash, bgHash, '明确替换后 currentHash 应指向新图')
    assert.equal(Buffer.compare(fs.readFileSync(path.join(root, pid, 'objects', bgHash)), bgBytes), 0, '磁盘只读原件 bg_remove_7x7.png 逐字节未变')

    const replacedDec = await decodePngToRgba(fs.readFileSync(path.join(root, pid, 'objects', replacedBg.currentHash)))
    assert.deepEqual(Array.from(replacedDec.pixels.subarray(0, 4)), [255, 0, 0, 255])
  })
})
