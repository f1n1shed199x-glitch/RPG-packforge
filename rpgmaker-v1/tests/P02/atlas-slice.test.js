import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'
import {
  MAX_ATLAS_FRAMES,
  DEFAULT_SLICE_PAGE_SIZE,
  computeSlicePlan,
  extractFrameRgba,
  analyzeTransparentFrames,
  selectCellsByGridBox,
  selectCellsByPixelRect,
  computeResliceMapping,
  applySlicePlanToDoc,
  paginateFrames
} from '../../src/assets/slice.js'
import { preparePngAssetImport, appendAssetsToDoc } from '../../src/assets/library.js'
import { createEmptyDocumentV2, validateDocument } from '../../src/core/schema.js'
import { withBrowserSession, makeSyntheticPngBuffer } from '../helpers/browser.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const projectRoot = path.resolve(__dirname, '../..')
const f2Dir = path.join(projectRoot, 'tests', 'fixtures', 'F2_atlas')
const f2Expected = JSON.parse(fs.readFileSync(path.join(f2Dir, 'expected.json'), 'utf8'))

const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex')

// Minimal pure-Node PNG RGBA decoder (supports 8-bit RGBA colorType 6 & RGB colorType 2, all 5 PNG filters)
function decodePngRgba(buf) {
  assert.equal(buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])), true)
  let offset = 8
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = 0
  const idatParts = []
  while (offset + 12 <= buf.length) {
    const len = buf.readUInt32BE(offset)
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii')
    const data = buf.subarray(offset + 8, offset + 8 + len)
    offset += 12 + len
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      bitDepth = data[8]
      colorType = data[9]
    } else if (type === 'IDAT') {
      idatParts.push(data)
    } else if (type === 'IEND') {
      break
    }
  }
  assert.equal(bitDepth, 8)
  const bpp = colorType === 6 ? 4 : (colorType === 2 ? 3 : 0)
  assert.ok(bpp === 3 || bpp === 4, `Unsupported PNG colorType ${colorType}`)

  const raw = zlib.inflateSync(Buffer.concat(idatParts))
  const stride = width * bpp
  const recon = new Uint8Array(height * stride)

  const paeth = (a, b, c) => {
    const p = a + b - c
    const pa = Math.abs(p - a)
    const pb = Math.abs(p - b)
    const pc = Math.abs(p - c)
    if (pa <= pb && pa <= pc) return a
    if (pb <= pc) return b
    return c
  }

  for (let y = 0; y < height; y++) {
    const filter = raw[y * (1 + stride)]
    const rowStart = y * (1 + stride) + 1
    const dstStart = y * stride
    for (let x = 0; x < stride; x++) {
      const val = raw[rowStart + x]
      const a = x >= bpp ? recon[dstStart + x - bpp] : 0
      const b = y > 0 ? recon[dstStart - stride + x] : 0
      const c = (x >= bpp && y > 0) ? recon[dstStart - stride + x - bpp] : 0
      let out = val
      if (filter === 1) out = (val + a) & 0xff
      else if (filter === 2) out = (val + b) & 0xff
      else if (filter === 3) out = (val + ((a + b) >> 1)) & 0xff
      else if (filter === 4) out = (val + paeth(a, b, c)) & 0xff
      recon[dstStart + x] = out
    }
  }

  const rgba = new Uint8Array(width * height * 4)
  if (bpp === 4) {
    rgba.set(recon)
  } else {
    for (let i = 0, j = 0; i < recon.length; i += 3, j += 4) {
      rgba[j] = recon[i]
      rgba[j + 1] = recon[i + 1]
      rgba[j + 2] = recon[i + 2]
      rgba[j + 3] = 255
    }
  }
  return { width, height, rgba }
}

