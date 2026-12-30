import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'
import {
  inspectPngBytes,
  normalizeRelativeSourcePath,
  preparePngAssetImport,
  appendAssetsToDoc,
  updateAssetMetadata,
  removeAssetFromDoc,
  filterAssets
} from '../../src/assets/library.js'
import { createEmptyDocumentV2, validateDocument } from '../../src/core/schema.js'
import { createProjectRepository } from '../../src/storage/repository.js'
import { withBrowserSession, makeSyntheticPngBuffer, readPngHeader } from '../helpers/browser.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const projectRoot = path.resolve(__dirname, '../..')
const f1Dir = path.join(projectRoot, 'tests', 'fixtures', 'F1_assets')
const f1Expected = JSON.parse(fs.readFileSync(path.join(f1Dir, 'expected.json'), 'utf8'))

const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex')

function crc32Buf(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
  }
  return (c ^ 0xffffffff) >>> 0
}

function makePngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii')
  const lenBuf = Buffer.alloc(4)
  lenBuf.writeUInt32BE(data.length, 0)
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32Buf(Buffer.concat([typeBuf, data])), 0)
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf])
}

function makeRgbOpaquePng(width, height, r = 20, g = 180, b = 90) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2 // Truecolor RGB without alpha
  const stride = width * 3
  const raw = Buffer.alloc(height * (1 + stride))
  for (let y = 0; y < height; y++) {
    raw[y * (1 + stride)] = 0
    for (let x = 0; x < width; x++) {
      const o = y * (1 + stride) + 1 + x * 3
      raw[o] = r
      raw[o + 1] = g
      raw[o + 2] = b
    }
  }
  return Buffer.concat([
    sig,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', zlib.deflateSync(raw)),
    makePngChunk('IEND', Buffer.alloc(0))
  ])
}

function makeIndexedTrnsPng(width, height) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 3 // Indexed-color
  const plte = Buffer.from([255, 0, 0, 0, 255, 0])
  const trns = Buffer.from([0, 255])
  const raw = Buffer.alloc(height * (1 + width))
  for (let y = 0; y < height; y++) {
    raw[y * (1 + width)] = 0
    for (let x = 0; x < width; x++) {
      raw[y * (1 + width) + 1 + x] = (x + y) % 2
    }
  }
  return Buffer.concat([
    sig,
    makePngChunk('IHDR', ihdr),
    makePngChunk('PLTE', plte),
    makePngChunk('tRNS', trns),
    makePngChunk('IDAT', zlib.deflateSync(raw)),
    makePngChunk('IEND', Buffer.alloc(0))
  ])
}

