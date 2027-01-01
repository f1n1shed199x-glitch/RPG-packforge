import { sha256Hex } from '../core/hash.js'
import { MAX_NAME_LEN, MAX_PROJECT_JSON_BYTES } from '../core/schema.js'
import { segmentText } from './segments.js'

export const MAX_SOURCE_BYTES = 16 * 1024 * 1024

export function decodeSource(bytes, encoding = 'utf-8') {
  if (!bytes.length || bytes.length > MAX_SOURCE_BYTES) throw new Error('原文大小须在 1 字节至 16 MiB 之间')
  const text = new TextDecoder(encoding, { fatal: true }).decode(bytes)
  if (text.includes('\0')) throw new Error('含空字符，请检查编码')
  return text
}

export function prepareSource(bytes, path, encoding, previous) {
  if (!/\.(txt|md|markdown)$/i.test(path) || path.includes('\\') || path.includes(':') ||
      path.split('/').some(p => !p || p === '..' || p === '.')) throw new Error('请选择 TXT 或 Markdown 相对路径')
  const text = decodeSource(bytes, encoding)
  const hash = sha256Hex(bytes)
  const title = path.split('/').pop().slice(0, MAX_NAME_LEN)
  const source = {
    id: previous?.id ?? 'source_' + crypto.randomUUID(), revision: (previous?.revision ?? 0) + 1,
    path, title, encoding, hash, ...segmentText(text)
  }
  if (previous) {
    const { history = [], ...old } = previous
    source.history = [...history, old]
  }
  return { source, text }
}

export function saveSource(doc, source, projectId) {
  const sources = doc.sources.slice()
  const index = sources.findIndex(s => s.id === source.id)
  if (index < 0) sources.push(source)
  else sources[index] = source
  const next = { ...doc, sources }
  const payload = { id: projectId, rev: Number.MAX_SAFE_INTEGER, data: next }
  if (new TextEncoder().encode(JSON.stringify(payload)).length > MAX_PROJECT_JSON_BYTES) {
    throw new Error('分段及修订记录超出工程保存上限')
  }
  return next
}