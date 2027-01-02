#!/usr/bin/env node
/**
 * Minimal standalone reading example for `packforge-resource/2` release packs.
 *
 * Zero editor imports — depends ONLY on Node.js built-ins and `jszip`.
 * Demonstrates how an external consumer or adapter can:
 *   1. Verify `manifest.json` format (`packforge-resource/2`) and all file sizes + SHA-256 digests;
 *   2. Load `assets/index.json`, `maps/index.json`, `characters/index.json`, `events/index.json`;
 *   3. Resolve an event -> participating characters -> located maps without touching any editor code.
 *
 * Usage:
 *   node examples/read-example.mjs <path-to-pack.zip> [--event <eventId>]
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import JSZip from 'jszip'

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

function isSafeRelativePath(p) {
  if (typeof p !== 'string' || !p || p.startsWith('/') || p.includes('\\') || /^[A-Za-z]:/.test(p)) {
    return false
  }
  return p.split('/').every(seg => seg !== '' && seg !== '.' && seg !== '..')
}

export async function readPackExample(zipPath, { eventId = null } = {}) {
  const zipBytes = await fs.readFile(zipPath)
  const zip = await JSZip.loadAsync(zipBytes)

  const manifestEntry = zip.file('manifest.json')
  if (!manifestEntry) {
    throw new Error('缺少根目录 manifest.json')
  }
  const manifest = JSON.parse(await manifestEntry.async('string'))
  if (manifest.format !== 'packforge-resource/2') {
    throw new Error(`不支持的发行包格式：${manifest.format}（本示例仅读取 packforge-resource/2）`)
  }
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    throw new Error('manifest.files 必须是非空数组')
  }

  // Verify every declared file exists, has safe relative path, exact size, and matching SHA-256
  const verifiedFiles = new Map()
  for (const item of manifest.files) {
    if (!isSafeRelativePath(item.path)) {
      throw new Error(`非法相对路径：${item.path}`)
    }
    const entry = zip.file(item.path)
    if (!entry) {
      throw new Error(`清单声明的文件缺失：${item.path}`)
    }
    const buf = await entry.async('nodebuffer')
    if (buf.length !== item.size) {
      throw new Error(`文件字节数不符：${item.path}（声明 ${item.size}，实测 ${buf.length}）`)
    }
    const actualHash = sha256Hex(buf)
    if (actualHash !== item.sha256) {
      throw new Error(`文件 SHA-256 不符：${item.path}`)
    }
    verifiedFiles.set(item.path, buf)
  }

  const readJson = relPath => {
    const buf = verifiedFiles.get(relPath)
    if (!buf) throw new Error(`未在已校验文件列表中找到 ${relPath}`)
    return JSON.parse(buf.toString('utf8'))
  }

  const entries = manifest.entries || {}
  const assets = entries.assets ? readJson(entries.assets) : []
  const mapsIndex = entries.maps ? readJson(entries.maps) : []
  const maps = mapsIndex.map(item => readJson(item.file))
  const characters = entries.characters ? readJson(entries.characters) : []
  const events = entries.events ? readJson(entries.events) : []

  const charById = new Map(characters.map(c => [c.id, c]))
  const mapById = new Map(maps.map(m => [m.id, m]))

  const resolveEvent = evt => {
    const participants = (evt.participants || []).map(id => {
      const ch = charById.get(id)
      if (!ch) throw new Error(`事件 ${evt.id} 引用了不存在的人物 ${id}`)
      return { id: ch.id, name: ch.name, aliases: ch.aliases || [], role: ch.role || null }
    })

    const locatedMapIds = new Set()
    if (evt.mapId) locatedMapIds.add(evt.mapId)
    for (const p of participants) {
      const ch = charById.get(p.id)
      for (const s of ch.schedule || []) {
        if (s.mapId) locatedMapIds.add(s.mapId)
      }
      for (const m of maps) {
        if ((m.objects || []).some(o => o.characterId === p.id)) {
          locatedMapIds.add(m.id)
        }
      }
    }

    const locatedMaps = [...locatedMapIds].sort().map(id => {
      const m = mapById.get(id)
      if (!m) throw new Error(`事件 ${evt.id} 关联的地图缺失：${id}`)
      return { id: m.id, name: m.name, width: m.width, height: m.height, layers: m.layers.length }
    })

    return {
      id: evt.id,
      title: evt.title,
      kind: evt.kind,
      time: evt.time,
      participants,
      locatedMaps
    }
  }

  let selectedEvent = null
  if (eventId) {
    const found = events.find(e => e.id === eventId)
    if (!found) {
      throw new Error(`包内未找到指定事件：${eventId}`)
    }
    selectedEvent = resolveEvent(found)
  }

  return {
    format: manifest.format,
    name: manifest.name,
    counts: {
      files: manifest.files.length,
      assets: assets.length,
      maps: maps.length,
      characters: characters.length,
      events: events.length
    },
    assets: assets.map(a => ({ id: a.id, name: a.name, kind: a.kind, file: a.file, width: a.width, height: a.height })),
    maps: maps.map(m => ({ id: m.id, name: m.name, width: m.width, height: m.height, layers: m.layers.length })),
    characters: characters.map(c => ({ id: c.id, name: c.name, aliases: c.aliases || [] })),
    events: events.map(resolveEvent),
    selectedEvent
  }
}

function parseCliArgs(argv) {
  let zipPath = null
  let eventId = null
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--event') {
      eventId = argv[i + 1] || null
      i++
    } else if (!zipPath) {
      zipPath = argv[i]
    }
  }
  return { zipPath, eventId }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { zipPath, eventId } = parseCliArgs(process.argv.slice(2))
  if (!zipPath) {
    console.error('用法: node examples/read-example.mjs <发行包.zip> [--event <eventId>]')
    process.exit(2)
  }
  readPackExample(zipPath, { eventId })
    .then(result => {
      console.log(JSON.stringify(result, null, 2))
    })
    .catch(err => {
      console.error(`[read-example] ${err.message}`)
      process.exit(1)
    })
}
