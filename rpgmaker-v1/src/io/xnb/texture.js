import { MAX_ASSET_DIM } from '../../core/schema.js'
import { inspectPngBytes } from '../../assets/library.js'
import { encodeRgbaToPng } from '../../pixel/document.js'

export const MAX_TEXTURE_PIXELS = 4_000_000

export function validateTextureSize(width, height) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 ||
      width > MAX_ASSET_DIM || height > MAX_ASSET_DIM || width * height > MAX_TEXTURE_PIXELS) {
    throw new Error('纹理尺寸超出批量预览上限')
  }
}

export function texturePng({ width, height, rgba }) {
  validateTextureSize(width, height)
  if (!(rgba instanceof Uint8ClampedArray || rgba instanceof Uint8Array) || rgba.length !== width * height * 4) {
    throw new Error('纹理 RGBA 字节数无效')
  }
  // xnb has already undone premultiplication. Discard undefined RGB at zero alpha.
  for (let i = 0; i < rgba.length; i += 4) {
    if (rgba[i + 3] === 0) rgba.fill(0, i, i + 3)
  }
  const png = encodeRgbaToPng(width, height, rgba)
  const check = inspectPngBytes(png)
  if (!check.ok) throw new Error(check.reason)
  if (check.width !== width || check.height !== height) throw new Error('PNG 尺寸与纹理不符')
  return { type: 'XNB 纹理', width, height, png }
}