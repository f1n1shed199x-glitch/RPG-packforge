import { hasPngSignature, MAX_PNG_BYTES } from '../../assets/library.js'
import { validateTextureSize } from './texture.js'

const MAX_BATCH_BYTES = 128 * 1024 * 1024
const MAX_FILES = 512
const MAX_DECOMPRESSED = 32 * 1024 * 1024
const MAGIC = new TextDecoder('ascii')

function ensure(condition, message) {
  if (!condition) throw new Error(message)
}

// Uncompressed XNBs contain a 7-bit encoded reader table followed by the primary reader index.
function primaryReader(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length)
  let pos = 10
  function readInt() {
    let n = 0
    for (let shift = 0; shift < 35; shift += 7) {
      ensure(pos < bytes.length, 'XNB reader 表截断')
      const b = bytes[pos++]
      n += (b & 127) * 2 ** shift
      if (!(b & 128)) return n
    }
    throw new Error('XNB reader 长度无效')
  }
  const count = readInt()
  ensure(count > 0 && count <= 256, 'XNB reader 数量无效')
  const names = []
  for (let i = 0; i < count; i++) {
    const length = readInt()
    ensure(length > 0 && length <= 4096 && pos + length + 4 <= bytes.length, 'XNB reader 名称截断或过长')
    names.push(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(pos, pos + length)).split(',')[0])
    pos += length + 4
  }
  const shared = readInt()
  ensure(shared <= 65536, 'XNB 共享资源数量过大')
  const reader = names[readInt() - 1]
  ensure(reader, 'XNB 主 reader 索引无效')
  if (reader === 'Microsoft.Xna.Framework.Content.Texture2DReader') {
    ensure(pos + 20 <= bytes.length, 'XNB 纹理头截断')
    const width = view.getUint32(pos + 4, true), height = view.getUint32(pos + 8, true)
    validateTextureSize(width, height)
    const format = view.getUint32(pos, true)
    const size = view.getUint32(pos + 16, true)
    ensure(size <= bytes.length - pos - 20, 'XNB 纹理数据截断')
    const blocks = Math.ceil(width / 4) * Math.ceil(height / 4)
    const expected = { 0: width * height * 4, 2: width * height * 2, 4: blocks * 8, 5: blocks * 16, 6: blocks * 16 }
    ensure(expected[format] !== undefined, '不支持的纹理格式 ' + format)
    ensure(size === expected[format], 'XNB 纹理数据字节数与格式不符')
    return { reader, type: 'XNB 纹理' }
  }
  if (reader === 'xTile.Pipeline.TideReader') {
    ensure(pos + 10 <= bytes.length && view.getUint32(pos, true) <= bytes.length - pos - 4, 'XNB 地图数据截断')
    return { reader, type: 'XNB 地图' }
  }
  throw new Error('不支持的 reader · ' + reader)
}

// xnb compares the absolute file position with the frame length for stored LZX blocks.
// Unwrap only a complete, single stored frame. Other block types go to the library.
export function unwrapStoredLzx(bytes) {
  if (bytes.length < 35 || bytes[14] !== 0xff) return bytes
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length)
  const bits = (view.getUint16(19, true) << 16) | view.getUint16(21, true)
  if (bits >>> 28 !== 3) return bytes
  const size = view.getUint32(10, true)
  const blockSize = view.getUint16(17)
  ensure(size > 0 && size <= 32768 && view.getUint16(15) === size &&
    ((bits >>> 4) & 0xffffff) === size && blockSize === 16 + size &&
    bytes.length === 19 + blockSize, 'LZX 存储块长度不符')
  const plain = new Uint8Array(10 + size)
  plain.set(bytes.subarray(0, 10))
  plain[5] &= ~0x80
  new DataView(plain.buffer).setUint32(6, plain.length, true)
  plain.set(bytes.subarray(35), 10)
  inspectHeader(plain)
  return plain
}

