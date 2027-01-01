import { withBrowserSession } from '../helpers/browser.js'
import { mapWorkload } from './maps.js'
import assert from 'node:assert/strict'

await withBrowserSession(async ({ page, url }) => {
  await page.goto(url)
  const { doc } = mapWorkload()
  doc.maps = doc.maps.slice(0, 1)
  const results = await page.evaluate(async doc => {
    const { createMapRenderCache, renderMapViewport } = await import('/src/map/render.js')
    const { createMapPatch, tile } = await import('/src/map/commands.js')
    const map = doc.maps[0], layer = map.layers[2]
    const canvas = document.createElement('canvas')
    canvas.width = 640
    canvas.height = 448
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    const asset = doc.assets[0]
    const image = document.createElement('canvas')
    image.width = asset.width
    image.height = asset.height
    const g = image.getContext('2d')
    asset.frames.forEach((f, i) => {
      g.fillStyle = 'rgb(' + (i * 40) + ',100,180)'
      g.fillRect(f.x, f.y, f.w, f.h)
    })
    function run(optimized) {
      const cache = createMapRenderCache({ immutableLayers: optimized })
      const options = {
        doc, map, cache, projectId: 'perf', cssWidth: 640, cssHeight: 448,
        viewport: { zoom: 1, panX: -700, panY: -800, showGrid: false },
        resolveAssetImage: () => image
      }
      renderMapViewport(ctx, options)
      const patch = createMapPatch('perf', map)
      const start = performance.now()
      for (let i = 0; i < 20; i++) {
        patch.write(layer, 50 + i, 60, tile(asset, asset.frames[0]))
        // Apply the old whole-layer cache bypass to the same preview in the control.
        const preview = optimized ? patch : { layers: new Map([[layer.id, {
          size: patch.layers.get(layer.id)?.size ?? 0,
          has: index => patch.layers.get(layer.id)?.has(index),
          get: index => patch.layers.get(layer.id)?.get(index),
          keys: function* () { for (let j = 0; j < 16; j++) yield (j % 4) * 32 + Math.floor(j / 4) * 32 * 128 }
        }]]) }
        renderMapViewport(ctx, { ...options, preview })
      }
      const pixels = ctx.getImageData(0, 0, 640, 448).data
      const ms = performance.now() - start
      return { ms, pixels }
    }
    const samples = []
    for (let round = 0; round < 6; round++) {
      const first = run(round % 2 === 1)
      const second = run(round % 2 === 0)
      const before = round % 2 === 0 ? first : second
      const after = round % 2 === 0 ? second : first
      if (!before.pixels.every((v, i) => v === after.pixels[i])) throw new Error('预览像素不一致')
      if (round) samples.push({ before: before.ms, after: after.ms })
    }
    return samples
  }, doc)
  assert.equal(results.length, 5)
  console.log(JSON.stringify(results))
})