test('P02-1 纯模块与 F2 样本精确验收：边距/间隔/透明占号/零渗色/余边阻断/非法参数/重切映射/超 256 格分页', async () => {
  const atlas37Bytes = fs.readFileSync(path.join(f2Dir, 'atlas_37x23.png'))
  const atlas38Bytes = fs.readFileSync(path.join(f2Dir, 'atlas_38x23_remainder.png'))
  assert.equal(sha256(atlas37Bytes), f2Expected.atlas37x23.sha256)
  assert.equal(sha256(atlas38Bytes), f2Expected.atlas38x23.sha256)

  const decoded37 = decodePngRgba(atlas37Bytes)
  assert.equal(decoded37.width, f2Expected.atlas37x23.width)
  assert.equal(decoded37.height, f2Expected.atlas37x23.height)

  const f2Params = {
    cellW: f2Expected.atlas37x23.cell.w,
    cellH: f2Expected.atlas37x23.cell.h,
    marginLeft: f2Expected.atlas37x23.margins.left,
    marginRight: f2Expected.atlas37x23.margins.right,
    marginTop: f2Expected.atlas37x23.margins.top,
    marginBottom: f2Expected.atlas37x23.margins.bottom,
    spacingX: f2Expected.atlas37x23.spacing.x,
    spacingY: f2Expected.atlas37x23.spacing.y
  }

  // 1) F2 37×23 精确网格坐标、透明格占号、无边框/间隔渗色
  const rawPlan = computeSlicePlan(decoded37.width, decoded37.height, f2Params)
  assert.equal(rawPlan.ok, true)
  const plan = analyzeTransparentFrames(rawPlan, decoded37.rgba, decoded37.width, decoded37.height)

  assert.equal(plan.effectiveWidth, f2Expected.atlas37x23.effectiveWidth)
  assert.equal(plan.effectiveHeight, f2Expected.atlas37x23.effectiveHeight)
  assert.equal(plan.cols, f2Expected.atlas37x23.cols)
  assert.equal(plan.rows, f2Expected.atlas37x23.rows)
  assert.equal(plan.totalFrames, 6)
  assert.deepEqual(plan.xStarts, f2Expected.atlas37x23.xStarts)
  assert.deepEqual(plan.yStarts, f2Expected.atlas37x23.yStarts)
  assert.equal(plan.remainderX, 0)
  assert.equal(plan.remainderY, 0)
  assert.equal(plan.hasRemainder, false)
  assert.deepEqual(plan.transparentIndices, f2Expected.atlas37x23.transparentIndices)
  assert.equal(plan.frames[2].index, f2Expected.atlas37x23.thirdCellIndex, '透明格必须占号，第三格编号保持为 2')

  const last = plan.frames[5]
  assert.deepEqual(
    { x0: last.x, x1: last.endXInclusive, y0: last.y, y1: last.endYInclusive },
    f2Expected.atlas37x23.lastCellBoundsInclusive
  )

  const [fbR, fbG, fbB, fbA] = f2Expected.atlas37x23.forbiddenBleedRgba
  for (const expFr of f2Expected.atlas37x23.frames) {
    const actualFr = plan.frames[expFr.index]
    assert.equal(actualFr.index, expFr.index)
    assert.equal(actualFr.col, expFr.col)
    assert.equal(actualFr.row, expFr.row)
    assert.equal(actualFr.x, expFr.x)
    assert.equal(actualFr.y, expFr.y)
    assert.equal(actualFr.w, expFr.w)
    assert.equal(actualFr.h, expFr.h)
    assert.equal(actualFr.endXInclusive, expFr.endXInclusive)
    assert.equal(actualFr.endYInclusive, expFr.endYInclusive)
    assert.equal(actualFr.transparent, expFr.transparent)

    const pixels = extractFrameRgba(decoded37.rgba, decoded37.width, decoded37.height, actualFr)
    assert.equal(pixels.length, expFr.w * expFr.h * 4)
    for (let i = 0; i < pixels.length; i += 4) {
      const px = [pixels[i], pixels[i + 1], pixels[i + 2], pixels[i + 3]]
      assert.notDeepEqual(px, [fbR, fbG, fbB, fbA], `帧 #${expFr.index} 不得渗入边框/间隔洋红色`)
      assert.deepEqual(px, expFr.rgba, `帧 #${expFr.index} 每像素必须与原格一致`)
    }
  }

  // 2) 框选最后两列输出引用列表 [1, 2, 4, 5]
  const gridSel = selectCellsByGridBox(plan, 1, 0, 2, 1, 'asset_f2')
  assert.deepEqual(gridSel.map(s => s.index), f2Expected.atlas37x23.lastTwoColsSelection)
  assert.equal(gridSel[0].transparent, true)
  assert.equal(gridSel[1].index, 2)

  const pxSel = selectCellsByPixelRect(plan, 15, 2, 34, 19, 'asset_f2')
  assert.deepEqual(pxSel.map(s => s.index), f2Expected.atlas37x23.lastTwoColsSelection)

  // 3) 非法参数拦截（0、负数、负边距/间隔、越界）
  assert.equal(computeSlicePlan(37, 23, { ...f2Params, cellW: 0 }).ok, false)
  assert.equal(computeSlicePlan(37, 23, { ...f2Params, cellH: 0 }).ok, false)
  assert.equal(computeSlicePlan(37, 23, { ...f2Params, cellW: -5 }).ok, false)
  assert.equal(computeSlicePlan(37, 23, { ...f2Params, marginLeft: -1 }).ok, false)
  assert.equal(computeSlicePlan(37, 23, { ...f2Params, spacingX: -2 }).ok, false)
  assert.equal(computeSlicePlan(37, 23, { ...f2Params, cellW: 40 }).ok, false)
  assert.equal(computeSlicePlan(37, 23, { ...f2Params, marginLeft: 20, marginRight: 20 }).ok, false)

  // 4) F2 38×23 余边检测与显式确认阻断
  const plan38 = computeSlicePlan(f2Expected.atlas38x23.width, f2Expected.atlas38x23.height, f2Params)
  assert.equal(plan38.ok, true)
  assert.equal(plan38.remainderX, f2Expected.atlas38x23.remainderX)
  assert.equal(plan38.remainderY, f2Expected.atlas38x23.remainderY)
  assert.equal(plan38.hasRemainder, true)
  assert.equal(plan38.remainderRects.length, 1)
  assert.deepEqual(plan38.remainderRects[0], { axis: 'x', x: 36, y: 1, w: 1, h: 20 })

  const imported38 = await preparePngAssetImport(
    [{ name: 'atlas_38x23_remainder.png', relativePath: 'atlas_38x23_remainder.png', bytes: atlas38Bytes }],
    { kind: 'tileset', decodePng: async (_, info) => ({ ok: true, width: info.width, height: info.height }) }
  )
  let doc38 = appendAssetsToDoc(createEmptyDocumentV2('余边测试'), imported38.assets)
  const asset38 = doc38.assets[0]

  const blockedRem = applySlicePlanToDoc(doc38, asset38.id, plan38)
  assert.equal(blockedRem.ok, false)
  assert.equal(blockedRem.code, 'REMAINDER_CONFIRMATION_REQUIRED')

  const allowedRem = applySlicePlanToDoc(doc38, asset38.id, plan38, { allowRemainder: true })
  assert.equal(allowedRem.ok, true)
  assert.equal(allowedRem.asset.sourceHash, f2Expected.atlas38x23.sha256, '原件 sourceHash 绝不可修改')
  assert.equal(allowedRem.asset.currentHash, f2Expected.atlas38x23.sha256, '非破坏切片不得改动 currentHash')
  assert.equal(allowedRem.asset.sliceConfig.remainderX, 1)
  assert.equal(allowedRem.asset.sliceConfig.ignoreRemainder, true)
  assert.equal(validateDocument(allowedRem.doc).ok, true)

  // 5) 重新切片映射保持稳定 frameId，并拦截静默删除已被地图引用的帧
  const imported37 = await preparePngAssetImport(
    [{ name: 'atlas_37x23.png', relativePath: 'atlas_37x23.png', bytes: atlas37Bytes }],
    { kind: 'tileset', decodePng: async (_, info) => ({ ok: true, width: info.width, height: info.height }) }
  )
  let doc37 = appendAssetsToDoc(createEmptyDocumentV2('重切映射测试'), imported37.assets)
  const asset37Id = doc37.assets[0].id
  const firstApply = applySlicePlanToDoc(doc37, asset37Id, plan)
  assert.equal(firstApply.ok, true)
  doc37 = firstApply.doc

  // 在地图中引用第 6 格 (frame_5)
  doc37.maps.push({
    id: 'map_test',
    name: '测试地图',
    layers: [{ id: 'layer_ground', cells: [{ x: 0, y: 0, assetId: asset37Id, frameId: doc37.assets[0].frames[5].id }] }]
  })
  // 重切为 2×1（仅 2 格），应阻断静默删除被引用的 frame_5
  const smallerPlan = computeSlicePlan(37, 23, { cellW: 16, cellH: 20, marginLeft: 2, marginRight: 3, marginTop: 1, marginBottom: 2, spacingX: 0, spacingY: 0 })
  assert.equal(smallerPlan.ok, true)
  assert.equal(smallerPlan.totalFrames, 2)
  const blockedRef = applySlicePlanToDoc(doc37, asset37Id, smallerPlan)
  assert.equal(blockedRef.ok, false)
  assert.equal(blockedRef.code, 'REFERENCED_FRAMES_REMOVED')
  assert.deepEqual(blockedRef.brokenRefs, ['frame_5'])

  // 相同矩形重切保持全部 6 个 frameId 不变
  const mapSame = computeResliceMapping(doc37.assets[0].frames, plan)
  assert.equal(mapSame.preservedCount, 6)
  assert.equal(mapSame.removedIds.length, 0)
  assert.deepEqual(mapSame.resolvedFrames.map(f => f.id), doc37.assets[0].frames.map(f => f.id))

  // 6) 超 256 格大图集支持（320×256 按 16×16 切出 320 格，不受 v1 256 格限制，并正确分页）
  assert.ok(MAX_ATLAS_FRAMES > 256)
  const bigPlan = computeSlicePlan(320, 256, { cellW: 16, cellH: 16 })
  assert.equal(bigPlan.ok, true)
  assert.equal(bigPlan.totalFrames, 320)
  assert.equal(bigPlan.cols, 20)
  assert.equal(bigPlan.rows, 16)

  const page1 = paginateFrames(bigPlan.frames, 1, DEFAULT_SLICE_PAGE_SIZE)
  const page5 = paginateFrames(bigPlan.frames, 5, DEFAULT_SLICE_PAGE_SIZE)
  assert.equal(page1.totalPages, 5)
  assert.equal(page1.items.length, 64)
  assert.equal(page1.items[0].index, 0)
  assert.equal(page5.items.length, 64)
  assert.equal(page5.items[0].index, 256)
  assert.equal(page5.items[63].index, 319)

  // 验证 320 格写入正式 v2 文档通过 schema 校验
  const bigRgba = new Uint8Array(320 * 256 * 4)
  const bigPng = makeSyntheticPngBuffer(320, 256, bigRgba)
  const bigImported = await preparePngAssetImport(
    [{ name: 'big_320x256.png', relativePath: 'big_320x256.png', bytes: bigPng }],
    { kind: 'tileset', decodePng: async (_, info) => ({ ok: true, width: info.width, height: info.height }) }
  )
  const bigDoc = appendAssetsToDoc(createEmptyDocumentV2('超256格校验'), bigImported.assets)
  const bigApplied = applySlicePlanToDoc(bigDoc, bigDoc.assets[0].id, bigPlan)
  assert.equal(bigApplied.ok, true)
  assert.equal(bigApplied.asset.frames.length, 320)
  assert.equal(validateDocument(bigApplied.doc).ok, true)
})

