import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { DOCUMENT_FORMAT_V2, validateDocument } from '../../src/core/schema.js'
import {
  createViewport,
  computeBackingSize,
  fitViewportToMap,
  zoomViewportAt,
  panViewport,
  cssToWorld,
  cssToBacking,
  tileCenterToCss,
  cssToTile,
  clientToTile,
  backingPixelToTile,
  computeVisibleTileRange
} from '../../src/map/viewport.js'
import {
  buildLayerCacheKey,
  computeLayerContentVersion,
  createMapRenderCache,
  renderMapViewport
} from '../../src/map/render.js'
import { launchBrowser, withTempServer, withBrowserSession } from '../helpers/browser.js'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const f1Dir = path.join(projectRoot, 'tests', 'fixtures', 'F1_assets')
const f2Dir = path.join(projectRoot, 'tests', 'fixtures', 'F2_atlas')
const f4Dir = path.join(projectRoot, 'tests', 'fixtures', 'F4_maps')

function sha256Of(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

function makeSimpleTileAsset(id, name, pngPath) {
  const bytes = fs.readFileSync(pngPath)
  const hash = sha256Of(bytes)
  return {
    hash,
    bytes,
    asset: {
      id,
      name,
      kind: 'tile',
      sourceHash: hash,
      currentHash: hash,
      width: 16,
      height: 16,
      tags: ['test'],
      frames: [{ id: 'frame_0', x: 0, y: 0, w: 16, h: 16, anchorX: 0, anchorY: 0, durationMs: 0 }]
    }
  }
}

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0)
  }
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii')
  const lenBuf = Buffer.alloc(4)
  lenBuf.writeUInt32BE(data.length, 0)
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0)
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf])
}

function encodeSolidPng(width, height, r, g, b, a = 255) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0
  const rowSize = 1 + width * 4
  const raw = Buffer.alloc(rowSize * height)
  for (let y = 0; y < height; y++) {
    const rowOff = y * rowSize
    raw[rowOff] = 0
    for (let x = 0; x < width; x++) {
      const px = rowOff + 1 + x * 4
      raw[px] = r
      raw[px + 1] = g
      raw[px + 2] = b
      raw[px + 3] = a
    }
  }
  const idat = zlib.deflateSync(raw)
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))])
}

function makeSolidPngAsset(id, name, [r, g, b, a = 255]) {
  const bytes = encodeSolidPng(16, 16, r, g, b, a)
  const hash = sha256Of(bytes)
  return {
    hash,
    bytes,
    asset: {
      id,
      name,
      kind: 'tile',
      sourceHash: hash,
      currentHash: hash,
      width: 16,
      height: 16,
      tags: ['test'],
      frames: [{ id: 'frame_0', x: 0, y: 0, w: 16, h: 16, anchorX: 0, anchorY: 0, durationMs: 0 }]
    }
  }
}

function loadF4ProjectBundle() {
  const mapsFixture = JSON.parse(fs.readFileSync(path.join(f4Dir, 'maps_fixture.json'), 'utf8'))
  const f2Exp = JSON.parse(fs.readFileSync(path.join(f2Dir, 'expected.json'), 'utf8'))
  const red = makeSimpleTileAsset('asset_f1_red', '红草地', path.join(f1Dir, 'dir_a', '草地.png'))
  const stone = makeSimpleTileAsset('asset_f1_stone', '石板', path.join(f1Dir, 'dir_a', '石头.png'))
  const atlasBytes = fs.readFileSync(path.join(f2Dir, 'atlas_37x23.png'))
  const atlasHash = sha256Of(atlasBytes)

  const objects = new Map([
    [red.hash, red.bytes],
    [stone.hash, stone.bytes],
    [atlasHash, atlasBytes]
  ])

  const doc = {
    format: DOCUMENT_FORMAT_V2,
    name: 'M02 视口验收工程',
    assets: [
      red.asset,
      stone.asset,
      {
        id: 'asset_f2',
        name: '图集37x23',
        kind: 'tileset',
        sourceHash: atlasHash,
        currentHash: atlasHash,
        width: f2Exp.atlas37x23.width,
        height: f2Exp.atlas37x23.height,
        tags: ['atlas'],
        frames: f2Exp.atlas37x23.frames.map(f => ({
          id: `frame_${f.index}`,
          x: f.x,
          y: f.y,
          w: f.w,
          h: f.h,
          anchorX: 0,
          anchorY: 0,
          durationMs: 0
        }))
      }
    ],
    maps: [
      structuredClone(mapsFixture.linkedMaps[0]),
      structuredClone(mapsFixture.wide129x6),
      structuredClone(mapsFixture.narrow5x6),
      structuredClone(mapsFixture.linkedMaps[1])
    ],
    characters: [],
    events: [],
    sources: [],
    activities: [],
    extensions: {}
  }
  assert.equal(validateDocument(doc).ok, true)
  return { doc, objects }
}

