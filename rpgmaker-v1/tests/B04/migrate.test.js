import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { sha256Hex, parsePngDimensions } from '../../src/core/hash.js'
import { DOCUMENT_FORMAT_V2, createEmptyDocumentV2, validateDocument } from '../../src/core/schema.js'
import {
  BUILTIN_TERRAIN_ASSET_ID,
  BUILTIN_SPRITE_ASSET_ID,
  getBuiltinV1Atlases,
  migrateV1
} from '../../src/core/migrate.js'
import { withBrowserSession, withTempServer } from '../helpers/browser.js'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const f0Dir = path.join(projectRoot, 'tests', 'fixtures', 'F0_prototype')

function deepFreeze(obj) {
  if (obj && typeof obj === 'object') {
    Object.freeze(obj)
    for (const key of Object.keys(obj)) deepFreeze(obj[key])
  }
  return obj
}

function verifyValidPngBytes(u8, expectedW, expectedH) {
  const buf = Buffer.from(u8)
  const dims = parsePngDimensions(u8)
  assert.deepEqual(dims, { width: expectedW, height: expectedH })
  // Extract IDAT and inflate to confirm PNG zlib stream is valid
  let pos = 8
  const idat = []
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos)
    const type = buf.subarray(pos + 4, pos + 8).toString('ascii')
    const data = buf.subarray(pos + 8, pos + 8 + len)
    if (type === 'IDAT') idat.push(data)
    if (type === 'IEND') break
    pos += 12 + len
  }
  const raw = zlib.inflateSync(Buffer.concat(idat))
  assert.equal(raw.length, expectedH * (1 + expectedW * 4))
}

test('纯 JS SHA-256 与 Node crypto 一致，内置图集仅生成一次且输出合法 PNG', () => {
  const sample = 'PackForge v2 只读迁移校验 ⛴️'
  assert.equal(sha256Hex(sample), crypto.createHash('sha256').update(sample, 'utf8').digest('hex'))

  const a1 = getBuiltinV1Atlases()
  const a2 = getBuiltinV1Atlases()
  assert.equal(a1, a2, '内置图集应缓存固定实例，不重复生成')
  assert.equal(a1.terrainAsset.frames.length, 6)
  assert.equal(a1.spriteAsset.frames.length, 2)
  verifyValidPngBytes(a1.terrainPng, 192, 32)
  verifyValidPngBytes(a1.spritePng, 64, 32)
  assert.equal(a1.terrainHash, crypto.createHash('sha256').update(a1.terrainPng).digest('hex'))
  assert.equal(a1.spriteHash, crypto.createHash('sha256').update(a1.spritePng).digest('hex'))
})

