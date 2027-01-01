import { decodeStardewXnb } from '/decoder.js'
import { sha256Hex } from '../../core/hash.js'
import { inspectPngBytes } from '../../assets/library.js'
import { decodePngToRgba } from '../../pixel/document.js'
import { texturePng } from './texture.js'
import { unwrapStoredLzx } from './scan.js'
import { mapDraft } from './map.js'

self.onmessage = async ({ data: { bytes, header, path } }) => {
  try {
    const originalHash = sha256Hex(bytes)
    let result
    if (header.extension === 'png') {
      const info = inspectPngBytes(bytes, { maxPixels: 4_000_000 })
      if (!info.ok) throw new Error(info.reason)
      await decodePngToRgba(bytes)
      result = { type: 'PNG', width: info.width, height: info.height, png: bytes }
    } else {
      const input = header.compression === 'LZX' ? unwrapStoredLzx(bytes) : bytes
      const decoded = decodeStardewXnb(input.buffer, path)
      if (decoded.kind === 'unsupported') throw new Error(decoded.reason)
      if (decoded.kind === 'map') {
        result = mapDraft(decoded, bytes, path, header, originalHash)
      } else {
        result = texturePng(decoded)
      }
    }
    result.originalHash = originalHash
    result.compression = header.compression
    self.postMessage({ result }, [(result.png ?? result.draft).buffer])
  } catch (error) {
    self.postMessage({ error: error.message || String(error) })
  }
}