function makeMockCtx() {
  const ops = []
  return {
    ops,
    imageSmoothingEnabled: true,
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    setTransform(...args) { ops.push(['setTransform', ...args]) },
    clearRect(...args) { ops.push(['clearRect', ...args]) },
    fillRect(...args) { ops.push(['fillRect', ...args]) },
    strokeRect(...args) { ops.push(['strokeRect', ...args]) },
    beginPath() { ops.push(['beginPath']) },
    moveTo(...args) { ops.push(['moveTo', ...args]) },
    lineTo(...args) { ops.push(['lineTo', ...args]) },
    stroke() { ops.push(['stroke']) },
    save() { ops.push(['save']) },
    restore() { ops.push(['restore']) },
    translate(...args) { ops.push(['translate', ...args]) },
    scale(...args) { ops.push(['scale', ...args]) },
    transform(...args) { ops.push(['transform', ...args]) },
    drawImage(...args) { ops.push(['drawImage', ...args]) }
  }
}

function makeMockOffscreenFactory() {
  return (width, height) => {
    const c = makeMockCtx()
    return {
      width,
      height,
      getContext: () => c
    }
  }
}

async function postJson(url, body) {
  const res = await fetch(url + '/projects', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  })
  return { status: res.status, body: await res.json() }
}

async function seedV2ProjectOnServer(url, doc, objects) {
  const skeleton = {
    format: DOCUMENT_FORMAT_V2,
    name: doc.name,
    assets: [],
    maps: [],
    characters: [],
    events: [],
    sources: [],
    activities: [],
    extensions: {}
  }
  const created = await postJson(url, { rev: 0, data: skeleton })
  assert.equal(created.status, 200)
  const id = created.body.id
  for (const [sha, bytes] of objects.entries()) {
    const put = await fetch(`${url}/projects/${id}/objects/${sha}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: bytes
    })
    assert.equal(put.status, 200)
  }
  const saved = await postJson(url, { id, rev: 1, data: doc })
  assert.equal(saved.status, 200)
  return { id, rev: saved.body.rev }
}

test('M02-1 纯模块验收：CSS/画布像素/格坐标分离、50%/100%/300% 与 DPR 1/2 同格拾取一致、鼠标中心缩放、可见范围裁剪与多维缓存键隔离', () => {
  const { doc } = loadF4ProjectBundle()
  const ferryMap = doc.maps.find(m => m.id === 'map_ferry')
  const wideMap = doc.maps.find(m => m.id === 'map_wide_129x6')
  const origFerrySnapshot = structuredClone(ferryMap)

  // 1) 非固定 640×448 画布尺寸 + DPR 1 与 DPR 2 独立计算背板像素
  const cssW = 813
  const cssH = 519
  const b1 = computeBackingSize(cssW, cssH, 1)
  const b2 = computeBackingSize(cssW, cssH, 2)
  assert.equal(b1.backingWidth, 813)
  assert.equal(b1.backingHeight, 519)
  assert.equal(b2.backingWidth, 1626)
  assert.equal(b2.backingHeight, 1038)

  // 2) 同格 (3, 2) 在 50%、100%、300% 与设备倍率 1/2 下拾取完全相同
  const rect = { left: 120, top: 80, width: cssW, height: cssH }
  for (const zoom of [0.5, 1, 3]) {
    const vp = createViewport({ zoom, panX: 45, panY: 30, showGrid: true })
    const center = tileCenterToCss(vp, ferryMap, 3, 2)
    for (const dpr of [1, 2]) {
      const fromCss = cssToTile(vp, ferryMap, center.cssX, center.cssY, cssW, cssH)
      const fromClient = clientToTile(vp, ferryMap, rect.left + center.cssX, rect.top + center.cssY, rect)
      const backingPt = cssToBacking(center.cssX, center.cssY, dpr)
      const fromBacking = backingPixelToTile(vp, ferryMap, backingPt.backingX, backingPt.backingY, cssW, cssH, dpr)
      for (const picked of [fromCss, fromClient, fromBacking]) {
        assert.ok(picked, `zoom=${zoom} dpr=${dpr} 必须命中目标格`)
        assert.equal(picked.x, 3)
        assert.equal(picked.y, 2)
        assert.equal(picked.index, 2 * ferryMap.width + 3)
      }
    }
  }

  // 3) 鼠标为缩放中心：缩放前后指针下方世界坐标严格不变
  const vpStart = fitViewportToMap(ferryMap, cssW, cssH)
  const focusCssX = 340
  const focusCssY = 215
  const worldBefore = cssToWorld(vpStart, focusCssX, focusCssY)
  const vpZoomed = zoomViewportAt(vpStart, 3, focusCssX, focusCssY)
  const worldAfter = cssToWorld(vpZoomed, focusCssX, focusCssY)
  assert.ok(Math.abs(worldAfter.worldX - worldBefore.worldX) < 1e-9, '鼠标中心缩放 X 坐标不得漂移')
  assert.ok(Math.abs(worldAfter.worldY - worldBefore.worldY) < 1e-9, '鼠标中心缩放 Y 坐标不得漂移')

  // 4) 平移与越界/画布外返回 null
  const vpPanned = panViewport(vpZoomed, -50, 35)
  assert.equal(vpPanned.panX, vpZoomed.panX - 50)
  assert.equal(vpPanned.panY, vpZoomed.panY + 35)
  assert.equal(cssToTile(vpStart, ferryMap, -1, 10, cssW, cssH), null, '画布左侧外必须返回 null')
  assert.equal(cssToTile(vpStart, ferryMap, cssW, 10, cssW, cssH), null, '画布右侧外必须返回 null')
  assert.equal(clientToTile(vpStart, ferryMap, rect.left - 5, rect.top + 10, rect), null)
  assert.equal(clientToTile(vpStart, ferryMap, rect.left + 1, rect.top + 1, rect), null, '画布内但地图边界外必须返回 null')

  // 5) 缩放、平移与适配绝不修改地图逻辑数据
  assert.deepEqual(ferryMap, origFerrySnapshot, '缩放和平移不得修改地图数据')

  // 6) 可见范围裁剪：129×6 宽图在 320×200 视口 100% 下仅绘制可见列与 1 个块
  const wideVp = createViewport({ zoom: 1, panX: 0, panY: 0, showGrid: true })
  const visRange = computeVisibleTileRange(wideVp, wideMap, 320, 200)
  assert.equal(visRange.empty, false)
  assert.equal(visRange.minX, 0)
  assert.equal(visRange.maxX, 19)
  assert.equal(visRange.minY, 0)
  assert.equal(visRange.maxY, 5)
  assert.equal(visRange.count, 120, '129×6 仅应裁剪出可见 20×6 = 120 格，而非全图 774 格')

  const cache = createMapRenderCache({ maxEntries: 32 })
  const mockFactory = makeMockOffscreenFactory()
  const rWide = renderMapViewport(makeMockCtx(), {
    projectId: 'proj_alpha',
    doc,
    map: wideMap,
    viewport: wideVp,
    cssWidth: 320,
    cssHeight: 200,
    dpr: 1,
    cache,
    createOffscreenCanvas: mockFactory
  })
  assert.equal(rWide.drawnChunks, 1, '129×6 仅需绘制首个 32 列可见块，不得绘制全部 5 块')
  assert.equal(rWide.cacheMisses, 1)

  // 平移/缩放再次绘制命中缓存（cacheHits === 1, cacheMisses === 0）
  const rWide2 = renderMapViewport(makeMockCtx(), {
    projectId: 'proj_alpha',
    doc,
    map: wideMap,
    viewport: panViewport(wideVp, -16, 0),
    cssWidth: 320,
    cssHeight: 200,
    dpr: 2,
    cache,
    createOffscreenCanvas: mockFactory
  })
  assert.equal(rWide2.cacheHits, 1)
  assert.equal(rWide2.cacheMisses, 0)

  // 7) 缓存键包含工程、地图、层、内容版本；同名同 ID 跨工程不串图；隐藏上层仅绘下层
  const rA = renderMapViewport(makeMockCtx(), {
    projectId: 'proj_A',
    doc,
    map: ferryMap,
    viewport: vpStart,
    cssWidth: cssW,
    cssHeight: cssH,
    dpr: 1,
    cache,
    createOffscreenCanvas: mockFactory
  })
  assert.equal(rA.drawnLayers, 2)
  assert.equal(rA.cacheKeys.length, 2)
  assert.ok(rA.cacheKeys[0].startsWith('proj_A::map_ferry::ferry_ground::'))
  assert.ok(rA.cacheKeys[1].startsWith('proj_A::map_ferry::ferry_decor::'))

  // 同地图 ID、同图层 ID 放到工程 B，缓存键前缀变为 proj_B，绝不命中 proj_A 缓存
  const rB = renderMapViewport(makeMockCtx(), {
    projectId: 'proj_B',
    doc,
    map: ferryMap,
    viewport: vpStart,
    cssWidth: cssW,
    cssHeight: cssH,
    dpr: 1,
    cache,
    createOffscreenCanvas: mockFactory
  })
  assert.equal(rB.cacheHits, 0, '切到 proj_B 绝不能命中 proj_A 同名地图缓存')
  assert.equal(rB.cacheMisses, 2)
  assert.ok(rB.cacheKeys[0].startsWith('proj_B::map_ferry::ferry_ground::'))

  // 内容变化导致 contentVersion 变化
  const verBefore = computeLayerContentVersion(doc, ferryMap, ferryMap.layers[1])
  const modifiedMap = structuredClone(ferryMap)
  modifiedMap.layers[1].cells[0] = { assetId: 'asset_f2', frameId: 'frame_0', h: false, v: false, d: false }
  const verAfter = computeLayerContentVersion(doc, modifiedMap, modifiedMap.layers[1])
  assert.notEqual(verAfter, verBefore)
  assert.notEqual(
    buildLayerCacheKey({ projectId: 'proj_A', mapId: 'map_ferry', layerId: 'ferry_decor', contentVersion: verBefore }),
    buildLayerCacheKey({ projectId: 'proj_A', mapId: 'map_ferry', layerId: 'ferry_decor', contentVersion: verAfter })
  )

  // 隐藏上层 -> 仅绘制底层 1 层
  const hiddenTopMap = structuredClone(ferryMap)
  hiddenTopMap.layers[1].visible = false
  const rHidden = renderMapViewport(makeMockCtx(), {
    projectId: 'proj_A',
    doc,
    map: hiddenTopMap,
    viewport: vpStart,
    cssWidth: cssW,
    cssHeight: cssH,
    dpr: 1,
    cache,
    createOffscreenCanvas: mockFactory
  })
  assert.equal(rHidden.drawnLayers, 1)
  assert.ok(rHidden.cacheKeys.every(k => k.includes('::ferry_ground::')))
})

test('M02-2 真实浏览器：同格在 50%/100%/300% 与 DPR 1/2 下拾取相同、鼠标中心缩放、空格平移、适配、网格与画布外无目标且不改数据', async () => {
  await withTempServer(async ({ url }) => {
    const { doc, objects } = loadF4ProjectBundle()
    await seedV2ProjectOnServer(url, doc, objects)

    const browser = await launchBrowser()
    try {
      for (const dpr of [1, 2]) {
        const context = await browser.newContext({
          viewport: { width: 1280, height: 860 },
          deviceScaleFactor: dpr
        })
        const p = await context.newPage()
        p.setDefaultTimeout(15000)
        const pageErrors = []
        p.on('pageerror', err => pageErrors.push(err.message || String(err)))

        try {
          await p.goto(url)
          await p.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v2'))
          await p.waitForFunction(() => !document.querySelector('#v2ViewportBar').hidden)

          // 确认 DPR 与画布背板尺寸分离（按实际 CSS 矩形 × DPR，而非固定 640×448）
          const canvasMetrics = await p.evaluate(() => {
            const c = document.getElementById('map')
            const r = c.getBoundingClientRect()
            return {
              cssW: r.width,
              cssH: r.height,
              backingW: c.width,
              backingH: c.height,
              dpr: Number(c.dataset.vpDpr)
            }
          })
          assert.equal(canvasMetrics.dpr, dpr)
          assert.equal(canvasMetrics.backingW, Math.round(canvasMetrics.cssW * dpr))
          assert.equal(canvasMetrics.backingH, Math.round(canvasMetrics.cssH * dpr))

          // 1) 在 50%、100%、300% 下点击同一逻辑格 (3, 2)，必须全部拾取为 (3, 2)
          for (const zoomStr of ['0.5', '1', '3']) {
            await p.selectOption('#vpZoomSelect', zoomStr)
            await p.waitForFunction(z => Math.abs(Number(document.getElementById('map').dataset.vpZoom) - Number(z)) < 0.01, zoomStr)

            const pt = await p.evaluate(() => {
              const c = document.getElementById('map')
              const r = c.getBoundingClientRect()
              const zoom = Number(c.dataset.vpZoom)
              const panX = Number(c.dataset.vpPanX)
              const panY = Number(c.dataset.vpPanY)
              // tile (3, 2), tileWidth=16, tileHeight=16
              return {
                clientX: r.left + panX + (3 + 0.5) * 16 * zoom,
                clientY: r.top + panY + (2 + 0.5) * 16 * zoom
              }
            })
            await p.mouse.move(pt.clientX, pt.clientY)
            await p.mouse.click(pt.clientX, pt.clientY)
            assert.equal(await p.locator('#map').getAttribute('data-picked-tile'), '3,2', `dpr=${dpr} zoom=${zoomStr} 必须拾取 (3,2)`)
            assert.equal(await p.textContent('#vpCursor'), '格 (3, 2)')
          }

          // 2) 鼠标为缩放中心：在格 (3, 2) 中心滚轮缩放后，同一鼠标点仍指向格 (3, 2)
          await p.selectOption('#vpZoomSelect', '2')
          const wheelPt = await p.evaluate(() => {
            const c = document.getElementById('map')
            const r = c.getBoundingClientRect()
            const zoom = Number(c.dataset.vpZoom)
            const panX = Number(c.dataset.vpPanX)
            const panY = Number(c.dataset.vpPanY)
            return {
              clientX: r.left + panX + (3 + 0.5) * 16 * zoom,
              clientY: r.top + panY + (2 + 0.5) * 16 * zoom
            }
          })
          await p.mouse.move(wheelPt.clientX, wheelPt.clientY)
          const zoomBeforeWheel = Number(await p.locator('#map').getAttribute('data-vp-zoom'))
          await p.mouse.wheel(0, -120)
          await p.waitForFunction(prev => Number(document.getElementById('map').dataset.vpZoom) > prev + 0.05, zoomBeforeWheel)
          assert.equal(await p.locator('#map').getAttribute('data-hover-tile'), '3,2', '鼠标中心滚轮缩放后指针下仍是格 (3,2)')

          // 3) 空格 + 拖动平移
          const panBefore = await p.evaluate(() => ({
            x: Number(document.getElementById('map').dataset.vpPanX),
            y: Number(document.getElementById('map').dataset.vpPanY)
          }))
          const dragStart = await p.evaluate(() => {
            const r = document.getElementById('map').getBoundingClientRect()
            return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
          })
          await p.keyboard.down('Space')
          await p.mouse.move(dragStart.x, dragStart.y)
          await p.mouse.down()
          await p.mouse.move(dragStart.x + 60, dragStart.y + 40, { steps: 4 })
          await p.mouse.up()
          await p.keyboard.up('Space')
          const panAfter = await p.evaluate(() => ({
            x: Number(document.getElementById('map').dataset.vpPanX),
            y: Number(document.getElementById('map').dataset.vpPanY)
          }))
          assert.ok(Math.abs((panAfter.x - panBefore.x) - 60) <= 2, '空格拖动 X 偏移应约 60px')
          assert.ok(Math.abs((panAfter.y - panBefore.y) - 40) <= 2, '空格拖动 Y 偏移应约 40px')

          // 4) 适配按钮与网格开关
          await p.click('#vpFit')
          await p.uncheck('#grid')
          await p.check('#grid')

          // 5) 点击地图外空白边缘及移出画布 -> 返回无目标
          const marginPt = await p.evaluate(() => {
            const r = document.getElementById('map').getBoundingClientRect()
            return {
              insideMarginX: r.left + 2,
              insideMarginY: r.top + 2,
              outsideCanvasX: Math.max(0, r.left - 15),
              outsideCanvasY: Math.max(0, r.top - 15)
            }
          })
          await p.mouse.click(marginPt.insideMarginX, marginPt.insideMarginY)
          assert.equal(await p.locator('#map').getAttribute('data-picked-tile'), '')
          assert.equal(await p.textContent('#vpCursor'), '无目标')

          await p.mouse.move(marginPt.outsideCanvasX, marginPt.outsideCanvasY)
          assert.equal(await p.textContent('#vpCursor'), '无目标')
          assert.equal(await p.locator('#map').getAttribute('data-hover-tile'), '')

          // 6) 缩放、平移、适配与网格开关绝不能弄脏工程或入撤销栈
          assert.match(await p.textContent('#status'), /已保存 · v2/)
          assert.equal(await p.locator('#undo').isDisabled(), true)
          assert.equal(pageErrors.length, 0, `dpr=${dpr} 不得产生页面异常: ${pageErrors.join('; ')}`)
        } finally {
          await context.close()
        }
      }
    } finally {
      await browser.close()
    }
  })
})

test('M02-3 真实浏览器像素级验收：隐藏上层露下层 + 切项目同名同 ID 地图不串图 + 宽 129 地图可见范围裁剪', async () => {
  const realProjectsDir = path.join(projectRoot, 'projects')
  const existedBefore = fs.existsSync(realProjectsDir)

  await withBrowserSession(async ({ page: p, url }) => {
    const red = makeSolidPngAsset('asset_tile_red', '红块', [240, 20, 20, 255])
    const blue = makeSolidPngAsset('asset_tile_blue', '蓝块', [20, 40, 240, 255])
    const yellow = makeSolidPngAsset('asset_tile_yellow', '黄块', [240, 230, 20, 255])

    const fillCells = (assetId, count) => Array.from({ length: count }, () => ({
      assetId,
      frameId: 'frame_0',
      h: false,
      v: false,
      d: false
    }))

    // 工程 A：地图 id="map_same", name="渡口"，底层全红，上层 (3,2) 为蓝
    const decorCellsA = new Array(30).fill(null)
    decorCellsA[2 * 6 + 3] = { assetId: blue.asset.id, frameId: 'frame_0', h: false, v: false, d: false }
    const docA = {
      format: DOCUMENT_FORMAT_V2,
      name: '工程甲-红底蓝顶',
      assets: [red.asset, blue.asset],
      maps: [
        {
          id: 'map_same',
          name: '渡口',
          width: 6,
          height: 5,
          tileWidth: 16,
          tileHeight: 16,
          layers: [
            { id: 'layer_ground', name: '地面', visible: true, locked: false, cells: fillCells(red.asset.id, 30) },
            { id: 'layer_decor', name: '装饰', visible: true, locked: false, cells: decorCellsA }
          ],
          collision: new Array(30).fill(null),
          objects: []
        }
      ],
      characters: [],
      events: [],
      sources: [],
      activities: [],
      extensions: {}
    }

    // 工程 B：故意使用与工程 A 完全相同的 map.id="map_same", name="渡口", layer.id="layer_ground"，但内容全黄；另带一张 129×6 宽图
    const wideCells = new Array(129 * 6).fill(null)
    for (let y = 0; y < 6; y++) {
      wideCells[y * 129 + 0] = { assetId: yellow.asset.id, frameId: 'frame_0', h: false, v: false, d: false }
      wideCells[y * 129 + 128] = { assetId: yellow.asset.id, frameId: 'frame_0', h: false, v: false, d: false }
    }
    const docB = {
      format: DOCUMENT_FORMAT_V2,
      name: '工程乙-同名黄底',
      assets: [yellow.asset],
      maps: [
        {
          id: 'map_same',
          name: '渡口',
          width: 6,
          height: 5,
          tileWidth: 16,
          tileHeight: 16,
          layers: [
            { id: 'layer_ground', name: '地面', visible: true, locked: false, cells: fillCells(yellow.asset.id, 30) }
          ],
          collision: new Array(30).fill(null),
          objects: []
        },
        {
          id: 'map_wide_129',
          name: '宽图129',
          width: 129,
          height: 6,
          tileWidth: 16,
          tileHeight: 16,
          layers: [
            { id: 'wide_ground', name: '地面', visible: true, locked: false, cells: wideCells }
          ],
          collision: new Array(129 * 6).fill(null),
          objects: []
        }
      ],
      characters: [],
      events: [],
      sources: [],
      activities: [],
      extensions: {}
    }

    const seededA = await seedV2ProjectOnServer(url, docA, new Map([[red.hash, red.bytes], [blue.hash, blue.bytes]]))
    const seededB = await seedV2ProjectOnServer(url, docB, new Map([[yellow.hash, yellow.bytes]]))

    const sampleTileRgba = async (tx, ty) => p.evaluate(({ x, y }) => {
      const c = document.getElementById('map')
      const zoom = Number(c.dataset.vpZoom)
      const panX = Number(c.dataset.vpPanX)
      const panY = Number(c.dataset.vpPanY)
      const dpr = Number(c.dataset.vpDpr) || 1
      const px = Math.round((panX + (x + 0.5) * 16 * zoom) * dpr)
      const py = Math.round((panY + (y + 0.5) * 16 * zoom) * dpr)
      const data = c.getContext('2d').getImageData(px, py, 1, 1).data
      return [data[0], data[1], data[2], data[3]]
    }, { x: tx, y: ty })

    await p.goto(url)
    await p.waitForFunction(() => document.querySelectorAll('#projects option').length === 2)

    // 1) 切到工程 A，等待 PNG 加载并校验 (3,2) 为蓝色上层
    if ((await p.inputValue('#projects')) !== seededA.id) {
      await p.selectOption('#projects', seededA.id)
    }
    await p.waitForFunction(pid => document.getElementById('map').dataset.cacheKeys.includes(pid), seededA.id)
    await p.waitForFunction(() => {
      const c = document.getElementById('map')
      const zoom = Number(c.dataset.vpZoom)
      const panX = Number(c.dataset.vpPanX)
      const panY = Number(c.dataset.vpPanY)
      const dpr = Number(c.dataset.vpDpr) || 1
      const px = Math.round((panX + 3.5 * 16 * zoom) * dpr)
      const py = Math.round((panY + 2.5 * 16 * zoom) * dpr)
      const d = c.getContext('2d').getImageData(px, py, 1, 1).data
      return d[2] > 220 && d[0] < 30
    })

    const topVisibleRgb = await sampleTileRgba(3, 2)
    assert.ok(topVisibleRgb[2] > 220 && topVisibleRgb[0] < 30, `上层显示时 (3,2) 应为蓝色，实测 ${topVisibleRgb}`)

    // 2) 隐藏上层“装饰” -> 立刻露出下层红色地面！
    const decorRow = p.locator('#v2LayerList .layer-row').first()
    await decorRow.locator('button[data-action="toggle-visible"]').click()
    const afterHideRgb = await sampleTileRgba(3, 2)
    assert.ok(afterHideRgb[0] > 220 && afterHideRgb[2] < 30, `隐藏上层后 (3,2) 必须露出下层红色，实测 ${afterHideRgb}`)

    // 3) 切到工程 B（放弃未保存修改），同名同 ID 地图必须渲染黄色，绝不串出工程 A 的红/蓝缓存！
    await p.selectOption('#projects', seededB.id)
    await p.waitForSelector('#switchDialog[open]')
    await p.click('#switchDiscard')
    await p.waitForFunction(pid => document.getElementById('map').dataset.cacheKeys.includes(pid), seededB.id)
    await p.waitForFunction(() => {
      const c = document.getElementById('map')
      const zoom = Number(c.dataset.vpZoom)
      const panX = Number(c.dataset.vpPanX)
      const panY = Number(c.dataset.vpPanY)
      const dpr = Number(c.dataset.vpDpr) || 1
      const px = Math.round((panX + 1.5 * 16 * zoom) * dpr)
      const py = Math.round((panY + 1.5 * 16 * zoom) * dpr)
      const d = c.getContext('2d').getImageData(px, py, 1, 1).data
      return d[0] > 220 && d[1] > 220 && d[2] < 30
    })

    const projBRgb = await sampleTileRgba(1, 1)
    assert.ok(projBRgb[0] > 220 && projBRgb[1] > 220 && projBRgb[2] < 30, `工程 B 同名地图应为黄色，实测 ${projBRgb}`)
    const cacheKeysB = await p.locator('#map').getAttribute('data-cache-keys')
    assert.ok(cacheKeysB.includes(seededB.id) && !cacheKeysB.includes(seededA.id), '工程 B 缓存键不得混入工程 A ID')

    // 4) 切到 129×6 宽图并在 300% 缩放下确认仅绘制可见块（裁剪有效）
    await p.selectOption('#v2MapSelect', 'map_wide_129')
    await p.selectOption('#vpZoomSelect', '3')
    await p.waitForFunction(() => Math.abs(Number(document.getElementById('map').dataset.vpZoom) - 3) < 0.01)
    const wideCacheKeys = (await p.locator('#map').getAttribute('data-cache-keys')).split('|').filter(Boolean)
    assert.ok(wideCacheKeys.length >= 1 && wideCacheKeys.length < 5, `129×6 在 300% 下仅应绘制可见块（< 5 块），实测 ${wideCacheKeys.length} 块`)
  })

  assert.equal(fs.existsSync(realProjectsDir), existedBefore, '测试不得污染真实 projects 目录')
})
