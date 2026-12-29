import test from 'node:test'
import assert from 'node:assert/strict'
import { W, H, create, valid, walk, isValidTile, resolveTool, applyTool } from '../../model.js'

const TINY_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

test('默认渡口示例地图结构与可通行规则', () => {
  const doc = create('苇岸渡口', true)
  assert.equal(doc.format, 1)
  assert.equal(doc.cells.length, W * H)
  assert.equal(doc.cells[0], 3)
  assert.equal(doc.start, 148)
  assert.equal(doc.npc, 152)
  assert.equal(valid(doc), true)
  assert.equal(walk(doc, 0), false)
  assert.equal(walk(doc, doc.start), true)
  assert.equal(walk(doc, doc.npc), true)
})

test('工具解析兼容旧数字 0-5/6/7/8+ 并拒绝不存在图块', () => {
  assert.equal(isValidTile(0, 0), true)
  assert.equal(isValidTile(5, 0), true)
  assert.equal(isValidTile(6, 0), false)
  assert.equal(isValidTile(7, 0), false)
  assert.equal(isValidTile(8, 0), false)
  assert.equal(isValidTile(8, 1), true)
  assert.equal(isValidTile(9, 1), false)

  assert.deepEqual(resolveTool(0, 0), { kind: 'tile', tile: 0 })
  assert.deepEqual(resolveTool(6, 0), { kind: 'spawn' })
  assert.deepEqual(resolveTool(7, 0), { kind: 'npc' })
  assert.equal(resolveTool(8, 0), null)
  assert.deepEqual(resolveTool(8, 1), { kind: 'tile', tile: 8 })
  assert.deepEqual(resolveTool({ kind: 'tile', tile: 8 }, 1), { kind: 'tile', tile: 8 })
  assert.equal(resolveTool({ kind: 'tile', tile: 8 }, 0), null)
  assert.equal(resolveTool(-1, 3), null)
})

test('applyTool 按显式模式写格、移动对象并保护阻挡格与合法性', () => {
  const doc = create('测试', true)
  assert.equal(applyTool(doc, 8, 0), false)
  assert.equal(doc.cells[0], 3)

  doc.tiles.push(TINY_PNG)
  assert.equal(applyTool(doc, 8, 0), true)
  assert.equal(doc.cells[0], 8)
  assert.equal(doc.npc, 152)

  // 可走草地格 21 落笔自定义块 8 不得移动 NPC
  assert.equal(doc.cells[21], 0)
  assert.equal(applyTool(doc, { kind: 'tile', tile: 8 }, 21), true)
  assert.equal(doc.cells[21], 8)
  assert.equal(doc.npc, 152)
  assert.equal(doc.start, 148)

  // 阻挡地形 2/3 不得覆盖 start 或 npc
  assert.equal(applyTool(doc, 2, doc.start), false)
  assert.equal(applyTool(doc, 3, doc.npc), false)

  // 显式 spawn / npc 模式受可通行和互斥约束
  assert.equal(applyTool(doc, { kind: 'spawn' }, 21), true)
  assert.equal(doc.start, 21)
  assert.equal(applyTool(doc, { kind: 'npc' }, 21), false)
  assert.equal(applyTool(doc, { kind: 'npc' }, 1), false)
  assert.equal(applyTool(doc, { kind: 'npc' }, 22), true)
  assert.equal(doc.npc, 22)
  assert.equal(valid(doc), true)
})