test('P01-1 纯模块与存储校验：F1 样本签名/尺寸/透明通道、同内容复用、同名不同内容与非 PNG 拦截', async () => {
  const grassA = fs.readFileSync(path.join(f1Dir, 'dir_a', '草地.png'))
  const grassB = fs.readFileSync(path.join(f1Dir, 'dir_b', '草地.png'))
  const stoneA = fs.readFileSync(path.join(f1Dir, 'dir_a', '石头.png'))
  const stoneB = fs.readFileSync(path.join(f1Dir, 'dir_b', '石头副本.png'))
  const grassBang = fs.readFileSync(path.join(f1Dir, 'dir_a', '草地!.png'))
  const faultFake = fs.readFileSync(path.join(f1Dir, 'fault_fake.png'))
  const faultTruncated = fs.readFileSync(path.join(f1Dir, 'fault_truncated.png'))
  const renamedJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01])

  const opaquePng = makeRgbOpaquePng(17, 29)
  const indexedAlphaPng = makeIndexedTrnsPng(11, 7)

  // CRC-corrupted PNG (flip 1 byte inside IDAT without fixing CRC)
  const badCrcPng = Buffer.from(grassA)
  badCrcPng[badCrcPng.length - 20] ^= 0xff

  // Valid CRC but corrupted zlib stream inside IDAT
  const badIdatPng = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    grassA.subarray(8, 33), // valid IHDR chunk
    makePngChunk('IDAT', Buffer.from([0x78, 0x9c, 0xff, 0xff, 0xff, 0xff])),
    makePngChunk('IEND', Buffer.alloc(0))
  ])

  const nodeDecodePng = async (bytes, info) => {
    try {
      const idat = Buffer.concat(info.idatChunks.map(c => Buffer.from(c.buffer, c.byteOffset, c.byteLength)))
      zlib.inflateSync(idat)
      return { ok: true, width: info.width, height: info.height }
    } catch {
      return { ok: false, code: 'CORRUPTED_PNG_IDAT', reason: 'PNG IDAT 解压失败' }
    }
  }

  const batch = await preparePngAssetImport(
    [
      { name: '草地.png', relativePath: 'dir_a/草地.png', bytes: grassA },
      { name: '草地.png', relativePath: 'dir_b/草地.png', bytes: grassB },
      { name: '石头.png', relativePath: 'dir_a/石头.png', bytes: stoneA },
      { name: '石头副本.png', relativePath: 'dir_b/石头副本.png', bytes: stoneB },
      { name: '草地!.png', relativePath: 'dir_a/草地!.png', bytes: grassBang },
      { name: 'opaque_17x29.png', relativePath: 'C:\\Users\\secret\\..\\props\\opaque_17x29.png', bytes: opaquePng },
      { name: 'trns_11x7.png', relativePath: 'ui/trns_11x7.png', bytes: indexedAlphaPng },
      { name: 'fault_fake.png', relativePath: 'fault_fake.png', bytes: faultFake },
      { name: 'fault_truncated.png', relativePath: 'fault_truncated.png', bytes: faultTruncated },
      { name: 'fake_jpeg.png', relativePath: 'fake_jpeg.png', bytes: renamedJpeg },
      { name: 'bad_crc.png', relativePath: 'bad_crc.png', bytes: badCrcPng },
      { name: 'bad_idat.png', relativePath: 'bad_idat.png', bytes: badIdatPng }
    ],
    { kind: 'tile', tags: ['F1', '原件'], decodePng: nodeDecodePng }
  )

  assert.equal(batch.succeeded.length, 7)
  assert.equal(batch.failed.length, 5)
  assert.deepEqual(
    batch.failed.map(f => f.code),
    ['INVALID_PNG_SIGNATURE', 'TRUNCATED_PNG', 'INVALID_PNG_SIGNATURE', 'CORRUPTED_PNG_CRC', 'CORRUPTED_PNG_IDAT']
  )

  // Stable unique IDs across all 7 assets (including same-name 草地 and 草地!)
  const ids = new Set(batch.assets.map(a => a.id))
  assert.equal(ids.size, 7)

  const [aGrassA, aGrassB, aStoneA, aStoneB, aGrassBang, aOpaque, aTrns] = batch.assets
  assert.equal(aGrassA.name, '草地')
  assert.equal(aGrassB.name, '草地')
  assert.equal(aGrassA.source, 'dir_a/草地.png')
  assert.equal(aGrassB.source, 'dir_b/草地.png')
  assert.equal(aGrassA.sourceHash, f1Expected.validFiles[0].sha256)
  assert.equal(aGrassB.sourceHash, f1Expected.validFiles[1].sha256)
  assert.notEqual(aGrassA.sourceHash, aGrassB.sourceHash)
  assert.equal(aGrassA.hasAlpha, true)
  assert.equal(aGrassA.alphaMode, 'rgba')

  // Same content, different name -> distinct Asset IDs, reused single binary object
  assert.equal(aStoneA.name, '石头')
  assert.equal(aStoneB.name, '石头副本')
  assert.notEqual(aStoneA.id, aStoneB.id)
  assert.equal(aStoneA.sourceHash, aStoneB.sourceHash)
  assert.equal(aStoneA.sourceHash, f1Expected.validFiles[2].sha256)
  assert.equal(batch.objects.size, 6, '7 个素材含 1 组同内容复用，去重后应仅存 6 份二进制对象')
  assert.deepEqual(batch.reusedHashes, [f1Expected.validFiles[2].sha256])

  // Chinese + punctuation distinct from 草地
  assert.equal(aGrassBang.name, '草地!')
  assert.equal(aGrassBang.sourceHash, f1Expected.validFiles[4].sha256)

  // Non-32 dimensions & alpha channel distinction + stripped absolute Windows drive path
  assert.equal(aOpaque.width, 17)
  assert.equal(aOpaque.height, 29)
  assert.equal(aOpaque.hasAlpha, false)
  assert.equal(aOpaque.alphaMode, 'opaque')
  assert.equal(aOpaque.source.includes(':'), false)
  assert.equal(aOpaque.source.includes('..'), false)
  assert.equal(aTrns.width, 11)
  assert.equal(aTrns.height, 7)
  assert.equal(aTrns.hasAlpha, true)
  assert.equal(aTrns.alphaMode, 'trns')

  // Normalized relative source path safety checks
  assert.equal(normalizeRelativeSourcePath('C:\\Users\\a\\..\\b\\x.png'), 'Users/a/b/x.png')
  assert.equal(normalizeRelativeSourcePath('/etc/passwd/grass.png'), 'etc/passwd/grass.png')

  // Document v2 validation & metadata edit preserves stable ID and exact hashes
  let doc = appendAssetsToDoc(createEmptyDocumentV2('F1测试工程'), batch.assets)
  assert.equal(validateDocument(doc).ok, true)
  const edited = updateAssetMetadata(doc, aGrassA.id, { name: '红草地', kind: 'tileset', tags: '森林, 地面, 森林' })
  assert.equal(edited.ok, true)
  assert.equal(edited.asset.id, aGrassA.id)
  assert.equal(edited.asset.sourceHash, aGrassA.sourceHash)
  assert.equal(edited.asset.currentHash, aGrassA.currentHash)
  assert.deepEqual(edited.asset.tags, ['森林', '地面'])
  assert.equal(filterAssets(edited.doc.assets, { query: '森林', kind: 'tileset' }).length, 1)

  // Server repository layer also rejects non-PNG / corrupted PNG uploads with 422
  const tmpRoot = fs.mkdtempSync(path.join(projectRoot, '.tmp-p01-unit-'))
  try {
    const repo = createProjectRepository(tmpRoot)
    const created = await repo.saveVersion({ rev: 0, data: createEmptyDocumentV2('校验库') })
    const pid = created.id

    await assert.rejects(
      () => repo.putObject(pid, sha256(faultFake), faultFake, 'image/png'),
      err => err.status === 422 && err.code === 'INVALID_PNG'
    )
    await assert.rejects(
      () => repo.putObject(pid, sha256(badCrcPng), badCrcPng, 'image/png'),
      err => err.status === 422 && err.code === 'INVALID_PNG'
    )
    await assert.rejects(
      () => repo.putObject(pid, sha256(badIdatPng), badIdatPng, 'image/png'),
      err => err.status === 422 && err.code === 'INVALID_PNG'
    )

    // Deduplicated storage on disk
    const put1 = await repo.putObject(pid, aStoneA.sourceHash, stoneA, 'image/png')
    const put2 = await repo.putObject(pid, aStoneB.sourceHash, stoneB, 'image/png')
    assert.equal(put1.existed, false)
    assert.equal(put2.existed, true)
    const readBack = await repo.getObject(pid, aStoneA.sourceHash)
    assert.equal(Buffer.compare(readBack.bytes, stoneA), 0)
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('P01-2 真实浏览器验收：多选导入 F1 两张草地+坏文件(2成功1失败)、改名、搜索分类、切项目回来原件逐字节一致', async () => {
  const realProjectsDir = path.join(projectRoot, 'projects')
  const existedBefore = fs.existsSync(realProjectsDir)

  const grassAPath = path.join(f1Dir, 'dir_a', '草地.png')
  const grassBPath = path.join(f1Dir, 'dir_b', '草地.png')
  const faultFakePath = path.join(f1Dir, 'fault_fake.png')
  const grassABytes = fs.readFileSync(grassAPath)
  const grassBBytes = fs.readFileSync(grassBPath)
  const grassAHash = f1Expected.validFiles[0].sha256
  const grassBHash = f1Expected.validFiles[1].sha256

  await withBrowserSession(async ({ page: p, url, root }) => {
    await p.goto(url)
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v1'))

    // 1) 通过真实弹窗创建干净 v2 工程 A
    await p.click('#add')
    await p.fill('#title', '素材库工程A')
    await p.check('#newV2')
    await p.click('#form button.primary')
    await p.waitForFunction(() =>
      document.querySelector('#name').value === '素材库工程A' &&
      document.querySelector('#status').textContent.includes('已保存 · v1')
    )
    const projectAId = await p.inputValue('#projects')

    // 2) 通过真实多选入口 #libFiles 一次导入 F1 的两张同名草地 + 1 份伪造坏文件
    await p.selectOption('#libImportKind', 'tile')
    await p.setInputFiles('#libFiles', [grassAPath, grassBPath, faultFakePath])

    await p.waitForFunction(() => document.querySelectorAll('#assetList .asset-item').length === 2)
    const reportText = await p.textContent('#libReport')
    assert.match(reportText, /成功 2 件，失败 1 件/)
    assert.match(reportText, /fault_fake\.png/)

    // 验证两张同名草地分别呈现：独立 ID、不同哈希、真实原件尺寸 16×16（未被缩放到 32）且像素颜色独立
    const itemsMeta = await p.evaluate(async () => {
      const items = Array.from(document.querySelectorAll('#assetList .asset-item'))
      const out = []
      for (const el of items) {
        const img = el.querySelector('img.asset-thumb')
        if (!img.complete) {
          await new Promise((resolve, reject) => {
            img.onload = resolve
            img.onerror = reject
          })
        }
        const c = document.createElement('canvas')
        c.width = img.naturalWidth
        c.height = img.naturalHeight
        const g = c.getContext('2d')
        g.drawImage(img, 0, 0)
        const px = Array.from(g.getImageData(0, 0, 1, 1).data)
        out.push({
          id: el.dataset.assetId,
          hash: el.dataset.sourceHash,
          name: el.querySelector('.asset-item-name').textContent,
          naturalWidth: img.naturalWidth,
          naturalHeight: img.naturalHeight,
          topLeftRgba: px
        })
      }
      return out
    })

    assert.equal(itemsMeta.length, 2)
    assert.notEqual(itemsMeta[0].id, itemsMeta[1].id, '两张同名草地必须分配不同的稳定 ID')
    assert.equal(itemsMeta[0].name, '草地')
    assert.equal(itemsMeta[1].name, '草地')
    assert.equal(itemsMeta[0].hash, grassAHash)
    assert.equal(itemsMeta[1].hash, grassBHash)
    assert.equal(itemsMeta[0].naturalWidth, 16)
    assert.equal(itemsMeta[0].naturalHeight, 16)
    assert.equal(itemsMeta[1].naturalWidth, 16)
    assert.equal(itemsMeta[1].naturalHeight, 16)
    assert.deepEqual(itemsMeta[0].topLeftRgba, [255, 0, 0, 255], '第一张草地左上角应为红色')
    assert.deepEqual(itemsMeta[1].topLeftRgba, [0, 0, 255, 255], '第二张草地左上角应为蓝色')

    // 3) 选中第一张草地进行改名、调整分类与标签，验证 ID 与原始摘要不变
    const firstId = itemsMeta[0].id
    await p.click(`#assetList .asset-item[data-asset-id="${firstId}"]`)
    await p.fill('#assetNameInput', '红草地原件')
    await p.selectOption('#assetKindInput', 'tileset')
    await p.fill('#assetTagsInput', '红草, F1测试')
    await p.click('#assetSaveMetaBtn')

    await p.waitForFunction(
      id => document.querySelector(`#assetList .asset-item[data-asset-id="${id}"] .asset-item-name`)?.textContent === '红草地原件',
      firstId
    )

    // 4) 搜索与分类筛选测试
    await p.fill('#libSearch', '红草')
    assert.equal(await p.locator('#assetList .asset-item').count(), 1)
    assert.equal(await p.locator('#assetList .asset-item').first().getAttribute('data-asset-id'), firstId)

    await p.fill('#libSearch', '')
    await p.selectOption('#libFilterKind', 'tileset')
    assert.equal(await p.locator('#assetList .asset-item').count(), 1)
    assert.equal(await p.locator('#assetList .asset-item').first().getAttribute('data-asset-id'), firstId)

    await p.selectOption('#libFilterKind', 'tile')
    assert.equal(await p.locator('#assetList .asset-item').count(), 1)
    assert.equal(await p.locator('#assetList .asset-item').first().getAttribute('data-asset-id'), itemsMeta[1].id)

    await p.selectOption('#libFilterKind', 'all')
    assert.equal(await p.locator('#assetList .asset-item').count(), 2)

    // 5) 保存工程 A 为 v2
    await p.click('#save')
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v2'))

    // 6) 切换到另一个工程（默认渡口工程），确认不串素材，再切回工程 A
    const otherId = await p.evaluate(aid => {
      const opts = Array.from(document.querySelectorAll('#projects option')).map(o => o.value)
      return opts.find(v => v !== aid)
    }, projectAId)
    await p.selectOption('#projects', otherId)
    await p.waitForFunction(() => document.querySelector('#name').value === '苇岸渡口')
    assert.equal(await p.locator('#assetList .asset-item').count(), 0)

    await p.selectOption('#projects', projectAId)
    await p.waitForFunction(() =>
      document.querySelector('#name').value === '素材库工程A' &&
      document.querySelectorAll('#assetList .asset-item').length === 2
    )

    // 7) 校验切回后改名/分类/标签持久生效，且点击“下载原件”与磁盘/HTTP 读回均与原文件逐字节一致
    await p.click(`#assetList .asset-item[data-asset-id="${firstId}"]`)
    assert.equal(await p.inputValue('#assetNameInput'), '红草地原件')
    assert.equal(await p.inputValue('#assetKindInput'), 'tileset')
    assert.equal(await p.inputValue('#assetTagsInput'), '红草, F1测试')

    const waitDownload = p.waitForEvent('download')
    await p.click('#assetDownloadBtn')
    const downloadedBytes = fs.readFileSync(await (await waitDownload).path())
    assert.equal(Buffer.compare(downloadedBytes, grassABytes), 0, '下载的原件必须与 dir_a/草地.png 逐字节一致')

    // 直接校验磁盘 objects/<sha256> 与 HTTP GET 均逐字节一致
    const diskGrassA = fs.readFileSync(path.join(root, projectAId, 'objects', grassAHash))
    const diskGrassB = fs.readFileSync(path.join(root, projectAId, 'objects', grassBHash))
    assert.equal(Buffer.compare(diskGrassA, grassABytes), 0)
    assert.equal(Buffer.compare(diskGrassB, grassBBytes), 0)

    const httpGrassB = Buffer.from(await (await fetch(`${url}/projects/${projectAId}/objects/${grassBHash}`)).arrayBuffer())
    assert.equal(Buffer.compare(httpGrassB, grassBBytes), 0)
  })

  assert.equal(fs.existsSync(realProjectsDir), existedBefore, '测试不得污染真实 projects 目录')
})

test('P01-3 同内容字节复用、仅历史引用移除后恢复可见、非 32 尺寸保留与旧入口拒绝假 PNG 及 16px 不缩到 32', async () => {
  const stoneAPath = path.join(f1Dir, 'dir_a', '石头.png')
  const stoneBPath = path.join(f1Dir, 'dir_b', '石头副本.png')
  const grassBangPath = path.join(f1Dir, 'dir_a', '草地!.png')
  const faultTruncatedPath = path.join(f1Dir, 'fault_truncated.png')
  const faultFakeBytes = fs.readFileSync(path.join(f1Dir, 'fault_fake.png'))
  const stoneHash = f1Expected.validFiles[2].sha256
  const custom17x29 = makeRgbOpaquePng(17, 29, 240, 120, 40)

  await withBrowserSession(async ({ page: p, url, root }) => {
    await p.goto(url)
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v1'))

    // 1) 验证旧版 #asset 入口：拒绝假 PNG 改扩展名；16×16 合法 PNG 切片不再强制放大到 32×32
    await p.selectOption('#size', '16')
    await p.setInputFiles('#asset', { name: '伪装图.png', mimeType: 'image/png', buffer: faultFakeBytes })
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('签名无效'))
    assert.equal(await p.locator('#custom img').count(), 0)

    const rgba16 = new Uint8Array(16 * 16 * 4)
    for (let i = 0; i < rgba16.length; i += 4) {
      rgba16[i] = 40; rgba16[i + 1] = 200; rgba16[i + 2] = 160; rgba16[i + 3] = 255
    }
    const png16 = makeSyntheticPngBuffer(16, 16, rgba16)
    await p.setInputFiles('#asset', { name: 'tile16.png', mimeType: 'image/png', buffer: png16 })
    await p.waitForFunction(() => document.querySelectorAll('#custom img').length === 1)
    const sliceNaturalDims = await p.evaluate(() => {
      const img = document.querySelector('#custom img')
      return { w: img.naturalWidth, h: img.naturalHeight }
    })
    assert.deepEqual(sliceNaturalDims, { w: 16, h: 16 }, '旧切片入口不得再把 16×16 强制缩放到 32×32')

    // 2) 新建干净 v2 工程，导入同内容异名石头、中文符号草地!、17×29 不透明图 + 截断坏文件
    await p.click('#add')
    await p.fill('#title', '复用与历史测试')
    await p.check('#newV2')
    await p.click('#form button.primary')
    await p.waitForSelector('#switchDialog[open]')
    await p.click('#switchDiscard')
    await p.waitForFunction(() => document.querySelector('#name').value === '复用与历史测试')
    const pid = await p.inputValue('#projects')

    await p.setInputFiles('#libFiles', [
      { name: '石头.png', mimeType: 'image/png', buffer: fs.readFileSync(stoneAPath) },
      { name: '石头副本.png', mimeType: 'image/png', buffer: fs.readFileSync(stoneBPath) },
      { name: '草地!.png', mimeType: 'image/png', buffer: fs.readFileSync(grassBangPath) },
      { name: 'odd_17x29.png', mimeType: 'image/png', buffer: custom17x29 },
      { name: 'fault_truncated.png', mimeType: 'image/png', buffer: fs.readFileSync(faultTruncatedPath) }
    ])
    await p.waitForFunction(() => document.querySelectorAll('#assetList .asset-item').length === 4)
    assert.match(await p.textContent('#libReport'), /成功 4 件，失败 1 件/)

    await p.click('#save')
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v2'))

    // 验证磁盘对象目录仅保存 3 份二进制（石头 与 石头副本 共用同一 SHA-256 文件）
    const objectFiles = fs.readdirSync(path.join(root, pid, 'objects')).sort()
    assert.equal(objectFiles.length, 3, '4 个素材中 2 个同内容，磁盘应仅存 3 份对象文件')
    assert.ok(objectFiles.includes(stoneHash))

    // 验证 17×29 原件逐字节保存且尺寸未变为 32
    const oddHash = sha256(custom17x29)
    const diskOdd = fs.readFileSync(path.join(root, pid, 'objects', oddHash))
    assert.equal(Buffer.compare(diskOdd, custom17x29), 0)
    assert.deepEqual(readPngHeader(diskOdd), { width: 17, height: 29, bitDepth: 8, colorType: 2 })

    // 3) 仅历史引用图片：移除 odd_17x29 并保存为 v3，再从历史恢复 v2，确认原件仍可见且完整
    const oddAssetId = await p.evaluate(
      h => document.querySelector(`#assetList .asset-item[data-source-hash="${h}"]`)?.dataset.assetId,
      oddHash
    )
    assert.ok(oddAssetId)
    await p.click(`#assetList .asset-item[data-asset-id="${oddAssetId}"]`)
    await p.click('#assetRemoveBtn')
    await p.waitForFunction(() => document.querySelectorAll('#assetList .asset-item').length === 3)
    await p.click('#save')
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v3'))

    // 恢复历史 v2 到草稿
    await p.selectOption('#history', '2')
    await p.click('#restore')
    await p.waitForFunction(() => document.querySelectorAll('#assetList .asset-item').length === 4)
    const restoredOddDims = await p.evaluate(async h => {
      const img = document.querySelector(`#assetList .asset-item[data-source-hash="${h}"] img.asset-thumb`)
      if (!img.complete) {
        await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = reject })
      }
      return { w: img.naturalWidth, h: img.naturalHeight }
    }, oddHash)
    assert.deepEqual(restoredOddDims, { w: 17, h: 29 }, '恢复仅历史引用的图片后必须依然可见且保持原尺寸')
  })
})

