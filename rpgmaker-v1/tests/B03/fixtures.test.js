import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { withBrowserSession } from '../helpers/browser.js'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const fixturesDir = path.join(projectRoot, 'tests', 'fixtures')

const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex')
const readFixture = rel => fs.readFileSync(path.join(fixturesDir, rel))
const readJson = rel => JSON.parse(readFixture(rel).toString('utf8'))

// Independent pure-Node RGBA8 PNG decoder (filter=None, bitDepth=8, colorType=6)
function decodePngRgba(buf) {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10]
  if (buf.length < 33) throw new Error('PNG truncated')
  for (let i = 0; i < 8; i++) {
    if (buf[i] !== sig[i]) throw new Error('Invalid PNG signature')
  }
  let pos = 8
  let width = 0, height = 0, bitDepth = 0, colorType = 0
  const idatParts = []
  let seenIend = false
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos)
    const type = buf.subarray(pos + 4, pos + 8).toString('ascii')
    const dataStart = pos + 8
    const dataEnd = dataStart + len
    if (dataEnd + 4 > buf.length) throw new Error('PNG chunk truncated: ' + type)
    const data = buf.subarray(dataStart, dataEnd)
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      bitDepth = data[8]
      colorType = data[9]
    } else if (type === 'IDAT') {
      idatParts.push(data)
    } else if (type === 'IEND') {
      seenIend = true
      break
    }
    pos = dataEnd + 4
  }
  if (!seenIend || !width || !height || !idatParts.length) throw new Error('Incomplete PNG chunks')
  assert.equal(bitDepth, 8)
  assert.equal(colorType, 6)
  const raw = zlib.inflateSync(Buffer.concat(idatParts))
  const stride = width * 4
  assert.equal(raw.length, height * (1 + stride))
  const rgba = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y++) {
    assert.equal(raw[y * (1 + stride)], 0, 'expected filter None')
    raw.copy(rgba, y * stride, y * (1 + stride) + 1, (y + 1) * (1 + stride))
  }
  return { width, height, rgba }
}

function pixelAt(img, x, y) {
  const o = (y * img.width + x) * 4
  return [img.rgba[o], img.rgba[o + 1], img.rgba[o + 2], img.rgba[o + 3]]
}