test('P02-2 真实浏览器端到端 F2 验收：37×23 精确切片、透明占号、拖动框选 [1,2,4,5]、零渗色、非法拦截与原件逐字节未变', async () => {
  const realProjectsDir = path.join(projectRoot, 'projects')
  const existedBefore = fs.existsSync(realProjectsDir)

  const atlas37Path = path.join(f2Dir, 'atlas_37x23.png')
  const atlas37Bytes = fs.readFileSync(atlas37Path)
  const atlas37Hash = f2Expected.atlas37x23.sha256

  await withBrowserSession(async ({ page: p, url, root }) => {
    await p.goto(url)
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v1'))

    // 1) 创建干净 v2 工程并导入 F2 37×23 图集
    await p.click('#add')
    await p.fill('#title', 'F2图集切片验收')
    await p.check('#newV2')
    await p.click('#form button.primary')
    await p.waitForFunction(() =>
      document.querySelector('#name').value === 'F2图集切片验收' &&
      document.querySelector('#status').textContent.includes('已保存 · v1')
    )
    const pid = await p.inputValue('#projects')

    await p.selectOption('#libImportKind', 'tileset')
    await p.setInputFiles('#libFiles', [atlas37Path])
    await p.waitForFunction(() => document.querySelectorAll('#assetList .asset-item').length === 1)

    // 2) 打开图集切片器并输入 F2 精确参数（10×9，边距 L2 R1 T1 B2，间隔 X2 Y2）
    await p.click('#assetSliceBtn')
    await p.waitForSelector('#sliceDialog[open]')

    await p.fill('#sliceCellW', '10')
    await p.fill('#sliceCellH', '9')
    await p.fill('#sliceMarginL', '2')
    await p.fill('#sliceMarginR', '1')
    await p.fill('#sliceMarginT', '1')
    await p.fill('#sliceMarginB', '2')
    await p.fill('#sliceSpacingX', '2')
    await p.fill('#sliceSpacingY', '2')

    const statusText = await p.textContent('#sliceStatus')
    assert.match(statusText, /有效区 34×20/)
    assert.match(statusText, /3 列 × 2 行 = 共 6 格/)
    assert.match(statusText, /透明占号 1 格（#1）/)
    assert.match(statusText, /首格 \(2,1\)–\(11,9\)/)
    assert.match(statusText, /末格 \(26,12\)–\(35,20\)/)
    assert.match(statusText, /无余边/)

    // 3) 校验 6 张预览格缩略图逐像素无渗色且与 F2 期望完全一致
    const cardPixels = await p.evaluate(() => {
      return Array.from(document.querySelectorAll('#sliceFrameList .slice-frame-card')).map(card => {
        const c = card.querySelector('canvas.slice-frame-thumb')
        const g = c.getContext('2d')
        const data = g.getImageData(0, 0, c.width, c.height).data
        let hasMagentaBleed = false
        for (let i = 0; i < data.length; i += 4) {
          if (data[i] === 255 && data[i + 1] === 0 && data[i + 2] === 255 && data[i + 3] === 255) {
            hasMagentaBleed = true
            break
          }
        }
        return {
          index: Number(card.dataset.frameIndex),
          col: Number(card.dataset.col),
          row: Number(card.dataset.row),
          transparent: card.dataset.transparent === '1',
          w: c.width,
          h: c.height,
          hasMagentaBleed,
          topLeft: [data[0], data[1], data[2], data[3]],
          bottomRight: [
            data[data.length - 4],
            data[data.length - 3],
            data[data.length - 2],
            data[data.length - 1]
          ]
        }
      })
    })

    assert.equal(cardPixels.length, 6)
    for (const expFr of f2Expected.atlas37x23.frames) {
      const actual = cardPixels[expFr.index]
      assert.equal(actual.index, expFr.index)
      assert.equal(actual.col, expFr.col)
      assert.equal(actual.row, expFr.row)
      assert.equal(actual.transparent, expFr.transparent)
      assert.equal(actual.w, expFr.w)
      assert.equal(actual.h, expFr.h)
      assert.equal(actual.hasMagentaBleed, false, `浏览器预览格 #${expFr.index} 不得渗入边框洋红`)
      assert.deepEqual(actual.topLeft, expFr.rgba)
      assert.deepEqual(actual.bottomRight, expFr.rgba)
    }

    // 4) 在 #sliceCanvas 上真实鼠标拖动框选最后两列（像素 (16, 3) 拖到 (33, 18)）
    const box = await p.locator('#sliceCanvas').boundingBox()
    assert.ok(box && box.width > 0 && box.height > 0)
    const startX = box.x + (16 / 37) * box.width
    const startY = box.y + (3 / 23) * box.height
    const endX = box.x + (33 / 37) * box.width
    const endY = box.y + (18 / 23) * box.height

    await p.mouse.move(startX, startY)
    await p.mouse.down()
    await p.mouse.move(endX, endY, { steps: 6 })
    await p.mouse.up()

    const selectedRefs = await p.evaluate(() =>
      Array.from(document.querySelectorAll('#sliceSelectionOutput .slice-ref-item')).map(el => ({
        index: Number(el.dataset.frameIndex),
        frameId: el.dataset.frameId,
        col: Number(el.dataset.col),
        row: Number(el.dataset.row),
        transparent: el.dataset.transparent === '1'
      }))
    )
    assert.deepEqual(selectedRefs.map(r => r.index), f2Expected.atlas37x23.lastTwoColsSelection)
    assert.equal(selectedRefs[0].transparent, true)
    assert.equal(selectedRefs[1].index, 2)

    // 5) 非法输入阻断测试（格宽 0、负边距、超界格宽）
    await p.fill('#sliceCellW', '0')
    assert.equal(await p.isDisabled('#sliceApplyBtn'), true)
    assert.match(await p.textContent('#sliceStatus'), /格宽必须为正整数/)

    await p.fill('#sliceCellW', '10')
    await p.fill('#sliceMarginL', '-1')
    assert.equal(await p.isDisabled('#sliceApplyBtn'), true)
    assert.match(await p.textContent('#sliceStatus'), /四周边距必须为非负整数/)

    await p.fill('#sliceMarginL', '2')
    await p.fill('#sliceCellW', '100')
    assert.equal(await p.isDisabled('#sliceApplyBtn'), true)
    assert.match(await p.textContent('#sliceStatus'), /超出有效切片区域/)

    // 6) 恢复合法 F2 参数并应用、保存、刷新回读
    await p.fill('#sliceCellW', '10')
    assert.equal(await p.isDisabled('#sliceApplyBtn'), false)
    await p.click('#sliceApplyBtn')
    await p.waitForFunction(() => !document.querySelector('#sliceDialog').open)

    await p.click('#save')
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v2'))

    // 检查磁盘 2.json 与 objects/<sourceHash> 逐字节未变
    const savedDoc = JSON.parse(fs.readFileSync(path.join(root, pid, '2.json'), 'utf8'))
    assert.equal(savedDoc.format, 2)
    assert.equal(savedDoc.assets.length, 1)
    assert.equal(savedDoc.assets[0].sourceHash, atlas37Hash)
    assert.equal(savedDoc.assets[0].currentHash, atlas37Hash)
    assert.equal(savedDoc.assets[0].frames.length, 6)
    assert.equal(savedDoc.assets[0].frames[1].transparent, true)
    assert.equal(savedDoc.assets[0].frames[2].index, 2)
    assert.equal(savedDoc.assets[0].frames[5].x, 26)
    assert.equal(savedDoc.assets[0].frames[5].y, 12)

    const diskAtlas = fs.readFileSync(path.join(root, pid, 'objects', atlas37Hash))
    assert.equal(Buffer.compare(diskAtlas, atlas37Bytes), 0, '非破坏切片后磁盘原件 PNG 必须逐字节未改动')
  })

  assert.equal(fs.existsSync(realProjectsDir), existedBefore, '测试不得污染真实 projects 目录')
})

test('P02-3 真实浏览器余边确认（38×23 取消与忽略余边）及超 256 格大图分页（320 格 / 5 页）', async () => {
  const atlas38Path = path.join(f2Dir, 'atlas_38x23_remainder.png')
  const atlas38Bytes = fs.readFileSync(atlas38Path)
  const atlas38Hash = f2Expected.atlas38x23.sha256

  // 构造 320×256 PNG（16×16 切出 20×16 = 320 格，严格超过 256 格）
  const bigRgba = new Uint8Array(320 * 256 * 4)
  for (let y = 0; y < 256; y++) {
    for (let x = 0; x < 320; x++) {
      const o = (y * 320 + x) * 4
      bigRgba[o] = (Math.floor(x / 16) * 12) & 0xff
      bigRgba[o + 1] = (Math.floor(y / 16) * 15) & 0xff
      bigRgba[o + 2] = 180
      bigRgba[o + 3] = 255
    }
  }
  const bigPng = makeSyntheticPngBuffer(320, 256, bigRgba)
  const bigHash = sha256(bigPng)

  await withBrowserSession(async ({ page: p, url, root }) => {
    await p.goto(url)
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v1'))

    // 创建干净 v2 工程
    await p.click('#add')
    await p.fill('#title', '余边与大图分页验收')
    await p.check('#newV2')
    await p.click('#form button.primary')
    await p.waitForFunction(() =>
      document.querySelector('#name').value === '余边与大图分页验收' &&
      document.querySelector('#status').textContent.includes('已保存 · v1')
    )
    const pid = await p.inputValue('#projects')

    // 导入 38×23 余边图集 + 320×256 大图集
    await p.selectOption('#libImportKind', 'tileset')
    await p.setInputFiles('#libFiles', [
      { name: 'atlas_38x23_remainder.png', mimeType: 'image/png', buffer: atlas38Bytes },
      { name: 'big_320x256.png', mimeType: 'image/png', buffer: bigPng }
    ])
    await p.waitForFunction(() => document.querySelectorAll('#assetList .asset-item').length === 2)

    // 1) 选中 38×23 余边图集，输入 F2 参数 -> 检测到右余 1 px
    await p.click(`#assetList .asset-item[data-source-hash="${atlas38Hash}"]`)
    await p.click('#assetSliceBtn')
    await p.waitForSelector('#sliceDialog[open]')

    await p.fill('#sliceCellW', '10')
    await p.fill('#sliceCellH', '9')
    await p.fill('#sliceMarginL', '2')
    await p.fill('#sliceMarginR', '1')
    await p.fill('#sliceMarginT', '1')
    await p.fill('#sliceMarginB', '2')
    await p.fill('#sliceSpacingX', '2')
    await p.fill('#sliceSpacingY', '2')

    assert.match(await p.textContent('#sliceStatus'), /右余 1 px，下余 0 px/)

    // 点击应用 -> 弹出余边确认框 -> 选择“取消” -> 切片不被应用
    await p.click('#sliceApplyBtn')
    await p.waitForSelector('#sliceRemainderDialog[open]')
    await p.click('#sliceRemainderCancel')
    await p.waitForFunction(() => !document.querySelector('#sliceRemainderDialog').open)
    assert.equal(await p.evaluate(() => document.querySelector('#sliceDialog').open), true, '取消余边后切片窗口仍保持打开等待调整')

    // 再次点击应用 -> 选择“保留原件并忽略余边” -> 成功应用 6 格
    await p.click('#sliceApplyBtn')
    await p.waitForSelector('#sliceRemainderDialog[open]')
    await p.click('#sliceRemainderConfirm')
    await p.waitForFunction(() => !document.querySelector('#sliceDialog').open)

    // 2) 选中 320×256 大图集，验证默认 16×16 切出 320 格且按 64/页 分 5 页展示
    await p.click(`#assetList .asset-item[data-source-hash="${bigHash}"]`)
    await p.click('#assetSliceBtn')
    await p.waitForSelector('#sliceDialog[open]')

    assert.match(await p.textContent('#sliceStatus'), /20 列 × 16 行 = 共 320 格/)
    assert.match(await p.textContent('#slicePageInfo'), /第 1 \/ 5 页.*共 320 格/)
    assert.equal(await p.locator('#sliceFrameList .slice-frame-card').count(), 64, '分页列表每页仅渲染 64 格')

    // 翻至第 5 页（索引 256..319）
    for (let i = 0; i < 4; i++) {
      await p.click('#slicePageNext')
    }
    assert.match(await p.textContent('#slicePageInfo'), /第 5 \/ 5 页.*显示 257–320/)
    const lastPageFirst = await p.locator('#sliceFrameList .slice-frame-card').first().getAttribute('data-frame-index')
    const lastPageLast = await p.locator('#sliceFrameList .slice-frame-card').last().getAttribute('data-frame-index')
    assert.equal(lastPageFirst, '256')
    assert.equal(lastPageLast, '319')

    await p.click('#sliceApplyBtn')
    await p.waitForFunction(() => !document.querySelector('#sliceDialog').open)

    // 3) 保存并验证两张图集切片持久化且原件字节均未改动
    await p.click('#save')
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v2'))

    const saved = JSON.parse(fs.readFileSync(path.join(root, pid, '2.json'), 'utf8'))
    const saved38 = saved.assets.find(a => a.sourceHash === atlas38Hash)
    const savedBig = saved.assets.find(a => a.sourceHash === bigHash)
    assert.ok(saved38 && savedBig)
    assert.equal(saved38.frames.length, 6)
    assert.equal(saved38.sliceConfig.remainderX, 1)
    assert.equal(saved38.sliceConfig.ignoreRemainder, true)
    assert.equal(savedBig.frames.length, 320, '正式 v2 数据不得受旧 256 格限制，必须完整保存 320 格')

    assert.equal(Buffer.compare(fs.readFileSync(path.join(root, pid, 'objects', atlas38Hash)), atlas38Bytes), 0)
    assert.equal(Buffer.compare(fs.readFileSync(path.join(root, pid, 'objects', bigHash)), bigPng), 0)
  })
})
