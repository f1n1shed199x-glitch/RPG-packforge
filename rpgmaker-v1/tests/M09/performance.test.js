import test from 'node:test'
import assert from 'node:assert/strict'
import { withTempServer } from '../helpers/browser.js'
import { mapWorkload } from '../perf/maps.js'
import { createMapRenderCache, renderMapViewport } from '../../src/map/render.js'
import { createMapPatch, applyMapCommand, tile } from '../../src/map/commands.js'
import { sample } from '../map-sample.js'

test('M09-1 固定大图样本超过旧限额，v2 保存和读回成功，旧版超限拒绝', async () => {
  await withTempServer(async ({ url }) => {
    const { doc, bytes, hash } = mapWorkload()
    assert.equal(doc.maps.length, 30)
    assert.ok(doc.maps.every(m => m.width === 128 && m.height === 128 && m.layers.length === 3))
    const post = payload => fetch(url + '/projects', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
    })
    const { id } = await (await post({ rev: 0, data: { ...doc, maps: [], assets: [] } })).json()
    assert.equal((await fetch(url + '/projects/' + id + '/objects/' + hash, {
      method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: bytes
    })).status, 200)
    assert.ok(Buffer.byteLength(JSON.stringify(doc)) > 4_000_000)
    assert.equal((await post({ id, rev: 1, data: doc })).status, 200)
    const read = await (await post({ id, read: true })).json()
    assert.deepEqual(read.data.maps[29], doc.maps[29])
    assert.equal((await post({ rev: 0, data: { format: 1, name: 'a'.repeat(4_000_001) } })).status, 413)
  })
})

test('M09-2 预览只重绘受影响分块，撤销和素材变更保持缓存正确', () => {
  const { doc } = sample()
  const map = doc.maps[0]
  const layer = map.layers[0]
  const asset = doc.assets[0]
  const ctx = {
    save() {}, restore() {}, setTransform() {}, clearRect() {}, fillRect() {}, strokeRect() {},
    drawImage() {}, translate() {}, scale() {}, transform() {}
  }
  const cache = createMapRenderCache({ immutableLayers: true, maxEntries: 64 })
  const draw = (document, preview = null) => renderMapViewport(ctx, {
    projectId: 'a', doc: document, map: document.maps[0], preview, cache, chunkTiles: 4,
    viewport: { zoom: 1, panX: 0, panY: 0, showGrid: false }, cssWidth: 144, cssHeight: 96,
    createOffscreenCanvas: () => ({ getContext: () => ctx })
  })
  const first = draw(doc)
  assert.equal(first.cacheMisses, 6)
  assert.equal(draw(doc).cacheHits, 6)
  const patch = createMapPatch('a', map)
  patch.write(layer, 0, 0, tile(asset, asset.frames[0]))
  const preview = draw(doc, patch)
  assert.equal(preview.cacheHits, 5)
  assert.equal(preview.drawnTiles, 1)
  assert.equal(draw(doc).drawnTiles, 0)
  const edited = applyMapCommand(doc, 'a', patch.command())
  assert.equal(draw(edited).drawnTiles, 1)
  const changed = { ...edited, assets: [{ ...asset, currentHash: '0'.repeat(64) }] }
  assert.notDeepEqual(draw(changed).cacheKeys, draw(edited).cacheKeys)
  assert.equal(draw(applyMapCommand(edited, 'a', patch.command(), true)).drawnTiles, 0)
  assert.equal(cache.size <= 64, true)
})