test('P01-4 异步导入跨工程隔离：B 延迟上传 PNG 原件期间切回 A，延迟响应绝不能写入 A', async () => {
  const grassAPath = path.join(f1Dir, 'dir_a', '草地.png')

  await withBrowserSession(async ({ page: p, url }) => {
    await p.goto(url)
    await p.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存 · v1'))

    // 创建干净 v2 工程 A 和工程 B
    await p.click('#add')
    await p.fill('#title', '隔离A')
    await p.check('#newV2')
    await p.click('#form button.primary')
    await p.waitForFunction(() => document.querySelector('#name').value === '隔离A')
    const idA = await p.inputValue('#projects')

    await p.click('#add')
    await p.fill('#title', '隔离B')
    await p.check('#newV2')
    await p.click('#form button.primary')
    await p.waitForFunction(() => document.querySelector('#name').value === '隔离B')
    const idB = await p.inputValue('#projects')

    // 拦截 B 的对象上传并故意延迟
    let releaseUpload
    let uploadStarted
    const waitUploadStarted = new Promise(resolve => { uploadStarted = resolve })
    const uploadGate = new Promise(resolve => { releaseUpload = resolve })

    await p.route(`**/projects/${idB}/objects/*`, async route => {
      uploadStarted()
      await uploadGate
      await route.continue()
    })

    await p.setInputFiles('#libFiles', [grassAPath])
    await waitUploadStarted

    // B 上传尚未完成时直接切回 A
    await p.selectOption('#projects', idA)
    await p.waitForFunction(() => document.querySelector('#name').value === '隔离A')

    // 放行 B 的延迟上传并等待
    releaseUpload()
    await p.waitForTimeout(250)

    assert.equal(await p.inputValue('#name'), '隔离A')
    assert.equal(await p.locator('#assetList .asset-item').count(), 0, 'B 的延迟 PNG 导入绝不能污染 A 的素材库')
  })
})
