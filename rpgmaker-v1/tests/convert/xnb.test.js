import test from 'node:test'
import assert from 'node:assert/strict'
import { withBrowserSession, makeSyntheticTextureXnbBuffer, readPngHeader } from '../helpers/browser.js'

test('XNB Texture2D 解码与 PNG 重编码后读回尺寸和四角像素', async () => {
  // 4x4 彩色纹理：左上红、右上绿、左下蓝、右下全透明
  const w = 4, h = 4
  const rgba = new Uint8Array(w * h * 4)
  const setPx = (x, y, r, g, b, a) => {
    const o = (y * w + x) * 4
    rgba[o] = r; rgba[o + 1] = g; rgba[o + 2] = b; rgba[o + 3] = a
  }
  setPx(0, 0, 255, 0, 0, 255)
  setPx(3, 0, 0, 255, 0, 255)
  setPx(0, 3, 0, 0, 255, 255)
  setPx(3, 3, 0, 0, 0, 0)

  const xnbBytes = makeSyntheticTextureXnbBuffer(w, h, rgba)

  await withBrowserSession(async ({ page, url }) => {
    await page.goto(url)
    const out = await page.evaluate(async arr => {
      const { decodeStardewXnb, rgbaToPngBlob } = await import('/decoder.js')
      const res = decodeStardewXnb(new Uint8Array(arr).buffer, 'corners.xnb')
      if (res.kind !== 'texture') return { kind: res.kind, reason: res.reason }
      const blob = await rgbaToPngBlob(res.width, res.height, res.rgba)
      const pngBytes = Array.from(new Uint8Array(await blob.arrayBuffer()))
      return {
        kind: res.kind,
        width: res.width,
        height: res.height,
        topLeft: Array.from(res.rgba.slice(0, 4)),
        topRight: Array.from(res.rgba.slice(3 * 4, 4 * 4)),
        bottomLeft: Array.from(res.rgba.slice((3 * 4) * 4, (3 * 4 + 1) * 4)),
        bottomRight: Array.from(res.rgba.slice((3 * 4 + 3) * 4, (3 * 4 + 4) * 4)),
        pngBytes
      }
    }, Array.from(xnbBytes))

    assert.equal(out.kind, 'texture')
    assert.equal(out.width, 4)
    assert.equal(out.height, 4)
    assert.deepEqual(out.topLeft, [255, 0, 0, 255])
    assert.deepEqual(out.topRight, [0, 255, 0, 255])
    assert.deepEqual(out.bottomLeft, [0, 0, 255, 255])
    assert.deepEqual(out.bottomRight, [0, 0, 0, 0])

    const header = readPngHeader(Buffer.from(out.pngBytes))
    assert.equal(header.width, 4)
    assert.equal(header.height, 4)
  })
})

test('截断或未知格式 XNB 返回 unsupported 而非静默成功', async () => {
  const broken = Buffer.from('XNBw\x05\x00\x0a\x00')
  const notXnb = Buffer.from('NOT_A_VALID_FILE_HEADER_123456')

  await withBrowserSession(async ({ page, url }) => {
    await page.goto(url)
    const results = await page.evaluate(async ([a, b]) => {
      const { decodeStardewXnb } = await import('/decoder.js')
      return [
        decodeStardewXnb(new Uint8Array(a).buffer, 'broken.xnb'),
        decodeStardewXnb(new Uint8Array(b).buffer, 'fake.xnb')
      ]
    }, [Array.from(broken), Array.from(notXnb)])

    assert.equal(results[0].kind, 'unsupported')
    assert.ok(results[0].reason.length > 0)
    assert.equal(results[1].kind, 'unsupported')
    assert.ok(results[1].reason.length > 0)
  })
})