export function inspectHeader(bytes) {
  ensure(bytes.length > 0, '文件为空')
  ensure(bytes.length <= MAX_PNG_BYTES, '文件超过 16 MiB')
  if (hasPngSignature(bytes)) return { type: 'PNG', extension: 'png' }
  const magic = MAGIC.decode(bytes.subarray(0, 6))
  if (magic.startsWith('tBIN')) {
    ensure(magic === 'tBIN10' && bytes.length >= 10, 'tBIN10 文件头无效或截断')
    return { type: 'tBIN 地图', extension: 'tbin' }
  }
  ensure(magic.startsWith('XNB'), '未识别的文件头')
  ensure(bytes.length >= 10, 'XNB 文件头截断')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length)
  ensure(view.getUint32(6, true) === bytes.length, 'XNB 声明长度与实际长度不符，文件截断或有多余字节')
  ensure([4, 5].includes(bytes[4]), '不支持的 XNB 版本')
  const compression = bytes[5] & 0xc0
  ensure(compression !== 0xc0, 'XNB 压缩标记冲突')
  if (compression) {
    ensure(bytes.length > 14, 'XNB 压缩头截断')
    const size = view.getUint32(10, true)
    ensure(size > 0 && size <= MAX_DECOMPRESSED, 'XNB 解压尺寸超限')
    return { type: 'XNB', extension: 'xnb', compression: compression === 0x80 ? 'LZX' : 'LZ4' }
  }
  return { ...primaryReader(bytes), extension: 'xnb', compression: '无压缩' }
}

export function scanFiles(files) {
  const list = Array.from(files)
  ensure(list.length <= MAX_FILES, '每批最多选择 512 件文件')
  ensure(list.reduce((sum, f) => sum + f.size, 0) <= MAX_BATCH_BYTES, '每批总量不得超过 128 MiB')
  return list.map((file, index) => {
    const path = (file.webkitRelativePath || file.name).replaceAll('\\', '/')
    ensure(path && !path.includes(':') && !path.split('/').some(p => !p || p === '.' || p === '..'), '文件路径无效')
    return { index, file, path, size: file.size, status: 'waiting', type: '待识别', error: '', warning: '' }
  })
}

export function createScanQueue(files, { decode, onChange }) {
  const items = scanFiles(files)
  const tasks = new Map()
  let closed = false
  let retainedBytes = 0
  function change(item, status, error = '') {
    item.status = status
    item.error = error
    onChange(item)
  }

  async function run(item, controller) {
    const { signal } = controller
    try {
      ensure(item.size <= MAX_PNG_BYTES, '文件超过 16 MiB')
      const bytes = new Uint8Array(await item.file.arrayBuffer())
      if (signal.aborted) return
      const magic = MAGIC.decode(bytes.subarray(0, 4))
      if (hasPngSignature(bytes)) item.type = 'PNG'
      else if (magic.startsWith('XNB')) item.type = 'XNB'
      else if (magic === 'tBIN') item.type = 'tBIN'
      else item.type = '未识别'
      const header = inspectHeader(bytes)
      item.type = header.type
      item.warning = item.path.toLowerCase().endsWith('.' + header.extension)
        ? '' : '扩展名不符，按文件头识别'
      onChange(item)
      const result = await decode(bytes, header, item.path, signal)
      if (signal.aborted) return
      const outputSize = (result.png ?? result.draft)?.byteLength ?? 0
      ensure(retainedBytes + outputSize <= MAX_BATCH_BYTES, '预览结果超过 128 MiB，请分批处理')
      retainedBytes += outputSize
      item.result = result
      item.type = result.type
      change(item, 'ready')
    } catch (error) {
      if (!signal.aborted) change(item, 'failed', error.message || String(error))
    } finally {
      if (tasks.get(item) === controller) tasks.delete(item)
      pump()
    }
  }

  function pump() {
    if (closed) return
    while (tasks.size < 2) {
      const item = items.find(entry => entry.status === 'waiting')
      if (!item) return
      const controller = new AbortController()
      tasks.set(item, controller)
      change(item, 'running')
      run(item, controller)
    }
  }

  function cancel(item) {
    if (closed || !['waiting', 'running'].includes(item.status)) return
    tasks.get(item)?.abort()
    tasks.delete(item)
    change(item, 'cancelled')
    pump()
  }

  function retry(item) {
    if (closed || !['failed', 'cancelled'].includes(item.status)) return
    item.type = '待识别'
    item.warning = ''
    change(item, 'waiting')
    pump()
  }

  return {
    items, start: pump, cancel, retry,
    close() {
      closed = true
      for (const controller of tasks.values()) controller.abort()
      tasks.clear()
    }
  }
}