test('旧 280 格样本含 0/5/8 迁移后左上草地仍可见，角色与起点坐标一致且 6/7 仅作对象', () => {
  const baseCustom8 = JSON.parse(fs.readFileSync(path.join(f0Dir, 'v1-with-custom8.json'), 'utf8'))
  // 构造含 0（左上草地）、5（野花）、8（自定义图块）的 280 格样本，并深度冻结确保只读不改输入
  const sample = structuredClone(baseCustom8)
  sample.cells[0] = 0 // 左上草地
  sample.cells[1] = 8 // 自定义块 8
  assert.equal(sample.cells.includes(0), true)
  assert.equal(sample.cells.includes(5), true)
  assert.equal(sample.cells.includes(8), true)
  deepFreeze(sample)

  const res = migrateV1(sample)
  assert.equal(res.ok, true, JSON.stringify(res.issues))
  assert.equal(res.issues.length, 0)
  assert.equal(res.document.format, DOCUMENT_FORMAT_V2)

  // 文档与传输信封分离：顶层不含 rev / 工程 id
  assert.equal('id' in res.document, false)
  assert.equal('rev' in res.document, false)

  // validateDocument 必须通过
  const check = validateDocument(res.document)
  assert.equal(check.ok, true, JSON.stringify(check.issues))

  const map = res.document.maps[0]
  assert.equal(map.width, 20)
  assert.equal(map.height, 14)
  const cells = map.layers[0].cells
  assert.equal(cells.length, 280)

  // 左上格 0 仍是可见草地瓦片（不是 null）
  assert.deepEqual(cells[0], {
    assetId: BUILTIN_TERRAIN_ASSET_ID,
    frameId: 'frame_terrain_0',
    h: false,
    v: false,
    d: false
  })

  // 含 5（野花）与 8（自定义图块）正确映射且无 6/7 混入地形
  const idx5 = sample.cells.indexOf(5)
  assert.equal(cells[idx5].assetId, BUILTIN_TERRAIN_ASSET_ID)
  assert.equal(cells[idx5].frameId, 'frame_terrain_5')

  assert.match(cells[1].assetId, /^asset_v1_custom_0_/)
  assert.equal(cells[1].frameId, 'frame_0')
  const customAsset = res.document.assets.find(a => a.id === cells[1].assetId)
  assert.ok(customAsset)
  assert.equal(res.objects.has(customAsset.sourceHash), true)
  verifyValidPngBytes(res.objects.get(customAsset.sourceHash), customAsset.width, customAsset.height)

  // 确认没有任何地形格引用内置精灵图集（6/7 仅用于对象）
  assert.equal(cells.some(c => c && c.assetId === BUILTIN_SPRITE_ASSET_ID), false)

  // 起点 148 -> (8, 7)，角色 152 -> (12, 7)
  const spawn = map.objects.find(o => o.kind === 'spawn')
  const npc = map.objects.find(o => o.kind === 'npc')
  assert.deepEqual({ x: spawn.x, y: spawn.y, spriteAssetId: spawn.spriteAssetId, spriteFrameId: spawn.spriteFrameId }, {
    x: 8, y: 7, spriteAssetId: BUILTIN_SPRITE_ASSET_ID, spriteFrameId: 'frame_sprite_player'
  })
  assert.deepEqual({ x: npc.x, y: npc.y, spriteAssetId: npc.spriteAssetId, spriteFrameId: npc.spriteFrameId }, {
    x: 12, y: 7, spriteAssetId: BUILTIN_SPRITE_ASSET_ID, spriteFrameId: 'frame_sprite_npc'
  })
  assert.equal(res.document.characters.length, 1)
  assert.equal(res.document.characters[0].id, npc.characterId)
  assert.equal(res.document.characters[0].name, sample.actor)

  // 保留原始 v1 JSON
  assert.deepEqual(res.document.extensions.legacyV1.original, sample)
})