test('样本生成脚本独立手算，不引用被测业务/导出模块', () => {
  const genSrc = fs.readFileSync(path.join(projectRoot, 'scripts', 'generate-fixtures.mjs'), 'utf8')
  assert.equal(/from\s+['"].*(app|model|server|decoder|export)/.test(genSrc), false)
})

test('F0 原型与故障样本：20x14 渡口、自定义块 8 与两类损坏样本', () => {
  const exp = readJson('F0_prototype/expected.json')
  const demo = readJson('F0_prototype/v1-demo-ferry.json')
  const custom8 = readJson('F0_prototype/v1-with-custom8.json')
  const shortCells = readJson('F0_prototype/fault-short-cells.json')

  assert.equal(demo.cells.length, exp.cellCount)
  assert.equal(demo.cells[0], 3)
  assert.equal(demo.cells.includes(0), true)
  assert.equal(demo.cells.includes(5), true)
  assert.equal(demo.start, 148)
  assert.equal(demo.npc, 152)
  assert.equal(custom8.cells[0], 8)
  assert.equal(shortCells.cells.length, 279)
  assert.throws(() => JSON.parse(readFixture('F0_prototype/fault-corrupt-v2.json').toString('utf8')))
})

test('F1 素材样本：两个同名不同像素草地.png、同内容异名石头与坏文件', () => {
  const exp = readJson('F1_assets/expected.json')
  for (const item of exp.validFiles) {
    const buf = readFixture('F1_assets/' + item.path)
    assert.equal(buf.length, item.size)
    assert.equal(sha256(buf), item.sha256)
    const img = decodePngRgba(buf)
    assert.equal(img.width, item.width)
    assert.equal(img.height, item.height)
    assert.deepEqual(pixelAt(img, 0, 0), item.topLeftRgba)
  }

  const grassA = decodePngRgba(readFixture('F1_assets/dir_a/草地.png'))
  const grassB = decodePngRgba(readFixture('F1_assets/dir_b/草地.png'))
  assert.deepEqual(pixelAt(grassA, 0, 0), [255, 0, 0, 255])
  assert.deepEqual(pixelAt(grassB, 0, 0), [0, 0, 255, 255])
  assert.notEqual(sha256(readFixture('F1_assets/dir_a/草地.png')), sha256(readFixture('F1_assets/dir_b/草地.png')))
  assert.equal(sha256(readFixture('F1_assets/dir_a/石头.png')), sha256(readFixture('F1_assets/dir_b/石头副本.png')))

  for (const fault of exp.faultFiles) {
    assert.throws(() => decodePngRgba(readFixture('F1_assets/' + fault.path)), fault.path)
  }
})

test('F2 图集样本：37x23 尺寸、全透明第二格、第三格编号 2 与无边框渗色', () => {
  const exp = readJson('F2_atlas/expected.json')
  const img37 = decodePngRgba(readFixture('F2_atlas/atlas_37x23.png'))
  const img38 = decodePngRgba(readFixture('F2_atlas/atlas_38x23_remainder.png'))
  assert.equal(img37.width, 37)
  assert.equal(img37.height, 23)
  assert.equal(img38.width, 38)
  assert.equal(img38.height, 23)

  // 外边框与间隔色应为洋红 [255,0,255,255]
  assert.deepEqual(pixelAt(img37, 0, 0), exp.atlas37x23.forbiddenBleedRgba)
  assert.deepEqual(pixelAt(img37, 12, 1), exp.atlas37x23.forbiddenBleedRgba)
  assert.deepEqual(pixelAt(img37, 2, 10), exp.atlas37x23.forbiddenBleedRgba)

  // 逐格逐像素检查，特别校验第 2 格（index=1）全透明 [0,0,0,0] 且无洋红渗入
  for (const frame of exp.atlas37x23.frames) {
    for (let y = frame.y; y <= frame.endYInclusive; y++) {
      for (let x = frame.x; x <= frame.endXInclusive; x++) {
        const px = pixelAt(img37, x, y)
        assert.notDeepEqual(px, exp.atlas37x23.forbiddenBleedRgba, `边框色不得渗入格 ${frame.index}`)
        assert.deepEqual(px, frame.rgba, `格 ${frame.index} (${x},${y}) 像素不符`)
      }
    }
  }
  assert.deepEqual(exp.atlas37x23.transparentIndices, [1])
  assert.equal(exp.atlas37x23.frames[2].index, 2)
  assert.equal(exp.atlas37x23.frames[2].transparent, false)
})

test('F3 像素样本：3x2 旋转期望、7x7 边界去底中心保留与 4x3 行走图', () => {
  const exp = readJson('F3_pixel/expected.json')
  const asym = decodePngRgba(readFixture('F3_pixel/asym_3x2.png'))
  assert.equal(asym.width, 3)
  assert.equal(asym.height, 2)
  for (let y = 0; y < 2; y++) {
    for (let x = 0; x < 3; x++) {
      assert.deepEqual(pixelAt(asym, x, y), exp.asym3x2.originalRows[y][x])
    }
  }
  // 手算顺时针旋转验证：2x3 -> DA / EB / FC
  assert.equal(exp.asym3x2.rotatedCw90.width, 2)
  assert.equal(exp.asym3x2.rotatedCw90.height, 3)
  assert.deepEqual(exp.asym3x2.rotatedCw90.rows[2][0], [0, 0, 0, 0])

  const bg7 = decodePngRgba(readFixture('F3_pixel/bg_remove_7x7.png'))
  assert.equal(bg7.width, 7)
  assert.equal(bg7.height, 7)
  assert.deepEqual(pixelAt(bg7, 0, 0), [255, 255, 255, 255])
  assert.deepEqual(pixelAt(bg7, 2, 2), [0, 0, 0, 255])
  assert.deepEqual(pixelAt(bg7, 3, 3), [255, 255, 255, 255])

  const walk = decodePngRgba(readFixture('F3_pixel/walk_sheet_48x96.png'))
  assert.equal(walk.width, 48)
  assert.equal(walk.height, 96)
  assert.deepEqual(pixelAt(walk, 16, 0), [0, 0, 0, 0]) // row 0 col 1 全透明帧
  assert.deepEqual(exp.walkSheet.durationsMs, [80, 120, 200])
})

test('F4 地图样本：宽 5 与 129、两张双层互联地图与三类故障门', () => {
  const data = readJson('F4_maps/maps_fixture.json')
  const exp = readJson('F4_maps/expected.json')

  assert.equal(data.narrow5x6.width, 5)
  assert.equal(data.narrow5x6.layers[0].cells.length, 30)
  assert.equal(data.narrow5x6.layers[0].cells[0].frameId, 'frame_0')
  assert.equal(data.narrow5x6.layers[0].cells[2], null)
  assert.notEqual(data.narrow5x6.layers[0].cells[exp.narrow5x6.row1FirstIndex], null)

  assert.equal(data.wide129x6.width, 129)
  assert.equal(data.wide129x6.layers[0].cells.length, 774)
  assert.equal(data.wide129x6.layers[0].cells[64], null)
  assert.notEqual(data.wide129x6.layers[0].cells[exp.wide129x6.row1FirstIndex], null)

  assert.equal(data.linkedMaps.length, 2)
  assert.equal(data.linkedMaps[0].layers.length, 2)
  assert.equal(data.linkedMaps[1].layers.length, 2)
  const ferryDoor = data.linkedMaps[0].objects.find(o => o.kind === 'door')
  const indoorDoor = data.linkedMaps[1].objects.find(o => o.kind === 'door')
  assert.deepEqual([ferryDoor.x, ferryDoor.y, ferryDoor.targetMapId, ferryDoor.targetX, ferryDoor.targetY], [3, 2, 'map_indoor', 1, 1])
  assert.deepEqual([indoorDoor.x, indoorDoor.y, indoorDoor.targetMapId, indoorDoor.targetX, indoorDoor.targetY], [1, 1, 'map_ferry', 2, 2])
  assert.equal(data.faultDoors.length, 3)
})

test('F5 Tiled 样本：双图集、无符号 32 位翻转 2147483649 与四类反例', () => {
  const tmj = readJson('F5_tiled/ortho_two_tilesets.tmj')
  const exp = readJson('F5_tiled/expected.json')
  const data = tmj.layers[0].data
  assert.equal(data.length, 12)
  assert.equal(data[0], 0)
  assert.equal(data[1], 1)
  assert.equal(data[2], 101)
  assert.equal(data[3], 102)
  assert.equal(data[5], 2147483649)

  // 无符号 32 位解析核对全部 8 种 h/v/d 组合
  for (let i = 4; i < 12; i++) {
    const raw = data[i] >>> 0
    const h = Boolean(raw & 0x80000000)
    const v = Boolean(raw & 0x40000000)
    const d = Boolean(raw & 0x20000000)
    const gid = (raw & 0x1fffffff) >>> 0
    assert.equal(gid, exp.cells[i].gid)
    assert.equal(h, exp.cells[i].h)
    assert.equal(v, exp.cells[i].v)
    assert.equal(d, exp.cells[i].d)
  }

  for (const faultName of exp.faults) {
    assert.equal(fs.existsSync(path.join(fixturesDir, 'F5_tiled', faultName)), true)
  }
})

test('F6 转换样本：5x5 四角半透明 XNB、原始 tBIN、XNB 包装 tBIN 与故障样本经解码器核对', async () => {
  const exp = readJson('F6_convert/expected.json')
  const texXnb = readFixture('F6_convert/texture_corners_5x5.xnb')
  const rawTbin = readFixture('F6_convert/sample_map.tbin')
  const wrappedTbin = readFixture('F6_convert/sample_map_wrapped.xnb')
  const faultTrunc = readFixture('F6_convert/fault_truncated.xnb')
  const faultReader = readFixture('F6_convert/fault_unknown_reader.xnb')

  assert.equal(rawTbin.subarray(0, 6).toString('ascii'), 'tBIN10')
  assert.ok(exp.unverifiedRealCompressionSamples.includes('LZX'))
  assert.ok(exp.unverifiedRealCompressionSamples.includes('LZ4'))

  // 使用现有 /decoder.js 实测读回，验证输入样本可被真实消费且反例报错
  await withBrowserSession(async ({ page, url }) => {
    await page.goto(url)
    const res = await page.evaluate(async ([texArr, tbinArr, wrappedArr, truncArr, readerArr]) => {
      const { decodeStardewXnb } = await import('/decoder.js')
      const tex = decodeStardewXnb(new Uint8Array(texArr).buffer, 'texture_corners_5x5.xnb')
      const map = decodeStardewXnb(new Uint8Array(tbinArr).buffer, 'sample_map.tbin')
      const wrapped = decodeStardewXnb(new Uint8Array(wrappedArr).buffer, 'sample_map_wrapped.xnb')
      const bad1 = decodeStardewXnb(new Uint8Array(truncArr).buffer, 'fault_truncated.xnb')
      const bad2 = decodeStardewXnb(new Uint8Array(readerArr).buffer, 'fault_unknown_reader.xnb')
      const px = (rgba, w, x, y) => Array.from(rgba.slice((y * w + x) * 4, (y * w + x) * 4 + 4))
      const pickMap = m => (m.kind === 'map' ? {
        kind: m.kind,
        id: m.map.id,
        width: m.map.width,
        height: m.map.height,
        sheet: m.map.tileSheets[0]?.imageSource,
        layer: m.map.layers[0]?.id,
        tile0: m.map.layers[0]?.tiles[0]?.tileIndex,
        tile1: m.map.layers[0]?.tiles[1]?.tileIndex
      } : m)
      return {
        tex: tex.kind === 'texture' ? {
          kind: tex.kind,
          width: tex.width,
          height: tex.height,
          topLeft: px(tex.rgba, tex.width, 0, 0),
          topRight: px(tex.rgba, tex.width, 4, 0),
          bottomLeft: px(tex.rgba, tex.width, 0, 4),
          bottomRight: px(tex.rgba, tex.width, 4, 4),
          center: px(tex.rgba, tex.width, 2, 2)
        } : tex,
        map: pickMap(map),
        wrapped: pickMap(wrapped),
        bad1Kind: bad1.kind,
        bad2Kind: bad2.kind
      }
    }, [Array.from(texXnb), Array.from(rawTbin), Array.from(wrappedTbin), Array.from(faultTrunc), Array.from(faultReader)])

    assert.equal(res.tex.kind, 'texture')
    assert.equal(res.tex.width, 5)
    assert.equal(res.tex.height, 5)
    assert.deepEqual(res.tex.topLeft, exp.texture5x5.pixels.topLeft)
    assert.deepEqual(res.tex.topRight, exp.texture5x5.pixels.topRight)
    assert.deepEqual(res.tex.bottomLeft, exp.texture5x5.pixels.bottomLeft)
    assert.deepEqual(res.tex.bottomRight, exp.texture5x5.pixels.bottomRight)
    assert.deepEqual(res.tex.center, exp.texture5x5.pixels.center)

    assert.equal(res.map.kind, 'map')
    assert.equal(res.map.id, 'SampleFerryMap')
    assert.equal(res.map.width, 3)
    assert.equal(res.map.height, 3)
    assert.equal(res.map.sheet, 'spring_outdoorsTileSheet')
    assert.equal(res.map.layer, 'Back')
    assert.equal(res.map.tile0, 0)
    assert.equal(res.map.tile1, 1)
    assert.deepEqual(res.wrapped, res.map)

    assert.equal(res.bad1Kind, 'unsupported')
    assert.equal(res.bad2Kind, 'unsupported')
  })
})

test('F7 文本与人物事件样本：CRLF、emoji、精确 UTF-16 偏移、同名两人与三事件', () => {
  const raw = readFixture('F7_narrative/story_crlf.txt')
  const text = raw.toString('utf8')
  const exp = readJson('F7_narrative/expected.json')

  assert.equal(text.includes('\r\n'), true)
  assert.equal(text.includes('⛴️'), true)
  assert.equal(text.includes('🌿'), true)

  assert.equal(exp.markers.mark12000.start, 12000)
  assert.equal(text.slice(exp.markers.mark12000.start, exp.markers.mark12000.end), '[[MARK_12000]]')
  assert.equal(exp.markers.mark14000.start, 14000)
  assert.equal(text.slice(exp.markers.mark14000.start, exp.markers.mark14000.end), '[[MARK_14000]]')
  assert.equal(exp.markers.mark24000.start, 24000)
  assert.equal(text.slice(exp.markers.mark24000.start, exp.markers.mark24000.end), '[[MARK_24000]]')
  assert.equal(text.slice(exp.markers.markEnd.start, exp.markers.markEnd.end), '[[MARK_END]]')

  assert.equal(exp.characters.length, 2)
  assert.equal(exp.characters[0].name, '林舟')
  assert.equal(exp.characters[1].name, '林舟')
  assert.deepEqual(exp.characters[0].aliases, ['阿舟'])
  assert.deepEqual(exp.characters[1].aliases, [])
  assert.equal(exp.events.length, 3)
  assert.equal(exp.events[2].time.unquantified, true)
  assert.equal(exp.events[2].time.offsetDays, null)

  for (const ch of exp.characters) {
    for (const ev of ch.evidence || []) {
      assert.equal(text.slice(ev.start, ev.end), ev.text)
    }
  }
  for (const evt of exp.events) {
    for (const ev of evt.evidence) {
      assert.equal(text.slice(ev.start, ev.end), ev.text)
    }
  }
})

test('F8 最小资源包样本与八类反例：清单哈希、引用一致与零敏感泄露', () => {
  const packDir = path.join(fixturesDir, 'F8_pack', 'minimal_valid_pack')
  const manifest = readJson('F8_pack/minimal_valid_pack/manifest.json')
  const exp = readJson('F8_pack/expected.json')
  const faults = readJson('F8_pack/fault_cases.json')

  assert.equal(manifest.format, 'packforge-resource/2')
  assert.equal(manifest.files.length, exp.manifestFileCount)

  for (const entry of manifest.files) {
    const fileBuf = fs.readFileSync(path.join(packDir, entry.path))
    assert.equal(fileBuf.length, entry.size, entry.path + ' size mismatch')
    assert.equal(sha256(fileBuf), entry.sha256, entry.path + ' sha256 mismatch')
    const asText = fileBuf.toString('utf8')
    for (const canary of exp.forbiddenLeaks) {
      assert.equal(asText.includes(canary), false, `${entry.path} 不应包含敏感字符串 ${canary}`)
    }
  }
  assert.equal(faults.faultCases.length, 8)
})

test('docs/compatibility.md 覆盖四类格式且将未知接收方标为待提供', () => {
  const docPath = path.join(projectRoot, 'docs', 'compatibility.md')
  const doc = fs.readFileSync(docPath, 'utf8')
  assert.match(doc, /format 1/)
  assert.match(doc, /WorldPack/)
  assert.match(doc, /SkinPack/)
  assert.match(doc, /packforge-resource\/2/)
  assert.match(doc, /外部目标接收方/)
  assert.match(doc, /待提供/)
})

test('.gitattributes 保护 F8 资源包与 F7 CRLF 样本不被跨平台换行符转换破坏', () => {
  const attrPath = path.join(projectRoot, '.gitattributes')
  assert.equal(fs.existsSync(attrPath), true, '缺少 .gitattributes')
  const attr = fs.readFileSync(attrPath, 'utf8')
  assert.match(attr, /^\*\s+text=auto\s+eol=lf$/m)
  assert.match(attr, /^tests\/fixtures\/F8_pack\/\*\*\s+binary$/m)
  assert.match(attr, /^tests\/fixtures\/F7_narrative\/story_crlf\.txt\s+binary$/m)

  const packDir = path.join(fixturesDir, 'F8_pack', 'minimal_valid_pack')
  const manifest = readJson('F8_pack/minimal_valid_pack/manifest.json')
  for (const entry of manifest.files) {
    if (!entry.path.endsWith('.json')) continue
    const raw = fs.readFileSync(path.join(packDir, entry.path))
    assert.equal(raw.includes(Buffer.from('\r\n')), false, `${entry.path} 不应包含 CRLF`)
  }
  const f7Raw = readFixture('F7_narrative/story_crlf.txt')
  assert.equal(f7Raw.includes(Buffer.from('\r\n')), true, 'F7 story_crlf.txt 必须保留 CRLF')
})