test('重复导入同源不改原文件且输出稳定一致', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-b04-ro-'))
  try {
    const srcFile = path.join(tmpDir, 'source-v1.json')
    const rawBytes = fs.readFileSync(path.join(f0Dir, 'v1-with-custom8.json'))
    fs.writeFileSync(srcFile, rawBytes)
    const hashBefore = crypto.createHash('sha256').update(rawBytes).digest('hex')

    const run1 = migrateV1(JSON.parse(fs.readFileSync(srcFile, 'utf8')))
    const run2 = migrateV1(JSON.parse(fs.readFileSync(srcFile, 'utf8')))
    const afterBytes = fs.readFileSync(srcFile)
    const hashAfter = crypto.createHash('sha256').update(afterBytes).digest('hex')

    assert.equal(hashAfter, hashBefore, '重复导入不得修改原文件')
    assert.equal(run1.ok, true)
    assert.equal(run2.ok, true)
    assert.deepEqual(run1.document, run2.document)
    assert.deepEqual([...run1.objects.keys()].sort(), [...run2.objects.keys()].sort())
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('反例校验：非法索引、未知格式、短数组、旧 WorldPack 均报准确路径错误', () => {
  const v1Demo = JSON.parse(fs.readFileSync(path.join(f0Dir, 'v1-demo-ferry.json'), 'utf8'))
  const shortV1 = JSON.parse(fs.readFileSync(path.join(f0Dir, 'fault-short-cells.json'), 'utf8'))

  // 1. 短数组 (279)
  const rShort = migrateV1(shortV1)
  assert.equal(rShort.ok, false)
  assert.ok(rShort.issues.some(i => i.path === 'cells' && i.reason === 'cells_length_mismatch'))

  // 2. 非法格索引（6、7 或越界自定义块 8）
  const badCell6 = structuredClone(v1Demo)
  badCell6.cells[10] = 6
  const rBad6 = migrateV1(badCell6)
  assert.equal(rBad6.ok, false)
  assert.ok(rBad6.issues.some(i => i.path === 'cells[10]' && i.reason === 'invalid_tile_index'))

  const badCell8 = structuredClone(v1Demo)
  badCell8.cells[15] = 8
  const rBad8 = migrateV1(badCell8)
  assert.equal(rBad8.ok, false)
  assert.ok(rBad8.issues.some(i => i.path === 'cells[15]' && i.reason === 'invalid_tile_index'))

  // 3. 旧 WorldPack 不得套用 format 1
  const oldWorldPack = { worldId: 'w_old', name: '旧世界', maps: [], skinPack: {} }
  const rOldWp = migrateV1(oldWorldPack)
  assert.equal(rOldWp.ok, false)
  assert.ok(rOldWp.issues.some(i => i.path === 'format' && i.reason === 'legacy_worldpack_not_supported_by_migrateV1'))

  // 4. validateDocument 未知格式、v1 未迁移、短数组、非法引用与越界对象
  const vUnknown = validateDocument({ format: 99, name: '未来版本' })
  assert.equal(vUnknown.ok, false)
  assert.ok(vUnknown.issues.some(i => i.path === 'format' && i.reason === 'unsupported_format_version'))

  const vLegacy = validateDocument(v1Demo)
  assert.equal(vLegacy.ok, false)
  assert.ok(vLegacy.issues.some(i => i.path === 'format' && i.reason === 'legacy_format_v1_requires_migration'))

  const badV2 = createEmptyDocumentV2('异常工程')
  badV2.maps.push({
    id: 'm1',
    name: '短图',
    width: 4,
    height: 4,
    tileWidth: 16,
    tileHeight: 16,
    layers: [{ id: 'l1', name: '地面', visible: true, locked: false, cells: Array(15).fill(null) }],
    collision: Array(16).fill(0),
    objects: [{ id: 'o1', kind: 'spawn', x: 9, y: 0 }]
  })
  const vBad2 = validateDocument(badV2)
  assert.equal(vBad2.ok, false)
  assert.ok(vBad2.issues.some(i => i.path === 'maps[0].layers[0].cells' && i.reason === 'cells_length_mismatch'))
  assert.ok(vBad2.issues.some(i => i.path === 'maps[0].objects[0].x' && i.reason === 'coordinate_out_of_bounds'))
})

test('server.js 静态白名单正确提供 core ESM 并拒绝越权路径，浏览器可直接导入运行', async () => {
  await withTempServer(async ({ url }) => {
    for (const p of ['/src/core/hash.js', '/src/core/schema.js', '/src/core/migrate.js']) {
      const res = await fetch(url + p)
      assert.equal(res.status, 200, p)
      assert.match(res.headers.get('content-type') || '', /text\/javascript/)
    }
    for (const blocked of ['/server.js', '/package.json', '/src/core/../../server.js', '/projects/abc/1.json']) {
      const res = await fetch(url + blocked)
      assert.equal(res.status, 404, blocked + ' 应返回 404')
    }
  })

  const v1Demo = JSON.parse(fs.readFileSync(path.join(f0Dir, 'v1-demo-ferry.json'), 'utf8'))
  await withBrowserSession(async ({ page, url }) => {
    await page.goto(url)
    const result = await page.evaluate(async sample => {
      const { migrateV1 } = await import('/src/core/migrate.js')
      const { validateDocument } = await import('/src/core/schema.js')
      const migrated = migrateV1(sample)
      const check = validateDocument(migrated.document)
      return {
        ok: migrated.ok,
        valid: check.ok,
        format: migrated.document.format,
        mapCount: migrated.document.maps.length,
        spawn: migrated.document.maps[0].objects.find(o => o.kind === 'spawn'),
        npc: migrated.document.maps[0].objects.find(o => o.kind === 'npc')
      }
    }, v1Demo)

    assert.equal(result.ok, true)
    assert.equal(result.valid, true)
    assert.equal(result.format, 2)
    assert.equal(result.mapCount, 1)
    assert.equal(result.spawn.x, 8)
    assert.equal(result.spawn.y, 7)
    assert.equal(result.npc.x, 12)
    assert.equal(result.npc.y, 7)
  })
})
